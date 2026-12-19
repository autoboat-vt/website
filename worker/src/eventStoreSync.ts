/**
 * Reading and reconciling the D1 event store against Discord.
 *
 * `refreshEventStore` is the shared read path behind `/events`,
 * `/officers/events`, `/calendar.ics`, and `/officers/calendar.ics`: a fresh
 * `fetched_at` serves stored events with a HIT and zero Discord calls or D1
 * writes; a stale read fetches Discord, applies best-effort audit deletions,
 * merges the result over the stored set, and schedules one persistence pass
 * through `ctx.waitUntil`.
 *
 * `reconcileEventStore` is the every-5-minutes cron job (2-59/5 * * * *): it pages the audit log from
 * the persisted watermark, applies the two-read vanished rule to upcoming
 * events Discord stopped reporting, and writes the merged set plus state in
 * one commit sequence.
 *
 * Safety rules (the same three the archive channel enforced):
 *
 * 1. Never write from a partial read. A failed Discord or audit read on the
 *    cron records `lastError` in the state row only; no event rows, watermark,
 *    `fetched_at`, `last_reconcile`, or pending rows change.
 * 2. Never treat the store as authoritative before it is seeded. While
 *    `store_state.seeded` is 0 the refresh serves merged live data without
 *    persisting, and the reconcile skips without writing.
 * 3. Never write while the audience config is invalid. An unconfigured
 *    officer channel classifies every event as public, so a write would
 *    permanently mislabel officer events.
 *
 * WARNING: `refreshEventStore` takes `ctx` so persistence runs through
 * `ctx.waitUntil` after the response can be served; the persist helper catches
 * and logs its own errors so a D1 write failure never changes the response.
 */

import { mergeArchive } from "./archive";
import { audienceConfigFromEnv, audienceIsConfigured } from "./audience";
import {
    applyEventDiff,
    diffEvents,
    type EventDb,
    type EventDiff,
    type EventStoreState,
    isEventStoreFresh,
    loadEventStore,
} from "./eventStore";
import { type CalendarEvent, normalizeEvents } from "./events";
import { fetchDeletedEventIds, fetchDiscordEvents } from "./routes/events";
import { type Env, parseRetentionMs, parseTtlSeconds } from "./routes/shared";

/** Thrown when the D1 binding is missing; routes map it to the existing 502 body. */
export class EventStoreUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EventStoreUnavailableError";
    }
}

/**
 * How long an upcoming event must stay missing before the store drops it.
 *
 * Deliberately longer than one cron interval so two DIFFERENT runs must agree.
 * The value is a floor, not a delay: the drop happens on the first reconcile
 * that does not see the event and is at least this far past the first missing
 * observation (with the 5-minute cron that is the third read; with the old
 * 15-minute cron it was the second).
 */
export const VANISH_CONFIRM_MS = 10 * 60 * 1000;

/**
 * Ids of upcoming events whose disappearance has been confirmed.
 *
 * An event qualifies when it is absent from `live`, present in `missingSince`
 * from an earlier run (`now - firstSeen >= VANISH_CONFIRM_MS`), and had not
 * started. Those three together make "the team deleted this before it happened"
 * the only explanation left.
 *
 * WARNING: Purely a function of the stored state and this run's live list. It
 * never mutates anything and never reads the clock beyond `now`, so the rule is
 * unit-testable and cannot be affected by the audit log being unavailable.
 */
export function confirmedVanished(
    stored: CalendarEvent[],
    live: CalendarEvent[],
    missingSince: Record<string, number> | null,
    now: Date,
): Set<string> {
    const liveIds = new Set(live.map((event) => event.id));
    const nowMs = now.getTime();
    const confirmed = new Set<string>();
    for (const event of stored) {
        if (liveIds.has(event.id)) continue;
        if (event.status === "canceled") continue;
        const startMs = new Date(event.start).getTime();
        // Only upcoming events: an ended one may legitimately have completed.
        if (Number.isNaN(startMs) || startMs <= nowMs) continue;
        const firstMissing = missingSince?.[event.id];
        if (typeof firstMissing !== "number") continue;
        if (nowMs - firstMissing >= VANISH_CONFIRM_MS) confirmed.add(event.id);
    }
    return confirmed;
}

/**
 * The next `missingSince` map: this run's absences, keeping original timestamps.
 *
 * Events that reappear are removed, so a transient blip does not accumulate
 * toward a drop later. Events that are dropped stop being tracked naturally,
 * because they are no longer in `stored`.
 */
export function nextMissingSince(
    stored: CalendarEvent[],
    live: CalendarEvent[],
    missingSince: Record<string, number> | null,
    now: Date,
): Record<string, number> {
    const liveIds = new Set(live.map((event) => event.id));
    const next: Record<string, number> = {};
    for (const event of stored) {
        if (liveIds.has(event.id)) continue;
        if (event.status === "canceled") continue;
        const startMs = new Date(event.start).getTime();
        if (Number.isNaN(startMs) || startMs <= now.getTime()) continue;
        // Keep the FIRST observation, which is what makes the window meaningful.
        next[event.id] = missingSince?.[event.id] ?? now.getTime();
    }
    return next;
}

/** Result of the shared event read path. */
export interface RefreshResult {
    events: CalendarEvent[];
    cache: "HIT" | "MISS";
    state: EventStoreState;
}

/**
 * Persist a stale refresh: diff the stored events against the merged set and
 * write the diff plus the updated `fetched_at` in one commit sequence.
 *
 * WARNING: Never throws. `ctx.waitUntil` receives this promise, and a D1 write
 * failure must not change the response or produce an unhandled rejection; it
 * is logged instead, and the unchanged `fetched_at` makes the next read retry.
 * Pending vanished rows are left untouched (`pendingSince: null`): the cron
 * reconcile owns that state.
 */
export async function persistRefresh(
    db: EventDb,
    stored: CalendarEvent[],
    merged: CalendarEvent[],
    state: EventStoreState,
    now: Date,
): Promise<void> {
    try {
        const diff = diffEvents(stored, merged);
        const nextState: EventStoreState = { ...state, fetchedAt: now.getTime() };
        await applyEventDiff(db, diff, nextState, { pendingSince: null, now });
    } catch (err) {
        const msg = err instanceof Error ? err.message : "unknown error";
        console.error(`event store refresh persist failed: ${msg}`);
    }
}

/**
 * Minimal request context `refreshEventStore` depends on.
 *
 * Persistence is scheduled through `waitUntil` only, so the function declares
 * just that one member rather than the full ambient `ExecutionContext`. Like
 * `EventDb` in `eventStore.ts` and `GalleryKv` in `gallerySync.ts`, this
 * documents exactly which context surface the module relies on and lets tests
 * pass a bare context object; a real `ExecutionContext` still satisfies it.
 */
export interface WaitUntilContext {
    waitUntil(promise: Promise<unknown>): void;
}

/**
 * Load the event set for the read routes, refreshing from Discord when the
 * stored `fetched_at` is stale.
 *
 * Throws on an unbound `EVENTS_DB`, a D1 query error, or a Discord fetch
 * failure; the route handlers catch and return the existing 502 response.
 */
export async function refreshEventStore(env: Env, ctx: WaitUntilContext, now: Date): Promise<RefreshResult> {
    const db = env.EVENTS_DB;
    if (!db) throw new EventStoreUnavailableError("EVENTS_DB is not bound");

    const { state, events } = await loadEventStore(db);
    const ttlMs = parseTtlSeconds(env) * 1000;
    if (isEventStoreFresh(state.fetchedAt, now, ttlMs)) {
        return { events, cache: "HIT", state };
    }

    const config = audienceConfigFromEnv(env);
    const raw = await fetchDiscordEvents(env);
    const live = normalizeEvents(raw, { audienceConfig: config });
    // Best-effort page-path behavior: an audit failure never fails the request
    // and this path never advances the persisted watermark or pending rows.
    const deletedIds = (await fetchDeletedEventIds(env, null))?.ids ?? new Set<string>();
    const merged = mergeArchive(events, live, now, parseRetentionMs(env), deletedIds);

    if (!audienceIsConfigured(config) || !state.seeded) {
        return { events: merged, cache: "MISS", state };
    }

    ctx.waitUntil(persistRefresh(db, events, merged, state, now));
    return { events: merged, cache: "MISS", state };
}

/** Outcome of one cron reconcile. `skipped` is a fixed reason; never event data. */
export type ReconcileOutcome =
    | { skipped: string; result: null }
    | {
          skipped: null;
          result: {
              upserted: number;
              deleted: number;
              unchanged: number;
              pendingVanished: number;
              warnings: string[];
          };
      };

/**
 * Persist only `last_error` on the singleton state row.
 *
 * Used when Discord or the audit log cannot be read: the failure is recorded
 * for operators, but no event rows, watermark, `fetched_at`, `last_reconcile`,
 * or pending-vanished rows change (safety rule 1).
 */
async function persistLastError(db: EventDb, state: EventStoreState, message: string, now: Date): Promise<void> {
    const diff: EventDiff = { toUpsert: [], toDelete: [], unchanged: 0 };
    const nextState: EventStoreState = { ...state, lastError: message };
    await applyEventDiff(db, diff, nextState, { now });
}

/**
 * Reconcile the D1 event store against Discord's live list and the audit log.
 *
 * Refuses to write anything until the store is seeded and the audience config
 * is valid. A failed Discord or audit read records `lastError` on the state
 * row only; only a complete read advances the watermark, `fetched_at`,
 * `last_reconcile`, pending vanished rows, and event rows.
 */
export async function reconcileEventStore(env: Env, now: Date): Promise<ReconcileOutcome> {
    const db = env.EVENTS_DB;
    if (!db) return { skipped: "EVENTS_DB is not bound", result: null };

    const { state, events } = await loadEventStore(db);
    if (!state.seeded) {
        return { skipped: "event store has not been seeded; run: cd worker && bun run events:seed", result: null };
    }

    const config = audienceConfigFromEnv(env);
    if (!audienceIsConfigured(config)) {
        return { skipped: "no officer channel configured, so events cannot be classified", result: null };
    }

    let live: CalendarEvent[];
    try {
        const raw = await fetchDiscordEvents(env);
        live = normalizeEvents(raw, { audienceConfig: config });
    } catch (err) {
        const detail = err instanceof Error ? err.message : "unknown error";
        const message = `discord events unavailable: ${detail}`;
        await persistLastError(db, state, message, now);
        return { skipped: message, result: null };
    }

    const deleted = await fetchDeletedEventIds(env, state.auditWatermark);
    if (deleted === null) {
        // The watermark, fetched_at, events, and pending rows stay exactly as
        // they were; only the error is recorded (safety rule 1).
        await persistLastError(db, state, "audit log unavailable", now);
        return { skipped: "audit log unavailable", result: null };
    }

    const vanished = confirmedVanished(events, live, state.missingSince, now);
    const nextMissing = nextMissingSince(events, live, state.missingSince, now);
    const desired = mergeArchive(events, live, now, parseRetentionMs(env), deleted.ids, vanished);
    const diff = diffEvents(events, desired);

    const nowMs = now.getTime();
    const nextState: EventStoreState = {
        ...state,
        fetchedAt: nowMs,
        lastReconcile: nowMs,
        auditWatermark: deleted.watermark ?? state.auditWatermark,
        lastError: null,
        missingSince: nextMissing,
    };
    await applyEventDiff(db, diff, nextState, { pendingSince: nextMissing, now });

    return {
        skipped: null,
        result: {
            upserted: diff.toUpsert.length,
            deleted: diff.toDelete.length,
            unchanged: diff.unchanged,
            pendingVanished: Object.keys(nextMissing).length,
            warnings: [],
        },
    };
}
