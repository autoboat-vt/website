/**
 * @jest-environment node
 *
 * WARNING: Node environment, not the repo's default jsdom. This suite drives the
 * Worker's real `fetch` handler, which needs global `Request`/`Response` --
 * jsdom does not provide them, so under jsdom every test fails with
 * `ReferenceError: Request is not defined`. Nothing here touches the DOM, so
 * the node environment is both sufficient and faster.
 */

import { DEFAULT_OFFICERS_CHANNEL_ID, GUILD_CATEGORY } from "../../../worker/src/audience";
import { eventToRow } from "../../../worker/src/eventStore";
import type { CalendarEvent } from "../../../worker/src/events";
import worker, { resolveAllowedOrigin } from "../../../worker/src/index";
import { FakeD1 } from "./d1Fake";

/**
 * Route-level tests for the Worker itself.
 *
 * The other Worker suites test pure modules. This one drives the actual
 * `fetch` entry point, because the highest-consequence bug in this area is not
 * a classification mistake -- it is a ROUTE WIRING mistake: mapping
 * `/events` at the officer audience (or vice versa) leaks officer events while
 * every unit test still passes. Asserting the route -> audience table through
 * the real handler is the only way to catch that.
 *
 * WARNING: Classification is by CHANNEL ID: the fixture's officer and public voice
 * channels share one category, as they do in the real guild.
 */

const EVENTS_CATEGORY = "1000";
const OFFICER_VOICE = "1002";
const SOFTWARE_VOICE = "2001";
/** The production site origin; `ENV.ALLOWED_ORIGIN` is exactly this value. */
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";

const CHANNELS = [
    { id: EVENTS_CATEGORY, name: "Events", type: GUILD_CATEGORY, parent_id: null },
    { id: "1001", name: "Officers", type: GUILD_CATEGORY, parent_id: null },
    { id: OFFICER_VOICE, name: "Officer Voice", type: 2, parent_id: EVENTS_CATEGORY },
    { id: SOFTWARE_VOICE, name: "Software Voice", type: 2, parent_id: EVENTS_CATEGORY },
];

function discordEvent(
    id: string,
    name: string,
    channelId: string | null,
    times: { start?: string; end?: string | null } = {},
) {
    return {
        id,
        guild_id: "999",
        channel_id: channelId,
        name,
        description: null,
        scheduled_start_time: times.start ?? "2026-10-01T19:00:00.000Z",
        scheduled_end_time: times.end === undefined ? null : times.end,
        privacy_level: 2,
        status: 1,
        entity_type: 2,
        entity_metadata: null,
        user_count: null,
        image: null,
        recurrence_rule: null,
    };
}

const RAW_EVENTS = [
    discordEvent("officer-1", "Officer Budget Review", OFFICER_VOICE),
    discordEvent("public-1", "Software Work Session", SOFTWARE_VOICE),
];

/**
 * Build a D1 double seeded like a migrated store.
 *
 * Defaults to a seeded store whose `fetched_at` is null (stale), so an
 * ordinary request refetches Discord and persists, like a cold store did.
 */
function makeDb(opts: { seeded?: boolean; fetchedAt?: number | null; events?: CalendarEvent[] } = {}): FakeD1 {
    const db = new FakeD1();
    const seeded = opts.seeded !== false;
    db.seedStoreState({
        seeded: seeded ? 1 : 0,
        seeded_at: seeded ? 500 : null,
        fetched_at: opts.fetchedAt === undefined ? null : opts.fetchedAt,
    });
    for (const event of opts.events ?? []) {
        db.seedEventRow(eventToRow(event, 1000));
    }
    return db;
}

/** A normalized `CalendarEvent`, the shape the Worker stores in D1. */
function storedCalendarEvent(id: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id,
        name: `Event ${id}`,
        description: null,
        start: "2026-10-01T19:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        cancelledDates: [],
        channelId: SOFTWARE_VOICE,
        audience: "public",
        ...overrides,
    };
}

const ENV = {
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_GUILD_ID: "999",
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: "60",
    OFFICERS_CHANNEL_ID: OFFICER_VOICE,
};

/** A no-op ExecutionContext; `waitUntil` just runs the promise. */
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

/** Stub Discord so both resources resolve. */
function stubDiscord(
    opts: {
        failChannels?: boolean;
        channels?: typeof CHANNELS;
        events?: ReturnType<typeof discordEvent>[];
        failEvents?: boolean;
        /** Audit-log payload; defaults to an empty log. Set `failAudit` to error. */
        auditLogEntries?: { id?: string; action_type: number; target_id: string }[];
        failAudit?: boolean;
    } = {},
) {
    const calls: string[] = [];
    global.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/channels")) {
            if (opts.failChannels) {
                return new Response("nope", { status: 500 });
            }
            return new Response(JSON.stringify(opts.channels ?? CHANNELS), { status: 200 });
        }
        if (url.includes("/audit-logs")) {
            if (opts.failAudit) {
                return new Response("nope", { status: 403 });
            }
            return new Response(JSON.stringify({ audit_log_entries: opts.auditLogEntries ?? [] }), { status: 200 });
        }
        if (url.includes("/scheduled-events")) {
            if (opts.failEvents) {
                return new Response("nope", { status: 500 });
            }
            return new Response(JSON.stringify(opts.events ?? RAW_EVENTS), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;
    return calls;
}

async function get(
    path: string,
    opts: {
        db?: FakeD1;
        failChannels?: boolean;
        failEvents?: boolean;
        method?: string;
        env?: Record<string, string>;
        /** Sets the request's `Origin` header, which is what CORS keys off. */
        origin?: string;
    } = {},
) {
    const db = opts.db ?? makeDb();
    stubDiscord(opts);
    const { ctx, promises } = makeCtx();
    const headers = new Headers();
    if (opts.origin) headers.set("Origin", opts.origin);
    const res = await worker.fetch(
        new Request(`https://worker.test${path}`, { method: opts.method ?? "GET", headers }),
        { ...ENV, ...opts.env, EVENTS_DB: db } as never,
        ctx as never,
    );
    // Let fire-and-forget D1 persistence settle so assertions can inspect it.
    await Promise.all(promises);
    return { res, db };
}

const realFetch = global.fetch;

afterEach(() => {
    global.fetch = realFetch;
});

describe("route -> audience wiring", () => {
    it("GET /events excludes officer events but keeps public ones", async () => {
        const { res } = await get("/events");
        const body = (await res.json()) as { id: string }[];
        expect(body.map((e) => e.id)).toEqual(["public-1"]);
    });

    it("GET /officers/events includes BOTH officer and public events", async () => {
        // Officers should see the whole picture, not just their own events.
        const { res } = await get("/officers/events");
        const body = (await res.json()) as { id: string }[];
        expect(body.map((e) => e.id).sort()).toEqual(["officer-1", "public-1"]);
    });

    it("GET /calendar.ics excludes officer events", async () => {
        const { res } = await get("/calendar.ics");
        const body = await res.text();
        expect(body).toContain("Software Work Session");
        expect(body).not.toContain("Officer Budget Review");
    });

    it("GET /officers/calendar.ics includes officer events", async () => {
        const { res } = await get("/officers/calendar.ics");
        const body = await res.text();
        expect(body).toContain("Software Work Session");
        expect(body).toContain("Officer Budget Review");
    });

    it("reports the audience it served in a header", async () => {
        expect((await get("/events")).res.headers.get("X-Audience")).toBe("public");
        expect((await get("/officers/events")).res.headers.get("X-Audience")).toBe("officer");
    });

    it("normalizes a trailing slash without changing the audience", async () => {
        const { res } = await get("/officers/events/");
        const body = (await res.json()) as { id: string }[];
        expect(body.map((e) => e.id).sort()).toEqual(["officer-1", "public-1"]);
    });

    it("works against the REAL committed officer channel id", async () => {
        // WARNING: The end-to-end guard for the shipped configuration. Every other
        // test here overrides OFFICERS_CHANNEL_ID with a fixture value, which
        // means a typo, a stale id, or an accidental blanking of
        // DEFAULT_OFFICERS_CHANNEL_ID would leave the whole suite green while
        // the deployed site published officer events. This one omits the env
        // var entirely, so it exercises the committed default.
        const officerChannel = DEFAULT_OFFICERS_CHANNEL_ID;
        const channels = [
            { id: EVENTS_CATEGORY, name: "Events", type: GUILD_CATEGORY, parent_id: null },
            // Same shared category as the public channel, as in the real guild.
            { id: officerChannel, name: "Officer Voice", type: 2, parent_id: EVENTS_CATEGORY },
            { id: SOFTWARE_VOICE, name: "Software Voice", type: 2, parent_id: EVENTS_CATEGORY },
        ];
        const events = [
            discordEvent("officer-1", "Officer Budget Review", officerChannel),
            discordEvent("public-1", "Software Work Session", SOFTWARE_VOICE),
        ];
        stubDiscord({ channels, events });
        // OFFICERS_CHANNEL_ID is absent (not blank) so the committed default
        // is what gets resolved.
        const env = { ...ENV } as Record<string, unknown>;
        delete env.OFFICERS_CHANNEL_ID;
        const { ctx } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...env, EVENTS_DB: makeDb() } as never,
            ctx as never,
        );
        const body = (await res.json()) as { id: string }[];

        expect(res.headers.get("X-Audience-Configured")).toBe("true");
        expect(body.map((e) => e.id)).toEqual(["public-1"]);
    });
});

describe("past-event retention", () => {
    // WHY THIS SUITE EXISTS. Discord's `/guilds/{id}/scheduled-events` returns
    // only `SCHEDULED`/`ACTIVE` events, and both `COMPLETED` and `CANCELED` are
    // terminal -- so an event leaves the API the moment it ends, and a plain
    // cache forgot it immediately. These tests drive the real handler across
    // TWO successive fetches, which is the only way to observe the merge: a
    // single request can never distinguish "archived" from "still in Discord's
    // list".
    //
    // WARNING: The stored side of the store is a NORMALIZED `CalendarEvent` (what
    // `normalizeEvents` produced on a previous request), not a raw Discord
    // payload. Seeding raw payloads here would exercise a shape the Worker
    // never actually writes.
    //
    // The default dates are RELATIVE to now, deliberately. Hard-coding an old
    // literal (e.g. 2020) would make the tests pass for the wrong reason --
    // under an explicit retention window the event would be dropped by the age
    // filter rather than exercised.
    const PAST_DAYS_AGO = 7;
    function daysFromNow(days: number): string {
        return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    }
    /** One normalized, already-ended event as the Worker would have stored it. */
    function storedPastEvent(id: string, name: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
        return {
            id,
            name,
            description: null,
            start: daysFromNow(-PAST_DAYS_AGO),
            end: daysFromNow(-PAST_DAYS_AGO + 1 / 24),
            status: "scheduled",
            location: null,
            userCount: null,
            isRecurring: false,
            image: null,
            recurrenceRule: null,
            channelId: SOFTWARE_VOICE,
            audience: "public",
            cancelledDates: [],
            ...overrides,
        };
    }

    /** Seed a stale store holding `stored`, then refetch `fresh`. */
    async function refetch(opts: {
        stored: CalendarEvent[];
        fresh?: ReturnType<typeof discordEvent>[];
        env?: Record<string, string>;
        path?: string;
        /** Audit log to serve alongside the fresh events. */
        auditLogEntries?: { id?: string; action_type: number; target_id: string }[];
        failAudit?: boolean;
    }) {
        const db = makeDb({ fetchedAt: Date.now() - 600_000, events: opts.stored });
        stubDiscord({ events: opts.fresh ?? [], auditLogEntries: opts.auditLogEntries, failAudit: opts.failAudit });
        const { ctx, promises } = makeCtx();
        const res = await worker.fetch(
            new Request(`https://worker.test${opts.path ?? "/events"}`),
            { ...ENV, ...opts.env, EVENTS_DB: db } as never,
            ctx as never,
        );
        await Promise.all(promises);
        return { body: (await res.json()) as { id: string; name?: string; status?: string }[], db };
    }

    it("keeps a past event after Discord stops reporting it", async () => {
        // The headline behavior: the event is gone from the fresh payload (as
        // Discord does once it completes) but must still be served.
        const { body } = await refetch({
            stored: [storedPastEvent("completed-1", "Week 3 Build Session")],
            fresh: [discordEvent("still-upcoming", "Next Meeting", SOFTWARE_VOICE)],
        });

        expect(body.map((e) => e.id)).toContain("completed-1");
    });

    it("marks an archived event as completed so it renders as history", async () => {
        // Discord's terminal status never reaches us (the event is absent from
        // the payload), so the Worker synthesizes it. Without this a past event
        // would render with live styling.
        const { body } = await refetch({ stored: [storedPastEvent("completed-1", "Week 3 Build Session")] });

        expect(body.find((e) => e.id === "completed-1")?.status).toBe("completed");
    });

    it("keeps an upcoming event that vanished from Discord", async () => {
        // The team asked to keep EVERY event. "Discord stopped reporting it"
        // is not a reliable "this was scrapped" signal -- the API cannot tell
        // deletion from cancellation -- so a future event is retained too.
        const { body } = await refetch({
            stored: [
                storedPastEvent("future-dropped", "Vanished In Discord", {
                    start: daysFromNow(30),
                    end: daysFromNow(31),
                }),
            ],
        });

        expect(body.map((e) => e.id)).toContain("future-dropped");
    });

    it("keeps an arbitrarily old event by default", async () => {
        // Retention is unbounded unless RETENTION_DAYS is set, so nothing is
        // ever discarded for being old.
        const { body } = await refetch({
            stored: [
                storedPastEvent("ancient", "From Years Ago", {
                    start: daysFromNow(-4000),
                    end: daysFromNow(-3999),
                }),
            ],
        });

        expect(body.map((e) => e.id)).toContain("ancient");
    });

    it("prunes old history only when RETENTION_DAYS opts in", async () => {
        // The escape hatch: an explicit window restores age-based pruning,
        // which is the safety valve if the archive ever grows too large.
        const { body } = await refetch({
            stored: [
                storedPastEvent("ancient", "From Years Ago", {
                    start: daysFromNow(-400),
                    end: daysFromNow(-399),
                }),
            ],
            env: { RETENTION_DAYS: "90" },
        });

        expect(body.map((e) => e.id)).not.toContain("ancient");
    });

    it("treats a malformed RETENTION_DAYS as keep-everything, not as a window", async () => {
        // Losing history is unrecoverable, so an unparseable value must err
        // toward retaining rather than falling back to some default cutoff.
        const { body } = await refetch({
            stored: [
                storedPastEvent("ancient", "From Years Ago", {
                    start: daysFromNow(-4000),
                    end: daysFromNow(-3999),
                }),
            ],
            env: { RETENTION_DAYS: "not-a-number" },
        });

        expect(body.map((e) => e.id)).toContain("ancient");
    });

    it("honours a huge RETENTION_DAYS as effectively unbounded", async () => {
        // A large finite window is a valid way to express keep-everything
        // without leaving the var unset.
        const { body } = await refetch({
            stored: [
                storedPastEvent("ancient", "From Years Ago", {
                    start: daysFromNow(-400),
                    end: daysFromNow(-399),
                }),
            ],
            env: { RETENTION_DAYS: "40000" },
        });

        expect(body.map((e) => e.id)).toContain("ancient");
    });

    it("persists history with no expiry semantics while retention is unbounded", async () => {
        // WARNING: The failure this guards is silent and total. Nothing expires
        // rows: every event the Worker has seen stays in the events table until
        // RETENTION_DAYS opts in. This asserts the row lands in D1 with no
        // write skipped.
        const db = makeDb({ fetchedAt: null, events: [storedPastEvent("kept-1", "Kept Event")] });
        stubDiscord({ events: [] });
        const { ctx, promises } = makeCtx();
        await worker.fetch(new Request("https://worker.test/events"), { ...ENV, EVENTS_DB: db } as never, ctx as never);
        await Promise.all(promises);

        expect(db.eventRows.has("kept-1")).toBe(true);
        expect(db.stateRow.fetched_at).not.toBeNull();
    });

    it("serves a retained officer event on the officer route", async () => {
        // Retention is applied to the FULL set before audience filtering, so an
        // archived officer event must survive on the officer route as well.
        const { body } = await refetch({
            stored: [
                storedPastEvent("officer-past", "Past Officer Sync", { channelId: OFFICER_VOICE, audience: "officer" }),
            ],
            path: "/officers/events",
        });

        expect(body.map((e) => e.id)).toContain("officer-past");
    });

    it("keeps a retained officer event off the PUBLIC route", async () => {
        // The complementary leak guard: archiving must not bypass audience
        // filtering.
        const { body } = await refetch({
            stored: [
                storedPastEvent("officer-past", "Past Officer Sync", { channelId: OFFICER_VOICE, audience: "officer" }),
            ],
        });

        expect(body).toEqual([]);
    });

    it("does not duplicate an event that stays in the payload across refreshes", async () => {
        // The merge keys on the Discord event id. A recurring event is present
        // in every payload with the SAME id, so it must not be archived
        // alongside itself.
        const { body } = await refetch({
            stored: [
                storedPastEvent("recurring-1", "Weekly Standup", {
                    start: daysFromNow(30),
                    end: daysFromNow(31),
                }),
            ],
            fresh: [
                discordEvent("recurring-1", "Weekly Standup", SOFTWARE_VOICE, {
                    start: daysFromNow(37),
                    end: daysFromNow(38),
                }),
            ],
        });

        expect(body.filter((e) => e.id === "recurring-1")).toHaveLength(1);
    });

    it("takes the FRESH copy of an event that is still in the payload", async () => {
        // A renamed event must not keep serving its stale archived name.
        const { body } = await refetch({
            stored: [
                storedPastEvent("recurring-1", "Old Name", {
                    start: daysFromNow(30),
                    end: daysFromNow(31),
                }),
            ],
            fresh: [
                discordEvent("recurring-1", "New Name", SOFTWARE_VOICE, {
                    start: daysFromNow(30),
                    end: daysFromNow(31),
                }),
            ],
        });

        expect(body.find((e) => e.id === "recurring-1")?.name).toBe("New Name");
    });

    it("persists the retained set so the NEXT request also sees it", async () => {
        // The archive is only useful if it is written back -- a merge that is
        // served but not stored would collapse back to Discord's view on the
        // following refresh.
        const { db } = await refetch({ stored: [storedPastEvent("completed-1", "Week 3 Build Session")] });

        expect(db.eventRows.has("completed-1")).toBe(true);
        expect(db.eventRows.get("completed-1")?.status).toBe("completed");
    });
});

describe("deleting an event removes it from the calendar", () => {
    // WHY THIS SUITE EXISTS. The archive keeps every event that falls out of
    // Discord's list, because a completed event and a deleted one vanish
    // identically from that endpoint. The guild audit log is the only place the
    // distinction exists, so the Worker reads it on every refresh and drops the
    // events it names. These tests drive the real handler, which is the only
    // way to observe the whole path (list + audit -> merge -> D1 write).

    function daysFromNow(days: number): string {
        return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    }
    function storedEvent(id: string, startDays: number): CalendarEvent {
        return {
            id,
            name: id,
            description: null,
            start: daysFromNow(startDays),
            end: daysFromNow(startDays + 1 / 24),
            status: "scheduled",
            location: null,
            userCount: null,
            isRecurring: false,
            image: null,
            recurrenceRule: null,
            channelId: SOFTWARE_VOICE,
            audience: "public",
            cancelledDates: [],
        };
    }
    const DELETE = 102;

    /** Seed a stale store with `stored`, serve `fresh` + an audit log, refetch. */
    async function refetch(opts: {
        stored: CalendarEvent[];
        fresh?: ReturnType<typeof discordEvent>[];
        auditLogEntries?: { id?: string; action_type: number; target_id: string }[];
        failAudit?: boolean;
    }) {
        const db = makeDb({ fetchedAt: Date.now() - 600_000, events: opts.stored });
        stubDiscord({ events: opts.fresh ?? [], auditLogEntries: opts.auditLogEntries, failAudit: opts.failAudit });
        const { ctx, promises } = makeCtx();
        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );
        await Promise.all(promises);
        return { body: (await res.json()) as { id: string }[], db };
    }

    /**
     * The same seed-and-refetch, against an `.ics` route.
     *
     * WARNING: Kept separate from `refetch` rather than switching on the path,
     * because a Response body can only be consumed once -- reading both `.json()`
     * and `.text()` off one response throws. The two helpers differ only in how
     * they decode the body.
     */
    async function refetchIcs(opts: {
        stored: CalendarEvent[];
        auditLogEntries?: { id?: string; action_type: number; target_id: string }[];
        path: string;
    }) {
        const db = makeDb({ fetchedAt: Date.now() - 600_000, events: opts.stored });
        stubDiscord({ auditLogEntries: opts.auditLogEntries });
        const { ctx, promises } = makeCtx();
        const res = await worker.fetch(
            new Request(`https://worker.test${opts.path}`),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );
        await Promise.all(promises);
        return { text: await res.text(), db };
    }

    it("drops an event the audit log says was deleted", async () => {
        // The headline behavior. Without the audit read this event would be
        // archived as history and keep rendering.
        const { body } = await refetch({
            stored: [storedEvent("deleted-1", -7)],
            auditLogEntries: [{ action_type: DELETE, target_id: "deleted-1" }],
        });

        expect(body.map((e) => e.id)).not.toContain("deleted-1");
    });

    it("drops a deleted UPCOMING event, not just past ones", async () => {
        // The case the team is likeliest to hit: create a meeting, then delete
        // it. It must not linger as an upcoming meeting that no longer exists.
        const { body } = await refetch({
            stored: [storedEvent("deleted-1", 14)],
            auditLogEntries: [{ action_type: DELETE, target_id: "deleted-1" }],
        });

        expect(body).toEqual([]);
    });

    it("persists the deletion, so the NEXT request does not resurrect it", async () => {
        // A deletion that is served but not written back would come straight
        // back from the events table on the following refresh.
        const { db } = await refetch({
            stored: [storedEvent("deleted-1", -7)],
            auditLogEntries: [{ action_type: DELETE, target_id: "deleted-1" }],
        });

        expect(db.eventRows.has("deleted-1")).toBe(false);
    });

    it("keeps an event that merely completed", async () => {
        // The complement: a completed event produces no 102 entry, so it must
        // still be archived as history. This is the regression guard that stops
        // the deletion signal from clearing past events wholesale.
        const { body } = await refetch({
            stored: [storedEvent("completed-1", -7)],
            auditLogEntries: [{ action_type: 101, target_id: "completed-1" }],
        });

        expect(body.map((e) => e.id)).toContain("completed-1");
    });

    it("still serves the calendar when the audit log is unavailable", async () => {
        // WARNING: The audit read is best-effort. If it fails (or the bot lacks
        // VIEW_AUDIT_LOG) the archive falls back to keeping everything, exactly
        // as before this feature -- it must NEVER fail the whole response, or a
        // permission problem would blank the calendar.
        const { body } = await refetch({
            stored: [storedEvent("completed-1", -7)],
            failAudit: true,
        });

        expect(body.map((e) => e.id)).toContain("completed-1");
    });

    it("reads the audit log only on a cache miss", async () => {
        // The audit read is a second Discord request, so it must not run on the
        // warm path (which is pure reads today). It also adds no D1 write.
        const db = makeDb({
            fetchedAt: Date.now(),
            events: [storedCalendarEvent("public-1", { name: "Software Work Session" })],
        });
        const calls = stubDiscord();
        const { ctx } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );

        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(calls.filter((u) => u.includes("/audit-logs"))).toHaveLength(0);
        expect(db.writes).toEqual([]);
    });

    it("queries only the deletion action type, and stops after one page when fewer than 100 entries return", async () => {
        // Filtering server-side keeps the request small and the parse trivial;
        // this pins the query so it cannot silently degrade to an unfiltered
        // read. Also verifies F7: a partial page (< 100) stops pagination
        // without issuing a second empty &before= call.
        const calls = stubDiscord({
            auditLogEntries: [{ id: "900000000000000001", action_type: 102, target_id: "deleted-1" }],
        });
        const { ctx } = makeCtx();
        await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: makeDb() } as never,
            ctx as never,
        );

        const auditCalls = calls.filter((u) => u.includes("/audit-logs"));
        expect(auditCalls).toHaveLength(1);
        expect(auditCalls[0]).toContain("action_type=102");
    });

    // --- the .ics feed ------------------------------------------------------
    //
    // WARNING: The .ics routes are a separate code path from the JSON routes, and
    // they had NO deletion coverage. Every test above requests /events, so
    // nothing would have caught a change that fixed the JSON payload while
    // leaving a deleted event in a subscriber's calendar -- and that is the
    // more durable harm, since a calendar app keeps the event until its UID
    // leaves the feed.
    //
    // This holds only because `handleGetIcs` and `handleGetEvents` share
    // `loadEvents`, so the merge (and therefore the deletion) is applied once,
    // before either has filtered. If that shared call is ever split -- e.g. an
    // .ics-specific read path -- these tests are what will fail.

    it("removes a deleted event from the .ics feed", async () => {
        const { text } = await refetchIcs({
            stored: [storedEvent("deleted-1", -7)],
            auditLogEntries: [{ action_type: DELETE, target_id: "deleted-1" }],
            path: "/calendar.ics",
        });

        expect(text).toContain("BEGIN:VCALENDAR");
        expect(text).not.toContain("UID:discord-deleted-1@");
        // The stale stored event is gone, so the only VEVENT left is the one
        // Discord still reports (the default fixture's public-1). Asserting the
        // live event survives is what stops this passing on a feed that
        // dropped everything.
        expect(text).toContain("UID:discord-public-1@");
    });

    it("keeps a completed event in the .ics feed", async () => {
        // The complement on the .ics side: archiving past events is what makes
        // the feed a record of the season, so a plain completion must survive.
        const { text } = await refetchIcs({
            stored: [storedEvent("completed-1", -7)],
            path: "/calendar.ics",
        });

        expect(text).toContain("UID:discord-completed-1@");
    });

    it("removes a deleted event from the officer .ics feed too", async () => {
        // Both feeds go through the same merge, so deletion has to hold on the
        // officer route as well -- it serves everything, including the event a
        // public subscriber must never have seen.
        const { text } = await refetchIcs({
            stored: [storedEvent("deleted-1", -7)],
            auditLogEntries: [{ action_type: DELETE, target_id: "deleted-1" }],
            path: "/officers/calendar.ics",
        });

        expect(text).toContain("BEGIN:VCALENDAR");
        expect(text).not.toContain("UID:discord-deleted-1@");
    });
});

describe("unconfigured officer channel", () => {
    // WARNING: This is the one place the policy is fail-CLOSED. Everywhere else an
    // unknown channel is public (the team asked for that). But with no officer
    // channel configured the Worker cannot tell an officer event from a public
    // one, so publishing "everything" would publish the officer calendar. It
    // serves nothing instead, and says so.
    const unconfigured = { OFFICERS_CHANNEL_ID: "" };

    it("serves an EMPTY public calendar rather than risking officer events", async () => {
        const { res } = await get("/events", { env: unconfigured });
        expect(res.status).toBe(200);
        expect((await res.json()) as unknown[]).toEqual([]);
    });

    it("serves an empty officer calendar too", async () => {
        const { res } = await get("/officers/events", { env: unconfigured });
        expect((await res.json()) as unknown[]).toEqual([]);
    });

    it("serves an empty .ics feed on both routes", async () => {
        // A feed with zero VEVENTs is valid iCalendar; asserting the envelope
        // is present proves it is a calendar response, not an error page.
        for (const path of ["/calendar.ics", "/officers/calendar.ics"]) {
            const { res } = await get(path, { env: unconfigured });
            const body = await res.text();
            expect(body).toContain("BEGIN:VCALENDAR");
            expect(body).not.toContain("BEGIN:VEVENT");
        }
    });

    it("reports X-Audience-Configured: false so the state is visible", async () => {
        for (const path of ["/events", "/officers/events", "/calendar.ics", "/officers/calendar.ics"]) {
            const { res } = await get(path, { env: unconfigured });
            expect(res.headers.get("X-Audience-Configured")).toBe("false");
        }
    });

    it("reports X-Audience-Configured: true when a channel is set", async () => {
        const { res } = await get("/events");
        expect(res.headers.get("X-Audience-Configured")).toBe("true");
    });

    it("does not write the event store while unconfigured", async () => {
        // Nothing is served, so it would be misleading to persist a result
        // computed under a broken configuration.
        const { db } = await get("/events", { env: unconfigured });
        expect(db.writeCount).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
    });

    it("treats whitespace-only as unconfigured, not as a channel id", async () => {
        const { res } = await get("/events", { env: { OFFICERS_CHANNEL_ID: "   " } });
        expect((await res.json()) as unknown[]).toEqual([]);
        expect(res.headers.get("X-Audience-Configured")).toBe("false");
    });
});

describe("caching", () => {
    it("persists the FULL event set, so officer routes can be served from the store", async () => {
        const { db } = await get("/events");
        // Storing only the public subset would force the officer routes to hit
        // Discord on every request.
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["officer-1", "public-1"]);
        expect(db.eventRows.get("officer-1")?.audience).toBe("officer");
    });

    it("stamps store_state.fetched_at so freshness survives across requests", async () => {
        const before = Date.now();
        const { db } = await get("/events");
        const fetchedAt = db.stateRow.fetched_at;
        expect(typeof fetchedAt).toBe("number");
        expect(fetchedAt).toBeGreaterThanOrEqual(before);
        expect(fetchedAt).toBeLessThanOrEqual(Date.now());
    });

    it("reports X-Cache: MISS on a cold store and HIT when fresh", async () => {
        expect((await get("/events")).res.headers.get("X-Cache")).toBe("MISS");
        expect((await get("/officers/events")).res.headers.get("X-Cache")).toBe("MISS");

        const warm = makeDb({ fetchedAt: Date.now(), events: [storedCalendarEvent("public-1")] });
        expect((await get("/events", { db: warm })).res.headers.get("X-Cache")).toBe("HIT");
    });

    it("filters correctly from a warm store without refetching Discord or writing D1", async () => {
        // Seed a warm store containing an officer event, then request the
        // PUBLIC route. This is the case that would leak if filtering were
        // skipped on the hit path.
        const db = makeDb({
            fetchedAt: Date.now(),
            events: [
                storedCalendarEvent("public-1", { name: "Software Work Session", channelId: SOFTWARE_VOICE }),
                storedCalendarEvent("officer-1", {
                    name: "Officer Budget Review",
                    channelId: OFFICER_VOICE,
                    audience: "officer",
                }),
            ],
        });
        const calls = stubDiscord({ failChannels: true });
        const { ctx } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );
        const body = (await res.json()) as { id: string }[];

        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(body.map((e) => e.id)).toEqual(["public-1"]);
        // No Discord traffic and no D1 writes at all -- the store was fresh.
        expect(calls).toHaveLength(0);
        expect(db.writeCount).toBe(0);
        expect(db.writes).toEqual([]);
    });

    it("serves a fresh store in one batch of three SELECTs with zero D1 writes", async () => {
        const db = makeDb({
            fetchedAt: Date.now(),
            events: [storedCalendarEvent("public-1", { name: "Fresh From D1" })],
        });
        const calls = stubDiscord();
        const { ctx } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );
        const body = (await res.json()) as { name: string }[];

        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(body.map((e) => e.name)).toEqual(["Fresh From D1"]);
        expect(calls).toHaveLength(0);
        expect(db.writeCount).toBe(0);
        expect(db.batchCalls).toBe(1);
        expect(db.batchSizes).toEqual([3]);
    });

    it("refetches once fetched_at is older than the TTL", async () => {
        // Freshness is `now - fetched_at < CACHE_TTL_SECONDS * 1000`, so a
        // 120s-old store with a 60s TTL is stale.
        const db = makeDb({
            fetchedAt: Date.now() - 120_000,
            events: [storedCalendarEvent("public-1", { name: "Stale Copy" })],
        });
        const calls = stubDiscord();
        const { ctx } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );

        // ENV.CACHE_TTL_SECONDS is 60, so a 120s-old store is stale.
        expect(res.headers.get("X-Cache")).toBe("MISS");
        expect(calls.filter((u) => u.includes("/scheduled-events"))).toHaveLength(1);
    });

    it("serves MISS and never persists from an unseeded store", async () => {
        // Safety rule 2: until the seed has marked the store authoritative, a
        // read computes the merged set in memory but writes nothing.
        const db = makeDb({ seeded: false });
        const res = await get("/events", { db });

        expect(res.res.headers.get("X-Cache")).toBe("MISS");
        expect(((await res.res.json()) as { id: string }[]).map((e) => e.id)).toEqual(["public-1"]);
        expect(res.db.writeCount).toBe(0);
        expect(res.db.eventRows.size).toBe(0);
        expect(res.db.stateRow.fetched_at).toBeNull();
    });
});

describe("D1 write budget", () => {
    // WARNING: A stale read hits Discord once (scheduled events) plus one
    // best-effort audit page, then persists the merged diff plus the state row
    // in ONE commit sequence. A fresh HIT performs one batch of three SELECTs
    // and zero writes. Both numbers are pinned here because a regression (a
    // write on the hit path, a second persist per miss, a per-route write)
    // multiplies D1 row writes and Discord rate-limit exposure.
    it("persists a stale miss once: one Discord event GET, one audit GET, one commit sequence", async () => {
        const db = makeDb({ fetchedAt: Date.now() - 600_000 });
        const calls = stubDiscord();
        const { ctx, promises } = makeCtx();

        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );
        await Promise.all(promises);

        expect(res.headers.get("X-Cache")).toBe("MISS");
        expect(calls.filter((u) => u.includes("/scheduled-events"))).toHaveLength(1);
        expect(calls.filter((u) => u.includes("/audit-logs"))).toHaveLength(1);
        // Two event upserts + one final state-upsert batch = one persist sequence.
        expect(db.batchCalls).toBe(3);
        expect(db.batchSizes).toEqual([3, 2, 1]);
        expect(db.writes.map((w) => w.kind)).toEqual(["upsert-event", "upsert-event", "upsert-state"]);
    });

    it("persists the SAME full set on every route, so the write count stays 1", async () => {
        const paths = ["/events", "/calendar.ics", "/officers/events", "/officers/calendar.ics"];
        for (const path of paths) {
            const { db } = await get(path);
            expect(Array.from(db.eventRows.keys()).sort()).toEqual(["officer-1", "public-1"]);
            expect(db.writes.map((w) => w.kind)).toEqual(["upsert-event", "upsert-event", "upsert-state"]);
        }
    });

    it("writes nothing at all on a cache hit", async () => {
        // A fresh store must be pure reads, or the write count scales with
        // traffic rather than with time.
        const db = makeDb({
            fetchedAt: Date.now(),
            events: [storedCalendarEvent("public-1", { name: "Software Work Session" })],
        });
        const calls = stubDiscord();
        const { ctx } = makeCtx();
        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: db } as never,
            ctx as never,
        );

        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(db.writes).toEqual([]);
        expect(db.writeCount).toBe(0);
        expect(calls).toHaveLength(0);
    });

    it("still persists once per miss with retention enabled", async () => {
        // Retention only changes which stored events survive the merge; it does
        // not add a second write path. Asserted both with unbounded retention
        // (the default) and with an explicit window.
        //
        // WARNING: The array is annotated rather than inlined into the `for`. Without
        // it TypeScript widens `[{}, { RETENTION_DAYS: "365" }]` to a union whose
        // first member is `{ RETENTION_DAYS?: undefined }`, and `undefined` is not
        // assignable to the `Record<string, string>` that `get`'s `env` option
        // expects -- so an empty case cannot be written as a bare `{}`.
        const retentionCases: Record<string, string>[] = [{}, { RETENTION_DAYS: "365" }];
        for (const env of retentionCases) {
            const { db } = await get("/events", { env });
            const stateWrites = db.writes.filter((w) => w.kind === "upsert-state");
            expect(stateWrites).toHaveLength(1);
            expect(db.batchCalls).toBe(3);
        }
    });

    it("keeps the shipped TTL at 60s (the agreed freshness window)", async () => {
        // Guards the actual config value, not just the code. `wrangler.jsonc` is
        // the deploy source of truth, so read it off disk: the TTL still governs
        // the Discord refetch cadence (and so D1 writes and Discord rate-limit
        // exposure). 60s was chosen to pick up Discord edits ~3x faster than the
        // old 180s without hammering Discord's rate-limited scheduled-events
        // endpoint -- do not lower it below 60.
        const { readFileSync } = await import("node:fs");
        const { resolve } = await import("node:path");
        const wrangler = readFileSync(resolve(__dirname, "../../../worker/wrangler.jsonc"), "utf8");
        const match = wrangler.match(/"CACHE_TTL_SECONDS"\s*:\s*"(\d+)"/);
        if (!match) throw new Error("CACHE_TTL_SECONDS not found in worker/wrangler.jsonc");

        const ttl = Number(match[1]);
        expect(ttl).toBe(60);
        expect(ttl).toBeGreaterThanOrEqual(60);
    });

    it("still persists once per miss when the TTL var is missing or malformed", async () => {
        // parseTtlSeconds falls back to 60s when the var is absent/unparseable.
        // A malformed value must not break freshness or skip the state stamp.
        for (const ttl of [undefined, "", "abc", "0", "-5"]) {
            const { db } = await get("/events", { env: ttl === undefined ? {} : { CACHE_TTL_SECONDS: ttl } });
            expect(db.writes.filter((w) => w.kind === "upsert-state")).toHaveLength(1);
            expect(db.stateRow.fetched_at).not.toBeNull();
        }
    });
});

describe("degraded channel fetch", () => {
    it("still serves the public calendar when the channel list is unavailable", async () => {
        // The channel fetch now happens only inside `/audiences`, so it cannot
        // affect the event routes at all. Kept as a guard in case a future
        // change puts it back on this path.
        const { res } = await get("/events", { failChannels: true });
        expect(res.status).toBe(200);
        expect((await res.json()) as unknown[]).toHaveLength(1);
    });

    it("still hides officer events when the channel list is unavailable", async () => {
        // WARNING: This is the improvement the channel-id design bought. Under the
        // old category-based rule the audience came from the channel's parent,
        // so losing the channel list degraded to publishing BOTH events -- a
        // leak on an unrelated Discord hiccup. Matching the channel id needs no
        // lookup, so the filter holds regardless.
        const { res } = await get("/events", { failChannels: true });
        const body = (await res.json()) as { id: string }[];
        expect(body.map((e) => e.id)).toEqual(["public-1"]);
    });

    it("does not even call the channels endpoint on an event route", async () => {
        // Quantifies the fix: with the channels fetch off this path, an event
        // request makes ONE Discord call instead of two. Driven through the
        // handler directly because `get()` stubs Discord itself.
        const calls = stubDiscord();
        const { ctx } = makeCtx();
        await worker.fetch(
            new Request("https://worker.test/events"),
            { ...ENV, EVENTS_DB: makeDb() } as never,
            ctx as never,
        );

        expect(calls.filter((u) => u.includes("/channels"))).toHaveLength(0);
        expect(calls.filter((u) => u.includes("/scheduled-events"))).toHaveLength(1);
    });
});

describe("event store unavailable", () => {
    const ROUTES = ["/events", "/officers/events", "/calendar.ics", "/officers/calendar.ics"];

    it("502s with the existing body when EVENTS_DB is unbound", async () => {
        // WARNING: Never an empty 200 list -- a missing binding is a store
        // failure, and serving [] would look like an empty calendar.
        for (const path of ROUTES) {
            const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
            stubDiscord();
            const { ctx } = makeCtx();
            const env = { ...ENV } as Record<string, unknown>;
            delete env.EVENTS_DB;
            const res = await worker.fetch(new Request(`https://worker.test${path}`), env as never, ctx as never);
            expect(res.status).toBe(502);
            expect((await res.json()) as unknown).toEqual({ error: "discord upstream unavailable" });
            expect(res.headers.get("Cache-Control")).toBe("no-store");
            expect(errorSpy).toHaveBeenCalledWith("event store unavailable: EVENTS_DB is not bound");
            errorSpy.mockRestore();
        }
    });

    it("502s with the existing body when D1 throws on a read", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = makeDb({ fetchedAt: null });
        db.failWhen = () => true;
        const { res } = await get("/events", { db });
        expect(res.status).toBe(502);
        expect((await res.json()) as unknown).toEqual({ error: "discord upstream unavailable" });
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("event store unavailable:"));
        errorSpy.mockRestore();
    });

    it("502s when Discord's scheduled-events fetch fails on a stale read, with no D1 writes", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = makeDb({ fetchedAt: null });
        const { res } = await get("/events", { db, failEvents: true });

        expect(res.status).toBe(502);
        expect((await res.json()) as unknown).toEqual({ error: "discord upstream unavailable" });
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(db.writeCount).toBe(0);
        expect(errorSpy).toHaveBeenCalledWith("event store unavailable: discord upstream returned 500");
        errorSpy.mockRestore();
    });

    it("keeps serving a fresh store even when Discord is down", async () => {
        // Freshness is what keeps a Discord outage from blanking the calendar.
        const db = makeDb({
            fetchedAt: Date.now(),
            events: [storedCalendarEvent("public-1", { name: "Software Work Session" })],
        });
        const { res } = await get("/events", { db, failEvents: true });
        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBe("HIT");
        expect(((await res.json()) as { id: string }[]).map((e) => e.id)).toEqual(["public-1"]);
    });

    it("keeps the 200 response with merged events when D1 persist fails after a stale read", async () => {
        // A persist error is logged and must not change the response; the
        // unchanged fetched_at makes the next request retry.
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = makeDb({ fetchedAt: null });
        db.failWhen = (_sql, _params, isWrite) => isWrite;
        const res = await get("/events", { db });

        expect(res.res.status).toBe(200);
        expect(res.res.headers.get("X-Cache")).toBe("MISS");
        expect(((await res.res.json()) as { id: string }[]).map((e) => e.id)).toEqual(["public-1"]);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(
            errorSpy.mock.calls.some((args) => String(args[0]).startsWith("event store refresh persist failed:")),
        ).toBe(true);
        errorSpy.mockRestore();
    });
});

describe("response contract", () => {
    it("keeps status, headers, and body shape on the JSON routes", async () => {
        for (const path of ["/events", "/officers/events"]) {
            const { res } = await get(path);
            expect(res.status).toBe(200);
            expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
            expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
            expect(res.headers.get("X-Cache")).toBe("MISS");
            expect(res.headers.get("X-Audience")).toBe(path === "/events" ? "public" : "officer");
            expect(res.headers.get("X-Audience-Configured")).toBe("true");
            expect(Array.isArray(await res.json())).toBe(true);
        }
    });

    it("keeps status, headers, and Content-Disposition on the .ics routes", async () => {
        for (const path of ["/calendar.ics", "/officers/calendar.ics"]) {
            const { res } = await get(path);
            expect(res.status).toBe(200);
            expect(res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
            expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
            expect(res.headers.get("Content-Disposition")).toBe('inline; filename="autoboat.ics"');
            expect(res.headers.get("X-Cache")).toBe("MISS");
            expect(await res.text()).toContain("BEGIN:VCALENDAR");
        }
    });
});

describe("GET /audiences", () => {
    it("reports the officer channel as the signal", async () => {
        const { res } = await get("/audiences");
        const body = (await res.json()) as {
            officersChannelId: string;
            configured: boolean;
            channels: { id: string; name: string; categoryId: string | null; audience: string }[];
        };

        expect(body.configured).toBe(true);
        expect(body.officersChannelId).toBe(OFFICER_VOICE);

        const byId = Object.fromEntries(body.channels.map((c) => [c.id, c]));
        expect(byId[OFFICER_VOICE]?.audience).toBe("officer");
        expect(byId[SOFTWARE_VOICE]?.audience).toBe("public");
        // Both live in the SAME category, which is the whole point.
        expect(byId[OFFICER_VOICE]?.categoryId).toBe(EVENTS_CATEGORY);
        expect(byId[SOFTWARE_VOICE]?.categoryId).toBe(EVENTS_CATEGORY);
    });

    it("lists channels and categories separately", async () => {
        const { res } = await get("/audiences");
        const body = (await res.json()) as {
            categories: { id: string }[];
            channels: { id: string }[];
        };

        // Categories are not channels and vice versa.
        expect(body.categories.map((c) => c.id)).toContain(EVENTS_CATEGORY);
        expect(body.categories.map((c) => c.id)).not.toContain(SOFTWARE_VOICE);
        expect(body.channels.map((c) => c.id)).not.toContain(EVENTS_CATEGORY);
    });

    it("warns when nothing is configured", async () => {
        const { res } = await get("/audiences", { env: { OFFICERS_CHANNEL_ID: "" } });
        const body = (await res.json()) as { configured: boolean; warning?: string };
        expect(body.configured).toBe(false);
        expect(body.warning).toContain("OFFICERS_CHANNEL_ID");
    });

    it("is not cached, so a config change is immediately visible", async () => {
        const { res } = await get("/audiences");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
    });

    it("502s when the channel list cannot be fetched at all", async () => {
        const { res } = await get("/audiences", { failChannels: true });
        expect(res.status).toBe(502);
    });
});

describe("protocol handling", () => {
    it("404s an unknown path", async () => {
        const { res } = await get("/nope");
        expect(res.status).toBe(404);
    });

    it("does not treat an unknown path as a public calendar route", async () => {
        // Guards against a prefix-matching router leaking /officers data on a
        // typo'd public path.
        const { res } = await get("/officers");
        expect(res.status).toBe(404);
    });

    it("404s the removed archive routes", async () => {
        // The archive channel was replaced by the D1 event store; the HTTP
        // health/seed/reconcile routes are gone with it, leaving no replacement.
        expect((await get("/archive/health")).res.status).toBe(404);
        expect((await get("/manage/archive/seed", { method: "POST" })).res.status).toBe(404);
        expect((await get("/manage/archive/reconcile", { method: "POST" })).res.status).toBe(404);
    });

    it("204s a preflight with CORS headers", async () => {
        const { res } = await get("/events", { method: "OPTIONS", origin: PROD_ORIGIN });
        expect(res.status).toBe(204);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
    });

    it("405s a non-GET method", async () => {
        const { res } = await get("/events", { method: "POST" });
        expect(res.status).toBe(405);
    });

    it("sets CORS on the officer routes too", async () => {
        const { res } = await get("/officers/events", { origin: PROD_ORIGIN });
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
    });
});

/**
 * CORS regression tests.
 *
 * The bug these pin: the response used to send the CONFIGURED origin verbatim,
 * regardless of who asked. Browsers reject a response whose
 * `Access-Control-Allow-Origin` is not the origin they sent, so every caller
 * other than that one exact origin failed with `NetworkError` -- the Worker
 * returned 200 the whole time, which made it look like a network problem
 * rather than a CORS one. Production worked; `npm run dev` did not.
 */
describe("CORS allowlist", () => {
    const DEV_ORIGIN = "http://localhost:3000";

    it("echoes an allowlisted origin", () => {
        expect(resolveAllowedOrigin(PROD_ORIGIN, PROD_ORIGIN)).toBe(PROD_ORIGIN);
    });

    it("echoes a second origin from the same comma-separated list", () => {
        const config = `${PROD_ORIGIN}, ${DEV_ORIGIN}`;
        expect(resolveAllowedOrigin(config, DEV_ORIGIN)).toBe(DEV_ORIGIN);
        expect(resolveAllowedOrigin(config, PROD_ORIGIN)).toBe(PROD_ORIGIN);
    });

    it("refuses an origin that is not on the list", () => {
        // null => the header is omitted, which is what makes the browser block it.
        expect(resolveAllowedOrigin(PROD_ORIGIN, "https://evil.example")).toBeNull();
    });

    it("is not fooled by a lookalike origin", () => {
        // A naive `startsWith`/`includes` check would accept both of these.
        expect(resolveAllowedOrigin(PROD_ORIGIN, "https://autoboat.aoe.vt.edu.evil.example")).toBeNull();
        expect(resolveAllowedOrigin(PROD_ORIGIN, "https://notautoboat.aoe.vt.edu")).toBeNull();
    });

    it("refuses a request with no Origin at all", () => {
        expect(resolveAllowedOrigin(PROD_ORIGIN, null)).toBeNull();
    });

    it("allows everything when the config is a bare star", () => {
        expect(resolveAllowedOrigin("*", "https://anything.example")).toBe("*");
    });

    it("treats a blank config as allowing nothing", () => {
        expect(resolveAllowedOrigin("", PROD_ORIGIN)).toBeNull();
        expect(resolveAllowedOrigin(undefined, PROD_ORIGIN)).toBeNull();
    });

    it("allows every local dev spelling and port without configuration", () => {
        // The regression: `localhost` and `127.0.0.1` are DISTINCT origins to
        // CORS, and so is every port. Enumerating them in ALLOWED_ORIGIN meant
        // the calendar silently broke for whichever spelling was missing, so
        // loopback is allowed by host instead.
        for (const origin of [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:5173",
            "http://127.0.0.1:4173",
            "http://[::1]:3000",
            "https://localhost:3000",
        ]) {
            expect(resolveAllowedOrigin("", origin)).toBe(origin);
        }
    });

    it("allows the www host when it is listed", () => {
        // www. SERVES the site rather than redirecting to the apex, so it is a
        // genuinely different origin -- and omitting it blocked the calendar
        // for anyone who arrived on the www URL.
        const config = `${PROD_ORIGIN}, https://www.autoboat.aoe.vt.edu`;
        expect(resolveAllowedOrigin(config, "https://www.autoboat.aoe.vt.edu")).toBe("https://www.autoboat.aoe.vt.edu");
    });

    it("does not treat the www host as equivalent to the apex", () => {
        // They are separate origins; listing one must not allow the other.
        expect(resolveAllowedOrigin(PROD_ORIGIN, "https://www.autoboat.aoe.vt.edu")).toBeNull();
    });

    it("does not allow a loopback LOOKALIKE", () => {
        // The loopback rule matches the whole host, not a prefix.
        for (const origin of [
            "http://localhost.evil.example:3000",
            "http://127.0.0.1.evil.example",
            "http://notlocalhost:3000",
            "https://localhost.evil.example",
        ]) {
            expect(resolveAllowedOrigin("", origin)).toBeNull();
        }
    });

    it("still requires non-loopback origins to be listed explicitly", () => {
        expect(resolveAllowedOrigin("", "https://staging.example")).toBeNull();
        expect(resolveAllowedOrigin("", "https://autoboat.aoe.vt.edu")).toBeNull();
    });

    it("ignores blank entries in the list", () => {
        expect(resolveAllowedOrigin(`, ${PROD_ORIGIN} ,`, PROD_ORIGIN)).toBe(PROD_ORIGIN);
        expect(resolveAllowedOrigin(",", PROD_ORIGIN)).toBeNull();
    });

    it("does not treat a star inside a larger list as a wildcard", () => {
        // Only a bare "*" turns the lockdown off. A star mixed into a longer
        // list is a misconfiguration and fails closed, so a careless append
        // cannot silently open the Worker to every origin. A typo like
        // "*.aoe.vt.edu" never matches anything either.
        expect(resolveAllowedOrigin(`*, ${PROD_ORIGIN}`, "https://evil.example")).toBeNull();
        expect(resolveAllowedOrigin(`*, ${PROD_ORIGIN}`, PROD_ORIGIN)).toBe(PROD_ORIGIN);
        expect(resolveAllowedOrigin("*.aoe.vt.edu", "https://evil.example")).toBeNull();
    });

    it("sends the caller's origin, not the configured one, on the response", async () => {
        const { res } = await get("/events", {
            origin: DEV_ORIGIN,
            env: { ALLOWED_ORIGIN: `${PROD_ORIGIN}, ${DEV_ORIGIN}` },
        });
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(DEV_ORIGIN);
    });

    it("omits the header for a disallowed origin on a success response", async () => {
        const { res } = await get("/events", { origin: "https://evil.example" });
        // Still 200 -- CORS is enforced by the browser, not the Worker.
        expect(res.status).toBe(200);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });

    it("omits the header for a disallowed origin on an error response", async () => {
        // The 404/405 paths build their own response, so they need the same
        // decision applied -- otherwise an allowed origin gets no ACAO on a
        // typo'd path and the failure looks like a network error.
        const notFound = await get("/nope", { origin: "https://evil.example" });
        expect(notFound.res.headers.get("Access-Control-Allow-Origin")).toBeNull();

        const methodNotAllowed = await get("/events", { method: "POST", origin: "https://evil.example" });
        expect(methodNotAllowed.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });

    it("emits Vary: Origin on every response, allowed or not", async () => {
        // Without Vary, a shared cache could serve an allowed caller's response
        // (which carries the header) to a disallowed one.
        const allowed = await get("/events", { origin: PROD_ORIGIN });
        expect(allowed.res.headers.get("Vary")).toContain("Origin");

        const disallowed = await get("/events", { origin: "https://evil.example" });
        expect(disallowed.res.headers.get("Vary")).toContain("Origin");
    });

    it("carries the CORS decision onto the .ics feed", async () => {
        const ok = await get("/calendar.ics", { origin: PROD_ORIGIN });
        expect(ok.res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);

        const blocked = await get("/calendar.ics", { origin: "https://evil.example" });
        expect(blocked.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });
});
