---

description: "Use when changing the D1 event store: worker/src/eventStore.ts, eventStoreSync.ts, eventSeed.ts, eventStoreCli.ts, archive.ts, the event routes, the worker/migrations SQL, the events:seed/events:status operator script, or the D1 test suites (d1Fake, eventStore*, eventSeed*, eventParity). Covers schema and row-mapping decisions, the safety rules, the operator CLI design, the production deployment record (account, database id, binding names), the rollback procedure, and known follow-ups."
applyTo: "worker/src/eventStore.ts, worker/src/eventStoreSync.ts, worker/src/eventSeed.ts, worker/src/eventStoreCli.ts, worker/src/archive.ts, worker/src/routes/events.ts, worker/src/routes/manage.ts, worker/src/routes/shared.ts, worker/src/index.ts, worker/migrations/**, worker/scripts/event-store.mjs, worker/wrangler.jsonc, src/test/worker/d1Fake.ts, src/test/worker/eventStore*.test.ts, src/test/worker/eventSeed*.test.ts, src/test/worker/eventParity.test.ts"
---

# D1 event store (`worker/`)

Design notes, decisions, deployment record, and follow-ups for the Cloudflare D1
event store that replaced the Discord archive channel plus KV `events:v2` cache.
The runtime rules (safety rules, refresh/reconcile/cron, seed, failure behavior,
env configuration, tests) live in `discord-events.instructions.md` under "The
event store (D1)". This file keeps what was decided and what was shipped.

## Why D1 (alternatives rejected)

- **Keep the Discord archive channel.** Rejected: keeps the channel-sync layer
  (marker format, YAML+JSON dual encoding, paginated message reads, Discord
  message rate limits + retry/backoff), extra bot channel permissions
  (`READ_MESSAGE_HISTORY`, `SEND_MESSAGES`, `MANAGE_MESSAGES`), and history inside
  a chat channel. The bot only needs `VIEW_CHANNEL` + `VIEW_AUDIT_LOG` now.
- **KV only (make `events:v2` the authority).** Rejected: single-blob value
  rewritten in full on every write, no multi-key transactions, 25 MiB value cap,
  the free-tier KV write budget, and no place for reconcile state without extra
  keys.
- **D1 read replication or a second cache tier.** Rejected as over-engineering:
  the set is a few hundred rows; one batched SELECT on a fresh hit is well inside
  free-tier limits.
- **An HTTP seed/health route on the Worker.** Rejected by the human-confirmed
  scope decision: archive routes (`/archive/health`, `/manage/archive/seed`,
  `/manage/archive/reconcile`) and the officers-calendar `ArchiveRefresh`
  control were removed outright, with no replacement. Seed/status are local
  operator commands.

## Schema and row-mapping decisions

Migration: `worker/migrations/0000_create_event_store.sql` (idempotent:
`CREATE TABLE IF NOT EXISTS`, `INSERT OR IGNORE` the singleton state row).
Tables: `events`, `store_state` (`id = 1`), `pending_vanished`.

1. `events` stores text ISO columns (`start_time`, `end_time`) for lossless JSON
   plus a derived `start_ms` for ordering/indexing. `end_ms` is NOT stored (no
   query needs it).
2. `cancelled_dates` is JSON text (array of strings); the reader validates it
   and falls back to `[]` rather than failing a row.
3. `stop_on` NULL means the `stopOn` property is absent. An explicit `stopOn:
   null` from legacy data normalizes to absent.
4. `series_start` NULL means `seriesStart` is absent (property omitted on read).
5. `pending_vanished` is a table (`event_id`, `missing_since`), not a JSON map,
   so pending rows are auditable and trimmed by delete.
6. Writes are diff-based (`diffEvents` + `applyEventDiff`): only new/changed
   events are upserted, only removed ids are deleted, `EVENT_WRITE_CHUNK = 500`
   statements per `db.batch`, and the state row is written in a final batch as
   the commit marker. Seed uses upserts only (never deletes).
7. `loadEventStore` is one `db.batch` of three SELECTs (state, events, pending),
   so a fresh hit is one query and zero writes.
8. `eventStore.ts` uses structural `EventDb`/`EventDbStatement` interfaces (like
   `GalleryKv`/`GalleryBucket`) instead of ambient `D1Database`; `D1Database` is
   assignable to `EventDb`. Request context is structural too: `WorkerContext`
   (`{ waitUntil(promise): void }`, exported from `routes/shared.ts`) is the
   `ctx` type for the `fetch`/`scheduled` handlers in `index.ts`, the route
   handlers in `routes/events.ts` / `manage.ts` / `gallery.ts`, and
   `refreshEventStore` in `eventStoreSync.ts`. A real `ExecutionContext`
   satisfies it, tests can pass a bare `{ waitUntil }`, and `index.ts` keeps
   `satisfies ExportedHandler<Env>` to prove the handler shape still matches the
   runtime contract. `scheduled`'s controller is `{ cron?: string }` (a missing
   `cron` runs both jobs).
9. `EventStoreUnavailableError` is thrown for an unbound `EVENTS_DB`; route
   handlers keep the existing 502 body `{"error":"discord upstream unavailable"}`
   because the contract requires the response shape to stay unchanged.
10. Officer create/delete write D1 only when `EVENTS_DB` is bound, audience
    config is valid, and `seeded` is true. Create does not bump `fetched_at`;
    delete preserves `fetched_at`.
11. Unseeded reads serve the merged live+stored set with `X-Cache: MISS` and
    persist nothing.
12. Seeding treats the audit-log read as best-effort (warn on failure, continue);
    the Discord scheduled-events fetch and the legacy KV read are hard
    requirements (refusal on failure, zero D1 writes). This differs from the cron
    reconcile, where an audit failure skips the run.
13. Removed helpers: `kvPutOptions`, `KV_MAX_TTL_SECONDS`, `ARCHIVE_STATUS_KV_KEY`,
    `EVENTS_KV_KEY`, `parseCacheEntry`, `isFresh`, `EventsCacheEntry`. Added
    `isEventStoreFresh(fetchedAt, now, ttlMs)` in `eventStore.ts`.
14. `galleryConfig.test.ts` binding-drift regex covers the `_DB` suffix;
    `eventStoreConfig.test.ts` asserts the D1 config, the committed migration,
    and that the `database_id` is a real UUID (not a `REPLACE_ME` placeholder).
15. `VANISH_CONFIRM_MS`, `confirmedVanished`, `nextMissingSince` live in
    `eventStoreSync.ts` (not `archive.ts`); `archive.test.ts` imports them there.
16. `src/test/worker/d1Fake.ts` is a shared in-memory D1 double; it throws on SQL
    it does not recognize, snapshots/restores state on a failed batch, and
    records statements so tests can assert "zero D1 writes".

## Operator CLI design

`worker/scripts/event-store.mjs` (`events:seed` / `events:status` in
`worker/package.json`, both `node --import tsx`) is a thin Node launcher; the
logic lives in `worker/src/eventStoreCli.ts` (`parseCliArgs`, `readDevVarsValue`,
`resolveBotToken`, `buildCliEnv`, `runEventStoreCli(deps)`).

- Why split: Jest transforms TS/TSX through `@swc/jest`, not `.mjs`, and booting
  `getPlatformProxy` in a test needs real Cloudflare credentials. Injecting the
  proxy and streams into a TS core keeps exit codes, token redaction, output
  shape, and dry-run behavior covered by the normal suite.
- Must run under Node, not Bun: wrangler's remote bindings proxy refuses Bun.
- `getPlatformProxy`: production uses `persist: false, remoteBindings: true`;
  `--local` uses `remoteBindings: false, persist: { path: worker/.wrangler/state/v3 }`
  to match `wrangler d1 migrations apply --local`. The proxy is always disposed
  in a `finally`; a dispose error after a successful run still exits 1.
- `DISCORD_BOT_TOKEN` resolves from `process.env` first, then `worker/.dev.vars`;
  it is never logged and all emitted text passes through a redaction helper.
  Exit code 0 only for `outcome.ok` (seed) or a completed status read.
- `tsx` is NOT declared in `worker/package.json` devDependencies; it resolves
  from the root `node_modules`. Works in this repo; a standalone worker install
  would fail at startup.
- The launcher itself needs a manual smoke check under Node (`node --import tsx
  scripts/event-store.mjs` with no args prints usage and exits 1) because Jest
  does not exercise the `tsx` loader wiring.

## Production deployment record (2026-12-19)

- Cloudflare account: `Autoboat at Virginia Tech`
  (`d505561e810372a871afd4da788ff89b`), worker `autoboat-cloudflare-helper`,
  URL `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.
- D1 database: `autoboat-events`, binding `EVENTS_DB`, id
  `8145823f-2288-4aad-92ee-c627181f2ee0` (committed in `worker/wrangler.jsonc`;
  provisioned with `wrangler d1 create autoboat-events`, then
  `wrangler d1 migrations apply autoboat-events --remote`).
- KV: the namespace previously bound as `EVENTS_KV`
  (`b83111739d3a428bba5984e44924a52a`) was renamed to `GALLERY_KV`; it holds
  gallery keys only (`gallery:manifest:v1`, `gallery:hidden:v1`,
  `gallery:order:v1`). The legacy event keys (`events:v2`, `archive:seeded:v1`,
  `archive:status:v1`) were deleted from the production namespace on 2026-12-19.
  `telemetry:metrics:v1` is stale (no code reads it) and was left untouched.
- Cutover: Worker deployed 2026-12-19 (D1 version `749cae63-...`, then
  `83f60401-...` after the `GALLERY_KV` rename and the `WorkerContext` refactor),
  operator seeded the store (`seeded = 1`, 8 events), verified `/events`,
  `/officers/events`, `/calendar.ics` 200 with `X-Cache: HIT`; archive routes 404.
- The old Discord archive channel `1577180088313839707` may still exist; it is
  no longer read by any code and can be retired in Discord.
- Release record for the original run: PRD/stories/spec/tasks, ADR-001/ADR-002,
  QA/critic/security results, and the three-approver sign-off lived in
  `specs/`, `architecture/adr/`, and `delivery/`, which were removed on
  2026-12-19 after deployment; this file carries their durable content.

## Rollback procedure (D1 Worker -> pre-D1 Worker)

WARNING: **Export D1 before rolling back.** Events created or deleted after
cutover exist only in D1. Write the export OUTSIDE the repo (plaintext, contains
officer-event rows):

```bash
cd worker
npx wrangler d1 export autoboat-events --remote --output /tmp/d1-events-backup.sql
npx wrangler deployments list                       # confirm current + previous
npx wrangler rollback <previous-version-id> --message "rollback D1 event store"
```

- Preferred rollback is `wrangler rollback <pre-D1 version-id>`. The pre-D1
  Worker at cutover was version `7fa8a63b-4e2f-45d5-b2ff-27df505df249` (source
  `main` at `6b6517f`); that record is historical, the current previous version
  changes with every deploy, so always read it from `wrangler deployments list`.
- Do NOT delete the D1 database during a rollback: leave `autoboat-events` in
  place (unbound, preserves data). `wrangler d1 delete autoboat-events` is
  destructive and needs explicit approval.
- The rolled-back Worker expects the legacy KV `events:v2` and the archive
  channel, which no longer exist (deleted 2026-12-19). A rollback therefore
  serves live Discord events only (no past history) until the D1 Worker is
  redeployed forward; the D1 data is intact either way.
- After a forward re-deploy the store is already seeded; re-running
  `events:seed` is an idempotent additive no-op reconcile.

## Known follow-ups (non-blocking, from QA / critic / security)

1. Cron dispatch guards (gallery-only `*/5`, reconcile-only `2-59/5`, absent
   cron runs both) are covered in `eventStoreSafety.test.ts` (added when the
   reconcile cadence moved to 5 minutes).
2. After a confirming reconcile drops a vanished event, one stale
   `pending_vanished` row is re-inserted for that run because `nextMissingSince`
   is computed from the pre-merge event list; the next reconcile clears it. No
   data loss; optional cleanup computes it from `desired`.
3. `mergeArchive` does not filter malformed entries out of `fresh` (pre-existing
   behavior; `seedEventStore` drops NaN starts). A Discord payload with an
   unparseable date could reach `events` with `start_ms: NaN`.
4. Stale prose comments referencing the removed archive channel remain in
   `worker/src/events.ts`, `worker/src/eventStoreSync.ts`, and
   `worker/src/audit.ts` (comments only, no runtime references).
5. `d1-events-backup.sql` is not gitignored; keep exports in `/tmp` (see
   rollback above) and never commit them.
6. `tsx` is resolved from the root `node_modules` rather than declared in
   `worker/package.json` devDependencies.
7. Dead/future exports in `eventStore.ts`/`eventSeed.ts`: `loadEvents`,
   `ApplyEventDiffOptions.selectForVerify`, `formatStatusSummary` (tested but
   not called by the CLI).
8. The final `pending_vanished` replace batch is not chunked (bounded by the
   number of vanished upcoming events).
9. Error strings logged from `err.message` are not newline-escaped; the sources
   are trusted bindings and status-only Discord errors.
10. `src/test/worker` is typechecked by neither root `tsc` nor worker `tsc`
    (pre-existing; relies on Jest's SWC transform).

## Wrangler gotchas

- `worker/wrangler.jsonc` declares both `id` and `preview_id` on the
  `GALLERY_KV` binding. Wrangler therefore refuses `wrangler kv key ... --binding
  GALLERY_KV --remote` with "has both an id and a preview_id configured" unless
  you add `--preview false` (or `--preview` for the preview namespace). The same
  rule applies to `wrangler kv key list`.
- `wrangler deploy --dry-run` accepts an invalid/placeholder `database_id`;
  only a real deploy validates it against Cloudflare.
- `wrangler d1 create --update-config` would edit `wrangler.jsonc`; prefer the
  manual one-line edit so the diff stays controlled.
- Do NOT run `scripts/deploy.sh` for a Worker-only change: it also deploys the
  static site to VT GitLab. Use `cd worker && npx wrangler deploy` (or
  `bunx wrangler deploy`) for the Worker alone.
