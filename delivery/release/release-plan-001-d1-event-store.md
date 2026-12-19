# Release Plan - 001 D1 event store

- Task: T-022 (ref 001-20, phase deploy, owner ait-devops)
- Run: 2026-12-18-d1-event-store
- Branch: `ait/2026-12-18-d1-event-store`
- Release candidate: `45fd1ddc015f3cdf00b236378232c6091ed354b1`
- Date: 2026-12-19 (UTC)
- Status: plan complete; execution blocked pending the required `database_id` edit and a fresh three-approver sign-off (see section 4)

## 1. Artifact and version

- Deployed artifact: the Cloudflare Worker in `worker/` built from release candidate
  `45fd1ddc015f3cdf00b236378232c6091ed354b1` (plus the `database_id` config edit below,
  which must itself be committed as a new release candidate and signed off again).
- Change scope: D1 event store feature `specs/features/001-d1-event-store/`. Worker-only.
  The static site (`src/`, `public/`) changes in the RC are the removal of the officers
  calendar `ArchiveRefresh` control and its CSS; the live site is functional without the
  Worker change and the Worker change is functional with the live site (the control
  calls `/manage/archive/reconcile`, which the new Worker 404s). The site is NOT part of
  this deploy. Do NOT run `scripts/deploy.sh` (it also deploys the site to VT GitLab).
- Current production Worker: deployment `167f79e6-ddf6-4713-a9b5-00abf2bc40e6`, version
  `7fa8a63b-4e2f-45d5-b2ff-27df505df249`, created 2026-12-18T22:44:04Z, built from `main`
  at `6b6517f` (pre-D1 code: KV `events:v2` cache plus Discord archive channel).
- Committed signature record: `delivery/approvals.md` (commit `8d67fa4`); `git diff
  45fd1dd..HEAD` is that file only. Working tree is clean apart from new release records
  under `delivery/release/`.

## 2. Target environment

- Cloudflare account: `Autoboat at Virginia Tech`, account id `d505561e810372a871afd4da788ff89b`.
- Operator auth: wrangler 4.152.0, OAuth login `selfhosting+cloudflare@barrettw.net`;
  scopes include `d1` (write), `workers` (write), `workers_scripts` (write),
  `workers_kv` (write), `workers_routes` (write), `workers_tail` (read).
- Worker: `autoboat-cloudflare-helper`, workers.dev route enabled (`workers_dev: true`,
  no custom route or domain in `worker/wrangler.jsonc`); URL
  `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`
  (matches the `EVENTS_URL` fallback in `src/lib/discord.ts`).
- New D1 database: `autoboat-events`, binding `EVENTS_DB`, `migrations_dir` `migrations`,
  `remote: true`. `wrangler d1 list --json` currently returns `[]` (database does not exist).
- Existing bindings kept: `EVENTS_KV` (namespace `b83111739d3a428bba5984e44924a52a`,
  gallery keys; legacy key `events:v2` still present with 8 events, read only by seed),
  `GALLERY_BUCKET` (R2 `autoboat-gallery`). Cloudflare secrets (`DISCORD_BOT_TOKEN`,
  `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`, `GOOGLE_PRIVATE_KEY`) survive `wrangler deploy`.
- Cron triggers unchanged in form: `*/5 * * * *` gallery, `*/15 * * * *` event store
  reconcile (now D1-backed; skips while the store is unseeded).

## 3. Preconditions (pre-deploy gate)

- Human sign-off: `state.json.signoff.status == approved`, artifact
  `45fd1ddc015f3cdf00b236378232c6091ed354b1`, granted 2026-12-19T20:31:25Z; product
  owner, security team, and tech lead all `barrett`; record present in
  `delivery/approvals.md` (commit `8d67fa4`). PASS.
- Prior gates at the RC: QA acceptance passed (`delivery/results/qa-001-d1-event-store.md`),
  critic passed (`delivery/results/review-001-d1-event-store.md`), security passed
  (`delivery/results/security-001-d1-event-store.md`). PASS.
- Release candidate check: `git diff 45fd1dd` shows only new records
  (`delivery/approvals.md`, and the new files in `delivery/release/`); no code, config,
  test, or docs changed after the RC. PASS.
- Production operations approval: the human approved the production Cloudflare operations
  (D1 create, remote migration, Worker deploy) on 2026-12-19 (relayed via the
  orchestrator). The human runs `events:seed` themselves after deploy, so no
  `DISCORD_BOT_TOKEN` is needed by the agent (none is in the environment and no
  `worker/.dev.vars` exists).
- Release plan and rollback plan written: this file and
  `delivery/release/rollback-plan-001-d1-event-store.md`.

## 4. Required config edit and fresh sign-off (WARNING)

The RC carries the committed placeholder `database_id`
`REPLACE_ME_D1_DATABASE_ID` in `worker/wrangler.jsonc` (line 235), and
`src/test/worker/eventStoreConfig.test.ts` asserts that exact placeholder (lines 59-64).
Step 1 below prints the real id; it must be pasted into `worker/wrangler.jsonc` before
migrations, deploy, or seed can work (`wrangler deploy` fails with the placeholder).
That edit is a source change AFTER sign-off.

WARNING: Any file change after sign-off voids sign-off (`ait-artifact-layout` Rules, 6,
and `ait-deploy` guardrails). Only new records under `delivery/release/` and appends to
`delivery/approvals.md` are exempt. The `database_id` edit and the matching test edit
therefore require, BEFORE steps 3-6:

1. Edit `worker/wrangler.jsonc`: replace `REPLACE_ME_D1_DATABASE_ID` with the printed
   `database_id` (keep binding `EVENTS_DB`, `database_name` `autoboat-events`,
   `migrations_dir` `migrations`, `remote: true`, and no `preview_database_id`).
2. Edit `src/test/worker/eventStoreConfig.test.ts` (test "uses a clearly marked
   placeholder database id"): stop asserting the literal placeholder. Accept either the
   placeholder (pristine checkout) or a real id, e.g. assert `database_id` matches
   `^(REPLACE_ME_D1_DATABASE_ID|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`
   and keep `preview_database_id` undefined; drop the `toContain("REPLACE_ME")` line.
3. Orchestrator: reset `state.json.signoff.status` to `pending`, re-run the build/test
   gates (`bun run check`, `./node_modules/.bin/tsc --noEmit`, `cd worker && bun run check
   && ../node_modules/.bin/tsc --noEmit`, `bun run test`), commit the change as a NEW
   release candidate, record it in `state.json.signoff.artifact`, and obtain a fresh
   three-approver sign-off appended to `delivery/approvals.md`.
4. Only then run steps 3-5 (migrations `--remote`, Worker deploy) below.

Alternative that avoids the code edit is not available: the id cannot be injected without
changing `wrangler.jsonc` (Cloudflare rejects the placeholder), so the re-sign loop is
mandatory. `wrangler d1 create --update-config` would also edit the file; do the manual
edit instead so the diff is one line and controlled.

## 5. Rollout order

All commands from the repo root unless noted; wrangler runs from `worker/` with `npx`
(`./node_modules/.bin/wrangler` is equivalent).

1. **Create the D1 database** (production-mutating; approved):
   `cd worker && npx wrangler d1 create autoboat-events`
   Expected: prints `database_id` (uuid). Copy it. Do NOT enable `--update-config`.
2. **Config edit + re-sign** per section 4 (WARNING: voids the current sign-off; do not
   skip the fresh sign-off before step 3).
3. **Apply migrations to production** (production-mutating; approved):
   `cd worker && npx wrangler d1 migrations apply autoboat-events --remote`
   Applies `worker/migrations/0000_create_event_store.sql` (idempotent: `CREATE TABLE IF
   NOT EXISTS events/store_state/pending_vanished`, two indexes, `INSERT OR IGNORE` the
   singleton `store_state` row with `seeded = 0`). Wrangler prompts to confirm; a
   migration backup is captured. Expected: one migration applied, 7 commands executed.
   Optional read-only check: `cd worker && npx wrangler d1 execute autoboat-events
   --remote --command "SELECT seeded FROM store_state"` -> `0`.
4. **Deploy the Worker** (production-mutating; approved):
   `cd worker && npx wrangler deploy`
   Worker-only; do NOT run `scripts/deploy.sh`. Expected: new version uploaded, deployed,
   route `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.
   Record the new version id from the output (or `npx wrangler deployments list --json`).
   At this point the store is UNSEEDED: reads serve live-only merged data with
   `X-Cache: MISS` (not persisted), cron logs
   `event store: skipped (event store has not been seeded; run: cd worker && bun run events:seed)`,
   and `/archive/health` + `/manage/archive/*` now return 404.
5. **Seed the store** (operator action; the human runs this, not the agent):
   `cd worker && bun run events:seed -- --dry-run` (counts only, zero D1 writes)
   `cd worker && bun run events:seed` (writes target set, verifies ids, sets `seeded = 1`)
   Requires `DISCORD_BOT_TOKEN` in the environment or `worker/.dev.vars` (gitignored).
   Expected: `ok: true`, `seeded: true`, `missingIds: none`, `warnings: none`, exit 0.
   The seed is additive and resumable; a rerun adds only what is missing. Baseline for
   cross-check: live Discord currently returns 6 public + 2 officer events (8 total);
   legacy KV `events:v2` holds 8 events.
6. **Verify** per section 6.
7. **Soak, then optional cleanup (deferred, NOT part of this deploy):**
   `cd worker && npx wrangler kv key delete events:v2 --binding EVENTS_KV --remote`
   and retire the old archive Discord channel (id `1577180088313839707`, manual Discord
   step). Keep both intact through the soak so rollback stays possible; cleanup needs its
   own explicit approval.

## 6. Smoke checks (post-deploy gate)

Base URL `W=https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.

| Check | Command | Expected |
| --- | --- | --- |
| Store status | `cd worker && bun run events:status` | JSON: `seeded: true`, `audienceConfigured: true`, `eventCount` >= seed target (>= 8), `fetchedAt` and `lastReconcile` non-null, `lastError: null`, `warnings: []` (after seed; before seed: `seeded: false` and the unseeded warning) |
| Public events | `curl -s -o /dev/null -w '%{http_code}\n' $W/events` | `200` |
| Public history | `curl -s $W/events \| jq 'length'` | Includes seeded/past history (>= 8; pre-cutover live baseline was 6) |
| Officer events | `curl -s $W/officers/events \| jq 'length'` | `200`, >= 8, includes past and officer-only events (pre-cutover baseline 8) |
| Calendar feed | `curl -s -o /dev/null -w '%{http_code} %{content_type}\n' $W/calendar.ics` | `200 text/calendar; charset=utf-8` |
| Officer feed | `curl -s -o /dev/null -w '%{http_code}\n' $W/officers/calendar.ics` | `200` |
| Cache header | `curl -sI $W/events \| grep -i x-cache` | `x-cache: HIT` while `fetched_at` is fresh (zero D1 writes); `MISS` after the 180 s TTL (then a diff persist) |
| Archive route removed | `curl -s -o /dev/null -w '%{http_code}\n' $W/archive/health` | `404` (was 200 on the old Worker) |
| Archive manage removed | `curl -s -o /dev/null -w '%{http_code}\n' -X POST $W/manage/archive/seed` | `404` (was 401 auth-gated on the old Worker) |
| Archive manage removed | `curl -s -o /dev/null -w '%{http_code}\n' -X POST $W/manage/archive/reconcile` | `404` |
| Audience config intact | `curl -s $W/audiences \| jq '.configured, .officersChannelId'` | `true`, `"1550594891766308997"` |
| Cron reconcile | watch `cd worker && npx wrangler tail --format pretty` across a `*/15` tick | `event store: reconcile ok, <N> upserted, <N> deleted, <N> unchanged, <N> pending vanished` (not `skipped`) |
| Gallery still works | `curl -s -o /dev/null -w '%{http_code}\n' $W/gallery` | `200` (gallery and events cron jobs are independent) |

Baseline recorded before cutover (2026-12-19 ~20:42-21:05 UTC, read-only): `/events` 200
(6 events), `/officers/events` 200 (8 events), `/calendar.ics` 200, `/archive/health` 200,
`/manage/archive/seed` POST 401, `/audiences` configured with officers channel
`1550594891766308997`, `x-cache: HIT` on `/events`, `/officers/events`, `/calendar.ics`.

## 7. Monitoring and observation

- `cd worker && npx wrangler tail --format pretty` (or the Cloudflare dashboard Worker
  logs): one concise cron line per run (`event store: reconcile ok, ...`,
  `event store: skipped (<reason>)`, `event store failed: <message>`); read errors log
  `event store unavailable: <message>`. Counts and fixed reasons only; no event data.
- `cd worker && bun run events:status`: JSON snapshot of `seeded`, `eventCount`,
  `fetchedAt`, `lastReconcile`, `lastError`, `auditWatermark`, `pendingVanished`,
  `warnings`. There is no HTTP health route.
- Cloudflare dashboard -> Workers -> `autoboat-cloudflare-helper` -> Logs / Deployments,
  and D1 -> `autoboat-events` (size, queries).
- D1 free-tier budget (spec 13): 5M rows read/day, 100k rows written/day, 500 MB, 50
  queries per invocation. Fresh reads do one 3-query batch and no writes; writes only on
  stale refresh (~480/day max) and the 15-minute cron. Operator confirms account tier.
- Failure signatures: missing migrations -> 502 on `/events` and a `no such table` log;
  unbound `EVENTS_DB` -> 502 + `EVENTS_DB is not bound`; unseeded -> reads MISS, cron
  `skipped (event store has not been seeded...)`.

## 8. Rollback trigger

Roll back if any holds after deploy and cannot be fixed forward within the change window:
- `/events`, `/officers/events`, or `/calendar.ics` returns 502 or loses history after
  seed (compared with the baseline above).
- `wrangler tail` shows repeated `event store failed:` or D1 query errors.
- Officer-only events appear on the public `/events` or `/calendar.ics` feed.
- `events:seed` refuses or reports missing ids repeatedly and the store stays unseeded
  longer than acceptable (store serves live-only; history absent).

Rollback steps: see `delivery/release/rollback-plan-001-d1-event-store.md`.

## 9. Owners and communication

- Operator: `barrett` (Cloudflare account holder; runs the production commands and the
  seed; approves rollback).
- Orchestrator: tracks T-022 state, the re-sign loop (section 4), and gate results.
- Communication: results recorded as deploy evidence in `delivery/release/` and the
  T-022 inbox handoff; no external announcement (internal team calendar).
