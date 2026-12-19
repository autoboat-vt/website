/**
 * Shared types, constants, CORS/response helpers, and Discord REST utilities
 * for the AutoBoat Cloudflare Worker route modules.
 */

import { KEEP_FOREVER_MS } from "../archive";

export interface Env {
    DISCORD_BOT_TOKEN: string;
    DISCORD_GUILD_ID: string;
    /**
     * Comma-separated allowlist of browser origins (see `resolveAllowedOrigin`).
     * Blank allows none; `*` allows every origin (lockdown off).
     */
    ALLOWED_ORIGIN: string;
    /**
     * The `Access-Control-Allow-Origin` value for THIS request, resolved from
     * the caller's `Origin` header by `resolveAllowedOrigin` at the top of
     * `fetch`. `undefined` means the origin is not allowed, and the header is
     * omitted.
     *
     * WARNING: This is per-request scratch state written by `fetch`, not a binding.
     * It exists so the response helpers can stay env-only -- they are called
     * with `env` everywhere and threading an extra argument through every call
     * site would be noisier and easier to get wrong.
     *
     * WARNING: Do NOT "clean this up" by building a per-request copy with
     * `{ ...env }`. Cloudflare bindings expose their methods on the prototype,
     * so a spread copy drops `EVENTS_KV.get`/`.put` and the cache silently
     * stops working.
     */
    origin?: string;
    CACHE_TTL_SECONDS: string;
    /**
     * Optional age-based pruning, in days. UNSET BY DEFAULT, which keeps every
     * event forever -- see `parseRetentionMs`.
     */
    RETENTION_DAYS?: string;
    /** Display name subscribers see in their calendar app. Optional. */
    CALENDAR_NAME?: string;
    /**
     * Base URL of the telemetry server, for the metrics panel. Optional; falls
     * back to `DEFAULT_TELEMETRY_URL`. Not a secret -- it is the same public
     * host the LiveMap page already polls.
     */
    TELEMETRY_URL?: string;
    /**
     * Optional public site origin (e.g. `https://autoboat.aoe.vt.edu`) used for
     * `/gallery/:photoId` canonical/OG URLs, fetching `/404.html` when fronted
     * by Cloudflare, and proxying curated `/images/...` assets. Invalid or
     * blank values are ignored and fall back to `https://autoboat.aoe.vt.edu`.
     */
    SITE_ORIGIN?: string;
    /**
     * The officer-only voice channel id. Defaults to the committed value in
     * audience.ts. Blank means "no officer channel", which makes the Worker
     * serve nothing (see audienceIsConfigured) rather than guess.
     *
     * WARNING: Classification is by channel, NOT category: every event voice channel
     * shares one category, so the category cannot separate an officer event
     * from a subteam one.
     */
    OFFICERS_CHANNEL_ID?: string;
    /**
     * Officer-only TEXT channel that holds the durable event archive.
     *
     * When set, the channel is the AUTHORITY for the event history and KV becomes
     * a cache in front of it (see archiveChannel.ts and archiveSync.ts). Unset or
     * blank means the feature is off and KV is the sole store, exactly as before.
     *
     * NOT a secret -- a channel id is not a capability, and the channel's own
     * permission overwrites are what keep it officer-only.
     *
     * WARNING: This channel holds BOTH public and officer events, which is safe only
     * because the channel itself is officer-only. Do not point this at a channel
     * `@everyone` can read: officer events are archived here alongside the public
     * ones.
     */
    ARCHIVE_CHANNEL_ID?: string;
    /**
     * D1 database holding the authoritative event store (`events`,
     * `store_state`, `pending_vanished`). Schema lives in worker/migrations.
     *
     * WARNING: The binding name MUST be `EVENTS_DB` to match worker/wrangler.jsonc;
     * src/test/worker/galleryConfig.test.ts and
     * src/test/worker/eventStoreConfig.test.ts fail if the two drift.
     */
    EVENTS_DB: D1Database;
    /**
     * KV namespace bound for gallery keys only (manifest, hidden list, order).
     * The legacy `events:v2` key is read only by the one-time seed and is not
     * read or written by normal event routes after cutover.
     */
    EVENTS_KV: KVNamespace;
    /**
     * Discord application OAuth2 client id. Public (it appears in the
     * authorize URL the browser visits).
     */
    DISCORD_CLIENT_ID?: string;
    /**
     * Discord application client secret. A SECRET -- set with
     * `wrangler secret put DISCORD_CLIENT_SECRET`, never in wrangler.jsonc.
     * Used only by the authorization-code exchange, which must happen
     * server-side; the browser never sees it.
     */
    DISCORD_CLIENT_SECRET?: string;
    /**
     * HMAC key for session tokens and OAuth `state` values. A SECRET, and
     * deliberately NOT the bot token or the client secret: rotating one must
     * not force a bot re-deploy or an OAuth app reset, and sharing a key
     * across two purposes makes the blast radius of a leak unclear.
     *
     * WARNING: When this is unset, every management route fails closed (401), which
     * disables event creation but leaves the read-only calendar working. Do
     * not fall back to an empty-string key -- that would let anyone mint a
     * valid token.
     */
    SESSION_SECRET?: string;
    /**
     * Where Discord redirects the browser back to after authorization.
     *
     * COMMA-SEPARATED, and every entry must be registered in the Discord
     * developer portal char-for-char (including the trailing slash). The entry
     * whose path matches the page that started the login is the one used, so
     * the sign-in completes on that page instead of bouncing through the
     * calendar. The first entry is the fallback.
     *
     * WARNING: The redirect URI is never constructed from request input -- it is
     * SELECTED from this list (see `redirectUriFor`). Building one from a path
     * would make any path a redirect target.
     */
    OAUTH_REDIRECT_URI?: string;
    /**
     * R2 bucket holding the mirrored gallery images.
     *
     * WARNING: The gallery is served from R2, NOT from Drive. Drive is the archive
     * and the upload target, but its API is quota-limited and its download URLs
     * are not meant for embedding, so a public page view must never depend on
     * it. See gallerySync.ts.
     */
    GALLERY_BUCKET: R2Bucket;
    /**
     * Id of the Drive folder whose images make up the gallery.
     *
     * Public, non-secret (a folder id is not a capability on its own -- the
     * service account still has to be granted access). Everything directly
     * inside this folder that is a displayable image appears on /gallery,
     * because Drive is the source of truth.
     */
    DRIVE_GALLERY_FOLDER_ID?: string;
    /**
     * The service account's email (`client_email` from its JSON key).
     *
     * NOT a secret -- it is an address, and it is the thing an operator shares
     * the Drive folder with. The private key is the secret.
     */
    GOOGLE_SERVICE_ACCOUNT_EMAIL?: string;
    /**
     * The service account's PEM private key (`private_key` from the JSON key).
     *
     * A SECRET -- set with `wrangler secret put GOOGLE_PRIVATE_KEY`. Accepts
     * either literal newlines or `\n` escapes; see `pemToPkcs8`.
     */
    GOOGLE_PRIVATE_KEY?: string;
    /**
     * Optional Workspace user for domain-wide delegation.
     *
     * WARNING: Needed only when the gallery folder lives in a person's My Drive.
     * A service account has no storage quota of its own, so uploading there
     * fails with a quota error unless the service account is impersonating a
     * real user. Leave unset when the folder is in a Shared Drive, which owns
     * its own quota.
     */
    GOOGLE_IMPERSONATE_EMAIL?: string;
    /**
     * Optional shared secret that lets CI or a script force a gallery sync.
     * A SECRET. Unset disables `POST /manage/gallery/sync`.
     */
    GALLERY_SYNC_TOKEN?: string;
}

/**
 * KV keys.
 *
 * WARNING: `EVENTS_KV_KEY` holds the **full** normalized set, and each route filters
 * in memory. Storing only the public subset would be smaller, but it would
 * also mean the officer routes could never be served from cache and would hit
 * Discord on every request -- a rate-limit risk (Discord throttles the
 * scheduled-events endpoint aggressively). The full set is a few KB.
 *
 * WARNING: `EVENTS_KV_KEY` is the ONLY key written. One write per cache miss is
 * what keeps the Worker inside the free tier's 1,000 writes/day; see the write
 * budget note in the index header. Do not add another key here -- a second
 * per-miss write doubles the daily write rate for no benefit.
 *
 * The value is an `EventsCacheEntry` (`{ fetchedAt, events }`), NOT a bare
 * array: the key's `expirationTtl` is the RETENTION window (days) rather than
 * the cache TTL (180 s), so freshness has to be carried in the value. The
 * miss rate -- and therefore the write rate -- is unchanged, because a miss
 * is decided by `fetchedAt`, not by the key expiring. See archive.ts and the
 * retention note above `loadEvents`.
 */
export const EVENTS_KV_KEY = "events:v2";

/**
 * KV key holding the archive channel's reconcile status.
 *
 * Written once per reconcile, alongside nothing else. It carries the last
 * reconcile timestamp, any error, and the audit-log pagination watermark, so the
 * health route can report the archive's state without touching Discord.
 *
 * WARNING: This is a SECOND key, and the write budget note above says not to add
 * one. That note is about the READ path: a per-miss second write would double
 * 480 writes/day. This key is written only by the cron (every 15 minutes) and by
 * operator actions, so it adds ~96 writes/day to a budget of 1,000 and is not on
 * the miss path at all.
 */
export const ARCHIVE_STATUS_KV_KEY = "archive:status:v1";

export const WORKER_USER_AGENT = "autoboat-website-worker/1.0";
export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const DISCORD_UPSTREAM_TIMEOUT_MS = 5_000;

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** KV's maximum `expirationTtl`, in seconds (Cloudflare caps this at 1 year). */
export const KV_MAX_TTL_SECONDS = 31_536_000;

/** Audit-log pagination limits. 100 is Discord's maximum page size. */
export const AUDIT_PAGE_SIZE = 100;
/**
 * Stop after this many audit pages in one reconcile.
 *
 * A guard against an unbounded walk if Discord ever keeps returning entries past
 * the watermark. At 100 per page this is 1,000 deletions per run, far beyond what
 * this team produces.
 */
export const AUDIT_MAX_PAGES = 10;

/**
 * Build the CORS headers shared by every read response.
 *
 * WARNING: `Access-Control-Allow-Origin` is emitted ONLY when `env.origin` is set,
 * and `env.origin` is resolved per request from the caller's own `Origin`
 * header against the allowlist (see `resolveAllowedOrigin`).
 *
 * `Vary: Origin` is always sent, including for responses with no ACAO, so a
 * shared cache can never serve one origin's response to another.
 */
export function corsHeaders(env: Env): HeadersInit {
    const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
    };
    if (env.origin) headers["Access-Control-Allow-Origin"] = env.origin;
    return headers;
}

/**
 * Hostnames treated as local development, which are allowed automatically.
 *
 * WARNING: This list exists because `localhost` and `127.0.0.1` are DISTINCT
 * origins to CORS even though they reach the same dev server, and so is every
 * port. These hosts can only resolve to the machine the browser is already
 * running on, so allowing them is not a meaningful widening of access.
 */
const LOCAL_DEV_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Parse the `ALLOWED_ORIGIN` allowlist (comma-separated, trimmed, no blanks). */
function parseAllowedOrigins(raw: string | undefined): Set<string> {
    return new Set(
        (raw ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
    );
}

/**
 * The `Access-Control-Allow-Origin` value to send back, or `null` to omit it.
 *
 * Echoes the caller's own `Origin` when it is allowed. Allowed means either an
 * exact entry in the `ALLOWED_ORIGIN` list or a local dev origin (see
 * `LOCAL_DEV_ORIGIN_PATTERN`).
 *
 * WARNING: `*` is honored only as the SOLE entry, and it means "allow every
 * origin". A `*` mixed into a longer list is treated as a misconfiguration and
 * allows nothing (fail closed). A blank value also allows nothing.
 */
export function resolveAllowedOrigin(
    allowedOriginConfig: string | undefined,
    requestOrigin: string | null,
): string | null {
    if (!requestOrigin) return null;
    const allowed = parseAllowedOrigins(allowedOriginConfig);
    if (allowed.size === 1 && allowed.has("*")) return "*";
    if (allowed.has(requestOrigin)) return requestOrigin;
    if (LOCAL_DEV_ORIGIN_PATTERN.test(requestOrigin)) return requestOrigin;
    return null;
}

export function handlePreflight(env: Env): Response {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
}

export function jsonResponse(body: unknown, init: ResponseInit, env: Env): Response {
    const headers = new Headers(corsHeaders(env));
    if (init.headers) {
        for (const [k, v] of new Headers(init.headers)) {
            headers.set(k, v);
        }
    }
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(body), { ...init, headers });
}

/**
 * Generic 502 for a cold cache plus a Discord upstream failure. The real
 * error is never echoed -- it could carry headers or the token.
 */
export function upstreamUnavailable(env: Env): Response {
    return jsonResponse(
        { error: "discord upstream unavailable" },
        { status: 502, headers: { "Cache-Control": "no-store" } },
        env,
    );
}

/**
 * CORS headers for the management routes.
 *
 * WARNING: These must advertise `Authorization` and `POST`, which the read-only
 * routes do not. `Access-Control-Allow-Credentials` is deliberately NOT set.
 */
export function managementCorsHeaders(env: Env): HeadersInit {
    const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
        "Cache-Control": "no-store",
    };
    if (env.origin) headers["Access-Control-Allow-Origin"] = env.origin;
    return headers;
}

/** JSON response with the management CORS headers. */
export function managementJson(body: unknown, init: ResponseInit, env: Env): Response {
    const headers = new Headers(managementCorsHeaders(env));
    if (init.headers) {
        for (const [k, v] of new Headers(init.headers)) headers.set(k, v);
    }
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(body), { ...init, headers });
}

export function managementError(env: Env, status: number, error: string): Response {
    return managementJson({ error }, { status }, env);
}

/** GET a Discord REST path with the bot token, returning the parsed JSON. */
export async function discordGet(env: Env, path: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(`${DISCORD_API_BASE}${path}`, {
            method: "GET",
            headers: {
                Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
            },
            signal: controller.signal,
        });
        if (!res.ok) {
            // Include the status only -- never the body, headers, or token.
            throw new Error(`discord upstream returned ${res.status}`);
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

/** GET a Discord endpoint with a USER bearer token. Never logs the token. */
export async function discordGetAsUser(path: string, accessToken: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(`${DISCORD_API_BASE}${path}`, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
            },
            signal: controller.signal,
        });
        if (!res.ok) throw new Error(`discord upstream returned ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

/** POST a JSON body to Discord with the bot token, returning the parsed JSON. */
export async function discordPostAsBot(
    env: Env,
    path: string,
    body: unknown,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; detail: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(`${DISCORD_API_BASE}${path}`, {
            method: "POST",
            headers: {
                Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
                "Content-Type": "application/json",
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
                "X-Audit-Log-Reason": "Created from the AutoBoat website",
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (!res.ok) {
            let detail = `Discord returned ${res.status}.`;
            try {
                const parsed = (await res.json()) as { message?: unknown; errors?: unknown };
                if (typeof parsed.message === "string" && parsed.message) {
                    detail = parsed.message;
                } else if (parsed.errors) {
                    detail = "Discord rejected the event details.";
                }
            } catch {
                // Keep the status-only message.
            }
            return { ok: false, status: res.status, detail };
        }
        return { ok: true, data: await res.json() };
    } catch {
        return { ok: false, status: 502, detail: "Could not reach Discord." };
    } finally {
        clearTimeout(timer);
    }
}

/** DELETE a Discord path with the bot token. */
export async function discordDeleteAsBot(
    env: Env,
    path: string,
): Promise<{ ok: true } | { ok: false; status: number; detail: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(`${DISCORD_API_BASE}${path}`, {
            method: "DELETE",
            headers: {
                Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
                "X-Audit-Log-Reason": "Deleted from the AutoBoat website",
            },
            signal: controller.signal,
        });
        if (!res.ok) {
            let detail =
                res.status === 404 ? "That event no longer exists in Discord." : `Discord returned ${res.status}.`;
            try {
                const parsed = (await res.json()) as { message?: unknown };
                if (typeof parsed.message === "string" && parsed.message) detail = parsed.message;
            } catch {
                // Keep the status-based message.
            }
            return { ok: false, status: res.status, detail };
        }
        return { ok: true };
    } catch {
        return { ok: false, status: 502, detail: "Could not reach Discord." };
    } finally {
        clearTimeout(timer);
    }
}

/** Cache TTL in seconds -- how often Discord is refetched. */
export function parseTtlSeconds(env: Env): number {
    const n = Number.parseInt(env.CACHE_TTL_SECONDS, 10);
    return Number.isFinite(n) && n > 0 ? n : 180;
}

/**
 * Retention window in ms -- how long a fallen-out event stays on the calendar.
 *
 * UNSET BY DEFAULT, which returns `KEEP_FOREVER_MS`.
 */
export function parseRetentionMs(env: Env): number {
    const raw = env.RETENTION_DAYS?.trim();
    if (!raw) return KEEP_FOREVER_MS;
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? n * MS_PER_DAY : KEEP_FOREVER_MS;
}

/**
 * Compute KV put options for `EVENTS_KV_KEY`.
 *
 * WARNING: The key must NOT expire while the archive is unbounded, or the whole
 * history disappears silently when the TTL lapses. So `expirationTtl` is
 * omitted at `KEEP_FOREVER_MS` and only set when `RETENTION_DAYS` is active.
 */
export function kvPutOptions(retentionMs: number, ttlSeconds: number): { expirationTtl: number } | undefined {
    return Number.isFinite(retentionMs)
        ? {
              expirationTtl: Math.min(KV_MAX_TTL_SECONDS, Math.max(ttlSeconds * 2, Math.ceil(retentionMs / 1000))),
          }
        : undefined;
}

/**
 * Compare two strings in constant time without leaking length.
 *
 * Hashing both inputs to fixed 32-byte SHA-256 digests avoids any early exit on
 * `a.length !== b.length` while keeping the comparison loop constant-length.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [digestA, digestB] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(a)),
        crypto.subtle.digest("SHA-256", encoder.encode(b)),
    ]);
    const viewA = new Uint8Array(digestA);
    const viewB = new Uint8Array(digestB);
    let diff = 0;
    for (let i = 0; i < viewA.length; i++) {
        diff |= (viewA[i] ?? 0) ^ (viewB[i] ?? 0);
    }
    return diff === 0;
}
