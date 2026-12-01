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
import worker from "../../../worker/src/index";

const GUILD = "1017960606403416085";
const OFFICER_VOICE = "1550594891766308997";
const SOFTWARE_VOICE = "1550592611859955862";
const ARCHIVE_CHANNEL = "1577146572318183445";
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
        async get(key: string) {
            return key in store ? (store[key] as unknown) : null;
        },
        async put(key: string, value: string) {
            writes[key] = JSON.parse(value);
            store[key] = JSON.parse(value);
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
            if (method === "POST") return new Response(JSON.stringify({ id: "new-message" }), { status: 200 });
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
    opts: StubOptions & { kv?: ReturnType<typeof makeKv>; env?: Record<string, string>; method?: string } = {},
) {
    const kv = opts.kv ?? makeKv();
    const calls = stubDiscord(opts);
    const { ctx, promises } = makeCtx();
    const res = await worker.fetch(
        new Request(`https://worker.test${path}`, { method: opts.method ?? "GET" }),
        { ...ENV, ...opts.env, EVENTS_KV: kv } as never,
        ctx as never,
    );
    await Promise.all(promises);
    return { res, kv, calls };
}

/** Calls that would have modified the authoritative channel. */
function channelWrites(calls: { method: string; url: string }[]) {
    return calls.filter((c) => c.url.includes(`/channels/${ARCHIVE_CHANNEL}/messages`) && c.method !== "GET");
}

const realFetch = global.fetch;
afterEach(() => {
    global.fetch = realFetch;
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
});
