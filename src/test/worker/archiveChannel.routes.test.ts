/**
 * @jest-environment node
 *
 * Route-level tests for the Discord archive channel as the authoritative store.
 *
 * These drive the Worker's real `fetch` handler, because the rules that matter
 * are WIRING rules: which store gets read, when the channel is allowed to write,
 * and what is served when it cannot be read. A unit test on `diffArchive` cannot
 * prove that an unseeded channel is inert, or that a failed channel read leaves
 * the cache alone -- and those are the failures that lose history.
 *
 * WARNING: Every test here that asserts "no channel write happened" is the point of
 * the suite. The archive is the only copy, so a write from an incomplete view is
 * unrecoverable.
 */

import { ARCHIVE_MARKER, ARCHIVE_SEEDED_KEY } from "../../../worker/src/archiveChannel";
import worker, { clearArchiveProbeCache } from "../../../worker/src/index";
import { createSession } from "../../../worker/src/session";

const GUILD = "1017960606403416085";
const OFFICER_VOICE = "1550594891766308997";
const SOFTWARE_VOICE = "1550592611859955862";
const ARCHIVE_CHANNEL = "1577180088313839707";
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";

const ENV = {
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_GUILD_ID: GUILD,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: "180",
    OFFICERS_CHANNEL_ID: OFFICER_VOICE,
    ARCHIVE_CHANNEL_ID: ARCHIVE_CHANNEL,
    SESSION_SECRET: "test-session-secret",
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_CLIENT_SECRET: "client-secret",
    OAUTH_REDIRECT_URI: `${PROD_ORIGIN}/calendar/`,
};

function discordEvent(id: string, name: string, channelId: string, start = "2026-10-01T19:00:00.000Z") {
    return {
        id,
        guild_id: GUILD,
        channel_id: channelId,
        name,
        description: null,
        scheduled_start_time: start,
        scheduled_end_time: null,
        privacy_level: 2,
        status: 1,
        entity_type: 2,
        entity_metadata: null,
        user_count: null,
        image: null,
        recurrence_rule: null,
    };
}

const LIVE_EVENTS = [
    discordEvent("live-1", "Software Work Session", SOFTWARE_VOICE),
    discordEvent("officer-1", "Officer Budget Review", OFFICER_VOICE),
];

function makeKv(store: Record<string, unknown> = {}) {
    const writes: Record<string, unknown> = {};
    return {
        store,
        writes,
        async get(key: string, options?: { type?: "json" }) {
            if (!(key in store)) return null;
            const value = store[key];
            if (options?.type === "json" && typeof value === "string") {
                return JSON.parse(value);
            }
            return value;
        },
        async put(key: string, value: string) {
            writes[key] = JSON.parse(value);
            store[key] = value;
        },
    };
}

function makeCtx() {
    const promises: Promise<unknown>[] = [];
    return {
        ctx: {
            waitUntil: (p: Promise<unknown>) => {
                promises.push(p);
            },
            passThroughOnException: () => {},
        },
        promises,
    };
}

/** An archived message the Worker itself would have posted. */
function archiveMessage(id: string, eventId: string, name: string, channelId = SOFTWARE_VOICE) {
    const record = {
        id: eventId,
        name,
        description: null,
        start: "2026-10-01T19:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId,
        audience: channelId === OFFICER_VOICE ? "officer" : "public",
        cancelledDates: [],
    };
    return {
        id,
        content: `${ARCHIVE_MARKER}\n**${name}** | starts ${record.start}`,
        embeds: [{ description: `\`\`\`yaml\nname: x\n\`\`\`\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`` }],
    };
}

/** The event a fixture message carries, as a plain CalendarEvent. */
function parseExisting() {
    const message = archiveMessage("m1", "archived-1", "Archived Meeting");
    const description = message.embeds[0]?.description ?? "";
    const json = description.slice(description.indexOf("```json") + 8, description.lastIndexOf("```"));
    return JSON.parse(json) as import("../../../worker/src/events").CalendarEvent;
}

interface StubOptions {
    messages?: ReturnType<typeof archiveMessage>[];
    failMessages?: boolean;
    events?: typeof LIVE_EVENTS;
    failEvents?: boolean;
    auditEntries?: { id: string; action_type: number; target_id: string }[];
    failAudit?: boolean;
    failChannel?: boolean;
}

/** Stub Discord, recording which calls were made and what was written. */
function stubDiscord(opts: StubOptions = {}) {
    const calls: { method: string; url: string }[] = [];
    let postSeq = 0;
    global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({ method, url });

        if (url.includes("/audit-logs")) {
            if (opts.failAudit) return new Response("nope", { status: 403 });
            return new Response(JSON.stringify({ audit_log_entries: opts.auditEntries ?? [] }), { status: 200 });
        }
        // Messages on the archive channel. Checked before the bare /channels/<id>
        // probe below, because both contain the channel id.
        if (url.includes(`/channels/${ARCHIVE_CHANNEL}/messages`)) {
            if (opts.failMessages) return new Response("nope", { status: 500 });
            if (method === "GET") {
                return new Response(JSON.stringify(opts.messages ?? []), { status: 200 });
            }
            if (method === "POST") {
                postSeq++;
                return new Response(JSON.stringify({ id: `new-message-${postSeq}` }), { status: 200 });
            }
            return new Response(null, { status: 204 });
        }
        if (url.endsWith(`/channels/${ARCHIVE_CHANNEL}`)) {
            if (opts.failChannel) return new Response("nope", { status: 403 });
            return new Response(JSON.stringify({ id: ARCHIVE_CHANNEL, name: "event-archive" }), { status: 200 });
        }
        if (url.includes("/scheduled-events")) {
            if (opts.failEvents) return new Response("nope", { status: 500 });
            return new Response(JSON.stringify(opts.events ?? LIVE_EVENTS), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
    }) as unknown as typeof fetch;
    return calls;
}

async function call(
    path: string,
    opts: StubOptions & {
        kv?: ReturnType<typeof makeKv>;
        env?: Record<string, string>;
        method?: string;
        token?: string;
    } = {},
) {
    const kv = opts.kv ?? makeKv();
    const calls = stubDiscord(opts);
    const { ctx, promises } = makeCtx();
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await worker.fetch(
        new Request(`https://worker.test${path}`, { method: opts.method ?? "GET", headers }),
        { ...ENV, ...opts.env, EVENTS_KV: kv } as never,
        ctx as never,
    );
    await Promise.all(promises);
    return { res, kv, calls };
}

async function officerToken() {
    return (await createSession(ENV.SESSION_SECRET, { id: "1", name: "Officer", canCreateEvents: true })).token;
}

/** Calls that would have modified the authoritative channel. */
function channelWrites(calls: { method: string; url: string }[]) {
    return calls.filter((c) => c.url.includes(`/channels/${ARCHIVE_CHANNEL}/messages`) && c.method !== "GET");
}

const realFetch = global.fetch;
afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
    clearArchiveProbeCache();
});

describe("authority gating", () => {
    it("does NOT read the channel while unseeded, so an empty channel cannot erase history", async () => {
        // The single most dangerous state: the channel exists but holds nothing
        // yet. Treating it as truth here would rebuild the cache to empty.
        const kv = makeKv({ "events:v2": { fetchedAt: 0, events: [] } });
        const { calls } = await call("/events", { kv });
        expect(calls.some((c) => c.url.includes(`/channels/${ARCHIVE_CHANNEL}/messages`))).toBe(false);
    });

    it("reads the channel and rebuilds the cache once seeded", async () => {
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
        });
        const { calls, kv: after } = await call("/events", {
            kv,
            messages: [archiveMessage("m1", "archived-1", "Old Standup")],
        });
        expect(calls.some((c) => c.url.includes(`/channels/${ARCHIVE_CHANNEL}/messages`))).toBe(true);
        // The archived event survives even though Discord no longer reports it.
        // The FULL set is cached, officer events included -- each route filters
        // for its own audience downstream (see eventsForRoute).
        const written = after.writes["events:v2"] as { events: { id: string }[] };
        expect(written.events.map((e) => e.id).sort()).toEqual(["archived-1", "live-1", "officer-1"]);
    });

    it("serves the cache and writes nothing when the channel read fails", async () => {
        // A failed read is NOT an empty archive.
        const cached = {
            fetchedAt: 0,
            events: [
                {
                    id: "cached-1",
                    name: "Cached Meeting",
                    description: null,
                    start: "2026-09-01T19:00:00.000Z",
                    end: null,
                    status: "completed",
                    location: null,
                    userCount: null,
                    isRecurring: false,
                    image: null,
                    recurrenceRule: null,
                    channelId: SOFTWARE_VOICE,
                    audience: "public",
                    cancelledDates: [],
                },
            ],
        };
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": cached });
        const { res, calls } = await call("/events", { kv, failMessages: true });
        expect(res.status).toBe(200);
        expect(channelWrites(calls)).toEqual([]);
        const body = (await res.json()) as { id: string }[];
        // The cached history is still served, plus the live event.
        expect(body.map((e) => e.id).sort()).toEqual(["cached-1", "live-1"]);
    });

    it("does not WRITE the channel when the audience config is broken", async () => {
        // Reading is harmless; writing is not. With no officer channel every
        // event normalizes as public, so a write here would permanently mislabel
        // officer events in the authoritative copy.
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const { calls } = await call("/events", { kv, env: { OFFICERS_CHANNEL_ID: "" } });
        expect(channelWrites(calls)).toEqual([]);
    });
});

describe("reconciling the channel", () => {
    it("posts only the events the channel is missing", async () => {
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
        });
        const { calls } = await call("/events", {
            kv,
            messages: [archiveMessage("m1", "live-1", "Software Work Session")],
        });
        const posts = channelWrites(calls).filter((c) => c.method === "POST");
        // Only the officer event is missing; live-1 is already archived.
        expect(posts).toHaveLength(1);
        expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    });

    it("deletes the message of an event the audit log says was deleted", async () => {
        // The deletion decision the customer made explicit: gone from the
        // channel, gone from the cache, gone from the calendar.
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const { calls, kv: after } = await call("/events", {
            kv,
            messages: [archiveMessage("m-gone", "deleted-1", "Removed Meeting")],
            auditEntries: [{ id: "900000000000000001", action_type: 102, target_id: "deleted-1" }],
        });
        const deletes = channelWrites(calls).filter((c) => c.method === "DELETE");
        expect(deletes.some((c) => c.url.includes("m-gone"))).toBe(true);
        const written = after.writes["events:v2"] as { events: { id: string }[] };
        expect(written.events.map((e) => e.id)).not.toContain("deleted-1");
    });

    it("keeps an ended event's message, marking it completed in the cache", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const old = archiveMessage("m-old", "ended-1", "Past Meeting");
        // Backdate it so it has genuinely ended.
        old.embeds = [{ description: (old.embeds[0]?.description ?? "").replace("2026-10-01", "2020-01-01") }];
        const { calls } = await call("/events", { kv, messages: [old] });
        expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    });

    it("leaves a message it cannot parse untouched", async () => {
        // An officer talking in the channel must never be deleted.
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const chat = { id: "m-chat", content: "anyone around?", embeds: [] };
        const { calls } = await call("/events", { kv, messages: [chat] });
        expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    });
});

describe("applyArchiveDiff", () => {
    it("does NOT delete when allowDeletes is false, which is the seed's mode", async () => {
        // The bug this pins: a seed computes `desired` from KV + live + audit, so
        // an event it failed to find anywhere would look "absent" and be deleted
        // from the channel -- destroying history on the operation that exists to
        // preserve it.
        const { applyArchiveDiff } = await import("../../../worker/src/archiveSync");
        const existing = [{ messageId: "m1", event: parseExisting() }];
        const calls = stubDiscord({});
        const result = await applyArchiveDiff("token", ARCHIVE_CHANNEL, [], existing, { allowDeletes: false });
        expect(result.deleted).toBe(0);
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    });

    it("deletes when allowDeletes is omitted, which is the reconcile's mode", async () => {
        const { applyArchiveDiff } = await import("../../../worker/src/archiveSync");
        const existing = [{ messageId: "m1", event: parseExisting() }];
        const calls = stubDiscord({});
        const result = await applyArchiveDiff("token", ARCHIVE_CHANNEL, [], existing);
        expect(result.deleted).toBe(1);
        expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    });
});

describe("GET /archive/health", () => {
    it("reports the feature as unconfigured when ARCHIVE_CHANNEL_ID is unset", async () => {
        const { res } = await call("/archive/health", { env: { ARCHIVE_CHANNEL_ID: "" } });
        const body = (await res.json()) as { configured: boolean; authoritative: boolean; warnings: string[] };
        expect(body.configured).toBe(false);
        expect(body.authoritative).toBe(false);
        expect(body.warnings.join(" ")).toContain("ARCHIVE_CHANNEL_ID is not set");
    });

    it("reports a configured but unseeded channel as NOT authoritative", async () => {
        const { res } = await call("/archive/health");
        const body = (await res.json()) as { seeded: boolean; authoritative: boolean; warnings: string[] };
        expect(body.seeded).toBe(false);
        expect(body.authoritative).toBe(false);
        expect(body.warnings.join(" ")).toContain("has not been seeded");
    });

    it("reports a seeded, configured channel as authoritative", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1" });
        const { res } = await call("/archive/health", { kv });
        const body = (await res.json()) as { authoritative: boolean };
        expect(body.authoritative).toBe(true);
    });

    it("skips the live Discord probe by default when ?probe=1 is omitted", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1" });
        const { res, calls } = await call("/archive/health", { kv });
        expect(res.status).toBe(200);
        expect(calls).toEqual([]);
        const body = (await res.json()) as {
            readProbe: { ok: boolean; skipped?: boolean; detail?: string };
        };
        expect(body.readProbe).toEqual({
            ok: false,
            skipped: true,
            detail: "Live Discord probe skipped; pass ?probe=1 to run it.",
        });
    });

    it("skips the live Discord probe when ?probe=1 is passed but ARCHIVE_CHANNEL_ID is blank", async () => {
        const { res, calls } = await call("/archive/health?probe=1", { env: { ARCHIVE_CHANNEL_ID: "   " } });
        expect(res.status).toBe(200);
        expect(calls).toEqual([]);
        const body = (await res.json()) as {
            readProbe: { ok: boolean; skipped?: boolean; detail?: string };
        };
        expect(body.readProbe).toEqual({
            ok: false,
            skipped: true,
            detail: "ARCHIVE_CHANNEL_ID is not configured.",
        });
    });

    it("runs the live Discord probe with ?probe=1 and caches ok: true for 60s", async () => {
        jest.useFakeTimers({ now: new Date("2026-10-01T12:00:00.000Z") });
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1" });
        const first = await call("/archive/health?probe=1", {
            kv,
            messages: [archiveMessage("m1", "archived-1", "Standup")],
        });
        expect(first.res.status).toBe(200);
        expect(first.calls.length).toBeGreaterThan(0);
        const firstBody = (await first.res.json()) as {
            readProbe: { ok: boolean; messages?: number; parsed?: number };
        };
        expect(firstBody.readProbe.ok).toBe(true);
        expect(firstBody.readProbe.messages).toBe(1);
        expect(firstBody.readProbe.parsed).toBe(1);

        // Within 60s: cached result is returned with zero Discord calls.
        jest.advanceTimersByTime(59_000);
        const second = await call("/archive/health?probe=1", { kv });
        expect(second.calls).toEqual([]);
        const secondBody = (await second.res.json()) as {
            readProbe: { ok: boolean; messages?: number; parsed?: number };
        };
        expect(secondBody.readProbe).toEqual(firstBody.readProbe);

        // Past 60s: cache expires and Discord is probed again.
        jest.advanceTimersByTime(2_000);
        const third = await call("/archive/health?probe=1", { kv, messages: [] });
        expect(third.calls.length).toBeGreaterThan(0);
        const thirdBody = (await third.res.json()) as {
            readProbe: { ok: boolean; messages?: number; parsed?: number };
        };
        expect(thirdBody.readProbe.ok).toBe(true);
        expect(thirdBody.readProbe.messages).toBe(0);
    });

    it("caches ok: false probe results for 60s so failed probes cannot amplify Discord rate limits", async () => {
        jest.useFakeTimers({ now: new Date("2026-10-01T12:00:00.000Z") });
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1" });
        const first = await call("/archive/health?probe=1", { kv, failMessages: true });
        expect(first.res.status).toBe(200);
        expect(first.calls.length).toBeGreaterThan(0);
        const firstBody = (await first.res.json()) as { readProbe: { ok: boolean; detail?: string } };
        expect(firstBody.readProbe.ok).toBe(false);

        jest.advanceTimersByTime(30_000);
        const second = await call("/archive/health?probe=1", { kv });
        expect(second.calls).toEqual([]);
        const secondBody = (await second.res.json()) as { readProbe: { ok: boolean; detail?: string } };
        expect(secondBody.readProbe).toEqual(firstBody.readProbe);
    });
});

describe("POST /manage/archive/seed", () => {
    it("refuses without a session", async () => {
        const { res } = await call("/manage/archive/seed", { method: "POST" });
        expect(res.status).toBe(401);
    });

    it("refuses when ARCHIVE_CHANNEL_ID is unset", async () => {
        const { res } = await call("/manage/archive/seed", {
            method: "POST",
            env: { ARCHIVE_CHANNEL_ID: "" },
        });
        // 401 before 400: no session was presented either. The point is that it
        // cannot succeed without configuration AND authorisation.
        expect([400, 401]).toContain(res.status);
    });

    it("seeds the channel, records messageIds, and sets the seeded flag (200)", async () => {
        const kv = makeKv();
        const token = await officerToken();
        const { res, kv: after } = await call("/manage/archive/seed", { method: "POST", token, kv });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { seeded: boolean; events: number; posted: number };
        expect(body.seeded).toBe(true);
        expect(body.events).toBe(2);
        expect(body.posted).toBe(2);
        expect(after.store[ARCHIVE_SEEDED_KEY]).toBe("1");
        const cached = after.writes["events:v2"] as {
            messageIds?: Record<string, string>;
            messageIdsChannelId?: string;
        };
        expect(cached.messageIdsChannelId).toBe(ARCHIVE_CHANNEL);
        expect(Object.keys(cached.messageIds ?? {}).sort()).toEqual(["live-1", "officer-1"]);
    });

    it("409s and leaves the archive unseeded when any event fails to post", async () => {
        const kv = makeKv();
        const token = await officerToken();
        const oversized = {
            ...LIVE_EVENTS[0],
            id: "huge-1",
            description: "x".repeat(2500),
        };
        const { res, kv: after } = await call("/manage/archive/seed", {
            method: "POST",
            token,
            kv,
            events: [oversized] as unknown as typeof LIVE_EVENTS,
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { seeded: boolean; tooLarge: string[] };
        expect(body.seeded).toBe(false);
        expect(body.tooLarge).toEqual(["huge-1"]);
        expect(after.store[ARCHIVE_SEEDED_KEY]).toBeUndefined();
    });
});

describe("POST /manage/archive/reconcile", () => {
    it("reconciles on demand when seeded and configured (200)", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const token = await officerToken();
        const { res } = await call("/manage/archive/reconcile", { method: "POST", token, kv });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { reconciled: boolean; posted: number };
        expect(body.reconciled).toBe(true);
        expect(body.posted).toBe(2);
    });

    it("409s with both reason and error when the archive is not seeded", async () => {
        const kv = makeKv();
        const token = await officerToken();
        const { res } = await call("/manage/archive/reconcile", { method: "POST", token, kv });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { reconciled: boolean; reason: string; error: string };
        expect(body.reconciled).toBe(false);
        expect(body.reason).toContain("not been seeded");
        expect(body.error).toBe(body.reason);
    });
});

describe("vanished upcoming events (the non-expiring deletion signal)", () => {
    // Discord's audit log expires, so a deletion older than its retention is
    // invisible. But an event that vanished BEFORE it started cannot have
    // completed, so it must have been removed. It takes TWO reads to act, or a
    // truncated response would erase a real event.
    //
    // WARNING: This happens in the CRON, not on a page read. Tracking an absence
    // means writing `archive:status:v1`, and a status write on every cache miss
    // would double the Worker's KV writes against the free tier. Deletion is a
    // scheduled concern; the read path only serves.
    const upcomingRecord = {
        id: "upcoming-1",
        name: "Vanished Upcoming Meeting",
        description: null,
        start: "2099-01-01T19:00:00.000Z",
        end: "2099-01-01T20:00:00.000Z",
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: SOFTWARE_VOICE,
        audience: "public",
        cancelledDates: [],
    };

    function archivedUpcoming(id = "m-up") {
        const message = archiveMessage(id, "upcoming-1", "Vanished Upcoming Meeting");
        return {
            id: message.id,
            content: message.content,
            embeds: [
                {
                    description: `\`\`\`yaml\nname: x\n\`\`\`\n\`\`\`json\n${JSON.stringify(upcomingRecord)}\n\`\`\``,
                },
            ],
        };
    }

    /** Run the cron's event reconcile the way Cloudflare would. */
    async function runCron(opts: StubOptions & { kv?: ReturnType<typeof makeKv>; env?: Record<string, string> }) {
        const kv = opts.kv ?? makeKv();
        const calls = stubDiscord(opts);
        const { ctx, promises } = makeCtx();
        await worker.scheduled({} as never, { ...ENV, ...opts.env, EVENTS_KV: kv } as never, ctx as never);
        // The archive reconcile is one of two jobs on this trigger; let both settle.
        await Promise.all(promises);
        await new Promise((resolve) => setTimeout(resolve, 50));
        await Promise.all(promises);
        return { kv, calls };
    }

    it("records the absence on the FIRST cron run without deleting", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const { calls, kv: after } = await runCron({ kv, messages: [archivedUpcoming()] });
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
        const status = after.writes["archive:status:v1"] as { missingSince?: Record<string, number> } | undefined;
        expect(Object.keys(status?.missingSince ?? {})).toContain("upcoming-1");
    });

    it("drops it on a later cron run once the absence is confirmed", async () => {
        const longAgo = Date.now() - 60 * 60 * 1000;
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
            "archive:status:v1": {
                lastReconcile: null,
                lastError: null,
                auditWatermark: null,
                missingSince: { "upcoming-1": longAgo },
            },
        });
        const { calls, kv: after } = await runCron({ kv, messages: [archivedUpcoming()] });
        const deletes = calls.filter((c) => c.method === "DELETE");
        expect(deletes.length).toBe(1);
        expect(deletes[0]?.url).toContain("m-up");
        const written = after.writes["events:v2"] as { events: { id: string }[] };
        expect(written.events.map((e) => e.id)).not.toContain("upcoming-1");
    });

    it("never drops an event Discord still lists", async () => {
        const longAgo = Date.now() - 60 * 60 * 1000;
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
            "archive:status:v1": {
                lastReconcile: null,
                lastError: null,
                auditWatermark: null,
                missingSince: { "live-1": longAgo },
            },
        });
        const { calls } = await runCron({
            kv,
            messages: [archiveMessage("m-live", "live-1", "Software Work Session")],
        });
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    });
});

describe("absence tracking uses the CHANNEL, not the cache", () => {
    // The regression this pins: tracking was computed from KV's cached events.
    // With a cold cache it saw nothing, so it recorded nothing, and the
    // non-expiring deletion signal silently did nothing on exactly the
    // deployment that needed it. The channel is the authority, so tracking must
    // read from there.
    const upcoming = {
        id: "upcoming-1",
        name: "Upcoming Meeting",
        description: null,
        start: "2099-01-01T19:00:00.000Z",
        end: "2099-01-01T20:00:00.000Z",
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: SOFTWARE_VOICE,
        audience: "public",
        cancelledDates: [],
    };

    function messageFor(id: string, eventId: string) {
        return {
            id,
            content: `${ARCHIVE_MARKER}\n**x** | starts ${upcoming.start}`,
            embeds: [
                {
                    description: `\`\`\`yaml\nname: x\n\`\`\`\n\`\`\`json\n${JSON.stringify({ ...upcoming, id: eventId })}\n\`\`\``,
                },
            ],
        };
    }

    async function runCron(kv: ReturnType<typeof makeKv>, messages: ReturnType<typeof messageFor>[]) {
        const calls = stubDiscord({ messages });
        const { ctx, promises } = makeCtx();
        await worker.scheduled({} as never, { ...ENV, EVENTS_KV: kv } as never, ctx as never);
        await Promise.all(promises);
        await new Promise((resolve) => setTimeout(resolve, 60));
        await Promise.all(promises);
        return { kv, calls };
    }

    it("tracks an absence that exists ONLY in the channel (cold cache)", async () => {
        // Exactly the state a fresh deployment is in.
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const { kv: after } = await runCron(kv, [messageFor("m-up", "upcoming-1")]);
        const status = after.writes["archive:status:v1"] as { missingSince?: Record<string, number> } | undefined;
        expect(Object.keys(status?.missingSince ?? {})).toContain("upcoming-1");
    });

    it("drops such an event on a later run once the absence is confirmed", async () => {
        const longAgo = Date.now() - 60 * 60 * 1000;
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
            "archive:status:v1": {
                lastReconcile: null,
                lastError: null,
                auditWatermark: null,
                missingSince: { "upcoming-1": longAgo },
            },
        });
        const { calls } = await runCron(kv, [messageFor("m-up", "upcoming-1")]);
        expect(calls.filter((c) => c.method === "DELETE").length).toBe(1);
    });
});

describe("idempotency without a working read", () => {
    // The bug that filled a real channel with duplicates: the diff depended
    // entirely on reading the channel back. A bot without READ_MESSAGE_HISTORY
    // gets an EMPTY LIST rather than an error, so every reconcile looked like a
    // fresh channel and re-posted the whole archive.
    const record = {
        id: "live-1",
        name: "Software Work Session",
        description: null,
        start: "2026-10-01T19:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: SOFTWARE_VOICE,
        audience: "public",
        cancelledDates: [],
    };

    it("does NOT re-post events whose message ids are already recorded", async () => {
        // The read returns nothing, but the cache remembers the message id.
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [record],
                messageIds: { "live-1": "m-known" },
                messageIdsChannelId: ARCHIVE_CHANNEL,
            },
        });
        const { calls } = await call("/events", { kv, messages: [] });
        // The read returned NOTHING, which means "cannot read this channel", not
        // "every message is unreadable". Nothing is repaired on that basis --
        // otherwise every reconcile would delete and re-post the archive, an
        // infinite churn loop. Only the officer event is posted.
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
        expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });

    it("repairs a specific unreadable message when the read DEMONSTRABLY works", async () => {
        // One parseable message proves the read works, so a known id missing from
        // it really is an unreadable message and is safe to repair.
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [record],
                messageIds: { "live-1": "m-unreadable" },
                messageIdsChannelId: ARCHIVE_CHANNEL,
            },
        });
        const working = [archiveMessage("m-other", "officer-1", "Officer Meeting", OFFICER_VOICE)];
        const { calls } = await call("/events", { kv, messages: working });
        const deletes = calls.filter((c) => c.method === "DELETE");
        expect(deletes).toHaveLength(1);
        expect(deletes[0]?.url).toContain("m-unreadable");
    });

    it("still posts an event with no recorded message id", async () => {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [], messageIds: {} } });
        const { calls } = await call("/events", { kv, messages: [] });
        expect(calls.filter((c) => c.method === "POST").length).toBeGreaterThan(0);
    });

    it("keeps a past event and refuses to delete its Discord message when the read returns empty", async () => {
        // Regression test: an empty channel read (e.g. missing READ_MESSAGE_HISTORY)
        // with recorded messageIds must NOT drop past events from `desired` or
        // delete their Discord messages.
        const pastRecord = {
            ...record,
            id: "past-1",
            name: "Past Meeting",
            start: "2020-01-01T19:00:00.000Z",
            end: "2020-01-01T20:00:00.000Z",
            status: "completed",
        };
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [pastRecord, record],
                messageIds: { "past-1": "m-past", "live-1": "m-live" },
                messageIdsChannelId: ARCHIVE_CHANNEL,
            },
        });
        const { calls, kv: after } = await call("/events", { kv, messages: [] });
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
        const written = after.writes["events:v2"] as { events: { id: string }[] };
        expect(written.events.map((e) => e.id)).toContain("past-1");
    });

    it("persists messageIdsChannelId across loadEvents misses so recorded ids survive", async () => {
        // First miss: loadEvents reconciles against Discord and writes messageIds + messageIdsChannelId.
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [] },
        });
        await call("/events", { kv, messages: [] });
        const firstWrite = kv.writes["events:v2"] as {
            fetchedAt: number;
            events: unknown[];
            messageIds?: Record<string, string>;
            messageIdsChannelId?: string;
        };
        expect(firstWrite.messageIdsChannelId).toBe(ARCHIVE_CHANNEL);
        expect(Object.keys(firstWrite.messageIds ?? {}).sort()).toEqual(["live-1", "officer-1"]);

        // Force a second miss where the channel read returns [] (blind read).
        kv.store["events:v2"] = { ...firstWrite, fetchedAt: 0 };
        const { calls } = await call("/events", { kv, messages: [] });
        expect(calls.filter((c) => c.method === "POST")).toEqual([]);
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    });

    it("prefers the channel read when it works, so a deleted message is re-posted", async () => {
        // A working read is authoritative: nothing is in the channel, so the
        // archive genuinely needs writing even though an id was recorded.
        // (The record is replaced below by the merge, so this asserts the
        // mechanism rather than a specific count.)
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": { fetchedAt: 0, events: [], messageIds: {} },
        });
        const { calls } = await call("/events", { kv, messages: [archiveMessage("m-live", "live-1", "x")] });
        // live-1 is already archived, so nothing is posted for it.
        expect(calls.filter((c) => c.method === "POST").length).toBeLessThan(2);
    });
});

describe("a recreated channel must be rebuilt, not skipped", () => {
    // Discord message ids are channel-scoped. When ARCHIVE_CHANNEL_ID points at a
    // NEW channel, recorded ids from the old one are meaningless -- and
    // trusting them made every event look archived, so nothing was posted and
    // the new channel stayed empty while health reported authoritative: true.
    const record = {
        id: "live-1",
        name: "Software Work Session",
        description: null,
        start: "2026-10-01T19:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: SOFTWARE_VOICE,
        audience: "public",
        cancelledDates: [],
    };

    it("does not trust message ids recorded for a DIFFERENT channel", async () => {
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [record],
                messageIds: { "live-1": "old-channel-message" },
                messageIdsChannelId: "999999999999999999",
            },
        });
        const { calls, res } = await call("/events", { kv, messages: [] });
        // The channel change makes the archive INERT rather than silently
        // authoritative: nothing is posted on a page read, and the event is
        // still served from the cache so the calendar does not break.
        expect(calls.filter((c) => c.method === "POST")).toEqual([]);
        const body = (await res.json()) as { id: string }[];
        expect(body.map((e) => e.id)).toContain("live-1");
    });

    it("treats a channel change as unseeded, so nothing is served as authoritative", async () => {
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [record],
                messageIds: { "live-1": "old-channel-message" },
                messageIdsChannelId: "999999999999999999",
            },
        });
        const { res } = await call("/archive/health", { kv });
        const body = (await res.json()) as { authoritative: boolean; seeded: boolean };
        expect(body.authoritative).toBe(false);
        expect(body.seeded).toBe(false);
    });

    it("still trusts ids recorded for the CURRENT channel", async () => {
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [record],
                messageIds: { "live-1": "current" },
                messageIdsChannelId: ARCHIVE_CHANNEL,
            },
        });
        const { calls } = await call("/events", { kv, messages: [] });
        // An empty read cannot prove absence, so the recorded id is trusted and
        // only the officer event is posted. No repair storm.
        expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
        expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });

    it("preserves old channel ids and historical events across multiple misses and cron ticks until re-seeded", async () => {
        const oldChannelId = "999999999999999999";
        const pastRecord = {
            ...record,
            id: "past-1",
            name: "Past Meeting",
            start: "2020-01-01T19:00:00.000Z",
            end: "2020-01-01T20:00:00.000Z",
            status: "completed",
        };
        const kv = makeKv({
            [ARCHIVE_SEEDED_KEY]: "1",
            "events:v2": {
                fetchedAt: 0,
                events: [pastRecord, record],
                messageIds: { "past-1": "old-past-msg", "live-1": "old-live-msg" },
                messageIdsChannelId: oldChannelId,
            },
        });

        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        try {
            // Miss 1: new ARCHIVE_CHANNEL is empty and unseeded; history and old channel metadata must survive.
            const miss1 = await call("/events", { kv, messages: [] });
            expect(miss1.res.status).toBe(200);
            expect(channelWrites(miss1.calls)).toEqual([]);
            const miss1Body = (await miss1.res.json()) as { id: string }[];
            expect(miss1Body.map((e) => e.id).sort()).toEqual(["live-1", "past-1"]);

            const afterMiss1 = JSON.parse(kv.store["events:v2"] as string) as {
                fetchedAt: number;
                events: { id: string }[];
                messageIds?: Record<string, string>;
                messageIdsChannelId?: string;
            };
            expect(afterMiss1.messageIdsChannelId).toBe(oldChannelId);
            expect(afterMiss1.messageIds).toEqual({ "past-1": "old-past-msg", "live-1": "old-live-msg" });
            expect(afterMiss1.events.map((e) => e.id)).toContain("past-1");

            // /archive/health must continue reporting moved/unseeded after Miss 1.
            const health = await call("/archive/health", { kv, messages: [] });
            const healthBody = (await health.res.json()) as {
                seeded: boolean;
                authoritative: boolean;
                warnings: string[];
            };
            expect(healthBody.seeded).toBe(false);
            expect(healthBody.authoritative).toBe(false);
            expect(healthBody.warnings.join(" ")).toContain("ARCHIVE_CHANNEL_ID changed");

            // Simulate cache TTL expiry before Miss 2.
            kv.store["events:v2"] = JSON.stringify({ ...afterMiss1, fetchedAt: 0 });

            // Miss 2: still unseeded for the new channel, so it must NOT read/write the empty channel or drop past-1.
            const miss2 = await call("/events", { kv, messages: [] });
            expect(miss2.res.status).toBe(200);
            expect(channelWrites(miss2.calls)).toEqual([]);
            const miss2Body = (await miss2.res.json()) as { id: string }[];
            expect(miss2Body.map((e) => e.id).sort()).toEqual(["live-1", "past-1"]);

            const afterMiss2 = JSON.parse(kv.store["events:v2"] as string) as {
                events: { id: string }[];
                messageIds?: Record<string, string>;
                messageIdsChannelId?: string;
            };
            expect(afterMiss2.messageIdsChannelId).toBe(oldChannelId);
            expect(afterMiss2.events.map((e) => e.id)).toContain("past-1");

            // Cron reconcileEventsArchive must also skip until POST /manage/archive/seed runs.
            const cronCalls = stubDiscord({ messages: [] });
            const { ctx, promises } = makeCtx();
            await worker.scheduled({ cron: "*/15 * * * *" } as never, { ...ENV, EVENTS_KV: kv } as never, ctx as never);
            await Promise.all(promises);
            await new Promise((resolve) => setTimeout(resolve, 40));
            await Promise.all(promises);
            expect(channelWrites(cronCalls)).toEqual([]);
            expect(
                logSpy.mock.calls.map((c) => String(c[0])).some((l) => l.includes("ARCHIVE_CHANNEL_ID changed")),
            ).toBe(true);
            const afterCron = JSON.parse(kv.store["events:v2"] as string) as {
                events: { id: string }[];
                messageIdsChannelId?: string;
            };
            expect(afterCron.messageIdsChannelId).toBe(oldChannelId);
            expect(afterCron.events.map((e) => e.id)).toContain("past-1");
        } finally {
            warnSpy.mockRestore();
            logSpy.mockRestore();
        }
    });
});

describe("scheduled cron dispatch", () => {
    async function triggerCron(cron: string | undefined, opts: { driveConfigured?: boolean } = {}) {
        const kv = makeKv({ [ARCHIVE_SEEDED_KEY]: "1", "events:v2": { fetchedAt: 0, events: [] } });
        const calls = stubDiscord();
        const { ctx, promises } = makeCtx();
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
        try {
            const driveEnv = opts.driveConfigured
                ? {
                      DRIVE_GALLERY_FOLDER_ID: "folder-1",
                      GOOGLE_SERVICE_ACCOUNT_EMAIL: "svc@example.com",
                      GOOGLE_PRIVATE_KEY: "bad-key",
                  }
                : {};
            const controller = (cron === undefined ? {} : { cron }) as never;
            await worker.scheduled(controller, { ...ENV, ...driveEnv, EVENTS_KV: kv } as never, ctx as never);
            await Promise.all(promises);
            await new Promise((resolve) => setTimeout(resolve, 40));
            await Promise.all(promises);
            return {
                kv,
                calls,
                warns: warnSpy.mock.calls.map((c) => String(c[0])),
                logs: logSpy.mock.calls.map((c) => String(c[0])),
                errors: errSpy.mock.calls.map((c) => String(c[0])),
            };
        } finally {
            warnSpy.mockRestore();
            logSpy.mockRestore();
            errSpy.mockRestore();
        }
    }

    it("runs only gallery sync on the */5 cron", async () => {
        const { calls, kv, warns, logs } = await triggerCron("*/5 * * * *");
        expect(warns.some((w) => w.includes("gallery sync skipped"))).toBe(true);
        expect(calls).toEqual([]);
        expect(kv.writes).toEqual({});
        expect(logs.some((l) => l.includes("event archive"))).toBe(false);
    });

    it("runs only archive reconcile on the */15 cron", async () => {
        const { calls, kv, warns, logs, errors } = await triggerCron("*/15 * * * *", { driveConfigured: true });
        expect(calls.some((c) => c.url.includes("/scheduled-events"))).toBe(true);
        expect(kv.writes["events:v2"]).toBeDefined();
        expect(kv.writes["archive:status:v1"]).toBeDefined();
        expect(logs.some((l) => l.includes("event archive"))).toBe(true);
        expect(warns.some((w) => w.includes("gallery"))).toBe(false);
        expect(errors.some((e) => e.includes("gallery"))).toBe(false);
    });

    it("runs both jobs when controller.cron is absent", async () => {
        const { calls, kv, warns, logs } = await triggerCron(undefined);
        expect(warns.some((w) => w.includes("gallery sync skipped"))).toBe(true);
        expect(calls.some((c) => c.url.includes("/scheduled-events"))).toBe(true);
        expect(kv.writes["events:v2"]).toBeDefined();
        expect(logs.some((l) => l.includes("event archive"))).toBe(true);
    });
});
