/**
 * Parsing for the team's in-description `Stop-On:` convention.
 *
 * Discord's recurrence rule object documents `end` (and `count`) as fields that
 * "cannot be set by the client / application", so a series created from the
 * website cannot be given an end date through the API at all. Without one,
 * "weekly meetings through the end of the semester" is indistinguishable from
 * "weekly meetings forever" -- the month grid renders occurrences into every
 * future month and the `.ics` feed publishes a never-terminating RRULE.
 *
 * The team works around that the same way it works around per-occurrence
 * cancellations: a line in the description.
 *
 *     Location: **Lavery Hall 335**
 *     Stop-On: 2026-12-09
 *
 * The Worker turns the date into an RRULE `UNTIL` when it normalizes the event
 * (see `recurrence.ts`), so both consumers get the bound for free: the website
 * expands the rule (`expandRecurrences` in src/lib/discord.ts) and the feed
 * emits it verbatim. The line is stripped from the description on the way out,
 * exactly like a `Cancelled:` note.
 *
 * WARNING: "Stop-On" is INCLUSIVE. `Stop-On: 2026-12-09` means the meeting on
 * December 9th happens and nothing after it does. The UNTIL is therefore the
 * END of that day in the team's local calendar, not its midnight -- see
 * `stopOnUntil`.
 *
 * Deliberately pure -- no bindings, no `fetch` -- so the convention is
 * unit-testable without Cloudflare's ambient types. The reference year comes
 * from the caller (the event's own start time), matching `cancellations.ts`, so
 * parsing does not depend on today's date.
 */

import { stripNoteLines } from "./cancellations";

/**
 * The IANA zone the team writes calendar dates in.
 *
 * Dates in a description are wall-clock dates ("December 9th"), so turning one
 * into an instant requires knowing which calendar it belongs to. The team is
 * at Virginia Tech, and the Worker has no per-event zone to consult -- Discord
 * stores only instants -- so this is a single, explicit constant rather than a
 * guess at the server's or the browser's zone.
 */
export const TEAM_TIMEZONE = "America/New_York";

/**
 * Label prefixes that introduce a stop-on line.
 *
 * Matched permissively on purpose: `stop on`, `stops on`, `stop-on`, and
 * `repeat until` all read as the same instruction, and an officer writing the
 * description by hand in Discord should not have to remember the exact
 * spelling. The label is still required -- a bare date anywhere in the
 * description must NOT truncate a series.
 */
export const STOP_ON_LABEL_RE = /^\s*(?:stops?\s+on|stop-on|repeat(?:s)?\s+until)\s*[:\u2013\u2014-]\s*(.*)$/i;

const MONTHS: Readonly<Record<string, number>> = {
    january: 1,
    jan: 1,
    february: 2,
    feb: 2,
    march: 3,
    mar: 3,
    april: 4,
    apr: 4,
    may: 5,
    june: 6,
    jun: 6,
    july: 7,
    jul: 7,
    august: 8,
    aug: 8,
    september: 9,
    sep: 9,
    sept: 9,
    october: 10,
    oct: 10,
    november: 11,
    nov: 11,
    december: 12,
    dec: 12,
};

/** `December 9th 2026` / `Dec 9, 2026` / `December 9` (year optional). */
const MONTH_DAY_RE = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})?\b/gi;

/** `2026-12-09`. */
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * Build `YYYY-MM-DD`, or null when the parts are not a real calendar date
 * (rejects Feb 30, month 13, day 0, and so on). Round-trips through `Date` so
 * leap-year and month-length rules come from the platform.
 */
export function toIsoDate(year: number, month: number, day: number): string | null {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (year < 1970 || year > 9999) return null;
    if (month < 1 || month > 12) return null;
    if (day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
        return null;
    }
    return `${year}-${pad(month)}-${pad(day)}`;
}

/** True for a real `YYYY-MM-DD` date. Used by create validation. */
export function isIsoDate(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) return false;
    return toIsoDate(Number(match[1]), Number(match[2]), Number(match[3])) !== null;
}

/**
 * The calendar date an instant falls on in `timeZone`, as `YYYY-MM-DD`.
 *
 * Used to compare a stop-on date against the event's own start date without
 * mistaking an evening UTC instant for the following day.
 */
export function isoDateInTimeZone(value: Date, timeZone: string = TEAM_TIMEZONE): string | null {
    if (Number.isNaN(value.getTime())) return null;
    let parts: Intl.DateTimeFormatPart[];
    try {
        parts = new Intl.DateTimeFormat("en-US", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).formatToParts(value);
    } catch {
        // An unknown zone throws a RangeError; report "no date" rather than
        // letting a misconfiguration take down normalization.
        return null;
    }
    const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
    const year = Number(read("year"));
    const month = Number(read("month"));
    const day = Number(read("day"));
    return toIsoDate(year, month, day);
}

/**
 * Extract the last day of a series from an event description.
 *
 * Returns `YYYY-MM-DD` or null (no note, or nothing parseable in it). The
 * LATEST date wins when several are written: a stop-on is a single bound, and
 * silently keeping the first listed would end a series earlier than a reader
 * of the description would expect.
 *
 * A malformed note is ignored rather than throwing, matching the cancellation
 * parser: a typo must never take down the calendar.
 */
export function parseStopOnDate(description: string | null | undefined, referenceYear?: number | null): string | null {
    if (!description) return null;

    const fallbackYear =
        typeof referenceYear === "number" && Number.isInteger(referenceYear) && referenceYear >= 1970
            ? referenceYear
            : new Date().getUTCFullYear();

    const found: string[] = [];

    for (const rawLine of description.split(/\r?\n/)) {
        const label = rawLine.match(STOP_ON_LABEL_RE);
        if (!label) continue;
        const body = label[1] ?? "";

        for (const m of body.matchAll(ISO_DATE_RE)) {
            const iso = toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
            if (iso) found.push(iso);
        }

        for (const m of body.matchAll(MONTH_DAY_RE)) {
            const month = MONTHS[(m[1] ?? "").toLowerCase()];
            if (!month) continue;
            const year = m[3] ? Number(m[3]) : fallbackYear;
            const iso = toIsoDate(year, month, Number(m[2]));
            if (iso) found.push(iso);
        }
    }

    found.sort();
    return found.at(-1) ?? null;
}

/**
 * The instant of local midnight AFTER `isoDate` in `timeZone`, in epoch ms.
 *
 * Uses `Intl` so the zone's own offset (including the offset in effect on that
 * date, DST or not) comes from the platform rather than an assumed constant.
 */
function nextMidnightUtcMs(isoDate: string, timeZone: string): number | null {
    const [y, m, d] = isoDate.split("-").map(Number);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
    if (toIsoDate(y as number, m as number, d as number) === null) return null;

    let formatter: Intl.DateTimeFormat;
    try {
        formatter = new Intl.DateTimeFormat("en-US", {
            timeZone,
            hour12: false,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
    } catch {
        // Unknown zone (RangeError). Unbounded is a better failure than a
        // guessed offset.
        return null;
    }

    // Probe one nominal day after the named date, then correct by the
    // difference between the zone's wall clock and the probe. The correction is
    // the zone's offset, applied once.
    const provisional = Date.UTC(y as number, (m as number) - 1, (d as number) + 1, 0, 0, 0);
    const parts = formatter.formatToParts(new Date(provisional));
    const read = (type: Intl.DateTimeFormatPartTypes): number => {
        const value = parts.find((p) => p.type === type)?.value ?? "0";
        return Number(value);
    };
    // Some ICU builds render midnight as "24" with the previous day; `% 24`
    // normalizes that so the wall clock is read correctly.
    const wall = Date.UTC(
        read("year"),
        read("month") - 1,
        read("day"),
        read("hour") % 24,
        read("minute"),
        read("second"),
    );
    return provisional - (wall - provisional);
}

/**
 * Turn a `YYYY-MM-DD` into an RFC 5545 `UNTIL` value that INCLUDES that day.
 *
 * The returned instant is 1 ms before local midnight following the named date,
 * so an occurrence that starts at any time on that local day is `<= UNTIL` and
 * is included, while the next day's occurrence is excluded. RFC 5545 compares
 * UNTIL inclusively, and the `rrule` package agrees (verified against
 * occurrences exactly equal to UNTIL).
 *
 * Returns null for an unparseable date or an unknown time zone, so the caller
 * can fall back to an unbounded rule rather than emit a malformed UNTIL that
 * would make a calendar client reject the whole RRULE.
 */
export function stopOnUntil(isoDate: string, timeZone: string = TEAM_TIMEZONE): string | null {
    const endMs = nextMidnightUtcMs(isoDate, timeZone);
    if (endMs === null || !Number.isFinite(endMs)) return null;
    return new Date(endMs - 1)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
}

/** A stop-on date together with the UNTIL instant it produces. */
export interface StopOnBound {
    /** The last day of the series, `YYYY-MM-DD`. */
    date: string;
    /** RFC 5545 UTC date-time (no separators) suitable for `UNTIL`. */
    until: string;
}

/**
 * Parse a description into a stop-on bound, or null when it carries none.
 *
 * Convenience for the normalizer, which has all three inputs together.
 */
export function parseStopOnBound(
    description: string | null | undefined,
    referenceYear: number | null,
    timeZone: string = TEAM_TIMEZONE,
): StopOnBound | null {
    const date = parseStopOnDate(description, referenceYear);
    if (!date) return null;
    const until = stopOnUntil(date, timeZone);
    if (!until) return null;
    return { date, until };
}

/** Remove `Stop-On:` note lines from a description, returning null if empty. */
export function stripStopOnNote(description: string | null | undefined): string | null {
    return stripNoteLines(description, STOP_ON_LABEL_RE);
}

/**
 * Append a `Stop-On:` line, replacing any stop-on note already present.
 *
 * Written by the create form (and by anything else that schedules an event) so
 * the bound survives Discord: the description is the only field the API lets us
 * store it in. Replacing rather than appending keeps the invariant that a
 * description has at most one command line, which is what lets the parser pick
 * the latest date without two notes disagreeing.
 */
export function withStopOnLine(description: string | null, isoDate: string): string | null {
    const withoutNote = stripStopOnNote(description);
    return withoutNote ? `${withoutNote}\n\nStop-On: ${isoDate}` : `Stop-On: ${isoDate}`;
}
