# Approvals

Append-only record of human-sourced sign-offs, gate confirmations, and waivers.
Agent gate results live in `state.json` and `delivery/results/` and are not recorded here.

## 2026-12-19T20:31:25Z - Release sign-off - run 2026-12-18-d1-event-store

- Release candidate: `45fd1ddc015f3cdf00b236378232c6091ed354b1` (branch `ait/2026-12-18-d1-event-store`)
- Scope: D1 event store feature `specs/features/001-d1-event-store/` (D1 authoritative event store replacing the Discord archive channel and KV events cache; archive routes removed; one-time seed CLI; docs/instructions sync)
- Approvers:
  - Product Owner: barrett
  - Security Team: barrett
  - Tech Lead: barrett
- Verbatim approval: "i approve" (user turn, 2026-12-19T15:31:25-05:00)
- Role confirmation: product_owner=barrett, security_team=barrett, tech_lead=barrett (user form response, 2026-12-19T15:31 EST; one person holding all three roles)
- Gate evidence at the release candidate:
  - QA acceptance: passed (`delivery/results/qa-001-d1-event-store.md`)
  - Critic review: passed, no blocking findings (`delivery/results/review-001-d1-event-store.md`)
  - Security review: passed, no blocking findings (`delivery/results/security-001-d1-event-store.md`)
- Decision: approved for deploy

## 2026-12-19T21:17:29Z - Release sign-off - run 2026-12-18-d1-event-store (RC 2)

- Release candidate: `bfcc6fd87e3d731a0b8ed7c9f3e387967056aaf3` (branch `ait/2026-12-18-d1-event-store`)
- Supersedes sign-off for `45fd1ddc015f3cdf00b236378232c6091ed354b1` (voided by the post-signoff `database_id` edit)
- Change since prior RC: `worker/wrangler.jsonc` now binds the created `autoboat-events` D1 database id `8145823f-2288-4aad-92ee-c627181f2ee0` (was placeholder); `src/test/worker/eventStoreConfig.test.ts` asserts a real id instead of the placeholder. Gates re-run at this candidate: root + worker biome check pass, root + worker `tsc --noEmit` pass, Jest 81 suites / 1908 tests pass, `bun run build` pass.
- Scope: D1 event store feature `specs/features/001-d1-event-store/` (Worker-only deploy; site unchanged).
- Approvers:
  - Product Owner: barrett
  - Security Team: barrett
  - Tech Lead: barrett
- Verbatim approval: "i approve" (user turn, 2026-12-19T16:17:29-05:00)
- Role confirmation: barrett holds all three roles (user form response, 2026-12-19T15:31 EST)
- Decision: approved for deploy
