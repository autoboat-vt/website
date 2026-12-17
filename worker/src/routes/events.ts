/**
 * Discord scheduled-event routes (`/events`, `/calendar.ics`, `/officers/*`,
 * `/audiences`) and the KV cache / archive read-through loader.
 */

import { type EventsCacheEntry, isFresh, mergeArchive, parseCacheEntry } from "../archive";
import { ARCHIVE_SEEDED_KEY, parseSeedFlag } from "../archiveChannel";
import { channelChanged, messageIdsForChannel, reconcileArchiveChannel } from "../archiveSync";
import {
    type Audience,
    audienceConfigFromEnv,
    audienceIsConfigured,
    type DiscordChannel,
    listCategories,
    listChannels,
} from "../audience";
import {
    compareSnowflakes,
    GUILD_SCHEDULED_EVENT_DELETE,
    newestSnowflake,
    pageReachedWatermark,
    parseDeletedEventEntries,
} from "../audit";
import { type CalendarEvent, type DiscordGuildScheduledEvent, normalizeEvents, publicEvents } from "../events";
import { buildCalendar } from "../ics";
import {
    AUDIT_MAX_PAGES,
    AUDIT_PAGE_SIZE,
    corsHeaders,
    discordGet,
    type Env,
    EVENTS_KV_KEY,
    jsonResponse,
    kvPutOptions,
    parseRetentionMs,
    parseTtlSeconds,
    upstreamUnavailable,
} from "./shared";

/** Default display name for the .ics feed when CALENDAR_NAME is unset. */
const DEFAULT_CALENDAR_NAME = "AutoBoat Calendar";
const ICS_CONTENT_TYPE = "text/calendar; charset=utf-8";

export async function fetchDiscordEvents(env: Env): Promise<DiscordGuildScheduledEvent[]> {
    const data = await discordGet(env, `/guilds/${env.DISCORD_GUILD_ID}/scheduled-events?with_user_count=true`);
    if (!Array.isArray(data)) {
        throw new Error("discord upstream returned a non-array payload");
    }
    return data as DiscordGuildScheduledEvent[];
}

/**
 * The ids of events the guild audit log says were deleted.
 *
 * Best-effort and silent on failure so missing `VIEW_AUDIT_LOG` never blanks
 * the calendar.
 */
export async function fetchDeletedEventIds(
    env: Env,
    watermark: string | null,
): Promise<{ ids: Set<string>; watermark: string | null } | null> {
    const ids = new Set<string>();
    let cursor: string | null = null;
    let nextWatermark: string | null = watermark;

    try {
        for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
            const query =
                `/guilds/${env.DISCORD_GUILD_ID}/audit-logs` +
                `?action_type=${GUILD_SCHEDULED_EVENT_DELETE}&limit=${AUDIT_PAGE_SIZE}` +
                (cursor === null ? "" : `&before=${cursor}`);
            const data = await discordGet(env, query);
            const entries = parseDeletedEventEntries(data);
            for (const entry of entries) ids.add(entry.id);

            const snowflakes = entries.map((entry) => entry.snowflake);
            nextWatermark = newestSnowflake(snowflakes, nextWatermark);
            if (pageReachedWatermark(snowflakes, watermark)) break;

            const rawEntries = (data as { audit_log_entries?: unknown } | null | undefined)?.audit_log_entries;
            if (!Array.isArray(rawEntries) || rawEntries.length < AUDIT_PAGE_SIZE) break;

            const oldest = snowflakes.filter((s): s is string => s !== null).sort(compareSnowflakes)[0];
            if (oldest === undefined || oldest === cursor) break;
            cursor = oldest;
        }
        return { ids, watermark: nextWatermark };
    } catch {
        return null;
    }
}

/**
 * Fetch the guild's channels.
 *
 * Used ONLY by `/audiences` diagnostics and never written to KV (one write per
 * miss budget).
 */
export async function fetchDiscordChannels(env: Env): Promise<DiscordChannel[] | null> {
    try {
        const data = await discordGet(env, `/guilds/${env.DISCORD_GUILD_ID}/channels`);
        return Array.isArray(data) ? (data as DiscordChannel[]) : null;
    } catch {
        return null;
    }
}

/**
 * Write the events cache. Fire-and-forget, exactly one write, always this key.
 */
export function writeEventsCache(
    env: Env,
    ctx: ExecutionContext,
    now: Date,
    events: CalendarEvent[],
    retentionMs: number,
    ttlSeconds: number,
    messageIds?: Record<string, string>,
    messageIdsChannelId?: string,
): void {
    const next: EventsCacheEntry = { fetchedAt: now.getTime(), events, messageIds, messageIdsChannelId };
    ctx.waitUntil(env.EVENTS_KV.put(EVENTS_KV_KEY, JSON.stringify(next), kvPutOptions(retentionMs, ttlSeconds)));
}

/**
 * Load the normalized events, serving from the KV cache when fresh and
 * refetching Discord when stale. Shared by the JSON and .ics routes so the
 * two formats can never drift apart.
 */
export async function loadEvents(
    env: Env,
    ctx: ExecutionContext,
    now: Date,
    configured: boolean,
): Promise<{ events: CalendarEvent[]; cache: "HIT" | "MISS" }> {
    const ttlSeconds = parseTtlSeconds(env);
    const retentionMs = parseRetentionMs(env);

    const cached = await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json", cacheTtl: ttlSeconds });
    let entry = parseCacheEntry(cached);
    if (entry !== null && isFresh(entry, now, ttlSeconds * 1000)) {
        return { events: entry.events, cache: "HIT" };
    }
    if (entry !== null) {
        const uncached = parseCacheEntry(await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" }));
        if (uncached !== null && isFresh(uncached, now, ttlSeconds * 1000)) {
            return { events: uncached.events, cache: "HIT" };
        }
        if (uncached !== null) entry = uncached;
    }

    const raw = await fetchDiscordEvents(env);
    const fresh = normalizeEvents(raw, { audienceConfig: audienceConfigFromEnv(env) });
    const deletedIds = (await fetchDeletedEventIds(env, null))?.ids ?? new Set<string>();

    const archiveId = env.ARCHIVE_CHANNEL_ID?.trim();
    const seededFlag = parseSeedFlag(await env.EVENTS_KV.get(ARCHIVE_SEEDED_KEY));
    const moved = channelChanged(entry, archiveId);
    const seeded = seededFlag && !moved;
    if (moved) {
        console.warn(`ARCHIVE_CHANNEL_ID changed to ${archiveId}; ignoring recorded message ids from the old channel`);
    }
    if (archiveId && seeded && configured) {
        try {
            const reconciled = await reconcileArchiveChannel({
                token: env.DISCORD_BOT_TOKEN,
                channelId: archiveId,
                cached: entry?.events ?? [],
                live: fresh,
                now,
                retentionMs: parseRetentionMs(env),
                deletedIds,
                knownMessageIds: messageIdsForChannel(entry, archiveId),
            });
            if (reconciled.ok) {
                if (configured) {
                    writeEventsCache(
                        env,
                        ctx,
                        now,
                        reconciled.events,
                        retentionMs,
                        ttlSeconds,
                        reconciled.result.messageIds,
                        archiveId,
                    );
                }
                return { events: reconciled.events, cache: "MISS" };
            }
            console.warn(`archive channel unreadable, serving cache: ${reconciled.detail}`);
            if (configured) {
                writeEventsCache(
                    env,
                    ctx,
                    now,
                    reconciled.events,
                    retentionMs,
                    ttlSeconds,
                    messageIdsForChannel(entry, archiveId),
                    archiveId,
                );
            }
            return { events: reconciled.events, cache: "MISS" };
        } catch (err) {
            console.warn(`archive reconcile failed, serving cache: ${err instanceof Error ? err.message : "unknown"}`);
        }
    }

    const events = mergeArchive(entry?.events ?? [], fresh, now, retentionMs, deletedIds);

    if (configured) {
        writeEventsCache(env, ctx, now, events, retentionMs, ttlSeconds, entry?.messageIds, entry?.messageIdsChannelId);
    }
    return { events, cache: "MISS" };
}

/**
 * Filter a loaded set down to what the route's audience may see.
 * "officer" routes see everything; "public" routes see public only.
 */
export function eventsForRoute(events: CalendarEvent[], audience: Audience): CalendarEvent[] {
    return audience === "officer" ? events : publicEvents(events);
}

/** Parse the `?channels=` query parameter into a set of Discord channel ids. */
export function parseChannelFilter(searchParams: URLSearchParams): Set<string> {
    const ids = new Set<string>();
    for (const raw of searchParams.getAll("channels")) {
        for (const part of raw.split(",")) {
            const id = part.trim();
            if (id) ids.add(id);
        }
    }
    return ids;
}

/**
 * Keep only the events whose channel is one of `channelIds`.
 * An empty set means "no filter" and returns `events` unchanged.
 */
export function filterByChannels(events: CalendarEvent[], channelIds: Set<string>): CalendarEvent[] {
    if (channelIds.size === 0) return events;
    return events.filter((event) => event.channelId !== null && channelIds.has(event.channelId));
}

export async function handleGetEvents(
    env: Env,
    ctx: ExecutionContext,
    audience: Audience,
    channelFilter: Set<string>,
): Promise<Response> {
    const ttl = parseTtlSeconds(env);
    const now = new Date();
    const configured = audienceIsConfigured(audienceConfigFromEnv(env));
    let loaded: { events: CalendarEvent[]; cache: "HIT" | "MISS" };
    try {
        loaded = await loadEvents(env, ctx, now, configured);
    } catch {
        return upstreamUnavailable(env);
    }

    return jsonResponse(
        configured ? filterByChannels(eventsForRoute(loaded.events, audience), channelFilter) : [],
        {
            status: 200,
            headers: {
                "X-Cache": loaded.cache,
                "X-Audience": audience,
                "X-Audience-Configured": String(configured),
                "Cache-Control": `public, max-age=${ttl}`,
            },
        },
        env,
    );
}

function icsResponse(body: string, init: ResponseInit, env: Env): Response {
    const headers = new Headers(corsHeaders(env));
    if (init.headers) {
        for (const [k, v] of new Headers(init.headers)) {
            headers.set(k, v);
        }
    }
    headers.set("Content-Type", ICS_CONTENT_TYPE);
    return new Response(body, { ...init, headers });
}

/** `GET /calendar.ics` (and `/officers/calendar.ics`) -- the subscribable feed. */
export async function handleGetIcs(
    env: Env,
    ctx: ExecutionContext,
    audience: Audience,
    channelFilter: Set<string>,
): Promise<Response> {
    const ttl = parseTtlSeconds(env);
    const now = new Date();
    const configured = audienceIsConfigured(audienceConfigFromEnv(env));
    let loaded: { events: CalendarEvent[]; cache: "HIT" | "MISS" };
    try {
        loaded = await loadEvents(env, ctx, now, configured);
    } catch {
        return upstreamUnavailable(env);
    }

    const visible = configured ? filterByChannels(eventsForRoute(loaded.events, audience), channelFilter) : [];
    const defaultName = audience === "officer" ? "AutoBoat Officers" : DEFAULT_CALENDAR_NAME;
    const body = buildCalendar(visible, {
        calendarName: env.CALENDAR_NAME?.trim() || defaultName,
        guildId: env.DISCORD_GUILD_ID,
        refreshIntervalSeconds: ttl,
    });

    return icsResponse(
        body,
        {
            status: 200,
            headers: {
                "X-Cache": loaded.cache,
                "X-Audience": audience,
                "X-Audience-Configured": String(configured),
                "Cache-Control": `public, max-age=${ttl}`,
                "Content-Disposition": 'inline; filename="autoboat.ics"',
            },
        },
        env,
    );
}

/** `GET /audiences` -- diagnostics. */
export async function handleGetAudiences(env: Env): Promise<Response> {
    const config = audienceConfigFromEnv(env);
    const configured = audienceIsConfigured(config);
    const channels = await fetchDiscordChannels(env);

    if (!channels) {
        return jsonResponse(
            { error: "channel list unavailable" },
            { status: 502, headers: { "Cache-Control": "no-store" } },
            env,
        );
    }

    const categories = listCategories(channels).map((c) => ({
        id: c.id,
        name: c.name,
    }));

    const channelList = listChannels(channels).map((c) => ({
        id: c.id,
        name: c.name,
        categoryId: c.categoryId,
        audience: c.id === config.officersChannelId ? ("officer" as const) : ("public" as const),
    }));

    return jsonResponse(
        {
            officersChannelId: config.officersChannelId,
            configured,
            ...(configured
                ? {}
                : {
                      warning:
                          "No officer channel is configured, so no events are served (officer-only " +
                          "events cannot be distinguished). Run `cd worker && npm run channels` to list " +
                          "voice channels, then set OFFICERS_CHANNEL_ID in wrangler.jsonc and redeploy.",
                  }),
            categories,
            categoryCount: categories.length,
            channels: channelList,
            channelCount: channelList.length,
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
        env,
    );
}
