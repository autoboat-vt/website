/**
 * One-time seed of the D1 event store from the legacy KV events cache, the
 * live Discord scheduled-events list, and the guild audit-log deletions.
 *
 * This is the ONLY module that reads the legacy `events:v2` KV key. Normal
 * event routes never touch it after cutover; operator docs describe deleting
 * it once the store is verified.
 *
 * Safety rules the seed enforces:
 * 1. Never write from a partial read: the audience config must be valid, the
 *    Discord scheduled-events fetch must succeed, and the legacy KV read must
 *    not throw. Any failure refuses with zero D1 writes.
 * 2. Additive only: target events absent from the store or canonically
 *    changed are upserted in chunks; existing rows not in the target are never
 *    deleted or truncated.
 * 3. Verify before marking seeded: every target id is read back from `events`
 *    before `store_state.seeded` is set. Missing ids are reported with a
 *    remedy and leave `seeded` unchanged.
 */

import { mergeArchive } from "./archive";
import { audienceConfigFromEnv, audienceIsConfigured } from "./audience";
import {
    applyEventDiff,
    canonicalEvent,
    EVENT_WRITE_CHUNK,
    type EventDb,
    type EventDbStatement,
    type EventStoreState,
    type EventStoreStatus,
    eventFromRow,
    eventToRow,
    loadEventStore,
    SELECT_EVENT_IDS_SQL,
    UPSERT_EVENT_SQL,
} from "./eventStore";
import { type CalendarEvent, type DiscordGuildScheduledEvent, normalizeEvents } from "./events";
import { fetchDeletedEventIds, fetchDiscordEvents } from "./routes/events";
import { type Env, parseRetentionMs } from "./routes/shared";

/**
 * Legacy KV key holding the pre-D1 events cache.
 *
 * WARNING: SEED-ONLY. No runtime event route reads or writes this key after
 * cutover; it exists solely so the one-time seed can import history.
 */
export const LEGACY_EVENTS_KV_KEY = "events:v2";

/** Remedy shown when a seed run verified incompletely. */
export const SEED_REMEDY =
    "Re-run the seed: it adds only missing events, so a partial run is repaired by running it again.";

const AUDIENCE_UNCONFIGURED_DETAIL =
    "No officer channel is configured (OFFICERS_CHANNEL_ID is unset or blank), so events cannot be classified and the seed refuses to write";

const AUDIT_UNAVAILABLE_WARNING =
    "audit log unavailable; deletions known to the audit log will be applied by the next reconcile";

/** All failure reasons reported by `seedEventStore` and `runSeed`. */
export type SeedFailureReason =
    | "d1-unbound"
    | "audience-unconfigured"
    | "discord-unavailable"
    | "legacy-kv-unreadable"
    | "write-failed"
    | "incomplete";

/** Options for the tested core, `seedEventStore`. */
export interface SeedOptions {
    db: EventDb;
    legacyEvents: CalendarEvent[] | null;
    /** Normalized live Discord events, complete. */
    live: CalendarEvent[];
    deletedIds: ReadonlySet<string>;
    now: Date;
    retentionMs: number;
    audienceConfigured: boolean;
    dryRun?: boolean;
    /**
     * Newest audit-log snowflake consumed by the caller's audit read. Null or
     * undefined (audit unavailable) preserves the stored watermark.
     */
    auditWatermark?: string | null;
}

/** Result of a seed run. */
export interface SeedOutcome {
    ok: boolean;
    reason?: SeedFailureReason;
    detail?: string;
    targetCount: number;
    inserted: number;
    updated: number;
    unchanged: number;
    missingIds: string[];
    seeded: boolean;
    remedy?: string;
    /** Non-fatal warnings, such as an unavailable audit log. */
    warnings?: string[];
}

/** Options for `runSeed`. */
export interface RunSeedOptions {
    dryRun?: boolean;
    readLegacy?: (env: Env) => Promise<CalendarEvent[] | null>;
    /** Injectable clock for tests; defaults to `new Date()`. */
    now?: Date;
}

/** Minimal KV read surface used by `readLegacyEvents`. */
export interface LegacyEventKv {
    get(key: string, options?: { type: "json" }): Promise<unknown>;
}

/** Parse the legacy KV value into events without dropping malformed entries. */
export function parseLegacyEvents(value: unknown): CalendarEvent[] | null {
    if (Array.isArray(value)) return value as CalendarEvent[];
    if (typeof value !== "object" || value === null) return null;
    const entry = value as Record<string, unknown>;
    if (!Array.isArray(entry.events)) return null;
    return entry.events as CalendarEvent[];
}

/**
 * Read the legacy events key as JSON.
 *
 * An absent key returns null. A thrown KV error is rethrown so the seed refuses
 * rather than silently skipping potential history.
 */
export async function readLegacyEvents(kv: LegacyEventKv): Promise<CalendarEvent[] | null> {
    const raw = await kv.get(LEGACY_EVENTS_KV_KEY, { type: "json" });
    if (raw === null || raw === undefined) return null;
    return parseLegacyEvents(raw);
}

function errorDetail(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return "unknown error";
}

function refused(reason: SeedFailureReason, detail: string, seeded = false): SeedOutcome {
    return {
        ok: false,
        reason,
        detail,
        targetCount: 0,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        missingIds: [],
        seeded,
        warnings: [],
    };
}

/** Collapse duplicate ids, keeping the first occurrence. */
function dedupeEventsById(events: CalendarEvent[]): CalendarEvent[] {
    const seen = new Set<string>();
    const out: CalendarEvent[] = [];
    for (const event of events) {
        if (!event || typeof event.id !== "string" || event.id.length === 0) continue;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        out.push(event);
    }
    return out;
}

/**
 * Build the target set: mergeArchive(deduped legacy, deduped live, now,
 * retention, deletedIds), then drop entries with unparseable dates.
 *
 * Deduping each input first keeps the first legacy occurrence when the legacy
 * value holds duplicates, while mergeArchive's "fresh wins" rule still lets
 * the live copy replace any legacy copy with the same id.
 */
function buildTarget(options: SeedOptions): CalendarEvent[] {
    const legacy = dedupeEventsById(options.legacyEvents ?? []);
    const live = dedupeEventsById(options.live);
    const merged = mergeArchive(legacy, live, options.now, options.retentionMs, options.deletedIds);
    const seen = new Set<string>();
    const target: CalendarEvent[] = [];
    for (const event of merged) {
        if (!event || typeof event.id !== "string" || event.id.length === 0) continue;
        if (Number.isNaN(new Date(event.start).getTime())) continue;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        target.push(event);
    }
    return target;
}

/**
 * Canonical form of the event as it will read back from the store. Comparing
 * this against existing rows keeps a rerun idempotent even when legacy entries
 * omit defaults (`cancelledDates`) or carry explicit nulls (`stopOn`) that the
 * row mapping normalizes.
 */
function storedCanonicalEvent(event: CalendarEvent, nowMs: number): string {
    return canonicalEvent(eventFromRow(eventToRow(event, nowMs)));
}

function bindEventUpsert(statement: EventDbStatement, event: CalendarEvent, nowMs: number): EventDbStatement {
    const row = eventToRow(event, nowMs);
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

/** Upsert events in chunks of at most EVENT_WRITE_CHUNK statements. Never deletes. */
async function writeEventChunks(db: EventDb, events: CalendarEvent[], now: Date): Promise<void> {
    const nowMs = now.getTime();
    for (let offset = 0; offset < events.length; offset += EVENT_WRITE_CHUNK) {
        const statements = events
            .slice(offset, offset + EVENT_WRITE_CHUNK)
            .map((event) => bindEventUpsert(db.prepare(UPSERT_EVENT_SQL), event, nowMs));
        if (statements.length > 0) await db.batch(statements);
    }
}

async function persistLastErrorBestEffort(
    db: EventDb,
    state: EventStoreState,
    message: string,
    now: Date,
): Promise<void> {
    try {
        await applyEventDiff(
            db,
            { toUpsert: [], toDelete: [], unchanged: 0 },
            { ...state, lastError: message },
            { now, pendingSince: null },
        );
    } catch {
        // Best effort only: the primary failure is reported in the outcome.
    }
}

async function loadPresentEventIds(db: EventDb): Promise<Set<string>> {
    const { results } = await db.prepare(SELECT_EVENT_IDS_SQL).all<{ id: string }>();
    const ids = new Set<string>();
    if (Array.isArray(results)) {
        for (const row of results) {
            if (row && typeof row.id === "string") ids.add(row.id);
        }
    }
    return ids;
}

/**
 * Tested seed core. No network and no Discord calls: the caller supplies the
 * merged inputs and the D1 binding.
 */
export async function seedEventStore(options: SeedOptions): Promise<SeedOutcome> {
    if (!options.audienceConfigured) {
        return refused("audience-unconfigured", AUDIENCE_UNCONFIGURED_DETAIL);
    }

    const nowMs = options.now.getTime();

    let store: { state: EventStoreState; events: CalendarEvent[] };
    try {
        store = await loadEventStore(options.db);
    } catch (error) {
        return refused("write-failed", `failed to load event store: ${errorDetail(error)}`);
    }

    const target = buildTarget(options);
    const existingById = new Map(store.events.map((event) => [event.id, event]));
    const toUpsert: CalendarEvent[] = [];
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;

    for (const event of target) {
        const current = existingById.get(event.id);
        if (current === undefined) {
            inserted += 1;
            toUpsert.push(event);
            continue;
        }
        if (canonicalEvent(current) !== storedCanonicalEvent(event, nowMs)) {
            updated += 1;
            toUpsert.push(event);
            continue;
        }
        unchanged += 1;
    }

    const counts = { targetCount: target.length, inserted, updated, unchanged };

    if (options.dryRun) {
        return {
            ok: true,
            ...counts,
            missingIds: [],
            seeded: store.state.seeded,
        };
    }

    if (toUpsert.length > 0) {
        try {
            await writeEventChunks(options.db, toUpsert, options.now);
        } catch (error) {
            const detail = errorDetail(error);
            await persistLastErrorBestEffort(options.db, store.state, `seed failed: ${detail}`, options.now);
            return {
                ok: false,
                reason: "write-failed",
                detail,
                ...counts,
                missingIds: [],
                seeded: store.state.seeded,
            };
        }
    }

    let presentIds: Set<string>;
    try {
        presentIds = await loadPresentEventIds(options.db);
    } catch (error) {
        const detail = errorDetail(error);
        await persistLastErrorBestEffort(options.db, store.state, `seed failed: ${detail}`, options.now);
        return {
            ok: false,
            reason: "write-failed",
            detail,
            ...counts,
            missingIds: [],
            seeded: store.state.seeded,
        };
    }

    const missingIds = target.filter((event) => !presentIds.has(event.id)).map((event) => event.id);
    if (missingIds.length > 0) {
        const detail = `seed incomplete: ${missingIds.length} missing`;
        await persistLastErrorBestEffort(options.db, store.state, detail, options.now);
        return {
            ok: false,
            reason: "incomplete",
            detail,
            ...counts,
            missingIds,
            seeded: store.state.seeded,
            remedy: SEED_REMEDY,
        };
    }

    const completedState: EventStoreState = {
        ...store.state,
        seeded: true,
        seededAt: nowMs,
        fetchedAt: nowMs,
        auditWatermark: options.auditWatermark ?? store.state.auditWatermark,
        lastReconcile: nowMs,
        lastError: null,
        missingSince: {},
    };

    try {
        await applyEventDiff(options.db, { toUpsert: [], toDelete: [], unchanged: 0 }, completedState, {
            now: options.now,
            pendingSince: {},
        });
    } catch (error) {
        const detail = errorDetail(error);
        await persistLastErrorBestEffort(options.db, store.state, `seed failed: ${detail}`, options.now);
        return {
            ok: false,
            reason: "write-failed",
            detail,
            ...counts,
            missingIds: [],
            seeded: store.state.seeded,
        };
    }

    return {
        ok: true,
        ...counts,
        missingIds: [],
        seeded: true,
    };
}

/**
 * Orchestrate a seed from a Worker/operator env: validate bindings and
 * audience config, fetch live Discord events, read audit deletions
 * (best-effort), read the legacy KV history, then call `seedEventStore`.
 */
export async function runSeed(env: Env, options: RunSeedOptions = {}): Promise<SeedOutcome> {
    const db = env.EVENTS_DB;
    if (!db) {
        return refused("d1-unbound", "EVENTS_DB is not bound");
    }

    const config = audienceConfigFromEnv(env);
    if (!audienceIsConfigured(config)) {
        return refused("audience-unconfigured", AUDIENCE_UNCONFIGURED_DETAIL);
    }

    let raw: DiscordGuildScheduledEvent[];
    try {
        raw = await fetchDiscordEvents(env);
    } catch (error) {
        return refused("discord-unavailable", errorDetail(error));
    }
    const live = normalizeEvents(raw, { audienceConfig: config });

    const warnings: string[] = [];
    let deleted: { ids: Set<string>; watermark: string | null } | null = null;
    try {
        deleted = await fetchDeletedEventIds(env, null);
    } catch {
        deleted = null;
    }
    if (deleted === null) warnings.push(AUDIT_UNAVAILABLE_WARNING);

    const readLegacy = options.readLegacy ?? ((e: Env) => readLegacyEvents(e.GALLERY_KV));
    let legacyEvents: CalendarEvent[] | null;
    try {
        legacyEvents = await readLegacy(env);
    } catch (error) {
        const refusal = refused("legacy-kv-unreadable", errorDetail(error));
        return { ...refusal, warnings };
    }

    const now = options.now ?? new Date();
    const outcome = await seedEventStore({
        db,
        legacyEvents,
        live,
        deletedIds: deleted?.ids ?? new Set<string>(),
        now,
        retentionMs: parseRetentionMs(env),
        audienceConfigured: true,
        dryRun: options.dryRun,
        auditWatermark: deleted?.watermark,
    });
    return { ...outcome, warnings };
}

/** Plain ASCII multi-line seed report. Never includes event names or descriptions. */
export function formatSeedReport(outcome: SeedOutcome): string {
    const lines: string[] = [];
    lines.push(`ok: ${outcome.ok ? "true" : "false"}`);
    if (outcome.reason) lines.push(`reason: ${outcome.reason}`);
    if (outcome.detail) lines.push(`detail: ${outcome.detail}`);
    lines.push(`seeded: ${outcome.seeded ? "true" : "false"}`);
    lines.push(`targetCount: ${outcome.targetCount}`);
    lines.push(`inserted: ${outcome.inserted}`);
    lines.push(`updated: ${outcome.updated}`);
    lines.push(`unchanged: ${outcome.unchanged}`);
    if (outcome.missingIds.length === 0) {
        lines.push("missingIds: none");
    } else {
        lines.push(`missingIds: ${outcome.missingIds.length}`);
        for (const id of outcome.missingIds) lines.push(`  - ${id}`);
    }
    if (outcome.remedy) lines.push(`remedy: ${outcome.remedy}`);
    const warnings = outcome.warnings ?? [];
    if (warnings.length === 0) {
        lines.push("warnings: none");
    } else {
        lines.push("warnings:");
        for (const warning of warnings) lines.push(`  - ${warning}`);
    }
    return lines.join("\n");
}

/** Machine-readable JSON store status for the operator script. */
export function formatStatusReport(status: EventStoreStatus): string {
    return JSON.stringify(status, null, 2);
}

/** Plain ASCII multi-line store status summary. Never includes event data. */
export function formatStatusSummary(status: EventStoreStatus): string {
    const lines: string[] = [];
    lines.push(`seeded: ${status.seeded ? "true" : "false"}`);
    lines.push(`audienceConfigured: ${status.audienceConfigured ? "true" : "false"}`);
    lines.push(`eventCount: ${status.eventCount}`);
    lines.push(`fetchedAt: ${status.fetchedAt ?? "none"}`);
    lines.push(`lastReconcile: ${status.lastReconcile ?? "none"}`);
    lines.push(`lastError: ${status.lastError ?? "none"}`);
    lines.push(`auditWatermark: ${status.auditWatermark ?? "none"}`);
    lines.push(`pendingVanished: ${status.pendingVanished.length}`);
    for (const id of status.pendingVanished) lines.push(`  - ${id}`);
    if (status.warnings.length === 0) {
        lines.push("warnings: none");
    } else {
        lines.push("warnings:");
        for (const warning of status.warnings) lines.push(`  - ${warning}`);
    }
    return lines.join("\n");
}
