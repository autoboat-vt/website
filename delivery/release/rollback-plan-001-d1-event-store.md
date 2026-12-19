# Rollback Plan - 001 D1 event store

- Task: T-022 (ref 001-20, phase deploy, owner ait-devops)
- Run: 2026-12-18-d1-event-store
- Release candidate: `45fd1ddc015f3cdf00b236378232c6091ed354b1` (after the required
  `database_id` edit, the new release candidate; see the release plan)
- Date: 2026-12-19 (UTC)
- Rollback-ready gate: passed (targets, commands, and data-export path verified read-only;
  no rollback executed)

## 1. Rollback triggers

- `/events`, `/officers/events`, `/calendar.ics`, or `/officers/calendar.ics` returns 502
  or loses history (compare with the pre-cutover baseline: 6 public / 8 officer live
  events; seeded store >= 8).
- `wrangler tail` shows repeated `event store failed:` or D1 `no such table` / binding
  errors. Repeated `event store: skipped (event store has not been seeded...)` after the
  operator started the seed.
- Officer-only events leak to the public feed (`/events`, `/calendar.ics`).
- D1 is unavailable or misconfigured and cannot be corrected forward in the window.

Decision: operator `barrett` with the orchestrator. Any rollback is itself a production
mutation and is reported in the T-022 evidence.

## 2. Rollback target

- Previous Worker version: `7fa8a63b-4e2f-45d5-b2ff-27df505df249` (deployment
  `167f79e6-ddf6-4713-a9b5-00abf2bc40e6`, 2026-12-18T22:44:04Z), the pre-D1 code: KV
  `events:v2` cache plus Discord archive channel, `/archive/health` 200, archive manage
  routes present. Source equivalent: `main` at `6b6517f` ("Deploy 2026-12-18T22:33:59Z").
- Rollback prerequisites still intact during the soak (do NOT run the cleanup step until
  the soak ends): KV key `events:v2` in `EVENTS_KV` (confirmed present, 8 events) and the
  Discord archive channel id `1577180088313839707`. The previous Worker reads both, so
  it resumes working after rollback.

## 3. Pre-rollback data export (do this FIRST)

WARNING: **Export D1 before rolling back.** Events created or deleted after cutover exist
only in the D1 database, so rolling back the Worker without an export loses them.

```bash
cd worker
npx wrangler d1 export autoboat-events --remote --output /tmp/d1-events-backup.sql
```

- Write the output OUTSIDE the repo (e.g. `/tmp/d1-events-backup.sql`). The export is
  plaintext and contains officer-event rows. `worker/README.md` shows `--output
  d1-events-backup.sql`, which would land in `worker/` and is NOT gitignored (security
  review non-blocking note 4). If a repo path is ever used, add `d1-events-backup.sql` to
  `worker/.gitignore` first. NEVER commit the export.
- Verify the file is non-empty before proceeding. Treat it as sensitive; delete when no
  longer needed.

## 4. Rollback steps (Worker)

Preferred (version rollback, no git churn):

```bash
cd worker
npx wrangler deployments list           # confirm the current and previous deployments
npx wrangler rollback 7fa8a63b-4e2f-45d5-b2ff-27df505df249 \
  --message "rollback D1 event store to pre-D1 Worker"
```

(wrangler 4.152.0 supports `wrangler rollback [version-id]`; without a version id it
prompts for the previous version.) Alternative if rollback is unavailable: deploy the
pre-D1 source from `main` at `6b6517f` using an isolated worktree (never reset the
feature branch): `git worktree add /tmp/rollback-main 6b6517f`, install worker deps there,
and `npx wrangler deploy` from `/tmp/rollback-main/worker`. Note `main` has no D1 binding,
so no `database_id` edit is needed for that path.

After rollback the deployed Worker no longer binds `EVENTS_DB`; the D1 database and its
data stay in place untouched (do not delete it as part of a rollback).

## 5. Post-rollback verification

Base URL `W=https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.

| Check | Expected after rollback |
| --- | --- |
| `curl -s -o /dev/null -w '%{http_code}\n' $W/events` | `200`, pre-cutover event set (live baseline 6 public) |
| `curl -s -o /dev/null -w '%{http_code}\n' $W/officers/events` | `200`, 8 events (live baseline) |
| `curl -s -o /dev/null -w '%{http_code}\n' $W/calendar.ics` | `200`, `text/calendar` |
| `curl -s -o /dev/null -w '%{http_code}\n' $W/archive/health` | `200` (old route restored) |
| `curl -s -o /dev/null -w '%{http_code}\n' -X POST $W/manage/archive/seed` | `401` (auth-gated again, as before cutover) |
| `curl -sI $W/events \| grep -i x-cache` | `HIT` once warmed |
| `cd worker && npx wrangler tail --format pretty` | old archive reconcile logs on the 15-minute cron; no `event store` lines |
| `cd worker && npx wrangler deployments list --json` | active version is `7fa8a63b-4e2f-45d5-b2ff-27df505df249` (or the new rollback deployment referencing it) |

## 6. Data caveats during rollback

- KV `events:v2` and the archive channel were frozen at pre-cutover state when the new
  Worker took over (the D1 Worker no longer writes KV or the archive channel). Any event
  created through the website or Discord between cutover and rollback is absent from the
  rolled-back Worker's feed until the D1 Worker is deployed forward again.
- The D1 data (including those post-cutover events) is preserved in the database and in
  `/tmp/d1-events-backup.sql`.
- Forward re-cutover is safe: deploy the D1 Worker version again and run
  `cd worker && bun run events:seed` (idempotent, additive; re-verifies ids and sets
  `seeded`). If the store was already seeded before rollback, it is already seeded and
  the seed run becomes a no-op reconcile of missing events.

## 7. D1 database rollback (destructive; explicit approval required)

- Default: leave the `autoboat-events` database in place after a Worker rollback. It is
  unbound, costs nothing material, and preserves the data for re-cutover.
- Only with explicit human approval: `cd worker && npx wrangler d1 delete autoboat-events`
  (destructive, deletes the database and all rows). Wrangler prompts for confirmation; do
  not pass `-y`. A later forward deploy would then need a new database, a new
  `database_id` edit, and a fresh sign-off (it is a post-sign-off file change).
- Deleting the legacy KV key `events:v2` or retiring the archive Discord channel is NOT
  part of rollback; that cleanup is deferred until after a successful soak (see the
  release plan, step 7).

## 8. Owners and communication

- Operator: `barrett` (executes the export, the rollback, and any D1 delete).
- Orchestrator: records the rollback decision and evidence in `delivery/release/` and the
  T-022 inbox handoff; resets sign-off and loops back to Build if a code fix is needed.
- No external announcement; the calendar is internal.
