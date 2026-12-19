/**
 * @jest-environment node
 *
 * WARNING: Node environment, not jsdom. This suite drives the Worker's real
 * `fetch` handler, which needs global `Request`/`Response`; jsdom does not
 * provide them, so under jsdom every test fails with
 * `ReferenceError: Request is not defined`. Nothing here touches the DOM, so
 * the node environment is both sufficient and faster.
 *
 * Parity fixtures for the D1 event read path (001-12).
 *
 * The D1 cutover must not change what the event routes serve: `/events`,
 * `/officers/events`, `/calendar.ics`, and `/officers/calendar.ics` have to
 * return the same JSON shapes, field values, statuses, headers, and `.ics`
 * bodies the pre-change KV path produced. These fixtures seed the in-memory D1
 * double with a fresh `fetched_at`, so every request takes the HIT path (one
 * batch of three SELECTs, zero D1 writes, zero Discord calls), and compare each
 * response against expectations spelled out from the unchanged `events.ts` /
 * `ics.ts` serialization rules.
 *
 * Fixture coverage:
 *  - past completed event retained (status "completed")
 *  - recurring series with a rolled scheduled start and a `seriesStart` anchor
 *  - cancelled dates (`Cancelled:` convention -> `cancelledDates` + EXDATE)
 *  - Stop-On bound (`Stop-On:` convention -> `stopOn` + RRULE UNTIL)
 *  - officer/public split
 *  - subteam `channelId` values for the `?channels=` filter
 *  - location, image, userCount, a channel-less event, and canceled status
 */

import type { AudienceConfig } from "../../../worker/src/audience";
import { eventToRow } from "../../../worker/src/eventStore";
import { type CalendarEvent, type DiscordGuildScheduledEvent, normalizeEvents } from "../../../worker/src/events";
import worker from "../../../worker/src/index";
import { FakeD1 } from "./d1Fake";

const GUILD_ID = "999";
const OFFICER_VOICE = "1002";
const SOFTWARE_VOICE = "2001";
const MECHANICAL_VOICE = "2002";
const ELECTRICAL_VOICE = "2003";
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";
const TTL_SECONDS = 180;

const AUDIENCE_CONFIG: AudienceConfig = { officersChannelId: OFFICER_VOICE };

function rawEvent(
    partial: Partial<DiscordGuildScheduledEvent> &
        Pick<DiscordGuildScheduledEvent, "id" | "name" | "scheduled_start_time">,
): DiscordGuildScheduledEvent {
    return {
        guild_id: GUILD_ID,
        channel_id: null,
        description: null,
        scheduled_end_time: null,
        privacy_level: 2,
        status: 1,
        entity_type: 2,
        entity_metadata: null,
        user_count: null,
        image: null,
        recurrence_rule: null,
        ...partial,
    };
}

/**
 * Raw Discord-shaped fixtures, the same inputs the pre-change path normalized
 * before storing them. Kept as Discord payloads so the fixture semantics
 * (rolled start, Cancelled: / Stop-On: notes, channel-based audience) are
 * derived by the unchanged normalizer rather than hand-typed twice.
 */
const RAW_EVENTS: DiscordGuildScheduledEvent[] = [
    rawEvent({
        id: "past-completed",
        name: "Fall Kickoff Meeting",
        channel_id: SOFTWARE_VOICE,
        description: "Welcome back!\nJoin us for the first meeting of the semester.",
        scheduled_start_time: "2026-09-01T22:00:00.000Z",
        scheduled_end_time: "2026-09-01T23:00:00.000Z",
        status: 3,
        user_count: 24,
        image: "kickoffhash",
    }),
    rawEvent({
        id: "general-meeting",
        name: "General Body Meeting",
        description: "All members welcome.",
        scheduled_start_time: "2026-10-06T23:00:00.000Z",
        scheduled_end_time: "2026-10-07T00:00:00.000Z",
        status: 2,
        entity_type: 3,
        entity_metadata: { location: "Holden Hall 101" },
        user_count: 40,
    }),
    rawEvent({
        id: "officer-meeting",
        name: "Officer Budget Review",
        channel_id: OFFICER_VOICE,
        scheduled_start_time: "2026-10-20T22:00:00.000Z",
        scheduled_end_time: "2026-10-20T23:00:00.000Z",
        user_count: 6,
    }),
    rawEvent({
        id: "stop-on-series",
        name: "Mechanical Build Night",
        channel_id: MECHANICAL_VOICE,
        description: "Bring safety glasses.\nStop-On: 2026-11-05",
        scheduled_start_time: "2026-10-28T22:00:00.000Z",
        scheduled_end_time: "2026-10-28T23:30:00.000Z",
        user_count: 12,
        image: "buildnighthash",
        recurrence_rule: {
            start: "2026-10-28T22:00:00.000Z",
            frequency: 2,
            interval: 1,
            by_weekday: [2],
        },
    }),
    rawEvent({
        id: "rolled-series",
        name: "Software Team Office Hours",
        channel_id: SOFTWARE_VOICE,
        description: "Drop in with questions.\nCancelled: 2026-10-18",
        scheduled_start_time: "2026-11-08T23:00:00.000Z",
        scheduled_end_time: "2026-11-09T00:00:00.000Z",
        user_count: 8,
        recurrence_rule: {
            start: "2026-09-06T22:00:00.000Z",
            frequency: 2,
            interval: 1,
            by_weekday: [6],
        },
    }),
    rawEvent({
        id: "canceled-meeting",
        name: "Electrical Lab Canceled",
        channel_id: ELECTRICAL_VOICE,
        scheduled_start_time: "2026-11-10T23:00:00.000Z",
        scheduled_end_time: "2026-11-11T00:00:00.000Z",
        status: 4,
    }),
];

/**
 * The exact `CalendarEvent` records the pre-change path stored for the fixtures
 * above, in start-ascending order (the order every route serves).
 */
const EXPECTED_PAST_COMPLETED: CalendarEvent = {
    id: "past-completed",
    name: "Fall Kickoff Meeting",
    description: "Welcome back!\nJoin us for the first meeting of the semester.",
    start: "2026-09-01T22:00:00.000Z",
    end: "2026-09-01T23:00:00.000Z",
    status: "completed",
    location: null,
    userCount: 24,
    isRecurring: false,
    image: "https://cdn.discordapp.com/guild-events/past-completed/kickoffhash.png?size=512",
    recurrenceRule: null,
    cancelledDates: [],
    channelId: SOFTWARE_VOICE,
    audience: "public",
};

const EXPECTED_GENERAL_MEETING: CalendarEvent = {
    id: "general-meeting",
    name: "General Body Meeting",
    description: "All members welcome.",
    start: "2026-10-06T23:00:00.000Z",
    end: "2026-10-07T00:00:00.000Z",
    status: "active",
    location: "Holden Hall 101",
    userCount: 40,
    isRecurring: false,
    image: null,
    recurrenceRule: null,
    cancelledDates: [],
    channelId: null,
    audience: "public",
};

const EXPECTED_OFFICER_MEETING: CalendarEvent = {
    id: "officer-meeting",
    name: "Officer Budget Review",
    description: null,
    start: "2026-10-20T22:00:00.000Z",
    end: "2026-10-20T23:00:00.000Z",
    status: "scheduled",
    location: null,
    userCount: 6,
    isRecurring: false,
    image: null,
    recurrenceRule: null,
    cancelledDates: [],
    channelId: OFFICER_VOICE,
    audience: "officer",
};

const EXPECTED_STOP_ON_SERIES: CalendarEvent = {
    id: "stop-on-series",
    name: "Mechanical Build Night",
    description: "Bring safety glasses.",
    start: "2026-10-28T22:00:00.000Z",
    end: "2026-10-28T23:30:00.000Z",
    status: "scheduled",
    location: null,
    userCount: 12,
    isRecurring: true,
    image: "https://cdn.discordapp.com/guild-events/stop-on-series/buildnighthash.png?size=512",
    recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261106T045959Z",
    cancelledDates: [],
    stopOn: "2026-11-05",
    channelId: MECHANICAL_VOICE,
    audience: "public",
};

const EXPECTED_ROLLED_SERIES: CalendarEvent = {
    id: "rolled-series",
    name: "Software Team Office Hours",
    description: "Drop in with questions.",
    start: "2026-11-08T23:00:00.000Z",
    end: "2026-11-09T00:00:00.000Z",
    status: "scheduled",
    location: null,
    userCount: 8,
    isRecurring: true,
    image: null,
    recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU",
    seriesStart: "2026-09-06T22:00:00.000Z",
    cancelledDates: ["2026-10-18"],
    channelId: SOFTWARE_VOICE,
    audience: "public",
};

const EXPECTED_CANCELED_MEETING: CalendarEvent = {
    id: "canceled-meeting",
    name: "Electrical Lab Canceled",
    description: null,
    start: "2026-11-10T23:00:00.000Z",
    end: "2026-11-11T00:00:00.000Z",
    status: "canceled",
    location: null,
    userCount: null,
    isRecurring: false,
    image: null,
    recurrenceRule: null,
    cancelledDates: [],
    channelId: ELECTRICAL_VOICE,
    audience: "public",
};

/** Expected records in start-ascending order for each route/filter view. */
const EXPECTED_ALL: CalendarEvent[] = [
    EXPECTED_PAST_COMPLETED,
    EXPECTED_GENERAL_MEETING,
    EXPECTED_OFFICER_MEETING,
    EXPECTED_STOP_ON_SERIES,
    EXPECTED_ROLLED_SERIES,
    EXPECTED_CANCELED_MEETING,
];

const PUBLIC_IDS = ["past-completed", "general-meeting", "stop-on-series", "rolled-series", "canceled-meeting"];
const ALL_IDS = [
    "past-completed",
    "general-meeting",
    "officer-meeting",
    "stop-on-series",
    "rolled-series",
    "canceled-meeting",
];

function expectedFor(...ids: string[]): CalendarEvent[] {
    return ids.map((id) => {
        const found = EXPECTED_ALL.find((event) => event.id === id);
        if (!found) throw new Error(`unknown parity fixture ${id}`);
        return found;
    });
}

/** The unchanged normalizer output for each raw fixture. */
const NORMALIZED = normalizeEvents(RAW_EVENTS, { audienceConfig: AUDIENCE_CONFIG });

const ENV = {
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_GUILD_ID: GUILD_ID,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: String(TTL_SECONDS),
    OFFICERS_CHANNEL_ID: OFFICER_VOICE,
};

/**
 * A seeded D1 double whose `fetched_at` is fresh, so every route read takes
 * the HIT path exactly as a warm legacy cache did.
 */
function makeDb(): FakeD1 {
    const db = new FakeD1();
    db.seedStoreState({ seeded: 1, seeded_at: 1_700_000_000_000, fetched_at: Date.now() });
    for (const event of NORMALIZED) db.seedEventRow(eventToRow(event, 1000));
    return db;
}

function makeCtx() {
    const promises: Promise<unknown>[] = [];
    return {
        ctx: {
            waitUntil: (p: Promise<unknown>) => {
                promises.push(p);
            },
            passThroughOnException: () => {},
        },
        promises,
    };
}

const realFetch = global.fetch;
let fetchCalls: string[] = [];

beforeEach(() => {
    fetchCalls = [];
    // A fresh HIT must never touch Discord. Recording and throwing makes any
    // accidental MISS path fail loudly instead of silently succeeding.
    global.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchCalls.push(url);
        throw new Error(`unexpected Discord fetch during a fresh HIT: ${url}`);
    }) as unknown as typeof fetch;
});

afterEach(() => {
    global.fetch = realFetch;
});

interface RequestOptions {
    headers?: Record<string, string>;
    method?: string;
}

async function get(path: string, db: FakeD1 = makeDb(), opts: RequestOptions = {}) {
    const { ctx, promises } = makeCtx();
    const res = await worker.fetch(
        new Request(`https://worker.test${path}`, {
            method: opts.method ?? "GET",
            headers: opts.headers ?? {},
        }),
        { ...ENV, EVENTS_DB: db } as never,
        ctx as never,
    );
    // Persistence (if any) runs through waitUntil; the HIT path never schedules it.
    await Promise.all(promises);
    return { res, db };
}

async function eventsBody(path: string): Promise<CalendarEvent[]> {
    const { res } = await get(path);
    expect(res.status).toBe(200);
    return (await res.json()) as CalendarEvent[];
}

function eventById(body: CalendarEvent[], id: string): CalendarEvent {
    const found = body.find((event) => event.id === id);
    if (!found) throw new Error(`missing event ${id}`);
    return found;
}

/** Split a CRLF feed into unfolding logical lines for easier assertions. */
function unfold(ics: string): string[] {
    return ics
        .replace(/\r\n[ \t]/g, "")
        .split("\r\n")
        .filter(Boolean);
}

/**
 * Assert the fresh-HIT invariant: one `batch` of three SELECTs, zero writes,
 * zero Discord calls -- identical to a warm legacy KV read.
 */
function expectFreshHit(db: FakeD1): void {
    expect(db.executed.map((entry) => entry.kind)).toEqual(["select-state", "select-events", "select-pending"]);
    expect(db.batchCalls).toBe(1);
    expect(db.batchSizes).toEqual([3]);
    expect(db.writeCount).toBe(0);
    expect(fetchCalls).toEqual([]);
}

// ---------------------------------------------------------------------------
// Expected .ics bodies
//
// `ics.ts` is unchanged by the D1 cutover, so these are the exact bytes the
// pre-change feed emitted for the fixtures. DTSTAMP is generated from the
// request clock and normalized out; every other line is compared verbatim.
// ---------------------------------------------------------------------------

const DTSTAMP_RE = /DTSTAMP:\d{8}T\d{6}Z/g;

function block(id: string, lines: string[]): string[] {
    return ["BEGIN:VEVENT", `UID:discord-${id}@autoboat.aoe.vt.edu`, "DTSTAMP:<stamp>", ...lines, "END:VEVENT"];
}

const VEVENT_PAST_COMPLETED = block("past-completed", [
    "DTSTART:20260901T220000Z",
    "DTEND:20260901T230000Z",
    "SUMMARY:Fall Kickoff Meeting",
    "DESCRIPTION:Welcome back!\\nJoin us for the first meeting of the semester.",
    "STATUS:CONFIRMED",
    `URL:https://discord.com/channels/${GUILD_ID}/past-completed`,
]);

const VEVENT_GENERAL_MEETING = block("general-meeting", [
    "DTSTART:20261006T230000Z",
    "DTEND:20261007T000000Z",
    "SUMMARY:General Body Meeting",
    "DESCRIPTION:All members welcome.",
    "LOCATION:Holden Hall 101",
    "STATUS:CONFIRMED",
    `URL:https://discord.com/channels/${GUILD_ID}/general-meeting`,
]);

const VEVENT_OFFICER_MEETING = block("officer-meeting", [
    "DTSTART:20261020T220000Z",
    "DTEND:20261020T230000Z",
    "SUMMARY:Officer Budget Review",
    "STATUS:CONFIRMED",
    `URL:https://discord.com/channels/${GUILD_ID}/officer-meeting`,
]);

const VEVENT_STOP_ON_SERIES = block("stop-on-series", [
    "DTSTART:20261028T220000Z",
    "DTEND:20261028T233000Z",
    "SUMMARY:Mechanical Build Night",
    "DESCRIPTION:Bring safety glasses.",
    "STATUS:CONFIRMED",
    `URL:https://discord.com/channels/${GUILD_ID}/stop-on-series`,
    "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261106T045959Z",
]);

const VEVENT_ROLLED_SERIES = block("rolled-series", [
    // DTSTART anchors on seriesStart (2026-09-06), not the rolled start (2026-11-08).
    "DTSTART:20260906T220000Z",
    // Duration still comes from the event's own start/end pair (one hour).
    "DTEND:20260906T230000Z",
    "SUMMARY:Software Team Office Hours",
    "DESCRIPTION:Drop in with questions.",
    "STATUS:CONFIRMED",
    `URL:https://discord.com/channels/${GUILD_ID}/rolled-series`,
    "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU",
    // EXDATE borrows the time of day from DTSTART (seriesStart, 22:00Z).
    "EXDATE:20261018T220000Z",
]);

const VEVENT_CANCELED_MEETING = block("canceled-meeting", [
    "DTSTART:20261110T230000Z",
    "DTEND:20261111T000000Z",
    "SUMMARY:Electrical Lab Canceled",
    "STATUS:CANCELLED",
    `URL:https://discord.com/channels/${GUILD_ID}/canceled-meeting`,
]);

function expectedFeed(calendarName: string, blocks: string[][]): string {
    const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//AutoBoat at Virginia Tech//Events//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        `X-WR-CALNAME:${calendarName}`,
        "X-WR-TIMEZONE:UTC",
        `REFRESH-INTERVAL;VALUE=DURATION:PT${TTL_SECONDS}S`,
        `X-PUBLISHED-TTL:PT${TTL_SECONDS}S`,
        ...blocks.flat(),
        "END:VCALENDAR",
    ];
    return `${lines.join("\r\n")}\r\n`;
}

/**
 * Validate the feed envelope and every DTSTAMP (one valid UTC stamp per VEVENT,
 * generated between the test's request bounds), then pin DTSTAMP out so the
 * rest of the body can be compared byte-for-byte.
 */
function normalizedFeed(ics: string, expectedEvents: number, requestedAt: number, completedAt: number): string {
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    // RFC 5545 requires CRLF; a bare LF is a format regression.
    expect(ics.replace(/\r\n/g, "")).not.toContain("\n");
    const stamps = ics.match(DTSTAMP_RE) ?? [];
    expect(stamps).toHaveLength(expectedEvents);
    for (const stamp of stamps) {
        const iso = stamp
            .slice("DTSTAMP:".length)
            .replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
        const ms = Date.parse(iso);
        expect(Number.isNaN(ms)).toBe(false);
        expect(ms).toBeGreaterThanOrEqual(requestedAt - 1000);
        expect(ms).toBeLessThanOrEqual(completedAt + 1000);
    }
    return ics.replace(DTSTAMP_RE, "DTSTAMP:<stamp>");
}

// ---------------------------------------------------------------------------
// Fixture sanity
// ---------------------------------------------------------------------------

describe("parity fixtures", () => {
    it("normalize to the exact pre-change calendar records", () => {
        // Ties the literal expectations to the unchanged normalizer, so the
        // route assertions below are purely about the D1 read path.
        expect(NORMALIZED).toStrictEqual(expectedFor(...ALL_IDS));
    });

    it("cover rolled start, seriesStart, cancellations, Stop-On, and audience split", () => {
        const byId = new Map(NORMALIZED.map((event) => [event.id, event]));

        const rolled = byId.get("rolled-series");
        expect(rolled?.start).toBe("2026-11-08T23:00:00.000Z");
        expect(rolled?.seriesStart).toBe("2026-09-06T22:00:00.000Z");
        expect(rolled?.cancelledDates).toEqual(["2026-10-18"]);
        expect(rolled).not.toHaveProperty("stopOn");

        const bounded = byId.get("stop-on-series");
        expect(bounded).toBeDefined();
        expect(bounded?.stopOn).toBe("2026-11-05");
        expect(bounded?.recurrenceRule).toBe("FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261106T045959Z");
        expect(bounded).not.toHaveProperty("seriesStart");

        expect(byId.get("past-completed")?.status).toBe("completed");
        expect(byId.get("officer-meeting")?.audience).toBe("officer");
        expect(NORMALIZED.filter((event) => event.audience === "public")).toHaveLength(5);
    });
});

// ---------------------------------------------------------------------------
// GET /events
// ---------------------------------------------------------------------------

describe("GET /events parity", () => {
    it("returns the public set with the pre-change shape, status, and headers", async () => {
        const { res, db } = await get("/events");
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("public");
        expect(res.headers.get("X-Audience-Configured")).toBe("true");
        expect(res.headers.get("Cache-Control")).toBe(`public, max-age=${TTL_SECONDS}`);
        expect(res.headers.get("Vary")).toBe("Origin");
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");
        expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
        expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");

        expect(await res.json()).toStrictEqual(expectedFor(...PUBLIC_IDS));
        expectFreshHit(db);
    });

    it("retains a past completed event with its fields intact", async () => {
        const body = await eventsBody("/events");
        const past = eventById(body, "past-completed");
        expect(past.status).toBe("completed");
        expect(past.start).toBe("2026-09-01T22:00:00.000Z");
        expect(past.end).toBe("2026-09-01T23:00:00.000Z");
        expect(past.userCount).toBe(24);
        expect(past.image).toBe("https://cdn.discordapp.com/guild-events/past-completed/kickoffhash.png?size=512");
    });

    it("keeps the rolled recurring series anchored on seriesStart", async () => {
        const body = await eventsBody("/events");
        const rolled = eventById(body, "rolled-series");
        expect(rolled.isRecurring).toBe(true);
        expect(rolled.start).toBe("2026-11-08T23:00:00.000Z");
        expect(rolled.seriesStart).toBe("2026-09-06T22:00:00.000Z");
        expect(rolled.recurrenceRule).toBe("FREQ=WEEKLY;INTERVAL=1;BYDAY=SU");
        expect(rolled.cancelledDates).toEqual(["2026-10-18"]);
    });

    it("keeps the Stop-On bound on both the rule and stopOn, with the note stripped", async () => {
        const body = await eventsBody("/events");
        const bounded = eventById(body, "stop-on-series");
        expect(bounded.stopOn).toBe("2026-11-05");
        expect(bounded.recurrenceRule).toBe("FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261106T045959Z");
        expect(bounded.description).toBe("Bring safety glasses.");
        expect(bounded).not.toHaveProperty("seriesStart");
        // Unbounded events do not gain an explicit null stopOn key.
        expect(eventById(body, "general-meeting")).not.toHaveProperty("stopOn");
    });

    it("keeps the channel-less general meeting and its location", async () => {
        const body = await eventsBody("/events");
        const general = eventById(body, "general-meeting");
        expect(general.channelId).toBeNull();
        expect(general.location).toBe("Holden Hall 101");
        expect(general.status).toBe("active");
    });

    it("normalizes a trailing slash without changing the response", async () => {
        const plain = await get("/events");
        const slashed = await get("/events/");
        expect(slashed.res.status).toBe(200);
        expect(slashed.res.headers.get("X-Cache")).toBe("HIT");
        expect(slashed.res.headers.get("X-Audience")).toBe(plain.res.headers.get("X-Audience"));
        expect(slashed.res.headers.get("Content-Type")).toBe(plain.res.headers.get("Content-Type"));
        expect(await slashed.res.json()).toStrictEqual(await plain.res.json());
    });

    it("passes the CORS decision and Vary: Origin through to the JSON response", async () => {
        const allowed = await get("/events", undefined, { headers: { Origin: PROD_ORIGIN } });
        expect(allowed.res.status).toBe(200);
        expect(allowed.res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
        expect(allowed.res.headers.get("Vary")).toBe("Origin");

        const blocked = await get("/events", undefined, { headers: { Origin: "https://evil.example" } });
        expect(blocked.res.status).toBe(200);
        expect(blocked.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(blocked.res.headers.get("Vary")).toBe("Origin");
    });
});

// ---------------------------------------------------------------------------
// GET /officers/events
// ---------------------------------------------------------------------------

describe("GET /officers/events parity", () => {
    it("returns the full set including officer events with the pre-change shape, status, and headers", async () => {
        const { res, db } = await get("/officers/events");
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("officer");
        expect(res.headers.get("X-Audience-Configured")).toBe("true");
        expect(res.headers.get("Cache-Control")).toBe(`public, max-age=${TTL_SECONDS}`);
        expect(res.headers.get("Vary")).toBe("Origin");

        expect(await res.json()).toStrictEqual(expectedFor(...ALL_IDS));
        expectFreshHit(db);
    });

    it("keeps officer events off the public route and shows them alongside public events to officers", async () => {
        const publicBody = await eventsBody("/events");
        const officerBody = await eventsBody("/officers/events");

        expect(publicBody.map((event) => event.id)).not.toContain("officer-meeting");
        expect(publicBody.some((event) => event.audience === "officer")).toBe(false);
        expect(officerBody.map((event) => event.id)).toContain("officer-meeting");
        // Officers see the public events unchanged, in the same order.
        expect(officerBody.filter((event) => event.audience === "public")).toStrictEqual(publicBody);
    });

    it("normalizes a trailing slash without changing the audience", async () => {
        const plain = await get("/officers/events");
        const slashed = await get("/officers/events/");
        expect(slashed.res.status).toBe(200);
        expect(slashed.res.headers.get("X-Audience")).toBe("officer");
        expect(await slashed.res.json()).toStrictEqual(await plain.res.json());
    });
});

// ---------------------------------------------------------------------------
// ?channels= filter
// ---------------------------------------------------------------------------

describe("?channels= filter parity", () => {
    const publicFilterCases: Array<{ path: string; ids: string[] }> = [
        {
            path: `/events?channels=${SOFTWARE_VOICE}`,
            ids: ["past-completed", "rolled-series"],
        },
        {
            path: `/events?channels=${MECHANICAL_VOICE}`,
            ids: ["stop-on-series"],
        },
        {
            path: `/events?channels=${SOFTWARE_VOICE},${MECHANICAL_VOICE}`,
            ids: ["past-completed", "stop-on-series", "rolled-series"],
        },
        {
            // Percent-encoded comma decodes to the same list.
            path: `/events?channels=${SOFTWARE_VOICE}%2C${MECHANICAL_VOICE}`,
            ids: ["past-completed", "stop-on-series", "rolled-series"],
        },
        {
            // Repeated parameters union the same way.
            path: `/events?channels=${SOFTWARE_VOICE}&channels=${MECHANICAL_VOICE}`,
            ids: ["past-completed", "stop-on-series", "rolled-series"],
        },
        {
            // Requesting the officer channel on the public route never leaks.
            path: `/events?channels=${OFFICER_VOICE}`,
            ids: [],
        },
        {
            path: "/events?channels=9999",
            ids: [],
        },
        {
            // A canceled public event in its own subteam channel stays visible.
            path: `/events?channels=${ELECTRICAL_VOICE}`,
            ids: ["canceled-meeting"],
        },
        {
            // Channel-less events (the general meeting) drop out of any non-empty filter.
            path: `/events?channels=${SOFTWARE_VOICE}&channels=${OFFICER_VOICE}`,
            ids: ["past-completed", "rolled-series"],
        },
        {
            path: "/events?channels=",
            ids: PUBLIC_IDS,
        },
        {
            path: "/events?channels=,",
            ids: PUBLIC_IDS,
        },
    ];

    it("filters the public JSON route exactly like the pre-change route", async () => {
        for (const { path, ids } of publicFilterCases) {
            const { res, db } = await get(path);
            expect(res.status).toBe(200);
            expect(res.headers.get("X-Cache")).toBe("HIT");
            expect(res.headers.get("X-Audience")).toBe("public");
            expect(res.headers.get("X-Audience-Configured")).toBe("true");
            expect(await res.json()).toStrictEqual(expectedFor(...ids));
            expectFreshHit(db);
        }
    });

    const officerFilterCases: Array<{ path: string; ids: string[] }> = [
        {
            path: `/officers/events?channels=${OFFICER_VOICE}`,
            ids: ["officer-meeting"],
        },
        {
            path: `/officers/events?channels=${SOFTWARE_VOICE}`,
            ids: ["past-completed", "rolled-series"],
        },
        {
            path: `/officers/events?channels=${OFFICER_VOICE},${MECHANICAL_VOICE}`,
            ids: ["officer-meeting", "stop-on-series"],
        },
        {
            path: `/officers/events?channels=${SOFTWARE_VOICE}&channels=${MECHANICAL_VOICE}`,
            ids: ["past-completed", "stop-on-series", "rolled-series"],
        },
        {
            path: "/officers/events?channels=9999",
            ids: [],
        },
        {
            path: "/officers/events?channels=",
            ids: ALL_IDS,
        },
    ];

    it("filters the officer JSON route across officer and public channels", async () => {
        for (const { path, ids } of officerFilterCases) {
            const { res } = await get(path);
            expect(res.status).toBe(200);
            expect(res.headers.get("X-Cache")).toBe("HIT");
            expect(res.headers.get("X-Audience")).toBe("officer");
            expect(await res.json()).toStrictEqual(expectedFor(...ids));
        }
    });
});

// ---------------------------------------------------------------------------
// GET /calendar.ics
// ---------------------------------------------------------------------------

describe("GET /calendar.ics parity", () => {
    it("serializes the public fixtures byte-for-byte with the pre-change headers", async () => {
        const requestedAt = Date.now();
        const { res, db } = await get("/calendar.ics");
        const completedAt = Date.now();

        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
        expect(res.headers.get("Content-Disposition")).toBe('inline; filename="autoboat.ics"');
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("public");
        expect(res.headers.get("X-Audience-Configured")).toBe("true");
        expect(res.headers.get("Cache-Control")).toBe(`public, max-age=${TTL_SECONDS}`);
        expect(res.headers.get("Vary")).toBe("Origin");
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();

        const ics = await res.text();
        expect(normalizedFeed(ics, 5, requestedAt, completedAt)).toBe(
            expectedFeed("AutoBoat Calendar", [
                VEVENT_PAST_COMPLETED,
                VEVENT_GENERAL_MEETING,
                VEVENT_STOP_ON_SERIES,
                VEVENT_ROLLED_SERIES,
                VEVENT_CANCELED_MEETING,
            ]),
        );
        expectFreshHit(db);
    });

    it("omits officer events and emits DTSTART, EXDATE, and UNTIL per the pre-change conventions", async () => {
        const { res } = await get("/calendar.ics");
        const lines = unfold(await res.text());

        expect(lines).not.toContain("SUMMARY:Officer Budget Review");
        // Rolled series: DTSTART anchors on seriesStart, not the rolled start.
        expect(lines).toContain("DTSTART:20260906T220000Z");
        expect(lines).not.toContain("DTSTART:20261108T230000Z");
        expect(lines).toContain("RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU");
        expect(lines).toContain("EXDATE:20261018T220000Z");
        // Stop-On 2026-11-05 -> inclusive end of that day in America/New_York.
        expect(lines).toContain("RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261106T045959Z");
        // Completed past events stay in the feed as CONFIRMED; canceled ones as CANCELLED.
        expect(lines).toContain("STATUS:CONFIRMED");
        expect(lines).toContain("STATUS:CANCELLED");
    });

    it("normalizes a trailing slash without changing the feed body", async () => {
        const plain = unfold(await (await get("/calendar.ics")).res.text()).filter((l) => !l.startsWith("DTSTAMP:"));
        const slashed = await get("/calendar.ics/");
        expect(slashed.res.status).toBe(200);
        expect(slashed.res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
        const slashedLines = unfold(await slashed.res.text()).filter((l) => !l.startsWith("DTSTAMP:"));
        expect(slashedLines).toEqual(plain);
    });

    it("carries the CORS decision onto the .ics feed", async () => {
        const allowed = await get("/calendar.ics", undefined, { headers: { Origin: PROD_ORIGIN } });
        expect(allowed.res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
        expect(allowed.res.headers.get("Vary")).toBe("Origin");

        const blocked = await get("/calendar.ics", undefined, { headers: { Origin: "https://evil.example" } });
        expect(blocked.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(blocked.res.headers.get("Vary")).toBe("Origin");
    });

    it("filters the public .ics feed to the requested channels", async () => {
        const requestedAt = Date.now();
        const { res } = await get(`/calendar.ics?channels=${SOFTWARE_VOICE}`);
        const completedAt = Date.now();
        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("public");

        const ics = await res.text();
        expect(normalizedFeed(ics, 2, requestedAt, completedAt)).toBe(
            expectedFeed("AutoBoat Calendar", [VEVENT_PAST_COMPLETED, VEVENT_ROLLED_SERIES]),
        );
    });

    it("serves an empty envelope when no event matches the filter", async () => {
        const { res } = await get("/calendar.ics?channels=9999");
        expect(res.status).toBe(200);
        const ics = await res.text();
        expect(ics).toBe(expectedFeed("AutoBoat Calendar", []));
    });
});

// ---------------------------------------------------------------------------
// GET /officers/calendar.ics
// ---------------------------------------------------------------------------

describe("GET /officers/calendar.ics parity", () => {
    it("serializes the full fixture set with the officer calendar name and headers", async () => {
        const requestedAt = Date.now();
        const { res, db } = await get("/officers/calendar.ics");
        const completedAt = Date.now();

        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
        expect(res.headers.get("Content-Disposition")).toBe('inline; filename="autoboat.ics"');
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("officer");
        expect(res.headers.get("X-Audience-Configured")).toBe("true");
        expect(res.headers.get("Cache-Control")).toBe(`public, max-age=${TTL_SECONDS}`);
        expect(res.headers.get("Vary")).toBe("Origin");

        const ics = await res.text();
        expect(normalizedFeed(ics, 6, requestedAt, completedAt)).toBe(
            expectedFeed("AutoBoat Officers", [
                VEVENT_PAST_COMPLETED,
                VEVENT_GENERAL_MEETING,
                VEVENT_OFFICER_MEETING,
                VEVENT_STOP_ON_SERIES,
                VEVENT_ROLLED_SERIES,
                VEVENT_CANCELED_MEETING,
            ]),
        );
        expectFreshHit(db);
    });

    it("filters the officer .ics feed across officer and public channels", async () => {
        const requestedAt = Date.now();
        const { res } = await get(`/officers/calendar.ics?channels=${SOFTWARE_VOICE},${OFFICER_VOICE}`);
        const completedAt = Date.now();
        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(res.headers.get("X-Audience")).toBe("officer");

        const ics = await res.text();
        expect(normalizedFeed(ics, 3, requestedAt, completedAt)).toBe(
            expectedFeed("AutoBoat Officers", [VEVENT_PAST_COMPLETED, VEVENT_OFFICER_MEETING, VEVENT_ROLLED_SERIES]),
        );
    });

    it("normalizes a trailing slash on the officer .ics route", async () => {
        const plain = unfold(await (await get("/officers/calendar.ics")).res.text()).filter(
            (l) => !l.startsWith("DTSTAMP:"),
        );
        const slashed = await get("/officers/calendar.ics/");
        expect(slashed.res.status).toBe(200);
        expect(slashed.res.headers.get("X-Audience")).toBe("officer");
        const slashedLines = unfold(await slashed.res.text()).filter((l) => !l.startsWith("DTSTAMP:"));
        expect(slashedLines).toEqual(plain);
    });
});

// ---------------------------------------------------------------------------
// Protocol parity
// ---------------------------------------------------------------------------

describe("protocol parity", () => {
    it("204s an OPTIONS preflight with the existing CORS headers", async () => {
        const { res } = await get("/events", undefined, {
            method: "OPTIONS",
            headers: { Origin: PROD_ORIGIN },
        });
        expect(res.status).toBe(204);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
        expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");
        expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
        expect(res.headers.get("Vary")).toBe("Origin");
    });

    it("405s a non-GET method with the existing body", async () => {
        const { res } = await get("/officers/events", undefined, { method: "POST" });
        expect(res.status).toBe(405);
        expect(await res.json()).toStrictEqual({ error: "method not allowed" });
    });
});
