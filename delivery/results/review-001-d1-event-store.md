# Review Critic Result - 001 D1 event store

- Task: T-020 (ref 001-18, phase test, owner ait-code-reviewer; retry 1)
- Run: 2026-12-18-d1-event-store
- Date: 2026-12-19 (UTC)
- Branch: ait/2026-12-18-d1-event-store
- Merge-base (main): 6b6517f
- HEAD at review: 5c7827c
- Change set: 52 files, +10975 / -5363, 21 commits (`git diff main...HEAD`)
- Verdict: PASS (no blocking findings; non-blocking notes below)

Scope: read the full diff by file group (worker source, worker tests, worker config/migration,
frontend removals, docs/instructions, spec/ADR/stories), the key source files in full
(eventStore.ts, eventStoreSync.ts, eventSeed.ts, eventStoreCli.ts, worker/scripts/event-store.mjs,
routes/events.ts, routes/manage.ts, routes/shared.ts, archive.ts, audit.ts, events.ts, index.ts,
wrangler.jsonc, migration SQL), and the prior QA result (`delivery/results/qa-001-d1-event-store.md`)
and security result (`delivery/results/security-001-d1-event-store.md`). Read-only review: no code,
tests, docs, config, or tracking state were modified; only this file and the inbox handoff were
written.

## 1. Checks run at HEAD 5c7827c

| Check | Command | Result |
|---|---|---|
| Root lint/format | `bun run check` | PASS (203 files, no fixes) |
| Root typecheck | `./node_modules/.bin/tsc --noEmit` | PASS |
| Worker lint/format | `cd worker && bun run check` | PASS (33 files, no fixes) |
| Worker typecheck | `cd worker && ../node_modules/.bin/tsc --noEmit` | PASS |
| Worker tests | `bun run test -- --silent src/test/worker` | PASS (33 suites, 1005 tests) |
| Migration on fresh local D1 | `wrangler d1 migrations apply autoboat-events --local --persist-to /tmp/review-d1` | PASS (0000 create_event_store.sql applied) |
| CLI proxy-env spread probe | `getPlatformProxy({ remoteBindings: false, persist: false })` + `{ ...env, token }` then `EVENTS_DB.prepare("SELECT 1").first()` and `EVENTS_KV.get` | PASS: methods are own properties; query and KV read succeed after the spread (wrangler 4.152.0; `buildCliEnv` in eventStoreCli.ts:141-143 is valid) |

Prior gates (from the security result, at HEAD 9de11cd; the only later commit is the security
result doc): root/worker check, root/worker tsc, worker tests, and the full `bun run test`
(81 suites, 1908 tests) and `bun run build` from QA all passed.

## 2. Focus-area verification

### 2.1 Data-loss safety

- **Seeded gate.** `refreshEventStore` returns merged live data without persisting while
  `!state.seeded` (eventStoreSync.ts:184-188); `reconcileEventStore` skips while `!state.seeded`
  before any Discord call (232-234); `persistManageWrite` reads state and skips upsert/delete
  unless seeded (manage.ts:251-265). Seed flips `seeded` only in the final `applyEventDiff` after
  `loadPresentEventIds` confirms every target id (eventSeed.ts:337-402). Verified by
  eventStoreSafety.test.ts:223-277, 567-727, and eventCreate.routes.test.ts:985-1027.
- **Partial/failed reads never write events.** Reconcile catches Discord fetch failure and audit
  `null` and calls `persistLastError`, which applies an empty diff plus `lastError` only
  (eventStoreSync.ts:241-258; `persistLastError` at 213-217 passes `now` and leaves `pendingSince`
  undefined so pending rows are untouched). Verified by eventStoreSafety.test.ts:279-455 and
  eventStoreReconcile.test.ts:389-440.
- **Audience-invalid never writes.** `refreshEventStore` checks `audienceIsConfigured` before
  `waitUntil` (eventStoreSync.ts:184); reconcile skips (237-240); `runSeed` refuses (eventSeed.ts:411-419)
  and `seedEventStore` refuses (274-276). Verified by eventStoreSafety.test.ts:456-566.
- **Seed additive-only.** `seedEventStore` only builds `toUpsert` (missing or canonically
  changed); no delete statement is ever constructed (eventSeed.ts:287-307, writeEventChunks
  230-238). Verified by eventStoreSafety.test.ts:632-664 and eventSeed.test.ts:312-336.
- **Deletion signals.** Reconcile removes only ids returned by the audit log (`deleted.ids`) or
  confirmed-vanished ids (`confirmedVanished` requiring a stored `missing_since` at least
  `VANISH_CONFIRM_MS` old, event had not started, and is not canceled). Audit ids are filtered
  against `freshIds` in `mergeArchive` (archive.ts:172-180), so a stale audit entry cannot drop a
  live event. Verified by archive.test.ts and eventStoreReconcile.test.ts:499-552.
- **Retention / ceiling.** `KEEP_FOREVER_MS` and `MAX_ARCHIVED_EVENTS = 2000` are unchanged in
  archive.ts:49-64 and applied in `mergeArchive` (160-205). `parseRetentionMs` reads `RETENTION_DAYS`
  (shared.ts:456-461), absent -> keep forever.

### 2.2 Freshness and failure behavior

- `isEventStoreFresh` (eventStore.ts:310-314) treats null/<=0/NaN as stale and `now - fetched < ttl`
  as fresh. `refreshEventStore` returns `{events, cache:"HIT"}` on a fresh store before any
  Discord/audit call or `waitUntil` (eventStoreSync.ts:172-174); verified in
  eventStoreReconcile.test.ts and routes.test.ts:846-943 (zero Discord calls, zero D1 writes).
- Stale read: one `ctx.waitUntil(persistRefresh(...))`; `persistRefresh` never throws, logs
  failure, and does not advance `fetched_at` on failure (eventStoreSync.ts:142-156). Verified by
  eventStoreReconcile.test.ts and eventStoreSafety.test.ts:411-455.
- `fetched_at` semantics: create uses `upsertEvent` (no state write, eventStore.ts:491-495);
  delete uses `deleteEvent` (no state write, eventStore.ts:497-503); verified by
  eventCreate.routes.test.ts:707-720, 959-972.
- Reconcile no-op still commits state: `applyEventDiff` always pushes `UPSERT_STATE_SQL` even with
  an empty diff (eventStore.ts:487 and 475-487); test at eventStoreReconcile.test.ts:555-577.
- `X-Cache`, `X-Audience`, `X-Audience-Configured`, `Cache-Control`: returned from
  handleGetEvents/handleGetIcs (routes/events.ts:168-179, 221-232). Unbound `EVENTS_DB` or a D1
  error throws out of `refreshEventStore` and is caught to `upstreamUnavailable` 502 with the
  existing body (routes/events.ts:163-165, 208-210; shared.ts:280-286). Verified by
  routes.test.ts:1089-1125.
- Cron guard: `cron !== "*/15 * * * *"` runs gallery; `cron !== "*/5 * * * *"` runs reconcile
  (index.ts:235, 258). Both are independent `ctx.waitUntil` tasks. The `*/5` guard and the
  absent-cron path are not pinned by a test since the old `archiveChannel.routes.test.ts` was
  deleted as required (see non-blocking note 1).

### 2.3 SQL and row mapping

- All 13 SQL statements in eventStore.ts:155-192 are module constants; every value is bound via
  `.bind(...)` (bindEventRow 358-380, bindStateRow 382-392, eventStore.ts:461-487, eventSeed.ts:204-238).
  `SELECT_EVENT_IDS_SQL` is constant-only. No interpolation in eventStore.ts, eventStoreSync.ts,
  eventSeed.ts, or eventStoreCli.ts. Verified by eventStore.test.ts:106-126, 671-750, and the
  strict d1Fake regex matcher.
- Chunking: event writes at `EVENT_WRITE_CHUNK = 500` (eventStore.ts:470-473; eventSeed.ts:230-238).
  Deletes pair `DELETE_EVENT_SQL` + `DELETE_PENDING_ONE_SQL` per id in the same chunk
  (eventStore.ts:465-468).
- Commit ordering: the final batch contains pending-row replacement (when requested), optional
  verify select, and `UPSERT_STATE_SQL` last (eventStore.ts:475-487). A mid-way chunk failure
  leaves `fetched_at` unchanged (tested at eventStore.test.ts:521-534).
- Round-trip: `eventToRow` maps every CalendarEvent field to 19 columns; `eventFromRow` omits
  `seriesStart`/`stopOn` when columns are NULL (eventStore.ts:256-257), parses `cancelled_dates`
  defensively (eventStore.ts:224-236), and `is_recurring` rehydrates to boolean. `created_at` is
  not overwritten on conflict (UPSERT_EVENT_SQL). Tests: eventStore.test.ts:130-204.
- Migration CHECK constraints match the types: status in scheduled/active/completed/canceled,
  is_recurring in 0/1, audience in public/officer, store_state id=1, seed default 0 row
  (migration 0000:4-47).

### 2.4 Seed CLI

- Token resolution: env first, then `worker/.dev.vars` (eventStoreCli.ts:122-131; `readDevVarsValue`
  at 104-119); absent token prints the message naming both sources and exits 1 (185-188). Every
  output passes through `redactSecret` -> `writeText` (151-158), including error messages
  (including an error that echoes the token: eventStoreCli.test.ts:408-421) and dispose errors
  (223-227).
- Exit codes: 0 only on `outcome.ok` or status; 1 on usage, missing token, refusal, D1 error,
  proxy error, dispose error (162-229; tests 229-483).
- `--dry-run` returns before any write (eventSeed.ts:311-318; test eventStoreCli.test.ts:525-570,
  eventSeed.test.ts:434-461, 778-800).
- `--local` sets `persist: {path}` and `remoteBindings: false`; default `persist: false` and
  `remoteBindings: true` (eventStoreCli.ts:190-200; test 433-450). Local persist path matches
  wrangler's default state dir (event-store.mjs:46; test 649-652).
- Proxy `dispose()` always runs in `finally`; dispose failure turns exit 0 into 1 (218-227; test
  471-483).
- Script wiring: `node --import tsx scripts/event-store.mjs`; no secrets committed; wrangler.jsonc
  carries only public config and the `REPLACE_ME_D1_DATABASE_ID` placeholder (wrangler.jsonc:231-239).
- `buildCliEnv` spread probe passed against the installed wrangler 4.152 (see section 1).

### 2.5 Manage create/delete

- Auth, validation, Discord calls, and status codes are unchanged in diff (manage.ts:273-345 vs
  main). Persistence is wrapped in `ctx.waitUntil(persistManageWrite(...))`; skips when
  `EVENTS_DB` unbound, audience unconfigured, or store unseeded; D1 errors are caught and logged
  and never change the 201/200 response (manage.ts:242-271). Verified by
  eventCreate.routes.test.ts:821-844, 985-1027, 1063-1084.

### 2.6 Cron logging

- `reconcileEventStore` returns fixed skip reasons or counts
  (`upserted/deleted/unchanged/pendingVanished`); index.ts:258-279 logs counts or the fixed reason
  only; the catch logs `err.message`. `persistLastError` writes `discord events unavailable:
  <detail>`, `audit log unavailable`, or `seed failed: <detail>` (eventStoreSync.ts:247, 256;
  eventSeed.ts:325, 342, 386) - never event names/descriptions. Verified by
  eventStoreSafety.test.ts:927-1002. On Discord/audit failure the watermark is not advanced: the
  `lastError` diff copies the old state and only `persistLastError` runs, before
  `nextState.auditWatermark` is computed (eventStoreSync.ts:213-217, 241-258; tests 389-440).

### 2.7 Removal completeness

- Deleted: `worker/src/archiveChannel.ts`, `archiveDiscord.ts`, `archiveSync.ts`,
  `worker/src/routes/archive.ts`, `src/components/ArchiveRefresh.tsx`, their tests, and the CSS
  rules (`.calendar-archive-refresh*`, `@keyframes calendar-archive-spin`).
- Route table: `/archive/health`, `/manage/archive/seed`, `/manage/archive/reconcile` are absent
  from `ROUTES` and `resolveRoute` (index.ts:73-139), so they return 404 (routes.test.ts:1257-1259,
  eventStoreSafety.test.ts:903-926).
- `Env` has `EVENTS_DB: D1Database`; `ARCHIVE_CHANNEL_ID`, `ARCHIVE_STATUS_KV_KEY`,
  `EVENTS_KV_KEY`, `KV_MAX_TTL_SECONDS`, `kvPutOptions`, `parseCacheEntry`, `isFresh`,
  `messageIds*`, `ArchiveRefresh`, `reconcileArchive`, `clearArchiveProbeCache`, `channelChanged`
  have no runtime hits outside the seed path (`events:v2`/`LEGACY_EVENTS_KV_KEY` in eventSeed.ts
  only). Worker and root `bun run check` and tsc pass, so no dangling imports.
- Config drift tests: eventStoreConfig.test.ts asserts binding/name/placeholder/migrations_dir/
  `remote: true`/no `ARCHIVE_CHANNEL_ID`/EVENTS_KV still bound/`EVENTS_DB: D1Database` on Env;
  galleryConfig.test.ts now also scans `_DB` suffixes (galleryConfig.test.ts:49-58).

### 2.8 Docs accuracy

- `AGENTS.md` repository map, D1 store entry, and commands match the code (seed/status scripts,
  migrations path, eventStoreSync placement of vanished helpers).
- `.github/instructions/discord-events.instructions.md` sections on the D1 store, seed, failure
  behavior, tests, and the removed routes match the code; `calendar.instructions.md` no longer
  describes ArchiveRefresh as active.
- `worker/README.md` D1 setup (steps 1-8), operations, troubleshooting, local development, and KV
  write budget sections match the code paths and script commands; rollback command present.
- Non-blocking stale prose noted below (comments only).

### 2.9 Runtime gotchas

- ESM cycle `routes/events.ts <-> eventStoreSync.ts`: `events.ts` imports `refreshEventStore` at
  module scope and `eventStoreSync.ts` imports `fetchDeletedEventIds` / `fetchDiscordEvents` from
  `events.ts`. Both are function declarations hoisted by ESM live bindings, and calls happen only
  inside async functions after module evaluation; the worker test suite (which imports both via
  `index.ts` and directly) passes. A `fetchDiscordEvents` call during `refreshEventStore` occurs
  after both modules have evaluated in the same way as before the change (main had the same
  cycle via `archiveSync`). No blocking issue.
- D1 batch result shape: `loadEventStore` uses `runBatch` and `selectRows` to read `results` arrays
  off each `D1Result` (eventStore.ts:398-411), matching D1's `batch()` returning `D1Result[]`.
  `runBatch` rejects a non-array result. `D1Database` is structurally assignable to `EventDb`
  (`prepare`, `batch` only), and both `worker tsc` and root tsc pass.
- `noUncheckedIndexedAccess`: indexed reads are guarded (`results[0]` with `?? null`,
  `eventRows.map`, `const countRow = ...[0]` then `countRow?.count`), worker tsc clean.
- `JSON.parse` of `cancelled_dates` is guarded with try/catch and array/string validation
  (eventStore.ts:230-242).

## 3. Findings

### Blocking

None. No correctness, data-loss, failure-behavior, or contract defect was found with high
confidence.

### Non-blocking notes

1. **`*/5` cron guard and absent-cron dispatch lack a test** (QA residual note 1).
   `worker/src/index.ts:235,258` implement `cron !== "*/15 * * * *"` (gallery) and
   `cron !== "*/5 * * * *"` (reconcile). `eventStoreSafety.test.ts:928-1001` covers the `*/15`
   path only; the `*/5` path and `controller.cron === undefined` path are verified by inspection.
   The gallery branch is byte-identical to main and both branches are independent `waitUntil`
   blocks, so the risk is low. Suggested follow-up: port the three cron-dispatch assertions from
   the deleted `archiveChannel.routes.test.ts` into `eventStoreSafety.test.ts`.
2. **Pending-vanished map on the confirming reconcile is computed before the merge**
   (eventStoreSync.ts:260-262, 274). On the reconcile that drops a confirmed-vanished event,
   `nextMissing` (from `nextMissingSince(events, live, ...)`) still contains the dropped id, so
   `pendingSince` re-inserts one row and `result.pendingVanished` reports 1 for that run; the
   next reconcile clears it (`nextMissingSince` no longer sees the id in `events`). No data loss
   and no deletion, only a one-run stale pending row (already documented in the test comment at
   eventStoreReconcile.test.ts:522-524 and asserted at 528 and 536-538). Fine to leave as is;
   optional cleanup computes `nextMissing` from `desired` instead of `events`.
3. **`mergeArchive` does not filter malformed entries out of `fresh`** (archive.ts:190:
   `merged = [...fresh, ...archived]`; the `Number.isNaN(eventEndMs)` filter at 185 applies only
   to `archived`). If a Discord payload ever carried an unparseable date, `eventToRow` would
   produce `start_ms: NaN` (eventStore.ts:210) and the row could reach D1. This behavior is
   unchanged from main (main's `mergeArchive` had the same structure) and `seedEventStore`'s
   `buildTarget` independently drops NaN starts (eventSeed.ts:194). Note only; not introduced by
   this change.
4. **Stale prose comments** (QA residual note 3). `worker/src/events.ts:94-96` says the archive
   channel stores `canonicalRecord(event)`; `canonicalRecord` does not exist (the comparison is
   `canonicalEvent` in eventStore.ts). `worker/src/eventStoreSync.ts:16` says "the same three the
   archive channel enforced". `worker/src/audit.ts:6-49` comments still say "the archive" while
   the module still feeds `mergeArchive`/the D1 store; the wording is now slightly off but the
   logic is unchanged. Comments only; safe to tidy in a follow-up.
5. **`d1-events-backup.sql` is not gitignored** (security note 4). `worker/README.md:1333`
   documents `npx wrangler d1 export autoboat-events --remote --output d1-events-backup.sql` in
   the worker directory. `.gitignore` and `worker/.gitignore` have no entry, and the export would
   contain officer-event rows if committed. Suggested fix before T-022: add `d1-events-backup.sql`
   (or `*.sql` with `!migrations/**`) to `worker/.gitignore` or name the output path outside the
   repo in the README. This is a docs/gitignore hygiene item, not a code defect.
6. **`tsx` is resolved from the root `node_modules`** (security note 1). `worker/package.json`
   scripts run `node --import tsx` but `worker/package.json` devDependencies do not list `tsx`;
   it resolves from the root `package.json` (`tsx` 4.23.16). Works in this repo, as the CLI tests
   and the probe confirmed; a standalone worker install would fail at startup. Optional: add
   `"tsx": "latest"` to worker devDependencies for clarity.
7. **Dead/future hooks in `eventStore.ts`**: `loadEvents` (432-436, comment says "used by seed"
   but `eventSeed.ts` uses `loadEventStore`), `ApplyEventDiffOptions.selectForVerify`
   (eventStore.ts:114-121, 483-485; not passed by any runtime caller, only tested at
   eventStore.test.ts:573-585), and `formatStatusSummary` in eventSeed.ts:496 (tested but not
   called by the CLI, which prints `formatStatusReport`). These are exported, typed, and covered
   by tests; harmless, but candidates for trimming or wiring if a lint rule for unused exports is
   ever added.
8. **Final pending-insert batch is not chunked** (security note 2; eventStore.ts:475-487):
   bounded by the number of upcoming vanished events; observation only.
9. **Error messages logged without newline escaping** (security note 3): trusted binding and
   status-only Discord error sources; observation only.
10. **Spec/plan mismatch on helper placement** (QA residual note 4): spec section 3/Decision 15
    say vanished helpers move to `archive.ts`; tasks.md rows 001-3/001-7 and the code put them in
    `eventStoreSync.ts`. Code matches the task plan, AGENTS.md, and the instructions.

None of these is blocking: each is a comment, a test-coverage suggestion, a docs/.gitignore
hygiene item, or a harmless unused export, with no path to incorrect behavior or data loss in
the shipped change.

## 4. Verdict

PASS. The diff is correct, preserves the seeded/partial-read/audience/seed-additive safety
properties, keeps SQL fully parameterized, maintains freshness and 502/X-Cache semantics,
wires manage create/delete under a guarded `ctx.waitUntil`, removes the archive channel and its
routes/UI/CSS completely, and updates the docs and instructions to match. Gates pass at HEAD
5c7827c (root/worker check and tsc, worker tests 33 suites / 1005 tests, fresh local migration).
No blocking findings; the non-blocking items above can be addressed opportunistically and do not
gate sign-off.
