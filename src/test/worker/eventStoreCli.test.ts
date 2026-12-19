/**
 * @jest-environment node
 *
 * Tests for the operator CLI core (`worker/src/eventStoreCli.ts`) behind
 * `worker/scripts/event-store.mjs`.
 *
 * The `.mjs` entry point loads the Worker TS modules under `node --import tsx`
 * and boots wrangler's getPlatformProxy; Jest cannot import `.mjs` files
 * directly (SWC does not transform them). So the CLI logic lives in the TS
 * module and takes its dependencies by injection: every test here drives the
 * real `runEventStoreCli` with fake streams, a fake proxy, and either stub or
 * real seed/status functions. No wrangler process is started, and no network
 * or production binding is touched.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatStatusReport, runSeed, type SeedOutcome } from "../../../worker/src/eventSeed";
import { type EventStoreStatus, getEventStoreStatus } from "../../../worker/src/eventStore";
import {
    buildCliEnv,
    type EventStoreCliDeps,
    MISSING_TOKEN_MESSAGE,
    type PlatformProxyOptions,
    parseCliArgs,
    readDevVarsValue,
    resolveBotToken,
    runEventStoreCli,
    USAGE,
} from "../../../worker/src/eventStoreCli";
import type { Env } from "../../../worker/src/routes/shared";
import { FakeD1 } from "./d1Fake";

const WORKER_DIR = resolve(__dirname, "../../../worker");

const TOKEN = "super-secret-bot-token-value";
const OFFICER_CHANNEL = "1002";
const PUBLIC_CHANNEL = "2001";

interface HarnessResult {
    code: number;
    stdout: string;
    stderr: string;
    proxyOptions: PlatformProxyOptions[];
    disposed: number;
    seedCalls: { env: Env; dryRun: boolean | undefined }[];
    statusCalls: { db: unknown; audienceConfigured: boolean }[];
    proxyEnv: Record<string, unknown>;
}

interface HarnessOptions {
    argv?: string[];
    env?: Record<string, string | undefined>;
    devVars?: string | null;
    proxyEnv?: Record<string, unknown>;
    seedOutcome?: SeedOutcome;
    status?: EventStoreStatus;
    seedImpl?: EventStoreCliDeps["runSeed"];
    statusImpl?: EventStoreCliDeps["getEventStoreStatus"];
    proxyError?: Error;
    disposeError?: Error;
}

const DEFAULT_STATUS: EventStoreStatus = {
    seeded: true,
    audienceConfigured: true,
    eventCount: 7,
    fetchedAt: "2026-12-18T12:00:00.000Z",
    lastReconcile: "2026-12-18T11:45:00.000Z",
    lastError: null,
    auditWatermark: "123456789012345678",
    pendingVanished: [],
    warnings: [],
};

function makeProxyEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        DISCORD_GUILD_ID: "999",
        OFFICERS_CHANNEL_ID: OFFICER_CHANNEL,
        CACHE_TTL_SECONDS: "180",
        EVENTS_DB: new FakeD1(),
        GALLERY_KV: { get: jest.fn(async () => null) },
        ...overrides,
    };
}

async function runHarness(opts: HarnessOptions = {}): Promise<HarnessResult> {
    let stdout = "";
    let stderr = "";
    const proxyOptions: PlatformProxyOptions[] = [];
    const seedCalls: HarnessResult["seedCalls"] = [];
    const statusCalls: HarnessResult["statusCalls"] = [];
    const proxyEnv = opts.proxyEnv ?? makeProxyEnv();
    let disposed = 0;

    const deps: EventStoreCliDeps = {
        stdout: (text) => {
            stdout += text;
        },
        stderr: (text) => {
            stderr += text;
        },
        env: opts.env ?? { DISCORD_BOT_TOKEN: TOKEN },
        readDevVars: () => opts.devVars ?? null,
        getPlatformProxy: async (options) => {
            proxyOptions.push(options);
            if (opts.proxyError) throw opts.proxyError;
            return {
                env: proxyEnv,
                dispose: async () => {
                    disposed += 1;
                    if (opts.disposeError) throw opts.disposeError;
                },
            };
        },
        runSeed: async (env, options) => {
            seedCalls.push({ env, dryRun: options?.dryRun });
            if (opts.seedImpl) return opts.seedImpl(env, options);
            return (
                opts.seedOutcome ?? {
                    ok: true,
                    targetCount: 3,
                    inserted: 3,
                    updated: 0,
                    unchanged: 0,
                    missingIds: [],
                    seeded: true,
                    warnings: [],
                }
            );
        },
        getEventStoreStatus: async (db, options) => {
            statusCalls.push({ db, audienceConfigured: options.audienceConfigured });
            if (opts.statusImpl) return opts.statusImpl(db, options);
            return opts.status ?? DEFAULT_STATUS;
        },
        configPath: resolve(WORKER_DIR, "wrangler.jsonc"),
        localPersistPath: resolve(WORKER_DIR, ".wrangler", "state", "v3"),
    };

    const code = await runEventStoreCli(opts.argv ?? ["seed"], deps);
    return { code, stdout, stderr, proxyOptions, disposed, seedCalls, statusCalls, proxyEnv };
}

describe("parseCliArgs", () => {
    it("parses seed and status with no flags", () => {
        expect(parseCliArgs(["seed"])).toEqual({ ok: true, args: { command: "seed", dryRun: false, local: false } });
        expect(parseCliArgs(["status"])).toEqual({
            ok: true,
            args: { command: "status", dryRun: false, local: false },
        });
    });

    it("parses seed flags in any order and ignores the bun argument separator", () => {
        expect(parseCliArgs(["--", "seed", "--dry-run", "--local"])).toEqual({
            ok: true,
            args: { command: "seed", dryRun: true, local: true },
        });
        expect(parseCliArgs(["seed", "--local", "--dry-run"])).toEqual({
            ok: true,
            args: { command: "seed", dryRun: true, local: true },
        });
    });

    it("accepts --local with status", () => {
        expect(parseCliArgs(["status", "--local"])).toEqual({
            ok: true,
            args: { command: "status", dryRun: false, local: true },
        });
    });

    it("rejects missing, unknown, or duplicate subcommands", () => {
        expect(parseCliArgs([])).toMatchObject({ ok: false });
        expect(parseCliArgs(["nope"])).toMatchObject({
            ok: false,
            error: expect.stringContaining("unknown subcommand"),
        });
        expect(parseCliArgs(["seed", "status"])).toMatchObject({ ok: false });
    });

    it("rejects unknown options and --dry-run with status", () => {
        expect(parseCliArgs(["seed", "--force"])).toMatchObject({
            ok: false,
            error: expect.stringContaining("unknown option"),
        });
        expect(parseCliArgs(["status", "--dry-run"])).toMatchObject({
            ok: false,
            error: expect.stringContaining("--dry-run"),
        });
    });
});

describe("token resolution", () => {
    it("prefers DISCORD_BOT_TOKEN from the environment over .dev.vars", () => {
        const devVars = `DISCORD_BOT_TOKEN=from-file\nOTHER=value\n`;
        expect(resolveBotToken({ DISCORD_BOT_TOKEN: "from-env" }, devVars)).toBe("from-env");
    });

    it("falls back to .dev.vars, ignoring comments, blank lines, and quotes", () => {
        const devVars = [
            "# comment DISCORD_BOT_TOKEN=ignored",
            "",
            "OTHER=value",
            'DISCORD_BOT_TOKEN="quoted-token"',
        ].join("\n");
        expect(resolveBotToken({}, devVars)).toBe("quoted-token");
        expect(readDevVarsValue("DISCORD_BOT_TOKEN = 'spaced'", "DISCORD_BOT_TOKEN")).toBe("spaced");
    });

    it("returns undefined when neither source has a token", () => {
        expect(resolveBotToken({}, null)).toBeUndefined();
        expect(resolveBotToken({ DISCORD_BOT_TOKEN: "   " }, "OTHER=value")).toBeUndefined();
        expect(resolveBotToken({}, "DISCORD_BOT_TOKEN=\n")).toBeUndefined();
    });
});

describe("buildCliEnv", () => {
    it("adds the token to the proxy env without mutating it", () => {
        const proxyEnv = makeProxyEnv();
        const env = buildCliEnv(proxyEnv, TOKEN);

        expect(env.DISCORD_BOT_TOKEN).toBe(TOKEN);
        expect(env.OFFICERS_CHANNEL_ID).toBe(OFFICER_CHANNEL);
        expect(env.EVENTS_DB).toBe(proxyEnv.EVENTS_DB);
        expect("DISCORD_BOT_TOKEN" in proxyEnv).toBe(false);
    });
});

describe("runEventStoreCli exit codes and output", () => {
    it("seed success prints the seed report and exits 0, disposing the proxy", async () => {
        const result = await runHarness({ argv: ["seed"] });

        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("ok: true");
        expect(result.stdout).toContain("seeded: true");
        expect(result.stdout).toContain("targetCount: 3");
        expect(result.stdout).toContain("inserted: 3");
        expect(result.disposed).toBe(1);
        expect(result.seedCalls).toHaveLength(1);
        expect(result.seedCalls[0]?.env.DISCORD_BOT_TOKEN).toBe(TOKEN);
        expect(result.seedCalls[0]?.dryRun).toBe(false);
    });

    it("seed refusal exits 1 and still prints the formatted report and disposes", async () => {
        const result = await runHarness({
            argv: ["seed"],
            seedOutcome: {
                ok: false,
                reason: "audience-unconfigured",
                detail: "No officer channel is configured (OFFICERS_CHANNEL_ID is unset or blank)",
                targetCount: 0,
                inserted: 0,
                updated: 0,
                unchanged: 0,
                missingIds: [],
                seeded: false,
                warnings: [],
            },
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toContain("ok: false");
        expect(result.stdout).toContain("reason: audience-unconfigured");
        expect(result.stdout).toContain("OFFICERS_CHANNEL_ID");
        expect(result.disposed).toBe(1);
    });

    it("incomplete seed exits 1 and reports missing ids and the remedy", async () => {
        const result = await runHarness({
            argv: ["seed"],
            seedOutcome: {
                ok: false,
                reason: "incomplete",
                detail: "seed incomplete: 1 missing",
                targetCount: 2,
                inserted: 2,
                updated: 0,
                unchanged: 0,
                missingIds: ["123456789012345678"],
                seeded: false,
                remedy: "Re-run the seed: it adds only missing events, so a partial run is repaired by running it again.",
                warnings: [],
            },
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toContain("reason: incomplete");
        expect(result.stdout).toContain("123456789012345678");
        expect(result.stdout).toContain("remedy: Re-run the seed");
        expect(result.disposed).toBe(1);
    });

    it("seed write failure exits 1", async () => {
        const result = await runHarness({
            argv: ["seed"],
            seedOutcome: {
                ok: false,
                reason: "write-failed",
                detail: "disk on fire",
                targetCount: 1,
                inserted: 1,
                updated: 0,
                unchanged: 0,
                missingIds: [],
                seeded: false,
                warnings: [],
            },
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toContain("reason: write-failed");
    });

    it("status success prints parseable status JSON, exits 0, and derives audienceConfigured", async () => {
        const result = await runHarness({
            argv: ["status"],
            proxyEnv: makeProxyEnv({ OFFICERS_CHANNEL_ID: "" }),
            status: { ...DEFAULT_STATUS, audienceConfigured: false },
        });

        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({ ...DEFAULT_STATUS, audienceConfigured: false });
        expect(result.statusCalls).toEqual([{ db: result.proxyEnv.EVENTS_DB, audienceConfigured: false }]);
        expect(result.seedCalls).toHaveLength(0);
        expect(result.disposed).toBe(1);
    });

    it("status output contains status keys only, never event names or descriptions", async () => {
        const db = new FakeD1();
        const result = await runHarness({
            argv: ["status"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: db }),
            statusImpl: getEventStoreStatus,
        });

        expect(result.code).toBe(0);
        const parsed = JSON.parse(result.stdout) as EventStoreStatus;
        expect(Object.keys(parsed).sort()).toEqual(
            [
                "auditWatermark",
                "audienceConfigured",
                "eventCount",
                "fetchedAt",
                "lastError",
                "lastReconcile",
                "pendingVanished",
                "seeded",
                "warnings",
            ].sort(),
        );
        expect(result.stdout).not.toContain("Secret Event Name");
        expect(result.stdout).not.toContain(TOKEN);
    });

    it("status exits 1 with a message when EVENTS_DB is unbound and still disposes", async () => {
        const result = await runHarness({
            argv: ["status"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: undefined }),
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("EVENTS_DB is not bound");
        expect(result.statusCalls).toHaveLength(0);
        expect(result.disposed).toBe(1);
    });

    it("status exits 1 when the D1 query fails", async () => {
        const result = await runHarness({
            argv: ["status"],
            statusImpl: async () => {
                throw new Error("D1_ERROR: no such table: store_state");
            },
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("D1_ERROR: no such table");
        expect(result.disposed).toBe(1);
    });

    it("fails with a message naming the env var and .dev.vars when no token is present", async () => {
        const result = await runHarness({ argv: ["seed"], env: {}, devVars: null });

        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("DISCORD_BOT_TOKEN");
        expect(result.stderr).toContain(".dev.vars");
        expect(result.proxyOptions).toHaveLength(0);
        expect(result.disposed).toBe(0);
        expect(MISSING_TOKEN_MESSAGE).toContain("DISCORD_BOT_TOKEN");
        expect(MISSING_TOKEN_MESSAGE).toContain(".dev.vars");
    });

    it("uses the .dev.vars token when the environment has none", async () => {
        const result = await runHarness({
            argv: ["status"],
            env: {},
            devVars: `DISCORD_BOT_TOKEN=${TOKEN}\n`,
        });

        expect(result.code).toBe(0);
        expect(result.seedCalls).toHaveLength(0);
    });

    it("never logs the token, even when an error message echoes it", async () => {
        const result = await runHarness({
            argv: ["seed"],
            seedImpl: async () => {
                throw new Error(`boom with ${TOKEN} in the message`);
            },
        });

        expect(result.code).toBe(1);
        expect(result.stderr).toContain("boom with [redacted] in the message");
        expect(result.stderr).not.toContain(TOKEN);
        expect(result.stdout).not.toContain(TOKEN);
        expect(result.disposed).toBe(1);
    });

    it("passes --dry-run through to runSeed and disposes the proxy", async () => {
        const result = await runHarness({ argv: ["seed", "--dry-run"] });

        expect(result.code).toBe(0);
        expect(result.seedCalls).toHaveLength(1);
        expect(result.seedCalls[0]?.dryRun).toBe(true);
        expect(result.stdout).toContain("ok: true");
        expect(result.disposed).toBe(1);
    });

    it("passes production proxy options by default and local options with --local", async () => {
        const remote = await runHarness({ argv: ["seed"] });
        expect(remote.proxyOptions).toHaveLength(1);
        expect(remote.proxyOptions[0]).toEqual({
            configPath: resolve(WORKER_DIR, "wrangler.jsonc"),
            persist: false,
            remoteBindings: true,
        });

        const local = await runHarness({ argv: ["seed", "--local"] });
        expect(local.proxyOptions).toHaveLength(1);
        expect(local.proxyOptions[0]).toEqual({
            configPath: resolve(WORKER_DIR, "wrangler.jsonc"),
            persist: { path: resolve(WORKER_DIR, ".wrangler", "state", "v3") },
            remoteBindings: false,
        });
    });

    it("exits 1 on usage errors and prints the usage line", async () => {
        const result = await runHarness({ argv: ["--bogus"] });

        expect(result.code).toBe(1);
        expect(result.stderr).toContain("unknown option: --bogus");
        expect(result.stderr).toContain(USAGE);
        expect(result.proxyOptions).toHaveLength(0);
    });

    it("exits 1 when getPlatformProxy throws", async () => {
        const result = await runHarness({
            argv: ["seed"],
            proxyError: new Error("remote proxy unavailable"),
        });

        expect(result.code).toBe(1);
        expect(result.stderr).toContain("remote proxy unavailable");
        expect(result.disposed).toBe(0);
    });

    it("exits 1 when dispose throws after a successful run", async () => {
        const result = await runHarness({
            argv: ["seed"],
            disposeError: new Error("dispose failed"),
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toContain("ok: true");
        expect(result.stderr).toContain("failed to dispose platform proxy");
        expect(result.disposed).toBe(1);
    });
});

describe("runEventStoreCli with the real seed and status functions", () => {
    const NOW = new Date("2026-12-18T12:00:00.000Z");
    const realFetch = global.fetch;

    afterEach(() => {
        global.fetch = realFetch;
    });

    function stubDiscord(): void {
        global.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/scheduled-events")) {
                return new Response(
                    JSON.stringify([
                        {
                            id: "live-public-1",
                            guild_id: "999",
                            channel_id: PUBLIC_CHANNEL,
                            name: "Secret Event Name",
                            description: "Secret description",
                            scheduled_start_time: "2026-12-20T19:00:00.000Z",
                            scheduled_end_time: "2026-12-20T20:00:00.000Z",
                            privacy_level: 2,
                            status: 1,
                            entity_type: 2,
                            entity_metadata: null,
                            user_count: null,
                            image: null,
                            recurrence_rule: null,
                        },
                    ]),
                    { status: 200 },
                );
            }
            if (url.includes("/audit-logs")) {
                return new Response(JSON.stringify({ audit_log_entries: [] }), { status: 200 });
            }
            return new Response("unexpected", { status: 404 });
        }) as unknown as typeof fetch;
    }

    it("dry run writes nothing to the fake D1 and exits 0", async () => {
        const db = new FakeD1();
        stubDiscord();
        const kv = {
            get: jest.fn(async () => ({
                fetchedAt: 1,
                events: [
                    {
                        id: "legacy-1",
                        name: "Secret Legacy Name",
                        description: "Secret description",
                        start: "2026-12-01T19:00:00.000Z",
                        end: "2026-12-01T20:00:00.000Z",
                        status: "scheduled",
                        location: null,
                        userCount: null,
                        isRecurring: false,
                        image: null,
                        recurrenceRule: null,
                        channelId: null,
                        audience: "public",
                        cancelledDates: [],
                    },
                ],
            })),
        };

        const result = await runHarness({
            argv: ["seed", "--dry-run"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: db, GALLERY_KV: kv }),
            seedImpl: (env, options) => runSeed(env, { ...options, now: NOW }),
        });

        expect(result.code).toBe(0);
        expect(result.stdout).toContain("ok: true");
        expect(result.stdout).toContain("targetCount: 2");
        expect(result.stdout).toContain("inserted: 2");
        expect(result.stdout).toContain("seeded: false");
        expect(result.stdout).not.toContain("Secret Event Name");
        expect(result.stdout).not.toContain("Secret Legacy Name");
        expect(result.stdout).not.toContain("Secret description");
        expect(db.writes).toHaveLength(0);
        expect(db.eventRows.size).toBe(0);
        expect(result.disposed).toBe(1);
    });

    it("seed success writes to the fake D1 and prints only counts", async () => {
        const db = new FakeD1();
        stubDiscord();
        const kv = { get: jest.fn(async () => null) };

        const result = await runHarness({
            argv: ["seed"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: db, GALLERY_KV: kv }),
            seedImpl: (env, options) => runSeed(env, { ...options, now: NOW }),
        });

        expect(result.code).toBe(0);
        expect(result.stdout).toContain("seeded: true");
        expect(result.stdout).toContain("inserted: 1");
        expect(result.stdout).not.toContain("Secret Event Name");
        expect(db.eventRows.has("live-public-1")).toBe(true);
        expect(db.stateRow.seeded).toBe(1);
    });

    it("status reads the fake D1 and prints seeded JSON", async () => {
        const db = new FakeD1();
        db.seedStoreState({ seeded: 1, fetched_at: NOW.getTime(), last_reconcile: NOW.getTime() });

        const result = await runHarness({
            argv: ["status"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: db }),
            statusImpl: getEventStoreStatus,
        });

        expect(result.code).toBe(0);
        const parsed = JSON.parse(result.stdout) as EventStoreStatus;
        expect(parsed.seeded).toBe(true);
        expect(parsed.audienceConfigured).toBe(true);
        expect(parsed.eventCount).toBe(0);
        expect(parsed.fetchedAt).toBe(NOW.toISOString());
        expect(parsed.warnings).toEqual([]);
        expect(result.stdout).toBe(`${formatStatusReport(parsed)}\n`);
    });

    it("status exits 1 when the real D1 read fails", async () => {
        const db = new FakeD1();
        db.failWhen = () => true;

        const result = await runHarness({
            argv: ["status"],
            proxyEnv: makeProxyEnv({ EVENTS_DB: db }),
            statusImpl: getEventStoreStatus,
        });

        expect(result.code).toBe(1);
        expect(result.stderr).toContain("error: ");
        expect(result.disposed).toBe(1);
    });
});

describe("worker script wiring", () => {
    it("declares events:seed and events:status using node --import tsx", () => {
        const pkg = JSON.parse(readFileSync(resolve(WORKER_DIR, "package.json"), "utf8")) as {
            scripts?: Record<string, string>;
        };
        expect(pkg.scripts?.["events:seed"]).toBe("node --import tsx scripts/event-store.mjs seed");
        expect(pkg.scripts?.["events:status"]).toBe("node --import tsx scripts/event-store.mjs status");
    });

    it("event-store.mjs uses getPlatformProxy, disposes in the core, and sets exitCode", () => {
        const script = readFileSync(resolve(WORKER_DIR, "scripts/event-store.mjs"), "utf8");
        expect(script).toContain('from "wrangler"');
        expect(script).toContain("getPlatformProxy");
        expect(script).toContain("runEventStoreCli");
        expect(script).toContain("process.exitCode");
        expect(script).toContain("DISCORD_BOT_TOKEN");

        const core = readFileSync(resolve(WORKER_DIR, "src/eventStoreCli.ts"), "utf8");
        expect(core).toContain("dispose()");
        expect(core).toContain("remoteBindings: !args.local");
        expect(core).not.toContain("console.log");
    });

    it("keeps the local persistence path aligned with wrangler's default state dir", () => {
        const script = readFileSync(resolve(WORKER_DIR, "scripts/event-store.mjs"), "utf8");
        expect(script).toContain('".wrangler", "state", "v3"');
    });
});
