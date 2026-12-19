/**
 * @jest-environment node
 *
 * Unit tests for the one-time D1 seed module (worker/src/eventSeed.ts).
 *
 * The core (`seedEventStore`) is exercised against the strict in-memory D1
 * double in d1Fake.ts, which throws on unrecognized SQL. `runSeed` tests stub
 * global fetch the same way routes.test.ts does so the real Discord fetch,
 * audit parsing, and KV reader paths are covered end to end.
 */

import { KEEP_FOREVER_MS } from "../../../worker/src/archive";
import { audienceConfigFromEnv } from "../../../worker/src/audience";
import {
    formatSeedReport,
    formatStatusReport,
    formatStatusSummary,
    LEGACY_EVENTS_KV_KEY,
    parseLegacyEvents,
    readLegacyEvents,
    runSeed,
    SEED_REMEDY,
    type SeedOptions,
    seedEventStore,
} from "../../../worker/src/eventSeed";
import type { EventDb, EventStoreStatus } from "../../../worker/src/eventStore";
import { eventToRow } from "../../../worker/src/eventStore";
import type { CalendarEvent } from "../../../worker/src/events";
import type { Env } from "../../../worker/src/routes/shared";
import { FakeD1 } from "./d1Fake";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const OFFICER_CHANNEL = "1002";
const PUBLIC_CHANNEL = "2001";
const AUDIT_WARNING = "audit log unavailable; deletions known to the audit log will be applied by the next reconcile";

/** Minimal CalendarEvent; only fields set by overrides are meaningful. */
function event(overrides: Partial<CalendarEvent> & { id: string }): CalendarEvent {
    return {
        name: overrides.id,
        description: null,
        start: "2026-12-20T19:00:00.000Z",
        end: "2026-12-20T20:00:00.000Z",
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: null,
        audience: "public",
        cancelledDates: [],
        ...overrides,
    };
}

function pastEvent(id: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return event({
        id,
        start: "2026-12-01T19:00:00.000Z",
        end: "2026-12-01T20:00:00.000Z",
        ...overrides,
    });
}

function seedOptions(overrides: Partial<SeedOptions> & { db: EventDb }): SeedOptions {
    return {
        legacyEvents: null,
        live: [],
        deletedIds: new Set<string>(),
        now: NOW,
        retentionMs: KEEP_FOREVER_MS,
        audienceConfigured: true,
        ...overrides,
    };
}

/** Raw Discord scheduled-event payload for fetch stubs. */
function discordEvent(
    id: string,
    name: string,
    channelId: string | null,
    start = "2026-12-20T19:00:00.000Z",
): Record<string, unknown> {
    return {
        id,
        guild_id: "999",
        channel_id: channelId,
        name,
        description: null,
        scheduled_start_time: start,
        scheduled_end_time: new Date(new Date(start).getTime() + 3_600_000).toISOString(),
        privacy_level: 2,
        status: 1,
        entity_type: 2,
        entity_metadata: null,
        user_count: null,
        image: null,
        recurrence_rule: null,
    };
}

function stubDiscord(
    opts: {
        events?: Record<string, unknown>[];
        eventsStatus?: number;
        audit?: { action_type: number; target_id: string; id?: string }[];
        auditStatus?: number;
    } = {},
): string[] {
    const calls: string[] = [];
    global.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/scheduled-events")) {
            if (opts.eventsStatus) return new Response("nope", { status: opts.eventsStatus });
            return new Response(JSON.stringify(opts.events ?? []), { status: 200 });
        }
        if (url.includes("/audit-logs")) {
            if (opts.auditStatus) return new Response("nope", { status: opts.auditStatus });
            return new Response(JSON.stringify({ audit_log_entries: opts.audit ?? [] }), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;
    return calls;
}

function makeKv(value: unknown, error?: Error) {
    const get = jest.fn(async (_key: string, _options?: { type: "json" }) => {
        if (error) throw error;
        return value;
    });
    return { get, kv: { get } };
}

function makeEnv(opts: { db?: FakeD1; kv?: unknown; overrides?: Record<string, unknown> } = {}): Env {
    return {
        DISCORD_BOT_TOKEN: "test-token",
        DISCORD_GUILD_ID: "999",
        ALLOWED_ORIGIN: "*",
        CACHE_TTL_SECONDS: "180",
        OFFICERS_CHANNEL_ID: OFFICER_CHANNEL,
        EVENTS_DB: opts.db as unknown as Env["EVENTS_DB"],
        GALLERY_KV: (opts.kv ?? makeKv(null).kv) as unknown as Env["GALLERY_KV"],
        ...opts.overrides,
    } as unknown as Env;
}

/**
 * Wraps FakeD1 so one event id never survives a batch: after every batch the
 * named row is removed from the double. Models a write that reports success
 * but silently fails to persist, which is what the seed's verification catches.
 */
class DroppingEventDb implements EventDb {
    constructor(
        private readonly fake: FakeD1,
        private readonly dropId: string,
    ) {}
    prepare(query: string) {
        return this.fake.prepare(query);
    }
    async batch(statements: ReturnType<EventDb["prepare"]>[]) {
        const result = await this.fake.batch(statements);
        this.fake.eventRows.delete(this.dropId);
        return result;
    }
}

const realFetch = global.fetch;

afterEach(() => {
    global.fetch = realFetch;
});

describe("constants", () => {
    it("exports the legacy KV key and seed remedy exactly as specified", () => {
        expect(LEGACY_EVENTS_KV_KEY).toBe("events:v2");
        expect(SEED_REMEDY).toBe(
            "Re-run the seed: it adds only missing events, so a partial run is repaired by running it again.",
        );
    });
});

describe("parseLegacyEvents", () => {
    it("accepts the legacy { fetchedAt, events } shape", () => {
        const events = [pastEvent("legacy-1")];
        expect(parseLegacyEvents({ fetchedAt: 123, events })).toEqual(events);
    });

    it("accepts the pre-retention bare array shape", () => {
        const events = [pastEvent("legacy-2")];
        expect(parseLegacyEvents(events)).toEqual(events);
    });

    it("tolerates an object with events but no fetchedAt", () => {
        const events = [event({ id: "legacy-3" })];
        expect(parseLegacyEvents({ events })).toEqual(events);
    });

    it("returns null for anything unrecognizable", () => {
        for (const value of [null, undefined, 42, "nope", true, {}, { fetchedAt: 1 }, { events: "no" }]) {
            expect(parseLegacyEvents(value)).toBeNull();
        }
    });

    it("does not drop malformed entries (mergeArchive does that)", () => {
        const bad = event({ id: "bad-1", start: "not-a-date", end: null });
        const parsed = parseLegacyEvents({ fetchedAt: 1, events: [pastEvent("good-1"), bad] });
        expect(parsed).toHaveLength(2);
        expect(parsed?.[1]).toBe(bad);
    });
});

describe("readLegacyEvents", () => {
    it("reads the legacy key as json and parses the value", async () => {
        const events = [pastEvent("legacy-1")];
        const { get, kv } = makeKv({ fetchedAt: 5, events });

        await expect(readLegacyEvents(kv)).resolves.toEqual(events);
        expect(get).toHaveBeenCalledWith(LEGACY_EVENTS_KV_KEY, { type: "json" });
    });

    it("returns null when the key is absent", async () => {
        const { kv } = makeKv(null);
        await expect(readLegacyEvents(kv)).resolves.toBeNull();
    });

    it("rethrows a KV read error so the seed refuses", async () => {
        const { kv } = makeKv(undefined, new Error("KV unavailable"));
        await expect(readLegacyEvents(kv)).rejects.toThrow("KV unavailable");
    });
});

describe("seedEventStore", () => {
    it("seeds KV-only history and marks the store seeded", async () => {
        const db = new FakeD1();
        db.seedPendingRow({ event_id: "stale-pending", missing_since: 1 });
        const legacy = [pastEvent("legacy-only-1")];

        const outcome = await seedEventStore(
            seedOptions({
                db,
                legacyEvents: legacy,
                live: [],
                auditWatermark: "wm-1",
            }),
        );

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 1,
            inserted: 1,
            updated: 0,
            unchanged: 0,
            missingIds: [],
            seeded: true,
        });
        expect(outcome.reason).toBeUndefined();
        expect(outcome.remedy).toBeUndefined();

        const stored = db.eventRows.get("legacy-only-1");
        expect(stored).toBeDefined();
        expect(stored?.status).toBe("completed");
        expect(stored?.created_at).toBe(NOW_MS);
        expect(stored?.updated_at).toBe(NOW_MS);

        expect(db.stateRow).toEqual({
            id: 1,
            seeded: 1,
            seeded_at: NOW_MS,
            fetched_at: NOW_MS,
            audit_watermark: "wm-1",
            last_reconcile: NOW_MS,
            last_error: null,
            updated_at: NOW_MS,
        });
        expect(db.pendingRows.size).toBe(0);
    });

    it("seeds live-only events when there is no legacy history", async () => {
        const db = new FakeD1();
        const live = [event({ id: "live-1", name: "Live Weekly", channelId: PUBLIC_CHANNEL })];

        const outcome = await seedEventStore(seedOptions({ db, legacyEvents: null, live }));

        expect(outcome).toMatchObject({ ok: true, targetCount: 1, inserted: 1, seeded: true });
        expect(db.eventRows.get("live-1")?.name).toBe("Live Weekly");
        expect(db.stateRow.seeded).toBe(1);
    });

    it("takes the union of legacy and live with fresh winning and duplicates collapsed", async () => {
        const db = new FakeD1();
        const legacy = [
            event({ id: "shared-1", name: "Legacy Name" }),
            event({ id: "shared-1", name: "Legacy Duplicate" }),
            event({ id: "legacy-only", name: "Legacy Only" }),
        ];
        const live = [
            event({ id: "shared-1", name: "Live Name" }),
            event({ id: "shared-1", name: "Live Duplicate" }),
            event({ id: "live-only", name: "Live Only" }),
        ];

        const outcome = await seedEventStore(seedOptions({ db, legacyEvents: legacy, live }));

        expect(outcome).toMatchObject({ ok: true, targetCount: 3, inserted: 3, seeded: true });
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["legacy-only", "live-only", "shared-1"]);
        expect(db.eventRows.get("shared-1")?.name).toBe("Live Name");
    });

    it("upserts only missing or changed target events and never deletes existing rows", async () => {
        const db = new FakeD1();
        db.seedEventRow(eventToRow(event({ id: "existing-extra", name: "Existing Extra" }), 100));
        db.seedEventRow(eventToRow(event({ id: "changed-1", name: "Old Name" }), 100));

        const live = [event({ id: "changed-1", name: "New Name" }), event({ id: "new-1", name: "Brand New" })];

        const outcome = await seedEventStore(seedOptions({ db, live }));

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 2,
            inserted: 1,
            updated: 1,
            unchanged: 0,
            seeded: true,
        });

        expect(db.eventRows.get("existing-extra")?.name).toBe("Existing Extra");
        expect(db.eventRows.get("changed-1")?.name).toBe("New Name");
        expect(db.eventRows.get("changed-1")?.created_at).toBe(100);
        expect(db.eventRows.get("new-1")?.name).toBe("Brand New");
        expect(db.executed.filter((entry) => entry.kind === "delete-event")).toHaveLength(0);
    });

    it("is idempotent on rerun: second run writes zero event upserts and still updates state", async () => {
        const db = new FakeD1();
        const legacy = [pastEvent("legacy-1")];
        const live = [event({ id: "live-1" })];
        const deletedIds = new Set<string>();

        const first = await seedEventStore(seedOptions({ db, legacyEvents: legacy, live, deletedIds, now: NOW }));
        expect(first).toMatchObject({ ok: true, targetCount: 2, inserted: 2, updated: 0, unchanged: 0 });

        const beforeRerun = db.writes.length;
        const later = new Date(NOW_MS + 60_000);
        const second = await seedEventStore(seedOptions({ db, legacyEvents: legacy, live, deletedIds, now: later }));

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
        expect(db.stateRow.updated_at).toBe(later.getTime());
    });

    it("rerun is idempotent for legacy events that omit normalized defaults", async () => {
        const db = new FakeD1();
        const rawLegacy = {
            id: "legacy-raw-1",
            name: "Raw Legacy",
            description: null,
            start: "2026-12-01T19:00:00.000Z",
            end: "2026-12-01T20:00:00.000Z",
            status: "scheduled",
            location: null,
            userCount: null,
            isRecurring: false,
            image: null,
            recurrenceRule: null,
            channelId: null,
            audience: "public",
        } as unknown as CalendarEvent;

        const first = await seedEventStore(seedOptions({ db, legacyEvents: [rawLegacy] }));
        expect(first).toMatchObject({ ok: true, inserted: 1, updated: 0, unchanged: 0 });

        const second = await seedEventStore(seedOptions({ db, legacyEvents: [rawLegacy] }));
        expect(second).toMatchObject({ ok: true, inserted: 0, updated: 0, unchanged: 1 });
    });

    it("reports missing ids, leaves seeded unset, and persists lastError", async () => {
        const fake = new FakeD1();
        const db = new DroppingEventDb(fake, "drop-1");
        const live = [event({ id: "keep-1" }), event({ id: "drop-1" })];

        const outcome = await seedEventStore(seedOptions({ db, live }));

        expect(outcome).toMatchObject({
            ok: false,
            reason: "incomplete",
            targetCount: 2,
            inserted: 2,
            missingIds: ["drop-1"],
            seeded: false,
            remedy: SEED_REMEDY,
        });
        expect(outcome.detail).toBe("seed incomplete: 1 missing");
        expect(fake.eventRows.has("keep-1")).toBe(true);
        expect(fake.eventRows.has("drop-1")).toBe(false);
        expect(fake.stateRow.seeded).toBe(0);
        expect(fake.stateRow.seeded_at).toBeNull();
        expect(fake.stateRow.fetched_at).toBeNull();
        expect(fake.stateRow.last_error).toBe("seed incomplete: 1 missing");
    });

    it("leaves an already-seeded flag unchanged when a rerun is incomplete", async () => {
        const fake = new FakeD1();
        fake.seedStoreState({ seeded: 1, seeded_at: 111, fetched_at: 111, last_reconcile: 111 });
        fake.seedEventRow(eventToRow(event({ id: "keep-1" }), 111));
        const db = new DroppingEventDb(fake, "drop-1");
        const live = [event({ id: "keep-1" }), event({ id: "drop-1" })];

        const outcome = await seedEventStore(seedOptions({ db, live }));

        expect(outcome).toMatchObject({ ok: false, reason: "incomplete", missingIds: ["drop-1"], seeded: true });
        expect(fake.stateRow.seeded).toBe(1);
        expect(fake.stateRow.seeded_at).toBe(111);
        expect(fake.stateRow.last_error).toBe("seed incomplete: 1 missing");
    });

    it("returns counts without writing on a dry run", async () => {
        const db = new FakeD1();
        db.seedEventRow(eventToRow(event({ id: "changed-1", name: "Old Name" }), 100));
        db.seedEventRow(eventToRow(event({ id: "same-1", name: "Same" }), 100));
        const live = [
            event({ id: "changed-1", name: "New Name" }),
            event({ id: "same-1", name: "Same" }),
            event({ id: "new-1", name: "New" }),
        ];

        const outcome = await seedEventStore(seedOptions({ db, live, dryRun: true }));

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 3,
            inserted: 1,
            updated: 1,
            unchanged: 1,
            missingIds: [],
            seeded: false,
        });
        expect(db.writes).toHaveLength(0);
        expect(db.stateRow.seeded).toBe(0);
        expect(db.stateRow.updated_at).toBe(0);
        expect(db.eventRows.has("new-1")).toBe(false);
        expect(db.eventRows.get("changed-1")?.name).toBe("Old Name");
    });

    it("refuses with zero D1 writes when audience is unconfigured", async () => {
        const db = new FakeD1();
        const outcome = await seedEventStore(
            seedOptions({
                db,
                live: [event({ id: "live-1" })],
                audienceConfigured: false,
            }),
        );

        expect(outcome).toMatchObject({
            ok: false,
            reason: "audience-unconfigured",
            targetCount: 0,
            inserted: 0,
            updated: 0,
            unchanged: 0,
            missingIds: [],
            seeded: false,
        });
        expect(outcome.detail).toContain("OFFICERS_CHANNEL_ID");
        expect(db.writes).toHaveLength(0);
        expect(db.executed).toHaveLength(0);
    });

    it("reports write-failed and persists lastError when an event upsert errors", async () => {
        const db = new FakeD1();
        db.failWhen = (sql, _params, isWrite) => isWrite && sql.startsWith("INSERT INTO events");

        const outcome = await seedEventStore(seedOptions({ db, live: [event({ id: "live-1" })] }));

        expect(outcome).toMatchObject({
            ok: false,
            reason: "write-failed",
            targetCount: 1,
            inserted: 1,
            missingIds: [],
            seeded: false,
        });
        expect(outcome.detail).toContain("injected failure");
        expect(db.stateRow.seeded).toBe(0);
        expect(db.stateRow.last_error).toMatch(/^seed failed: /);
    });

    it("reports write-failed when the final state batch errors", async () => {
        const db = new FakeD1();
        db.failWhen = (sql, _params, isWrite) => isWrite && sql.startsWith("INSERT INTO store_state");

        const outcome = await seedEventStore(seedOptions({ db, live: [event({ id: "live-1" })] }));

        expect(outcome).toMatchObject({ ok: false, reason: "write-failed", seeded: false });
        expect(outcome.detail).toContain("injected failure");
        expect(db.stateRow.seeded).toBe(0);
        expect(db.eventRows.has("live-1")).toBe(true);
    });

    it("preserves the existing audit watermark when the caller passes none", async () => {
        const db = new FakeD1();
        db.seedStoreState({ audit_watermark: "existing-wm" });

        const outcome = await seedEventStore(seedOptions({ db, live: [event({ id: "live-1" })] }));

        expect(outcome.ok).toBe(true);
        expect(db.stateRow.audit_watermark).toBe("existing-wm");
    });

    it("applies deleted ids and retention to the target", async () => {
        const db = new FakeD1();
        const legacy = [
            pastEvent("deleted-legacy"),
            event({
                id: "ancient-1",
                start: "2026-01-01T19:00:00.000Z",
                end: "2026-01-01T20:00:00.000Z",
            }),
            pastEvent("kept-legacy"),
        ];
        const retentionMs = 30 * 24 * 60 * 60 * 1000;

        const outcome = await seedEventStore(
            seedOptions({
                db,
                legacyEvents: legacy,
                deletedIds: new Set(["deleted-legacy"]),
                retentionMs,
            }),
        );

        expect(outcome).toMatchObject({ ok: true, targetCount: 1, inserted: 1 });
        expect(Array.from(db.eventRows.keys())).toEqual(["kept-legacy"]);
    });

    it("drops malformed legacy entries through the merge", async () => {
        const db = new FakeD1();
        const legacy = [
            event({ id: "good-1", start: "2026-12-20T19:00:00.000Z", end: "2026-12-20T20:00:00.000Z" }),
            event({ id: "bad-1", start: "not-a-date", end: null }),
        ];

        const outcome = await seedEventStore(seedOptions({ db, legacyEvents: legacy }));

        expect(outcome).toMatchObject({ ok: true, targetCount: 1, inserted: 1 });
        expect(Array.from(db.eventRows.keys())).toEqual(["good-1"]);
    });
});

describe("runSeed", () => {
    it("refuses when EVENTS_DB is unbound without touching Discord", async () => {
        const fetchSpy = jest.fn(async () => {
            throw new Error("fetch should not be called");
        });
        global.fetch = fetchSpy as unknown as typeof fetch;
        const env = makeEnv({ overrides: { EVENTS_DB: undefined } });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "d1-unbound",
            detail: "EVENTS_DB is not bound",
            missingIds: [],
            seeded: false,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refuses with zero D1 writes when the audience config is invalid", async () => {
        const db = new FakeD1();
        const fetchSpy = jest.fn(async () => {
            throw new Error("fetch should not be called");
        });
        global.fetch = fetchSpy as unknown as typeof fetch;
        const env = makeEnv({ db, overrides: { OFFICERS_CHANNEL_ID: "" } });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "audience-unconfigured",
            seeded: false,
        });
        expect(outcome.detail).toContain("OFFICERS_CHANNEL_ID");
        expect(db.writes).toHaveLength(0);
        expect(db.executed).toHaveLength(0);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refuses with zero D1 writes when Discord events are unavailable", async () => {
        const db = new FakeD1();
        const { get, kv } = makeKv(undefined, new Error("KV should not be read"));
        stubDiscord({ eventsStatus: 500 });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "discord-unavailable",
            detail: "discord upstream returned 500",
            missingIds: [],
            seeded: false,
        });
        expect(db.writes).toHaveLength(0);
        expect(db.prepared).toHaveLength(0);
        expect(get).not.toHaveBeenCalled();
    });

    it("refuses with zero D1 writes when the legacy KV read throws", async () => {
        const db = new FakeD1();
        const { get, kv } = makeKv(undefined, new Error("kv outage"));
        stubDiscord({ events: [], audit: [] });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "legacy-kv-unreadable",
            detail: "kv outage",
            seeded: false,
        });
        expect(get).toHaveBeenCalledWith(LEGACY_EVENTS_KV_KEY, { type: "json" });
        expect(db.writes).toHaveLength(0);
        expect(db.prepared).toHaveLength(0);
    });

    it("refuses when an injected legacy reader rejects", async () => {
        const db = new FakeD1();
        stubDiscord({ events: [], audit: [] });
        const env = makeEnv({ db });

        const outcome = await runSeed(env, {
            now: NOW,
            readLegacy: async () => {
                throw new Error("injected KV failure");
            },
        });

        expect(outcome).toMatchObject({
            ok: false,
            reason: "legacy-kv-unreadable",
            detail: "injected KV failure",
            seeded: false,
        });
        expect(db.writes).toHaveLength(0);
        expect(db.prepared).toHaveLength(0);
    });

    it("seeds the union of legacy KV history and live Discord events", async () => {
        const db = new FakeD1();
        const legacyRaw = pastEvent("legacy-old-1", { name: "Legacy Old", audience: "public" });
        const { get, kv } = makeKv({ fetchedAt: 42, events: [legacyRaw] });
        const calls = stubDiscord({
            events: [
                discordEvent("live-officer-1", "Officer Planning", OFFICER_CHANNEL, "2026-12-20T19:00:00.000Z"),
                discordEvent("live-public-1", "Software Meeting", PUBLIC_CHANNEL, "2026-12-21T19:00:00.000Z"),
            ],
            audit: [],
        });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 3,
            inserted: 3,
            updated: 0,
            unchanged: 0,
            missingIds: [],
            seeded: true,
            warnings: [],
        });
        expect(get).toHaveBeenCalledWith(LEGACY_EVENTS_KV_KEY, { type: "json" });
        expect(calls.some((url) => url.includes("/scheduled-events"))).toBe(true);
        expect(calls.some((url) => url.includes("/audit-logs") && url.includes("action_type=102"))).toBe(true);
        expect(Array.from(db.eventRows.keys()).sort()).toEqual(["legacy-old-1", "live-officer-1", "live-public-1"]);
        expect(db.eventRows.get("live-officer-1")?.audience).toBe("officer");
        expect(db.eventRows.get("live-public-1")?.audience).toBe("public");
        expect(db.eventRows.get("legacy-old-1")?.status).toBe("completed");
        expect(db.stateRow.seeded).toBe(1);
        expect(db.stateRow.seeded_at).toBe(NOW_MS);
        expect(db.stateRow.last_error).toBeNull();
    });

    it("uses the audience config from env to classify live events", () => {
        const config = audienceConfigFromEnv({ OFFICERS_CHANNEL_ID: OFFICER_CHANNEL });
        expect(config.officersChannelId).toBe(OFFICER_CHANNEL);
        expect(audienceConfigFromEnv({ OFFICERS_CHANNEL_ID: "" }).officersChannelId).toBeNull();
    });

    it("warns and continues when the audit log is unavailable", async () => {
        const db = new FakeD1();
        db.seedStoreState({ audit_watermark: "existing-wm" });
        const { kv } = makeKv({ fetchedAt: 1, events: [pastEvent("legacy-1")] });
        stubDiscord({ events: [], auditStatus: 403 });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({ ok: true, seeded: true });
        expect(outcome.warnings).toEqual([AUDIT_WARNING]);
        expect(db.stateRow.audit_watermark).toBe("existing-wm");
        expect(db.eventRows.has("legacy-1")).toBe(true);
    });

    it("passes audit deletions and the watermark through to the seed", async () => {
        const db = new FakeD1();
        const { kv } = makeKv({
            fetchedAt: 1,
            events: [pastEvent("legacy-deleted"), pastEvent("legacy-kept")],
        });
        stubDiscord({
            events: [],
            audit: [{ action_type: 102, target_id: "legacy-deleted", id: "123456789012345678" }],
        });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({ ok: true, seeded: true, targetCount: 1, inserted: 1 });
        expect(outcome.warnings).toEqual([]);
        expect(Array.from(db.eventRows.keys())).toEqual(["legacy-kept"]);
        expect(db.stateRow.audit_watermark).toBe("123456789012345678");
    });

    it("proceeds with live-only events when the legacy key is absent", async () => {
        const db = new FakeD1();
        const { kv } = makeKv(null);
        stubDiscord({
            events: [discordEvent("live-only-1", "Live Only", PUBLIC_CHANNEL)],
            audit: [],
        });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW });

        expect(outcome).toMatchObject({ ok: true, targetCount: 1, inserted: 1, seeded: true });
        expect(Array.from(db.eventRows.keys())).toEqual(["live-only-1"]);
    });

    it("supports an injected legacy reader", async () => {
        const db = new FakeD1();
        const injected = [pastEvent("injected-legacy-1")];
        stubDiscord({ events: [], audit: [] });
        const env = makeEnv({ db, kv: makeKv(undefined, new Error("default KV should not be used")).kv });

        const outcome = await runSeed(env, {
            now: NOW,
            readLegacy: async () => injected,
        });

        expect(outcome).toMatchObject({ ok: true, targetCount: 1, inserted: 1, seeded: true });
        expect(Array.from(db.eventRows.keys())).toEqual(["injected-legacy-1"]);
    });

    it("performs zero D1 writes on a dry run", async () => {
        const db = new FakeD1();
        const { kv } = makeKv({ fetchedAt: 1, events: [pastEvent("legacy-1")] });
        stubDiscord({ events: [discordEvent("live-1", "Live", PUBLIC_CHANNEL)], audit: [] });
        const env = makeEnv({ db, kv });

        const outcome = await runSeed(env, { now: NOW, dryRun: true });

        expect(outcome).toMatchObject({
            ok: true,
            targetCount: 2,
            inserted: 2,
            updated: 0,
            unchanged: 0,
            missingIds: [],
            seeded: false,
        });
        expect(db.writes).toHaveLength(0);
        expect(db.stateRow.seeded).toBe(0);
        expect(db.stateRow.fetched_at).toBeNull();
        expect(db.eventRows.size).toBe(0);
    });

    it("is idempotent on a full rerun", async () => {
        const db = new FakeD1();
        const { kv } = makeKv({ fetchedAt: 1, events: [pastEvent("legacy-1")] });
        stubDiscord({ events: [discordEvent("live-1", "Live", PUBLIC_CHANNEL)], audit: [] });
        const env = makeEnv({ db, kv });

        const first = await runSeed(env, { now: NOW });
        expect(first).toMatchObject({ ok: true, inserted: 2, seeded: true });

        const before = db.writes.length;
        const second = await runSeed(env, { now: new Date(NOW_MS + 120_000) });
        expect(second).toMatchObject({
            ok: true,
            targetCount: 2,
            inserted: 0,
            updated: 0,
            unchanged: 2,
            seeded: true,
        });
        expect(db.writes.slice(before).filter((entry) => entry.kind === "upsert-event")).toHaveLength(0);
    });
});

/** Every code point is printable ASCII (0x20..0x7E) or a newline. */
function isPlainAscii(text: string): boolean {
    for (const char of text) {
        const code = char.codePointAt(0) ?? -1;
        if (code === 10) continue;
        if (code < 32 || code > 126) return false;
    }
    return true;
}

describe("formatSeedReport", () => {
    it("reports counts, missing ids, remedy, and warnings without event data", () => {
        const outcome = {
            ok: false,
            reason: "incomplete" as const,
            detail: "seed incomplete: 1 missing",
            targetCount: 12,
            inserted: 11,
            updated: 0,
            unchanged: 0,
            missingIds: ["123456789012345678"],
            seeded: false,
            remedy: SEED_REMEDY,
            warnings: [AUDIT_WARNING],
        };

        const report = formatSeedReport(outcome);

        expect(report).toContain("ok: false");
        expect(report).toContain("reason: incomplete");
        expect(report).toContain("targetCount: 12");
        expect(report).toContain("inserted: 11");
        expect(report).toContain("123456789012345678");
        expect(report).toContain(`remedy: ${SEED_REMEDY}`);
        expect(report).toContain(AUDIT_WARNING);
        expect(isPlainAscii(report)).toBe(true);
    });

    it("reports a successful run as ASCII with no missing ids", () => {
        const report = formatSeedReport({
            ok: true,
            targetCount: 5,
            inserted: 3,
            updated: 1,
            unchanged: 1,
            missingIds: [],
            seeded: true,
        });

        expect(report).toContain("ok: true");
        expect(report).toContain("seeded: true");
        expect(report).toContain("missingIds: none");
        expect(report).toContain("warnings: none");
        expect(report).not.toContain("Secret Event Name");
        expect(isPlainAscii(report)).toBe(true);
    });
});

describe("formatStatusReport and formatStatusSummary", () => {
    const status: EventStoreStatus = {
        seeded: true,
        audienceConfigured: true,
        eventCount: 42,
        fetchedAt: "2026-12-18T12:00:00.000Z",
        lastReconcile: "2026-12-18T11:45:00.000Z",
        lastError: null,
        auditWatermark: "123456789012345678",
        pendingVanished: ["evt-pending-1"],
        warnings: [],
    };

    it("formatStatusReport emits parseable JSON", () => {
        const text = formatStatusReport(status);
        expect(JSON.parse(text)).toEqual(status);
        expect(isPlainAscii(text)).toBe(true);
    });

    it("formatStatusSummary emits plain ASCII counts and warnings", () => {
        const withWarning: EventStoreStatus = {
            ...status,
            seeded: false,
            eventCount: 0,
            fetchedAt: null,
            lastReconcile: null,
            auditWatermark: null,
            pendingVanished: [],
            warnings: ["Event store is not seeded. Run: cd worker && bun run events:seed"],
        };

        const summary = formatStatusSummary(withWarning);

        expect(summary).toContain("seeded: false");
        expect(summary).toContain("eventCount: 0");
        expect(summary).toContain("fetchedAt: none");
        expect(summary).toContain("Event store is not seeded");
        expect(isPlainAscii(summary)).toBe(true);
    });

    it("formatStatusSummary includes pending ids when present", () => {
        const summary = formatStatusSummary(status);
        expect(summary).toContain("seeded: true");
        expect(summary).toContain("eventCount: 42");
        expect(summary).toContain("pendingVanished: 1");
        expect(summary).toContain("evt-pending-1");
        expect(summary).toContain("warnings: none");
    });
});
