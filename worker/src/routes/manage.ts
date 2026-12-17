/**
 * Discord OAuth2 login and officer event management routes (`/manage/auth/*`,
 * `/manage/session`, `/manage/events`, `/manage/events/:id`).
 */

import { type EventsCacheEntry, mergeArchive, parseCacheEntry } from "../archive";
import { audienceConfigFromEnv } from "../audience";
import { validateCreateEvent } from "../eventCreate";
import { type DiscordGuildScheduledEvent, normalizeEvents } from "../events";
import {
    buildAuthorizeUrl,
    createOAuthState,
    DISCORD_TOKEN_URL,
    type OAuthUser,
    parseRedirectUris,
    parseTokenResponse,
    parseUser,
    redirectUriFitsCallbackLimit,
    redirectUriFor,
    resolveReturnPath,
    verifyOAuthStatePayload,
} from "../oauth";
import { type DiscordUserGuild, evaluateMembership } from "../permissions";
import { bearerToken, createSession, SESSION_TTL_SECONDS, verifySession } from "../session";
import {
    DISCORD_UPSTREAM_TIMEOUT_MS,
    discordDeleteAsBot,
    discordGetAsUser,
    discordPostAsBot,
    type Env,
    EVENTS_KV_KEY,
    kvPutOptions,
    managementError,
    managementJson,
    parseRetentionMs,
    parseTtlSeconds,
    WORKER_USER_AGENT,
} from "./shared";

const OAUTH_REQUIRED_CONFIG = [
    { name: "DISCORD_CLIENT_ID", secret: false },
    { name: "DISCORD_CLIENT_SECRET", secret: true },
    { name: "OAUTH_REDIRECT_URI", secret: false },
    { name: "SESSION_SECRET", secret: true },
] as const;

/**
 * Which required values are ABSENT or blank.
 *
 * Reports NAMES only -- never values.
 */
export function missingOAuthConfig(env: Partial<Env>): string[] {
    return OAUTH_REQUIRED_CONFIG.filter(({ name }) => {
        const value = env[name];
        return typeof value !== "string" || value.trim() === "";
    }).map(({ name }) => name);
}

function howToSet(name: string): string {
    const entry = OAUTH_REQUIRED_CONFIG.find((c) => c.name === name);
    return entry?.secret ? `wrangler secret put ${name}` : `"${name}" in wrangler.jsonc vars`;
}

function oauthNotConfigured(env: Env): Response {
    const missing = missingOAuthConfig(env);
    const remedy = missing.map((name) => `${name} (${howToSet(name)})`).join(", ");
    return managementError(env, 503, `Event creation is not configured. Missing: ${remedy}.`);
}

/** `GET /manage/auth/url` -- where the browser should send the user to log in. */
export async function handleAuthUrl(env: Env, url: URL): Promise<Response> {
    const missing = missingOAuthConfig(env);
    if (missing.length > 0) return oauthNotConfigured(env);
    const secret = env.SESSION_SECRET as string;

    const returnPath = resolveReturnPath(url.searchParams.get("return") ?? undefined);
    const redirectUri = redirectUriFor(
        returnPath,
        parseRedirectUris(env.OAUTH_REDIRECT_URI),
        env.OAUTH_REDIRECT_URI as string,
    );
    if (!redirectUriFitsCallbackLimit(redirectUri)) {
        return managementError(
            env,
            503,
            `The login redirect URI is too long for the site's host: ${redirectUri}. ` +
                "Shorten it in OAUTH_REDIRECT_URI (the site's edge rejects URLs over 274 characters).",
        );
    }
    const state = await createOAuthState(secret, new Date(), returnPath);
    return managementJson(
        {
            url: buildAuthorizeUrl({
                clientId: env.DISCORD_CLIENT_ID as string,
                redirectUri,
                state,
            }),
            returnPath,
        },
        { status: 200 },
        env,
    );
}

/** `POST /manage/auth/callback` -- exchange an authorization code for a session. */
export async function handleAuthCallback(env: Env, request: Request): Promise<Response> {
    if (missingOAuthConfig(env).length > 0) return oauthNotConfigured(env);
    const secret = env.SESSION_SECRET as string;

    let body: { code?: unknown; state?: unknown };
    try {
        body = (await request.json()) as typeof body;
    } catch {
        return managementError(env, 400, "Expected a JSON body.");
    }

    const code = typeof body.code === "string" ? body.code : "";
    const state = typeof body.state === "string" ? body.state : "";
    if (!code) return managementError(env, 400, "Missing authorization code.");

    const stateResult = await verifyOAuthStatePayload(secret, state);
    if (!stateResult.ok) {
        return managementError(env, 400, "Invalid or expired login attempt. Please try again.");
    }

    const exchangeRedirectUri = redirectUriFor(
        stateResult.returnPath,
        parseRedirectUris(env.OAUTH_REDIRECT_URI),
        env.OAUTH_REDIRECT_URI as string,
    );
    const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: exchangeRedirectUri,
    });

    let tokenData: unknown;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(DISCORD_TOKEN_URL, {
            method: "POST",
            headers: {
                Authorization: `Basic ${btoa(`${env.DISCORD_CLIENT_ID}:${env.DISCORD_CLIENT_SECRET}`)}`,
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
            },
            body: form.toString(),
            signal: controller.signal,
        });
        if (!res.ok) return managementError(env, 401, "Discord rejected the login. Please try again.");
        tokenData = await res.json();
    } catch {
        return managementError(env, 502, "Could not reach Discord. Please try again.");
    } finally {
        clearTimeout(timer);
    }

    const token = parseTokenResponse(tokenData);
    if (!token) return managementError(env, 401, "Discord returned an unusable login response.");

    let user: OAuthUser | null;
    let guilds: DiscordUserGuild[];
    try {
        const [userData, guildData] = await Promise.all([
            discordGetAsUser("/users/@me", token.accessToken),
            discordGetAsUser("/users/@me/guilds", token.accessToken),
        ]);
        user = parseUser(userData);
        guilds = Array.isArray(guildData) ? (guildData as DiscordUserGuild[]) : [];
    } catch {
        return managementError(env, 502, "Could not read your Discord profile. Please try again.");
    }

    if (!user) return managementError(env, 401, "Discord returned an unusable profile.");

    const membership = evaluateMembership(guilds, env.DISCORD_GUILD_ID);

    if (!membership.member) {
        return managementJson(
            {
                reason: "not-a-member",
                error: `You are not a member of ${membership.guildName ?? "the team's Discord server"}.`,
                member: false,
                canCreateEvents: false,
                account: user.name,
                guildName: membership.guildName,
            },
            { status: 403 },
            env,
        );
    }
    if (!membership.canCreateEvents) {
        return managementJson(
            {
                reason: "missing-role",
                error: "Only officers can add events. Ask an officer to grant you the role.",
                member: true,
                canCreateEvents: false,
                account: user.name,
                guildName: membership.guildName,
            },
            { status: 403 },
            env,
        );
    }

    const session = await createSession(secret, {
        id: user.id,
        name: user.name,
        canCreateEvents: membership.canCreateEvents,
    });

    return managementJson(
        {
            token: session.token,
            name: session.payload.name,
            expiresIn: SESSION_TTL_SECONDS,
            returnPath: stateResult.returnPath,
        },
        { status: 200 },
        env,
    );
}

/** `GET /manage/session` -- who the bearer token belongs to. */
export async function handleGetSession(env: Env, request: Request): Promise<Response> {
    const result = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!result.ok) return managementError(env, 401, result.reason);
    return managementJson(
        { name: result.payload.name, canCreateEvents: result.payload.canCreateEvents },
        { status: 200 },
        env,
    );
}

/** `POST /manage/events` -- create a guild scheduled event. */
export async function handleCreateEvent(env: Env, ctx: ExecutionContext, request: Request): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can add events.");
    }

    let payload: unknown;
    try {
        payload = await request.json();
    } catch {
        return managementError(env, 400, "Expected a JSON body.");
    }

    const config = audienceConfigFromEnv(env);
    const validated = validateCreateEvent(payload, config.officersChannelId);
    if (!validated.ok) return managementError(env, 400, validated.error);

    const created = await discordPostAsBot(
        env,
        `/guilds/${env.DISCORD_GUILD_ID}/scheduled-events`,
        validated.value.body,
    );
    if (!created.ok) {
        const status = created.status >= 500 ? 502 : created.status === 429 ? 429 : 400;
        return managementError(env, status, created.detail);
    }

    const normalized = normalizeEvents([created.data as DiscordGuildScheduledEvent], { audienceConfig: config })[0];

    if (normalized) {
        ctx.waitUntil(
            (async () => {
                const cached = await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" });
                const entry = parseCacheEntry(cached);
                if (entry === null) return;
                const now = new Date();
                const retentionMs = parseRetentionMs(env);
                const events = mergeArchive(entry.events, [normalized], now, retentionMs);
                const nextEntry: EventsCacheEntry = {
                    fetchedAt: now.getTime(),
                    events,
                    ...(entry.messageIds !== undefined ? { messageIds: entry.messageIds } : {}),
                    ...(entry.messageIdsChannelId !== undefined
                        ? { messageIdsChannelId: entry.messageIdsChannelId }
                        : {}),
                };
                await env.EVENTS_KV.put(
                    EVENTS_KV_KEY,
                    JSON.stringify(nextEntry),
                    kvPutOptions(retentionMs, parseTtlSeconds(env)),
                );
            })().catch(() => {
                // Next poll reconciles.
            }),
        );
    }

    return managementJson(
        {
            event: normalized ?? null,
            officerOnly: validated.value.officerOnly,
        },
        { status: 201 },
        env,
    );
}

/** `DELETE /manage/events/{id}` -- delete a guild scheduled event. */
export async function handleDeleteEvent(
    env: Env,
    ctx: ExecutionContext,
    request: Request,
    eventId: string,
): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can remove events.");
    }

    const deleted = await discordDeleteAsBot(env, `/guilds/${env.DISCORD_GUILD_ID}/scheduled-events/${eventId}`);
    if (!deleted.ok) {
        const status = deleted.status >= 500 ? 502 : deleted.status === 429 ? 429 : deleted.status === 404 ? 404 : 400;
        return managementError(env, status, deleted.detail);
    }

    ctx.waitUntil(
        (async () => {
            const cached = await env.EVENTS_KV.get(EVENTS_KV_KEY, { type: "json" });
            const entry = parseCacheEntry(cached);
            if (entry === null) return;
            const remaining = entry.events.filter((e) => e.id !== eventId);
            if (remaining.length === entry.events.length) return;
            const nextEntry: EventsCacheEntry = {
                fetchedAt: entry.fetchedAt,
                events: remaining,
                ...(entry.messageIds !== undefined ? { messageIds: entry.messageIds } : {}),
                ...(entry.messageIdsChannelId !== undefined ? { messageIdsChannelId: entry.messageIdsChannelId } : {}),
            };
            await env.EVENTS_KV.put(
                EVENTS_KV_KEY,
                JSON.stringify(nextEntry),
                kvPutOptions(parseRetentionMs(env), parseTtlSeconds(env)),
            );
        })().catch(() => {
            // Next refresh reconciles.
        }),
    );

    return managementJson({ deleted: eventId }, { status: 200 }, env);
}
