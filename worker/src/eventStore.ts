/**
 * Cloudflare D1-backed event store: structural binding types, row mapping,
 * canonical serialization, diffing, and parameterized read/write helpers for
 * the `events`, `store_state`, and `pending_vanished` tables.
 *
 * Structural binding interfaces (same pattern as `GalleryKv`/`GalleryBucket` in
 * gallerySync.ts) keep this module importable from root `tsc` and Jest without
 * `@cloudflare/workers-types`; a real `D1Database` is structurally assignable
 * to `EventDb`.
 *
 * WARNING: every SQL statement is a module constant with `?` placeholders bound
 * through `.bind(...)`. No event field, id, or error text may ever be
 * interpolated into SQL.
 *
 * WARNING: `applyEventDiff` writes the store state row in a FINAL batch after
 * every event chunk succeeds. That final batch is the commit marker:
 * `fetched_at` and `last_reconcile` only advance once the event rows are in
 * place, so a mid-way failure leaves freshness stale and the next read retries
 * idempotent upserts/deletes.
 */

import type { CalendarEvent } from "./events";

/** The subset of `D1PreparedStatement` this store uses. */
export interface EventDbStatement {
    bind(...values: unknown[]): EventDbStatement;
    first<T = unknown>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    // `results?: T[]` keeps the type parameter referenced (worker tsconfig's
    // noUnusedLocals flags an unused generic) while staying assignable from
    // D1's `run<T>(): Promise<D1Result<T>>` and from `Promise<unknown>`.
    run<T = Record<string, unknown>>(): Promise<unknown> & { readonly results?: T[] };
}

/** The subset of `D1Database` this store uses. */
export interface EventDb {
    prepare(query: string): EventDbStatement;
    batch(statements: EventDbStatement[]): Promise<unknown>;
}

/** Maximum statements per `db.batch` call so no batch approaches D1 limits. */
export const EVENT_WRITE_CHUNK = 500;

/** One row of the `events` table, with snake_case columns. */
export interface EventRow {
    id: string;
    name: string;
    description: string | null;
    start_time: string;
    start_ms: number;
    end_time: string | null;
    status: CalendarEvent["status"];
    location: string | null;
    user_count: number | null;
    is_recurring: number;
    image: string | null;
    recurrence_rule: string | null;
    series_start: string | null;
    cancelled_dates: string;
    stop_on: string | null;
    channel_id: string | null;
    audience: CalendarEvent["audience"];
    created_at: number;
    updated_at: number;
}

/** The columns selected from the singleton `store_state` row (id = 1). */
export interface StoreStateRow {
    seeded: number;
    seeded_at: number | null;
    fetched_at: number | null;
    audit_watermark: string | null;
    last_reconcile: number | null;
    last_error: string | null;
}

/** One row of `pending_vanished`. */
export interface PendingRow {
    event_id: string;
    missing_since: number;
}

/** Row returned by the event count query. */
export interface EventCountRow {
    count: number;
}

/** Store-level state plus the pending-vanished map, as the sync code consumes it. */
export interface EventStoreState {
    seeded: boolean;
    seededAt: number | null;
    fetchedAt: number | null;
    auditWatermark: string | null;
    lastReconcile: number | null;
    lastError: string | null;
    missingSince: Record<string, number>;
}

/** Result of diffing stored events against a desired set. */
export interface EventDiff {
    toUpsert: CalendarEvent[];
    toDelete: string[];
    unchanged: number;
}

/** Options for `applyEventDiff`. */
export interface ApplyEventDiffOptions {
    /**
     * Replacement pending-vanished map. `null` or `undefined` leaves pending
     * rows untouched; an object (including `{}`) deletes all rows and inserts
     * its entries.
     */
    pendingSince?: Record<string, number> | null;
    now: Date;
    /**
     * When true, the final (commit) batch also includes `SELECT_EVENT_IDS_SQL`
     * before the state upsert so the id set is read inside the same
     * transaction. The result is not returned because the function is void.
     */
    selectForVerify?: boolean;
}

/** Payload returned by `getEventStoreStatus`. */
export interface EventStoreStatus {
    seeded: boolean;
    audienceConfigured: boolean;
    eventCount: number;
    fetchedAt: string | null;
    lastReconcile: string | null;
    lastError: string | null;
    auditWatermark: string | null;
    pendingVanished: string[];
    warnings: string[];
}

/** Default state matching the migration's initial `store_state` row. */
export const DEFAULT_STORE_STATE: EventStoreState = {
    seeded: false,
    seededAt: null,
    fetchedAt: null,
    auditWatermark: null,
    lastReconcile: null,
    lastError: null,
    missingSince: {},
};

const UNSEEDED_WARNING = "Event store is not seeded. Run: cd worker && bun run events:seed";
const AUDIENCE_UNCONFIGURED_WARNING =
    "No officer channel is configured, so events cannot be classified and the store will not be written";

// ---------------------------------------------------------------------------
// SQL constants (all parameterized; values are bound through `.bind(...)`)
// ---------------------------------------------------------------------------

export const SELECT_STATE_SQL =
    "SELECT seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error FROM store_state WHERE id = 1";

export const SELECT_EVENTS_SQL =
    "SELECT id, name, description, start_time, start_ms, end_time, status, location, user_count, " +
    "is_recurring, image, recurrence_rule, series_start, cancelled_dates, stop_on, channel_id, audience, " +
    "created_at, updated_at FROM events ORDER BY start_ms ASC, id ASC";

export const SELECT_PENDING_SQL = "SELECT event_id, missing_since FROM pending_vanished ORDER BY event_id ASC";

export const SELECT_EVENT_IDS_SQL = "SELECT id FROM events";

export const SELECT_EVENT_COUNT_SQL = "SELECT COUNT(*) AS count FROM events";

export const UPSERT_EVENT_SQL =
    "INSERT INTO events (id, name, description, start_time, start_ms, end_time, status, location, " +
    "user_count, is_recurring, image, recurrence_rule, series_start, cancelled_dates, stop_on, " +
    "channel_id, audience, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, " +
    "start_time = excluded.start_time, start_ms = excluded.start_ms, end_time = excluded.end_time, " +
    "status = excluded.status, location = excluded.location, user_count = excluded.user_count, " +
    "is_recurring = excluded.is_recurring, image = excluded.image, recurrence_rule = excluded.recurrence_rule, " +
    "series_start = excluded.series_start, cancelled_dates = excluded.cancelled_dates, stop_on = excluded.stop_on, " +
    "channel_id = excluded.channel_id, audience = excluded.audience, updated_at = excluded.updated_at";

export const DELETE_EVENT_SQL = "DELETE FROM events WHERE id = ?";

export const UPSERT_STATE_SQL =
    "INSERT INTO store_state (id, seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error, " +
    "updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seeded = excluded.seeded, " +
    "seeded_at = excluded.seeded_at, fetched_at = excluded.fetched_at, audit_watermark = excluded.audit_watermark, " +
    "last_reconcile = excluded.last_reconcile, last_error = excluded.last_error, updated_at = excluded.updated_at";

export const DELETE_PENDING_SQL = "DELETE FROM pending_vanished";

export const DELETE_PENDING_ONE_SQL = "DELETE FROM pending_vanished WHERE event_id = ?";

export const INSERT_PENDING_SQL = "INSERT INTO pending_vanished (event_id, missing_since) VALUES (?, ?)";

// ---------------------------------------------------------------------------
// Pure mapping and diffing helpers
// ---------------------------------------------------------------------------

/** Map a `CalendarEvent` to its `events` table row. */
export function eventToRow(event: CalendarEvent, nowMs: number, createdAtMs?: number): EventRow {
    return {
        id: event.id,
        name: event.name,
        description: event.description ?? null,
        start_time: event.start,
        start_ms: new Date(event.start).getTime(),
        end_time: event.end ?? null,
        status: event.status,
        location: event.location ?? null,
        user_count: event.userCount ?? null,
        is_recurring: event.isRecurring ? 1 : 0,
        image: event.image ?? null,
        recurrence_rule: event.recurrenceRule ?? null,
        series_start: event.seriesStart ?? null,
        cancelled_dates: JSON.stringify(event.cancelledDates ?? []),
        stop_on: event.stopOn ?? null,
        channel_id: event.channelId ?? null,
        audience: event.audience,
        created_at: createdAtMs ?? nowMs,
        updated_at: nowMs,
    };
}

/** Parse the JSON text in `cancelled_dates`, falling back to `[]` on anything invalid. */
function parseCancelledDates(value: unknown): string[] {
    if (typeof value !== "string") return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    if (!parsed.every((item): item is string => typeof item === "string")) return [];
    return parsed;
}

/** Map an `events` row back to `CalendarEvent`, omitting absent optional keys. */
export function eventFromRow(row: EventRow): CalendarEvent {
    const event: CalendarEvent = {
        id: row.id,
        name: row.name,
        description: row.description ?? null,
        start: row.start_time,
        end: row.end_time ?? null,
        status: row.status,
        location: row.location ?? null,
        userCount: row.user_count ?? null,
        isRecurring: Number(row.is_recurring) === 1,
        image: row.image ?? null,
        recurrenceRule: row.recurrence_rule ?? null,
        cancelledDates: parseCancelledDates(row.cancelled_dates),
        channelId: row.channel_id ?? null,
        audience: row.audience,
    };
    // NULL means the optional property is absent, never an explicit null.
    if (row.series_start !== null && row.series_start !== undefined) event.seriesStart = row.series_start;
    if (row.stop_on !== null && row.stop_on !== undefined) event.stopOn = row.stop_on;
    return event;
}

/** Recursively sort object keys and drop undefined-valued keys. */
function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortValue);
    if (value === null || typeof value !== "object") return value;
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        const next = source[key];
        if (next !== undefined) sorted[key] = sortValue(next);
    }
    return sorted;
}

/**
 * Stable key-sorted JSON for change detection (not hashing): two events with
 * the same values serialize identically regardless of key insertion order.
 */
export function canonicalEvent(event: CalendarEvent): string {
    return JSON.stringify(sortValue(event));
}

/** Diff stored events against the desired set by id and canonical record. */
export function diffEvents(existing: CalendarEvent[], desired: CalendarEvent[]): EventDiff {
    const existingById = new Map<string, CalendarEvent>();
    for (const event of existing) existingById.set(event.id, event);

    const desiredIds = new Set<string>();
    const toUpsert: CalendarEvent[] = [];
    let unchanged = 0;

    for (const event of desired) {
        desiredIds.add(event.id);
        const current = existingById.get(event.id);
        if (current === undefined || canonicalEvent(current) !== canonicalEvent(event)) {
            toUpsert.push(event);
        } else {
            unchanged += 1;
        }
    }

    const toDelete: string[] = [];
    for (const event of existing) {
        if (!desiredIds.has(event.id)) toDelete.push(event.id);
    }

    return { toUpsert, toDelete, unchanged };
}

/** Whether a persisted `fetched_at` is still fresh for the given TTL. */
export function isEventStoreFresh(fetchedAt: number | null, now: Date, ttlMs: number): boolean {
    if (fetchedAt === null) return false;
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return false;
    return now.getTime() - fetchedAt < ttlMs;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

/** Map the singleton state row plus pending rows to `EventStoreState`. */
export function parseStoreStateRow(row: StoreStateRow | null, pendingRows: PendingRow[]): EventStoreState {
    const missingSince: Record<string, number> = {};
    for (const pending of pendingRows) {
        if (
            pending !== null &&
            pending !== undefined &&
            typeof pending.event_id === "string" &&
            typeof pending.missing_since === "number" &&
            Number.isFinite(pending.missing_since)
        ) {
            missingSince[pending.event_id] = pending.missing_since;
        }
    }

    if (row === null || row === undefined) {
        return { ...DEFAULT_STORE_STATE, missingSince };
    }

    return {
        seeded: Number(row.seeded) === 1,
        seededAt: numberOrNull(row.seeded_at),
        fetchedAt: numberOrNull(row.fetched_at),
        auditWatermark: stringOrNull(row.audit_watermark),
        lastReconcile: numberOrNull(row.last_reconcile),
        lastError: stringOrNull(row.last_error),
        missingSince,
    };
}

// ---------------------------------------------------------------------------
// Binding and batch helpers
// ---------------------------------------------------------------------------

function bindEventRow(statement: EventDbStatement, row: EventRow): EventDbStatement {
    return statement.bind(
        row.id,
        row.name,
        row.description,
        row.start_time,
        row.start_ms,
        row.end_time,
        row.status,
        row.location,
        row.user_count,
        row.is_recurring,
        row.image,
        row.recurrence_rule,
        row.series_start,
        row.cancelled_dates,
        row.stop_on,
        row.channel_id,
        row.audience,
        row.created_at,
        row.updated_at,
    );
}

function bindStateRow(statement: EventDbStatement, state: EventStoreState, nowMs: number): EventDbStatement {
    return statement.bind(
        state.seeded ? 1 : 0,
        state.seededAt,
        state.fetchedAt,
        state.auditWatermark,
        state.lastReconcile,
        state.lastError,
        nowMs,
    );
}

async function runBatch(db: EventDb, statements: EventDbStatement[]): Promise<unknown[]> {
    const raw = await db.batch(statements);
    if (!Array.isArray(raw)) {
        throw new Error("event store: D1 batch returned a non-array result");
    }
    return raw;
}

function selectRows<T>(result: unknown): T[] {
    if (typeof result !== "object" || result === null) return [];
    const rows = (result as { results?: unknown }).results;
    return Array.isArray(rows) ? (rows as T[]) : [];
}

// ---------------------------------------------------------------------------
// IO functions
// ---------------------------------------------------------------------------

/**
 * Load store state, every event (start ascending, id ascending), and pending
 * vanished rows in ONE `db.batch` call (one query, zero writes).
 */
export async function loadEventStore(db: EventDb): Promise<{ state: EventStoreState; events: CalendarEvent[] }> {
    const results = await runBatch(db, [
        db.prepare(SELECT_STATE_SQL),
        db.prepare(SELECT_EVENTS_SQL),
        db.prepare(SELECT_PENDING_SQL),
    ]);
    const stateRow = selectRows<StoreStateRow>(results[0])[0] ?? null;
    const eventRows = selectRows<EventRow>(results[1]);
    const pendingRows = selectRows<PendingRow>(results[2]);
    return {
        state: parseStoreStateRow(stateRow, pendingRows),
        events: eventRows.map(eventFromRow),
    };
}

/** Convenience single select of all events (used by seed). */
export async function loadEvents(db: EventDb): Promise<CalendarEvent[]> {
    const { results } = await db.prepare(SELECT_EVENTS_SQL).all<EventRow>();
    return (Array.isArray(results) ? results : []).map(eventFromRow);
}

/** Load store state plus pending rows in one batch of two SELECTs. */
export async function loadStoreState(db: EventDb): Promise<EventStoreState> {
    const results = await runBatch(db, [db.prepare(SELECT_STATE_SQL), db.prepare(SELECT_PENDING_SQL)]);
    const stateRow = selectRows<StoreStateRow>(results[0])[0] ?? null;
    const pendingRows = selectRows<PendingRow>(results[1]);
    return parseStoreStateRow(stateRow, pendingRows);
}

/**
 * Persist an event diff and the updated store state.
 *
 * Event upserts and deletes are written in batches of at most
 * `EVENT_WRITE_CHUNK` statements. The final batch replaces pending rows (only
 * when `pendingSince` is provided and non-null) and upserts the state row; it
 * is the commit marker, so a failure before it leaves `fetched_at` unchanged.
 */
export async function applyEventDiff(
    db: EventDb,
    diff: EventDiff,
    stateUpdate: EventStoreState,
    options: ApplyEventDiffOptions,
): Promise<void> {
    const nowMs = options.now.getTime();

    const writeStatements: EventDbStatement[] = [];
    for (const event of diff.toUpsert) {
        writeStatements.push(bindEventRow(db.prepare(UPSERT_EVENT_SQL), eventToRow(event, nowMs)));
    }
    for (const id of diff.toDelete) {
        writeStatements.push(db.prepare(DELETE_EVENT_SQL).bind(id));
        writeStatements.push(db.prepare(DELETE_PENDING_ONE_SQL).bind(id));
    }

    for (let offset = 0; offset < writeStatements.length; offset += EVENT_WRITE_CHUNK) {
        const chunk = writeStatements.slice(offset, offset + EVENT_WRITE_CHUNK);
        if (chunk.length > 0) await db.batch(chunk);
    }

    const finalStatements: EventDbStatement[] = [];
    if (options.pendingSince !== undefined && options.pendingSince !== null) {
        finalStatements.push(db.prepare(DELETE_PENDING_SQL));
        const entries = Object.entries(options.pendingSince).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [eventId, missingSince] of entries) {
            finalStatements.push(db.prepare(INSERT_PENDING_SQL).bind(eventId, missingSince));
        }
    }
    if (options.selectForVerify) {
        finalStatements.push(db.prepare(SELECT_EVENT_IDS_SQL));
    }
    finalStatements.push(bindStateRow(db.prepare(UPSERT_STATE_SQL), stateUpdate, nowMs));
    await db.batch(finalStatements);
}

/** Upsert one event without touching `store_state` (freshness is not extended). */
export async function upsertEvent(db: EventDb, event: CalendarEvent, now: Date): Promise<void> {
    const statement = bindEventRow(db.prepare(UPSERT_EVENT_SQL), eventToRow(event, now.getTime()));
    await statement.run();
}

/** Delete one event and its pending-vanished row without touching `store_state`. */
export async function deleteEvent(db: EventDb, id: string, now: Date): Promise<void> {
    // `now` is accepted for call-site symmetry with `upsertEvent`; a delete must
    // not advance freshness, so `store_state` is deliberately untouched.
    void now;
    await db.batch([db.prepare(DELETE_EVENT_SQL).bind(id), db.prepare(DELETE_PENDING_ONE_SQL).bind(id)]);
}

function isoOrNull(ms: number | null): string | null {
    if (ms === null || !Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
}

/**
 * Operator/test status payload: state, event count, pending vanished ids, and
 * remedy warnings. Makes ONE batch of three SELECTs and zero writes. Warnings
 * never contain event data.
 */
export async function getEventStoreStatus(
    db: EventDb,
    options: { audienceConfigured: boolean },
): Promise<EventStoreStatus> {
    const results = await runBatch(db, [
        db.prepare(SELECT_STATE_SQL),
        db.prepare(SELECT_EVENT_COUNT_SQL),
        db.prepare(SELECT_PENDING_SQL),
    ]);
    const stateRow = selectRows<StoreStateRow>(results[0])[0] ?? null;
    const countRow = selectRows<EventCountRow>(results[1])[0];
    const pendingRows = selectRows<PendingRow>(results[2]);
    const state = parseStoreStateRow(stateRow, pendingRows);

    const countValue = countRow?.count;
    const eventCount = typeof countValue === "number" && Number.isFinite(countValue) ? countValue : 0;
    const pendingVanished = pendingRows
        .map((pending) => pending.event_id)
        .filter((eventId): eventId is string => typeof eventId === "string");

    const warnings: string[] = [];
    if (!state.seeded) warnings.push(UNSEEDED_WARNING);
    if (!options.audienceConfigured) warnings.push(AUDIENCE_UNCONFIGURED_WARNING);

    return {
        seeded: state.seeded,
        audienceConfigured: options.audienceConfigured,
        eventCount,
        fetchedAt: isoOrNull(state.fetchedAt),
        lastReconcile: isoOrNull(state.lastReconcile),
        lastError: state.lastError,
        auditWatermark: state.auditWatermark,
        pendingVanished,
        warnings,
    };
}
