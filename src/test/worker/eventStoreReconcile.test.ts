/**
 * @jest-environment node
 *
 * Unit tests for the D1 event-store sync and reconcile module
 * (worker/src/eventStoreSync.ts), driven against the in-memory D1 double in
 * d1Fake.ts with Discord stubbed at the global `fetch` boundary.
 *
 * The assertions that matter most are the safety rules: a fresh read makes
 * zero Discord calls and zero D1 writes; an unseeded or audience-unconfigured
 * store never persists; a failed Discord or audit read on the cron records
 * only `last_error` and leaves events, watermark, fetched_at, and pending
 * rows untouched; and a persistence failure never changes the response or
 * advances `fetched_at`.
 */

import { eventToRow } from "../../../worker/src/eventStore";
import {
    confirmedVanished,
    EventStoreUnavailableError,
    nextMissingSince,
    reconcileEventStore,
    refreshEventStore,
    VANISH_CONFIRM_MS,
} from "../../../worker/src/eventStoreSync";
import { type CalendarEvent, type DiscordGuildScheduledEvent, normalizeEvents } from "../../../worker/src/events";
import { FakeD1 } from "./d1Fake";

const GUILD = "1017960606403416085";
const OFFICER_CHANNEL = "1550594891766308997";
const PUBLIC_CHANNEL = "1550592611859955862";
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";

/** Fixed clock: past events are before this, upcoming events after it. */
const NOW = new Date("2026-12-18T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const PAST_START = "2026-12-01T19:00:00.000Z";
const PAST_END = "2026-12-01T20:00:00.000Z";
const UPCOMING_START = "2026-12-20T19:00:00.000Z";
const UPCOMING_END = "2026-12-20T20:00:00.000Z";

const ENV = {
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_GUILD_ID: GUILD,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: "60",
    OFFICERS_CHANNEL_ID: OFFICER_CHANNEL,
};

/** Build an env for the sync functions; `db` may be undefined to model an unbound D1. */
function makeEnv(db: FakeD1 | undefined, overrides: Record<string, unknown> = {}) {
    return { ...ENV, EVENTS_DB: db, ...overrides } as never;
}

/** A no-op ExecutionContext that records waitUntil promises so tests can await them. */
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

/** A stored CalendarEvent with the fields the merge reads. */
function calendarEvent(id: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id,
        name: `Event ${id}`,
        description: null,
        start: UPCOMING_START,
        end: UPCOMING_END,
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
        scheduled_start_time: UPCOMING_START,
        scheduled_end_time: UPCOMING_END,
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

interface StubOptions {
    events?: DiscordGuildScheduledEvent[];
    failEvents?: boolean;
    auditEntries?: { id: string; action_type: number; target_id: string }[];
    failAudit?: boolean;
}

/** Stub Discord at `global.fetch`, recording every URL called. */
function stubDiscord(opts: StubOptions = {}) {
    const calls: string[] = [];
    global.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/audit-logs")) {
            if (opts.failAudit) return new Response("nope", { status: 403 });
            return new Response(JSON.stringify({ audit_log_entries: opts.auditEntries ?? [] }), { status: 200 });
        }
        if (url.includes("/scheduled-events")) {
            if (opts.failEvents) return new Response("nope", { status: 500 });
            return new Response(JSON.stringify(opts.events ?? []), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;
    return calls;
}

const realFetch = global.fetch;
afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
});

describe("refreshEventStore", () => {
    it("throws EventStoreUnavailableError when EVENTS_DB is not bound", async () => {
        const { ctx } = makeCtx();
        await expect(refreshEventStore(makeEnv(undefined), ctx, NOW)).rejects.toBeInstanceOf(
            EventStoreUnavailableError,
        );
        await expect(refreshEventStore(makeEnv(undefined), ctx, NOW)).rejects.toThrow("EVENTS_DB is not bound");
    });

    it("returns HIT from a fresh store with zero Discord calls and zero D1 writes", async () => {
        const db = new FakeD1();
        const stored = calendarEvent("stored-1");
        seedSeeded(db, NOW_MS - 30_000);
        seedEvent(db, stored);
        const calls = stubDiscord();
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);

        expect(result.cache).toBe("HIT");
        expect(result.events).toEqual([stored]);
        expect(result.state.seeded).toBe(true);
        expect(calls).toEqual([]);
        expect(promises).toEqual([]);
        expect(db.writeCount).toBe(0);
        // One batch of three SELECTs.
        expect(db.batchCalls).toBe(1);
    });

    it("treats fetched_at at the TTL boundary as stale", async () => {
        const db = new FakeD1();
        seedSeeded(db, NOW_MS - 60_000);
        stubDiscord({ events: [rawDiscordEvent("live-1")] });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        await Promise.all(promises);

        expect(result.cache).toBe("MISS");
    });

    it("fetches Discord on a stale read, merges, persists once via waitUntil, and returns MISS", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        db.seedStoreState({ audit_watermark: "900000000000000001", last_reconcile: 777 });
        seedEvent(db, calendarEvent("past-1", { start: PAST_START, end: PAST_END, name: "Past Meeting" }));
        db.seedPendingRow({ event_id: "pending-x", missing_since: 123 });
        const calls = stubDiscord({
            events: [rawDiscordEvent("live-1", { channel_id: OFFICER_CHANNEL })],
        });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        expect(result.cache).toBe("MISS");
        expect(promises).toHaveLength(1);
        await Promise.all(promises);

        // Discord touched for scheduled events and best-effort audit.
        expect(calls.some((url) => url.includes("/scheduled-events"))).toBe(true);
        expect(calls.some((url) => url.includes("/audit-logs"))).toBe(true);

        // Merged set: the live event plus the retained past event as completed.
        expect(result.events.map((e) => e.id)).toEqual(["past-1", "live-1"]);
        expect(result.events[0]?.status).toBe("completed");

        // Persisted once: event upserts followed by the state commit batch.
        expect(db.writes.map((w) => w.kind)).toEqual(["upsert-event", "upsert-event", "upsert-state"]);
        expect(db.eventRows.get("past-1")?.status).toBe("completed");
        expect(db.eventRows.get("live-1")?.audience).toBe("officer");

        // State: fetched_at advances; everything else is preserved.
        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        expect(db.stateRow.seeded).toBe(1);
        expect(db.stateRow.seeded_at).toBe(500);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.stateRow.last_reconcile).toBe(777);

        // Pending vanished rows are untouched by the page refresh path.
        expect(db.pendingRows.get("pending-x")).toEqual({ event_id: "pending-x", missing_since: 123 });
    });

    it("drops an event the audit log says was deleted during a stale refresh", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("deleted-1"));
        stubDiscord({
            events: [],
            auditEntries: [{ id: "900000000000000009", action_type: 102, target_id: "deleted-1" }],
        });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        await Promise.all(promises);

        expect(result.events).toEqual([]);
        expect(db.eventRows.has("deleted-1")).toBe(false);
    });

    it("proceeds with an empty deletion set when the audit read fails during a stale refresh", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        stubDiscord({ events: [rawDiscordEvent("live-1")], failAudit: true });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        await Promise.all(promises);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((e) => e.id)).toEqual(["live-1"]);
        expect(db.eventRows.has("live-1")).toBe(true);
        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        // The page path never advances the watermark.
        expect(db.stateRow.audit_watermark).toBeNull();
    });

    it("merges live events but never persists when the store is unseeded", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 0, fetched_at: null });
        const calls = stubDiscord({ events: [rawDiscordEvent("live-1")] });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((e) => e.id)).toEqual(["live-1"]);
        expect(promises).toEqual([]);
        expect(db.writeCount).toBe(0);
        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(calls.length).toBeGreaterThan(0);
    });

    it("merges live events but never persists when the audience config is invalid", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        db.seedStoreState({ audit_watermark: "900000000000000001" });
        stubDiscord({ events: [rawDiscordEvent("live-1", { channel_id: OFFICER_CHANNEL })] });
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db, { OFFICERS_CHANNEL_ID: "" }), ctx, NOW);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((e) => e.id)).toEqual(["live-1"]);
        expect(promises).toEqual([]);
        expect(db.writeCount).toBe(0);
        expect(db.eventRows.size).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
    });

    it("throws when Discord's scheduled-events fetch fails on a stale read", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        stubDiscord({ failEvents: true });
        const { ctx } = makeCtx();

        await expect(refreshEventStore(makeEnv(db), ctx, NOW)).rejects.toThrow("discord upstream returned 500");
        expect(db.writeCount).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
    });

    it("logs a persistence failure and still returns the merged events without advancing fetched_at", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        stubDiscord({ events: [rawDiscordEvent("live-1")] });
        db.failWhen = (sql, _params, isWrite) => isWrite && sql.includes("store_state");
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        await Promise.all(promises);

        expect(result.cache).toBe("MISS");
        expect(result.events.map((e) => e.id)).toEqual(["live-1"]);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(String(errorSpy.mock.calls[0]?.[0])).toMatch(/^event store refresh persist failed: /);
    });

    it("leaves fetched_at stale when the very first event write fails", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("past-1", { start: PAST_START, end: PAST_END }));
        stubDiscord({ events: [rawDiscordEvent("live-1")] });
        db.failWhen = (sql, _params, isWrite) => isWrite && sql.startsWith("INSERT INTO events");
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        const { ctx, promises } = makeCtx();

        const result = await refreshEventStore(makeEnv(db), ctx, NOW);
        await Promise.all(promises);

        expect(result.cache).toBe("MISS");
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.eventRows.has("live-1")).toBe(false);
        expect(db.eventRows.get("past-1")?.status).toBe("scheduled");
        expect(errorSpy).toHaveBeenCalledTimes(1);
    });
});

describe("reconcileEventStore", () => {
    it("skips when EVENTS_DB is not bound", async () => {
        const calls = stubDiscord();
        const outcome = await reconcileEventStore(makeEnv(undefined), NOW);
        expect(outcome).toEqual({ skipped: "EVENTS_DB is not bound", result: null });
        expect(calls).toEqual([]);
    });

    it("skips an unseeded store with zero writes and no Discord calls", async () => {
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

    it("skips an audience-unconfigured store with zero writes and no Discord calls", async () => {
        const db = new FakeD1();
        seedSeeded(db);
        seedEvent(db, calendarEvent("stored-1"));
        const calls = stubDiscord();
        const outcome = await reconcileEventStore(makeEnv(db, { OFFICERS_CHANNEL_ID: "" }), NOW);
        expect(outcome).toEqual({
            skipped: "no officer channel configured, so events cannot be classified",
            result: null,
        });
        expect(db.writeCount).toBe(0);
        expect(calls).toEqual([]);
    });

    it("records lastError without touching events, watermark, fetched_at, or pending rows when Discord fails", async () => {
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
        const calls = stubDiscord({ failEvents: true });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({ skipped: "discord events unavailable: discord upstream returned 500", result: null });
        // Only the state row is written, and only last_error changes.
        expect(db.writes.map((w) => w.kind)).toEqual(["upsert-state"]);
        expect(db.stateRow.last_error).toBe("discord events unavailable: discord upstream returned 500");
        expect(db.stateRow.fetched_at).toBe(111);
        expect(db.stateRow.last_reconcile).toBe(222);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.pendingRows.get("stored-1")).toEqual({ event_id: "stored-1", missing_since: 333 });
        // No audit-log request after the scheduled-events failure.
        expect(calls.some((url) => url.includes("/audit-logs"))).toBe(false);
    });

    it("records lastError without touching events, watermark, fetched_at, or pending rows when the audit read fails", async () => {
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
        stubDiscord({ events: [rawDiscordEvent("live-1")], failAudit: true });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({ skipped: "audit log unavailable", result: null });
        expect(db.writes.map((w) => w.kind)).toEqual(["upsert-state"]);
        expect(db.stateRow.last_error).toBe("audit log unavailable");
        expect(db.stateRow.fetched_at).toBe(111);
        expect(db.stateRow.last_reconcile).toBe(222);
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
        expect(db.eventRows).toEqual(new Map(snapshot.events.map((row) => [row.id, row])));
        expect(db.pendingRows.get("pending-1")).toEqual({ event_id: "pending-1", missing_since: 333 });
    });

    it("merges live events and advances watermark and state on a successful reconcile", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        db.seedStoreState({ audit_watermark: "900000000000000001", last_error: "old error" });
        seedEvent(db, calendarEvent("past-1", { start: PAST_START, end: PAST_END }));
        seedEvent(db, calendarEvent("deleted-1"));
        stubDiscord({
            events: [rawDiscordEvent("live-1", { channel_id: OFFICER_CHANNEL })],
            auditEntries: [{ id: "900000000000000005", action_type: 102, target_id: "deleted-1" }],
        });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({
            skipped: null,
            result: {
                upserted: 2,
                deleted: 1,
                unchanged: 0,
                pendingVanished: 1,
                warnings: [],
            },
        });

        // live-1 inserted, past-1 rewritten to completed, deleted-1 removed.
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["live-1", "past-1"]);
        expect(db.eventRows.get("live-1")?.audience).toBe("officer");
        expect(db.eventRows.get("past-1")?.status).toBe("completed");

        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        expect(db.stateRow.last_reconcile).toBe(NOW_MS);
        expect(db.stateRow.audit_watermark).toBe("900000000000000005");
        expect(db.stateRow.last_error).toBeNull();
        expect(db.stateRow.seeded).toBe(1);
        expect(db.stateRow.seeded_at).toBe(500);
        // nextMissingSince is computed over the stored set before the merge, so
        // the deleted upcoming event still has a pending row for this run; the
        // next reconcile sees it gone from `events` and clears it.
        expect(db.pendingRows.get("deleted-1")?.missing_since).toBe(NOW_MS);
    });

    it("preserves the previous watermark when a successful audit read has no usable entries", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        db.seedStoreState({ audit_watermark: "900000000000000001" });
        seedEvent(db, calendarEvent("live-1"));
        stubDiscord({
            events: [rawDiscordEvent("live-1")],
            auditEntries: [{ id: "not-a-snowflake", action_type: 102, target_id: "live-1" }],
        });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome.skipped).toBeNull();
        expect(db.stateRow.audit_watermark).toBe("900000000000000001");
    });

    it("applies the two-read vanished rule across reconciles and persists pending rows", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("vanish-1"));
        stubDiscord({ events: [] });

        // First observation: track the absence, do not drop the event.
        const first = await reconcileEventStore(makeEnv(db), NOW);
        expect(first).toEqual({
            skipped: null,
            result: { upserted: 0, deleted: 0, unchanged: 1, pendingVanished: 1, warnings: [] },
        });
        expect(db.eventRows.has("vanish-1")).toBe(true);
        expect(db.pendingRows.get("vanish-1")?.missing_since).toBe(NOW_MS);

        // Second read inside the confirmation window: still pending, timestamp preserved.
        const early = new Date(NOW_MS + VANISH_CONFIRM_MS - 1);
        const second = await reconcileEventStore(makeEnv(db), early);
        expect(second.skipped).toBeNull();
        expect(db.eventRows.has("vanish-1")).toBe(true);
        expect(db.pendingRows.get("vanish-1")?.missing_since).toBe(NOW_MS);

        // Third read at the confirmation threshold: the event is dropped. The
        // pending map was computed over the stored set before the merge, so the
        // dropped id lingers for this run; the following reconcile clears it.
        const confirmed = new Date(NOW_MS + VANISH_CONFIRM_MS);
        const third = await reconcileEventStore(makeEnv(db), confirmed);
        expect(third).toEqual({
            skipped: null,
            result: { upserted: 0, deleted: 1, unchanged: 0, pendingVanished: 1, warnings: [] },
        });
        expect(db.eventRows.has("vanish-1")).toBe(false);

        const settled = new Date(NOW_MS + VANISH_CONFIRM_MS * 2);
        const fourth = await reconcileEventStore(makeEnv(db), settled);
        expect(fourth).toEqual({
            skipped: null,
            result: { upserted: 0, deleted: 0, unchanged: 0, pendingVanished: 0, warnings: [] },
        });
        expect(db.pendingRows.size).toBe(0);
    });

    it("clears a pending row when the event reappears in Discord's list", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("returns-1"));
        db.seedPendingRow({ event_id: "returns-1", missing_since: NOW_MS - 1000 });
        stubDiscord({ events: [rawDiscordEvent("returns-1")] });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome.skipped).toBeNull();
        expect(db.pendingRows.size).toBe(0);
        expect(db.eventRows.has("returns-1")).toBe(true);
    });

    it("writes the state row on a no-op reconcile without rewriting event rows", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("same-1"), 1234);
        db.seedStoreState({ last_error: "stale error" });
        stubDiscord({ events: [rawDiscordEvent("same-1")] });

        const outcome = await reconcileEventStore(makeEnv(db), NOW);

        expect(outcome).toEqual({
            skipped: null,
            result: { upserted: 0, deleted: 0, unchanged: 1, pendingVanished: 0, warnings: [] },
        });
        // No event rows written: only the pending replacement (empty) and the
        // singleton state row are in the final commit batch.
        expect(db.writes.map((w) => w.kind)).toEqual(["delete-pending", "upsert-state"]);
        expect(db.writes.some((w) => w.kind === "upsert-event" || w.kind === "delete-event")).toBe(false);
        expect(db.eventRows.get("same-1")?.updated_at).toBe(1234);
        expect(db.stateRow.fetched_at).toBe(NOW_MS);
        expect(db.stateRow.last_reconcile).toBe(NOW_MS);
        expect(db.stateRow.last_error).toBeNull();
        // Load batch plus the single state batch.
        expect(db.batchCalls).toBe(2);
    });

    it("logs and propagates a D1 error on write without advancing state", async () => {
        const db = new FakeD1();
        seedSeeded(db, null);
        seedEvent(db, calendarEvent("same-1"));
        db.failWhen = (_sql, _params, isWrite) => isWrite;
        stubDiscord({ events: [rawDiscordEvent("same-1")] });

        await expect(reconcileEventStore(makeEnv(db), NOW)).rejects.toThrow(/injected failure/);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.stateRow.last_reconcile).toBeNull();
    });
});

describe("vanished helpers", () => {
    it("VANISH_CONFIRM_MS is ten minutes", () => {
        expect(VANISH_CONFIRM_MS).toBe(10 * 60 * 1000);
    });

    it("confirmedVanished requires two agreeing reads for upcoming, non-canceled events", () => {
        const firstSeen = NOW_MS - VANISH_CONFIRM_MS;
        const stored = [
            calendarEvent("a"),
            calendarEvent("b", { status: "canceled" }),
            calendarEvent("c", { start: PAST_START, end: PAST_END }),
            calendarEvent("d"),
        ];
        const live = [calendarEvent("d")];
        const missingSince = { a: firstSeen, b: firstSeen, c: firstSeen, d: firstSeen };

        const confirmed = confirmedVanished(stored, live, missingSince, NOW);
        expect(Array.from(confirmed)).toEqual(["a"]);

        // Inside the window nothing is confirmed.
        expect(confirmedVanished(stored, live, { a: NOW_MS - VANISH_CONFIRM_MS + 1 }, NOW).size).toBe(0);
    });

    it("nextMissingSince keeps the first observation and drops reappearing events", () => {
        const firstSeen = NOW_MS - 5000;
        const stored = [calendarEvent("a"), calendarEvent("b"), calendarEvent("c")];
        const live = [calendarEvent("c")];

        const next = nextMissingSince(stored, live, { a: firstSeen, b: NOW_MS + 1, c: firstSeen }, NOW);

        expect(next).toEqual({ a: firstSeen, b: NOW_MS + 1 });
    });

    it("normalizes live Discord events with the configured officer channel", () => {
        const normalized = normalizeEvents([rawDiscordEvent("officer-1", { channel_id: OFFICER_CHANNEL })], {
            audienceConfig: { officersChannelId: OFFICER_CHANNEL },
        });
        expect(normalized[0]?.audience).toBe("officer");
    });
});
