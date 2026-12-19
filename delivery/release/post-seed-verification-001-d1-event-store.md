# Post-Seed Verification - 001 D1 event store

- Task: T-022 follow-up (operator seed completed)
- Run: 2026-12-18-d1-event-store
- Date: 2026-12-19 (UTC)
- Release candidate: `bfcc6fd87e3d731a0b8ed7c9f3e387967056aaf3`
- Deployed Worker version: `749cae63-8502-46a9-870e-d01754ba97c0`
- Operator: barrett (ran `cd worker && bun run events:seed`)

## D1 state after seed

`wrangler d1 execute autoboat-events --remote --command "SELECT (SELECT COUNT(*) FROM events) AS event_count, seeded, seeded_at, fetched_at, last_reconcile, last_error, audit_watermark FROM store_state"`

- event_count: 8
- seeded: 1
- seeded_at: 1797715969046
- fetched_at: 1797715969046
- last_reconcile: 1797715969046
- last_error: null
- audit_watermark: null (no audit-log deletions reported at seed time)

## Live Worker checks

Base URL `https://autoboat-cloudflare-helper.autoboat-at-virginia-tech.workers.dev`.

| Check | Result |
| --- | --- |
| `GET /events` | 200, `x-cache: HIT`, 6 public events |
| `GET /officers/events` | 200, `x-cache: HIT`, 8 events total |
| `GET /calendar.ics` | 200, `x-cache: HIT` |

A fresh read now returns `X-Cache: HIT` with zero Discord calls and zero D1 writes,
so the pre-seed rate-limit caveat (unseeded MISS refetching Discord on every
request) no longer applies.

## Remaining deferred items (separate approval after soak)

- Delete legacy KV key: `cd worker && npx wrangler kv key delete events:v2 --binding EVENTS_KV --remote`
- Retire the old Discord archive channel `1577180088313839707`
- The website changes on branch `ait/2026-12-18-d1-event-store` (ArchiveRefresh
  control removal) are not yet deployed; `scripts/deploy.sh` deploys the site and
  the Worker together and was not run.
