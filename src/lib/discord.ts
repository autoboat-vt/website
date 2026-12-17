/**
 * Typed client for the AutoBoat Discord-events Cloudflare Worker.
 *
 * The Worker (see `worker/`) proxies Discord's
 *   GET /guilds/{guild_id}/scheduled-events
 * because that endpoint requires a bot token and doesn't support CORS.
 * This module fetches the Worker's single `GET /events` route and expands
 * Discord recurrences into concrete occurrences for a given time window (used
 * by the calendar month grid). The Worker converts Discord's structured
 * `recurrence_rule` object into an RRULE body (see `worker/src/recurrence.ts`);
 * this module only has to expand the resulting rule.
 *
 * Wire format notes:
 *  - The Worker returns `CalendarEvent[]` (a small, normalized shape --
 *    not Discord's raw GuildScheduledEvent).
 *  - Dates are ISO-8601 strings.
 *  - Events carry a `recurrenceRule` string in RFC 5545 RRULE form (without
 *    the leading `RRULE:` prefix) when the Discord event is recurring. That
 *    is the Worker's converted value, not Discord's raw `recurrence_rule`
 *    field (which is a structured object).
 *  - Discord event `status` arrives pre-mapped to a lowercase string.
 */

import { rrulestr } from "rrule";
import { stripCancelledNote } from "../../worker/src/cancellations";
import { stripStopOnNote } from "../../worker/src/stopOn";

/**
 * Base URL of the Discord-events Worker. Override per-environment with
 * `VITE_EVENTS_URL` (e.g. pointing at `wrangler dev` on localhost:8787).
 *
 * We read this from `globalThis.__VITE_EVENTS_URL__` (populated by Vite's
 * `define` in vite.config.ts) rather than `import.meta.env` so the source
 * parses under Jest's CJS runtime, where `import.meta` is a syntax error.
 */
declare global {
    // eslint-disable-next-line no-var
    var __VITE_EVENTS_URL__: string | undefined;
}

export const EVENTS_URL: string =
    globalThis.__VITE_EVENTS_URL__ || "https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev";

/**
 * Discord guild (server) ID whose scheduled events we're displaying. Public
 * config -- anyone in the guild can see this value. Used to deep-link event
 * chips to Discord (`https://discord.com/channels/{guildId}/{eventId}`).
 * Keep in sync with `DISCORD_GUILD_ID` in `worker/wrangler.jsonc`.
 */
export const DISCORD_GUILD_ID = "1017960606403416085";

/** One event as served by the Worker's `GET /events` route. */
export interface CalendarEvent {
    id: string;
    name: string;
    description: string | null;
    /** ISO-8601 start time. */
    start: string;
    /** ISO-8601 end time, or null. */
    end: string | null;
    status: "scheduled" | "active" | "completed" | "canceled";
    location: string | null;
    userCount: number | null;
    isRecurring: boolean;
    /** Fully-qualified CDN URL for the event's cover image, or null. */
    image: string | null;
    /** RFC 5545 RRULE body (without the leading "RRULE:" prefix), or null. */
    recurrenceRule: string | null;
    /**
     * The series' ORIGINAL start instant, which is the RRULE's `dtstart`.
     *
     * WARNING: NOT the same as `start`. Discord rolls a recurring event's
     * `scheduled_start_time` forward to the next upcoming occurrence, so
     * expanding from `start` generates only future meetings and every past one
     * vanishes. The Worker sends the rule's own anchor here instead. Absent
     * when it equals `start`.
     */
    seriesStart?: string;
    /**
     * Discord voice/stage channel hosting the event, or null for a channel-less
     * event (`EXTERNAL` events are not hosted in a channel).
     *
     * This is the only durable grouping signal on an event, and the calendar's
     * channel filter keys off it (see `eventChannels.ts`). Unlike `location` it
     * needs no description parsing -- Discord sets it directly.
     *
     * Optional on purpose: the field is read through `channelKeyFor`, which
     * falls back to the "no channel" bucket, so an older Worker that omits it
     * degrades to the channel-less group instead of failing validation and
     * dropping the event entirely. Featured here as `string | null` rather than
     * required so `isCalendarEvent` does not have to reject payloads without
     * it.
     */
    channelId?: string | null;
    /**
     * ISO `YYYY-MM-DD` dates whose occurrence is cancelled, parsed by the
     * Worker from the description's `Cancelled:` convention. Discord's API
     * cannot express per-occurrence exceptions, so this is the team's
     * workaround; `expandRecurrences` flags these occurrences as cancelled so
     * the grid can style them, and the `.ics` feed omits them. Always an
     * array.
     */
    cancelledDates: string[];
    /**
     * Last day of the series (`YYYY-MM-DD`) from the description's `Stop-On:`
     * convention, or null for a one-off or an unbounded series. The bound is
     * already present in `recurrenceRule` as `UNTIL`; this field is for display
     * and for prefilling an edit.
     */
    stopOn?: string | null;
}

/** A concrete instance of a CalendarEvent within a specific time window. */
export interface ExpandedOccurrence {
    /** The underlying Discord event. */
    event: CalendarEvent;
    /** Start of this specific occurrence. */
    start: Date;
    /** End of this specific occurrence (start + event duration, or same as start). */
    end: Date;
    /**
     * True when this specific occurrence appears in the event's
     * `cancelledDates` note. Distinct from `event.status === "canceled"`,
     * which marks the *whole series*. Cancelled occurrences are still
     * rendered (styled as cancelled) rather than omitted; the `.ics` feed
     * drops them via `EXDATE`.
     */
    isCancelled: boolean;
}

/** Errors raised by this module's network calls. */
export class DiscordError extends Error {
    readonly statusCode?: number;

    constructor(message: string, statusCode?: number) {
        super(message);
        this.name = "DiscordError";
        this.statusCode = statusCode;
    }
}

const FETCH_TIMEOUT_MS = 8_000;

/**
 * `fetch` collapses every transport-level failure into one opaque
 * `TypeError: NetworkError when attempting to fetch resource.` -- a DNS
 * failure, an offline tab, a connection reset, and a CORS rejection (the
 * response arrived but the browser refused to hand it to us) are all
 * indistinguishable from that message.
 *
 * WARNING: A CORS rejection is the one worth naming, because it is
 * self-inflicted and otherwise looks like a server outage: the Worker returns
 * 200 and the browser discards the response. That is exactly what happened when
 * the Worker echoed a fixed `Access-Control-Allow-Origin` instead of the
 * caller's origin -- production worked and local dev showed `NetworkError` for
 * every request. Distinguishing the case requires one opaque-mode probe of the
 * same URL: a CORS rejection still yields a readable response there, so an
 * opaque request that succeeds while a normal one failed can only mean the
 * browser blocked the response we already received.
 */
function networkErrorMessage(url: string, cause: unknown): string {
    return (
        `Couldn't reach the events service at ${url}. ` +
        `If the site loads in production but not here, the Worker's ALLOWED_ORIGIN ` +
        `list is missing this origin (browser error: ${cause instanceof Error ? cause.message : String(cause)}).`
    );
}

/** True when `url` responds to an opaque request, i.e. the failure is CORS and
 * not connectivity. Exported for tests. */
export async function probeReachableIgnoringCors(url: string): Promise<boolean> {
    try {
        await fetch(url, { mode: "no-cors", cache: "no-store" });
        return true;
    } catch {
        return false;
    }
}

/**
 * Fetch + JSON-parse with a hard timeout and a caller-supplied abort signal,
 * mirroring the wrapper in `src/lib/telemetry.ts`.
 */
async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted) {
            controller.abort();
        } else {
            signal.addEventListener("abort", onCallerAbort, { once: true });
        }
    }
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await fetch(url, {
                headers: { Accept: "application/json" },
                mode: "cors",
                // The worker sends `Cache-Control: public, max-age=<TTL>`; without
                // no-store the browser would serve its own cached response and the
                // calendar's background polls would never see fresher data.
                cache: "no-store",
                signal: controller.signal,
            });
        } catch (cause) {
            // A caller-driven abort is a normal control path, not a failure --
            // rethrow so the caller's `signal.aborted` check still recognizes it.
            if (controller.signal.aborted) throw cause;
            const reachable = await probeReachableIgnoringCors(url);
            throw new DiscordError(
                reachable
                    ? `The browser blocked the events response (CORS) from origin ${window.location.origin}. ` +
                          `Add that exact string to ALLOWED_ORIGIN in worker/wrangler.jsonc and redeploy the Worker ` +
                          `(cd worker && npx wrangler deploy). Note that localhost and 127.0.0.1 are DIFFERENT ` +
                          `origins to CORS, so both must be listed.`
                    : networkErrorMessage(url, cause),
            );
        }
        if (!response.ok) {
            throw new DiscordError(
                `Events request failed with status ${response.status} (${response.statusText})`,
                response.status,
            );
        }
        try {
            return (await response.json()) as T;
        } catch {
            throw new DiscordError("Events response was not valid JSON");
        }
    } finally {
        clearTimeout(timer);
        if (signal) {
            signal.removeEventListener("abort", onCallerAbort);
        }
    }
}

/**
 * Guard for one element of the Worker's `GET /events` payload.
 *
 * `recurrenceRule` is validated as well as its type: the Worker sends an
 * RFC 5545 RRULE body without the `RRULE:` prefix, so anything that doesn't
 * start with `FREQ=` is not a usable rule. Accepting it here would put a
 * value into `CalendarEvent` that `rrulestr` then throws on, which
 * `expandRecurrences` swallows into a single-occurrence fallback -- a silent
 * wrong result rather than a visibly broken event.
 */
function isCalendarEvent(value: unknown): value is CalendarEvent {
    if (typeof value !== "object" || value === null) return false;
    const e = value as Record<string, unknown>;
    return (
        typeof e.id === "string" &&
        typeof e.name === "string" &&
        typeof e.start === "string" &&
        (e.end === null || typeof e.end === "string") &&
        (e.location === null || e.location === undefined || typeof e.location === "string") &&
        (e.description === null || e.description === undefined || typeof e.description === "string") &&
        (e.stopOn === undefined || e.stopOn === null || typeof e.stopOn === "string") &&
        typeof e.status === "string" &&
        typeof e.isRecurring === "boolean" &&
        (e.recurrenceRule === null || (typeof e.recurrenceRule === "string" && /^FREQ=/i.test(e.recurrenceRule))) &&
        // Tolerate an absent field (older Worker) but reject a wrong-typed
        // one, which would throw during expansion instead of degrading.
        (e.cancelledDates === undefined ||
            (Array.isArray(e.cancelledDates) && e.cancelledDates.every((d) => typeof d === "string"))) &&
        // Absent on an unadvanced series; a bad value would produce an
        // invalid dtstart, so a wrong type is rejected rather than trusted.
        (e.seriesStart === undefined || typeof e.seriesStart === "string")
    );
}

/**
 * `YYYY-MM-DD` for a Date's **local** calendar day.
 *
 * Cancellation notes are written the way the grid displays them, so matching
 * has to use local components -- `toISOString()` would shift an evening
 * meeting onto the next day and silently miss the exclusion.
 */
function localDateKey(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * True when a location value is a URL rather than a physical place.
 *
 * The team's `Location:` line holds either a place ("Lavery Hall 335") or a
 * link (a Zoom room, a Discord voice channel, a Google Maps pin). Links get
 * rendered as a clickable anchor instead of being geocoded -- Nominatim can
 * never resolve them, so geocoding would burn a request per modal open and
 * render nothing.
 */
export function isLocationUrl(location: string): boolean {
    return /^https?:\/\/\S+$/i.test(location.trim());
}

/**
 * Extract the physical location from the free-text Discord event description,
 * and remove the matched line from the description so the location isn't
 * rendered twice (once in the event modal's location row, again in the body).
 *
 * Used because the team's events are structured as voice-channel events (so
 * role scoping can be applied during signup), which leaves Discord's native
 * `entity_metadata.location` empty; the meetup location is written into the
 * description instead.
 *
 * WARNING: The ONLY accepted form is a labeled line: `Location: <value>`, or
 * `Where:` as a synonym. `<value>` is either a place or a URL. Anything else
 * means the event has no location -- do NOT reintroduce a "first bold span"
 * or similar guess. The team bolds emphasis too
 * (`**This event is completely optional.**`), and inferring from an
 * unlabeled span rendered that sentence as the venue (and mapped it).
 *
 * Returns `{ location, description }`. `location` is null when no labeled
 * line is present. `description` is null when nothing meaningful remains
 * after the line is removed.
 */
export function extractLocationFromDescription(description: string | null): {
    location: string | null;
    description: string | null;
} {
    if (!description) return { location: null, description };

    // Strip Discord bold/underline markers (``**x**``, ``__x__``) so the
    // result is a clean string for display and geocoding.
    const clean = (s: string) => s.replace(/\*\*|__/g, "").trim();

    const lines = description.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = (lines[i] ?? "").match(/^\s*(?:location|where)\s*[:\u2013\u2014-]\s*(.+)$/i);
        if (m?.[1]) {
            const value = clean(m[1]);
            const rest = lines
                .filter((_, j) => j !== i)
                .join("\n")
                .replace(/\n{3,}/g, "\n\n")
                .trim();
            return { location: value || null, description: rest || null };
        }
    }

    return { location: null, description };
}

/**
 * Fetch the current events list from the Worker.
 *
 * Returns an empty array when the payload is structurally invalid (rather
 * than throwing) so the calendar can fall back to its "no events" state.
 * Throws `DiscordError` on network/HTTP errors so the page can surface a
 * specific message.
 *
 * `isRecurring` is derived from `recurrenceRule` rather than trusted: the two
 * are redundant, and a payload where they disagree (or where a rule survives
 * the guard but is still unparseable) would otherwise render event chips as
 * recurring while their occurrences silently collapse to a single one.
 */
export async function fetchEvents(signal?: AbortSignal, baseUrl: string = EVENTS_URL): Promise<CalendarEvent[]> {
    const data = await fetchJson<unknown>(`${baseUrl}/events`, signal);
    if (!Array.isArray(data)) return [];
    return data.filter(isCalendarEvent).map((raw) => {
        const ev =
            raw.isRecurring === (raw.recurrenceRule !== null)
                ? raw
                : { ...raw, isRecurring: raw.recurrenceRule !== null };
        // WARNING: The description is cleaned on EVERY event, not only when the
        // location is missing. The Worker strips its own note lines before
        // serving, but a site deploy can land ahead of a Worker deploy, and the
        // older Worker sends the raw convention through -- which is how
        // "Stop-On: ..." ended up rendered in the modal body. Doing it here
        // makes the page correct against either Worker version, and is a no-op
        // once the Worker has already stripped them.
        const cleaned = extractLocationFromDescription(stripStopOnNote(stripCancelledNote(ev.description)));
        return {
            ...ev,
            location: ev.location ?? cleaned.location,
            description: cleaned.description,
        };
    });
}

/** Build the Discord URL for an event chip's "View in Discord" link. */
export function discordEventUrl(event: CalendarEvent): string {
    return `https://discord.com/channels/${DISCORD_GUILD_ID}/${event.id}`;
}

/**
 * Absolute URL of the Worker's iCalendar feed (`GET /calendar.ics`). This is
 * the URL users subscribe to from a calendar app, and the one the
 * subscription buttons on the calendar page point at.
 */
export const EVENTS_ICS_URL = `${EVENTS_URL}/calendar.ics`;

/**
 * Rewrite a feed URL to the `webcals://` scheme. Clicking a `webcals://` link
 * hands the URL to the OS's registered calendar app (Apple Calendar, Outlook
 * on Windows/macOS) instead of the browser downloading the file.
 *
 * Uses the secure `webcals://` form, not `webcal://`: the plain form is
 * increasingly rejected by OS handlers and apps. Idempotent -- a URL that is
 * already `webcals://` is returned unchanged.
 */
export function toWebcal(url: string): string {
    return url.replace(/^https?:\/\//, "webcals://");
}

/**
 * The unfiltered public feed URL in `webcals://` form. See `toWebcal`.
 */
export function webcalUrl(): string {
    return toWebcal(EVENTS_ICS_URL);
}

/**
 * Append a channel filter to a feed URL: `?channels=<id>,<id>`.
 *
 * The Worker's event routes accept this query parameter and keep only events
 * whose Discord channel id is in the list, so a user can subscribe to just
 * their subteam's events without a separate feed per subteam.
 *
 * An EMPTY list returns the URL unchanged rather than sending `?channels=`, so
 * "no selection" and "everything" stay the same URL (and the same cache key).
 * A blank value would also be read as no filter by the Worker, but omitting it
 * keeps the generated URL clean and identical to the unfiltered feed.
 */
export function withChannelFilter(url: string, channelIds: readonly string[]): string {
    if (channelIds.length === 0) return url;
    return `${url}?channels=${channelIds.map((id) => encodeURIComponent(id)).join(",")}`;
}

/**
 * Base URL for the officer routes. Passing this to `fetchEvents` as its
 * `baseUrl` reads `/officers/events`; `OFFICERS_ICS_URL` below is the feed.
 *
 * WARNING: **Not a secret.** The Worker serves these routes to anyone who requests
 * them; there is no key, token, or login. This is an unguessable *address*,
 * not a protected one -- sharing the link shares the officer calendar. Treat
 * the URL itself as the thing to rotate if it spreads.
 */
export const OFFICERS_URL = `${EVENTS_URL}/officers`;

/**
 * Absolute URL of the officer iCalendar feed (`GET /officers/calendar.ics`),
 * which includes events the public feed hides. See `OFFICERS_URL` for the
 * security caveat.
 */
export const OFFICERS_ICS_URL = `${OFFICERS_URL}/calendar.ics`;

/** The officer feed URL in `webcals://` form. See `toWebcal`. */
export function officersWebcalUrl(): string {
    return toWebcal(OFFICERS_ICS_URL);
}

/**
 * Expand Discord events into concrete occurrences intersecting `[from, to]`.
 *
 * Non-recurring events produce a single occurrence (the event itself) when
 * their [start, end] interval overlaps the window. Recurring events are
 * expanded via their RRULE: every recurrence inside the window becomes one
 * occurrence, each shifted by the same start/end duration as the base event.
 *
 * The output is sorted by occurrence start time.
 *
 * Per-occurrence cancellations (the description's `Cancelled:` notes) are
 * emitted like any other occurrence but with `isCancelled: true`. They are
 * NOT dropped here: a called-off meeting is worth showing, styled so the
 * change is obvious. The `.ics` feed takes the opposite approach and omits
 * them.
 *
 * Cancelled series are clipped at `now` (see the note in the recurring branch).
 * `now` is injectable so that clip is deterministic under test; callers that
 * already track a clock should pass theirs rather than let the default drift.
 */
export function expandRecurrences(
    events: CalendarEvent[],
    from: Date,
    to: Date,
    now: Date = new Date(),
): ExpandedOccurrence[] {
    const out: ExpandedOccurrence[] = [];
    const fromMs = from.getTime();
    const toMs = to.getTime();
    const nowMs = now.getTime();

    for (const event of events) {
        const baseStart = new Date(event.start);
        const baseEnd = event.end ? new Date(event.end) : baseStart;
        if (Number.isNaN(baseStart.getTime()) || Number.isNaN(baseEnd.getTime())) {
            continue; // Skip events with malformed dates rather than throwing.
        }
        const durationMs = baseEnd.getTime() - baseStart.getTime();

        if (event.isRecurring && event.recurrenceRule) {
            try {
                // `event.recurrenceRule` is the RRULE body the Worker already
                // derived from Discord's structured `recurrence_rule` object
                // (see worker/src/recurrence.ts); rrulestr expects the full
                // value, so prepend the property name.
                //
                // WARNING: dtstart must be the SERIES start, not the event's
                // start. Discord rolls `scheduled_start_time` forward to the
                // next occurrence, so anchoring on it would generate only
                // future meetings and silently erase the series' past from the
                // grid. The Worker sends the rule's own anchor as `seriesStart`.
                const seriesStart = event.seriesStart ? new Date(event.seriesStart) : null;
                const dtstart = seriesStart !== null && !Number.isNaN(seriesStart.getTime()) ? seriesStart : baseStart;
                const rule = rrulestr(`RRULE:${event.recurrenceRule}`, { dtstart });
                // A cancelled series is a historical record, not a live one.
                // Discord's CANCELED status is terminal and its RRULE carries
                // no UNTIL (the rule's `end` is not settable), so expanding it
                // to the window end would paint struck-through chips on every
                // occurrence in every future month, forever. Stop at `now`:
                // the occurrences that already happened stay visible (the
                // cancellation is worth seeing), later ones are not generated.
                const cutoffMs = event.status === "canceled" ? Math.min(toMs, nowMs) : toMs;
                if (cutoffMs < fromMs) continue;
                // Occurrences listed in the description's `Cancelled:` notes
                // are still emitted, but flagged. Discord has no
                // per-occurrence exception field, so this text convention is
                // the only way to express one; the Worker parses it into
                // `cancelledDates`. The grid styles these as cancelled so the
                // change is visible, while the .ics feed drops them via
                // EXDATE (a subscriber should not see a called-off meeting).
                const cancelled = new Set(event.cancelledDates ?? []);
                for (const occurrenceStart of rule.between(from, new Date(cutoffMs), true)) {
                    out.push({
                        event,
                        start: occurrenceStart,
                        end: new Date(occurrenceStart.getTime() + durationMs),
                        isCancelled: cancelled.size > 0 && cancelled.has(localDateKey(occurrenceStart)),
                    });
                }
            } catch {
                // Malformed RRULE -- fall back to a single occurrence at the
                // base start time so the event at least shows up once.
                if (baseStart.getTime() <= toMs && baseEnd.getTime() >= fromMs) {
                    out.push({ event, start: baseStart, end: baseEnd, isCancelled: false });
                }
            }
        } else if (baseStart.getTime() <= toMs && baseEnd.getTime() >= fromMs) {
            out.push({ event, start: baseStart, end: baseEnd, isCancelled: false });
        }
    }

    out.sort((a, b) => a.start.getTime() - b.start.getTime());
    return out;
}

/**
 * Human-readable description of how often an event repeats, e.g.
 * "Every week on Wednesday" or "Every 2 weeks on Wednesday". Returns null for
 * a non-recurring event (or one whose rule is missing/unparseable), so callers
 * can render a conditional line without re-checking `isRecurring`.
 *
 * The phrasing comes from the `rrule` package's own `toText()`, which already
 * handles the whole grammar (intervals, ordinal weekdays, month+day, and the
 * "every weekday" special case) and stays in sync with the expansion logic
 * above rather than duplicating a translation table here. Its lowercase
 * sentence is capitalized for display; the rule's punctuation is left alone.
 *
 * WARNING: The rule's own "until ..." tail is REMOVED here, never reworded. A
 * `Stop-On` bound is the instant of local midnight AFTER the named day (which
 * is what makes the convention inclusive), so `toText()` renders it in UTC as
 * the following day -- "until December 10" for a series that stops on Dec 9.
 * Rather than argue with that here, the end date is surfaced on the modal's
 * DATE row ("until December 9, 2026"), where it reads as the answer to "when
 * does this run to"; this line stays purely about the cadence ("every week on
 * Wednesday"). `describeSeriesEnd` supplies the date.
 */
export function describeRecurrence(event: CalendarEvent): string | null {
    if (!event.isRecurring || !event.recurrenceRule) return null;
    // Require an explicit FREQ. `rrulestr` does not throw on a rule without
    // one -- it silently defaults to YEARLY -- which would describe a
    // malformed rule as "Every year" instead of admitting we don't know.
    if (!/^FREQ=/i.test(event.recurrenceRule)) return null;
    try {
        const baseStart = new Date(event.start);
        const seriesStart = event.seriesStart ? new Date(event.seriesStart) : null;
        const dtstart = seriesStart !== null && !Number.isNaN(seriesStart.getTime()) ? seriesStart : baseStart;
        const rule = rrulestr(`RRULE:${event.recurrenceRule}`, { dtstart });
        const text = rule
            .toText()
            .trim()
            .replace(/\s+until\s+.+$/i, "");
        if (!text) return null;
        return text.charAt(0).toUpperCase() + text.slice(1);
    } catch {
        // Same posture as expandRecurrences: an unparseable rule degrades to
        // "no description" rather than surfacing an error to the user.
        return null;
    }
}

/**
 * The last day of a repeating series, formatted for display, or null.
 *
 * WARNING: `stopOn` is the description's `Stop-On:` convention, which is a LOCAL
 * calendar date and is INCLUSIVE -- a meeting that day still happens. It is
 * preferred over the rule's `UNTIL` because that instant is the following
 * local midnight rendered in UTC, so deriving the date from it would claim the
 * series runs a day longer than the officer chose. A rule bounded some other
 * way (a hand-written `UNTIL` with no note) still gets a date, read as the
 * occurrence it actually stops at.
 */
export function describeSeriesEnd(event: CalendarEvent): string | null {
    if (!event.isRecurring) return null;
    const fromNote = formatCalendarDate(event.stopOn);
    if (fromNote) return fromNote;
    if (!event.recurrenceRule || !/^FREQ=/i.test(event.recurrenceRule)) return null;
    const match = /;UNTIL=(\d{4})(\d{2})(\d{2})T/i.exec(event.recurrenceRule);
    if (!match) return null;
    return formatCalendarDate(`${match[1]}-${match[2]}-${match[3]}`);
}

/**
 * Format a `YYYY-MM-DD` as "December 9, 2026" for display, or null.
 *
 * Built in UTC on purpose: the date is already a local calendar date, so
 * formatting it in the viewer's zone would shift it by a day for anyone west
 * of the team.
 */
export function formatCalendarDate(isoDate: string | null | undefined): string | null {
    if (!isoDate) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!match) return null;
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (Number.isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
        year: "numeric",
    }).format(date);
}
