# ADR-001: Use Cloudflare D1 as the authoritative event store

- Status: Proposed
- Date: 2026-12-18
- Feature: `specs/features/001-d1-event-store/` (spec: `001-d1-event-store.md`)
- Supersedes: the Discord archive channel design documented in `.github/instructions/discord-events.instructions.md` and `worker/README.md` ("The archive channel (authoritative store)")

## Context

The Worker serves Discord guild scheduled events at `/events`, `/officers/events`,
`/calendar.ics`, and `/officers/calendar.ics`. Discord's scheduled-events endpoint only
returns `SCHEDULED`/`ACTIVE` events, so past events disappear from the API and the Worker
must keep its own history. Today that history lives in an officer-only Discord text channel
(the authority) with KV `events:v2` as a derived cache in front of it.

That design carries machinery that exists only because the store is a chat channel:

- one Discord message per event with a marker line, a YAML display block, and a JSON record;
- paginated message reads, rate-limited message writes, unreadable-message repair, and a
  seeded flag plus a known-id floor;
- channel-changed detection because message ids are scoped to a channel;
- extra bot permissions (`READ_MESSAGE_HISTORY`, `SEND_MESSAGES`, `MANAGE_MESSAGES`);
- a single-blob KV value rewritten in full on every miss with a `MAX_ARCHIVED_EVENTS`
  ceiling standing in for real storage;
- three archive-only HTTP routes (`/archive/health`, `/manage/archive/seed`,
  `/manage/archive/reconcile`) and the officers-calendar `ArchiveRefresh` control.

The team wants one authoritative relational store for event history, no HTTP archive surface,
and unchanged public calendar behavior.

## Decision

Use Cloudflare D1, bound as `EVENTS_DB` (database `autoboat-events`), as the single
authoritative event store.

- Schema lives in `worker/migrations/` (`0000_create_event_store.sql`): `events` (one row
  per Discord event id, lossless `CalendarEvent` columns, indexed `start_ms`), a singleton
  `store_state` (seeded marker, `fetched_at`, `audit_watermark`, `last_reconcile`,
  `last_error`), and `pending_vanished` (two-read vanished tracking).
- The Worker reads and writes D1 only through a structural `EventDb` interface
  (`worker/src/eventStore.ts`); all SQL is parameterized.
- Merge and retention stay in pure TypeScript (`mergeArchive` in `worker/src/archive.ts`);
  D1 stores the merged result and writes are diff-based (upsert changed rows, delete removed
  ids) in chunked batches, with the state row committed last as the freshness marker.
- The archive channel implementation, all three archive routes, `ARCHIVE_CHANNEL_ID`, the
  archive KV keys, `messageIds*` fields, the `ArchiveRefresh` UI/client/CSS, and their tests
  are removed. `EVENTS_KV` stays bound for gallery keys only.
- Existing history moves once through a non-HTTP operator command
  (`worker/scripts/event-store.mjs seed`, wrapped as `bun run events:seed`) whose core is an
  exported, tested function (`seedEventStore` in `worker/src/eventSeed.ts`). The script uses
  wrangler's `getPlatformProxy` remote bindings to read production D1 and the legacy KV key
  `events:v2`. The legacy KV read is confined to the seed path.
- The `*/15` cron reconciles D1 and persists reconcile state; observability is the tested
  `getEventStoreStatus` loader plus cron logs and the `events:status` script, with no HTTP
  health route.
- The three safety rules carry over: never write from a partial read, never treat the store
  as authoritative before `seeded` is set, never write while the officer audience config is
  invalid.

## Alternatives considered

1. **Keep the Discord archive channel.** Rejected: it keeps the channel-sync layer, the
   message rate limits and retry/backoff code, extra bot permissions, and the history inside
   a chat channel. It also keeps a store that cannot be queried relationally and needs a
   bespoke message format with YAML/JSON dual encoding.
2. **KV only (make `events:v2` the authority, drop the channel).** Rejected: KV is a
   single-blob value rewritten in full on every write, has no transactional multi-key updates,
   a 25 MiB value cap, a free-tier write budget that already forces a 180 s TTL floor, and no
   way to store reconcile state without extra keys competing for the same budget. It would
   keep the `MAX_ARCHIVED_EVENTS` ceiling as a storage stopgap.
3. **D1 with D1 read replication or a second cache tier.** Rejected as over-engineering: the
   event set is a few hundred rows on a team calendar; one batched SELECT on a fresh hit is
   well inside free-tier limits, and a second caching tier would reintroduce a stale-cache
   store to keep consistent.
4. **An HTTP seed/health route on the Worker.** Rejected by the confirmed scope decision:
   the archive routes are removed outright; the seed is a one-time operator action better run
   locally against production bindings, and health is a status function/script.

## Consequences

Positive:

- One authoritative store with real rows, a schema, and transactional `batch()` writes;
  reconcile state, pending-vanished rows, and event data live in one database.
- No archive-channel permissions or message-rate-limit handling; no message read-back,
  repair, or channel-changed invalidation.
- The public API surface is unchanged; the only site change is removing the ArchiveRefresh
  control.
- Fresh reads perform one D1 batch (three SELECTs) and zero writes, so D1 row-write usage
  stays tied to stale refreshes and the 15-minute cron.

Negative and operational:

- A new Cloudflare resource must be provisioned once (`wrangler d1 create autoboat-events`),
  its `database_id` pasted into `worker/wrangler.jsonc`, and migrations applied locally and
  remotely before the Worker serves history.
- The Worker now depends on D1 availability: an unbound or failing D1 makes event routes
  return 502 (never an empty list) and manage routes skip the store patch while still
  succeeding in Discord.
- Switching stores requires a one-time seed after deploy; until the seed completes, routes
  serve live-only events without persisting history.
- Rollback to the previous Worker is only complete for events created after cutover if D1 is
  exported first (`wrangler d1 export`); the legacy KV key and archive channel should stay
  in place through a soak period before optional cleanup.
- Tests move from KV stubs to a shared in-memory D1 double
  (`src/test/worker/d1Fake.ts`), which must track the SQL the store uses.

## References

- PRD: `specs/prd.md`
- Stories: `specs/features/001-d1-event-store/stories.md`
- Implementation spec: `specs/features/001-d1-event-store/001-d1-event-store.md`
- Task plan: `specs/features/001-d1-event-store/tasks.md`
