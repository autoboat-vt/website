/**
 * Reconciling the Discord archive channel with Discord's live event list.
 *
 * This is where the archive's authority rules live. The channel is the durable
 * record; KV is a cache derived from it. Three rules make that safe, and every
 * one of them is about refusing to write from an incomplete view:
 *
 * 1. **Never write the channel from a partial read.** A failed page fails the
 *    whole read, and a failed read means no channel write at all.
 * 2. **Never write the channel before it has been seeded.** Until the flag is
 *    set, the channel is empty while KV holds the history, so treating it as
 *    authoritative would rebuild the cache to match an empty channel and destroy
 *    everything. See `shouldTreatChannelAsAuthority`.
 * 3. **Never write the channel while the audience config is broken.** Every event
 *    normalizes as `public` when the officer channel is unconfigured, and writing
 *    that into the authority would permanently mislabel officer events.
 *
 * The desired archive is always `mergeArchive(channel, live, now, retention,
 * deletedIds)`, which is the same function the cache has always used. That is
 * deliberate: the archive's behavior (keep everything Discord stops reporting,
 * drop what the audit log says was deleted, mark ended events `completed`) is
 * unchanged. Only the STORE moved.
 */

import { type EventsCacheEntry, KEEP_FOREVER_MS, mergeArchive } from "./archive";
import {
    type ArchivedEvent,
    type ArchiveMessagePayload,
    diffArchive,
    payloadFits,
    renderArchiveMessage,
} from "./archiveChannel";
import { deleteArchiveMessage, editArchiveMessage, postArchiveMessage, readArchiveChannel } from "./archiveDiscord";
import type { CalendarEvent } from "./events";

/** What one reconcile did, for the log line and the health route. */
export interface ReconcileResult {
    /** Events posted to the channel for the first time. */
    posted: number;
    /**
     * Ids of the events whose posts/edits Discord CONFIRMED in this run.
     *
     * WARNING: The seed verifies against this, not against a read-back. A read
     * immediately after a burst of creates can come back missing the newest
     * messages, which made every seed run believe it had posted nothing and
     * re-post the whole history -- turning a slow seed into a rate-limit storm.
     * A message id returned by Discord is proof the write landed; a read is a
     * later, weaker observation of the same fact.
     */
    confirmed: string[];
    /** Events whose message was rewritten because the record changed. */
    edited: number;
    /** Messages removed: deletions, retention prunes, and duplicates. */
    deleted: number;
    /** Events already correct, so nothing was written. */
    unchanged: number;
    /**
     * Events that needed a write but whose record would not fit Discord's embed
     * limit. They are skipped, never truncated.
     *
     * NOTE: The seed does not need this to know whether it worked -- it re-reads
     * the channel and compares ids, so anything that failed to land shows up as
     * `missing`. This list exists to explain WHY in the response.
     */
    tooLarge: string[];
    /** Non-fatal problems (a message that could not be written, a failed edit). */
    warnings: string[];
    /**
     * Unreadable messages removed and re-posted in the current format.
     *
     * NOTE: Non-zero means the channel held messages with no usable record -- the
     * usual cause is an embed stripped for a missing EMBED_LINKS permission, or
     * messages posted before the record moved into the message content.
     */
    repaired?: number;
    /**
     * Event id -> Discord message id, for everything verified present after this
     * run (posted, edited, or unchanged).
     *
     * Persisted to the cache so the NEXT diff knows what is archived even if the
     * channel read returns nothing. See `EventsCacheEntry.messageIds`.
     */
    messageIds: Record<string, string>;
}

/** An empty result, used when a reconcile is skipped. */
export function emptyReconcileResult(): ReconcileResult {
    return {
        posted: 0,
        edited: 0,
        deleted: 0,
        unchanged: 0,
        tooLarge: [],
        warnings: [],
        confirmed: [],
        messageIds: {},
    };
}

/**
 * Whether the channel may be treated as the authority.
 *
 * WARNING: Three separate conditions, and each exists because skipping it loses
 * data. Unseeded means the channel has never held the history. Unconfigured
 * means classification is broken and every event would be written as public.
 * A blank channel id means the feature is off.
 */
export function shouldTreatChannelAsAuthority(options: {
    channelId: string | undefined;
    seeded: boolean;
    audienceConfigured: boolean;
}): boolean {
    const id = options.channelId?.trim();
    return Boolean(id) && options.seeded && options.audienceConfigured;
}

/** The archive's recorded state between runs, stored under ARCHIVE_STATUS_KV_KEY. */
export interface ArchiveStatus {
    /** Epoch ms of the last finished reconcile, or null if it never ran. */
    lastReconcile: number | null;
    /** The last failure, already de-identified, or null. */
    lastError: string | null;
    /**
     * Newest audit-log snowflake already consumed.
     *
     * This is the pagination watermark: the next run pages backwards only until
     * it reaches this entry, so a deletion cannot be pushed off page one by a
     * busy week of unrelated audit traffic.
     */
    auditWatermark: string | null;
    /**
     * Events the archive holds that Discord's list did NOT contain on the last
     * successful fetch, as `id -> first-missing epoch ms`.
     *
     * WARNING: This exists so an event cannot be dropped on a single observation. A
     * truncated Discord response, an edge-cache hiccup, or a guild blip would
     * otherwise look exactly like "the team deleted this", and the archive would
     * erase a real event. The absence has to hold across TWO separate reads
     * before it counts as confirmed.
     */
    missingSince: Record<string, number> | null;
}

/**
 * How long an upcoming event must stay missing before the archive drops it.
 *
 * Deliberately longer than one cron interval so two DIFFERENT runs must agree.
 * The value is a floor, not a delay: the drop happens on the second reconcile
 * that does not see the event, whenever that is.
 */
export const VANISH_CONFIRM_MS = 10 * 60 * 1000;

/**
 * Ids of upcoming events whose disappearance has been confirmed.
 *
 * An event qualifies when it is absent from `live`, present in `missingSince`
 * from an earlier run (`now - firstSeen >= VANISH_CONFIRM_MS`), and had not
 * started. Those three together make "the team deleted this before it happened"
 * the only explanation left.
 *
 * WARNING: Purely a function of the stored state and this run's live list. It
 * never mutates anything and never reads the clock beyond `now`, so the rule is
 * unit-testable and cannot be affected by the audit log being unavailable.
 */
export function confirmedVanished(
    stored: CalendarEvent[],
    live: CalendarEvent[],
    missingSince: Record<string, number> | null,
    now: Date,
): Set<string> {
    const liveIds = new Set(live.map((event) => event.id));
    const nowMs = now.getTime();
    const confirmed = new Set<string>();
    for (const event of stored) {
        if (liveIds.has(event.id)) continue;
        if (event.status === "canceled") continue;
        const startMs = new Date(event.start).getTime();
        // Only upcoming events: an ended one may legitimately have completed.
        if (Number.isNaN(startMs) || startMs <= nowMs) continue;
        const firstMissing = missingSince?.[event.id];
        if (typeof firstMissing !== "number") continue;
        if (nowMs - firstMissing >= VANISH_CONFIRM_MS) confirmed.add(event.id);
    }
    return confirmed;
}

/**
 * The next `missingSince` map: this run's absences, keeping original timestamps.
 *
 * Events that reappear are removed, so a transient blip does not accumulate
 * toward a drop later. Events that are dropped stop being tracked naturally,
 * because they are no longer in `stored`.
 */
export function nextMissingSince(
    stored: CalendarEvent[],
    live: CalendarEvent[],
    missingSince: Record<string, number> | null,
    now: Date,
): Record<string, number> {
    const liveIds = new Set(live.map((event) => event.id));
    const next: Record<string, number> = {};
    for (const event of stored) {
        if (liveIds.has(event.id)) continue;
        if (event.status === "canceled") continue;
        const startMs = new Date(event.start).getTime();
        if (Number.isNaN(startMs) || startMs <= now.getTime()) continue;
        // Keep the FIRST observation, which is what makes the window meaningful.
        next[event.id] = missingSince?.[event.id] ?? now.getTime();
    }
    return next;
}

/**
 * The recorded message ids, but only if they belong to THIS channel.
 *
 * WARNING: Discord message ids are scoped to a channel, so a channel that was
 * recreated or re-pointed invalidates all of them. Trusting stale ids would make
 * every event look archived and post nothing to the new channel. Returning an
 * empty map instead means the next reconcile simply posts the archive afresh,
 * which is the correct recovery.
 */
export function messageIdsForChannel(
    entry: EventsCacheEntry | null,
    channelId: string | undefined,
): Record<string, string> {
    if (!entry?.messageIds) return {};
    const id = channelId?.trim();
    if (!id) return {};
    if (entry.messageIdsChannelId !== id) return {};
    return entry.messageIds;
}

/**
 * Whether the recorded state belongs to a DIFFERENT channel, so the archive must
 * be treated as unseeded for this one.
 *
 * Returning true is not an error: it just means the seeded flag and ids describe
 * another channel and cannot be trusted here.
 */
export function channelChanged(entry: EventsCacheEntry | null, channelId: string | undefined): boolean {
    const id = channelId?.trim();
    if (!id) return false;
    if (!entry?.messageIdsChannelId) return false;
    return entry.messageIdsChannelId !== id;
}

/** Build the health report from the values the Worker already holds. */
export function archiveHealth(options: {
    channelId: string | undefined;
    seeded: boolean;
    audienceConfigured: boolean;
    entry: EventsCacheEntry | null;
    status: ArchiveStatus | null;
}): {
    configured: boolean;
    seeded: boolean;
    channelId: string | null;
    authoritative: boolean;
    cachedEvents: number;
    cachedFetchedAt: number | null;
    lastReconcile: string | null;
    lastError: string | null;
    /**
     * Upcoming events currently missing from Discord's list, awaiting a second
     * confirming read before they are dropped.
     *
     * Surfaced so the deletion window is OBSERVABLE rather than silent: if this
     * is non-zero and not clearing, Discord is returning a partial list and the
     * archive is (correctly) refusing to act on it.
     */
    pendingVanished: string[];
} {
    const id = options.channelId?.trim() ?? "";
    return {
        configured: id.length > 0,
        seeded: options.seeded,
        channelId: id.length > 0 ? id : null,
        authoritative: shouldTreatChannelAsAuthority(options),
        cachedEvents: options.entry?.events.length ?? 0,
        cachedFetchedAt: options.entry?.fetchedAt ?? null,
        lastReconcile: options.status?.lastReconcile ? new Date(options.status.lastReconcile).toISOString() : null,
        lastError: options.status?.lastError ?? null,
        pendingVanished: Object.keys(options.status?.missingSince ?? {}),
    };
}

/**
 * Apply a diff to the channel.
 *
 * Posts and edits are attempted independently so one oversized or rejected event
 * cannot stop the rest of the archive from being written. Deletes are attempted
 * last: they are the only destructive step, and doing them after the writes means
 * a mid-run failure leaves the channel with a superset of the archive rather than
 * a gap.
 *
 * Returns counts plus warnings; it never throws, because a reconcile failing
 * halfway must not blank the calendar. The next run repairs it, since the diff is
 * computed fresh every time.
 */
export async function applyArchiveDiff(
    token: string,
    channelId: string,
    desired: CalendarEvent[],
    existing: ArchivedEvent[],
    options: {
        /**
         * Whether messages for events absent from `desired` may be removed.
         *
         * WARNING: Pass FALSE from the seed. The seed posts events KV already holds,
         * and an event the archive should keep can legitimately be missing from
         * `desired` during a seed (a failed lookup, a stale cache being
         * reconstructed). Deleting there would destroy history on the one
         * operation that is supposed to preserve it. Only the steady-state
         * reconcile deletes, and only because its `desired` set is computed
         * from the channel itself.
         */
        allowDeletes?: boolean;
    } = {},
): Promise<ReconcileResult> {
    const result = emptyReconcileResult();
    const diff = diffArchive(desired, existing);
    result.unchanged = diff.unchanged;
    // An event whose message already matches IS present, so it counts as
    // confirmed ground for the seed's verification.
    const alreadyPresent = new Set(desired.map((event) => event.id));
    const editedIds = new Set(diff.toEdit.map((entry) => entry.event.id));
    const postedIds = new Set(diff.toPost.map((event) => event.id));
    for (const archived of existing) {
        const target = archived.event;
        if (alreadyPresent.has(target.id) && !editedIds.has(target.id) && !postedIds.has(target.id)) {
            result.confirmed.push(target.id);
            // Already correct, so its message id is known too.
            result.messageIds[target.id] = archived.messageId;
        }
    }

    for (const event of diff.toPost) {
        const payload = renderArchiveMessage(event);
        if (!payloadFits(payload)) {
            result.tooLarge.push(event.id);
            continue;
        }
        const posted = await postArchiveMessage(token, channelId, payload);
        if (!posted.ok) {
            result.warnings.push(posted.detail);
            continue;
        }
        result.posted++;
        result.confirmed.push(event.id);
        result.messageIds[event.id] = posted.messageId;
    }

    for (const { messageId, event } of diff.toEdit) {
        const payload = renderArchiveMessage(event);
        if (!payloadFits(payload)) {
            result.tooLarge.push(event.id);
            continue;
        }
        const edited = await editArchiveMessage(token, channelId, messageId, payload);
        if (!edited.ok) {
            result.warnings.push(edited.detail);
            continue;
        }
        result.edited++;
        result.confirmed.push(event.id);
        result.messageIds[event.id] = messageId;
    }

    if (options.allowDeletes !== false) {
        for (const messageId of diff.toDelete) {
            const removed = await deleteArchiveMessage(token, channelId, messageId);
            if (!removed.ok) {
                result.warnings.push(removed.detail);
                continue;
            }
            result.deleted++;
        }
    }

    return result;
}

/**
 * Reconcile the channel against Discord's live list and the audit log.
 *
 * Returns the merged archive (which the caller writes to KV) plus what changed.
 * On a failed channel read the archive is NOT written and the caller keeps
 * serving whatever the cache holds -- see the WARNING on
 * `readArchiveChannel`.
 */
export async function reconcileArchiveChannel(options: {
    token: string;
    channelId: string;
    /** Events already held by the cache. Used when the channel read fails. */
    cached: CalendarEvent[];
    /** Discord's live list, already normalized. */
    live: CalendarEvent[];
    now: Date;
    retentionMs?: number;
    /** Ids the audit log says were deleted. */
    deletedIds?: ReadonlySet<string>;
    /**
     * The previous `missingSince` map, for the non-expiring deletion signal.
     *
     * WARNING: It is applied to the CHANNEL's events, not the cache's. The channel is
     * the authority, so tracking against a cold cache would never see anything
     * and the signal would silently do nothing on exactly the deployment that
     * needed it most.
     */
    missingSince?: Record<string, number> | null;
    /**
     * Event id -> message id recorded from earlier confirmed writes.
     *
     * WARNING: Used ONLY to prove an event is already archived when the channel read
     * cannot see it. It never removes anything and never overrides a working
     * read; it is a floor that stops the reconciler re-posting the archive into
     * a channel it merely cannot read.
     */
    knownMessageIds?: Record<string, string> | null;
    /**
     * Set false to leave unreadable messages alone instead of repairing them.
     * The seed passes false: it only adds, and deleting there would break its
     * promise never to destroy anything.
     */
    repairUnreadable?: boolean;
}): Promise<
    | {
          ok: true;
          events: CalendarEvent[];
          result: ReconcileResult;
          /** The next absence map, computed from the authoritative stored set. */
          missingSince: Record<string, number>;
          /**
           * True when the diff was seeded from recorded message ids because the
           * channel read could not see them.
           *
           * WARNING: This is the signal that the READ is broken, not the archive. A
           * non-zero value on a quiet channel means the bot probably lacks
           * READ_MESSAGE_HISTORY -- check /archive/health `readProbe`.
           */
          usedKnownIds: boolean;
      }
    | {
          ok: false;
          detail: string;
          /** What the caller should serve in the meantime. */
          events: CalendarEvent[];
      }
> {
    const read = await readArchiveChannel(options.token, options.channelId);
    if (!read.ok) {
        // Rule 1. A failed read is NOT an empty archive: serve the cache and
        // leave the channel alone. The merge is still computed over the cache so
        // the caller can keep the calendar current from KV alone, which is the
        // pre-existing behavior.
        return {
            ok: false,
            detail: read.detail,
            events: mergeArchive(
                options.cached,
                options.live,
                options.now,
                options.retentionMs ?? KEEP_FOREVER_MS,
                options.deletedIds,
            ),
        };
    }

    const stored = read.archived.map((entry) => entry.event);

    // WHEN THE READ IS EMPTY BUT WE HAVE MESSAGE IDS, THE READ IS WRONG, NOT THE
    // ARCHIVE.
    //
    // WARNING: This is the fix for the churn that filled the channel with duplicates.
    // Every reconcile saw an empty channel and re-posted the whole archive,
    // because idempotency depended entirely on the read. A bot without
    // READ_MESSAGE_HISTORY (or any Discord hiccup) returns an empty list rather
    // than an error, so there was nothing to distinguish "empty channel" from
    // "cannot read channel".
    //
    // A message id recorded when Discord confirmed a create is hard evidence
    // that the message exists. So when ids are known, they seed the `existing`
    // set: an event whose id is present counts as archived and is NOT re-posted.
    const knownIds = { ...(options.knownMessageIds ?? {}) };
    const existing = new Map(read.archived.map((entry) => [entry.event.id, entry]));
    let usedKnownIds = false;
    // Ids whose message holds NO readable record.
    //
    // WARNING: A message can exist and still be worthless -- Discord strips an embed
    // when the bot cannot embed links, and messages posted before the record
    // moved into the content hold nothing a reader can parse. Counting those as
    // "archived" would leave the CHANNEL, which is supposed to be the
    // authoritative copy, permanently empty of data while the cache claimed it
    // was fine.
    //
    // Such a message is REPAIRED: the event is posted again in the current
    // format and the unreadable message is removed, so the channel converges on
    // a readable archive.
    // What THIS read actually parsed. Computed here rather than threaded in:
    // the reconcile owns the read, so it is the only place that can know.
    const verifiedMessageIds = new Set(read.archived.map((entry) => entry.event.id));

    // CAN THIS READ BE TRUSTED TO PROVE ABSENCE?
    //
    // WARNING: This gate is load-bearing and its absence caused a repair storm. When
    // the read returns NOTHING while recorded ids exist, that is "the bot cannot
    // read this channel", not "every message is unreadable". Repairing on that
    // basis deletes and re-posts the whole archive on every single reconcile --
    // an infinite churn loop, and far worse than the problem repair solves.
    //
    // Absence is only evidence when the read demonstrably worked: it returned at
    // least one parseable message. Then a specific known id missing from it
    // really is an unreadable message. Otherwise the recorded ids are trusted as
    // before and nothing is repaired.
    const readProvesAbsence = read.archived.length > 0;

    const unreadable: string[] = [];
    for (const event of options.cached) {
        if (existing.has(event.id)) continue;
        const messageId = knownIds[event.id];
        if (!messageId) continue;
        usedKnownIds = true;
        if (readProvesAbsence && !verifiedMessageIds.has(event.id)) {
            unreadable.push(messageId);
            continue;
        }
        existing.set(event.id, { messageId, event });
    }
    if (options.repairUnreadable === false) unreadable.length = 0;
    const existingEntries = [...existing.values()];
    // If the channel read came back empty while recorded message ids exist, the
    // read cannot prove absence (e.g. missing READ_MESSAGE_HISTORY or a Discord
    // hiccup). Compute desired from the cache, keep absence tracking untouched,
    // and refuse to delete messages on that blind read.
    const emptyUnreadable = read.archived.length === 0 && usedKnownIds;
    const authoritativeStored = emptyUnreadable ? options.cached : stored;

    // The second deletion signal, computed over the AUTHORITATIVE set (the
    // channel), not the cache. An event that vanished before it started cannot
    // have completed, so once two reads agree it must have been removed -- and
    // unlike the audit log, this never expires.
    const vanished = emptyUnreadable
        ? new Set<string>()
        : confirmedVanished(authoritativeStored, options.live, options.missingSince ?? null, options.now);
    const desired = mergeArchive(
        authoritativeStored,
        options.live,
        options.now,
        options.retentionMs ?? KEEP_FOREVER_MS,
        options.deletedIds,
        vanished,
    );
    const nextMissing = emptyUnreadable
        ? { ...(options.missingSince ?? {}) }
        : nextMissingSince(authoritativeStored, options.live, options.missingSince ?? null, options.now);

    // Repair: remove messages that hold no readable record BEFORE the diff runs,
    // so the events they belonged to look unarchived and are posted again in the
    // current format. Deletion here is safe in a way the ordinary delete path is
    // not: each id came from our own records and its message was already proven
    // unparseable, so nothing readable is being thrown away.
    let repaired = 0;
    if (unreadable.length > 0) {
        for (const messageId of unreadable) {
            const removed = await deleteArchiveMessage(options.token, options.channelId, messageId);
            if (removed.ok) repaired++;
        }
        // Drop their recorded ids so the diff cannot treat them as archived.
        const unreadableSet = new Set(unreadable);
        for (const [eventId, messageId] of Object.entries(knownIds)) {
            if (unreadableSet.has(messageId)) delete knownIds[eventId];
        }
    }

    const result = await applyArchiveDiff(options.token, options.channelId, desired, existingEntries, {
        allowDeletes: !emptyUnreadable,
    });
    // Carry forward ids for events the diff did not touch (unchanged, or posted
    // and confirmed here). Anything absent means "not known to be archived".
    const messageIds: Record<string, string> = {};
    for (const event of desired) {
        const known = result.messageIds[event.id] ?? existing.get(event.id)?.messageId ?? knownIds[event.id];
        if (known) messageIds[event.id] = known;
    }
    result.repaired = repaired;
    return {
        ok: true,
        events: desired,
        result: { ...result, messageIds },
        missingSince: nextMissing,
        // Surfaced so the log and health route can say the read was bypassed.
        usedKnownIds,
    };
}

/** Payload for one event, exposed so the seed route posts exactly what the cron does. */
export function archivePayloadFor(event: CalendarEvent): ArchiveMessagePayload {
    return renderArchiveMessage(event);
}
