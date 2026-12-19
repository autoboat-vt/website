# Deploy Evidence - 001 D1 event store

- Task: T-022 (ref 001-20, phase deploy, owner ait-devops) - execution pass
- Run: 2026-12-18-d1-event-store
- Branch: `ait/2026-12-18-d1-event-store`
- Release candidate: `bfcc6fd87e3d731a0b8ed7c9f3e387967056aaf3` (HEAD at deploy `2b3befb`;
  `git diff bfcc6fd..HEAD` is `delivery/approvals.md` only)
- Date: 2026-12-19, 21:18-21:26 UTC
- Operator: barrett (Cloudflare account "Autoboat at Virginia Tech",
  account id `d505561e810372a871afd4da788ff89b`); executor: ait-devops

## 1. Preconditions verified at start

- `state.json.signoff`: status `approved`, artifact
  `bfcc6fd87e3d731a0b8ed7c9f3e387967056aaf3`, approvers product_owner/security_team/tech_lead
  all `barrett`, grantedAt 2026-12-19T21:17:29Z. Fresh sign-off record appended in
  `delivery/approvals.md` (commit `2b3befb`); supersedes the voided sign-off for `45fd1dd`.
- Working tree clean outside `.copilot-tracking`; `git diff bfcc6fd` = `delivery/approvals.md` only.
- `worker/wrangler.jsonc` binds `EVENTS_DB` / `autoboat-events` /
  `8145823f-2288-4aad-92ee-c627181f2ee0`; `src/test/worker/eventStoreConfig.test.ts` asserts a
  real id. `wrangler d1 list --json` showed `autoboat-events` (created 2026-12-19T21:15:23Z,
  `num_tables: 0`).
- Human approval for the production operations: remote migration and Worker deploy (D1 create
  done by the orchestrator); human runs the seed.

## 2. Commands run and outputs

All from `worker/` with `./node_modules/.bin/wrangler` (wrangler 4.152.0).

1. `wrangler d1 migrations apply autoboat-events --remote`
   - Non-interactive fallback confirmed: yes.
   - Executed on remote database `autoboat-events`
     (`8145823f-2288-4aad-92ee-c627181f2ee0`).
   - `0000_create_event_store.sql` applied, 7 commands executed in 1.28 ms.

2. D1 verification (read-only):
   `wrangler d1 execute autoboat-events --remote --command "SELECT name FROM sqlite_master
   WHERE type='table' ORDER BY name"`
   - Tables: `_cf_KV`, `d1_migrations`, `events`, `pending_vanished`, `sqlite_sequence`,
     `store_state` (success true).
   - `SELECT id, seeded, seeded_at, fetched_at, last_error FROM store_state`:
     `{ id: 1, seeded: 0, seeded_at: null, fetched_at: null, last_error: null }`.

3. `wrangler deploy`
   - Uploaded `autoboat-cloudflare-helper` (144.94 KiB / gzip 35.64 KiB); bindings listed:
     `EVENTS_KV` (b83111739d3a428bba5984e44924a52a), `EVENTS_DB` (`autoboat-events`),
     `GALLERY_BUCKET` (autoboat-gallery), vars unchanged.
   - Deployed triggers: `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`,
     `schedule: */5 * * * *`, `schedule: */15 * * * *`.
   - Current Version ID: `749cae63-8502-46a9-870e-d01754ba97c0`.
   - Deployment record (`wrangler deployments list --name autoboat-cloudflare-helper --json`):
     `3c57b480-40f6-4e0d-b011-7640ee3c995d`, created 2026-12-19T21:19:09Z, version
     `749cae63-8502-46a9-870e-d01754ba97c0`. Previous: `167f79e6-ddf6-4713-a9b5-00abf2bc40e6`
     (2026-12-18T22:44:04Z, version `7fa8a63b-4e2f-45d5-b2ff-27df505df249`).

4. D1 post-deploy check: `SELECT COUNT(*) AS events FROM events` -> `0`; `store_state.seeded`
   -> `0`. Store is unseeded, as expected before the operator seed.

## 3. Smoke checks (post-deploy)

Base URL `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.

| Check | Result | Headers / body |
| --- | --- | --- |
| `GET /events` | 200 | `x-audience: public`, `x-audience-configured: true`, `x-cache: MISS`, 6 live public events (baseline was 6) |
| `GET /officers/events` | 200 | `x-audience: officer`, `x-audience-configured: true`, `x-cache: MISS`, 8 events (baseline was 8) |
| `GET /calendar.ics` | 200 | `text/calendar; charset=utf-8`, `x-cache: MISS` |
| `GET /officers/calendar.ics` | 200 | `text/calendar; charset=utf-8`, `x-cache: MISS` |
| `GET /archive/health` | 404 | removed route (was 200 pre-cutover) |
| `POST /manage/archive/seed` | 404 | removed route (was 401 auth-gated pre-cutover) |
| `POST /manage/archive/reconcile` | 404 | removed route |
| `GET /audiences` | 200 | `configured: true`, `officersChannelId: 1550594891766308997` |
| `GET /gallery` | 200 | gallery unaffected |
| `X-Audience-Configured` on `/events` | `true` | verified via header |

Note on a transient seen during the first smoke burst: the first loop of rapid requests
returned 502 with body `{"error":"discord upstream unavailable"}` for `/events`,
`/officers/events`, `/calendar.ics`, `/officers/calendar.ics`. `wrangler tail` showed the
cause: `event store unavailable: discord upstream returned 429` (Discord rate limit), because
an unseeded store serves `X-Cache: MISS` on every request without persisting `fetched_at`, so
each request refetches Discord. After waiting for the rate limit to reset (~30 s), all four
routes returned 200 as tabled above. Not a defect; resolves once the store is seeded (fresh
reads then return `X-Cache: HIT` with zero Discord calls). Do not burst requests against the
unseeded Worker.

## 4. Pending operator action (seed)

The store is unseeded (`store_state.seeded = 0`, `events` table empty). Until the human
operator runs the seed:

- Event reads serve live-only Discord events with `X-Cache: MISS` (not persisted; no history).
- The `*/15` cron logs `event store: skipped (event store has not been seeded; run: cd worker
  && bun run events:seed)`.
- Officer create/delete skip D1 writes.

Operator seed (requires `DISCORD_BOT_TOKEN` in the environment or `worker/.dev.vars`):

```bash
cd worker
bun run events:seed -- --dry-run
bun run events:seed
bun run events:status
```

Then re-verify (expect `seeded: true`, >= 8 events including past history, `X-Cache: HIT`
while fresh, and cron logs `event store: reconcile ok, ...` after the next `*/15` tick).
Deferred cleanup after the soak: `npx wrangler kv key delete events:v2 --binding EVENTS_KV
--remote` and retiring archive Discord channel `1577180088313839707` (separate approval).

## 5. Gate results

- pre-deploy: passed (sign-off approved at `bfcc6fd`, fresh three-approver record, RC tree
  matches apart from the approvals append, plans present).
- smoke: passed (all checks in section 3; transient Discord 429 noted and resolved).
- rollback-ready: passed (previous version `7fa8a63b-4e2f-45d5-b2ff-27df505df249` still
  listed as the prior deployment; KV `events:v2` and archive channel intact; export-first
  rollback procedure in `delivery/release/rollback-plan-001-d1-event-store.md`). No rollback
  was executed.
