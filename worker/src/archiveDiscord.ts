/**
 * Discord channel I/O for the event archive.
 *
 * The archive lives in an officer-only text channel: one message per event (see
 * `archiveChannel.ts` for the format). This module is the thin HTTP layer that
 * reads those messages and writes/edits/deletes them. It owns no cache and no
 * merge logic -- `index.ts` decides WHAT should be in the channel, this decides
 * HOW to say it to Discord.
 *
 * WARNING: Every function here reports failure explicitly and nothing is thrown
 * past the boundary. A failed READ and an EMPTY channel are the two states the
 * archive must never confuse, because the second one silently erases history. The
 * read returns a result object rather than an empty array for exactly that
 * reason.
 */

import {
    type ArchiveDiscordMessage,
    type ArchivedEvent,
    type ArchiveMessagePayload,
    parseArchiveChannelWithDuplicates,
} from "./archiveChannel";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_UPSTREAM_TIMEOUT_MS = 5_000;
const WORKER_USER_AGENT = "autoboat-website-worker/1.0";

/** Discord's maximum messages per read. */
const MESSAGES_PER_PAGE = 100;

/**
 * Stop after this many pages.
 *
 * A guard, not a limit anyone should reach: at 100 messages per page this is
 * 2,000 events, which is also `MAX_ARCHIVED_EVENTS` in archive.ts. Hitting it
 * means the channel holds something the archive does not know about, and looping
 * forever would be worse than reading a partial view (which the caller refuses
 * to write from).
 */
const MAX_MESSAGE_PAGES = 20;

/** Result of one Discord REST call, with the failure flattened. */
type DiscordResult<T> =
    | { ok: true; data: T }
    | { ok: false; status: number; detail: string; retryAfterMs?: number | null };

/**
 * How long Discord asked us to wait, in ms, or null when it did not say.
 *
 * WARNING: Discord reports `retry_after` in seconds on most routes but in
 * MILLISECONDS on a few; the body also carries `retry_after` beside the
 * `Retry-After` header. Reading both and taking the smaller sane value avoids a
 * five-second wait becoming five thousand, which would look like a hang.
 */
async function readRetryAfter(res: Response): Promise<number | null> {
    const header = Number.parseFloat(res.headers.get("Retry-After") ?? "");
    let body: number | null = null;
    try {
        const parsed = (await res.clone().json()) as { retry_after?: unknown };
        if (typeof parsed.retry_after === "number" && Number.isFinite(parsed.retry_after)) {
            body = parsed.retry_after;
        }
    } catch {
        // No body, or not JSON. The header is enough.
    }
    const candidates = [header, body].filter((n): n is number => n !== null && Number.isFinite(n) && n >= 0);
    if (candidates.length === 0) return null;
    const smallest = Math.min(...candidates);
    // Anything above ~60 is almost certainly milliseconds.
    return smallest > 60 ? smallest : smallest * 1000;
}

/** Call the Discord REST API with the bot token. */
async function discordRequest(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    reason?: string,
): Promise<DiscordResult<unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_UPSTREAM_TIMEOUT_MS);
    try {
        const headers: Record<string, string> = {
            Authorization: `Bot ${token}`,
            "User-Agent": WORKER_USER_AGENT,
            Accept: "application/json",
        };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        if (reason !== undefined) headers["X-Audit-Log-Reason"] = reason;
        const res = await fetch(`${DISCORD_API_BASE}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
        });
        if (!res.ok) {
            // Discord signals throttling with 429 plus a retry_after in SECONDS
            // (or milliseconds, depending on the endpoint -- it sends both
            // shapes). Surfaced to the caller so it can wait and retry;
            // silently treating this as a permanent failure is what made a seed
            // report "19 missing" when it was simply being throttled.
            const retryAfter = res.status === 429 ? await readRetryAfter(res) : null;
            // Status only otherwise: the body can carry token-adjacent detail,
            // and this value reaches logs.
            return {
                ok: false,
                status: res.status,
                detail: `discord returned ${res.status}`,
                retryAfterMs: retryAfter,
            };
        }
        // 204 on edit/delete has no body to parse.
        if (res.status === 204) return { ok: true, data: null };
        return { ok: true, data: await res.json() };
    } catch {
        return { ok: false, status: 502, detail: "could not reach discord" };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Read every archived event out of the channel.
 *
 * Returns `ok: false` when ANY page fails. A partial read is deliberately not
 * returned: the caller writes the channel from this result, and a partial view
 * would look like "the rest of the history was deleted".
 *
 * Unparseable messages are skipped by the parser and never appear in the result,
 * which is what keeps an officer's conversation out of the archive.
 */
export async function readArchiveChannel(
    token: string,
    channelId: string,
): Promise<{ ok: true; messages: ArchiveDiscordMessage[]; archived: ArchivedEvent[] } | { ok: false; detail: string }> {
    const collected: ArchiveDiscordMessage[] = [];
    let before: string | null = null;

    for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
        const query = `?limit=${MESSAGES_PER_PAGE}${before === null ? "" : `&before=${before}`}`;
        const result = await discordRequest(token, "GET", `/channels/${channelId}/messages${query}`);
        if (!result.ok) {
            return { ok: false, detail: `${result.detail} reading archive channel ${channelId}` };
        }
        if (!Array.isArray(result.data)) {
            return { ok: false, detail: `archive channel ${channelId} returned a non-array payload` };
        }
        const raw = result.data as ArchiveDiscordMessage[];
        collected.push(...raw);
        if (raw.length < MESSAGES_PER_PAGE) break;
        // Newest-first, so the last id on the page is the cursor for the next.
        const last = raw[raw.length - 1];
        if (!last || typeof last.id !== "string" || last.id === before) break;
        before = last.id;
    }

    return { ok: true, messages: collected, archived: parseArchiveChannelWithDuplicates(collected) };
}

/**
 * Minimum gap between message CREATES, in ms.
 *
 * WARNING: Discord's per-channel create bucket is about 5 messages per 5 seconds.
 * Relying on 429 + retry alone converges, but slowly and noisily: a 19-event
 * seed would collect a dozen throttles and hold the request open for a minute.
 * Pacing the creates stays under the bucket so the common case needs no retries
 * at all. Retries remain as the safety net for a genuinely busy channel.
 *
 * 1100ms is a little over one fifth of a 5s window, which keeps a sustained
 * seed comfortably inside the limit without being needlessly slow.
 */
export let CREATE_PACE_MS = 1_100;

/** When the last create finished, so the next one can keep its distance. */
let lastCreateAt = 0;

/**
 * TEST HOOK: set the create pace and clear the timer.
 *
 * WARNING: Exported only so unit tests do not sleep through the real 1.1s gap (and
 * so a timing test cannot leak a stale `lastCreateAt` into the next one, which
 * made an orphaned retry loop call the NEXT test's fetch mock). Production code
 * must never call this.
 */
export function __setCreatePaceForTests(ms: number): void {
    CREATE_PACE_MS = ms;
    lastCreateAt = 0;
}

/** Wait out the remainder of the create gap. */
async function paceCreate(): Promise<void> {
    const elapsed = Date.now() - lastCreateAt;
    if (lastCreateAt > 0 && elapsed < CREATE_PACE_MS) {
        await sleep(CREATE_PACE_MS - elapsed);
    }
    lastCreateAt = Date.now();
}

/** Post one archive message. Returns the new message id. */
export async function postArchiveMessage(
    token: string,
    channelId: string,
    payload: ArchiveMessagePayload,
): Promise<{ ok: true; messageId: string } | { ok: false; detail: string }> {
    const result = await withRetry(async () => {
        await paceCreate();
        return discordRequest(
            token,
            "POST",
            `/channels/${channelId}/messages`,
            payload,
            "Archived by the AutoBoat website",
        );
    });
    if (!result.ok) return { ok: false, detail: `${result.detail} posting to archive channel ${channelId}` };
    const messageId = (result.data as { id?: unknown } | null)?.id;
    if (typeof messageId !== "string") {
        return { ok: false, detail: `archive channel ${channelId} returned no message id on create` };
    }
    return { ok: true, messageId };
}

/** Rewrite one archive message in place. */
export async function editArchiveMessage(
    token: string,
    channelId: string,
    messageId: string,
    payload: ArchiveMessagePayload,
): Promise<{ ok: true } | { ok: false; detail: string }> {
    const result = await withRetry(() =>
        discordRequest(
            token,
            "PATCH",
            `/channels/${channelId}/messages/${messageId}`,
            payload,
            "Updated by the AutoBoat website",
        ),
    );
    if (!result.ok) return { ok: false, detail: `${result.detail} editing archive message ${messageId}` };
    return { ok: true };
}

/** Remove one archive message. */
export async function deleteArchiveMessage(
    token: string,
    channelId: string,
    messageId: string,
): Promise<{ ok: true } | { ok: false; detail: string }> {
    const result = await withRetry(() =>
        discordRequest(
            token,
            "DELETE",
            `/channels/${channelId}/messages/${messageId}`,
            undefined,
            "Removed by the AutoBoat website",
        ),
    );
    if (!result.ok) {
        // Already gone is success: a delete that raced another delete has still
        // produced the state we wanted, and retrying forever would be worse.
        if (result.status === 404) return { ok: true };
        return { ok: false, detail: `${result.detail} deleting archive message ${messageId}` };
    }
    return { ok: true };
}

/**
 * Check that the channel exists and the bot can read it.
 *
 * Used by the seed step and the health route so a misconfigured
 * `ARCHIVE_CHANNEL_ID` is reported before it matters, rather than surfacing as an
 * empty history. Read-only: it fetches the channel object, which requires
 * `VIEW_CHANNEL` and fails with 403/404 otherwise.
 */
export async function verifyArchiveChannel(
    token: string,
    channelId: string,
): Promise<{ ok: true; name: string } | { ok: false; detail: string }> {
    const result = await discordRequest(token, "GET", `/channels/${channelId}`);
    if (!result.ok) return { ok: false, detail: `${result.detail} reading channel ${channelId}` };
    const name = (result.data as { name?: unknown } | null)?.name;
    return { ok: true, name: typeof name === "string" ? name : channelId };
}

/**
 * MESSAGE CREATES ARE RATE LIMITED, and this is the fix for the seed failure.
 *
 * Discord allows roughly 5 message creates per 5 seconds per channel. A seed
 * that posts 19 events in a tight loop gets 429s from about the sixth onward,
 * which looked like "19 missing" and reported the archive as broken when it had
 * actually half-worked.
 *
 * Retries only on 429, and only a bounded number of times, so a genuinely
 * misconfigured channel (`403`) still fails immediately rather than after a
 * minute of waiting. Backs off by Discord's own `retry_after`.
 */
/** Ceiling on one retry pause, so a hostile or odd header cannot stall a run. */
const MAX_RETRY_WAIT_MS = 5_000;

/** Total attempts per write, including the first. */
const MAX_ATTEMPTS = 6;

async function withRetry(
    call: () => Promise<DiscordResult<unknown>>,
    attempts = MAX_ATTEMPTS,
): Promise<DiscordResult<unknown>> {
    let last: DiscordResult<unknown> | null = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
        const result = await call();
        if (result.ok) return result;
        last = result;
        if (result.status !== 429) return result;
        // No hint means a fixed, conservative pause. Discord's per-channel
        // message-create limit is about 5 per 5 seconds, so a 429 with no hint
        // is most likely a bucket just filled: wait a full window.
        const waitMs = Math.min(result.retryAfterMs ?? 1_200, MAX_RETRY_WAIT_MS);
        await sleep(waitMs);
    }
    return last as DiscordResult<unknown>;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
