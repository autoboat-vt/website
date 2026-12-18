# Stories - 001 D1 event store

Slices of `specs/prd.md` into testable stories for moving the Worker's event history
from the Discord archive channel plus KV cache into a Cloudflare D1 database, and
removing the archive-channel code, routes, KV events cache, and ArchiveRefresh UI.

## Story index

| Story | Title | Priority | Requirements |
|---|---|---|---|
| S001-1 | Provision D1 binding config and schema migration | Must | R1 |
| S001-2 | D1 event store module and round-trip parity | Must | R2, R3, R9 |
| S001-3 | Event routes read and refresh through D1 | Must | R2, R3, R4, R9 |
| S001-4 | Authority gate and safety rules on D1 | Must | R5 |
| S001-5 | One-time seed from KV cache, live Discord, and audit log | Must | R5, R6 |
| S001-6 | Officer create/delete persistence through D1 | Must | R8 |
| S001-7 | Cron reconcile with persisted state and observability | Must | R10, R11 |
| S001-8 | Remove archive routes, archive-channel code, KV events cache, and ArchiveRefresh UI | Must | R12, R14 |
| S001-9 | Operator docs, setup path, and instruction sync | Must | R7, R13 |
| S001-10 | Verification, CI gates, and cutover smoke checks | Must | R15, R14 |

## S001-1 - Provision D1 binding config and schema migration

- Priority: Must
- Requirements: R1

As a Worker operator, I want a committed D1 binding placeholder and migration SQL so
I can create the database and apply the schema without guessing.

Acceptance criteria:

- [ ] `worker/wrangler.jsonc` declares a D1 binding for the events store with a
      binding name, database name, clearly marked placeholder `database_id`, and a
      `migrations_dir` pointing at the committed migration folder.
- [ ] The placeholder cannot silently act as a real database id; `worker/README.md`
      says to replace it with the id printed by `wrangler d1 create`.
- [ ] SQL under `worker/migrations/` applies cleanly to a fresh local D1
      (`wrangler d1 migrations apply <db> --local`) and creates storage that can
      round-trip every `CalendarEvent` field and persist store state (seeded marker,
      fetchedAt, audit watermark, pending vanished tracking, lastReconcile,
      lastError).
- [ ] No secrets are committed in `wrangler.jsonc` or migrations.
- [ ] A config test asserts the binding name used by Worker code matches
      `wrangler.jsonc` and that the migrations directory exists (same pattern as
      `src/test/worker/galleryConfig.test.ts`).
- [ ] `EVENTS_KV` remains bound for gallery keys.

## S001-2 - D1 event store module and round-trip parity

- Priority: Must
- Requirements: R2, R3, R9

As the Worker, I need a D1-backed event store module whose merge and retention
behavior matches the current archive rules so history stays correct.

Acceptance criteria:

- [ ] The store module can read all stored events, upsert/replace events, delete an
      event by id, and load/save store state.
- [ ] Every `CalendarEvent` field round-trips losslessly (including `seriesStart`
      when present, `stopOn`, `cancelledDates`, `channelId`, `audience`,
      `recurrenceRule`, `image`, `userCount`, `status`).
- [ ] `fetchedAt` is persisted so freshness (`now - fetchedAt < CACHE_TTL_SECONDS`)
      and `X-Cache: HIT|MISS` behave as before.
- [ ] Merge/retention parity: fresh wins by id; default retention is unbounded;
      ended dropped events become `completed`; `canceled` stays `canceled`; not-yet-
      ended dropped events keep status; audit-log deleted ids absent from live are
      removed; confirmed-vanished upcoming events are removable by id; malformed
      events are dropped; `RETENTION_DAYS` option works; `MAX_ARCHIVED_EVENTS`
      ceiling holds; result is sorted by start time.
- [ ] SQL uses prepared/bound parameters; no event data is interpolated into SQL.
- [ ] Unit tests cover empty store, insert, update, delete, full read, freshness,
      and the merge rules using a test D1 double.

## S001-3 - Event routes read and refresh through D1

- Priority: Must
- Requirements: R2, R3, R4, R9

As a calendar visitor or subscriber, I want the event routes to serve the same data
from D1 with the same headers, filters, and error behavior.

Acceptance criteria:

- [ ] `/events`, `/calendar.ics`, `/officers/events`, and `/officers/calendar.ics`
      load through the D1-backed shared loader; JSON and `.ics` use the same loaded
      set.
- [ ] A fresh D1 read (< `CACHE_TTL_SECONDS`) returns `X-Cache: HIT` with zero
      Discord fetches and zero D1 writes.
- [ ] A stale read fetches Discord scheduled events, reads audit-log deletions,
      merges with stored D1 events, persists the result once, and returns
      `X-Cache: MISS`.
- [ ] Audience gating, `?channels=` filtering, trailing-slash normalization, CORS,
      `Cache-Control`, `X-Audience`, `X-Audience-Configured`, and `.ics` format and
      refresh interval are unchanged; existing route, ics, audience, and channel-
      filter tests pass against the D1 path.
- [ ] `/audiences` is unchanged.
- [ ] When the D1 binding is missing or a query throws, event routes return the
      existing 502 upstream error and do not return an empty 200 list or mutate
      stored events.

## S001-4 - Authority gate and safety rules on D1

- Priority: Must
- Requirements: R5

As a maintainer, I want the store's safety rules preserved so a misconfigured deploy
cannot erase history or leak officer events.

Acceptance criteria:

- [ ] Store state records a seeded marker; until it is set, D1 is not treated as
      authoritative (reconcile does not run; the store state reports unseeded with a
      remedy naming the seed command).
- [ ] A failed or partial Discord read never writes, truncates, or deletes stored
      events; existing stored events remain intact.
- [ ] No event-store write occurs while `audienceIsConfigured` is false; the seed
      and reconcile refuse with a clear error/log message.
- [ ] Seed is idempotent and resumable: repeat runs write only missing/changed
      events and never delete or truncate.
- [ ] Channel-scoped logic (channel-moved invalidation, known message ids) is
      removed because D1 is not scoped to a Discord channel.
- [ ] Tests assert each safety rule (port the assertions from
      `src/test/worker/archiveChannel.routes.test.ts` to the D1 store/seed/reconcile
      paths).

## S001-5 - One-time seed from KV cache, live Discord, and audit log

- Priority: Must
- Requirements: R5, R6

As a Worker operator, I want a one-time seed command that moves existing history
into D1 so past events survive the switch.

Acceptance criteria:

- [ ] The seed is a documented non-HTTP operator entry point (no HTTP route);
      the seed logic is a testable function shared with the command/script.
- [ ] The seed computes the target set from the merge of the legacy KV
      `events:v2` cache (when present), live Discord scheduled events classified
      with the current audience config, and audit-log type 102 deletions.
- [ ] The seed writes every target event to D1, verifies every target id is
      persisted, and sets the seeded marker only when complete; it reports counts
      and any missing ids with a remedy, and exits non-zero on failure.
- [ ] Repeat runs add only missing events; seed never deletes or truncates.
- [ ] Refusals: refuses when audience config is invalid; refuses when Discord is
      unavailable; never writes from a partial Discord read.
- [ ] After a successful seed, events that existed only in the legacy KV cache and
      are no longer in Discord are served by `/events` and `/calendar.ics`.
- [ ] Normal event routes do not read or write `events:v2`; the legacy KV read is
      confined to the seed path and `worker/README.md` documents optional cleanup of
      the old key.
- [ ] Tests cover KV-only history, live-only events, union with duplicates,
      idempotent rerun, missing-id reporting, and all refusal cases.

## S001-6 - Officer create/delete persistence through D1

- Priority: Must
- Requirements: R8

As an officer, I want events I add or delete on the website to take effect
immediately in the stored history and never come back after deletion.

Acceptance criteria:

- [ ] `POST /manage/events` keeps its auth gate, Discord create, validation, and
      `201 { event, officerOnly }` response; on success the normalized event is
      stored in D1 so the next `/events` or `.ics` read includes it.
- [ ] `DELETE /manage/events/{id}` keeps its auth gate, Discord delete, error
      mapping, and `200 { deleted: id }` response; on success the event is removed
      from D1 and is not resurrected by a later reconcile.
- [ ] A D1 failure after a successful Discord call is logged and repaired by the
      next reconcile without converting the Discord success into an error response.
- [ ] Audit-log deletions also remove the id from D1 on the next refresh or
      reconcile.
- [ ] Existing `EventCreator` / `eventManage` tests pass (minus the removed
      `reconcileArchive` tests); Worker route tests for create and delete against
      the D1 store are added.

## S001-7 - Cron reconcile with persisted state and observability

- Priority: Must
- Requirements: R10, R11

As a maintainer, I want the cron to reconcile D1, persist watermark/vanished state
across restarts, and make that state observable without a public health route.

Acceptance criteria:

- [ ] The `*/15 * * * *` scheduled job runs D1 reconcile; the `*/5` gallery job is
      unchanged and the two jobs remain independently guarded.
- [ ] Reconcile fetches live Discord events, pages the audit log from the persisted
      watermark, computes the merged set, updates pending-vanished timestamps, drops
      confirmed-vanished upcoming events using the existing `VANISH_CONFIRM_MS`
      two-read rule, and persists events plus `lastReconcile`, `lastError`,
      `auditWatermark`, and pending-vanished state.
- [ ] The audit watermark advances only on a successful audit read; a failed read
      leaves events and watermark intact and records `lastError`.
- [ ] A worker-testable function (store/reconcile status loader) returns the
      persisted state (seeded, event count, lastReconcile, lastError, pending
      vanished ids, warnings) for tests and operator scripts; no event data or
      secrets are logged.
- [ ] The cron logs a concise per-run summary (counts plus skipped reasons and
      errors); a no-op reconcile still leaves state consistent and performs no
      redundant destructive writes.
- [ ] Persisted state survives an isolate restart (a fresh invocation reads the
      saved watermark and pending-vanished state from D1).
- [ ] No HTTP route exposes reconcile or health state: `/archive/health`,
      `/manage/archive/seed`, and `/manage/archive/reconcile` return 404.
- [ ] Tests cover watermark persistence, two-read vanished deletion, no-op
      reconcile, skipped reasons, and the status-loader function.

## S001-8 - Remove archive routes, archive-channel code, KV events cache, and ArchiveRefresh UI

- Priority: Must
- Requirements: R12, R14

As a maintainer, I want the archive-channel code, archive routes, KV events cache,
and ArchiveRefresh UI removed so there is one event store and no dead machinery.

Acceptance criteria:

- [ ] `worker/src/archiveChannel.ts`, `worker/src/archiveDiscord.ts`,
      `worker/src/archiveSync.ts` (channel logic), and `worker/src/routes/archive.ts`
      are deleted; channel-only tests are replaced by D1 equivalents.
- [ ] The route table (`worker/src/index.ts`) and handlers remove `/archive/health`,
      `/manage/archive/seed`, and `/manage/archive/reconcile`; requests to those
      paths return 404; `clearArchiveProbeCache` and archive re-exports are removed.
- [ ] `ARCHIVE_CHANNEL_ID`, `ARCHIVE_STATUS_KV_KEY`, `ARCHIVE_SEEDED_KEY`,
      `EVENTS_KV_KEY` (except a clearly marked seed-only legacy import), and
      `messageIds` / `messageIdsChannelId` are removed from env types, config, code,
      and stored schema.
- [ ] `EVENTS_KV` is used only by gallery code; no event route or manage-event route
      touches KV.
- [ ] `src/components/ArchiveRefresh.tsx` and `src/test/components/ArchiveRefresh.test.tsx`
      are deleted; `reconcileArchive` and `ArchiveReconcileResult` (and their tests)
      are removed from `src/lib/eventManage.ts` / `src/test/lib/eventManage.test.ts`;
      the `ArchiveRefresh` import and render are removed from `src/pages/Calendar.tsx`;
      the `.calendar-archive-refresh*` CSS rules (including its media queries and
      keyframes) are removed from `src/app.css`; no unused imports or CSS tokens
      remain.
- [ ] Worker route tests (`routes.test.ts`, `archiveChannel.routes.test.ts`,
      `eventCreate.routes.test.ts`, and related suites) are updated to the D1 store
      double and pass; no skipped archive tests remain.
- [ ] Repo search for `ARCHIVE_CHANNEL_ID`, `archiveChannel`, `archiveDiscord`,
      `archiveSync`, `archive:seeded`, `archive:status`, `/archive/health`,
      `/manage/archive/`, `ArchiveRefresh`, `reconcileArchive`, and
      `calendar-archive-refresh` finds no runtime hits (docs updated in S001-9).
- [ ] Gallery KV behavior, metrics caching, OAuth/session flow, `/audiences`, and
      `/manage/events*` contracts are untouched and their test suites pass.

## S001-9 - Operator docs, setup path, and instruction sync

- Priority: Must
- Requirements: R7, R13

As an operator or future agent, I want the README and instruction files to describe
the D1 store accurately and remove the archive-channel instructions.

Acceptance criteria:

- [ ] `worker/README.md` architecture section shows D1 as the event store; routes
      table drops `/archive/health`, `/manage/archive/seed`, and
      `/manage/archive/reconcile`; configuration reference drops
      `ARCHIVE_CHANNEL_ID`, `archive:seeded:v1`, and `archive:status:v1`; the
      ArchiveRefresh/Update archive control is no longer documented.
- [ ] `worker/README.md` has a D1 setup section with exact steps: `wrangler d1
      create` -> paste `database_id` into `worker/wrangler.jsonc` -> `wrangler d1
      migrations apply <db> --local` for dev and `--remote` for production ->
      deploy -> run the documented seed command -> verify via route JSON and the
      store-status command/function -> optional legacy `events:v2` KV cleanup.
- [ ] Troubleshooting covers missing/unbound D1, unapplied migrations, unseeded
      store, audience configuration refusal, Discord unavailable, and where to see
      reconcile state (cron logs, status function/command).
- [ ] Archive-channel sections (message format, setup, operations, bot channel
      permissions, known-id and channel-changed behavior) are removed; the Discord
      bot permission notes list only what is still required (`VIEW_CHANNEL`,
      `VIEW_AUDIT_LOG`).
- [ ] `AGENTS.md` repository structure, event architecture, config, and test
      listing are updated for D1 and no longer describe the archive channel,
      archive routes, ArchiveRefresh, or KV events cache as active.
- [ ] `.github/instructions/discord-events.instructions.md` frontmatter,
      architecture, env configuration, tests, and archive-channel section are
      updated to the D1 store rules; audience, recurrence, cancellation, Stop-On,
      OAuth, and channel-filter sections stay intact.
- [ ] Local development instructions show applying migrations locally before
      `wrangler dev`.

## S001-10 - Verification, CI gates, and cutover smoke checks

- Priority: Must
- Requirements: R15, R14

As the team, I want proof that the D1 store is behaviorally equivalent and that the
deployment is ready for human sign-off.

Acceptance criteria:

- [ ] `bun run test` passes with D1 test doubles covering store, routes, seed,
      reconcile, state loader, and create/delete, plus parity fixtures.
- [ ] Root `bun run check`, root `tsc --noEmit`, worker `bun run check`, worker
      `tsc --noEmit`, and `bun run build` pass.
- [ ] Parity fixtures (past events retained, recurring series with rolled start and
      `seriesStart`, cancelled dates, Stop-On, officer/public split, channel
      filter) produce identical JSON and `.ics` output before and after the D1
      change.
- [ ] A post-deploy smoke checklist is documented for the deploy task: `/events`
      200 with expected history, `/calendar.ics` 200, `/officers/events` includes
      past events, `/archive/health` and `/manage/archive/*` return 404, the store
      status reports seeded, and cron logs show reconciles.
- [ ] Human sign-off (Product Owner, Security Team, Tech Lead) is recorded before
      deploy, and the rollback/data-export consideration from the PRD risks is
      addressed in the release plan.
