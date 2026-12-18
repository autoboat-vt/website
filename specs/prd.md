# PRD - D1 event store

## Summary

Move the Worker's authoritative event history from the officer-only Discord archive
channel plus the KV `events:v2` cache into a Cloudflare D1 database. D1 becomes the
single store behind `/events`, `/officers/events`, `/calendar.ics`, and
`/officers/calendar.ics`. The archive-channel implementation, all archive routes,
the KV events cache, and the ArchiveRefresh UI/clients that called them are removed.
Existing history is seeded once from the current KV cache, the live Discord
scheduled-events API, and the guild audit log. Because no D1 database exists yet,
this change ships a `wrangler.jsonc` D1 binding placeholder, committed migration
SQL, and operator setup docs in `worker/README.md`.

## Problem

Today the event history is split across two stores with a fragile sync on top:

- An officer-only Discord text channel is the authority; KV `events:v2` is a
  derived cache. The Worker keeps the channel in sync via a marker format, JSON
  records, per-message ids, a seeded flag, channel-moved invalidation, and paginated
  message reads/writes.
- Discord message creates are rate limited (roughly 5 per 5 seconds per channel),
  so seeding and repairs need bespoke retry/backoff handling.
- The bot needs extra channel permissions (`READ_MESSAGE_HISTORY`, `SEND_MESSAGES`,
  `MANAGE_MESSAGES`) and the team's event history lives inside a chat channel.
- KV stores the entire event set in one JSON value rewritten in full on every miss,
  with a manual `MAX_ARCHIVED_EVENTS` ceiling standing in for real storage.
- The archive-channel rules (three safety rules, known-id floor, channel-changed
  detection, YAML display block vs JSON record) are complex and only exist because
  the store is a chat channel.
- Three supporting surfaces exist only for the channel store: `/archive/health`,
  `/manage/archive/seed`, `/manage/archive/reconcile`, the officers-calendar
  "Update archive" control (`ArchiveRefresh`), its `reconcileArchive` client, and
  its CSS.

A relational D1 database removes the channel-sync layer and the KV blob, gives the
event history a single authoritative home, and keeps the existing calendar HTTP
contracts and website behavior intact.

## Users and stakeholders

| User | Needs |
|---|---|
| Team officers | Add and delete events from the website; see public and officer-only events, including past history. |
| Public visitors and calendar subscribers (Google/Apple/Outlook) | Same calendar and `.ics` feed content as before, including past events and subteam/channel filters. |
| Worker operator / maintainer | A clear path to create the D1 database, apply migrations, seed once, deploy, and observe reconcile state via logs/store state, with troubleshooting docs. |
| Website and API consumers | Unchanged `/events`, `/officers/*`, `/calendar.ics`, `/manage/events*` contracts. |

## Goals

- **G1 - Single authoritative store:** D1 holds all event history and reconcile
  state; the Worker reads and writes events through D1 only.
- **G2 - Behavior parity:** past-event retention, status transitions, recurrence
  and series settings, cancellations, Stop-On, audience gating, channel filtering,
  audit-log deletions, and confirmed-vanished deletion all behave as they do today.
- **G3 - Safe one-time seed:** existing history moves from the legacy KV cache plus
  live Discord plus the audit log into D1, with the existing safety rules preserved
  (never write from a partial read, never treat the store as authoritative before
  seeding completes, never write while audience config is invalid).
- **G4 - Complete removal:** archive-channel modules, all archive routes
  (`/archive/health`, `/manage/archive/seed`, `/manage/archive/reconcile`), the
  ArchiveRefresh UI and client, its CSS, configuration, tests, and docs are
  removed; KV is no longer used for events.
- **G5 - Operator path:** committed D1 binding placeholder, migration SQL, and
  documented `wrangler d1 create` -> migrations apply -> deploy/seed -> verify
  steps in `worker/README.md`.
- **G6 - Unchanged consumer surface:** no website UI changes beyond removing the
  ArchiveRefresh control and its CSS, and no public API shape changes for
  `/events`, `/officers/*`, `/calendar.ics`, `/manage/events*`.

## Non-goals

- Website UI, component, CSS, or routing changes other than the ArchiveRefresh
  removal listed in scope (no new UI, no redesign, no calendar behavior changes).
- Keeping or replacing the archive HTTP endpoints: `/archive/health`,
  `/manage/archive/seed`, and `/manage/archive/reconcile` are removed outright,
  with no HTTP health or reconcile replacement.
- Changing public API shapes: `/events`, `/officers/events`, `/calendar.ics`,
  `/officers/calendar.ics`, `/audiences`, `/manage/auth/*`, `/manage/session`,
  `/manage/events*`, `/manage/gallery*`.
- Changing KV usage for the gallery (`gallery:manifest:v1`, hidden list, order) or
  the metrics panel's in-memory cache.
- Moving gallery data or metrics to D1.
- Multi-region read replicas, D1 read replication, or a second caching tier for
  events.
- Changing Discord OAuth, session tokens, permission gating, or event-create
  validation rules.
- New event fields, calendar views, search, exports, or event-management UI.
- Recovering events lost before this change (seed covers only what exists in the
  legacy KV cache, live Discord, or the audit log).
- Tombstones: a deleted event still disappears rather than lingering as history.
- A general-purpose data import/export tool.

## Scope decisions (human-confirmed) and assumptions

- **Remove all archive routes (confirmed):** `GET /archive/health`,
  `POST /manage/archive/seed`, and `POST /manage/archive/reconcile` are removed
  from the route table and docs. There is no health/reconcile HTTP replacement.
- **Remove ArchiveRefresh UI (confirmed):** `src/components/ArchiveRefresh.tsx` and
  its test, the `reconcileArchive` client in `src/lib/eventManage.ts` and its
  tests, the `ArchiveRefresh` usage in `src/pages/Calendar.tsx`, and the
  `.calendar-archive-refresh*` CSS in `src/app.css` are removed.
- **Observability without a health route (confirmed):** reconcile state (audit
  watermark, pending-vanished confirmation timestamps, last reconcile timestamp,
  last error) is persisted in D1 and observable through cron/store logging or a
  Worker-testable function; it is not exposed on a public HTTP route.
- **Seed without an archive route (assumption):** the one-time seed is an
  operator-invoked documented command/script (e.g. under `worker/scripts/` using
  wrangler) or an equivalent non-HTTP entry point; the seed logic must be a
  testable function. Normal event routes never read or write legacy KV.
- **D1 database identity:** no database exists; `worker/wrangler.jsonc` commits a
  clearly marked placeholder `database_id` that the operator replaces after
  `wrangler d1 create`. Database name, binding name, and schema are chosen in the
  T-002 implementation spec and must match code and config tests.
- **KV namespace:** `EVENTS_KV` stays bound for gallery keys. The legacy
  `events:v2` value is read only by the one-time seed path and is not read or
  written by normal event routes after cutover.
- **D1 plan/tier:** operator confirms the Cloudflare account tier during deploy;
  the design must avoid per-request writes on fresh hits.

## Constraints

- Cloudflare Worker runtime with an `@cloudflare/workers-types` D1 binding; no new
  runtime dependency unless the T-002 spec justifies it.
- TypeScript strict options (`noUncheckedIndexedAccess`, `noUnusedLocals`, etc.);
  Biome check must pass with `--config-path=../biome.json` in `worker/`.
- No secrets in committed files; `wrangler.jsonc` holds public configuration only.
- Cost/freshness: a fresh read (< `CACHE_TTL_SECONDS`, 180 s) must not call Discord
  and must not write D1; a stale read refreshes once. The gallery KV write budget
  (~288 writes/day) must not be worsened.
- Existing CI gates must pass: root `bun run check`, `tsc --noEmit`, worker
  `bun run check` + `tsc --noEmit`, `bun run test`, `bun run build`.
- Deploy happens only after human sign-off (Product Owner, Security Team, Tech
  Lead).
- Preserve existing audience gating semantics: classification by
  `OFFICERS_CHANNEL_ID`; blank config fails closed.

## Requirements

Priority: Must = required for this feature; Should = expected, may be deferred only
with a recorded human decision.

| ID | Requirement | Priority | Measurable acceptance |
|---|---|---|---|
| R1 | D1 provisioning config and schema migration | Must | `worker/wrangler.jsonc` declares one D1 binding for events with a marked placeholder id and a migrations directory; `worker/migrations/` SQL applies cleanly to a fresh D1 and creates storage for events and store state (seeded marker, fetchedAt, audit watermark, pending vanished tracking, lastReconcile, lastError); config test asserts binding name and migrations path. |
| R2 | D1 is the single authoritative event store | Must | All event routes load through D1; no event path reads or writes KV `events:v2`; no runtime code references an archive channel; history survives Worker restarts and deployments. |
| R3 | Merge, retention, and deletion parity | Must | Fresh-wins by id; unbounded retention by default; completed/canceled status rewrites; audit-log deletions dropped; confirmed-vanished upcoming events dropped only after the existing two-read rule; malformed events dropped; optional `RETENTION_DAYS`; `MAX_ARCHIVED_EVENTS` ceiling; result sorted by start. |
| R4 | Event API contract and freshness parity | Must | Same status, headers, audience filtering, `?channels=` filtering, `.ics` output, CORS, and error responses as before for `/events`, `/officers/events`, `/calendar.ics`, `/officers/calendar.ics`; a fresh hit makes zero Discord calls and zero D1 writes; a stale read refreshes from Discord plus audit log and persists once. |
| R5 | Authority safety and seeded gate | Must | Store records a seeded marker only after a complete seed; a failed/partial Discord read never writes the store; no write occurs while officer audience config is invalid; seed is idempotent, resumable, and never deletes or truncates. |
| R6 | One-time seed from KV cache, live Discord, and audit log | Must | Seed target equals merge(legacy KV `events:v2` events, live Discord events, audit-log deletions); seed runs via a documented non-HTTP operator command/script; KV-only history is served from D1 after seed; repeat seed adds only missing; refuses (non-zero exit / error) when audience config is invalid or Discord is unavailable. |
| R7 | Operator provisioning, migration, and seed runbook | Must | `worker/README.md` documents create D1, paste id, apply migrations locally and remotely, deploy, seed, verify with store/route checks, optional legacy KV cleanup, and troubleshooting; an operator can complete setup from the README alone. |
| R8 | Officer create/delete persistence | Must | `POST /manage/events` and `DELETE /manage/events/{id}` keep auth, request/response shapes, and status codes; changes are persisted to D1 so the next read reflects them; a deleted event is not resurrected by reconcile. |
| R9 | Store failure behavior | Should | When D1 is unbound or errors, event routes return the existing upstream error (502) rather than an empty 200 list and never overwrite stored events; the error is logged. |
| R10 | Cron reconcile persists state in D1 | Must | The `*/15` cron persists merged events plus lastReconcile, lastError, audit watermark, and pending-vanished state in D1 across isolate restarts; a failed audit read leaves events and watermark intact and records lastError; the `*/5` gallery cron is unchanged. |
| R11 | Store state observability without a public route | Must | Reconcile/store state is readable through a Worker-testable function and logged by cron runs; no `/archive/*` or `/manage/archive/*` HTTP route exists; no event data or secrets appear in logs. |
| R12 | Remove archive-channel code, archive routes, KV events cache, and ArchiveRefresh UI | Must | Archive-channel modules, `worker/src/routes/archive.ts`, all archive route table entries, `ARCHIVE_CHANNEL_ID`, channel-only KV keys, message-id fields, `src/components/ArchiveRefresh.tsx` + test, `reconcileArchive` in `src/lib/eventManage.ts` + its tests, the `Calendar.tsx` usage, and `.calendar-archive-refresh*` CSS are removed; `EVENTS_KV` is referenced only by gallery; repo search finds no runtime archive-channel/archive-route references. |
| R13 | Documentation and agent instructions sync | Must | `worker/README.md`, `AGENTS.md`, and `.github/instructions/discord-events.instructions.md` describe the D1 store and no longer list the archive channel, archive routes, or ArchiveRefresh; route table and configuration reference updated. |
| R14 | Unchanged surfaces | Should | Gallery KV behavior, metrics caching, OAuth/session flow, and `/events`, `/officers/*`, `/calendar.ics`, `/manage/events*`, `/manage/gallery*`, `/audiences` shapes are unchanged; their existing test suites pass. |
| R15 | Verification and deploy readiness | Must | Root and worker `check`, `tsc --noEmit`, `bun run test`, and `bun run build` pass; parity tests cover history, recurrence, cancellation, audience, and filters; post-deploy smoke checks are documented and run after human sign-off. |

## Success metrics

- 100% of event reads come from D1; test spies confirm zero KV reads/writes and
  zero Discord calls on a fresh hit.
- Operator can provision, migrate, deploy, seed, and verify D1 by following only
  `worker/README.md`.
- Post-seed `/events` and `/officers/events` include all past events from the prior
  KV cache, plus live Discord events, with no duplicates.
- Zero remaining runtime references to the archive channel, archive routes, or
  ArchiveRefresh (`ARCHIVE_CHANNEL_ID`, `archiveChannel`, `archiveDiscord`,
  `archiveSync`, `archive:seeded`, `archive:status`, `/archive/health`,
  `/manage/archive/`, `ArchiveRefresh`, `reconcileArchive`).
- Deleted events stay deleted; officer create/delete is visible on the next read.
- CI gates and post-deploy smoke checks pass.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| History lost if a deployment treats an unseeded or empty D1 database as authoritative | Seeded gate, seed verifies every target id before setting the flag, README orders seed before relying on D1, store state reports unseeded via the testable state function and cron logs. |
| Officer events mislabeled as public | Keep the existing guard: never write while audience config is invalid; seed refuses. |
| D1 free-tier limits or latency | Fresh hits read only D1 and write nothing; stale refresh once per TTL; indexed reads and batched writes; avoid full-table rewrites on request paths. |
| Test suite relies on KV mocks; D1 test double drift | Introduce a typed D1 double with round-trip tests; port existing archive/route assertions to the D1 path. |
| Workers-types typing and `src/test/worker` exclusion from root tsc | Follow the existing Worker tsconfig; keep pure logic separate from binding types where practical. |
| Rollback after cutover | Previous Worker version can be redeployed only if the archive channel and KV are intact; events created after cutover exist only in D1, so deploy phase documents a rollback/data-export plan before shipping. |
| Seed path has no HTTP route, so operator error is less visible | README gives exact copy-paste commands and verification output; seed is idempotent and reports counts/missing ids. |

## Open questions (for human confirmation, non-blocking)

1. Confirm the production D1 database/binding name and whether the Cloudflare
   account is on the Workers paid or free tier (affects D1 limits).
2. Confirm the seed entry point shape preferred for the operator (a Node script
   under `worker/scripts/` driving wrangler, or another documented non-HTTP
   command); T-002 will propose the concrete mechanism.

## Traceability

- Feature stories: `specs/features/001-d1-event-store/stories.md` (S001-1 through
  S001-10). Each story lists the requirement IDs it covers; every requirement above
  is covered by at least one story.
- Implementation spec and task plan: `specs/features/001-d1-event-store/001-d1-event-store.md`
  and `tasks.md` (T-002, `ait-architect`).
