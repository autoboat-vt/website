# Implementation Spec - 001 D1 event store

Status: Draft (T-002 output, awaiting spec-review gate)
Feature folder: `specs/features/001-d1-event-store/`
Inputs: `specs/prd.md` (R1-R15), `specs/features/001-d1-event-store/stories.md` (S001-1..S001-10)
Decisions: `architecture/adr/001-use-cloudflare-d1-for-event-store.md` (Proposed) and `## Decisions` below
Task plan: `specs/features/001-d1-event-store/tasks.md`

## 1. Summary

Replace the Worker's Discord archive channel (authority) plus KV `events:v2` cache with a
single Cloudflare D1 database bound as `EVENTS_DB`. All event routes (`/events`,
`/officers/events`, `/calendar.ics`, `/officers/calendar.ics`), officer create/delete
(`/manage/events`, `/manage/events/{id}`), and the `*/15` cron reconcile read and write D1
only. The archive-channel modules, archive routes, legacy KV events cache, and the
`ArchiveRefresh` UI/client/CSS are removed. Existing history is moved once by a non-HTTP
operator script (`worker/scripts/event-store.mjs seed`) whose core logic is a tested
exported function. `EVENTS_KV` stays bound for gallery keys only.

No website route, SEO metadata, or consumer API shape changes beyond the removal of the
officer-calendar "Update archive" control.

## 2. Scope recap

In scope (from PRD):

- D1 binding placeholder, migration SQL, and operator setup docs.
- D1-backed event store: schema, read/write module, merge/retention parity, store state.
- Route rewiring, officer create/delete persistence, cron reconcile with persisted state.
- One-time seed from legacy KV `events:v2` + live Discord + guild audit log (action type 102),
  run by a documented operator command; idempotent, resumable, additive only.
- Removal of archive-channel modules, `/archive/health`, `/manage/archive/seed`,
  `/manage/archive/reconcile`, `ARCHIVE_CHANNEL_ID`, archive KV keys, `messageIds*` fields,
  `ArchiveRefresh` component, `reconcileArchive` client, `.calendar-archive-refresh*` CSS,
  archive tests, and stale docs/instructions.
- Docs/instructions sync and verification before a signoff-gated deploy.

Out of scope: website UI redesign, new event fields, new HTTP health/reconcile routes, D1
read replication, moving gallery/metrics data, OAuth/session/permission changes.

## 3. Architecture

```
website (browser)                       calendar clients (Google/Apple/Outlook)
    | GET .../events (public JSON)          | GET .../calendar.ics (public ICS)
    v                                       v
worker/ (Cloudflare Worker)
    | loadEventStore(env.EVENTS_DB)  -> 1 D1 batch: state + events + pending_vanished
    | fresh (now - fetched_at < CACHE_TTL_SECONDS) -> serve, X-Cache: HIT, 0 writes
    | stale -> Discord scheduled-events + audit-logs?action_type=102
    |          mergeArchive(stored, live, now, retention, deletedIds)
    |          diff upsert/delete -> db.batch (chunks) + store_state update
    v
Cloudflare D1 (EVENTS_DB, database "autoboat-events")
    tables: events, store_state, pending_vanished

cron */15 -> reconcileEventStore(env): live + paged audit from persisted watermark,
             confirmedVanished two-read rule, diff write + state, concise log line
operator  -> worker/scripts/event-store.mjs seed|status (Node + wrangler getPlatformProxy
             remote bindings to production EVENTS_DB and EVENTS_KV)

gallery KV (EVENTS_KV) stays bound for gallery:manifest:v1, hidden list, order keys only.
```

Modules after this change (worker/src):

| Module | Role |
|---|---|
| `eventStore.ts` | New. Structural `EventDb` interfaces, row <-> `CalendarEvent` mapping, canonical event serialization, SQL constants, diff, load/apply/upsert/delete, store state, status loader. No ambient Cloudflare types (importable from root tests and root `tsc`). |
| `eventStoreSync.ts` | New. `refreshEventStore` (shared loader), `reconcileEventStore` (cron), `loadEvents` support helpers, store status composition. Imports `events.ts`, `audience.ts`, `audit.ts`, `archive.ts`, `eventStore.ts`. |
| `eventSeed.ts` | New. `seedEventStore` (tested core), `runSeed` (fetches Discord + audit + legacy KV via injected reader), seed report formatting. The ONLY module that reads legacy KV key `events:v2`. |
| `archive.ts` | Trimmed to pure merge rules: `KEEP_FOREVER_MS`, `MAX_ARCHIVED_EVENTS`, `eventStartMs`, `mergeArchive`, plus `VANISH_CONFIRM_MS`, `confirmedVanished`, `nextMissingSince` moved here from deleted `archiveSync.ts`. |
| `routes/events.ts` | Rewired: `fetchDiscordEvents`, `fetchDeletedEventIds` stay; `loadEvents` uses D1 via `eventStoreSync.ts`; `writeEventsCache` and KV/archive code removed. |
| `routes/manage.ts` | Create/delete persist through `upsertEvent`/`deleteEvent` under the seeded + configured gate. |
| `routes/shared.ts` | `Env` gains `EVENTS_DB: D1Database`, loses `ARCHIVE_CHANNEL_ID`; KV event constants and `kvPutOptions` removed. |
| `index.ts` | Route table drops archive entries; `*/15` cron calls `reconcileEventStore`. |

Deleted modules: `archiveChannel.ts`, `archiveDiscord.ts`, `archiveSync.ts`, `routes/archive.ts`.

## 4. Configuration and binding (R1)

`worker/wrangler.jsonc`:

```jsonc
"d1_databases": [
    {
        "binding": "EVENTS_DB",
        "database_name": "autoboat-events",
        "database_id": "REPLACE_ME_D1_DATABASE_ID",
        "migrations_dir": "migrations",
        "remote": true
    }
]
```

Rules:

- Binding name is `EVENTS_DB`; database name is `autoboat-events`; migration directory is
  `worker/migrations` (path relative to the wrangler config directory).
- `database_id` is the clearly marked placeholder `REPLACE_ME_D1_DATABASE_ID`. An unreplaced
  placeholder must fail deploy rather than silently bind a real database. `worker/README.md`
  says to paste the id printed by `wrangler d1 create autoboat-events`.
- `preview_database_id` is omitted (optional; add only if a separate preview database is
  created). Local dev uses `wrangler d1 migrations apply autoboat-events --local` against the
  local persisted D1.
- `remote: true` matches the KV/R2 convention in this file and lets `getPlatformProxy` (the
  operator script) reach the production database.
- Remove the `ARCHIVE_CHANNEL_ID` var and its comment block. Update the `CACHE_TTL_SECONDS`
  comment: the TTL still governs Discord refetch cadence, `Cache-Control`, and the `.ics`
  refresh interval, and remains 180 s (still the recommended floor), but it no longer drives
  a KV write budget for events.
- Keep `kv_namespaces` `EVENTS_KV` (real id, preview placeholder, `remote: true`). Its
  comment becomes: bound for gallery keys only (`gallery:manifest:v1`, hidden list, order);
  the legacy `events:v2` value is read only by the one-time seed and can be deleted after
  verification.
- Keep both cron triggers: `*/5 * * * *` (gallery, unchanged) and `*/15 * * * *` (event store
  reconcile, now D1). Comments updated: the 15-minute job no longer writes KV; it writes D1
  state + changed event rows.
- No secrets in `wrangler.jsonc` or migrations.

`worker/src/routes/shared.ts` `Env`:

- Add `EVENTS_DB: D1Database;`.
- Remove `ARCHIVE_CHANNEL_ID?: string;`.
- Remove `ARCHIVE_STATUS_KV_KEY`, `EVENTS_KV_KEY`, `KV_MAX_TTL_SECONDS`, `kvPutOptions`.
- Keep `EVENTS_KV: KVNamespace;` (gallery), update its doc comment.
- Keep `parseTtlSeconds`, `parseRetentionMs` (still uses `KEEP_FOREVER_MS`).
- The legacy key string `"events:v2"` exists only as `LEGACY_EVENTS_KV_KEY` in
  `worker/src/eventSeed.ts` with a comment that it is seed-only.

Config test (`src/test/worker/eventStoreConfig.test.ts`): assert `d1_databases` declares
binding `EVENTS_DB`, `database_name` `autoboat-events`, `database_id` contains `REPLACE_ME`,
`migrations_dir` is `migrations`, `worker/migrations` contains at least one `.sql` file,
`ARCHIVE_CHANNEL_ID` no longer appears in `wrangler.jsonc`, and `EVENTS_KV` remains bound.
Extend `readBindingSuffixIdentifiers` in `src/test/worker/galleryConfig.test.ts` to match
`_DB` as well as `_BUCKET`/`_KV` so the existing drift test covers `env.EVENTS_DB`.

## 5. D1 schema and migration (R1, R3, R10)

File: `worker/migrations/0000_create_event_store.sql` (wrangler numbers migrations from
`0000_`; create future migrations with `wrangler d1 migrations create autoboat-events <name>`).

```sql
-- Event rows: one row per Discord guild scheduled event id.
-- Text columns hold the exact CalendarEvent string values; *_ms columns exist for
-- ordering/indexing and are derived from the text values.
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    start_time TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_time TEXT,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'active', 'completed', 'canceled')),
    location TEXT,
    user_count INTEGER,
    is_recurring INTEGER NOT NULL CHECK (is_recurring IN (0, 1)),
    image TEXT,
    recurrence_rule TEXT,
    series_start TEXT,
    cancelled_dates TEXT NOT NULL DEFAULT '[]',
    stop_on TEXT,
    channel_id TEXT,
    audience TEXT NOT NULL CHECK (audience IN ('public', 'officer')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_start_ms ON events (start_ms);
CREATE INDEX IF NOT EXISTS idx_events_audience ON events (audience);

-- Singleton row (id = 1) holding store-level state.
CREATE TABLE IF NOT EXISTS store_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seeded INTEGER NOT NULL DEFAULT 0 CHECK (seeded IN (0, 1)),
    seeded_at INTEGER,
    fetched_at INTEGER,
    audit_watermark TEXT,
    last_reconcile INTEGER,
    last_error TEXT,
    updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO store_state (id, seeded, updated_at) VALUES (1, 0, 0);

-- Upcoming events absent from Discord on the last read, awaiting a confirming read.
CREATE TABLE IF NOT EXISTS pending_vanished (
    event_id TEXT PRIMARY KEY,
    missing_since INTEGER NOT NULL
);
```

Column mapping (`CalendarEvent` in `worker/src/events.ts` -> row):

| CalendarEvent field | Column | Type | Notes |
|---|---|---|---|
| `id` | `id` | TEXT PK | Discord snowflake or fixture id |
| `name` | `name` | TEXT NOT NULL | |
| `description` | `description` | TEXT NULL | null preserved |
| `start` | `start_time` | TEXT NOT NULL | exact ISO string preserved |
| (derived) | `start_ms` | INTEGER NOT NULL | `Date.parse(start)`; rows only written from merged output, which drops NaN dates |
| `end` | `end_time` | TEXT NULL | null preserved |
| `status` | `status` | TEXT NOT NULL | CHECK one of the four literals |
| `location` | `location` | TEXT NULL | |
| `userCount` | `user_count` | INTEGER NULL | |
| `isRecurring` | `is_recurring` | INTEGER NOT NULL | 0/1 |
| `image` | `image` | TEXT NULL | |
| `recurrenceRule` | `recurrence_rule` | TEXT NULL | |
| `seriesStart` (optional) | `series_start` | TEXT NULL | NULL -> property omitted on read |
| `cancelledDates` | `cancelled_dates` | TEXT NOT NULL | JSON array of strings; read validates array-of-strings else `[]` |
| `stopOn` (optional) | `stop_on` | TEXT NULL | NULL -> property omitted on read; explicit `stopOn: null` normalizes to absent (see Decisions) |
| `channelId` | `channel_id` | TEXT NULL | |
| `audience` | `audience` | TEXT NOT NULL | `public` or `officer` |
| (metadata) | `created_at`, `updated_at` | INTEGER NOT NULL | epoch ms; `created_at` kept on upsert conflict |

Store state mapping:

| Field | Where | Notes |
|---|---|---|
| seeded marker | `store_state.seeded` (0/1) + `seeded_at` | Set only after a complete seed (verified every target id present) |
| `fetchedAt` | `store_state.fetched_at` | Epoch ms of the last persisted refresh; NULL when never refreshed. Freshness = `fetched_at > 0 && now - fetched_at < CACHE_TTL_SECONDS * 1000` |
| `auditWatermark` | `store_state.audit_watermark` | Newest consumed audit-log snowflake; NULL = none yet |
| `lastReconcile` | `store_state.last_reconcile` | Epoch ms of the last completed reconcile or seed |
| `lastError` | `store_state.last_error` | De-identified message (never event data or secrets) |
| pending vanished | `pending_vanished(event_id, missing_since)` | row per absent upcoming event; replaces JSON map |

Retention and ceiling:

- Retention stays in `mergeArchive` (pure TS): unbounded by default, opt-in `RETENTION_DAYS`,
  malformed dropped, status rewrite to `completed`, audit deletions, confirmed-vanished
  upcoming deletions, `MAX_ARCHIVED_EVENTS = 2000` safety ceiling, sorted by start then id.
- D1 stores exactly the merged result. `mergeArchive` output remains the single source of
  retention truth; no SQL-side retention deletes. When the ceiling or retention prunes rows,
  the diff deletes those ids from `events` (and from `pending_vanished`).
- No writer deletes or truncates during seed.

Indexes: `idx_events_start_ms` supports `ORDER BY start_ms, id`; `idx_events_audience` is a
low-cost filter index kept for future diagnostics and because reads select all events (the
full set feeds both audiences and filters in memory, as before).

Parameterization: every statement uses `?` placeholders bound via `.bind(...)`. No event
field, id, or error text is ever interpolated into SQL. Bound parameters per statement stay
well under D1's 100-parameter limit (19 for the event upsert). D1 `batch()` statement count
is chunked (see `EVENT_WRITE_CHUNK = 500`) so no single batch approaches platform limits;
each batch runs as one SQLite transaction and counts as one query against the per-invocation
query limit.

## 6. Store module (`worker/src/eventStore.ts`) (R2, R3, R9)

Structural binding interfaces (same pattern as `GalleryKv`/`GalleryBucket` in
`gallerySync.ts` so the module imports cleanly from root `tsc` and Jest without
`@cloudflare/workers-types`; `D1Database` is structurally assignable to `EventDb`,
verified):

```ts
export interface EventDbStatement {
    bind(...values: unknown[]): EventDbStatement;
    first<T = unknown>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    run<T = Record<string, unknown>>(): Promise<unknown>;
}
export interface EventDb {
    prepare(query: string): EventDbStatement;
    batch(statements: EventDbStatement[]): Promise<unknown>;
}
```

Constants and pure functions:

- `EVENT_WRITE_CHUNK = 500`.
- `eventToRow(event: CalendarEvent, nowMs: number, createdAtMs?: number)` -> row object with
  snake_case keys; `startMs = new Date(event.start).getTime()`; `isRecurring` 0/1;
  `cancelledDates` JSON stringified (`event.cancelledDates ?? []`).
- `eventFromRow(row: EventRow): CalendarEvent` -> maps back; omits `seriesStart`/`stopOn`
  keys when SQL NULL; parses `cancelledDates` with a guard; coerces `isRecurring` to boolean.
- `canonicalEvent(event: CalendarEvent): string` -> key-sorted JSON (replacement for
  `canonicalRecord` in the deleted `archiveChannel.ts`; drop undefined keys, sort keys
  recursively). Used for change detection, not hashing.
- `diffEvents(existing, desired): { toUpsert: CalendarEvent[]; toDelete: string[]; unchanged: number }`
  - compare by id + canonicalEvent; fresh/new -> upsert; existing ids absent from desired ->
    delete; equal -> unchanged.
- `isEventStoreFresh(fetchedAt: number | null, now: Date, ttlMs: number): boolean`.
- `parseStoreStateRow(row | null, pendingRows): EventStoreState` and
  `DEFAULT_STORE_STATE`.

SQL constants (all parameterized; full statements live in the module header):

- `SELECT_STATE_SQL`: `SELECT seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error FROM store_state WHERE id = 1`
- `SELECT_EVENTS_SQL`: select all mapped columns `FROM events ORDER BY start_ms ASC, id ASC`
- `SELECT_PENDING_SQL`: `SELECT event_id, missing_since FROM pending_vanished ORDER BY event_id ASC`
- `SELECT_EVENT_IDS_SQL`: `SELECT id FROM events`
- `UPSERT_EVENT_SQL`: `INSERT INTO events (id, name, description, start_time, start_ms, end_time, status, location, user_count, is_recurring, image, recurrence_rule, series_start, cancelled_dates, stop_on, channel_id, audience, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, start_time = excluded.start_time, start_ms = excluded.start_ms, end_time = excluded.end_time, status = excluded.status, location = excluded.location, user_count = excluded.user_count, is_recurring = excluded.is_recurring, image = excluded.image, recurrence_rule = excluded.recurrence_rule, series_start = excluded.series_start, cancelled_dates = excluded.cancelled_dates, stop_on = excluded.stop_on, channel_id = excluded.channel_id, audience = excluded.audience, updated_at = excluded.updated_at`
- `DELETE_EVENT_SQL`: `DELETE FROM events WHERE id = ?`
- `UPSERT_STATE_SQL`: `INSERT INTO store_state (id, seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seeded = excluded.seeded, seeded_at = excluded.seeded_at, fetched_at = excluded.fetched_at, audit_watermark = excluded.audit_watermark, last_reconcile = excluded.last_reconcile, last_error = excluded.last_error, updated_at = excluded.updated_at`
- `DELETE_PENDING_SQL`: `DELETE FROM pending_vanished`
- `DELETE_PENDING_ONE_SQL`: `DELETE FROM pending_vanished WHERE event_id = ?`
- `INSERT_PENDING_SQL`: `INSERT INTO pending_vanished (event_id, missing_since) VALUES (?, ?)`

State shape:

```ts
export interface EventStoreState {
    seeded: boolean;
    seededAt: number | null;
    fetchedAt: number | null;
    auditWatermark: string | null;
    lastReconcile: number | null;
    lastError: string | null;
    missingSince: Record<string, number>;
}
```

IO functions (take `db: EventDb`):

- `loadEventStore(db): Promise<{ state: EventStoreState; events: CalendarEvent[] }>` - one
  `db.batch([stateStmt, eventsStmt, pendingStmt])`, returns results in order. One D1 API
  call (counts as one query) and zero writes. Throws on query error.
- `loadEvents(db): Promise<CalendarEvent[]>` - convenience single select (used by seed).
- `loadStoreState(db): Promise<EventStoreState>` - state + pending rows (single batch of 2).
- `applyEventDiff(db, diff, stateUpdate: EventStoreState, options: { pendingSince?: Record<string, number> | null; now: Date; selectForVerify?: boolean }): Promise<void>`
  - writes `diff.toUpsert` (upsert per event) and `diff.toDelete` (event delete + pending
    delete) in batches of at most `EVENT_WRITE_CHUNK` statements;
  - then one final batch: pending rows replacement (if `pendingSince` provided: delete all
    + insert each entry) and `UPSERT_STATE_SQL` for `stateUpdate`.
  - `updated_at` = `now.getTime()`; `created_at` comes from existing row? `eventToRow` gets
    `nowMs`; on conflict `created_at` is not updated so the stored value survives; for new
    rows `created_at = nowMs`. (Callers pass `nowMs` only; no extra read.)
  - The final state batch is the commit marker: `fetched_at`/`last_reconcile` only advance
    after every event chunk succeeded. A mid-way failure leaves `fetched_at` stale, so the
    next stale read retries idempotent upserts/deletes.
- `upsertEvent(db, event, now): Promise<void>` - one `UPSERT_EVENT_SQL` run; does not touch
  `store_state`.
- `deleteEvent(db, id, now): Promise<void>` - batch of `DELETE_EVENT_SQL` and
  `DELETE_PENDING_ONE_SQL`; does not touch `store_state` (freshness is not extended).
- `getEventStoreStatus(db, options: { audienceConfigured: boolean }): Promise<EventStoreStatus>`

```ts
export interface EventStoreStatus {
    seeded: boolean;
    audienceConfigured: boolean;
    eventCount: number;
    fetchedAt: string | null;      // ISO or null
    lastReconcile: string | null;  // ISO or null
    lastError: string | null;
    auditWatermark: string | null;
    pendingVanished: string[];
    warnings: string[];
}
```

`getEventStoreStatus` loads state + `SELECT COUNT(*)` + pending ids (one batch). Warnings
are remedy sentences, never event data: unseeded -> "Event store is not seeded. Run: cd
worker && bun run events:seed"; audience unconfigured -> "No officer channel is configured,
so events cannot be classified and the store will not be written"; D1 missing is handled by
the caller (the function requires `db`).

## 7. Sync, reconcile, and seed modules

### 7.1 `worker/src/eventStoreSync.ts`

`refreshEventStore(env, now)` (used by `loadEvents` in `routes/events.ts`):

1. `db = env.EVENTS_DB`; if missing -> throw `EventStoreUnavailableError("EVENTS_DB is not bound")`.
2. `{ state, events } = await loadEventStore(db)` (throws on D1 error).
3. `ttlMs = parseTtlSeconds(env) * 1000`; if `isEventStoreFresh(state.fetchedAt, now, ttlMs)`
   -> return `{ events, cache: "HIT", state }`. Zero Discord calls, zero D1 writes.
4. Fetch live Discord scheduled events (`fetchDiscordEvents`), normalize with
   `audienceConfigFromEnv(env)`. Fetch failure throws -> caller returns 502.
5. `deletedIds = (await fetchDeletedEventIds(env, null))?.ids ?? new Set()` (best-effort,
   unchanged page-path behavior; audit failure never fails the request).
6. `merged = mergeArchive(events, live, now, parseRetentionMs(env), deletedIds)` (page path
   does not apply confirmed-vanished; that stays cron-only, as today).
7. If `!audienceIsConfigured(config)` or `!state.seeded`: return `{ events: merged, cache:
   "MISS", state }` WITHOUT persisting anything (safety rules 2 and 3).
8. Otherwise schedule persistence with `ctx.waitUntil(persistRefresh(...))`:
   diff `events` vs `merged`; `nextState = { ...state, fetchedAt: now.getTime() }` (seeded,
   seededAt, auditWatermark, lastReconcile, missingSince preserved); `applyEventDiff` with
   `pendingSince: null` (pending untouched). Errors caught and logged:
   `console.error("event store refresh persist failed: " + msg)` - the in-memory merged set
   is still returned.
9. Return `{ events: merged, cache: "MISS", state }`.

Throws (D1 unbound/query error, Discord fetch error) propagate to `handleGetEvents` /
`handleGetIcs` which already catch and return `upstreamUnavailable(env)` (502, body
`{"error":"discord upstream unavailable"}`, `Cache-Control: no-store`). Log the error message
only (`console.error("event store unavailable: " + msg)`); no tokens, event names, or
descriptions.

`reconcileEventStore(env, now)` (cron `*/15`):

Outcome type:

```ts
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
```

Steps:

1. `db = env.EVENTS_DB`; missing -> `{ skipped: "EVENTS_DB is not bound", result: null }`.
2. Load state + events. `!state.seeded` -> skip `"event store has not been seeded; run: cd
   worker && bun run events:seed"`; no write.
3. `config = audienceConfigFromEnv(env)`; `!audienceIsConfigured(config)` -> skip `"no
   officer channel configured, so events cannot be classified"`; no write.
4. Fetch live Discord events; on failure persist `lastError = "discord events unavailable:
   <detail>"` (state row only) and return skip `"discord events unavailable: <detail>"`.
5. Fetch audit deletions paged from `state.auditWatermark`. If the audit read fails
   (`fetchDeletedEventIds` returns null): persist `lastError = "audit log unavailable"` (state
   row only, `auditWatermark`, `fetchedAt`, events untouched), return skip `"audit log
   unavailable"`.
6. `vanished = confirmedVanished(events, live, state.missingSince, now)`;
   `nextMissing = nextMissingSince(events, live, state.missingSince, now)`;
   `desired = mergeArchive(events, live, now, retentionMs, deletedIds, vanished)`.
7. Diff; persist chunks + final state batch: `fetchedAt = now.getTime()`, `lastReconcile =
   now.getTime()`, `auditWatermark = deleted.watermark ?? state.auditWatermark`, `lastError =
   null`, pending rows replaced by `nextMissing`; seeded/seededAt preserved.
8. Return counts. A no-op reconcile (no event changes) still updates the single state row
   (fetchedAt, lastReconcile, watermark, pending) and performs no event upserts/deletes.

Cron logging in `index.ts` (`*/15` job): `event store: reconcile ok, <N> upserted, <N>
deleted, <N> unchanged, <N> pending vanished`; `event store: skipped (<reason>)`; `event
store failed: <message>`. Counts and fixed reasons only. The `*/5` gallery job is untouched
and both jobs stay independently guarded (`cron !== "*/15 * * * *"` / `cron !== "*/5 * * *
*"`, as today). With no cron value both run.

### 7.2 `worker/src/eventSeed.ts` (R5, R6)

Constants: `LEGACY_EVENTS_KV_KEY = "events:v2"` (seed-only), `SEED_REMEDY = "Re-run the
seed: it adds only missing events, so a partial run is repaired by running it again."`.

`parseLegacyEvents(value: unknown): CalendarEvent[] | null` (pure): accepts the legacy KV
shape `{ fetchedAt, events: [...] }` and the pre-retention bare array; returns null for
anything unrecognizable; does not drop malformed entries (mergeArchive does).

`readLegacyEvents(kv: { get(key: string, options?: { type: "json" }): Promise<unknown> }):
Promise<CalendarEvent[] | null>` - reads `LEGACY_EVENTS_KV_KEY` as json; a thrown KV error
is rethrown (seed refuses; it must not silently skip potential history); an absent key
returns null.

`seedEventStore(options)` - the tested core, no network:

```ts
export interface SeedOptions {
    db: EventDb;
    legacyEvents: CalendarEvent[] | null;
    live: CalendarEvent[];          // normalized live Discord events, complete
    deletedIds: ReadonlySet<string>;
    now: Date;
    retentionMs: number;
    audienceConfigured: boolean;
    dryRun?: boolean;
}
export interface SeedOutcome {
    ok: boolean;
    reason?: "audience-unconfigured" | "write-failed" | "incomplete";
    detail?: string;
    targetCount: number;
    inserted: number;
    updated: number;
    unchanged: number;
    missingIds: string[];
    seeded: boolean;
    remedy?: string;
}
```

Rules:

- `audienceConfigured === false` -> `{ ok: false, reason: "audience-unconfigured", ... }`,
  zero D1 writes.
- `target = mergeArchive(legacyEvents ?? [], live, now, retentionMs, deletedIds)` (union by
  id, fresh wins, duplicates collapsed, malformed dropped, retention/ceiling applied).
- Load existing events. `toUpsert` = target rows absent from existing or canonically
  different; `inserted`/`updated`/`unchanged` counts computed from that. Existing rows NOT
  in target are never deleted or truncated (additive only).
- `dryRun` returns the counts without writing.
- Write `toUpsert` in chunks (no deletes). On write error -> persist `lastError = "seed
  failed: <detail>"` best-effort, return `{ ok: false, reason: "write-failed", ... }`.
- Verify: `SELECT id FROM events`; `missingIds = target ids not present`. If non-empty ->
  persist `lastError = "seed incomplete: N missing"`, leave `seeded` unchanged (do not set),
  return `{ ok: false, reason: "incomplete", missingIds, remedy: SEED_REMEDY }`.
- Complete: final batch sets `seeded = 1`, `seededAt = now`, `fetchedAt = now`,
  `lastReconcile = now`, `lastError = null`, `auditWatermark = deletedIds watermark passed by
  caller ?? existing.auditWatermark`, clears `pending_vanished`. Return `ok: true, seeded:
  true`.
- Idempotent/resumable: a rerun diffs against current rows and writes only missing/changed
  events (normally zero) plus the state row.

`runSeed(env, options?: { dryRun?: boolean; readLegacy?: (env) => Promise<CalendarEvent[] |
null> })` - orchestration used by the script and tests:

1. `db = env.EVENTS_DB`; missing -> `{ ok: false, reason: "d1-unbound", detail: "EVENTS_DB is
   not bound" }`.
2. `config = audienceConfigFromEnv(env)`; not configured -> refusal (same as above, clear
   message naming `OFFICERS_CHANNEL_ID`).
3. Fetch live Discord events; on failure -> `{ ok: false, reason: "discord-unavailable",
   detail: <message> }` with zero D1 writes (never write from a partial read).
   Normalize with `config`.
4. Audit: `fetchDeletedEventIds(env, null)`; on failure use empty set and add a warning
   ("audit log unavailable; deletions known to the audit log will be applied by the next
   reconcile"); on success pass ids + watermark.
5. Legacy: `(options?.readLegacy ?? ((e) => readLegacyEvents(e.EVENTS_KV)))(env)`; a KV read
   error -> `{ ok: false, reason: "legacy-kv-unreadable", detail: <message> }` with zero D1
   writes.
6. Call `seedEventStore` and return its outcome plus warnings.

`formatSeedReport(outcome): string` - plain ASCII multi-line summary with counts, target
total, missing ids (ids are opaque snowflakes, acceptable on stderr/stdout), remedy;
`formatStatusReport(status): string` - JSON for machine output; `formatStatusSummary` text.
Neither prints event names, descriptions, tokens, or secrets.

## 8. Route integration and contracts (R4, R8, R9, R14)

### 8.1 Event routes (`worker/src/routes/events.ts`)

- `loadEvents(env, ctx, now, configured)` delegates to `refreshEventStore` (passes `ctx` for
  `waitUntil` persistence). It no longer reads or writes `EVENTS_KV`, never touches an archive
  channel, and never references `EVENTS_KV_KEY`/`ARCHIVE_SEEDED_KEY`.
- `handleGetEvents` / `handleGetIcs` keep their response construction byte-for-byte: JSON
  body, `.ics` body, statuses 200/502, `X-Cache: HIT|MISS`, `X-Audience`,
  `X-Audience-Configured`, `Cache-Control: public, max-age=<TTL>`, `Content-Disposition`,
  `Content-Type`, CORS, trailing-slash normalization, `?channels=` filtering. Only the catch
  block adds a `console.error` with the error message.
- When `configured` is false the existing behavior is preserved: merged events are computed
  but never persisted, and the route returns `[]` with `X-Audience-Configured: false`.
- `fetchDiscordEvents` and `fetchDeletedEventIds` stay exported (now used by
  `eventStoreSync.ts`, `eventSeed.ts`, and tests).

### 8.2 Officer create/delete (`worker/src/routes/manage.ts`)

- `POST /manage/events`: unchanged auth, validation, Discord call, status codes, and `201
  { event, officerOnly }`. After a successful Discord create, a `ctx.waitUntil` task writes
  the normalized event with `upsertEvent(db, normalized, new Date())` only when `EVENTS_DB`
  is bound, `audienceIsConfigured(config)` is true, and `loadStoreState(db).seeded` is true.
  Otherwise it logs one line (`event create: store write skipped (<reason>)`). Any D1 error
  is caught and logged (`event create: store write failed: <msg>`) and never changes the
  response. Does not update `store_state.fetched_at` (reads always read the events table, so
  the event is visible on the next read; freshness is not silently extended).
- `DELETE /manage/events/{id}`: unchanged auth, Discord delete, error mapping, `200
  { deleted: id }`. After a successful Discord delete, `ctx.waitUntil` calls `deleteEvent(db,
  id, now)` under the same bound + configured + seeded gate; D1 errors are logged and never
  change the response. `store_state` is not updated.
- A delete is also remembered by the audit log, so a later reconcile drops the id even if
  the immediate D1 delete failed (R8).

### 8.3 Removed routes

`GET /archive/health`, `POST /manage/archive/seed`, and `POST /manage/archive/reconcile` are
removed from `ROUTES`, `RouteEntry`, dispatch, and `isManagement` (remove
`archive-health` from the public-route exclusion test). Requests to those paths fall through
to `{ error: "not found" }` 404, like any unknown path. No HTTP health or reconcile
replacement exists.

### 8.4 Compatibility notes

| Surface | Compatibility |
|---|---|
| `GET /events`, `GET /officers/events` | Same normalized `CalendarEvent[]`, same sort (start ascending), same `X-Cache`, `X-Audience`, `X-Audience-Configured`, `Cache-Control`, CORS, `?channels=` |
| `GET /calendar.ics`, `GET /officers/calendar.ics` | Same ICS bytes, refresh interval = TTL, `Content-Disposition` unchanged |
| `GET /audiences` | Unchanged (live channel diagnostics, never cached) |
| `POST /manage/events`, `DELETE /manage/events/{id}` | Same auth, validation, responses, status codes |
| `/manage/auth/*`, `/manage/session` | Unchanged |
| `/manage/gallery*`, `/gallery*` | Unchanged; `EVENTS_KV` still bound for gallery keys |
| `/telemetry/metrics` | Unchanged |
| `/archive/health`, `/manage/archive/*` | Now 404 |
| Unbound/missing `EVENTS_DB` or D1 query error on event routes | `502 {"error":"discord upstream unavailable"}`, `Cache-Control: no-store` - never an empty 200 list, never a store write |
| Unbound/missing `EVENTS_DB` on manage routes | Discord operation still succeeds; store patch skipped and logged |
| `X-Cache` | `HIT` when `fetched_at` is fresh; `MISS` otherwise, including unseeded reads (never persisted) |

Fresh-hit invariant: a HIT performs one D1 `batch` of three SELECTs, zero D1 writes, zero
Discord calls, zero KV calls. A stale MISS performs one Discord scheduled-events GET, one
best-effort audit-log read, and at most one write sequence (`ceil(diff/500)` chunk batches
plus one state batch) scheduled through `ctx.waitUntil`.

## 9. Operator entry point (`worker/scripts/event-store.mjs`) (R6, R7)

One Node ESM script with two subcommands:

```
cd worker
bun run events:seed            # seed production D1 from legacy KV + live Discord + audit log
bun run events:seed -- --dry-run
bun run events:seed -- --local # local persisted D1 (wrangler dev state), no remote bindings
bun run events:status          # JSON store status, no event data
```

`worker/package.json` scripts:

```json
"events:seed": "node --import tsx scripts/event-store.mjs seed",
"events:status": "node --import tsx scripts/event-store.mjs status"
```

How it reaches production bindings:

- Uses `getPlatformProxy({ configPath: <worker/wrangler.jsonc>, persist: false, remoteBindings:
  !local })` from the installed `wrangler` package (worker devDependency, 4.152.0). Both
  `EVENTS_DB` and `EVENTS_KV` are declared `remote: true`, so the proxy starts a remote proxy
  session and `env.EVENTS_DB` / `env.EVENTS_KV` proxy the PRODUCTION database and the
  PRODUCTION KV namespace. This is what lets the local script read the remote legacy
  `events:v2` key directly, with no manual `wrangler kv key get` piping.
- Must run under Node, not Bun: wrangler's remote bindings proxy refuses Bun (`Remote
  bindings can't work under Bun`). `node --import tsx` resolves `tsx` from the root
  `node_modules` (root devDependency `tsx` is installed by the root `bun install`); this was
  verified from `worker/`.
- Requires `wrangler login` once, and a real (non-placeholder) `database_id` in
  `wrangler.jsonc`. Requires `wrangler d1 migrations apply autoboat-events --remote` to
  have run first.
- `--local` passes `remoteBindings: false` and uses local persisted state; run `wrangler d1
  migrations apply autoboat-events --local` first. Local KV then reads local persisted KV
  (no legacy key unless seeded locally).

Configuration resolution: script takes the bound `env` from the proxy (vars such as
`DISCORD_GUILD_ID`, `OFFICERS_CHANNEL_ID`, `CACHE_TTL_SECONDS`, `RETENTION_DAYS` come from
`wrangler.jsonc`), resolves `DISCORD_BOT_TOKEN` from `process.env.DISCORD_BOT_TOKEN` first,
then `worker/.dev.vars` (same helper pattern as `scripts/channel-audit.mjs`), never logging
it. It builds the `Env` object passed to `runSeed` / `getEventStoreStatus` and calls
`dispose()` in a `finally`.

Behavior:

- `seed`: calls `runSeed(env, { dryRun })`. Prints `formatSeedReport(outcome)`; exit 0 only
  when `outcome.ok` is true, exit 1 otherwise (refusals, incomplete seed with missing ids and
  remedy, write failure). Prints no event names or descriptions.
- `status`: calls `getEventStoreStatus(env.EVENTS_DB, { audienceConfigured })` and prints
  JSON; exit 0 on read success, exit 1 when D1 is unbound or the query fails.
- Missing `DISCORD_BOT_TOKEN` fails with a message naming the env var and `.dev.vars`.

Seed/cutover sequence documented in `worker/README.md`:

1. `cd worker && npx wrangler d1 create autoboat-events` (or `bunx`) - copy the printed
   `database_id`.
2. Paste it into `worker/wrangler.jsonc` `d1_databases[].database_id` (replace
   `REPLACE_ME_D1_DATABASE_ID`).
3. Dev only: `npx wrangler d1 migrations apply autoboat-events --local`.
4. Production: `npx wrangler d1 migrations apply autoboat-events --remote`.
5. Deploy the Worker (`git` merge to main / `deploy.sh`, after human signoff).
6. `cd worker && bun run events:seed` (optionally `-- --dry-run` first). Expect `ok: true`,
   `seeded: true`, counts, no missing ids; exit code 0.
7. Verify: `bun run events:status` shows `seeded: true`, `eventCount` matching the seed
   target; `curl <worker>/events` and `/officers/events` include past history;
   `/calendar.ics` returns 200.
8. Optional cleanup after a soak period: `npx wrangler kv key delete events:v2 --binding
   EVENTS_KV --remote` and retire the old archive Discord channel (manual Discord step, not
   code).

## 10. Safety rules mapping (R5)

| Rule | D1 implementation |
|---|---|
| 1. Never write from a partial read | `runSeed`/`seedEventStore` never fetch; `runSeed` refuses with zero D1 writes when Discord events fetch fails. `reconcileEventStore` records only `lastError` (state row) and writes no events when Discord or the audit read fails. `refreshEventStore` throws before any write when Discord fetch fails. |
| 2. Never treat the store as authoritative before seeded | `store_state.seeded` (0/1) starts 0. Set only by `seedEventStore` after verifying every target id is present. While unseeded: `reconcileEventStore` skips, `refreshEventStore` serves live merged data without persisting, manage routes skip D1 writes. Status reports unseeded with the remedy command. |
| 3. Never write while audience config is invalid | `audienceIsConfigured` checked before every write path: seed refuses (no writes), reconcile skips (no writes), refresh returns merged without persisting, manage create/delete skip the store patch. |
| Seed never deletes/truncates | `seedEventStore` only upserts missing/changed target events; no DELETE of events; existing non-target ids preserved. |
| Idempotent and resumable | Rerun diffs against existing rows; adds only missing/changed; a partial run leaves `seeded` unset and reports missing ids plus the remedy. |
| Channel-scoped logic removed | No `messageIds`, no `messageIdsChannelId`, no channel-changed invalidation, no message read-back or repair. |

## 11. Complete removal list (R12, R14)

Verified against the archive/KV inventory.

Delete files:

- `worker/src/archiveChannel.ts`
- `worker/src/archiveDiscord.ts`
- `worker/src/archiveSync.ts`
- `worker/src/routes/archive.ts`
- `src/components/ArchiveRefresh.tsx`
- `src/test/components/ArchiveRefresh.test.tsx`
- `src/test/worker/archiveChannel.test.ts`
- `src/test/worker/archiveChannel.routes.test.ts`

Worker source edits:

- `worker/src/index.ts`: remove archive imports, `clearArchiveProbeCache` re-export,
  `RouteEntry` archive kinds, `ROUTES` entries `/archive/health`, `/manage/archive/seed`,
  `/manage/archive/reconcile`, dispatch cases, and the `archive-health` entry in the
  `isManagement` exclusion; replace `reconcileEventsArchive` in `scheduled` with
  `reconcileEventStore`; update header comment.
- `worker/src/routes/shared.ts`: remove `ARCHIVE_CHANNEL_ID`, `ARCHIVE_STATUS_KV_KEY`,
  `EVENTS_KV_KEY`, `KV_MAX_TTL_SECONDS`, `kvPutOptions`; add `EVENTS_DB`; rewrite `EVENTS_KV`
  and write-budget comments; keep the `{ ...env }` spread WARNING.
- `worker/src/routes/events.ts`: remove `writeEventsCache`, KV reads/writes, archive imports
  and `messageIds*` handling (see section 8.1).
- `worker/src/routes/manage.ts`: remove KV cache patch code (see section 8.2).
- `worker/src/archive.ts`: remove `EventsCacheEntry`, `parseCacheEntry`, `isFresh`; keep
  `KEEP_FOREVER_MS`, `MAX_ARCHIVED_EVENTS`, `eventStartMs`, `mergeArchive`; add
  `VANISH_CONFIRM_MS`, `confirmedVanished`, `nextMissingSince`; update header comment (store
  moved from KV blob to D1; module stays pure).
- `worker/wrangler.jsonc`: remove `ARCHIVE_CHANNEL_ID` var; add `d1_databases`; update
  comments listed in section 4.

Frontend edits:

- `src/pages/Calendar.tsx`: remove `ArchiveRefresh` import and `{variant === "officer" &&
  <ArchiveRefresh />}` plus its comment block.
- `src/lib/eventManage.ts`: remove `ArchiveReconcileResult` and `reconcileArchive`.
- `src/test/lib/eventManage.test.ts`: remove the `reconcileArchive` describe block and import.
- `src/app.css`: remove the `.calendar-archive-refresh*` rules (wrapper, nested status, empty
  status, error light/dark, spin), `@keyframes calendar-archive-spin`, its
  `prefers-reduced-motion` rule, and both comments that describe the archive refresh (the
  ~897 comment inside the calendar header block and the ~2769 block comment).

Worker test edits:

- `src/test/worker/archive.test.ts`: update imports (`confirmedVanished`,
  `nextMissingSince` from `archive.ts`), drop tests for `parseCacheEntry`, `isFresh`,
  `messageIds`, `messageIdsChannelId`.
- `src/test/worker/routes.test.ts`: replace `makeKv` with the D1 double
  (`src/test/worker/d1Fake.ts`); port retention, deletion, audience, CORS, caching, degraded
  fetch tests; replace KV write-budget tests with D1 assertions (fresh hit = 0 D1 writes and
  0 Discord calls; stale miss = 1 Discord event GET + 1 audit GET + one persist sequence;
  cached value is the full set; legacy bare-array seed handled by seed tests).
- `src/test/worker/channel-filter.test.ts`: replace KV with D1 fake; keep filter assertions;
  replace "KV write budget" filter tests with "one persist batch regardless of filter".
- `src/test/worker/eventCreate.routes.test.ts`: replace KV with D1 fake; drop `messageIds`,
  `messageIdsChannelId`, and KV `expirationTtl` assertions; add tests: create persists when
  seeded + configured (visible on next read even with fresh `fetched_at`), cold/unseeded and
  unconfigured skip the write, delete removes the row, delete keeps `fetched_at`, absent id is
  a no-op, D1 write failure keeps 200/201 responses and logs.
- `src/test/worker/metrics.test.ts`: supply `EVENTS_DB` only if the handler path requires an
  `Env` property (guarded code tolerates undefined; keep edit minimal).
- `src/test/worker/galleryConfig.test.ts`: extend `readBindingSuffixIdentifiers` to `_DB`.
- Gallery suites (`gallery*.test.ts`) stay unchanged (EVENTS_KV binding preserved).

New tests: `src/test/worker/d1Fake.ts` (in-memory D1 double), `eventStoreConfig.test.ts`,
`eventStore.test.ts`, `eventStoreReconcile.test.ts`, `eventSeed.test.ts`,
`eventStoreCli.test.ts`, `eventStoreSafety.test.ts`.

Docs:

- `worker/README.md`: architecture diagram and text (D1 store), routes table (drop the three
  archive rows), configuration reference (drop `ARCHIVE_CHANNEL_ID`, `archive:seeded:v1`,
  `archive:status:v1`; add D1 binding and migration files), "Event retention" section
  (freshness lives in `store_state.fetched_at`, not KV expiry), replace "The archive
  channel (authoritative store)" with "Event store (D1)" (schema summary, setup runbook from
  section 9, seed command, status command, safety rules, deletions, operations, failure
  behavior, troubleshooting), "KV write budget" rewritten for gallery only (~288/day, no
  events key), one-time setup bot permissions trimmed to `VIEW_CHANNEL` + `VIEW_AUDIT_LOG`
  for events (channel-message permissions no longer needed), local development section adds
  `wrangler d1 migrations apply autoboat-events --local` before `wrangler dev`.
- `AGENTS.md`: repository structure comments (worker src listing: remove archive modules,
  add eventStore/eventStoreSync/eventSeed/migrations/scripts/event-store.mjs; routes/manage
  create/delete persistence), the long WARNING paragraph about the archive channel (replace
  with D1 store summary including seed gate, safety rules, seed command), worker
  instructions row description, "Cross-repo contracts" untouched.
- `.github/instructions/discord-events.instructions.md`: frontmatter description, architecture
  diagram/text, env/config section, tests list, remove the archive-channel section and the
  archive write-budget subsection, add D1 store rules (schema, seeded gate, seed command,
  reconcile, status), keep audience, recurrence, cancellation, Stop-On, OAuth, channel-filter
  sections intact.
- `.github/instructions/calendar.instructions.md`: remove the stale ArchiveRefresh wording.

Repo search after removal must find no runtime hits (src/, worker/src, scripts/) for:
`ARCHIVE_CHANNEL_ID`, `archiveChannel`, `archiveDiscord`, `archiveSync`, `archive:seeded`,
`archive:status`, `/archive/health`, `/manage/archive/`, `ArchiveRefresh`,
`reconcileArchive`, `calendar-archive-refresh`, `messageIds`. Historical mentions in
`architecture/adr/` and `specs/` and this feature folder are expected and allowed.

## 12. Observability (R11)

- Cron reconcile logs one concise line per run (counts, skip reason, error message). No
  event names, descriptions, ids (except opaque missing ids in the seed report), tokens, or
  secrets are logged.
- `getEventStoreStatus` is the Worker-testable status loader; the `events:status` script is
  the operator surface. No HTTP route exposes it.
- Store state observable: `seeded`, `eventCount`, `fetchedAt`, `lastReconcile`, `lastError`,
  `auditWatermark`, `pendingVanished`, `warnings`.

## 13. Failure behavior, risks, rollout, rollback

Failure behavior:

| Failure | Behavior |
|---|---|
| `EVENTS_DB` unbound or D1 query error on read routes | 502 `{"error":"discord upstream unavailable"}`, logged; stored events untouched |
| D1 persist error after a stale Discord read | Response still 200 with merged in-memory events; error logged; `fetched_at` not advanced so the next request retries |
| Discord scheduled-events fetch failure (stale read) | 502, no writes |
| Discord fetch failure (cron) | `lastError` recorded, no event writes, skipped |
| Audit-log read failure (cron) | `lastError` recorded, events and watermark untouched, skipped |
| Audit-log read failure (page stale refresh) | Empty deleted set, refresh proceeds (existing best-effort behavior) |
| D1 error after Discord create/delete | Logged; HTTP response unchanged (201/200); next reconcile/audit repairs |
| D1 unbound | Seed refuses; cron skips; page reads 502; manage routes skip patch |
| Migrations not applied | D1 query error -> 502 on reads; cron/status log the error; README troubleshooting covers it |
| Unseeded store | Reads serve live-only merged data with `X-Cache: MISS` (not persisted); cron skips; status warns with remedy |
| Audience config invalid | Writes refused/skipped everywhere; public routes serve `[]` as before |

Risks:

- History loss if unseeded D1 is trusted: blocked by seeded gate; seed verifies every target
  id before setting the flag; README orders seed right after deploy; status reports unseeded.
- Officer events mislabeled public: audience-invalid write guard on seed, reconcile, refresh,
  and manage routes.
- D1 free tier limits (5M rows read/day, 100k rows written/day, 500 MB, 50 queries per
  invocation on Free): fresh read scans the whole events table once per request (hundreds of
  rows) with a single batch call; writes happen only on stale refresh (~480/day) and cron
  (96/day), each diff-only; state row is one row write per reconcile. Comfortably inside Free
  for a team calendar; Paid removes the limits. Operator confirms account tier at deploy.
- Test double drift: `src/test/worker/d1Fake.ts` is a typed in-memory double; round-trip and
  safety tests exercise it; it throws on SQL it does not recognize so drift fails loudly.
- Root `tsc` excludes `src/test/worker`: same as today; Worker modules are typechecked by
  `worker/tsconfig.json` and pure logic lives in structural-typed modules.
- Cutover gap between deploy and seed: routes serve live-only events (no persisted history)
  until seed finishes; seed runs immediately after deploy; legacy KV and archive channel are
  kept during the soak so rollback stays possible.
- Rollback: redeploy the previous Worker commit (archive channel + KV still intact if not
  cleaned up). Events created after cutover exist only in D1, so before rollback export with
  `wrangler d1 export autoboat-events --remote --output d1-events-backup.sql`; do not delete
  `events:v2` or the archive channel until the soak passes (the deploy task records this in
  the release/rollback plan).

Cutover order: create D1 -> paste id -> apply migrations (--local for dev, --remote for prod)
-> deploy Worker -> run `events:seed` -> verify (`events:status`, `/events`, `/officers/events`,
`/calendar.ics`, cron logs) -> later optional cleanup of `events:v2` and the archive channel.

## 14. Route registration note

Removing `/archive/health`, `/manage/archive/seed`, and `/manage/archive/reconcile` are
Worker routes in `worker/src/index.ts` (`ROUTES`). They are NOT site routes: do not touch
`src/App.tsx`, `src/lib/seoRoutes.json`, `scripts/spa-fallback.mjs`, the sitemap, or the
README site routes table for this change. The only site-visible change is removing the
ArchiveRefresh control from the officers calendar page.

## 15. Open operator inputs (non-blocking)

1. Production `database_id` from `wrangler d1 create autoboat-events` (replaces the
   placeholder before deploy).
2. Cloudflare account tier (Free vs Paid) confirming D1 limits; design avoids per-request
   writes either way.

## 16. Traceability

| Requirement | Spec section | Stories | Tasks |
|---|---|---|---|
| R1 | 4, 5 | S001-1 | 001-1 |
| R2 | 3, 5, 6, 8 | S001-2, S001-3 | 001-2, 001-3, 001-4 |
| R3 | 5, 6, 7.1 | S001-2, S001-3 | 001-2, 001-3, 001-4, 001-5 |
| R4 | 7.1, 8.1, 8.4 | S001-3 | 001-3, 001-4, 001-15 |
| R5 | 7.1, 7.2, 10 | S001-4, S001-5 | 001-5, 001-7, 001-10 |
| R6 | 7.2, 9 | S001-5 | 001-7, 001-8 |
| R7 | 9, 11 | S001-9 | 001-13 |
| R8 | 8.2 | S001-6 | 001-6 |
| R9 | 6, 8.4, 13 | S001-2, S001-3 | 001-2, 001-3, 001-4 |
| R10 | 5, 7.1, 8.4 | S001-7 | 001-5, 001-10 |
| R11 | 6, 7.1, 12 | S001-7 | 001-5, 001-8 |
| R12 | 11 | S001-8 | 001-9, 001-10, 001-11, 001-12 |
| R13 | 11 | S001-9 | 001-13, 001-14 |
| R14 | 8.4, 11 | S001-8, S001-10 | 001-9, 001-11, 001-12, 001-15 |
| R15 | 13, tasks.md | S001-10 | 001-15, 001-16, 001-17, 001-18 |

## Decisions

Small implementation choices recorded here (architecture-level choice is ADR-001):

1. Binding `EVENTS_DB`, database name `autoboat-events`, migrations directory `migrations`,
   first migration `0000_create_event_store.sql`. `preview_database_id` omitted until a
   preview database exists.
2. Schema uses three tables: `events`, singleton `store_state` (`id = 1`), and
   `pending_vanished` (a table rather than a JSON map, so pending rows are auditable and
   trimmed by delete).
3. `events` stores both text ISO columns (`start_time`, `end_time`) for lossless JSON and
   derived `start_ms` for ordering/indexing. `end_ms` is not stored (no query needs it).
4. `cancelled_dates` is JSON text (array of strings); the reader validates it and falls back
   to `[]` rather than failing a row.
5. `stop_on` NULL means the `stopOn` property is absent. An explicit `stopOn: null` from
   legacy data normalizes to absent; consumers treat both identically.
6. `series_start` NULL means `seriesStart` is absent (property omitted on read).
7. Writes are diff-based: only new/changed events are upserted and only removed ids are
   deleted, minimizing D1 rows written. Seed uses upserts only.
8. Large diffs are chunked at 500 statements per `db.batch`; the state row is written in a
   final batch after all event chunks succeed, making `fetched_at`/`last_reconcile` the commit
   marker.
9. `loadEventStore` issues one `db.batch` of three SELECTs (state, events, pending), so a
   fresh hit is one D1 query and zero writes.
10. `eventStore.ts` uses structural `EventDb`/`EventDbStatement` interfaces (like
    `GalleryKv`/`GalleryBucket`) instead of ambient `D1Database` so root `tsc` and Jest can
    import it; `D1Database` is assignable to `EventDb`.
11. `EventStoreUnavailableError` thrown for unbound `EVENTS_DB`; route handlers reuse the
    existing 502 body `{"error":"discord upstream unavailable"}` because the contract requires
    the existing response shape.
12. Page stale refresh keeps the existing best-effort audit behavior (empty set on audit
    failure) and does not advance `audit_watermark` or `pending_vanished`; the cron reconcile
    owns those and skips the write when the audit read fails.
13. Officer create/delete write to D1 only when `EVENTS_DB` is bound, audience config is
    valid, and `seeded` is true; create does not bump `fetched_at`, delete preserves
    `fetched_at`.
14. Unseeded reads serve the merged live+stored set with `X-Cache: MISS` and persist nothing.
15. `VANISH_CONFIRM_MS`, `confirmedVanished`, and `nextMissingSince` move into `archive.ts`
    with the other pure merge rules; `archive.test.ts` imports from there.
16. Removed helpers: `kvPutOptions`, `KV_MAX_TTL_SECONDS`, `ARCHIVE_STATUS_KV_KEY`,
    `EVENTS_KV_KEY`, `parseCacheEntry`, `isFresh`, `EventsCacheEntry`. Added
    `isEventStoreFresh(fetchedAt, now, ttlMs)` in `eventStore.ts`.
17. Operator entry point is one script, `worker/scripts/event-store.mjs`, with `seed` and
    `status` subcommands; worker package scripts `events:seed` and `events:status` run it
    via `node --import tsx`. `getPlatformProxy` with remote bindings reads production D1 and
    production KV (including legacy `events:v2`); Bun is not used because wrangler remote
    bindings do not work under Bun.
18. Seed audit-log read is best-effort (warn on failure, continue); the Discord
    scheduled-events fetch and legacy KV read are hard requirements (refusal on failure).
19. New test helper `src/test/worker/d1Fake.ts` is a shared in-memory D1 double; it throws on
    unrecognized SQL.
20. `galleryConfig.test.ts` binding-drift regex gains the `_DB` suffix; a new
    `eventStoreConfig.test.ts` asserts D1 config and migration presence.
