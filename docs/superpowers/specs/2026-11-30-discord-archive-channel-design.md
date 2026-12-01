# Discord channel as the durable event archive

## Intent

The calendar's event history has not been reliable. Past events disappear, and
the cause is structural rather than a single bug: the entire history lives in
one KV value that is rewritten in full on every cache miss, so any single bad
write, lost key, or shape change destroys it permanently with no second copy to
rebuild from. The team also wants the archive to be something they can look at
in Discord, which is simpler and more intuitive than a KV blob.

The fix: an officer-only Discord channel becomes the **authoritative** record.
KV is demoted to a cache in front of it -- explicitly derived, explicitly
disposable, and never a source of truth.

## Goals

- The channel is the only durable store. Losing KV loses nothing but latency.
- Past events never disappear from `/events`, `/calendar.ics`, or `/officers/*`,
  within whatever retention is configured.
- Officers can read and, if they choose, edit the history directly in Discord.
- Each archived event is readable as YAML at a glance and machine-restorable from
  a JSON block in the same message.
- The calendar stays as fast as it is today: the channel is never on the hot
  path of a normal read.
- Deleting an event removes it from the calendar and from the channel. A
  deletion stays a deletion.

## Non-goals

- Keeping KV as a fallback authority. It is a cache, full stop.
- Making the archive channel public. It is officer-only by construction.
- Parsing events out of messages for anything other than restoring the cache.
- Changing the website's rendering, the API shape, or the `.ics` format.
- Archiving anything other than guild scheduled events.
- Keeping deleted events as tombstones. Explicitly rejected by the team.

## Anti-goals

- Publishing officer events into a channel anyone can read.
- Treating a failed channel read as an empty archive and overwriting it, which is
  the failure mode this change exists to end.
- Resurrecting a deleted event because a stale cache still held a copy.
- Deploying without seeding: the channel starts empty, so an unseeded first read
  would look like "history is gone" and the cache would be rebuilt to match.
- Treating a cache write failure as data loss. It costs a refetch, not an event.
- Treating an unseeded channel as a valid empty archive. The seeded flag gates
  authority so the channel cannot answer "no history" before it holds any.
- Storing records as YAML. Readable YAML is display; JSON is storage.

## Approaches considered

**A. Channel is the authority, KV is a cache. (chosen)**
Seed the channel once from the current KV value, then read the channel whenever
the cache is cold or unparseable. A cron reconciles the channel with Discord. A
failed channel read refuses to overwrite anything.

**B. Archive channel as an append-only journal, KV untouched.**
Cheaper on the hot path but the channel becomes thousands of unreadable delta
messages and KV remains the sole authority, so the wipe-on-bad-write property
stays. Rejected: it does not fix the actual problem.

**C. Channel is the only store, KV dropped for events.**
Simplest mental model, but every page view becomes several Discord REST calls
with no edge caching, so pages get slower and traffic meets Discord's rate
limit. Rejected: the cache is worth keeping; its flaw was being the sole copy,
which A fixes by demotion rather than deletion.

## Design

### Configuration

One new optional var in `worker/wrangler.jsonc`:

- `ARCHIVE_CHANNEL_ID` -- the officer-only text channel that holds the archive.
  Production value `1577180088313839707`. Unset or blank means the feature is
  off: no seeding, no cron reconcile, and the Worker behaves exactly as it does
  today. Public config, not a secret: a channel id is not a capability, and the
  channel's own permission overwrites are what keep it officer-only.

One channel holds everything, public and officer events alike, because the
channel itself is officer-only. This is the team's explicit choice and it
removes a whole class of leak: there is no second channel to misconfigure and no
"which archive does this event go in" decision.

Access control is the channel's permission overwrites, exactly as with the
officer voice channel. WARNING: the bot must be able to read, write, and delete
messages there; if it cannot, archiving is skipped and reported, never silently
degraded.

Bot role permissions required, in addition to the existing `VIEW_CHANNEL` and
`VIEW_AUDIT_LOG`:

| Permission | Value | Needed for |
| --- | --- | --- |
| `READ_MESSAGE_HISTORY` | 65536 | reading the archive back |
| `SEND_MESSAGES` | 2048 | posting events |
| `MANAGE_MESSAGES` | 8192 | editing posts and removing deleted events |

Combined with the existing two, the role totals **77824**. WARNING: add these to
the bot's auto-created role in Server Settings. Re-opening the invite URL grants
nothing to an install that already has the bot.

### Seeding (one time, before the channel is authoritative)

The current KV value holds the entire history and it is the only copy in
existence. The channel starts empty. Making the channel authoritative therefore
requires that history be moved into it **before** anything reads the channel for
real, or the first read reports an empty archive and every past event vanishes
from the site.

Seed procedure, run once:

1. Compute the target set **independently of the channel**: fetch Discord's live
   list, read the audit log for deleted ids, and merge those over the current KV
   value with the same `mergeArchive` the read path uses. This is the set the
   archive is supposed to hold.
2. Write every event in that target set into the channel that is not already
   there, in the normal message format.
3. Re-read the channel and compare its event ids against the target set exactly.
4. Only if they match, set the seeded flag (`archive:seeded:v1` in KV).

WARNING: **Do not verify the seed against KV.** KV may already be stale, so
"the channel now matches KV" proves nothing and can report success while history
is still missing. The target set is computed from KV *plus* Discord's live list
*plus* the audit log; verification compares the channel against that computed
set, never against its own input.

WARNING: the seed must be **idempotent and resumable**. Discord has no atomic
multi-message write, so an interrupted seed leaves a partial channel. The seed
therefore posts only the ids missing from the channel, which makes a re-run
repair an interrupted one. It never deletes and never truncates a record.

WARNING: **the read path must not treat the channel as authoritative until the
seeded flag is set.** With the flag unset, the Worker behaves exactly as it does
today and KV remains the store. That is what makes an unseeded channel, a skipped
seed, a wrong `ARCHIVE_CHANNEL_ID`, or a seed that died halfway harmless: none of
them can present an empty history as fact.

The seed is a one-off, operator-invoked path -- a `wrangler`-driven command or an
authenticated management route. It is not wired into the cron or the read path.

NOTE: once seeded, the reconcile computes the same set on every run, so the seed
is inert afterwards. Running it again is a no-op when the ids already match.

### Authority and the read path

The channel is the authority; KV is a cache that mirrors it. The channel is NOT
read on every cache miss -- with `CACHE_TTL_SECONDS` at 180 that would be ~480
channel paginations a day and would put Discord latency on page loads.

- **Cache fresh:** serve KV. No Discord call at all, exactly as today.
- **Cache cold or unparseable:** read the channel, rebuild the cache from it,
  then merge Discord's live list over that (live wins for anything currently
  scheduled). Write the result to KV.
- **Cron, every 15 minutes:** read the channel, fetch Discord live, read the
  audit log, reconcile, and write both the channel and KV.

Writes to the channel only happen on the cron and on operator actions. Reads of
the channel only happen on a cold cache. Neither is on the normal request path.

### Reconciliation

1. Read the archive channel (the authority).
2. If that read fails, serve KV if it has anything and do not modify anything. A
   failed read is not an empty archive, and the authority is never written from
   a partial view.
3. Fetch Discord's live scheduled events.
4. Read the audit log for deleted ids (see "Deleted events").
5. Merge: live events win by id; archive events Discord no longer reports are
   kept, with the same `completed` rewrite `mergeArchive` applies; audit-log
   deletions are removed.
6. Diff the merged set against the channel: post new ids, edit changed ones,
   delete the messages of audit-log deletions and of retention-pruned events.
7. Write the merged set to KV.

The diff is on event id plus a content hash, so a no-op reconcile writes nothing.

WARNING: channel writes require a successful channel read AND a successful
Discord fetch. A partial view never produces a write, because the only way to
lose history here is to write a smaller archive over a larger one.

WARNING: the same `audienceIsConfigured` guard that protects the KV write today
must protect channel writes. While the officer channel is unconfigured every
event normalizes as `public`, and writing that into the authoritative copy would
permanently mislabel officer events -- the exact leak the audience filter exists
to prevent.

NOTE: because the channel is authoritative, an officer editing or deleting a
message in it is a real edit to the archive, and that is intended. The next
reconcile treats what it reads as the truth and repairs the cache to match. The
one thing it will undo is the deletion of a message whose event Discord still
lists, because a live event must appear on the calendar.

### Message format

One message per event, keyed by Discord event id, edited in place.

````text
<!-- autoboat-archive:v1 -->
**Subteam Weekly Meeting** | starts 2026-11-30 19:00
```yaml
name: Subteam Weekly Meeting
starts: "2026-11-30T19:00:00-05:00"
ends: "2026-11-30T20:00:00-05:00"
channel: Software
status: scheduled
recurring: weekly
```
```json
{"id":"1234","name":"Subteam Weekly Meeting","start":"...","cancelledDates":[]}
```
````

The message has two blocks with different jobs:

- **The YAML block is for humans.** It is generated for readability and is never
  parsed back. Officers read, search, and copy from it.
- **The JSON block is the record.** It is what the reconcile parses on a cold
  read. It is the authoritative copy of the event.

WARNING: **YAML is not the storage encoding, and this is deliberate.** The
Worker has no YAML library and zero runtime dependencies, and YAML's implicit
typing is lossy in exactly the ways that would corrupt an archive: an unquoted
`yes` becomes a boolean, an unquoted `2026-11-30` becomes a date, `01234` becomes
an octal-or-string depending on the parser, and `null`/`~` collapse. Round-tripping
the team's only copy of its history through that is the class of silent data loss
this change exists to eliminate. JSON has no implicit types, needs no parser, and
is byte-for-byte stable.

NOTE: if a YAML library is added later, the JSON block stays. Promoting YAML to
the storage format would mean quoting every scalar defensively and pinning a
parser version, for no gain over JSON.

The HTML-comment marker on the first line is how the Worker recognizes its own
messages. Anything without that marker is ignored and never edited or deleted,
so an officer can talk in the channel without corrupting the archive. The marker
carries a version, so a future format change is detectable rather than silently
misparsed.

WARNING: Discord caps a plain message at 2000 characters and an event
description alone can run to 1024 before escaping, so message content cannot hold
both blocks reliably. Both go in an **embed** (description allows 4096); the
marker and the summary line stay in the message content. If the blocks still
exceed the limit, the reconcile fails that event and logs it rather than
truncating, because a truncated record would restore as corrupt data.

Message order in the channel is not meaningful. Order comes from the event data,
so a message never has to be moved or reposted to correct it.

### Deleted events

Discord's scheduled-events endpoint cannot express a deletion (a completed event
and a deleted one both simply leave the list), so the guild audit log is what
distinguishes them: an entry of type 102 (`GUILD_SCHEDULED_EVENT_DELETE`) names
the deleted id. That signal already exists in `worker/src/audit.ts` and today
makes `mergeArchive` drop the id.

Because the channel is the authority, dropping from the cache is not enough: the
channel would still hold the message and the next cold read would resurrect the
event. An audit-log deletion must therefore also delete the event's message. If
that delete fails the event is still removed from the cache and the mismatch is
logged; the next reconcile retries it, because the message is present while both
Discord's list and the audit signal say it should not be.

Deleting an event from the website's own Delete button removes it from Discord
with the bot's token and receives the same handling.

WARNING: the audit signal is **best-effort and time-bounded**. Discord retains
audit entries for a limited period and `fetchDeletedEventIds` currently reads a
single page of 100. The reconcile must paginate the audit read (walking `before`
backwards to a recorded watermark) so a busy week cannot push a deletion off the
first page, and the guarantee must be documented as "a deletion is honored as
long as its audit entry is still readable", not as absolute. With tombstones
rejected there is no fallback signal, and pretending otherwise would be the same
kind of silent loss this change is fixing.

There is no tombstone, no `deleted` flag, and no "was here" record. An event the
team removed is gone from the channel, gone from the cache, and gone from the
calendar.

### Interaction with retention

`RETENTION_DAYS` and `MAX_ARCHIVED_EVENTS` still apply, and now they prune the
authority rather than a copy. When an event is pruned its channel message is
deleted, so the two stores never disagree. The promise is "history is kept
indefinitely, unless retention was explicitly configured", which is how the
current Worker already behaves; the channel does not silently extend it.

### KV's role after this change

Unchanged key, unchanged write budget, unchanged freshness logic. What changes is
its status: the value is derived, so `parseCacheEntry` returning null costs one
channel read rather than the entire history. A cache write that fails costs a
refetch on the next request, not an event.

### Keeping the channel current without traffic

Add a second cron entry, reusing the existing `scheduled` handler. One extra KV
write every 15 minutes (96/day) raises total writes from roughly 768/day to
roughly 864/day, still under the free tier's 1,000. The cron is what makes the
channel a true archive rather than "whatever the last visitor happened to
trigger", and it is the only steady-state writer.

Duplicate messages for one id (two overlapping reconciles, or an officer pasting
a record): the reconcile keeps the one it can verify and deletes the rest, so the
channel converges. The reconcile is idempotent and last-write-wins is acceptable
because every writer is computing the same merged set.

### Failure behavior

- Archive channel unreadable: serve KV if populated, log, modify nothing.
- Archive channel unwritable but readable: serve the read result, log, and retry
  the write on the next run.
- Discord events endpoint down but the channel or cache holds an archive: serve
  it.
- Everything cold and no channel configured: 502, as today.
- Channel message unparseable (marker present, JSON broken): skip it, do not
  delete it, keep it out of the merge, and log it.

## What is left to the builder

- The exact pagination and batching strategy for message reads, edits, and
  deletes.
- How the seed is invoked (a management route behind the officer session, or a
  script run with `wrangler`), and how it reports progress.
- Which fields the readable YAML block shows, and its exact key names. The JSON
  block is fixed by the `CalendarEvent` type; the YAML block is presentation.
- The precise hash used for the "has this event changed" comparison. It should
  cover the JSON block only, so cosmetic edits to the YAML block are not treated
  as data changes.
- The test layout, following `src/test/worker/` conventions.
- How to report archive health (seeded or not, last reconcile, message count) on
  `/audiences` or a sibling route so it can be verified with one `curl`.
- The audit watermark's storage (a KV key alongside the events key is the
  obvious candidate).
