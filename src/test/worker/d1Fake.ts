/**
 * In-memory D1 double for the event-store worker tests.
 *
 * Implements the structural `EventDb` / `EventDbStatement` surface that
 * `worker/src/eventStore.ts` uses (`prepare`, `bind`, `first`, `all`, `run`,
 * `batch`) over plain Maps, and throws loudly on any SQL it does not recognize
 * so a change to a statement in `eventStore.ts` fails the tests instead of
 * passing silently against a loose matcher.
 *
 * Batch calls are treated as a single transaction: if a statement in the batch
 * throws, the in-memory state is restored to its pre-batch snapshot. Single
 * statement calls (`run`/`first`/`all`) commit immediately.
 *
 * Every executed statement is recorded in `executed` (and write statements in
 * `writes`) so tests can assert things like "a fresh read performs zero D1
 * writes" or "no bound value is interpolated into SQL text".
 */

import type { EventDb, EventDbStatement, EventRow, PendingRow, StoreStateRow } from "../../../worker/src/eventStore";

/** Whitespace-normalized SQL after a statement has been executed. */
function normalizeSql(sql: string): string {
    return sql.replace(/\s+/g, " ").trim();
}

const SELECT_STATE_RE =
    /^SELECT seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error FROM store_state WHERE id = 1$/;
const SELECT_EVENTS_RE =
    /^SELECT id, name, description, start_time, start_ms, end_time, status, location, user_count, is_recurring, image, recurrence_rule, series_start, cancelled_dates, stop_on, channel_id, audience, created_at, updated_at FROM events ORDER BY start_ms ASC, id ASC$/;
const SELECT_PENDING_RE = /^SELECT event_id, missing_since FROM pending_vanished ORDER BY event_id ASC$/;
const SELECT_EVENT_IDS_RE = /^SELECT id FROM events$/;
const SELECT_EVENT_COUNT_RE = /^SELECT COUNT\(\*\) AS count FROM events$/;
const UPSERT_EVENT_RE =
    /^INSERT INTO events \(id, name, description, start_time, start_ms, end_time, status, location, user_count, is_recurring, image, recurrence_rule, series_start, cancelled_dates, stop_on, channel_id, audience, created_at, updated_at\) VALUES \(\?(?:, \?){18}\) ON CONFLICT\(id\) DO UPDATE SET name = excluded\.name, description = excluded\.description, start_time = excluded\.start_time, start_ms = excluded\.start_ms, end_time = excluded\.end_time, status = excluded\.status, location = excluded\.location, user_count = excluded\.user_count, is_recurring = excluded\.is_recurring, image = excluded\.image, recurrence_rule = excluded\.recurrence_rule, series_start = excluded\.series_start, cancelled_dates = excluded\.cancelled_dates, stop_on = excluded\.stop_on, channel_id = excluded\.channel_id, audience = excluded\.audience, updated_at = excluded\.updated_at$/;
const DELETE_EVENT_RE = /^DELETE FROM events WHERE id = \?$/;
const UPSERT_STATE_RE =
    /^INSERT INTO store_state \(id, seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error, updated_at\) VALUES \(1, \?, \?, \?, \?, \?, \?, \?\) ON CONFLICT\(id\) DO UPDATE SET seeded = excluded\.seeded, seeded_at = excluded\.seeded_at, fetched_at = excluded\.fetched_at, audit_watermark = excluded\.audit_watermark, last_reconcile = excluded\.last_reconcile, last_error = excluded\.last_error, updated_at = excluded\.updated_at$/;
const DELETE_PENDING_RE = /^DELETE FROM pending_vanished$/;
const DELETE_PENDING_ONE_RE = /^DELETE FROM pending_vanished WHERE event_id = \?$/;
const INSERT_PENDING_RE = /^INSERT INTO pending_vanished \(event_id, missing_since\) VALUES \(\?, \?\)$/;

/** One statement the double actually executed. */
export interface FakeD1ExecutedStatement {
    sql: string;
    params: unknown[];
    isWrite: boolean;
    kind: string;
}

/** Shape returned by `batch()`, matching D1's `D1Result[]`. */
export interface FakeD1Result<T = Record<string, unknown>> {
    success: true;
    results: T[];
    meta: { changes: number; last_row_id: number };
}

/** The singleton `store_state` row this double keeps. */
export interface FakeStoreStateRow extends StoreStateRow {
    id: number;
    updated_at: number;
}

/** Snapshot of the double's contents, restored when a batch fails. */
export interface FakeD1Snapshot {
    events: EventRow[];
    state: FakeStoreStateRow;
    pending: PendingRow[];
}

/** Predicate that can force an executed statement to throw. */
export type FakeD1FailWhen = (sql: string, params: unknown[], isWrite: boolean) => boolean;

const WRITE_KIND = "write";

function asString(value: unknown): string {
    if (typeof value !== "string") throw new Error(`d1Fake: expected string, got ${typeof value}`);
    return value;
}

function asNumber(value: unknown): number {
    if (typeof value !== "number") throw new Error(`d1Fake: expected number, got ${typeof value}`);
    return value;
}

function asStringOrNull(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") throw new Error(`d1Fake: expected string or null, got ${typeof value}`);
    return value;
}

function asNumberOrNull(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "number") throw new Error(`d1Fake: expected number or null, got ${typeof value}`);
    return value;
}

/** Compare two strings in SQLite's default binary order. */
function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

class FakeD1Statement implements EventDbStatement {
    private readonly db: FakeD1;
    private readonly sql: string;
    private readonly params: unknown[];

    constructor(db: FakeD1, sql: string, params: unknown[] = []) {
        this.db = db;
        this.sql = sql;
        this.params = params;
    }

    bind(...values: unknown[]): EventDbStatement {
        return new FakeD1Statement(this.db, this.sql, values);
    }

    async first<T = unknown>(): Promise<T | null> {
        const rows = this.db.execute(this.sql, this.params) as unknown[];
        return rows.length > 0 ? (rows[0] as T) : null;
    }

    async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        const rows = this.db.execute(this.sql, this.params) as T[];
        return { results: rows };
    }

    async run<T = Record<string, unknown>>(): Promise<unknown> {
        this.db.execute(this.sql, this.params);
        const result: FakeD1Result<T> = {
            success: true,
            results: [],
            meta: { changes: 1, last_row_id: 0 },
        };
        return result;
    }

    /** @internal used by FakeD1.batch to build the D1Result entry */
    executeInBatch(): FakeD1Result {
        const rows = this.db.execute(this.sql, this.params);
        return {
            success: true,
            results: rows as Record<string, unknown>[],
            meta: { changes: 1, last_row_id: 0 },
        };
    }
}

/**
 * Typed in-memory D1 double for `EventDb`.
 *
 * Usage:
 *   const db = new FakeD1();
 *   await upsertEvent(db, event, now);
 *   db.writes;          // write statements executed
 *   db.eventRows;       // raw rows keyed by id
 *   db.stateRow;        // singleton store_state row
 *   db.pendingRows;     // pending_vanished rows keyed by event_id
 */
export class FakeD1 implements EventDb {
    /** Every SQL string passed to `prepare`, in order. */
    readonly prepared: string[] = [];
    /** Every statement executed (single calls and batch members), in order. */
    readonly executed: FakeD1ExecutedStatement[] = [];
    /** Number of `batch()` calls. */
    batchCalls = 0;
    /** Statement count of each `batch()` call, in order. */
    readonly batchSizes: number[] = [];
    /** Raw event rows keyed by id. */
    readonly eventRows = new Map<string, EventRow>();
    /** Pending-vanished rows keyed by event_id. */
    readonly pendingRows = new Map<string, PendingRow>();
    /** The singleton store_state row, initialized like the migration. */
    stateRow: FakeStoreStateRow = {
        id: 1,
        seeded: 0,
        seeded_at: null,
        fetched_at: null,
        audit_watermark: null,
        last_reconcile: null,
        last_error: null,
        updated_at: 0,
    };
    /** Optional injection point for failure-path tests. */
    failWhen: FakeD1FailWhen | null = null;

    get writes(): FakeD1ExecutedStatement[] {
        return this.executed.filter((entry) => entry.isWrite);
    }

    get writeCount(): number {
        return this.writes.length;
    }

    prepare(query: string): EventDbStatement {
        this.prepared.push(query);
        return new FakeD1Statement(this, query);
    }

    async batch(statements: EventDbStatement[]): Promise<unknown> {
        this.batchCalls += 1;
        this.batchSizes.push(statements.length);
        const before = this.snapshot();
        const results: FakeD1Result[] = [];
        try {
            for (const statement of statements) {
                if (!(statement instanceof FakeD1Statement)) {
                    throw new Error("d1Fake: batch received a statement it did not create");
                }
                results.push(statement.executeInBatch());
            }
            return results;
        } catch (error) {
            this.restore(before);
            throw error;
        }
    }

    /** Seed an event row directly (bypasses SQL) for setup-heavy tests. */
    seedEventRow(row: EventRow): void {
        this.eventRows.set(row.id, { ...row });
    }

    /** Override fields on the singleton state row directly. */
    seedStoreState(partial: Partial<Omit<FakeStoreStateRow, "id">>): void {
        this.stateRow = { ...this.stateRow, ...partial, id: 1 };
    }

    /** Seed a pending-vanished row directly. */
    seedPendingRow(row: PendingRow): void {
        this.pendingRows.set(row.event_id, { ...row });
    }

    snapshot(): FakeD1Snapshot {
        return {
            events: Array.from(this.eventRows.values()).map((row) => ({ ...row })),
            state: { ...this.stateRow },
            pending: Array.from(this.pendingRows.values()).map((row) => ({ ...row })),
        };
    }

    /** @internal execute one statement, recording it and enforcing failure injection */
    execute(sql: string, params: unknown[]): unknown[] {
        const normalized = normalizeSql(sql);
        const kind = this.classify(normalized);
        const isWrite = !kind.startsWith("select");
        this.executed.push({ sql: normalized, params: [...params], isWrite, kind });

        if (this.failWhen?.(normalized, params, isWrite)) {
            throw new Error(`d1Fake: injected failure for ${kind}`);
        }

        return this.dispatch(kind, normalized, params);
    }

    private restore(snapshot: FakeD1Snapshot): void {
        this.eventRows.clear();
        for (const row of snapshot.events) this.eventRows.set(row.id, { ...row });
        this.pendingRows.clear();
        for (const row of snapshot.pending) this.pendingRows.set(row.event_id, { ...row });
        this.stateRow = { ...snapshot.state };
    }

    private classify(sql: string): string {
        if (SELECT_STATE_RE.test(sql)) return "select-state";
        if (SELECT_EVENTS_RE.test(sql)) return "select-events";
        if (SELECT_PENDING_RE.test(sql)) return "select-pending";
        if (SELECT_EVENT_IDS_RE.test(sql)) return "select-event-ids";
        if (SELECT_EVENT_COUNT_RE.test(sql)) return "select-event-count";
        if (UPSERT_EVENT_RE.test(sql)) return "upsert-event";
        if (DELETE_EVENT_RE.test(sql)) return "delete-event";
        if (UPSERT_STATE_RE.test(sql)) return "upsert-state";
        if (DELETE_PENDING_RE.test(sql)) return "delete-pending";
        if (DELETE_PENDING_ONE_RE.test(sql)) return "delete-pending-one";
        if (INSERT_PENDING_RE.test(sql)) return "insert-pending";
        throw new Error(`d1Fake: unrecognized SQL: ${sql}`);
    }

    private expectParams(kind: string, params: unknown[], expected: number): void {
        if (params.length !== expected) {
            throw new Error(`d1Fake: ${kind} expects ${expected} bound parameters, got ${params.length}`);
        }
    }

    private dispatch(kind: string, sql: string, params: unknown[]): unknown[] {
        switch (kind) {
            case "select-state":
                this.expectParams(kind, params, 0);
                return [
                    {
                        seeded: this.stateRow.seeded,
                        seeded_at: this.stateRow.seeded_at,
                        fetched_at: this.stateRow.fetched_at,
                        audit_watermark: this.stateRow.audit_watermark,
                        last_reconcile: this.stateRow.last_reconcile,
                        last_error: this.stateRow.last_error,
                    },
                ];
            case "select-events":
                this.expectParams(kind, params, 0);
                return Array.from(this.eventRows.values())
                    .sort((a, b) => a.start_ms - b.start_ms || compareText(a.id, b.id))
                    .map((row) => ({ ...row }));
            case "select-pending":
                this.expectParams(kind, params, 0);
                return Array.from(this.pendingRows.values())
                    .sort((a, b) => compareText(a.event_id, b.event_id))
                    .map((row) => ({ ...row }));
            case "select-event-ids":
                this.expectParams(kind, params, 0);
                return Array.from(this.eventRows.keys())
                    .sort(compareText)
                    .map((id) => ({ id }));
            case "select-event-count":
                this.expectParams(kind, params, 0);
                return [{ count: this.eventRows.size }];
            case "upsert-event": {
                this.expectParams(kind, params, 19);
                const row: EventRow = {
                    id: asString(params[0]),
                    name: asString(params[1]),
                    description: asStringOrNull(params[2]),
                    start_time: asString(params[3]),
                    start_ms: asNumber(params[4]),
                    end_time: asStringOrNull(params[5]),
                    status: asString(params[6]) as EventRow["status"],
                    location: asStringOrNull(params[7]),
                    user_count: asNumberOrNull(params[8]),
                    is_recurring: asNumber(params[9]),
                    image: asStringOrNull(params[10]),
                    recurrence_rule: asStringOrNull(params[11]),
                    series_start: asStringOrNull(params[12]),
                    cancelled_dates: asString(params[13]),
                    stop_on: asStringOrNull(params[14]),
                    channel_id: asStringOrNull(params[15]),
                    audience: asString(params[16]) as EventRow["audience"],
                    created_at: asNumber(params[17]),
                    updated_at: asNumber(params[18]),
                };
                const existing = this.eventRows.get(row.id);
                // ON CONFLICT(id) DO UPDATE keeps the original created_at.
                const next: EventRow = existing ? { ...row, created_at: existing.created_at } : row;
                this.eventRows.set(next.id, next);
                return [];
            }
            case "delete-event":
                this.expectParams(kind, params, 1);
                this.eventRows.delete(asString(params[0]));
                return [];
            case "upsert-state":
                this.expectParams(kind, params, 7);
                this.stateRow = {
                    id: 1,
                    seeded: asNumber(params[0]),
                    seeded_at: asNumberOrNull(params[1]),
                    fetched_at: asNumberOrNull(params[2]),
                    audit_watermark: asStringOrNull(params[3]),
                    last_reconcile: asNumberOrNull(params[4]),
                    last_error: asStringOrNull(params[5]),
                    updated_at: asNumber(params[6]),
                };
                return [];
            case "delete-pending":
                this.expectParams(kind, params, 0);
                this.pendingRows.clear();
                return [];
            case "delete-pending-one":
                this.expectParams(kind, params, 1);
                this.pendingRows.delete(asString(params[0]));
                return [];
            case "insert-pending": {
                this.expectParams(kind, params, 2);
                const eventId = asString(params[0]);
                const missingSince = asNumber(params[1]);
                this.pendingRows.set(eventId, { event_id: eventId, missing_since: missingSince });
                return [];
            }
            default:
                throw new Error(`d1Fake: unrecognized SQL: ${sql}`);
        }
    }
}

/** Re-export for tests that want the write-kind marker. */
export const FAKE_D1_WRITE_KIND = WRITE_KIND;
