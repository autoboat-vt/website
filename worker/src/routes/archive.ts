/**
 * Durable event archive routes (`/archive/health`, `/manage/archive/seed`,
 * `/manage/archive/reconcile`) and the cron reconciliation job.
 */

import { mergeArchive, parseCacheEntry } from "../archive";
import { ARCHIVE_SEEDED_KEY, parseSeedFlag } from "../archiveChannel";
import { readArchiveChannel } from "../archiveDiscord";
import {
    type ArchiveStatus,
    applyArchiveDiff,
    archiveHealth,
    channelChanged,
    messageIdsForChannel,
    type ReconcileResult,
    reconcileArchiveChannel,
} from "../archiveSync";
import { audienceConfigFromEnv, audienceIsConfigured } from "../audience";
import { type CalendarEvent, normalizeEvents } from "../events";
import { bearerToken, verifySession } from "../session";
import { fetchDeletedEventIds, fetchDiscordEvents } from "./events";
import {
    ARCHIVE_STATUS_KV_KEY,
    type Env,
    EVENTS_KV_KEY,
    jsonResponse,
    kvPutOptions,
    managementError,
    managementJson,
    parseRetentionMs,
    parseTtlSeconds,
} from "./shared";

/**
 * How long a live `?probe=1` Discord channel check is cached per isolate, in ms.
 *
 * Caching both successes and failures prevents unauthenticated requests to
 * `/archive/health?probe=1` from triggering repeated Discord API reads and
 * hitting Discord's rate limits.
 */
export const ARCHIVE_PROBE_CACHE_TTL_MS = 60_000;

export interface ArchiveReadProbe {
    ok: boolean;
    skipped?: boolean;
    messages?: number;
    parsed?: number;
    detail?: string;
    sample?: { hasMarker: boolean; contentLen: number; contentHead: string; embedCount: number } | null;
}

interface ArchiveProbeCacheEntry {
    storedAt: number;
    probe: ArchiveReadProbe;
}

const archiveProbeCache = new Map<string, ArchiveProbeCacheEntry>();

/** Drop cached archive channel probe results. Used by tests to isolate runs. */
export function clearArchiveProbeCache(): void {
    archiveProbeCache.clear();
}

/** Read the archive's recorded state between runs. */
export async function loadArchiveStatus(env: Env): Promise<ArchiveStatus> {
    const raw = await env.EVENTS_KV.get(ARCHIVE_STATUS_KV_KEY, { type: "json" });
    if (typeof raw !== "object" || raw === null) {
        return { lastReconcile: null, lastError: null, auditWatermark: null, missingSince: null };
    }
    const value = raw as Record<string, unknown>;
    return {
        lastReconcile: typeof value.lastReconcile === "number" ? value.lastReconcile : null,
        lastError: typeof value.lastError === "string" ? value.lastError : null,
        auditWatermark: typeof value.auditWatermark === "string" ? value.auditWatermark : null,
        missingSince:
            typeof value.missingSince === "object" && value.missingSince !== null
                ? (value.missingSince as Record<string, number>)
                : null,
    };
}

/**
 * Persist the archive status. One write, only on the cron and operator paths.
 */
export async function saveArchiveStatus(env: Env, status: ArchiveStatus): Promise<void> {
    await env.EVENTS_KV.put(ARCHIVE_STATUS_KV_KEY, JSON.stringify(status));
}

/** Outcome of a reconcile, for the cron log and the health route. */
export interface ReconcileOutcome {
    skipped: string | null;
    result: ReconcileResult | null;
}

/**
 * Reconcile the archive channel entirely from `env`.
 *
 * This is the cron's entry point and the same routine the seed and manual
 * triggers use.
 */
export async function reconcileEventsArchive(env: Env): Promise<ReconcileOutcome> {
    const channelId = env.ARCHIVE_CHANNEL_ID?.trim();
    if (!channelId) return { skipped: "ARCHIVE_CHANNEL_ID is not set", result: null };

    const seededFlag = parseSeedFlag(await env.EVENTS_KV.get(ARCHIVE_SEEDED_KEY));
    const existingEntry = parseCacheEntry(await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" }));
    if (channelChanged(existingEntry, channelId)) {
        return {
            skipped: `ARCHIVE_CHANNEL_ID changed; run POST /manage/archive/seed to rebuild the archive channel`,
            result: null,
        };
    }
    if (!seededFlag) return { skipped: "archive channel has not been seeded", result: null };

    const config = audienceConfigFromEnv(env);
    if (!audienceIsConfigured(config)) {
        return { skipped: "no officer channel configured, so events cannot be classified", result: null };
    }

    const status = await loadArchiveStatus(env);
    const now = new Date();

    let live: CalendarEvent[];
    try {
        const raw = await fetchDiscordEvents(env);
        live = normalizeEvents(raw, { audienceConfig: config });
    } catch (err) {
        const detail = err instanceof Error ? err.message : "unknown error";
        await saveArchiveStatus(env, { ...status, lastError: `discord events unavailable: ${detail}` });
        return { skipped: `discord events unavailable: ${detail}`, result: null };
    }

    const deleted = await fetchDeletedEventIds(env, status.auditWatermark);
    const deletedIds = deleted?.ids ?? new Set<string>();
    const retentionMs = parseRetentionMs(env);
    const ttlSeconds = parseTtlSeconds(env);
    const putOptions = kvPutOptions(retentionMs, ttlSeconds);

    const stored = existingEntry?.events ?? [];

    const reconciled = await reconcileArchiveChannel({
        token: env.DISCORD_BOT_TOKEN,
        channelId,
        cached: stored,
        live,
        now,
        retentionMs,
        deletedIds,
        missingSince: status.missingSince,
        knownMessageIds: messageIdsForChannel(existingEntry, channelId),
    });

    if (!reconciled.ok) {
        await saveArchiveStatus(env, { ...status, lastError: reconciled.detail });
        await env.EVENTS_KV.put(
            EVENTS_KV_KEY,
            JSON.stringify({
                fetchedAt: now.getTime(),
                events: reconciled.events,
                messageIds: messageIdsForChannel(existingEntry, channelId),
                messageIdsChannelId: channelId,
            }),
            putOptions,
        );
        return { skipped: reconciled.detail, result: null };
    }

    await env.EVENTS_KV.put(
        EVENTS_KV_KEY,
        JSON.stringify({
            fetchedAt: now.getTime(),
            events: reconciled.events,
            messageIds: reconciled.result.messageIds,
            messageIdsChannelId: channelId,
        }),
        putOptions,
    );
    if (reconciled.usedKnownIds) {
        console.warn("event archive: channel read returned no usable messages; diff seeded from recorded ids");
    }
    await saveArchiveStatus(env, {
        lastReconcile: now.getTime(),
        lastError: reconciled.result.warnings.length > 0 ? (reconciled.result.warnings[0] ?? null) : null,
        auditWatermark: deleted?.watermark ?? status.auditWatermark,
        missingSince: reconciled.missingSince,
    });

    return { skipped: null, result: reconciled.result };
}

async function runCachedArchiveProbe(env: Env, channelId: string, now: Date): Promise<ArchiveReadProbe> {
    const cached = archiveProbeCache.get(channelId);
    if (cached && now.getTime() - cached.storedAt < ARCHIVE_PROBE_CACHE_TTL_MS) {
        return cached.probe;
    }

    const read = await readArchiveChannel(env.DISCORD_BOT_TOKEN, channelId);
    const first = read.ok ? read.messages[0] : undefined;
    const probe: ArchiveReadProbe = read.ok
        ? {
              ok: true,
              messages: read.messages.length,
              parsed: read.archived.length,
              sample: first
                  ? {
                        hasMarker: first.content.includes("autoboat-archive"),
                        contentLen: first.content.length,
                        contentHead: first.content.slice(0, 60),
                        embedCount: first.embeds?.length ?? 0,
                    }
                  : null,
          }
        : { ok: false, detail: read.detail };

    if (archiveProbeCache.size >= 16 && !archiveProbeCache.has(channelId)) {
        archiveProbeCache.clear();
    }
    archiveProbeCache.set(channelId, { storedAt: now.getTime(), probe });
    return probe;
}

/**
 * `GET /archive/health` -- is the archive channel set up and working?
 *
 * Public and read-only: counts and flags only, no event data and no channel
 * names. The live Discord `readArchiveChannel` probe is gated behind `?probe=1`
 * and cached for 60s per channel to protect against Discord rate limits.
 */
export async function handleArchiveHealth(env: Env, url: URL, now: Date = new Date()): Promise<Response> {
    const channelId = env.ARCHIVE_CHANNEL_ID?.trim();
    const entry = parseCacheEntry(await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" }));
    const moved = channelChanged(entry, channelId);
    const seeded = parseSeedFlag(await env.EVENTS_KV.get(ARCHIVE_SEEDED_KEY)) && !moved;
    const status = await loadArchiveStatus(env);
    const audienceConfigured = audienceIsConfigured(audienceConfigFromEnv(env));

    const runProbe = url.searchParams.get("probe") === "1";
    let readProbe: ArchiveReadProbe;
    if (!runProbe) {
        readProbe = {
            ok: false,
            skipped: true,
            detail: "Live Discord probe skipped; pass ?probe=1 to run it.",
        };
    } else if (!channelId) {
        readProbe = {
            ok: false,
            skipped: true,
            detail: "ARCHIVE_CHANNEL_ID is not configured.",
        };
    } else {
        readProbe = await runCachedArchiveProbe(env, channelId, now);
    }

    const health = archiveHealth({
        channelId: env.ARCHIVE_CHANNEL_ID,
        seeded,
        audienceConfigured,
        entry,
        status,
    });

    const warnings: string[] = [];
    if (!channelId) {
        warnings.push("ARCHIVE_CHANNEL_ID is not set, so KV is the only store and history can be lost on a bad write.");
    } else if (moved) {
        warnings.push(
            "ARCHIVE_CHANNEL_ID changed since the archive was seeded, so the channel is treated as unseeded. " +
                "POST /manage/archive/seed with an officer session to rebuild it -- recorded message ids " +
                "belong to the previous channel and are ignored.",
        );
    } else if (!seeded) {
        warnings.push(
            "The archive channel has not been seeded, so it is inert. POST /manage/archive/seed with an " +
                "officer session to move the current history into it.",
        );
    }
    if (channelId && !audienceConfigured) {
        warnings.push(
            "No officer channel is configured, so events cannot be classified and the archive will not be written.",
        );
    }

    return jsonResponse(
        { ...health, readProbe, warnings },
        { status: 200, headers: { "Cache-Control": "no-store" } },
        env,
    );
}

/** `POST /manage/archive/seed` -- move the cache's history into the archive channel. */
export async function handleArchiveSeed(env: Env, request: Request): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can seed the event archive.");
    }

    const channelId = env.ARCHIVE_CHANNEL_ID?.trim();
    if (!channelId) {
        return managementError(
            env,
            400,
            "ARCHIVE_CHANNEL_ID is not set. Create the officer-only channel and set the var before seeding.",
        );
    }

    const config = audienceConfigFromEnv(env);
    if (!audienceIsConfigured(config)) {
        return managementError(
            env,
            409,
            "No officer channel is configured, so events cannot be classified. Seeding now would write every " +
                "officer event as public into the authoritative archive.",
        );
    }

    const now = new Date();
    const status = await loadArchiveStatus(env);

    let live: CalendarEvent[];
    try {
        live = normalizeEvents(await fetchDiscordEvents(env), { audienceConfig: config });
    } catch {
        return managementError(env, 502, "Could not read Discord's event list, so there is nothing safe to seed from.");
    }
    const deleted = await fetchDeletedEventIds(env, status.auditWatermark);
    const cached = parseCacheEntry(await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" }));
    const retentionMs = parseRetentionMs(env);
    const desired = mergeArchive(cached?.events ?? [], live, now, retentionMs, deleted?.ids ?? new Set<string>());

    const read = await readArchiveChannel(env.DISCORD_BOT_TOKEN, channelId);
    if (!read.ok) {
        return managementError(env, 502, `Could not read the archive channel: ${read.detail}`);
    }
    const knownIds = messageIdsForChannel(cached, channelId);
    const seedExisting = new Map(read.archived.map((entry) => [entry.event.id, entry]));
    for (const event of desired) {
        if (seedExisting.has(event.id)) continue;
        const messageId = knownIds[event.id];
        if (messageId) seedExisting.set(event.id, { messageId, event });
    }
    const seeded = await applyArchiveDiff(env.DISCORD_BOT_TOKEN, channelId, desired, [...seedExisting.values()], {
        allowDeletes: false,
    });

    const confirmed = new Set(seeded.confirmed);
    const verify = await readArchiveChannel(env.DISCORD_BOT_TOKEN, channelId);
    if (verify.ok) {
        for (const entry of verify.archived) confirmed.add(entry.event.id);
    }
    const missing = desired.filter((event) => !confirmed.has(event.id)).map((event) => event.id);

    if (missing.length > 0 || seeded.tooLarge.length > 0) {
        await saveArchiveStatus(env, {
            ...status,
            lastError: `seed incomplete: ${missing.length} missing, ${seeded.tooLarge.length} too large`,
        });
        return managementJson(
            {
                seeded: false,
                posted: seeded.posted,
                edited: seeded.edited,
                unchanged: seeded.unchanged,
                missing,
                tooLarge: seeded.tooLarge,
                warnings: seeded.warnings,
                remedy: "Re-run the seed: it posts only what is missing, so a partial run is repaired by running it again.",
            },
            { status: 409 },
            env,
        );
    }

    await env.EVENTS_KV.put(ARCHIVE_SEEDED_KEY, "1");
    await saveArchiveStatus(env, {
        lastReconcile: now.getTime(),
        lastError: seeded.warnings[0] ?? null,
        auditWatermark: deleted?.watermark ?? status.auditWatermark,
        missingSince: {},
    });
    await env.EVENTS_KV.put(
        EVENTS_KV_KEY,
        JSON.stringify({
            fetchedAt: now.getTime(),
            events: desired,
            messageIds: seeded.messageIds,
            messageIdsChannelId: channelId,
        }),
        kvPutOptions(retentionMs, parseTtlSeconds(env)),
    );

    return managementJson(
        {
            seeded: true,
            events: desired.length,
            posted: seeded.posted,
            edited: seeded.edited,
            unchanged: seeded.unchanged,
            warnings: seeded.warnings,
        },
        { status: 200 },
        env,
    );
}

/** `POST /manage/archive/reconcile` -- run the cron's reconcile on demand. */
export async function handleArchiveReconcile(env: Env, request: Request): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can reconcile the event archive.");
    }

    const outcome = await reconcileEventsArchive(env);
    if (outcome.skipped !== null) {
        return managementJson(
            { reconciled: false, reason: outcome.skipped, error: outcome.skipped },
            { status: 409 },
            env,
        );
    }
    return managementJson({ reconciled: true, ...outcome.result }, { status: 200 }, env);
}
