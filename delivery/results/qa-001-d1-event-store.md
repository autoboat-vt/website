# QA Result - 001 D1 event store

- Task: T-019 (ref 001-17, phase test, owner ait-qa-test)
- Run: 2026-12-18-d1-event-store
- Date: 2026-12-19 (UTC)
- Branch: ait/2026-12-18-d1-event-store
- HEAD at validation: e347846
- Verdict: PASS

Scope validated: every acceptance criterion in `specs/features/001-d1-event-store/stories.md`
(S001-1 through S001-10) and the T-019 acceptance block in
`specs/features/001-d1-event-store/tasks.md` (ref 001-17).

## 1. Gate commands and results

All commands run from the repo root unless noted. Results captured at HEAD e347846.

| Command | Result | Output summary |
|---|---|---|
| `bun run check` | PASS (exit 0) | `biome check --config-path=./biome.json .` checked 203 files, no fixes applied |
| `./node_modules/.bin/tsc --noEmit` | PASS (exit 0) | no diagnostics |
| `cd worker && bun run check` | PASS (exit 0) | `biome check --config-path=../biome.json .` checked 33 files, no fixes applied |
| `cd worker && ../node_modules/.bin/tsc --noEmit` | PASS (exit 0) | no diagnostics |
| `bun run test -- --silent` | PASS (exit 0) | Test Suites: 81 passed, 81 total; Tests: 1908 passed, 1908 total; Snapshots: 0; 2.3-2.7 s |
| `bun run build` | PASS (exit 0) | vite build succeeded; spa-fallback wrote route HTML + 404.html; prerender-meta rewrote 14 routes; generate-sitemap wrote `dist/sitemap.xml` (14 routes, lastmod 2026-12-19); docs-stubs wrote 62 deep-link stubs |

Notes on the test run stderr:
- `src/test/scripts/buildScripts.test.ts` intentionally spawns `generate-sitemap.mjs` and
  `docs-stubs.mjs` in their failure modes to assert they throw, so two expected stderr lines appear
  during the run. The suite passes and the overall exit code is 0.
- `src/test/lib/docsPlaceholder.test.ts` cross-repo skip checks: sibling `../documentation` exists in
  this environment; the suite still passes (13 tests).

Additional live checks (not part of the six required gates):

| Command | Result | Summary |
|---|---|---|
| `cd worker && ../node_modules/.bin/wrangler d1 migrations apply autoboat-events --local --persist-to /tmp/qa-d1-persist` | PASS (exit 0) | fresh local D1: `0000_create_event_store.sql` applied, 7 commands executed |
| `wrangler d1 execute ... sqlite_master` | PASS | tables `events`, `store_state`, `pending_vanished`; indexes `idx_events_start_ms`, `idx_events_audience`; `store_state` row id=1 seeded=0 |
| `wrangler d1 execute ...` full row round-trip | PASS | inserted an event row with every column populated (including `series_start`, `cancelled_dates`, `stop_on`, `audience`, `start_ms`), updated `store_state` (seeded=1, fetched_at, audit_watermark, last_reconcile), inserted a `pending_vanished` row, read all back, then cleaned up |
| `wrangler d1 migrations apply ...` with worker-local wrangler 4.152.0 (second fresh dir) | PASS (exit 0) | same result |
| `cd worker && ./node_modules/.bin/wrangler deploy --dry-run --outdir /tmp/qa-wrangler-dry` | PASS (exit 0) | bindings listed include `env.EVENTS_DB` (autoboat-events), `env.EVENTS_KV`, `env.GALLERY_BUCKET` |
| `cd worker && node --import tsx scripts/event-store.mjs` (no args) | exit 1 (expected) | prints usage error |
| `cd worker && env -u DISCORD_BOT_TOKEN node --import tsx scripts/event-store.mjs status` | exit 1 (expected) | prints missing-token message naming `DISCORD_BOT_TOKEN` and `worker/.dev.vars` |

`wrangler deploy --dry-run` accepts the placeholder id (wrangler does not validate against Cloudflare
in dry-run). Real-deploy rejection of `REPLACE_ME_D1_DATABASE_ID` cannot be exercised locally; see
residual risks.

## 2. Repo search evidence

Search 1 (acceptance wording), run over `worker/src src/ scripts/`:

```
grep -rn 'ARCHIVE_CHANNEL_ID\|archiveChannel\|archiveDiscord\|archiveSync\|archive:seeded\|archive:status\|/archive/health\|/manage/archive/\|ArchiveRefresh\|reconcileArchive\|calendar-archive-refresh\|messageIds' worker/src src/ scripts/
```

Result: only test hits, no runtime hits.
- `src/test/worker/routes.test.ts:1257-1259` - asserts 404 for the three removed archive paths
- `src/test/worker/eventStoreConfig.test.ts:71-72` - asserts `ARCHIVE_CHANNEL_ID` absent from `wrangler.jsonc`
- `src/test/worker/eventStoreSafety.test.ts:904-908` - asserts 404 for the three removed archive paths

Search 2, `grep -rn 'calendar-archive-refresh\|calendar-archive-spin' src/`: no hits.

Search 3, `grep -n '/archive\|manage/archive\|clearArchiveProbeCache' worker/src/index.ts`: no hits.

Search 4, individual removed symbols over `worker/src src/ scripts/ worker/scripts worker/migrations`:
`ARCHIVE_STATUS_KV_KEY`, `ARCHIVE_SEEDED_KEY`, `EVENTS_KV_KEY`, `KV_MAX_TTL_SECONDS`, `kvPutOptions`,
`messageIds`, `messageIdsChannelId`, `ArchiveReconcileResult`, `reconcileArchive`, `ArchiveRefresh`,
`archiveChannel`, `archiveDiscord`, `archiveSync`, `archive:seeded`, `archive:status`,
`clearArchiveProbeCache`, `parseCacheEntry`, `channelChanged`, `messageIdsForChannel`, `parseSeedFlag`,
`knownMessageIds`, `canonicalRecord`: zero hits.

Search 5, `events:v2` over `worker/src src/ scripts/ worker/scripts worker/migrations worker/wrangler.jsonc`:
- `worker/src/eventSeed.ts:5` comment ("ONLY module that reads the legacy `events:v2` KV key")
- `worker/src/eventSeed.ts:47` `export const LEGACY_EVENTS_KV_KEY = "events:v2";` (seed-only)
- `worker/src/eventSeed.ts:131` the single KV read via `LEGACY_EVENTS_KV_KEY` (seed path)
- `worker/src/routes/shared.ts:75` and `:171` comments only
- `worker/wrangler.jsonc:248` comment only
- tests: `src/test/worker/eventSeed.test.ts:178,221,643,695`, `src/test/worker/eventStoreSafety.test.ts:626`

Judgment: no violation. The key string exists in exactly one runtime module (`eventSeed.ts`) and is
never read or written by event read routes, manage routes, refresh, or reconcile.

Search 6, `EVENTS_KV` over `worker/src/`:
- `worker/src/gallerySync.ts` (manifest/hidden/order keys) and `worker/src/routes/gallery.ts:204` - gallery only
- `worker/src/eventSeed.ts:438` - the seed-only legacy read
- `worker/src/routes/shared.ts:78` binding declaration and comments
- absent from `worker/src/routes/events.ts`, `worker/src/routes/manage.ts`, `worker/src/eventStore.ts`, `worker/src/eventStoreSync.ts`

Search 7, deleted files verified absent: `worker/src/archiveChannel.ts`, `worker/src/archiveDiscord.ts`,
`worker/src/archiveSync.ts`, `worker/src/routes/archive.ts`, `src/components/ArchiveRefresh.tsx`,
`src/test/components/ArchiveRefresh.test.tsx`, `src/test/worker/archiveChannel.test.ts`,
`src/test/worker/archiveChannel.routes.test.ts`.

Search 8, docs/instructions: `worker/README.md`, `AGENTS.md`, `.github/instructions/discord-events.instructions.md`,
`.github/instructions/calendar.instructions.md` reference the archive channel only as retired/removed.
`ARCHIVE_CHANNEL_ID`, `archive:seeded`, `archive:status` do not appear as active config in any doc.

## 3. Story acceptance matrix (S001-1 .. S001-10)

### S001-1 - Provision D1 binding config and schema migration (R1)

| Criterion | Evidence | Status |
|---|---|---|
| `wrangler.jsonc` declares D1 binding, database name, marked placeholder id, `migrations_dir` | `worker/wrangler.jsonc:231-239` (`binding: EVENTS_DB`, `database_name: autoboat-events`, `database_id: REPLACE_ME_D1_DATABASE_ID`, `migrations_dir: migrations`, `remote: true`); `src/test/worker/eventStoreConfig.test.ts:48-64` | PASS |
| Placeholder cannot silently act as real id; README says to replace it with the id from `wrangler d1 create` | `src/test/worker/eventStoreConfig.test.ts:59-64`; `worker/README.md:778-781`, `:1214-1226`, `:1421`; warning comment `worker/wrangler.jsonc:222-225` | PASS |
| Migration applies to a fresh local D1 and creates round-trippable storage + store state fields | Live: `wrangler d1 migrations apply --local --persist-to /tmp/qa-d1-persist` (7 commands, exit 0) and `wrangler d1 execute` round-trip of all columns, `store_state` (seeded, seeded_at, fetched_at, audit_watermark, last_reconcile, last_error), `pending_vanished`. SQL: `worker/migrations/0000_create_event_store.sql:4-47`; `src/test/worker/eventStoreConfig.test.ts:75-87` | PASS |
| No secrets in `wrangler.jsonc` or migrations | grep of `worker/wrangler.jsonc` shows only public vars and comments; migration is DDL only | PASS |
| Config test asserts binding name matches code and migrations dir exists (galleryConfig pattern) | `src/test/worker/eventStoreConfig.test.ts:48-91` (also asserts `Env` has `EVENTS_DB: D1Database`); `src/test/worker/galleryConfig.test.ts:49-58` `_DB` suffix added, test at `:99-114` passes | PASS |
| `EVENTS_KV` remains bound for gallery keys | `worker/wrangler.jsonc:251-258`; `src/test/worker/eventStoreConfig.test.ts:66-69`; `src/test/worker/galleryConfig.test.ts:93-97` | PASS |

### S001-2 - D1 event store module and round-trip parity (R2, R3, R9)

| Criterion | Evidence | Status |
|---|---|---|
| Read all, upsert/replace, delete by id, load/save state | `worker/src/eventStore.ts:416,432,438,453,491,497`; `src/test/worker/eventStore.test.ts:317-465` (empty, insert, update keeping `created_at`, delete removes row + pending row with no state write, full read) | PASS |
| Every `CalendarEvent` field round-trips losslessly | `src/test/worker/eventStore.test.ts:131-203` (seriesStart, stopOn, cancelledDates, channelId, audience, recurrenceRule, image, userCount, status, nullable fields; NULL means property absent) | PASS |
| `fetchedAt` persisted; freshness and X-Cache behave as before | `worker/src/eventStore.ts:310-314`; `src/test/worker/eventStore.test.ts:248-264`; `src/test/worker/routes.test.ts:828-943` (`X-Cache` HIT/MISS, stale refetch) | PASS |
| Merge/retention parity (fresh wins, unbounded default, completed rewrite, canceled kept, audit deletion, vanished removable, malformed dropped, `RETENTION_DAYS`, ceiling, sorted) | `src/test/worker/archive.test.ts:42 tests` (`mergeArchive` 57-332, vanished 333-378, helpers 379-427); `src/test/worker/eventStoreReconcile.test.ts:499-540`; `src/test/worker/routes.test.ts:284-540,541-770` | PASS |
| Prepared/bound SQL only; no event data interpolated | `worker/src/eventStore.ts:155-192` module constants with `?`; `src/test/worker/eventStore.test.ts:106-128,671-749` (binds all 19 upsert values, asserts no bound value appears in SQL text) | PASS |
| Unit tests cover empty store, insert, update, delete, full read, freshness, merge rules with a test D1 double | `src/test/worker/d1Fake.ts` (strict in-memory double, throws on unknown SQL, transactional batch); `src/test/worker/eventStore.test.ts` (45 tests); `src/test/worker/eventStore.test.ts:751-770` (double strictness/rollback) | PASS |

### S001-3 - Event routes read and refresh through D1 (R2, R3, R4, R9)

| Criterion | Evidence | Status |
|---|---|---|
| `/events`, `/calendar.ics`, `/officers/events`, `/officers/calendar.ics` load through shared D1 loader | `worker/src/routes/events.ts:111-119` (`loadEvents` -> `refreshEventStore`), `:150` `handleGetEvents`, `:195` `handleGetIcs`; `worker/src/eventStoreSync.ts:166-189`; `src/test/worker/eventParity.test.ts` 32 tests drive all four routes; `src/test/worker/routes.test.ts:208-282` | PASS |
| Fresh read (< TTL) returns `X-Cache: HIT` with zero Discord fetches and zero D1 writes | `src/test/worker/eventStoreReconcile.test.ts:165-184` (HIT, no fetch, `writeCount` 0, 1 batch); `src/test/worker/routes.test.ts:846-909,982-1002`; `src/test/worker/eventParity.test.ts:378` `expectFreshHit` on each route | PASS |
| Stale read fetches Discord, reads audit deletions, merges, persists once, returns MISS | `worker/src/eventStoreSync.ts:174-188`; `src/test/worker/eventStoreReconcile.test.ts:197-236`; `src/test/worker/routes.test.ts:945-1047` (one persist sequence; 1 Discord event GET + 1 audit GET) | PASS |
| Audience gating, `?channels=`, trailing-slash, CORS, Cache-Control, X-Audience, X-Audience-Configured, .ics format/refresh unchanged; existing suites pass | `src/test/worker/routes.test.ts:208-282,771-826,1163-1440`; `src/test/worker/eventParity.test.ts:536-931` (headers, CORS, preflight, 405, trailing slash, channels filter, ICS bytes, REFRESH-INTERVAL/X-PUBLISHED-TTL at `:468-469`); `src/test/worker/channel-filter.test.ts` 20 tests; `src/test/worker/audience.test.ts`, `audience-filter.test.ts`, `ics.test.ts` all pass | PASS |
| `/audiences` unchanged | `worker/src/routes/events.ts:238-287`; `src/test/worker/routes.test.ts:1190-1240` | PASS |
| Unbound `EVENTS_DB` or query throw -> 502 upstream error, no empty 200, no mutation | `worker/src/routes/events.ts:155-161,199-206`; `src/test/worker/routes.test.ts:1086-1161` (all four routes 502 `{"error":"discord upstream unavailable"}` with `Cache-Control: no-store`; D1 read error 502; Discord fetch failure 502 with zero writes; fresh store still 200 during Discord outage; persist failure keeps 200 and logs); `src/test/worker/eventStoreSafety.test.ts:280-329` | PASS |

### S001-4 - Authority gate and safety rules on D1 (R5)

| Criterion | Evidence | Status |
|---|---|---|
| Seeded marker; until set, D1 not authoritative (reconcile skips; status reports unseeded with remedy naming seed command) | `worker/migrations/0000_create_event_store.sql:30-41` (starts 0); `worker/src/eventStoreSync.ts:184,232`; `worker/src/eventStore.ts:147,535`; `src/test/worker/eventStoreSafety.test.ts:223-277,760-787`; `src/test/worker/eventStore.test.ts:648-656` | PASS |
| Failed/partial Discord read never writes, truncates, deletes events | `worker/src/eventStoreSync.ts:240-250` (persistLastError only); `src/test/worker/eventStoreSafety.test.ts:279-454` (stale read 502 no writes, thrown fetch 502, malformed payload rejected, reconcile Discord fail records lastError only, audit fail leaves events/watermark untouched, D1 write failure keeps existing rows) | PASS |
| No write while `audienceIsConfigured` false; seed/reconcile refuse with clear message | `worker/src/eventStoreSync.ts:184,237`; `worker/src/eventSeed.ts:108-110,274-276`; `src/test/worker/eventStoreSafety.test.ts:456-565` (refresh no persist; reconcile fixed skip reason; runSeed/seedEventStore zero D1 writes; routes 200 `[]` with header false) | PASS |
| Seed idempotent/resumable, writes only missing/changed, never deletes/truncates | `worker/src/eventSeed.ts:285-333`; `src/test/worker/eventSeed.test.ts:312-392,369-392,801-832`; `src/test/worker/eventStoreSafety.test.ts:632-727` (existing-extra preserved, zero delete-event, rerun zero upserts) | PASS |
| Channel-scoped logic removed (channel-moved invalidation, known message ids) | greps in section 2 (zero hits); deleted modules; `src/test/worker/eventStoreConfig.test.ts:71-72` | PASS |
| Tests assert each safety rule (ported from archiveChannel.routes.test.ts) | `src/test/worker/eventStoreSafety.test.ts` (32 tests: rule 1/2/3, seed, status, persistence across fresh invocation, removed routes 404, cron logs no event data) | PASS |

### S001-5 - One-time seed from KV cache, live Discord, audit log (R5, R6)

| Criterion | Evidence | Status |
|---|---|---|
| Documented non-HTTP operator entry point; testable function shared with script | `worker/scripts/event-store.mjs` (thin wrapper); `worker/src/eventStoreCli.ts:168-230`; `worker/package.json:13-14`; `src/test/worker/eventStoreCli.test.ts:626-654` (script wiring); README step 6 (`worker/README.md:1254-1274`) and step 8 (`:1293-1302`); no HTTP route (`worker/src/index.ts:71-88`) | PASS |
| Target = merge(legacy KV `events:v2`, live Discord classified with audience config, audit-log type 102 deletions) | `worker/src/eventSeed.ts:177-194,410-460`; `src/test/worker/eventSeed.test.ts:236-311,670-747` (KV-only, live-only, union/dupes, audience classification, audit pass-through, audit warn) | PASS |
| Writes every target event, verifies every id before seeding, reports counts/missing ids/remedy, exits non-zero on failure | `worker/src/eventSeed.ts:273-401`; `src/test/worker/eventSeed.test.ts:394-433` (missing ids, seeded unset, lastError, remedy); `src/test/worker/eventStoreCli.test.ts:230-313` (exit 0 success, exit 1 refusal/incomplete/write failure); `worker/src/eventSeed.ts:463-489` report | PASS |
| Repeat runs add only missing events; never deletes/truncates | `src/test/worker/eventSeed.test.ts:337-392,801-832`; `src/test/worker/eventStoreSafety.test.ts:632-727` | PASS |
| Refusals: invalid audience config, Discord unavailable, partial read never writes | `worker/src/eventSeed.ts:411-431`; `src/test/worker/eventSeed.test.ts:462-486,569-668`; `src/test/worker/eventStoreSafety.test.ts:495-518,568-631` | PASS |
| After seed, KV-only legacy events no longer in Discord are served by `/events` and `/calendar.ics` | `/events`: `src/test/worker/eventStoreSafety.test.ts:791-838` (legacy-only `legacy-1` + live `live-1`, fresh HIT, zero writes). `/calendar.ics`: shared loader (`worker/src/routes/events.ts:111-119,195-234`) and D1-stored event rendering via `/calendar.ics` covered by `src/test/worker/eventParity.test.ts:768-812` (past completed event in ICS) and `src/test/worker/eventStoreSafety.test.ts:242-262`. No single test asserts the KV-only id specifically through `.ics` (see residual risks). | PASS (with note) |
| Normal routes do not read/write `events:v2`; legacy read confined to seed; README documents optional cleanup | Section 2 searches 4-6; `worker/README.md:1293-1302` (`wrangler kv key delete events:v2 --binding EVENTS_KV --remote`), `:786-787` | PASS |
| Tests cover KV-only, live-only, union+dupes, idempotent rerun, missing-id, all refusal cases | `src/test/worker/eventSeed.test.ts` (42 tests), `src/test/worker/eventStoreSafety.test.ts:567-727` | PASS |

### S001-6 - Officer create/delete persistence through D1 (R8)

| Criterion | Evidence | Status |
|---|---|---|
| `POST /manage/events` keeps auth, Discord create, validation, `201 { event, officerOnly }`; success stores normalized event so next read includes it | `worker/src/routes/manage.ts:274-321`; `src/test/worker/eventCreate.routes.test.ts:454-827` (incl. `:685` persists and visible on next fresh read with zero Discord calls, `:707` does not bump fetched_at, `:721` preserves existing rows) | PASS |
| `DELETE /manage/events/{id}` keeps auth, Discord delete, error mapping, `200 { deleted: id }`; success removes from D1, not resurrected | `worker/src/routes/manage.ts:324-347`; `src/test/worker/eventCreate.routes.test.ts:877-1103` (incl. `:933` row removed and later read/refresh do not resurrect, `:959` keeps fetched_at, `:973` absent id no-op) | PASS |
| D1 failure after Discord success is logged, repaired by next reconcile, response unchanged | `worker/src/routes/manage.ts:245-270`; `src/test/worker/eventCreate.routes.test.ts:821-831` (create 201 + log), `:1063-1074` (delete 200 + log); repair path: `src/test/worker/eventStoreReconcile.test.ts:442-481` (reconcile drops audit-deleted ids) and `:197-236` (stale refresh merges fresh events) | PASS |
| Audit-log deletions remove id from D1 on next refresh/reconcile | `src/test/worker/routes.test.ts:616-770`; `src/test/worker/eventStoreReconcile.test.ts:237-253,442-481` | PASS |
| Existing EventCreator/eventManage tests pass (minus reconcileArchive tests); worker route tests for create/delete on D1 added | `src/test/components/EventCreator.test.tsx` (27 tests) pass; `src/test/lib/eventManage.test.ts` has no reconcile references; `src/test/worker/eventCreate.routes.test.ts` (72 tests) | PASS |

### S001-7 - Cron reconcile with persisted state and observability (R10, R11)

| Criterion | Evidence | Status |
|---|---|---|
| `*/15` scheduled job runs D1 reconcile; `*/5` gallery unchanged; jobs independently guarded | `worker/src/index.ts:232-279` (gallery guarded by `cron !== "*/15 * * * *"` at `:235`; reconcile guarded by `cron !== "*/5 * * * *"` at `:258`, calls `reconcileEventStore` at `:260`; gallery branch is identical to main in `git diff`); `worker/wrangler.jsonc:168-183`; `src/test/worker/eventStoreSafety.test.ts:928-1001` exercises `worker.scheduled` for `*/15` (code inspection for the `*/5` guard - see residual risks) | PASS (with note) |
| Reconcile fetches live, pages audit from persisted watermark, merges, updates pending-vanished, drops confirmed-vanished via `VANISH_CONFIRM_MS` two-read rule, persists events + lastReconcile/lastError/auditWatermark/pending | `worker/src/eventStoreSync.ts:227-282`; `src/test/worker/eventStoreReconcile.test.ts:442-592` (watermark advance, preserve previous, two-read vanished across reconciles, reappearing clears, no-op writes state only, D1 error propagates); `src/test/worker/audit.test.ts:106-165` (watermark paging helpers) | PASS |
| Audit watermark advances only on successful audit read; failed read leaves events/watermark intact and records lastError | `worker/src/eventStoreSync.ts:251-257`; `src/test/worker/eventStoreReconcile.test.ts:417-441`; `src/test/worker/eventStoreSafety.test.ts:386-410` | PASS |
| Worker-testable status loader returns persisted state (seeded, eventCount, lastReconcile, lastError, pending vanished, warnings); no event data/secrets logged | `worker/src/eventStore.ts:514-548`; `src/test/worker/eventStore.test.ts:614-669`; `src/test/worker/eventStoreSafety.test.ts:729-787` (exact payload; serialized output excludes event data) | PASS |
| Cron logs concise per-run summary (counts, skipped reasons, errors); no-op leaves state consistent without destructive writes | `worker/src/index.ts:261-277`; `src/test/worker/eventStoreReconcile.test.ts:555-579` (no-op: only delete-pending + upsert-state, no event writes); `src/test/worker/eventStoreSafety.test.ts:928-1001` (exact log lines; no event name/description/id/token) | PASS |
| Persisted state survives isolate restart (fresh invocation reads saved watermark/pending state) | `src/test/worker/eventStoreSafety.test.ts:790-901` (`rehydrate` builds a fresh env + D1 double from the snapshot; seed state, reconcile state incl. pending vanished + watermark, and lastError all survive) | PASS |
| No HTTP route exposes reconcile/health: `/archive/health`, `/manage/archive/seed`, `/manage/archive/reconcile` return 404 | `worker/src/index.ts:71-88`; `src/test/worker/routes.test.ts:1254-1260`; `src/test/worker/eventStoreSafety.test.ts:903-925` (404 `{"error":"not found"}`, zero D1 statements, zero Discord calls) | PASS |
| Tests cover watermark persistence, two-read vanished deletion, no-op reconcile, skipped reasons, status loader | `src/test/worker/eventStoreReconcile.test.ts` (26 tests); `src/test/worker/eventStoreSafety.test.ts`; `src/test/worker/eventStore.test.ts:614-669` | PASS |

### S001-8 - Removal of archive routes/code/KV events cache/ArchiveRefresh UI (R12, R14)

| Criterion | Evidence | Status |
|---|---|---|
| Archive modules and route handler deleted; channel-only tests replaced | Section 2 search 7 (all absent); `src/test/worker/d1Fake.ts` + D1 suites replace them | PASS |
| Route table/handlers remove the three archive paths; 404; `clearArchiveProbeCache` and archive re-exports removed | `worker/src/index.ts` (search 3; exports line 55); tests `routes.test.ts:1254`, `eventStoreSafety.test.ts:904` | PASS |
| `ARCHIVE_CHANNEL_ID`, `ARCHIVE_STATUS_KV_KEY`, `ARCHIVE_SEEDED_KEY`, `EVENTS_KV_KEY`, `messageIds`/`messageIdsChannelId` removed from env/config/code | Section 2 searches 1 and 4; `worker/src/routes/shared.ts:1-180` | PASS |
| `EVENTS_KV` used only by gallery code; no event or manage route touches KV | Section 2 search 6 | PASS |
| `ArchiveRefresh.tsx` + test deleted; `reconcileArchive`/`ArchiveReconcileResult` and tests removed; Calendar.tsx import/render removed; `.calendar-archive-refresh*` CSS/keyframes removed; no unused imports/tokens | Files absent; `src/lib/eventManage.ts` diff removes both; `src/pages/Calendar.tsx` diff removes import and render; `src/app.css` diff removes 81 lines incl. keyframes + reduced-motion + both comments; greps empty; `bun run check` and root `tsc` clean | PASS |
| Worker route tests updated to D1 double and pass; no skipped archive tests | All 81 suites / 1908 tests pass; no archive skip markers (only pre-existing conditional docsRepo skips in `docsPlaceholder.test.ts`, unrelated) | PASS |
| Repo search for the removal terms finds no runtime hits | Section 2 searches 1-5 | PASS |
| Gallery KV, metrics caching, OAuth/session, `/audiences`, `/manage/events*` untouched and passing | `gallery*.test.ts` (9 files), `metrics.test.ts` (30), `oauthRedirect.test.ts` (25), `session.test.ts` (15), `permissions.test.ts`, `audience*.test.ts`, `routes.test.ts:1190-1240`, `eventCreate.routes.test.ts` all pass | PASS |

### S001-9 - Operator docs, setup path, instruction sync (R7, R13)

| Criterion | Evidence | Status |
|---|---|---|
| `worker/README.md` architecture shows D1; routes table drops archive routes; config ref drops archive keys; ArchiveRefresh/Update archive no longer documented | `worker/README.md:1-48` (D1 architecture), `:49-76` (routes table, no archive rows), `:714-805` (configuration reference; grep: no `ARCHIVE_CHANNEL_ID`/`archive:seeded`/`archive:status`), grep for `Update archive`/`ArchiveRefresh` in README: none | PASS |
| D1 setup section with exact steps (create, paste id, migrations --local/--remote, deploy, seed, verify via route JSON + status, optional `events:v2` cleanup) | `worker/README.md:1204-1302` (steps 1-8; `wrangler d1 create`, `REPLACE_ME_D1_DATABASE_ID`, `--local` at `:1234`, `--remote` at `:1243`, deploy `:1249`, `events:seed` `:1259-1260`, verify `:1275-1291`, cleanup `:1293-1302`) | PASS |
| Troubleshooting covers missing/unbound D1, unapplied migrations, unseeded store, audience refusal, Discord unavailable, where to see reconcile state | `worker/README.md:1415-1430` (rows for each; reconcile state row names cron logs + `events:status`) | PASS |
| Archive-channel sections removed; bot permission notes list only `VIEW_CHANNEL`, `VIEW_AUDIT_LOG` | `worker/README.md:583-598` (two permissions; NOTE says old message permissions no longer needed); no message-format/setup/operations/known-id/channel-changed sections remain (grep) | PASS |
| `AGENTS.md` structure, event architecture, config, tests listing updated for D1; no active archive-channel/ArchiveRefresh/KV events wording | `AGENTS.md:100-125`, `:202-204`, `:249`; grep for ArchiveRefresh/reconcileArchive/archive:seeded/archive:status/ARCHIVE_CHANNEL_ID: none | PASS |
| `.github/instructions/discord-events.instructions.md` frontmatter, architecture, env, tests, archive section updated; audience/recurrence/cancellation/Stop-On/OAuth/channel-filter sections intact | Frontmatter `:3`; headings `:19` Architecture, `:271` audience, `:392` .ics, `:446` channel filter, `:474` recurrence, `:546` cancellation, `:631` Stop-On, `:685` callback limit, `:706` create events, `:810` The event store (D1), `:1039` env config, `:1108` Tests. `:826-828` states archive channel/routes/ArchiveRefresh removed | PASS |
| Local development shows applying migrations locally before `wrangler dev` | `worker/README.md:637-664` (`npx wrangler d1 migrations apply autoboat-events --local` at `:645`, then `wrangler dev`, then local `events:seed`/`events:status`) | PASS |

### S001-10 - Verification, CI gates, cutover smoke checks (R15, R14)

| Criterion | Evidence | Status |
|---|---|---|
| `bun run test` passes with D1 doubles covering store, routes, seed, reconcile, state loader, create/delete, parity fixtures | Section 1: 81 suites, 1908 tests pass. D1 suites: `d1Fake.ts`, `eventStore.test.ts`, `eventStoreReconcile.test.ts`, `eventSeed.test.ts`, `eventStoreCli.test.ts`, `eventStoreSafety.test.ts`, `eventStoreConfig.test.ts`, `eventParity.test.ts`, `routes.test.ts`, `eventCreate.routes.test.ts`, `channel-filter.test.ts` | PASS |
| Root check, root tsc, worker check, worker tsc, build pass | Section 1 (all exit 0) | PASS |
| Parity fixtures (past retained, rolled start + `seriesStart`, cancelled dates, Stop-On, officer/public split, channel filter) identical JSON and .ics | `src/test/worker/eventParity.test.ts` 32 tests: fixture sanity `:504-535`, `/events` `:536-619`, `/officers/events` `:621-658`, channels filter `:660-765`, `/calendar.ics` `:767-853`, `/officers/calendar.ics` `:858-915`, protocol `:917-933` | PASS |
| Post-deploy smoke checklist documented: `/events` 200 with history, `/calendar.ics` 200, `/officers/events` includes past, `/archive/health` and `/manage/archive/*` 404, store status seeded, cron logs show reconciles | `worker/README.md:1275-1291` (curl lines for `/events`, `/officers/events`, `/calendar.ics`, `/archive/health` 404, `/manage/archive/seed` 404, status seeded); `:1312-1318` (cron log lines and `wrangler tail`); `:1429` (how to see reconcile state). Note: step 7 has curl lines for health and seed (not a separate reconcile line), and the sentence says "The old archive routes return 404"; tests assert all three. T-022 (001-20) owns executing the checklist post-deploy. | PASS |
| Human sign-off recorded before deploy; rollback/data-export addressed in release plan | Deferred by design to the sign-off and deploy gates: `state.json.signoff.status` is `pending` and `delivery/release/` is empty (T-022 depends on T-020 critic, T-021 security, and human sign-off). Rollback/data-export consideration is already documented in `worker/README.md:1330-1334` (`wrangler d1 export autoboat-events --remote --output d1-events-backup.sql`; keep `events:v2` and old archive channel until soak passes). | DEFERRED (downstream gate, not a QA failure) |

## 4. Residual risks and non-blocking notes

1. Cron guard test dropped during port (robustness gap, non-blocking). On main,
   `src/test/worker/archiveChannel.routes.test.ts` had a "scheduled cron dispatch" block with three
   tests: `*/5` runs only gallery, `*/15` runs only reconcile, and absent `cron` runs both.
   `archiveChannel.routes.test.ts` was deleted as required; the new
   `eventStoreSafety.test.ts` covers only the `*/15` cron (3 tests at `:928-1001`). The
   `*/5` guard and the absent-cron path are verified by code inspection (`worker/src/index.ts:235`
   and `:258`, with the gallery branch byte-identical to main in the diff), not by a test. Suggested
   follow-up (critic or a small test addition): port the `*/5`-only and no-cron assertions to
   `eventStoreSafety.test.ts`.
2. `/calendar.ics` after seed (minor coverage gap, non-blocking). S001-5 says legacy-KV-only events
   are served by `/events` and `/calendar.ics`; the seeded legacy-only event is asserted only on
   `/events` (`eventStoreSafety.test.ts:791-838`). `/calendar.ics` shares the same loader
   (`worker/src/routes/events.ts:111-119,195-234`), D1-stored events render in `.ics` in
   `eventParity.test.ts:768-812`, and unseeded merged data renders in `.ics` in
   `eventStoreSafety.test.ts:242-262`, so the behavior holds, but no single test checks the KV-only
   id through `.ics`.
3. Stale prose comments referencing the removed archive channel (non-blocking). `worker/src/events.ts:94`
   says "The archive channel stores `canonicalRecord(event)` and diffs it on every reconcile" (the
   symbol `canonicalRecord` no longer exists; change detection is now `canonicalEvent` in
   `eventStore.ts`). `worker/src/eventStoreSync.ts:16` says "the same three the archive channel
   enforced", and `worker/src/audit.ts` header/other comments still say "the archive". These are
   comments only, no runtime references.
4. Spec body vs plan on moved helpers (resolved, non-blocking). `001-d1-event-store.md` section 3 and
   Decision 15 say `VANISH_CONFIRM_MS`, `confirmedVanished`, `nextMissingSince` move into `archive.ts`;
   `tasks.md` rows 001-3 and 001-7 say `eventStoreSync.ts`, and the code, AGENTS.md, and
   discord-events.instructions.md all place them in `eventStoreSync.ts`. Code matches the task plan.
5. Placeholder id rejection on real deploy (environmental). `wrangler deploy --dry-run` accepts
   `REPLACE_ME_D1_DATABASE_ID`. Cloudflare-side rejection and the real `d1 create` / `--remote`
   migration / `events:seed` against production cannot be verified locally and belong to T-022's
   smoke checks.
6. `src/test/worker` typechecking (pre-existing). Root `tsc` excludes it and worker `tsc` includes
   only `src`, so worker test files rely on Jest's SWC transform. Same as before this feature.
7. S001-10 sign-off and release-plan item is deferred to the sign-off/deploy phase (T-022) as noted
   in the matrix; it cannot be completed during QA by design.

No functional failures or acceptance gaps were found. Working tree was clean at validation
(HEAD e347846); no code, tests, docs, or config were modified by this QA task.

## 5. Verdict

PASS. All S001-1 through S001-9 acceptance criteria are verified with passing tests, code/config
line references, live local D1 checks, and repo-search evidence. S001-10's code, test, parity, gate,
and smoke-checklist criteria are verified; its human sign-off and release-plan clause is deferred to
the downstream sign-off/deploy gate by design. The T-019 acceptance criteria (gates pass, repo search
clean outside the seed path, QA result in `delivery/results/`) are met.
