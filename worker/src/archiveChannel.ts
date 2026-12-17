/**
 * The durable event archive, stored as messages in a Discord channel.
 *
 * WHY THIS EXISTS. The event history used to live in exactly one KV value that
 * was rewritten in full on every cache miss. A single bad write, a lost key, or
 * a shape change destroyed it permanently, with no second copy to rebuild from.
 * This module defines the second copy: one Discord message per event, in an
 * officer-only channel, which is the AUTHORITY. KV is demoted to a cache that
 * can be thrown away and rebuilt (see `loadEvents` in index.ts).
 *
 * Deliberately pure -- no bindings, no `fetch`, no KV -- so the message format
 * and the reconciliation diff are unit-testable without Cloudflare's ambient
 * types. index.ts owns the HTTP and KV concerns.
 *
 * MESSAGE FORMAT. Each message carries a YAML block for humans and a JSON block
 * that is the actual record:
 *
 *     <!-- autoboat-archive:v1 -->
 *     **Event Name** | starts 2026-11-30T19:00:00-05:00
 *     ```yaml
 *     name: "Event Name"        <- display only, NEVER parsed back
 *     ```
 *     ```json
 *     {"id":"123",...}          <- the record, parsed on every read
 *     ```
 *
 * WARNING: YAML is NOT the storage encoding, and that is deliberate. YAML's
 * implicit typing is lossy in exactly the ways that would corrupt an archive: an
 * unquoted `yes` becomes a boolean, `2026-11-30` becomes a date, `01234` becomes
 * an octal-or-string depending on the parser, and `null`/`~` collapse. JSON has
 * no implicit types and needs no parser, so it is the only safe choice for the
 * one copy of the team's history. The YAML block exists because officers read
 * this channel by hand.
 */

import type { CalendarEvent } from "./events";

/**
 * First line of every message this Worker owns.
 *
 * WARNING: The marker is how the channel is filtered. Anything without it is
 * ignored and never edited or deleted, so officers can talk in the channel
 * without the reconciler treating their messages as data. The trailing `v1` is
 * a format version, so a future change is detectable rather than silently
 * misparsed.
 */
export const ARCHIVE_MARKER = "<!-- autoboat-archive:v1 -->";

/**
 * KV key holding the "the channel has been seeded" flag.
 *
 * WARNING: The channel must NOT be treated as authoritative until this flag is
 * set. Before seeding, the channel is empty while KV holds the whole history, so
 * treating it as the source of truth would read "no history" and rebuild the
 * cache to match -- destroying exactly what this change exists to protect. See
 * `parseSeedFlag`.
 */
export const ARCHIVE_SEEDED_KEY = "archive:seeded:v1";

/**
 * Discord's maximum embed description length.
 *
 * A record that does not fit is FAILED and logged rather than truncated: a
 * truncated record would restore as corrupt data, which is worse than an event
 * the archive skipped announcing loudly.
 */
export const MAX_EMBED_DESCRIPTION = 4096;

/** The subset of a Discord message this module reads. */
export interface ArchiveDiscordMessage {
    id: string;
    content: string;
    embeds?: { description?: string | null }[] | null;
}

/** An event recovered from a channel message, with the message it came from. */
export interface ArchivedEvent {
    messageId: string;
    event: CalendarEvent;
}

/** The `content`/`embeds` pair a create or edit sends to Discord. */
export interface ArchiveMessagePayload {
    content: string;
    embeds: { description: string }[];
    /**
     * WARNING: Event names are arbitrary user input and Discord renders mentions
     * in message content. An event called "@everyone cleanup" would ping the
     * server from the archive. Parsing no mentions at all is the only safe
     * setting for a channel that mirrors user-supplied text.
     */
    allowed_mentions: { parse: never[] };
}

/**
 * Recursively sort object keys so two equivalent records serialize identically.
 *
 * This is what the "has this event changed" comparison uses, INSTEAD of a hash.
 * A hash risks a silent collision, and a collision here means an edit is never
 * written to the authority. Comparing canonical strings is exact and costs
 * nothing at this scale.
 */
function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortValue);
    if (value === null || typeof value !== "object") return value;
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        const next = source[key];
        // JSON.stringify drops undefined-valued keys; dropping them here too
        // keeps an absent field equivalent to an explicitly-undefined one.
        if (next !== undefined) sorted[key] = sortValue(next);
    }
    return sorted;
}

/** Stable one-line JSON for an event record. Used for storage and comparison. */
export function canonicalRecord(event: CalendarEvent): string {
    return JSON.stringify(sortValue(event));
}

/** Quote a YAML scalar so no reader (or future parser) can misread its type. */
function yamlString(value: string): string {
    const escaped = value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n")
        .replace(/```/g, "\\u0060\\u0060\\u0060");
    return `"${escaped}"`;
}

/** Neutralize line breaks and triple backticks in the display summary line. */
function sanitizeSummaryText(value: string): string {
    return value.replace(/[\r\n]+/g, " ").replace(/```/g, "\\`\\`\\`");
}

/** The display-only YAML block. Readable, never parsed back. */
export function renderYaml(event: CalendarEvent): string {
    const lines = [
        `id: ${yamlString(event.id)}`,
        `name: ${yamlString(event.name)}`,
        `starts: ${yamlString(event.start)}`,
        `ends: ${event.end === null ? "null" : yamlString(event.end)}`,
        `status: ${yamlString(event.status)}`,
        `audience: ${yamlString(event.audience)}`,
        `location: ${event.location === null ? "null" : yamlString(event.location)}`,
        `channelId: ${event.channelId === null ? "null" : yamlString(event.channelId)}`,
        `recurring: ${event.recurrenceRule === null ? "null" : yamlString(event.recurrenceRule)}`,
    ];
    if (event.cancelledDates.length === 0) {
        lines.push("cancelledDates: []");
    } else {
        lines.push("cancelledDates:");
        for (const date of event.cancelledDates) lines.push(`  - ${yamlString(date)}`);
    }
    // Display-only, and only when a bound exists: an unbounded event has no
    // such property (see the note on `CalendarEvent.stopOn`), and a legacy
    // archived record has no such property either.
    if (typeof event.stopOn === "string") lines.push(`stopOn: ${yamlString(event.stopOn)}`);
    return lines.join("\n");
}

/**
 * Escape a JSON document so it cannot terminate its own code fence.
 *
 * A triple backtick inside a JSON string would end the ```json fence early and
 * break parsing. The backtick has a fully valid JSON escape, so the record stays
 * byte-for-byte equivalent after `JSON.parse` while the fence survives.
 */
function escapeFenceBreakers(json: string): string {
    return json.replace(/```/g, "\\u0060\\u0060\\u0060");
}

/** Build the Discord message that archives one event. */
export function renderArchiveMessage(event: CalendarEvent): ArchiveMessagePayload {
    const description = [
        "```yaml",
        renderYaml(event),
        "```",
        "```json",
        escapeFenceBreakers(canonicalRecord(event)),
        "```",
    ].join("\n");

    // WARNING: The record goes in the MESSAGE CONTENT as well as the embed, and this
    // is not redundancy. Discord SILENTLY STRIPS embeds when the bot lacks
    // EMBED_LINKS: the message is accepted, the text arrives, and the embed is
    // quietly dropped. A reader that only looked at embeds then saw "no
    // messages parsed" while the channel plainly held them -- nine messages,
    // zero parsed. Content always survives, so it is the primary copy and the
    // embed is the pretty one.
    const record = escapeFenceBreakers(canonicalRecord(event));
    return {
        content: [
            `${ARCHIVE_MARKER}\n**${sanitizeSummaryText(event.name)}** | starts ${sanitizeSummaryText(event.start)}`,
            "```yaml",
            renderYaml(event),
            "```",
            "```json",
            record,
            "```",
        ].join("\n"),
        embeds: [{ description }],
        allowed_mentions: { parse: [] },
    };
}

/** Discord's maximum message content length. */
export const MAX_CONTENT_LENGTH = 2000;

/**
 * Whether a rendered message fits what Discord will actually accept.
 *
 * WARNING: Content is the binding constraint now that it carries the record, and it
 * is far tighter than the embed (2000 vs 4096). An oversized message is
 * REJECTED by Discord, so it is checked before sending rather than truncated.
 */
export function payloadFits(payload: ArchiveMessagePayload): boolean {
    if (payload.content.length > MAX_CONTENT_LENGTH) return false;
    return payload.embeds.every((embed) => embed.description.length <= MAX_EMBED_DESCRIPTION);
}

/**
 * Pull the JSON record fence from a message body or embed description.
 *
 * Uses the LAST ```json fence (and after any ```yaml block when present) so a
 * crafted event name or location in the display section cannot spoof the record
 * ahead of the real JSON block.
 */
function extractJsonRecord(description: string): string | null {
    const yamlStart = description.indexOf("```yaml\n");
    let searchFrom = 0;
    if (yamlStart !== -1) {
        const yamlEnd = description.indexOf("```", yamlStart + "```yaml\n".length);
        if (yamlEnd !== -1) searchFrom = yamlEnd + 3;
    }
    const scoped = description.slice(searchFrom);
    const pattern = /```json\n([\s\S]*?)```/g;
    let last: string | null = null;
    for (const match of scoped.matchAll(pattern)) {
        if (match[1] !== undefined) last = match[1];
    }
    return last;
}

/**
 * Minimal shape check on a parsed record.
 *
 * WARNING: Deliberately structural rather than exhaustive. The point is to keep
 * an officer's hand-written message (or a record from a future format) out of the
 * merge, not to reject every odd value -- an over-strict check would silently
 * drop a real event, which is the failure this whole design exists to prevent.
 */
function isCalendarEventLike(value: unknown): value is CalendarEvent {
    if (typeof value !== "object" || value === null) return false;
    const record = value as Record<string, unknown>;
    return (
        typeof record.id === "string" &&
        record.id.length > 0 &&
        typeof record.name === "string" &&
        typeof record.start === "string" &&
        typeof record.status === "string" &&
        Array.isArray(record.cancelledDates)
    );
}

/**
 * Recover an event from one channel message.
 *
 * Returns null for anything that is not a well-formed archive message, which the
 * caller must treat as "ignore this message". It must NEVER be treated as "this
 * event does not exist": an unparseable message stays in the channel untouched
 * (see `diffArchive`, which only deletes messages it was able to read).
 */
export function parseArchiveMessage(message: ArchiveDiscordMessage): ArchivedEvent | null {
    if (!message.content.includes(ARCHIVE_MARKER)) return null;
    // Content FIRST: it survives a stripped embed. The embed is a fallback for
    // messages posted before the content copy existed.
    const sources = [message.content];
    const description = message.embeds?.[0]?.description;
    if (typeof description === "string") sources.push(description);
    let record: string | null = null;
    for (const source of sources) {
        record = extractJsonRecord(source);
        if (record !== null) break;
    }
    if (record === null) return null;
    try {
        const parsed = JSON.parse(record) as unknown;
        if (!isCalendarEventLike(parsed)) return null;
        return { messageId: message.id, event: parsed };
    } catch {
        return null;
    }
}

/**
 * Recover every archived event from a channel read.
 *
 * Duplicates are possible (two overlapping reconciles both posting, or a human
 * copying a message), so the FIRST message for an id wins and the rest are left
 * for `diffArchive` to delete.
 */
export function parseArchiveChannel(messages: ArchiveDiscordMessage[]): ArchivedEvent[] {
    const byEvent = new Map<string, ArchivedEvent>();
    for (const message of messages) {
        const archived = parseArchiveMessage(message);
        if (archived === null) continue;
        if (!byEvent.has(archived.event.id)) byEvent.set(archived.event.id, archived);
    }
    return [...byEvent.values()];
}

/**
 * Every archived event, INCLUDING duplicate messages, in channel order.
 *
 * The reconciler needs the duplicates so it can delete them; `parseArchiveChannel`
 * collapses them, which is right for reading the archive but wrong for repairs.
 */
export function parseArchiveChannelWithDuplicates(messages: ArchiveDiscordMessage[]): ArchivedEvent[] {
    const parsed: ArchivedEvent[] = [];
    for (const message of messages) {
        const archived = parseArchiveMessage(message);
        if (archived !== null) parsed.push(archived);
    }
    return parsed;
}

/** What the channel needs in order to match the desired archive. */
export interface ArchiveDiff {
    /** Events with no message yet. */
    toPost: CalendarEvent[];
    /** Events whose record differs from the one already posted. */
    toEdit: { messageId: string; event: CalendarEvent }[];
    /** Message ids to remove: duplicates, deletions, and retention prunes. */
    toDelete: string[];
    /** Events already correct, so a no-op reconcile writes nothing. */
    unchanged: number;
}

/**
 * Compare the desired archive against what the channel currently holds.
 *
 * The desired set is always computed by the caller from ALL of KV, Discord's live
 * list, and the audit log -- so an entry here is authoritative even when Discord
 * no longer reports the event. That is what makes "past events never disappear"
 * true.
 *
 * WARNING: `existing` must come from `parseArchiveChannelWithDuplicates`, not the
 * collapsed read, or duplicates can never be cleaned up. Messages that failed to
 * parse are absent from it and therefore never appear in `toDelete`.
 */
export function diffArchive(desired: CalendarEvent[], existing: ArchivedEvent[]): ArchiveDiff {
    const wanted = new Map(desired.map((event) => [event.id, event]));
    const seen = new Set<string>();
    const toEdit: { messageId: string; event: CalendarEvent }[] = [];
    const toDelete: string[] = [];
    let unchanged = 0;

    for (const archived of existing) {
        const target = wanted.get(archived.event.id);
        if (target === undefined) {
            // No longer part of the archive: deleted in Discord, or pruned by
            // an explicitly configured retention window.
            toDelete.push(archived.messageId);
            continue;
        }
        if (seen.has(archived.event.id)) {
            // A duplicate. Keep the first message, drop the rest.
            toDelete.push(archived.messageId);
            continue;
        }
        seen.add(archived.event.id);
        if (canonicalRecord(target) === canonicalRecord(archived.event)) {
            unchanged++;
        } else {
            toEdit.push({ messageId: archived.messageId, event: target });
        }
    }

    return {
        toPost: desired.filter((event) => !seen.has(event.id)),
        toEdit,
        toDelete,
        unchanged,
    };
}

/**
 * Interpret the seed flag's stored value.
 *
 * Anything other than the exact sentinel reads as UNSET, which is the safe
 * direction: an unseeded channel is inert, whereas a wrongly-seeded one would
 * let an empty channel overwrite the cache.
 */
export function parseSeedFlag(value: unknown): boolean {
    return value === "1";
}
