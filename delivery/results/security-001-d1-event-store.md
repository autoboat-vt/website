# Security Result - 001 D1 event store

- Task: T-021 (ref 001-19, phase test, owner ait-security-rai)
- Run: 2026-12-18-d1-event-store
- Date: 2026-12-19 (UTC)
- Branch: ait/2026-12-18-d1-event-store
- Merge-base (main): 6b6517f
- HEAD at review: 9de11cd
- Change set: 51 files, +10769 / -5363 (`git diff main...HEAD`)
- Verdict: PASS (no blocking findings; non-blocking notes below)

Read-only review. No application code, tests, or docs were modified. Only this file and the
T-021 inbox handoff were written.

## 1. Checks run

| Check | Command | Result |
|---|---|---|
| Root lint/format | `bun run check` | PASS (exit 0, 203 files, no fixes) |
| Root typecheck | `./node_modules/.bin/tsc --noEmit` | PASS (exit 0) |
| Worker lint/format | `cd worker && bun run check` | PASS (exit 0, 33 files, no fixes) |
| Worker typecheck | `cd worker && npx tsc --noEmit` | PASS (exit 0) |
| Worker tests | `bun run test -- src/test/worker` | PASS (33 suites, 1005 tests) |
| Secret pattern scan (added diff lines) | grep for Discord token shape `[MNO]...`, `BEGIN ... PRIVATE KEY`, `AIza...`, `sk-...`, `ghp_...`, `xox...` | 0 hits |
| Secret pattern scan (whole HEAD tree) | `git grep` for the same patterns | 0 hits |
| Credential file tracking | `git ls-files` for `.vars`/`.pem`/`.key`/credentials; `git log --all --name-only` for `.dev.vars`/`.env` | none tracked, none in history |
| `.dev.vars` ignore | `git check-ignore -v worker/.dev.vars worker/.wrangler/state/v3 .env` | ignored (`worker/.gitignore:5`, `worker/.gitignore:2`, `.gitignore:43`) |
| Dependency diff | `git diff main...HEAD -- package.json worker/package.json bun.lock package-lock.json` | only `worker/package.json` (+2 script lines); zero dependency changes |
| Dangerous-sink scan (added lines) | grep for `eval(`, `new Function`, `innerHTML`, `child_process`, `execSync` | 0 real hits (test-only harness lines) |

## 2. Secret scan

- No secret values in the diff. Every added reference to `DISCORD_BOT_TOKEN`,
  `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`, `GOOGLE_PRIVATE_KEY`, or `GALLERY_SYNC_TOKEN` is either
  an env-var name, documentation, or a clearly fake test value (`"client-secret"`,
  `"test-token"`, `"test-session-secret"`, `"not-a-real-key"`).
- `worker/wrangler.jsonc` holds only public configuration (guild id, channel id, OAuth client id,
  redirect URIs, Drive folder id, service account email, KV id) plus the deliberate
  `REPLACE_ME_D1_DATABASE_ID` placeholder (wrangler.jsonc:235). No secret values.
- `.dev.vars` is gitignored at `worker/.gitignore:5`; `.wrangler/` at `worker/.gitignore:2`.
  No `.dev.vars` exists in the working tree and none was ever committed.
- CLI token handling (`worker/src/eventStoreCli.ts`):
  - Resolution order: `process.env.DISCORD_BOT_TOKEN` first, then `worker/.dev.vars`
    (`resolveBotToken` at eventStoreCli.ts:122-131; `readDevVarsValue` at 104-119; read errors
    swallowed to null at 177-182).
  - The token is never printed. Every stdout/stderr write goes through `writeText` ->
    `redactSecret` (eventStoreCli.ts:151-158), including usage/missing-token messages (171-172,
    186), the seed report (204), the status JSON (212), the catch-all error message (216), and the
    proxy-dispose error (223).
  - `errorMessage` returns only `error.message` (no stack), eventStoreCli.ts:145-149.
  - Covered by test: `eventStoreCli.test.ts:408-421` (an error echoing the token prints
    `[redacted]`, token absent from stdout and stderr).
- `worker/scripts/event-store.mjs` has no embedded secrets; it reads `.dev.vars` only through
  `runEventStoreCli`.

## 3. SQL parameterization review

All D1 SQL lives in `worker/src/eventStore.ts` (13 module-constant statements,
eventStore.ts:155-192) and is prepared from constants only. Values are bound with `.bind(...)`:

| Location | Statement source | Values |
|---|---|---|
| eventStore.ts:358-380 | `UPSERT_EVENT_SQL` | 19 bound columns |
| eventStore.ts:382-392 | `UPSERT_STATE_SQL` | 7 bound columns |
| eventStore.ts:463 | `UPSERT_EVENT_SQL` | bound via `bindEventRow` |
| eventStore.ts:466-467, 501 | `DELETE_EVENT_SQL`, `DELETE_PENDING_ONE_SQL` | bound id |
| eventStore.ts:480 | `INSERT_PENDING_SQL` | bound `(eventId, missingSince)` |
| eventStore.ts:486 | `UPSERT_STATE_SQL` | bound via `bindStateRow` |
| eventStore.ts:418-420, 433, 439, 477, 484, 519-521 | SELECT/DELETE constants | none / constant only |
| eventStore.ts:492 | `UPSERT_EVENT_SQL` | bound via `bindEventRow` |
| eventSeed.ts:204-227, 235, 259 | `UPSERT_EVENT_SQL`, `SELECT_EVENT_IDS_SQL` | bound columns / constant only |

- No string interpolation, concatenation, or dynamic table/column/IN-clause construction produces
  SQL text anywhere in `eventStore.ts`, `eventStoreSync.ts`, `eventSeed.ts`, or `eventStoreCli.ts`
  (eventStoreCli.ts issues no SQL).
- Chunking: event upserts/deletes are chunked at `EVENT_WRITE_CHUNK = 500` in
  `eventStore.ts:470-473` and `eventSeed.ts:230-238`.
- Test coverage: `eventStore.test.ts:106-126` (constants contain no interpolated values) and
  `eventStore.test.ts:671-...` (bound parameters, ids never appear in SQL text; the D1 fake throws
  on unrecognized SQL).
- Migration `worker/migrations/0000_create_event_store.sql` is DDL with no dynamic content; CHECK
  constraints pin `status`, `is_recurring`, `audience`, and `store_state.id = 1`.

## 4. Authorization review

| Surface | Evidence | Result |
|---|---|---|
| Create event | `manage.ts:274-279` verifies session + `canCreateEvents`; `validateCreateEvent` at 288-290 | unchanged, enforced |
| Delete event | `manage.ts:324-334` verifies session + `canCreateEvents`; id must match `SNOWFLAKE` in `index.ts:102,111-115` | unchanged, enforced |
| Removed archive routes | `/archive/health`, `/manage/archive/seed`, `/manage/archive/reconcile` are not in `ROUTES` (index.ts:73-89) or `resolveRoute` (index.ts:105-140); `worker/src/routes/archive.ts` deleted | 404 (test eventStoreSafety.test.ts:903-925) |
| Public/officer split | `eventsForRoute` (events.ts:125-127) filters via `publicEvents` (events.ts:294-296); `/officers/*` routes only (index.ts:76-77) | unchanged |
| Fail-closed audience | `audienceConfigFromEnv` (audience.ts:95-111) treats present-but-blank as null; `audienceIsConfigured` (121-123); routes serve `[]` with `X-Audience-Configured: false` when unconfigured (events.ts:158,169,203,213) | unchanged |
| Officer channel classification | `audienceForChannel` compares channel id to `OFFICERS_CHANNEL_ID` (audience.ts:147-153); no category-based classification remains | unchanged |
| No new public endpoint | `getEventStoreStatus` is referenced only by `eventStore.ts`, `eventStoreCli.ts`, and `worker/scripts/event-store.mjs`; no route in `index.ts` exposes store state or officer events | local-only CLI confirmed |
| Manage persistence gating | `persistManageWrite` skips unless `EVENTS_DB` bound, audience configured, and `store_state.seeded` (manage.ts:245-271) | enforced |
| CORS | `resolveAllowedOrigin` unchanged (pre-existing allowlist; `*` only as sole entry) | unchanged |

## 5. Threat model / abuse-case review

- **Unauthenticated D1 reads:** each event read does one `db.batch` of 3 SELECTs
  (`loadEventStore`, eventStore.ts:416-429). Fresh `fetched_at` returns HIT with zero Discord
  calls and zero D1 writes (eventStoreSync.ts:170-174). Stale read fetches Discord with a 5 s
  abort timeout (shared.ts:182, 321-342), best-effort audit paging bounded by
  `AUDIT_MAX_PAGES = 10` x `AUDIT_PAGE_SIZE = 100` (shared.ts:187-195, events.ts:62-81), and
  persists one diff via `ctx.waitUntil` only when configured and seeded
  (eventStoreSync.ts:184-188). No unbounded loops.
- **Ceiling:** `MAX_ARCHIVED_EVENTS = 2000` in `mergeArchive` (archive.ts:64, 192-205), bounding
  stored set and per-request read cost. `?channels=` filter is in-memory on the event list
  (events.ts:130-148), bounded by the event count; it never reaches SQL.
- **Audit paging:** cursor is a validated snowflake (`audit.ts:91`, `id` /\d{15,20}/); loop breaks
  on watermark, short page, missing oldest, or repeated cursor (events.ts:73-80).
- **Hostile event content / log injection:** cron logs counts and fixed skip reasons only
  (index.ts:262-274; test eventStoreSafety.test.ts:927-1002 asserts event names, descriptions,
  ids, and secrets never appear). Page-path error logs print only `err.message`
  (events.ts:164, 209). Discord fetch errors are status-only (shared.ts:336) and carry no token or
  body. `store_state.last_error` records `discord events unavailable: <detail>`,
  `audit log unavailable`, or `seed failed: <detail>` (eventStoreSync.ts:245-254,
  eventSeed.ts:325/342/386), never event content.
- **Seed missing-id reporting:** `missingIds` are opaque Discord snowflakes (event ids) only
  (eventSeed.ts:353, 477); `pendingVanished` in status JSON is the same id set
  (eventStore.ts:530-532). Format comments state no event names/descriptions are emitted
  (eventSeed.ts:462, 495).
- **Archive channel removal:** no `/messages` posting remains in `worker/src` (grep clean), so
  `allowed_mentions` handling is no longer relevant.
- **Data-integrity / audience-mislabel guard:**
  - Seed refuses with zero writes when audience unconfigured (eventSeed.ts:274-276, 416-419) or
    `EVENTS_DB` unbound (411-414), and on Discord/KV failure (421-445).
  - Seed is additive only, verifies every target id before setting `seeded`
    (eventSeed.ts:337-402), and `applyEventDiff` writes the state row last as the commit marker
    (eventStore.ts:470-487).
  - Reconcile skips unless seeded and configured (eventStoreSync.ts:232-239); partial reads record
    only `last_error` (213-218, 242-254).
  - Refresh does not persist unless configured and seeded (eventStoreSync.ts:184-188).
  - Tests: `eventStoreSafety.test.ts` (rules 1, 2, 3; seed refusal; idempotence; removed routes;
    cron logs).
- **CLI safety:**
  - Flags parsed strictly; unknown options/subcommands rejected and `--dry-run` refused with
    `status` (eventStoreCli.ts:66-101).
  - `--dry-run` returns before any write path (eventSeed.ts:311-318); test confirms zero D1 writes
    and exit 0 (eventStoreCli.test.ts:525).
  - `--local` sets local persist path and `remoteBindings: false`; default is
    `remoteBindings: true` (eventStoreCli.ts:190-198).
  - Proxy `dispose()` always runs in `finally` and a dispose error turns exit 0 into 1
    (eventStoreCli.ts:218-227).
  - Exit codes: 0 on ok seed / status read; 1 on usage, missing token, refused/incomplete/failed
    seed, D1 error, proxy error, dispose error (eventStoreCli.ts:162-166, 168-229).
  - `node --import tsx` uses the existing root devDependency `tsx` (4.23.16 installed; resolves
    from worker cwd). No supply-chain addition.
- **D1 export/rollback docs:** `worker/README.md:1330-1334` gives
  `npx wrangler d1 export autoboat-events --remote --output d1-events-backup.sql` with no secret
  arguments or handling. (See non-blocking note 4.)

## 6. Dependency / SCA review

- Root `package.json`, `bun.lock`, `package-lock.json`: unchanged in the diff (0 lines).
- `worker/package.json`: only two scripts added (`events:seed`, `events:status`, both
  `node --import tsx scripts/event-store.mjs ...`). No dependency added or changed.
- `@cloudflare/workers-types`, `typescript`, `wrangler` remain existing devDependencies.
- No new runtime dependency, no new transitive package, no lockfile change.

## 7. Responsible-AI review

No AI-enabled behavior is introduced. The change is deterministic D1 persistence, HTTP route
handling, scheduled reconciliation, and a local operator CLI. There are no model calls, no
training or inference data, no automated decision-making about people, no profiling, and no
generated public content. No RAI policy concerns.

## 8. Findings

Blocking: none.

Non-blocking (recommendations, none gate sign-off):

1. **`tsx` undeclared in `worker/package.json`.** The new scripts run `node --import tsx` but
   `worker/package.json` does not list `tsx` in its devDependencies; it resolves from the root
   `node_modules` (`package.json` root devDependencies, 4.23.16 installed). Inside this repo that
   works and is asserted by `eventStoreCli.test.ts:626-649`. If the worker dir is ever installed
   standalone the script fails loudly at startup. Optional: add `"tsx": "latest"` to
   `worker/package.json` devDependencies for clarity.
2. **Pending-vanished final batch is not chunked.** `applyEventDiff` chunks event writes at 500
   (eventStore.ts:470-473) but the final batch contains the full `pendingSince` insert set plus the
   state row (eventStore.ts:475-487). In practice this is bounded by the number of upcoming events
   Discord stopped reporting (well under any D1 batch limit for a team calendar), so it is an
   observation rather than a defect.
3. **Upstream error strings logged verbatim.** `event store failed: <err.message>`,
   `event store unavailable: <message>`, and manage-write failure logs interpolate
   `err.message` without newline escaping (index.ts:273, events.ts:164/209, manage.ts:269). The
   error sources are trusted bindings and status-only Discord errors (shared.ts:336), so there is
   no attacker-controlled data path; noting for completeness.
4. **D1 export backup is not gitignored.** `worker/README.md:1333` writes
   `d1-events-backup.sql` into the worker directory. `.gitignore` and `worker/.gitignore` have no
   `*.sql` rule (migration SQL is tracked). The export is plaintext and would contain officer-event
   rows if committed. Recommendation for the deploy/docs owner: either name the backup outside the
   repo or add a `.gitignore` entry (e.g. `d1-events-backup.sql`) before T-022 runs the rollback
   procedure.
5. **Stale-read traffic amplification (pre-existing design).** Unauthenticated requests during a
   stale window each perform a Discord refetch, a bounded audit read, and schedule a diff persist
   until `fetched_at` advances; this mirrors the prior KV cache behavior and is bounded by the
   180 s TTL floor and Discord timeouts. No new exposure introduced by this change.

## 9. Verdict

PASS. Secret scan clean, SQL fully parameterized, authorization and audience gating intact,
removed archive routes 404, logs free of event data and secrets, no dependency changes, no
Responsible-AI concerns. Non-blocking notes above can be addressed opportunistically; none
blocks sign-off.
