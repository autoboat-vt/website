/**
 * @jest-environment node
 *
 * Safety-rule tests for the D1 event store (task 001-11): the archive-channel
 * safety assertions ported to D1.
 *
 * WHY THESE TESTS EXIST. The event store is the only durable copy of past
 * Discord events, so every rule here protects history from an incomplete or
 * misclassified view:
 *
 * 1. Never write from a partial read: a failed, malformed, or unreadable
 *    Discord or audit response leaves stored events, the watermark, freshness,
 *    and pending rows untouched (only `last_error` may be recorded).
 * 2. Never treat an unseeded store as authoritative: refresh and routes serve
 *    merged live data without persisting, reconcile skips, and status warns
 *    with the seed remedy.
 * 3. Never write while the audience config is invalid: refresh, reconcile, and
 *    seed skip or refuse with zero D1 writes, and public routes serve [].
 *
 * The removed archive HTTP routes must stay gone (404), the seed must be
 * additive and idempotent, and the cron must log counts and fixed reasons only
 * -- never event names, descriptions, ids, tokens, or secrets.
 */

import { KEEP_FOREVER_MS } from "../../../worker/src/archive";
import { runSeed, seedEventStore } from "../../../worker/src/eventSeed";
import { eventToRow, getEventStoreStatus } from "../../../worker/src/eventStore";
import { reconcileEventStore, refreshEventStore } from "../../../worker/src/eventStoreSync";
import type { CalendarEvent, DiscordGuildScheduledEvent } from "../../../worker/src/events";
import worker, { GALLERY_CRON, RECONCILE_CRON } from "../../../worker/src/index";
import { FakeD1 } from "./d1Fake";

const GUILD = "1017960606403416085";
const OFFICER_CHANNEL = "1550594891766308997";
const PUBLIC_CHANNEL = "1550592611859955862";
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";

/** Fixed clock for deterministic timestamp assertions. */
const NOW = new Date("2026-12-18T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const PAST_START = "2026-12-01T19:00:00.000Z";
const PAST_END = "2026-12-01T20:00:00.000Z";

const ENV = {
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_GUILD_ID: GUILD,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: "60",
    OFFICERS_CHANNEL_ID: OFFICER_CHANNEL,
    SESSION_SECRET: "test-session-secret",
};

/** Build an env for the event-store functions; `db` may be undefined to model unbound D1. */
function makeEnv(db: FakeD1 | undefined, overrides: Record<string, unknown> = {}) {
    return { ...ENV, EVENTS_DB: db, ...overrides } as never;
}

/** No-op ExecutionContext that records waitUntil promises so tests can await them. */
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

/** A normalized CalendarEvent as the D1 store holds it. */
function calendarEvent(id: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id,
        name: `Event ${id}`,
        description: null,
        start: "2099-01-01T19:00:00.000Z",
        end: "2099-01-01T20:00:00.000Z",
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        cancelledDates: [],
        channelId: PUBLIC_CHANNEL,
        audience: "public",
        ...overrides,
    };
}

/** A raw Discord scheduled-event payload, as Discord's API returns it. */
function rawDiscordEvent(id: string, overrides: Partial<DiscordGuildScheduledEvent> = {}): DiscordGuildScheduledEvent {
    return {
        id,
        guild_id: GUILD,
        channel_id: PUBLIC_CHANNEL,
        name: `Event ${id}`,
        description: null,
        scheduled_start_time: "2099-01-01T19:00:00.000Z",
        scheduled_end_time: "2099-01-01T20:00:00.000Z",
        privacy_level: 2,
        status: 1,
        entity_type: 2,
        entity_metadata: null,
        user_count: null,
        image: null,
        recurrence_rule: null,
        ...overrides,
    };
}

/** Store a CalendarEvent row directly on the double. */
function seedEvent(db: FakeD1, event: CalendarEvent, updatedAtMs = 1000): void {
    db.seedEventRow(eventToRow(event, updatedAtMs));
}

/** Mark the store seeded in the double's state row. */
function seedSeeded(db: FakeD1, fetchedAt: number | null = null): void {
    db.seedStoreState({
        seeded: 1,
        seeded_at: 500,
        fetched_at: fetchedAt,
    });
}

/** Minimal KV read stub with a jest mock so tests can assert it was (not) called. */
function makeKv(value: unknown, error?: Error) {
    const get = jest.fn(async (_key: string, _options?: { type: "json" }) => {
        if (error) throw error;
        return value;
    });
    return { get, kv: { get } };
}

interface StubOptions {
    events?: DiscordGuildScheduledEvent[];
    eventsStatus?: number;
    eventsBody?: unknown;
    failEventsNetwork?: boolean;
    auditEntries?: { id?: string; action_type: number; target_id: string }[];
    auditStatus?: number;
    failAuditNetwork?: boolean;
}

/** Stub Discord at `global.fetch`, recording every URL called. */
function stubDiscord(opts: StubOptions = {}) {
    const calls: string[] = [];
    global.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/audit-logs")) {
            if (opts.failAuditNetwork) throw new Error("network down");
            if (opts.auditStatus) return new Response("nope", { status: opts.auditStatus });
            return new Response(JSON.stringify({ audit_log_entries: opts.auditEntries ?? [] }), { status: 200 });
        }
        if (url.includes("/scheduled-events")) {
            if (opts.failEventsNetwork) throw new Error("network down");
            if (opts.eventsStatus) return new Response("nope", { status: opts.eventsStatus });
            if (opts.eventsBody !== undefined) {
                return new Response(JSON.stringify(opts.eventsBody), { status: 200 });
            }
            return new Response(JSON.stringify(opts.events ?? []), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;
    return calls;
}

/**
 * Model a fresh Worker invocation by copying the persisted snapshot into a
 * brand-new D1 double. Nothing but the persisted rows crosses over, so any
 * state read back had to come from the store.
 */
function rehydrate(source: FakeD1): FakeD1 {
    const snapshot = source.snapshot();
    const next = new FakeD1();
    for (const row of snapshot.events) next.seedEventRow(row);
    for (const row of snapshot.pending) next.seedPendingRow(row);
    next.seedStoreState({
        seeded: snapshot.state.seeded,
        seeded_at: snapshot.state.seeded_at,
        fetched_at: snapshot.state.fetched_at,
        audit_watermark: snapshot.state.audit_watermark,
        last_reconcile: snapshot.state.last_reconcile,
        last_error: snapshot.state.last_error,
        updated_at: snapshot.state.updated_at,
    });
    return next;
}

/** Drive the Worker's real `fetch` handler and let waitUntil persistence settle. */
async function fetchRoute(
    path: string,
    opts: { db?: FakeD1 | null; method?: string; env?: Record<string, unknown> } = {},
) {
    const db = opts.db === undefined ? new FakeD1() : opts.db;
    const { ctx, promises } = makeCtx();
    const res = await worker.fetch(
        new Request(`https://worker.test${path}`, { method: opts.method ?? "GET" }),
        makeEnv(db ?? undefined, opts.env),
        ctx as never,
    );
    await Promise.all(promises);
    return { res, db };
}

/** Run the scheduled cron entry point and let its waitUntil jobs settle. */
async function runScheduledCron(cron: string, db: FakeD1) {
    const { ctx, promises } = makeCtx();
    await worker.scheduled({ cron } as never, makeEnv(db), ctx as never);
    await Promise.all(promises);
}

const realFetch = global.fetch;

afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
});

describe("safety rule 2: an unseeded store is inert", () => {
    it("refreshEventStore merges live data but does not persist when unseeded", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 0, fetched_at: null });
        stubDiscord({ events: [rawDiscordEvent("live-1")] });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((event) => event.id)).toEqual(["live-1"]);
        expect(result.state.seeded).toBe(false);
        expect(promises).toEqual([]);
        expect(db.writeCount).toBe(0);
        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.seeded).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
    });

    it("event routes serve merged live data from an unseeded store without persisting", async () => {
        for (const path of ["/events", "/calendar.ics"]) {
            const db = new FakeD1();
            db.seedStoreState({ seeded: 0, fetched_at: null });
            stubDiscord({ events: [rawDiscordEvent("live-1")] });

            const { res } = await fetchRoute(path, { db });

            expect(res.status).toBe(200);
            if (path === "/events") {
                const body = (await res.json()) as { id: string }[];
                expect(body.map((event) => event.id)).toEqual(["live-1"]);
            } else {
                expect(await res.text()).toContain("BEGIN:VEVENT");
            }
            expect(db.writeCount).toBe(0);
            expect(db.eventRows.size).toBe(0);
            expect(db.stateRow.seeded).toBe(0);
            expect(db.stateRow.fetched_at).toBeNull();
        }
    });

    it("reconcileEventStore skips an unseeded store with the seed remedy and zero writes", async () => {
        const db = new FakeD1();
        const calls = stubDiscord();

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({
            skipped: "event store has not been seeded; run: cd worker && bun run events:seed",
            result: null,
        });
        expect(db.writeCount).toBe(0);
        expect(calls).toEqual([]);
    });
});

describe("safety rule 1: failed, partial, or failed-write reads never corrupt the store", () => {
    it("a failed Discord fetch on a stale read returns 502 with zero D1 writes", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("stored-1"));
        const snapshot = db.snapshot();
        stubDiscord({ eventsStatus: 500 });

        const { res } = await fetchRoute("/events", { db });

        expect(res.status).toBe(502);
        expect((await res.json()) as unknown).toEqual({ error: "discord upstream unavailable" });
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(db.writeCount).toBe(0);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.stateRow.fetched_at).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith("event store unavailable: discord upstream returned 500");
    });

    it("a thrown Discord fetch error returns 502 with zero D1 writes", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = new FakeD1();
        seedSeeded(db, null);
        stubDiscord({ failEventsNetwork: true });

        const { res } = await fetchRoute("/events", { db });

        expect(res.status).toBe(502);
        expect((await res.json()) as unknown).toEqual({ error: "discord upstream unavailable" });
        expect(db.writeCount).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith("event store unavailable: network down");
    });

    it("a malformed Discord payload is rejected as a failed read with zero D1 writes", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("stored-1"));
        const snapshot = db.snapshot();
        stubDiscord({ eventsBody: { message: "partial payload" } });

        const { res } = await fetchRoute("/events", { db });

        expect(res.status).toBe(502);
        expect(db.writeCount).toBe(0);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(errorSpy).toHaveBeenCalledWith("event store unavailable: discord upstream returned a non-array payload");
    });

    it("reconcile records lastError on a Discord failure without touching events, watermark, or timestamps", async () => {
        const db = new FakeD1();
        seedSeeded(db, 111);
        db.seedStoreState({
            audit_watermark: "900000000000000001",
            last_reconcile: 222,
            last_error: "old error",
        });
        seedEvent(db, calendarEvent("stored-1"));
        db.seedPendingRow({ event_id: "stored-1", missing_since: 333 });
        const snapshot = db.snapshot();
        const calls = stubDiscord({ eventsStatus: 500 });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({
            skipped: "discord events unavailable: discord upstream returned 500",
            result: null,
        });
        // Only the state row is written, and only last_error changes.
        expect(db.writes.map((entry) => entry.kind)).toEqual(["upsert-state"]);
        expect(db.stateRow.last_error).toBe("discord events unavailable: discord upstream returned 500");
        expect(db.stateRow.fetched_at).toBe(111);
        expect(db.stateRow.last_reconcile).toBe(222);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.stateRow.seeded).toBe(1);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.pendingRows.get("stored-1")).toEqual({ event_id: "stored-1", missing_since: 333 });
        // No audit-log request after the scheduled-events failure.
        expect(calls.some((url) => url.includes("/audit-logs"))).toBe(false);
    });

    it("reconcile treats a malformed Discord payload as a failed read and writes only lastError", async () => {
        const db = new FakeD1();
        seedSeeded(db, 111);
        db.seedStoreState({ audit_watermark: "900000000000000001", last_reconcile: 222 });
        seedEvent(db, calendarEvent("stored-1"));
        const snapshot = db.snapshot();
        stubDiscord({ eventsBody: "not-an-array" });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({
            skipped: "discord events unavailable: discord upstream returned a non-array payload",
            result: null,
        });
        expect(db.writes.map((entry) => entry.kind)).toEqual(["upsert-state"]);
        expect(db.stateRow.last_error).toBe(
            "discord events unavailable: discord upstream returned a non-array payload",
        );
        expect(db.stateRow.fetched_at).toBe(111);
        expect(db.stateRow.last_reconcile).toBe(222);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
    });

    it("a failed audit read mid-reconcile leaves events and watermark untouched and records lastError", async () => {
        const db = new FakeD1();
        seedSeeded(db, 111);
        db.seedStoreState({
            audit_watermark: "900000000000000001",
            last_reconcile: 222,
            last_error: null,
        });
        seedEvent(db, calendarEvent("stored-1"));
        db.seedPendingRow({ event_id: "pending-1", missing_since: 333 });
        const snapshot = db.snapshot();
        stubDiscord({ events: [rawDiscordEvent("live-1")], auditStatus: 403 });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({ skipped: "audit log unavailable", result: null });
        expect(db.writes.map((entry) => entry.kind)).toEqual(["upsert-state"]);
        expect(db.stateRow.last_error).toBe("audit log unavailable");
        expect(db.stateRow.fetched_at).toBe(111);
        expect(db.stateRow.last_reconcile).toBe(222);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.pendingRows.get("pending-1")).toEqual({ event_id: "pending-1", missing_since: 333 });
    });

    it("a D1 write failure during stale refresh persist leaves existing events intact and freshness stale", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("stored-1"));
        const snapshot = db.snapshot();
        stubDiscord({ events: [rawDiscordEvent("live-1")] });
        db.failWhen = (_sql, _params, isWrite) => isWrite;

        const { res } = await fetchRoute("/events", { db });

        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBe("MISS");
        const body = (await res.json()) as { id: string }[];
        expect(body.map((event) => event.id).sort()).toEqual(["live-1", "stored-1"]);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.stateRow.fetched_at).toBeNull();
        expect(
            errorSpy.mock.calls.some((args) => String(args[0]).startsWith("event store refresh persist failed:")),
        ).toBe(true);
    });

    it("a D1 write failure during reconcile never deletes existing events or advances state", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("stored-1"));
        seedEvent(db, calendarEvent("deleted-1"));
        const snapshot = db.snapshot();
        stubDiscord({
            events: [],
            auditEntries: [{ id: "900000000000000005", action_type: 102, target_id: "deleted-1" }],
        });
        db.failWhen = (_sql, _params, isWrite) => isWrite;

        await expect(reconcileEventStore(makeEnv(db), NOW)).rejects.toThrow(/injected failure/);

        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.stateRow.last_reconcile).toBeNull();
        expect(db.stateRow.audit_watermark).toBeNull();
        expect(db.stateRow.last_error).toBeNull();
        expect(db.pendingRows.size).toBe(0);
    });
});

describe("safety rule 3: an invalid audience config never writes", () => {
    it("refreshEventStore does not persist while the audience config is invalid", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        db.seedStoreState({ audit_watermark: "900000000000000001" });
        stubDiscord({ events: [rawDiscordEvent("officer-1", { channel_id: OFFICER_CHANNEL })] });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db, { OFFICERS_CHANNEL_ID: "" }), ctx, NOW);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((event) => event.id)).toEqual(["officer-1"]);
        expect(promises).toEqual([]);
        expect(db.writeCount).toBe(0);
        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
    });

    it("reconcileEventStore skips with a fixed reason while the audience config is invalid", async () => {
        for (const value of ["", "   "]) {
            const db = new FakeD1();
            seedSeeded(db);
            seedEvent(db, calendarEvent("stored-1"));
            const snapshot = db.snapshot();
            const calls = stubDiscord();

            const outcome = await reconcileEventStore(makeEnv(db, { OFFICERS_CHANNEL_ID: value }), NOW);

            expect(outcome).toEqual({
                skipped: "no officer channel configured, so events cannot be classified",
                result: null,
            });
            expect(db.writeCount).toBe(0);
            expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
            expect(calls).toEqual([]);
        }
    });

    it("runSeed refuses with zero D1 writes when the audience config is invalid", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-1"));
        const snapshot = db.snapshot();
        const fetchSpy = jest.fn(async () => {
            throw new Error("fetch should not be called");
        });
        global.fetch = fetchSpy as unknown as typeof fetch;

        const outcome = await runSeed(makeEnv(db, { OFFICERS_CHANNEL_ID: "   " }), { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "audience-unconfigured",
            seeded: false,
            targetCount: 0,
            missingIds: [],
        });
        expect(outcome.detail).toContain("OFFICERS_CHANNEL_ID");
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(db.executed).toHaveLength(0);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
    });

    it("seedEventStore refuses an unconfigured audience with zero D1 statements", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-1"));

        const outcome = await seedEventStore({
            db,
            legacyEvents: [calendarEvent("legacy-1")],
            live: [calendarEvent("live-1")],
            deletedIds: new Set<string>(),
            now: NOW,
            retentionMs: KEEP_FOREVER_MS,
            audienceConfigured: false,
        });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "audience-unconfigured",
            seeded: false,
            targetCount: 0,
        });
        expect(db.executed).toHaveLength(0);
        expect(db.eventRows.has("existing-1")).toBe(true);
    });

    it("public routes serve [] with X-Audience-Configured: false and write nothing while unconfigured", async () => {
        for (const path of ["/events", "/officers/events", "/calendar.ics"]) {
            const db = new FakeD1();
            seedSeeded(db, null);
            seedEvent(db, calendarEvent("stored-1"));
            stubDiscord({ events: [rawDiscordEvent("officer-1", { channel_id: OFFICER_CHANNEL })] });

            const { res } = await fetchRoute(path, { db, env: { OFFICERS_CHANNEL_ID: "" } });

            expect(res.status).toBe(200);
            expect(res.headers.get("X-Audience-Configured")).toBe("false");
            if (path === "/calendar.ics") {
                const text = await res.text();
                expect(text).toContain("BEGIN:VCALENDAR");
                expect(text).not.toContain("BEGIN:VEVENT");
            } else {
                expect(await res.json()).toEqual([]);
            }
            expect(db.writeCount).toBe(0);
            expect(db.stateRow.fetched_at).toBeNull();
        }
    });
});

describe("seed refuses, never deletes, and is idempotent", () => {
    it("runSeed refuses when EVENTS_DB is unbound without touching Discord", async () => {
        const fetchSpy = jest.fn(async () => {
            throw new Error("fetch should not be called");
        });
        global.fetch = fetchSpy as unknown as typeof fetch;

        const outcome = await runSeed(makeEnv(undefined), { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "d1-unbound",
            detail: "EVENTS_DB is not bound",
            seeded: false,
            missingIds: [],
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("runSeed refuses with zero D1 writes when Discord is unavailable, leaving existing rows intact", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-1"));
        const snapshot = db.snapshot();
        const { kv, get } = makeKv({ fetchedAt: 1, events: [calendarEvent("legacy-1")] });
        stubDiscord({ eventsStatus: 500 });

        const outcome = await runSeed(makeEnv(db, { GALLERY_KV: kv }), { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "discord-unavailable",
            detail: "discord upstream returned 500",
            seeded: false,
            targetCount: 0,
            missingIds: [],
        });
        expect(get).not.toHaveBeenCalled();
        expect(db.executed).toHaveLength(0);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.stateRow.seeded).toBe(0);
    });

    it("runSeed refuses with zero D1 writes when the legacy KV read fails, leaving existing rows intact", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-1"));
        const snapshot = db.snapshot();
        const { kv, get } = makeKv(undefined, new Error("kv outage"));
        stubDiscord({ events: [rawDiscordEvent("live-1")], auditEntries: [] });

        const outcome = await runSeed(makeEnv(db, { GALLERY_KV: kv }), { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "legacy-kv-unreadable",
            detail: "kv outage",
            seeded: false,
            targetCount: 0,
            missingIds: [],
        });
        expect(get).toHaveBeenCalledWith("events:v2", { type: "json" });
        expect(db.executed).toHaveLength(0);
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.stateRow.seeded).toBe(0);
    });

    it("seedEventStore adds missing target rows and never deletes or truncates existing rows", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-extra", { name: "Existing Extra" }));
        seedEvent(db, calendarEvent("changed-1", { name: "Old Name" }));
        const existingExtraBefore = db.eventRows.get("existing-extra");

        const outcome = await seedEventStore({
            db,
            legacyEvents: null,
            live: [calendarEvent("changed-1", { name: "New Name" }), calendarEvent("new-1", { name: "Brand New" })],
            deletedIds: new Set<string>(),
            now: NOW,
            retentionMs: KEEP_FOREVER_MS,
            audienceConfigured: true,
        });

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 2,
            inserted: 1,
            updated: 1,
            unchanged: 0,
            missingIds: [],
            seeded: true,
        });
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["changed-1", "existing-extra", "new-1"]);
        expect(db.eventRows.get("existing-extra")).toEqual(existingExtraBefore);
        expect(db.eventRows.get("changed-1")?.name).toBe("New Name");
        expect(db.eventRows.get("new-1")?.name).toBe("Brand New");
        expect(db.executed.filter((entry) => entry.kind === "delete-event")).toHaveLength(0);
        expect(db.stateRow.seeded).toBe(1);
    });

    it("a failed seed write leaves existing rows and the seeded flag untouched", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-1"));
        db.failWhen = (sql, _params, isWrite) => isWrite && sql.startsWith("INSERT INTO events");

        const outcome = await seedEventStore({
            db,
            legacyEvents: null,
            live: [calendarEvent("live-1")],
            deletedIds: new Set<string>(),
            now: NOW,
            retentionMs: KEEP_FOREVER_MS,
            audienceConfigured: true,
        });

        expect(outcome).toMatchObject({ ok: false, reason: "write-failed", seeded: false });
        expect(outcome.detail).toContain("injected failure");
        expect(db.eventRows.has("existing-1")).toBe(true);
        expect(db.eventRows.has("live-1")).toBe(false);
        expect(db.stateRow.seeded).toBe(0);
        expect(db.stateRow.last_error).toMatch(/^seed failed: /);
    });

    it("an idempotent seed rerun writes zero event upserts and keeps the store seeded", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("existing-extra", { name: "Existing Extra" }));
        const legacyPast = calendarEvent("legacy-1", {
            name: "Legacy Past",
            start: PAST_START,
            end: PAST_END,
        });
        const { kv } = makeKv({ fetchedAt: 1, events: [legacyPast] });
        stubDiscord({ events: [rawDiscordEvent("live-1")], auditEntries: [] });
        const env = makeEnv(db, { GALLERY_KV: kv });

        const first = await runSeed(env, { now: NOW });
        expect(first).toMatchObject({ ok: true, targetCount: 2, inserted: 2, updated: 0, seeded: true });
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["existing-extra", "legacy-1", "live-1"]);

        const beforeRerun = db.writes.length;
        const later = new Date(NOW_MS + 120_000);
        const second = await runSeed(env, { now: later });

        expect(second).toMatchObject({
            ok: true,
            targetCount: 2,
            inserted: 0,
            updated: 0,
            unchanged: 2,
            missingIds: [],
            seeded: true,
        });
        const rerunWrites = db.writes.slice(beforeRerun);
        expect(rerunWrites.filter((entry) => entry.kind === "upsert-event")).toHaveLength(0);
        expect(rerunWrites.some((entry) => entry.kind === "upsert-state")).toBe(true);
        expect(db.stateRow.seeded).toBe(1);
        expect(db.stateRow.seeded_at).toBe(later.getTime());
        expect(db.stateRow.fetched_at).toBe(later.getTime());
        expect(db.stateRow.last_reconcile).toBe(later.getTime());
        expect(db.stateRow.last_error).toBeNull();
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["existing-extra", "legacy-1", "live-1"]);
    });
});

describe("getEventStoreStatus", () => {
    it("reports seeded, counts, timestamps, lastError, watermark, pending vanished, and warnings", async () => {
        const db = new FakeD1();
        seedSeeded(db, NOW_MS - 5_000);
        db.seedStoreState({
            seeded_at: NOW_MS - 10_000,
            audit_watermark: "900000000000000001",
            last_reconcile: NOW_MS - 1_000,
            last_error: null,
        });
        seedEvent(db, calendarEvent("evt-1"));
        seedEvent(db, calendarEvent("evt-2"));
        db.seedPendingRow({ event_id: "evt-b", missing_since: 2 });
        db.seedPendingRow({ event_id: "evt-a", missing_since: 1 });

        const status = await getEventStoreStatus(db, { audienceConfigured: true });

        expect(status).toEqual({
            seeded: true,
            audienceConfigured: true,
            eventCount: 2,
            fetchedAt: new Date(NOW_MS - 5_000).toISOString(),
            lastReconcile: new Date(NOW_MS - 1_000).toISOString(),
            lastError: null,
            auditWatermark: "900000000000000001",
            pendingVanished: ["evt-a", "evt-b"],
            warnings: [],
        });
        expect(db.writeCount).toBe(0);
    });

    it("reports lastError and the unseeded remedy warning", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 0, last_error: "seed incomplete: 2 missing" });

        const status = await getEventStoreStatus(db, { audienceConfigured: true });

        expect(status.seeded).toBe(false);
        expect(status.lastError).toBe("seed incomplete: 2 missing");
        expect(status.warnings).toEqual(["Event store is not seeded. Run: cd worker && bun run events:seed"]);
    });

    it("warns about both unseeded and unconfigured audience, never including event data", async () => {
        const db = new FakeD1();
        seedEvent(db, calendarEvent("secret-id-1", { name: "SECRET EVENT NAME", description: "SECRET DESCRIPTION" }));

        const status = await getEventStoreStatus(db, { audienceConfigured: false });

        expect(status.seeded).toBe(false);
        expect(status.eventCount).toBe(1);
        expect(status.warnings).toEqual([
            "Event store is not seeded. Run: cd worker && bun run events:seed",
            "No officer channel is configured, so events cannot be classified and the store will not be written",
        ]);
        const serialized = JSON.stringify(status);
        expect(serialized).not.toContain("SECRET EVENT NAME");
        expect(serialized).not.toContain("SECRET DESCRIPTION");
        expect(serialized).not.toContain("secret-id-1");
    });
});

describe("persisted state survives a fresh Worker invocation", () => {
    it("seed state survives a fresh Worker invocation and a fresh route read is a HIT", async () => {
        const realNow = new Date();
        const first = new FakeD1();
        first.seedStoreState({ seeded: 0, seeded_at: null, fetched_at: null });
        const legacyPast = calendarEvent("legacy-1", {
            name: "Legacy Past",
            start: "2020-01-01T19:00:00.000Z",
            end: "2020-01-01T20:00:00.000Z",
        });
        const { kv } = makeKv({ fetchedAt: 1, events: [legacyPast] });
        stubDiscord({
            events: [rawDiscordEvent("live-1")],
            auditEntries: [{ id: "900000000000000010", action_type: 102, target_id: "deleted-none" }],
        });

        const outcome = await runSeed(makeEnv(first, { GALLERY_KV: kv }), { now: realNow });
        expect(outcome).toMatchObject({ ok: true, seeded: true, targetCount: 2, inserted: 2 });

        // Fresh invocation: a new env and a new D1 double holding only the
        // persisted snapshot.
        const second = rehydrate(first);
        const status = await getEventStoreStatus(second, { audienceConfigured: true });
        expect(status.seeded).toBe(true);
        expect(status.eventCount).toBe(2);
        expect(status.fetchedAt).toBe(realNow.toISOString());
        expect(status.lastReconcile).toBe(realNow.toISOString());
        expect(status.lastError).toBeNull();
        expect(status.auditWatermark).toBe("900000000000000010");
        expect(status.pendingVanished).toEqual([]);
        expect(status.warnings).toEqual([]);

        global.fetch = (async () => {
            throw new Error("fresh read must not call Discord");
        }) as unknown as typeof fetch;
        const { ctx, promises } = makeCtx();
        const res = await worker.fetch(
            new Request("https://worker.test/events"),
            makeEnv(second, { CACHE_TTL_SECONDS: "3600" }),
            ctx as never,
        );
        await Promise.all(promises);

        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBe("HIT");
        const body = (await res.json()) as { id: string }[];
        expect(body.map((event) => event.id).sort()).toEqual(["legacy-1", "live-1"]);
        expect(second.writeCount).toBe(0);
    });

    it("reconcile state including pending vanished, watermark, and timestamps survives a fresh Worker invocation", async () => {
        const first = new FakeD1();
        seedSeeded(first, null);
        seedEvent(first, calendarEvent("past-1", { name: "Past Meeting", start: PAST_START, end: PAST_END }));
        seedEvent(
            first,
            calendarEvent("vanishing-1", {
                start: "2099-02-01T19:00:00.000Z",
                end: "2099-02-01T20:00:00.000Z",
            }),
        );
        stubDiscord({
            events: [rawDiscordEvent("live-1")],
            auditEntries: [{ id: "900000000000000004", action_type: 102, target_id: "deleted-1" }],
        });

        const outcome = await reconcileEventStore(makeEnv(first), NOW);
        expect(outcome).toMatchObject({
            skipped: null,
            result: { upserted: 2, deleted: 0, unchanged: 1, pendingVanished: 1, warnings: [] },
        });

        const second = rehydrate(first);
        const status = await getEventStoreStatus(second, { audienceConfigured: true });

        expect(status.seeded).toBe(true);
        expect(status.eventCount).toBe(3);
        expect(status.fetchedAt).toBe(NOW.toISOString());
        expect(status.lastReconcile).toBe(NOW.toISOString());
        expect(status.lastError).toBeNull();
        expect(status.auditWatermark).toBe("900000000000000004");
        expect(status.pendingVanished).toEqual(["vanishing-1"]);
        expect(status.warnings).toEqual([]);
    });

    it("a recorded lastError survives a fresh Worker invocation without losing events or watermark", async () => {
        const first = new FakeD1();
        seedSeeded(first, 111);
        first.seedStoreState({
            audit_watermark: "900000000000000001",
            last_reconcile: 222,
        });
        seedEvent(first, calendarEvent("stored-1"));
        stubDiscord({ eventsStatus: 500 });

        const outcome = await reconcileEventStore(makeEnv(first), NOW);
        expect(outcome.skipped).toBe("discord events unavailable: discord upstream returned 500");

        const second = rehydrate(first);
        const status = await getEventStoreStatus(second, { audienceConfigured: true });

        expect(status.seeded).toBe(true);
        expect(status.eventCount).toBe(1);
        expect(status.fetchedAt).toBe(new Date(111).toISOString());
        expect(status.lastReconcile).toBe(new Date(222).toISOString());
        expect(status.lastError).toBe("discord events unavailable: discord upstream returned 500");
        expect(status.auditWatermark).toBe("900000000000000001");
        expect(status.pendingVanished).toEqual([]);
        expect(status.warnings).toEqual([]);
        expect(second.writeCount).toBe(0);
    });
});

describe("removed archive routes", () => {
    it("404s /archive/health, /manage/archive/seed, and /manage/archive/reconcile without touching D1", async () => {
        const routes = [
            { path: "/archive/health", method: "GET" },
            { path: "/manage/archive/seed", method: "POST" },
            { path: "/manage/archive/reconcile", method: "POST" },
        ];

        for (const route of routes) {
            const db = new FakeD1();
            seedSeeded(db, null);
            const calls = stubDiscord();

            const { res } = await fetchRoute(route.path, { db, method: route.method });

            expect(res.status).toBe(404);
            expect((await res.json()) as unknown).toEqual({ error: "not found" });
            expect(db.executed).toHaveLength(0);
            expect(db.writeCount).toBe(0);
            expect(calls).toEqual([]);
        }
    });
});

describe("cron logs neither event data nor secrets", () => {
    it("the reconcile cron logs counts only, never event data or secrets", async () => {
        const secretName = "SECRET EVENT NAME";
        const secretDescription = "SECRET EVENT DESCRIPTION 424242";
        const db = new FakeD1();
        seedSeeded(db, null);
        const calls = stubDiscord({
            events: [rawDiscordEvent("evt-secret-1", { name: secretName, description: secretDescription })],
            auditEntries: [],
        });
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        await runScheduledCron(RECONCILE_CRON, db);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        const warnings = warnSpy.mock.calls.map((args) => String(args[0]));
        const errors = errorSpy.mock.calls.map((args) => String(args[0]));
        const all = [...logs, ...warnings, ...errors].join("\n");

        expect(calls.some((url) => url.includes("/scheduled-events"))).toBe(true);
        expect(logs).toEqual(["event store: reconcile ok, 1 upserted, 0 deleted, 0 unchanged, 0 pending vanished"]);
        expect(warnings).toEqual([]);
        expect(errors).toEqual([]);
        expect(all).not.toContain(secretName);
        expect(all).not.toContain(secretDescription);
        expect(all).not.toContain("evt-secret-1");
        expect(all).not.toContain("bot-token");
        expect(all).not.toContain("test-session-secret");
        expect(db.eventRows.get("evt-secret-1")?.name).toBe(secretName);
    });

    it("the reconcile cron logs a fixed skip reason for an unseeded store with no Discord calls", async () => {
        const db = new FakeD1();
        const calls = stubDiscord();
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        await runScheduledCron(RECONCILE_CRON, db);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        expect(logs).toEqual([
            "event store: skipped (event store has not been seeded; run: cd worker && bun run events:seed)",
        ]);
        expect(calls).toEqual([]);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(db.writeCount).toBe(0);
    });

    it("the reconcile cron logs only the failure message when reconcile throws, with no event data or secrets", async () => {
        const secretName = "SECRET EVENT NAME";
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("evt-secret-1", { name: secretName, description: "SECRET DESCRIPTION" }));
        db.failWhen = () => true;
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        await runScheduledCron(RECONCILE_CRON, db);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        const warnings = warnSpy.mock.calls.map((args) => String(args[0]));
        const errors = errorSpy.mock.calls.map((args) => String(args[0]));
        const all = [...logs, ...warnings, ...errors].join("\n");

        expect(errors.some((line) => line.startsWith("event store failed: "))).toBe(true);
        expect(all).not.toContain(secretName);
        expect(all).not.toContain("SECRET DESCRIPTION");
        expect(all).not.toContain("evt-secret-1");
        expect(all).not.toContain("bot-token");
        expect(all).not.toContain("test-session-secret");
    });
});

describe("cron dispatch guards", () => {
    it("keeps the reconcile schedule offset from the gallery tick in wrangler.jsonc", async () => {
        expect(RECONCILE_CRON).not.toBe(GALLERY_CRON);
        const { readFileSync } = await import("node:fs");
        const { resolve } = await import("node:path");
        const wrangler = readFileSync(resolve(__dirname, "../../../worker/wrangler.jsonc"), "utf8");
        const cronsBlock = wrangler.match(/"crons"\s*:\s*\[([\s\S]*?)\]/);
        if (!cronsBlock) throw new Error("triggers.crons not found in worker/wrangler.jsonc");
        expect(cronsBlock[1]).toContain(`"${GALLERY_CRON}"`);
        expect(cronsBlock[1]).toContain(`"${RECONCILE_CRON}"`);
    });

    it("the gallery cron (*/5) runs the gallery job only, not the reconcile", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        const calls = stubDiscord();
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        await runScheduledCron(GALLERY_CRON, db);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        // Drive is unconfigured in this env, so the gallery job logs its skip
        // warning; the reconcile job must not run at all.
        expect(warnSpy).toHaveBeenCalledWith("gallery sync skipped: Drive is not configured");
        expect(logs.some((line) => line.startsWith("event store:"))).toBe(false);
        expect(calls).toEqual([]);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(db.writeCount).toBe(0);
    });

    it("the reconcile cron runs the reconcile job only, not the gallery", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        const calls = stubDiscord({
            events: [rawDiscordEvent("evt-reconcile-1")],
            auditEntries: [],
        });
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        await runScheduledCron(RECONCILE_CRON, db);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        expect(logs).toEqual(["event store: reconcile ok, 1 upserted, 0 deleted, 0 unchanged, 0 pending vanished"]);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(calls.some((url) => url.includes("/scheduled-events"))).toBe(true);
        expect(db.eventRows.has("evt-reconcile-1")).toBe(true);
    });

    it("an absent cron value runs both jobs (local dev / ad hoc trigger)", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        stubDiscord({ events: [], auditEntries: [] });
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const { ctx, promises } = makeCtx();

        await worker.scheduled({} as never, makeEnv(db), ctx as never);
        await Promise.all(promises);

        const logs = logSpy.mock.calls.map((args) => String(args[0]));
        // Both branches fire: gallery's Drive-unconfigured warning and the
        // reconcile summary line.
        expect(warnSpy).toHaveBeenCalledWith("gallery sync skipped: Drive is not configured");
        expect(logs).toEqual(["event store: reconcile ok, 0 upserted, 0 deleted, 0 unchanged, 0 pending vanished"]);
        expect(errorSpy).not.toHaveBeenCalled();
    });
});
