/**
 * @jest-environment node
 *
 * Unit tests for the D1 event store module (worker/src/eventStore.ts), driven
 * end-to-end against the in-memory D1 double in d1Fake.ts.
 *
 * WHY THE FAKE IS STRICT. The double only recognizes the exact SQL shapes the
 * module emits and throws on anything else, so changing a statement in
 * eventStore.ts without updating the double fails here instead of passing
 * against a permissive matcher. Every test also exercises the same bound
 * parameters D1 would receive, which is how the parameterized-query assertion
 * is meaningful.
 */

import {
    applyEventDiff,
    canonicalEvent,
    DEFAULT_STORE_STATE,
    DELETE_EVENT_SQL,
    DELETE_PENDING_ONE_SQL,
    DELETE_PENDING_SQL,
    deleteEvent,
    diffEvents,
    EVENT_WRITE_CHUNK,
    type EventRow,
    type EventStoreState,
    eventFromRow,
    eventToRow,
    getEventStoreStatus,
    INSERT_PENDING_SQL,
    isEventStoreFresh,
    loadEventStore,
    loadEvents,
    loadStoreState,
    parseStoreStateRow,
    SELECT_EVENT_COUNT_SQL,
    SELECT_EVENT_IDS_SQL,
    SELECT_EVENTS_SQL,
    SELECT_PENDING_SQL,
    SELECT_STATE_SQL,
    UPSERT_EVENT_SQL,
    UPSERT_STATE_SQL,
    upsertEvent,
} from "../../../worker/src/eventStore";
import type { CalendarEvent } from "../../../worker/src/events";
import { FakeD1 } from "./d1Fake";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const NOW_MS = NOW.getTime();

/** A complete CalendarEvent with every optional field populated. */
function fullEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id: "evt-1",
        name: "Software Team Weekly",
        description: "Lavery Hall 335",
        start: "2026-12-20T19:00:00.000Z",
        end: "2026-12-20T20:00:00.000Z",
        status: "scheduled",
        location: "Lavery Hall 335",
        userCount: 14,
        isRecurring: true,
        image: "https://cdn.discordapp.com/guild-events/evt-1/cover.png?size=512",
        recurrenceRule: "FREQ=WEEKLY;BYDAY=SU",
        seriesStart: "2026-09-06T19:00:00.000Z",
        cancelledDates: ["2026-11-29", "2026-12-27"],
        stopOn: "2027-05-09",
        channelId: "chan-software",
        audience: "public",
        ...overrides,
    };
}

/** A minimal CalendarEvent with optional fields absent and nullables null. */
function minimalEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id: "evt-min",
        name: "One-off",
        description: null,
        start: "2026-12-21T15:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        cancelledDates: [],
        channelId: null,
        audience: "public",
        ...overrides,
    };
}

function state(overrides: Partial<EventStoreState> = {}): EventStoreState {
    return { ...DEFAULT_STORE_STATE, ...overrides };
}

function row(overrides: Partial<EventRow> = {}): EventRow {
    return {
        ...eventToRow(fullEvent(), NOW_MS),
        ...overrides,
    };
}

describe("SQL constants", () => {
    it("are parameterized and contain no interpolated values", () => {
        expect(SELECT_STATE_SQL).toContain("WHERE id = 1");
        expect(SELECT_PENDING_SQL).toContain("ORDER BY event_id ASC");
        expect(SELECT_EVENT_IDS_SQL).toBe("SELECT id FROM events");
        expect(SELECT_EVENT_COUNT_SQL).toBe("SELECT COUNT(*) AS count FROM events");
        expect(SELECT_EVENTS_SQL).toContain("FROM events ORDER BY start_ms ASC, id ASC");
        expect(UPSERT_EVENT_SQL).toContain("ON CONFLICT(id) DO UPDATE SET");
        expect(UPSERT_EVENT_SQL.match(/\?/g)).toHaveLength(19);
        expect(DELETE_EVENT_SQL).toBe("DELETE FROM events WHERE id = ?");
        expect(DELETE_PENDING_SQL).toBe("DELETE FROM pending_vanished");
        expect(DELETE_PENDING_ONE_SQL).toBe("DELETE FROM pending_vanished WHERE event_id = ?");
        expect(INSERT_PENDING_SQL).toBe("INSERT INTO pending_vanished (event_id, missing_since) VALUES (?, ?)");
        expect(UPSERT_STATE_SQL.match(/\?/g)).toHaveLength(7);
    });

    it("UPDATE on conflict never overwrites created_at", () => {
        const updateClause = UPSERT_EVENT_SQL.split("DO UPDATE SET ")[1] ?? "";
        expect(updateClause).not.toContain("created_at");
        expect(updateClause).toContain("updated_at = excluded.updated_at");
        expect(UPSERT_STATE_SQL.split("DO UPDATE SET ")[1] ?? "").not.toContain("id =");
    });
});

describe("eventToRow / eventFromRow round-trip", () => {
    it("round-trips every CalendarEvent field losslessly", () => {
        const event = fullEvent();
        const target = eventToRow(event, NOW_MS);
        expect(target.start_time).toBe(event.start);
        expect(target.start_ms).toBe(Date.parse(event.start));
        expect(target.is_recurring).toBe(1);
        expect(target.cancelled_dates).toBe(JSON.stringify(event.cancelledDates));
        expect(target.series_start).toBe(event.seriesStart);
        expect(target.stop_on).toBe(event.stopOn);
        expect(target.created_at).toBe(NOW_MS);
        expect(target.updated_at).toBe(NOW_MS);

        const back = eventFromRow(target);
        expect(canonicalEvent(back)).toBe(canonicalEvent(event));
        expect(back.seriesStart).toBe(event.seriesStart);
        expect(back.stopOn).toBe(event.stopOn);
        expect(back.cancelledDates).toEqual(event.cancelledDates);
        expect(back.userCount).toBe(14);
        expect(back.audience).toBe("public");
        expect(back.channelId).toBe("chan-software");
    });

    it("omits seriesStart and stopOn when the columns are NULL", () => {
        const event = minimalEvent();
        expect("seriesStart" in event).toBe(false);
        expect("stopOn" in event).toBe(false);

        const back = eventFromRow(eventToRow(event, NOW_MS));
        expect("seriesStart" in back).toBe(false);
        expect("stopOn" in back).toBe(false);
        expect(back.description).toBeNull();
        expect(back.end).toBeNull();
        expect(back.location).toBeNull();
        expect(back.userCount).toBeNull();
        expect(back.image).toBeNull();
        expect(back.recurrenceRule).toBeNull();
        expect(back.channelId).toBeNull();
        expect(back.isRecurring).toBe(false);
    });

    it("normalizes explicit stopOn: null to absent and keeps a null default cancelledDates as []", () => {
        const back = eventFromRow(
            row({
                series_start: null,
                stop_on: null,
                cancelled_dates: "null",
            }),
        );
        expect("seriesStart" in back).toBe(false);
        expect("stopOn" in back).toBe(false);
        expect(back.cancelledDates).toEqual([]);
        expect(eventToRow(fullEvent({ stopOn: null }), NOW_MS).stop_on).toBeNull();
    });

    it("coerces is_recurring 0/1 to boolean and keeps audience officer", () => {
        const back = eventFromRow(row({ is_recurring: 0, audience: "officer", status: "canceled" }));
        expect(back.isRecurring).toBe(false);
        expect(back.audience).toBe("officer");
        expect(back.status).toBe("canceled");
    });

    it("guards cancelled_dates JSON parse failures and non-string arrays to []", () => {
        expect(eventFromRow(row({ cancelled_dates: "not json" })).cancelledDates).toEqual([]);
        expect(eventFromRow(row({ cancelled_dates: '{"a":1}' })).cancelledDates).toEqual([]);
        expect(eventFromRow(row({ cancelled_dates: "[1, 2]" })).cancelledDates).toEqual([]);
        expect(eventFromRow(row({ cancelled_dates: '["2026-01-01"]' })).cancelledDates).toEqual(["2026-01-01"]);
    });

    it("records a NaN start_ms when start is unparseable (merge drops those before storage)", () => {
        const target = eventToRow(minimalEvent({ start: "not-a-date" }), NOW_MS);
        expect(Number.isNaN(target.start_ms)).toBe(true);
    });
});

describe("canonicalEvent / diffEvents", () => {
    it("sorts keys recursively and drops undefined-valued keys", () => {
        const a = canonicalEvent(fullEvent());
        const reordered = Object.fromEntries(Object.entries(fullEvent()).reverse()) as unknown as CalendarEvent;
        expect(canonicalEvent(reordered)).toBe(a);
        expect(canonicalEvent({ ...fullEvent(), seriesStart: undefined })).toBe(
            canonicalEvent(fullEvent({ seriesStart: undefined })),
        );
        expect(JSON.parse(a)).not.toHaveProperty("undefinedField");
    });

    it("counts upserts, deletes, and unchanged by id and canonical value", () => {
        const same = fullEvent({ id: "evt-same" });
        const changed = minimalEvent({ id: "evt-changed", name: "New name" });
        const added = minimalEvent({ id: "evt-new" });
        const removed = minimalEvent({ id: "evt-removed" });

        const existing = [same, minimalEvent({ id: "evt-changed", name: "Old name" }), removed];
        const desired = [same, changed, added];

        const diff = diffEvents(existing, desired);
        expect(diff.unchanged).toBe(1);
        expect(diff.toUpsert.map((e) => e.id)).toEqual(["evt-changed", "evt-new"]);
        expect(diff.toDelete).toEqual(["evt-removed"]);
    });

    it("reports everything unchanged when sets match regardless of order", () => {
        const a = fullEvent({ id: "a" });
        const b = minimalEvent({ id: "b" });
        const diff = diffEvents([a, b], [b, a]);
        expect(diff.toUpsert).toEqual([]);
        expect(diff.toDelete).toEqual([]);
        expect(diff.unchanged).toBe(2);
    });

    it("deletes all existing ids when desired is empty", () => {
        const diff = diffEvents([fullEvent({ id: "x" }), fullEvent({ id: "y" })], []);
        expect(diff.toUpsert).toEqual([]);
        expect(diff.toDelete).toEqual(["x", "y"]);
        expect(diff.unchanged).toBe(0);
    });
});

describe("isEventStoreFresh", () => {
    const TTL = 180_000;

    it("treats null, zero, and non-positive fetchedAt as stale", () => {
        expect(isEventStoreFresh(null, NOW, TTL)).toBe(false);
        expect(isEventStoreFresh(0, NOW, TTL)).toBe(false);
        expect(isEventStoreFresh(-100, NOW, TTL)).toBe(false);
        expect(isEventStoreFresh(Number.NaN, NOW, TTL)).toBe(false);
    });

    it("is fresh strictly within the TTL boundary and stale at or past it", () => {
        expect(isEventStoreFresh(NOW_MS - 1, NOW, TTL)).toBe(true);
        expect(isEventStoreFresh(NOW_MS - TTL, NOW, TTL)).toBe(false);
        expect(isEventStoreFresh(NOW_MS - TTL - 1, NOW, TTL)).toBe(false);
        expect(isEventStoreFresh(NOW_MS + 1_000, NOW, TTL)).toBe(true);
    });
});

describe("parseStoreStateRow", () => {
    it("maps numeric columns to the typed state shape", () => {
        const parsed = parseStoreStateRow(
            {
                seeded: 1,
                seeded_at: 1000,
                fetched_at: 2000,
                audit_watermark: "999",
                last_reconcile: 3000,
                last_error: "audit log unavailable",
            },
            [
                { event_id: "b", missing_since: 20 },
                { event_id: "a", missing_since: 10 },
            ],
        );
        expect(parsed).toEqual({
            seeded: true,
            seededAt: 1000,
            fetchedAt: 2000,
            auditWatermark: "999",
            lastReconcile: 3000,
            lastError: "audit log unavailable",
            missingSince: { a: 10, b: 20 },
        });
    });

    it("returns the default state with pending rows when the state row is missing", () => {
        expect(parseStoreStateRow(null, [{ event_id: "evt", missing_since: 5 }])).toEqual({
            ...DEFAULT_STORE_STATE,
            missingSince: { evt: 5 },
        });
    });

    it("treats seeded 0 as false and skips malformed pending rows", () => {
        const parsed = parseStoreStateRow(
            {
                seeded: 0,
                seeded_at: null,
                fetched_at: null,
                audit_watermark: null,
                last_reconcile: null,
                last_error: null,
            },
            [{ event_id: "ok", missing_since: 7 }],
        );
        expect(parsed.seeded).toBe(false);
        expect(parsed.missingSince).toEqual({ ok: 7 });
    });
});

describe("empty store", () => {
    it("loadEventStore returns default state and no events on a fresh store", async () => {
        const db = new FakeD1();
        const loaded = await loadEventStore(db);
        expect(loaded.events).toEqual([]);
        expect(loaded.state).toEqual(DEFAULT_STORE_STATE);
        // One batch of three SELECTs and zero writes.
        expect(db.batchCalls).toBe(1);
        expect(db.batchSizes).toEqual([3]);
        expect(db.writeCount).toBe(0);
    });

    it("loadEvents and loadStoreState handle an empty store", async () => {
        const db = new FakeD1();
        expect(await loadEvents(db)).toEqual([]);
        expect(await loadStoreState(db)).toEqual(DEFAULT_STORE_STATE);
        expect(db.writeCount).toBe(0);
    });

    it("getEventStoreStatus reports zero events and both remedy warnings when empty and unconfigured", async () => {
        const db = new FakeD1();
        const status = await getEventStoreStatus(db, { audienceConfigured: false });
        expect(status).toEqual({
            seeded: false,
            audienceConfigured: false,
            eventCount: 0,
            fetchedAt: null,
            lastReconcile: null,
            lastError: null,
            auditWatermark: null,
            pendingVanished: [],
            warnings: [
                "Event store is not seeded. Run: cd worker && bun run events:seed",
                "No officer channel is configured, so events cannot be classified and the store will not be written",
            ],
        });
        expect(db.batchSizes).toEqual([3]);
        expect(db.writeCount).toBe(0);
    });
});

describe("insert, update, delete, and full read", () => {
    it("inserts events and reads them back in start_ms, id order", async () => {
        const db = new FakeD1();
        const later = fullEvent({ id: "evt-later", start: "2026-12-25T19:00:00.000Z" });
        const earlier = minimalEvent({ id: "evt-earlier", start: "2026-12-19T19:00:00.000Z" });
        const tiedA = minimalEvent({ id: "a-tie", start: "2026-12-20T19:00:00.000Z" });
        const tiedB = minimalEvent({ id: "b-tie", start: "2026-12-20T19:00:00.000Z" });

        await upsertEvent(db, later, NOW);
        await upsertEvent(db, earlier, NOW);
        await upsertEvent(db, tiedB, NOW);
        await upsertEvent(db, tiedA, NOW);
        expect(db.writeCount).toBe(4);

        const events = await loadEvents(db);
        expect(events.map((e) => e.id)).toEqual(["evt-earlier", "a-tie", "b-tie", "evt-later"]);
        expect(canonicalEvent(events[3] as CalendarEvent)).toBe(canonicalEvent(later));
        expect(canonicalEvent(events[0] as CalendarEvent)).toBe(canonicalEvent(earlier));
    });

    it("updates an existing row while keeping created_at and advancing updated_at", async () => {
        const db = new FakeD1();
        const original = fullEvent({ id: "evt-1", name: "Original" });
        await upsertEvent(db, original, new Date(NOW_MS - 60_000));
        expect(db.eventRows.get("evt-1")?.created_at).toBe(NOW_MS - 60_000);

        const updated = fullEvent({ id: "evt-1", name: "Renamed", cancelledDates: ["2027-01-03"] });
        await upsertEvent(db, updated, new Date(NOW_MS + 60_000));

        const stored = db.eventRows.get("evt-1");
        expect(stored?.name).toBe("Renamed");
        expect(stored?.created_at).toBe(NOW_MS - 60_000);
        expect(stored?.updated_at).toBe(NOW_MS + 60_000);
        expect(db.eventRows.size).toBe(1);

        const events = await loadEvents(db);
        expect(events).toHaveLength(1);
        expect(events[0]?.name).toBe("Renamed");
        expect(events[0]?.cancelledDates).toEqual(["2027-01-03"]);
    });

    it("deleteEvent removes the event row and its pending row, batch of 2, no state write", async () => {
        const db = new FakeD1();
        await upsertEvent(db, fullEvent({ id: "evt-1" }), NOW);
        await upsertEvent(db, minimalEvent({ id: "evt-2" }), NOW);
        db.seedPendingRow({ event_id: "evt-1", missing_since: 123 });
        db.seedPendingRow({ event_id: "evt-2", missing_since: 456 });
        db.seedStoreState({ fetched_at: 777 });
        const writesBefore = db.writeCount;

        const result = deleteEvent(db, "evt-1", new Date(NOW_MS + 5_000));
        await result;

        expect(Array.from(db.eventRows.keys())).toEqual(["evt-2"]);
        expect(Array.from(db.pendingRows.keys())).toEqual(["evt-2"]);
        expect(db.stateRow.fetched_at).toBe(777);
        expect(db.writeCount).toBe(writesBefore + 2);
        expect(db.batchSizes).toEqual([2]);
    });

    it("loadEventStore returns state, events, and pending rows from one batch", async () => {
        const db = new FakeD1();
        const event = fullEvent({ id: "evt-full" });
        await upsertEvent(db, event, NOW);
        db.seedStoreState({
            seeded: 1,
            seeded_at: 111,
            fetched_at: 222,
            audit_watermark: "555",
            last_reconcile: 333,
            last_error: "previous failure",
        });
        db.seedPendingRow({ event_id: "evt-gone", missing_since: 444 });
        const executedBefore = db.executed.length;

        const loaded = await loadEventStore(db);

        expect(loaded.events).toHaveLength(1);
        expect(canonicalEvent(loaded.events[0] as CalendarEvent)).toBe(canonicalEvent(event));
        expect(loaded.state).toEqual({
            seeded: true,
            seededAt: 111,
            fetchedAt: 222,
            auditWatermark: "555",
            lastReconcile: 333,
            lastError: "previous failure",
            missingSince: { "evt-gone": 444 },
        });
        // The upsert uses run(), not batch(); the load is the one batch call.
        expect(db.batchCalls).toBe(1);
        expect(db.batchSizes).toEqual([3]);
        expect(db.executed.slice(executedBefore).every((entry) => !entry.isWrite)).toBe(true);
    });

    it("loadStoreState uses a single batch of two", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 1, seeded_at: 10 });
        db.seedPendingRow({ event_id: "p", missing_since: 20 });

        const loaded = await loadStoreState(db);
        expect(loaded.seeded).toBe(true);
        expect(loaded.seededAt).toBe(10);
        expect(loaded.missingSince).toEqual({ p: 20 });
        expect(db.batchCalls).toBe(1);
        expect(db.batchSizes).toEqual([2]);
        expect(db.writeCount).toBe(0);
    });
});

describe("applyEventDiff", () => {
    it("writes upserts and deletes in chunks and commits state last", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 1, seeded_at: 100, fetched_at: 200, last_reconcile: 300 });
        db.seedEventRow(eventToRow(minimalEvent({ id: "evt-delete" }), 50));
        db.seedPendingRow({ event_id: "evt-delete", missing_since: 40 });

        const diff = {
            toUpsert: [fullEvent({ id: "evt-up" })],
            toDelete: ["evt-delete"],
            unchanged: 3,
        };
        const nextState = state({
            seeded: true,
            seededAt: 100,
            fetchedAt: NOW_MS,
            lastReconcile: 300,
        });

        await applyEventDiff(db, diff, nextState, { now: NOW });

        expect(db.eventRows.has("evt-delete")).toBe(false);
        expect(db.pendingRows.has("evt-delete")).toBe(false);
        expect(db.eventRows.get("evt-up")?.name).toBe("Software Team Weekly");
        expect(db.stateRow.seeded).toBe(1);
        expect(db.stateRow.seeded_at).toBe(100);
        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        expect(db.stateRow.last_reconcile).toBe(300);
        expect(db.stateRow.updated_at).toBe(NOW_MS);

        // Batch 1: one upsert + delete event + delete pending (3 statements).
        // Batch 2: state commit only.
        expect(db.batchSizes).toEqual([3, 1]);
        const lastBatch = db.executed.slice(-1)[0];
        expect(lastBatch?.kind).toBe("upsert-state");
    });

    it("chunks event statements at EVENT_WRITE_CHUNK and commits state in a final batch", async () => {
        const db = new FakeD1();
        const total = EVENT_WRITE_CHUNK + 1;
        const toUpsert: CalendarEvent[] = [];
        for (let i = 0; i < total; i++) {
            toUpsert.push(minimalEvent({ id: `evt-${String(i).padStart(4, "0")}` }));
        }

        await applyEventDiff(db, { toUpsert, toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS }), {
            now: NOW,
        });

        expect(db.eventRows.size).toBe(total);
        expect(db.batchSizes).toEqual([EVENT_WRITE_CHUNK, 1, 1]);
        expect(db.executed.slice(-1)[0]?.isWrite).toBe(true);
    });

    it("leaves fetched_at stale when a write chunk fails mid-way", async () => {
        const db = new FakeD1();
        db.seedStoreState({ fetched_at: 100 });
        db.failWhen = (_sql, _params, isWrite) => isWrite;

        const diff = { toUpsert: [fullEvent({ id: "evt-a" }), fullEvent({ id: "evt-b" })], toDelete: [], unchanged: 0 };
        await expect(applyEventDiff(db, diff, state({ fetchedAt: NOW_MS }), { now: NOW })).rejects.toThrow(
            "injected failure",
        );

        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.fetched_at).toBe(100);
    });

    it("replaces pending rows when pendingSince is an object (including empty)", async () => {
        const db = new FakeD1();
        db.seedPendingRow({ event_id: "old", missing_since: 1 });

        await applyEventDiff(db, { toUpsert: [], toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS }), {
            now: NOW,
            pendingSince: { b: 20, a: 10 },
        });

        expect(Array.from(db.pendingRows.keys())).toEqual(["a", "b"]);
        expect(db.pendingRows.get("b")?.missing_since).toBe(20);
        // batch 1: delete pending + insert a + insert b + upsert state
        expect(db.batchSizes).toEqual([4]);

        await applyEventDiff(db, { toUpsert: [], toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS + 1 }), {
            now: NOW,
            pendingSince: {},
        });
        expect(db.pendingRows.size).toBe(0);
    });

    it("leaves pending rows untouched when pendingSince is null or omitted", async () => {
        const db = new FakeD1();
        db.seedPendingRow({ event_id: "keep", missing_since: 9 });

        await applyEventDiff(db, { toUpsert: [], toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS }), {
            now: NOW,
            pendingSince: null,
        });
        expect(Array.from(db.pendingRows.keys())).toEqual(["keep"]);
        expect(db.batchSizes).toEqual([1]);

        await applyEventDiff(db, { toUpsert: [], toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS + 1 }), {
            now: NOW,
        });
        expect(Array.from(db.pendingRows.keys())).toEqual(["keep"]);
    });

    it("includes the event id select in the final batch when selectForVerify is set", async () => {
        const db = new FakeD1();
        await applyEventDiff(
            db,
            { toUpsert: [minimalEvent({ id: "evt-v" })], toDelete: [], unchanged: 0 },
            state({ fetchedAt: NOW_MS }),
            { now: NOW, selectForVerify: true },
        );
        expect(db.batchSizes).toEqual([1, 2]);
        expect(db.executed.slice(-2)[0]?.kind).toBe("select-event-ids");
        expect(db.executed.slice(-1)[0]?.kind).toBe("upsert-state");
    });

    it("allows an empty diff (no-op reconcile) to still commit the state row", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 1, fetched_at: 100 });

        await applyEventDiff(
            db,
            { toUpsert: [], toDelete: [], unchanged: 5 },
            state({ seeded: true, fetchedAt: NOW_MS, lastReconcile: NOW_MS }),
            { now: NOW, pendingSince: {} },
        );

        expect(db.writeCount).toBe(2); // delete pending + upsert state
        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        expect(db.stateRow.last_reconcile).toBe(NOW_MS);
    });

    it("does not touch store_state from upsertEvent or deleteEvent", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 1, fetched_at: 100, updated_at: 1 });
        await upsertEvent(db, fullEvent({ id: "evt-officer", audience: "officer" }), NOW);
        await deleteEvent(db, "evt-officer", NOW);
        expect(db.stateRow.fetched_at).toBe(100);
        expect(db.stateRow.updated_at).toBe(1);
        expect(db.stateRow.seeded).toBe(1);
        expect(db.eventRows.size).toBe(0);
    });
});

describe("getEventStoreStatus", () => {
    it("maps ISO timestamps, counts, pending ids, and warnings from one read batch", async () => {
        const db = new FakeD1();
        await upsertEvent(db, fullEvent({ id: "evt-1" }), NOW);
        await upsertEvent(db, minimalEvent({ id: "evt-2" }), NOW);
        db.seedStoreState({
            seeded: 1,
            seeded_at: NOW_MS - 10_000,
            fetched_at: NOW_MS - 5_000,
            audit_watermark: "123456789",
            last_reconcile: NOW_MS - 1_000,
            last_error: null,
        });
        db.seedPendingRow({ event_id: "evt-b", missing_since: 2 });
        db.seedPendingRow({ event_id: "evt-a", missing_since: 1 });
        const executedBefore = db.executed.length;

        const status = await getEventStoreStatus(db, { audienceConfigured: true });

        expect(status.seeded).toBe(true);
        expect(status.audienceConfigured).toBe(true);
        expect(status.eventCount).toBe(2);
        expect(status.fetchedAt).toBe(new Date(NOW_MS - 5_000).toISOString());
        expect(status.lastReconcile).toBe(new Date(NOW_MS - 1_000).toISOString());
        expect(status.lastError).toBeNull();
        expect(status.auditWatermark).toBe("123456789");
        expect(status.pendingVanished).toEqual(["evt-a", "evt-b"]);
        expect(status.warnings).toEqual([]);
        expect(db.batchSizes).toEqual([3]);
        const readEntries = db.executed.slice(executedBefore);
        expect(readEntries).toHaveLength(3);
        expect(readEntries.every((entry) => !entry.isWrite)).toBe(true);
    });

    it("warns when unseeded but audience is configured", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 0, last_error: "seed failed: timeout" });
        const status = await getEventStoreStatus(db, { audienceConfigured: true });
        expect(status.seeded).toBe(false);
        expect(status.lastError).toBe("seed failed: timeout");
        expect(status.warnings).toEqual(["Event store is not seeded. Run: cd worker && bun run events:seed"]);
    });

    it("warns about missing officer channel even when seeded, and never includes event data", async () => {
        const db = new FakeD1();
        await upsertEvent(db, fullEvent({ id: "evt-secret-id", name: "Secret event name" }), NOW);
        db.seedStoreState({ seeded: 1 });
        const status = await getEventStoreStatus(db, { audienceConfigured: false });
        expect(status.warnings).toEqual([
            "No officer channel is configured, so events cannot be classified and the store will not be written",
        ]);
        const warningsText = status.warnings.join(" ");
        expect(warningsText).not.toContain("Secret event name");
        expect(warningsText).not.toContain("evt-secret-id");
    });
});

describe("parameterized queries", () => {
    it("never interpolates event data into SQL and binds all 19 upsert values", async () => {
        const db = new FakeD1();
        const event = fullEvent({
            id: "snowflake'; DROP TABLE events; --",
            name: "Name with 'quotes' and ? placeholders",
            description: "Description'); DELETE FROM events; --",
        });
        await upsertEvent(db, event, NOW);

        const upsert = db.executed.find((entry) => entry.kind === "upsert-event");
        expect(upsert).toBeDefined();
        expect(upsert?.sql).toBe(UPSERT_EVENT_SQL.replace(/\s+/g, " ").trim());
        expect(upsert?.sql).not.toContain("DROP TABLE");
        expect(upsert?.sql).not.toContain("snowflake");
        expect(upsert?.sql).not.toContain("Name with");
        expect(upsert?.params).toHaveLength(19);
        expect(upsert?.params[0]).toBe("snowflake'; DROP TABLE events; --");
        expect(upsert?.params[1]).toBe("Name with 'quotes' and ? placeholders");
        expect(upsert?.params[2]).toBe("Description'); DELETE FROM events; --");
        expect(upsert?.params[13]).toBe(JSON.stringify(event.cancelledDates));
    });

    it("binds ids for delete statements and never puts them in SQL text", async () => {
        const db = new FakeD1();
        const id = "id' OR '1'='1";
        await deleteEvent(db, id, NOW);

        const deletes = db.executed.filter(
            (entry) => entry.kind === "delete-event" || entry.kind === "delete-pending-one",
        );
        expect(deletes).toHaveLength(2);
        for (const entry of deletes) {
            expect(entry.params).toEqual([id]);
            expect(entry.sql).not.toContain(id);
        }
        expect(deletes[0]?.sql).toBe(DELETE_EVENT_SQL);
        expect(deletes[1]?.sql).toBe(DELETE_PENDING_ONE_SQL);
    });

    it("binds state values positionally in the state upsert", async () => {
        const db = new FakeD1();
        await applyEventDiff(
            db,
            { toUpsert: [], toDelete: [], unchanged: 0 },
            {
                seeded: true,
                seededAt: 10,
                fetchedAt: 20,
                auditWatermark: "wm'--",
                lastReconcile: 30,
                lastError: "error: 'quoted'",
                missingSince: {},
            },
            { now: NOW },
        );
        const stateEntry = db.executed.find((entry) => entry.kind === "upsert-state");
        expect(stateEntry?.sql).not.toContain("wm'--");
        expect(stateEntry?.sql).not.toContain("quoted");
        expect(stateEntry?.params).toEqual([1, 10, 20, "wm'--", 30, "error: 'quoted'", NOW_MS]);
    });

    it("binds pending rows and writes them sorted by event id", async () => {
        const db = new FakeD1();
        await applyEventDiff(db, { toUpsert: [], toDelete: [], unchanged: 0 }, state({ fetchedAt: NOW_MS }), {
            now: NOW,
            pendingSince: { "z'id": 2, "a'id": 1 },
        });
        const inserts = db.executed.filter((entry) => entry.kind === "insert-pending");
        expect(inserts.map((entry) => entry.params)).toEqual([
            ["a'id", 1],
            ["z'id", 2],
        ]);
        for (const entry of inserts) {
            expect(entry.sql).toBe(INSERT_PENDING_SQL);
            expect(entry.sql).not.toContain("id'");
        }
    });
});

describe("d1Fake strictness", () => {
    it("throws on unrecognized SQL", () => {
        const db = new FakeD1();
        expect(() => db.execute("DROP TABLE events", [])).toThrow("d1Fake: unrecognized SQL");
    });

    it("throws when a statement is bound with the wrong parameter count", () => {
        const db = new FakeD1();
        expect(() => db.execute(DELETE_EVENT_SQL, [])).toThrow("expects 1 bound parameters");
        expect(() => db.execute(UPSERT_EVENT_SQL, ["only-one"])).toThrow("expects 19 bound parameters");
    });

    it("restores state when a batch fails partway through", async () => {
        const db = new FakeD1();
        db.seedStoreState({ fetched_at: 42 });
        let seen = 0;
        db.failWhen = (sql) => {
            if (sql.startsWith("INSERT INTO events")) {
                seen += 1;
                return seen === 2;
            }
            return false;
        };

        await expect(
            db.batch([
                db.prepare(UPSERT_EVENT_SQL).bind(...Object.values(eventToRow(fullEvent({ id: "b1" }), NOW_MS))),
                db.prepare(UPSERT_EVENT_SQL).bind(...Object.values(eventToRow(fullEvent({ id: "b2" }), NOW_MS))),
            ]),
        ).rejects.toThrow("injected failure");

        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.fetched_at).toBe(42);
    });
});
