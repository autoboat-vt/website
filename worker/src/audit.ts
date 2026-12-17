/**
 * Guild audit-log parsing for scheduled-event deletions.
 *
 * `GET /guilds/{id}/scheduled-events` returns only `SCHEDULED`/`ACTIVE` events,
 * so a completed event and a deleted one both simply vanish from it -- an event
 * either way, and exactly why the archive keeps BOTH by default (see
 * archive.ts). The audit log is the one place that tells them apart: an entry
 * of action type 102 (`GUILD_SCHEDULED_EVENT_DELETE`) is written when an event
 * is removed, and its `target_id` is the deleted event's id.
 *
 * Discord's own description of 102 is "Event was cancelled", which is
 * misleading here: in the scheduled-event model "canceled" (status 4) is a
 * terminal status that also drops the event from the list endpoint, and the
 * audit action is specifically the DELETE endpoint (it fires a
 * `GUILD_SCHEDULED_EVENT_DELETE` Gateway event). Either way its `target_id`
 * names an event the team deliberately removed, which is exactly the case the
 * calendar should honor.
 *
 * Deliberately pure -- no bindings, no `fetch` -- so the payload shape is
 * unit-testable without Cloudflare's ambient types. `index.ts` owns the fetch.
 */

/** Discord's audit-log action type for a deleted guild scheduled event. */
export const GUILD_SCHEDULED_EVENT_DELETE = 102;

/** The subset of an audit-log entry this module reads. */
interface AuditLogEntry {
    action_type?: unknown;
    target_id?: unknown;
    /** The entry's own snowflake, used as the pagination cursor. */
    id?: unknown;
}

/** The subset of Discord's audit-log response this module reads. */
interface AuditLogResponse {
    audit_log_entries?: unknown;
}

/**
 * Collect the ids of events the guild audit log says were deleted.
 *
 * Returns an EMPTY set for anything unrecognisable rather than throwing: the
 * audit log is an enhancement layered on the archive's default
 * keep-everything behavior, so a malformed or absent payload must degrade to
 * "no deletions known" and leave the archive exactly as it was.
 *
 * WARNING: `target_id` is passed through opaquely -- any non-empty string is
 * accepted, with no attempt to validate that it names a scheduled event. An id
 * that names something else simply never matches an event id in the archive,
 * which is harmless, whereas rejecting an id that IS an event would silently
 * keep a deleted event on the calendar. Match ids, not shapes.
 */
export function parseDeletedEventIds(payload: unknown): Set<string> {
    return new Set(parseDeletedEventEntries(payload).map((entry) => entry.id));
}

/** Per-entry id and snowflake, which is what makes a paging cursor possible. */
export interface DeletedEventEntry {
    id: string;
    /**
     * The audit entry's own snowflake, or null when it is missing or malformed.
     *
     * WARNING: Discord's audit-log entries normally carry `id`. A payload without
     * one is still parsed for its deleted ids -- losing them would keep real
     * deletions on the calendar -- but it cannot move a paging cursor, so the
     * caller must stop paging rather than loop on the same page forever.
     */
    snowflake: string | null;
}

/**
 * Every deletion entry in a page, with the snowflakes needed to page backwards.
 *
 * Discord's audit-log pagination is `before=<entry id>`. Entries come back
 * newest-first, so each page is one step further into the past. The reconciler
 * walks back from the newest entry to a recorded watermark, so a deletion that
 * happened during a busy week cannot be pushed off a single page of 100.
 */
export function parseDeletedEventEntries(payload: unknown): DeletedEventEntry[] {
    const entries = (payload as AuditLogResponse | null | undefined)?.audit_log_entries;
    if (!Array.isArray(entries)) return [];

    const parsed: DeletedEventEntry[] = [];
    for (const raw of entries) {
        if (typeof raw !== "object" || raw === null) continue;
        const entry = raw as AuditLogEntry;
        if (typeof entry.action_type !== "number" || entry.action_type !== GUILD_SCHEDULED_EVENT_DELETE) continue;
        if (typeof entry.target_id === "string" && entry.target_id) {
            parsed.push({
                id: entry.target_id,
                snowflake: typeof entry.id === "string" && /^\d{15,20}$/.test(entry.id) ? entry.id : null,
            });
        }
    }
    return parsed;
}

function parseSnowflakeBigInt(value: string): bigint | null {
    if (!/^\d+$/.test(value)) return null;
    try {
        return BigInt(value);
    } catch {
        return null;
    }
}

/**
 * Compare two snowflakes chronologically using BigInt (Discord snowflakes
 * exceed Number.MAX_SAFE_INTEGER), with lexical fallback for non-numeric input.
 */
export function compareSnowflakes(a: string, b: string): number {
    const ba = parseSnowflakeBigInt(a);
    const bb = parseSnowflakeBigInt(b);
    if (ba !== null && bb !== null) {
        return ba < bb ? -1 : ba > bb ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Whether a page of deletions reaches back far enough to stop paging.
 *
 * The watermark is the snowflake of the newest entry seen on the previous run.
 * Discord snowflakes are chronological, so comparing them as BigInt orders
 * audit entries exactly as Discord does without IEEE-754 precision loss. A page
 * whose OLDEST entry is still newer than the watermark has not reached known
 * ground yet, so another page is needed.
 *
 * Returns true when paging should stop: which is also the case when any snowflake
 * is missing, because the alternative is looping on the same page.
 */
export function pageReachedWatermark(snowflakes: (string | null)[], watermark: string | null): boolean {
    if (watermark === null) return false;
    const known = parseSnowflakeBigInt(watermark);
    if (known === null) return true;
    let oldest: bigint | null = null;
    for (const snowflake of snowflakes) {
        if (snowflake === null) return true;
        const value = parseSnowflakeBigInt(snowflake);
        if (value === null) return true;
        if (oldest === null || value < oldest) oldest = value;
    }
    if (oldest === null) return true;
    return oldest <= known;
}

/**
 * The newest snowflake in a page, which becomes the next run's watermark.
 *
 * Returns the previous watermark when the page has no usable snowflakes, so a
 * malformed response cannot move the cursor backwards and re-read old pages.
 */
export function newestSnowflake(snowflakes: (string | null)[], previous: string | null): string | null {
    let newest: bigint | null = null;
    let asString: string | null = null;
    for (const snowflake of snowflakes) {
        if (snowflake === null) continue;
        const value = parseSnowflakeBigInt(snowflake);
        if (value === null) continue;
        if (newest === null || value > newest) {
            newest = value;
            asString = snowflake;
        }
    }
    return asString ?? previous;
}
