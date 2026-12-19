# ADR-002: Split the operator CLI into a testable TypeScript core and a thin Node launcher

- Status: Proposed
- Date: 2026-12-18
- Feature: `specs/features/001-d1-event-store/` (spec: `001-d1-event-store.md`, section 9)
- Supersedes: none

## Context

The one-time seed and the store status read are an operator command, not an HTTP route (ADR-001).
`worker/scripts/event-store.mjs` runs under Node via `node --import tsx` because wrangler's
`getPlatformProxy` remote bindings do not work under Bun, and it reaches production `EVENTS_DB`
and the legacy `events:v2` KV value through the installed `wrangler` package.

That makes the launcher hard to test directly: Jest transforms TypeScript/TSX through
`@swc/jest`, not `.mjs`, and booting `getPlatformProxy` in a test would need real Cloudflare
credentials. The CLI's behavior still needs tests: argument parsing, token resolution, exit codes,
output shape, dry-run passthrough, and proxy disposal.

## Decision

Keep `worker/scripts/event-store.mjs` as a thin launcher and put the CLI logic in
`worker/src/eventStoreCli.ts`, a TypeScript module with injected dependencies.

- `eventStoreCli.ts` exports `parseCliArgs`, `readDevVarsValue`, `resolveBotToken`,
  `buildCliEnv`, and `runEventStoreCli(deps)`. It never calls `getPlatformProxy` or touches the
  `process` streams itself.
- `event-store.mjs` resolves the worker paths and `.dev.vars`, imports the Worker TS modules
  under `node --import tsx`, creates the proxy, injects the proxy and the process streams into
  `runEventStoreCli`, and sets `process.exitCode`.
- `getPlatformProxy` runs with `persist: false, remoteBindings: true` for production and
  `persist: { path: worker/.wrangler/state/v3 }, remoteBindings: false` for `--local`; the proxy
  is always disposed in a `finally`, and a dispose failure after a successful run still exits 1.
- `DISCORD_BOT_TOKEN` resolves from `process.env` first, then `worker/.dev.vars`; it is never
  logged and all emitted text passes through a redaction helper. Exit code is 0 only for a
  successful seed (`outcome.ok`) or a completed status read, 1 otherwise (usage error, missing
  token, refusal, incomplete seed, unbound `EVENTS_DB`, D1/proxy/dispose error).
- `src/test/worker/eventStoreCli.test.ts` covers argument parsing, token resolution, exit codes,
  output shape, dry-run passthrough, production vs local proxy options, and the real seed and
  status functions against the in-memory D1 double, with no wrangler session and no network.

## Alternatives considered

1. **Test `worker/scripts/event-store.mjs` directly.** Rejected: Jest's SWC transform does not
   handle `.mjs`, and importing the script would need `getPlatformProxy` mocked at module level,
   which is more brittle than injecting it.
2. **Keep all CLI logic in the `.mjs` script and rely on a manual smoke run.** Rejected: exit
   codes, token redaction, and dry-run behavior are the parts most likely to regress and least
   likely to be exercised by hand.
3. **Run the seed through an HTTP route on the Worker.** Rejected in ADR-001 (alternatives, 4):
   the archive routes are removed outright with no health/reconcile replacement and the seed is
   a local operator action.

## Consequences

Positive:

- The CLI core is covered by the normal Jest suite with the rest of the Worker; the launcher
  only wires paths, the proxy, and streams.
- The production and `--local` proxy configurations and the exit-code contract are asserted in
  tests rather than only described in the README runbook.

Negative and operational:

- One more module (`worker/src/eventStoreCli.ts`) and a two-file indirection between
  `worker/package.json` (`events:seed`, `events:status`) and the logic.
- The launcher still needs a manual smoke check under Node (`node --import tsx
  scripts/event-store.mjs` with no args prints usage and exits 1) because the `tsx` loader
  wiring is not exercised by Jest.

## References

- ADR-001: `architecture/adr/001-use-cloudflare-d1-for-event-store.md`
- Implementation spec: `specs/features/001-d1-event-store/001-d1-event-store.md` (section 9)
- Task plan: `specs/features/001-d1-event-store/tasks.md` (001-10)
- Handoff: T-012 (operator script for seed and status)
