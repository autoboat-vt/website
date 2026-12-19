/**
 * Testable core for `worker/scripts/event-store.mjs`.
 *
 * The `.mjs` entry point is a thin wrapper: it resolves the worker paths,
 * imports the Worker TS modules under `node --import tsx`, passes wrangler's
 * `getPlatformProxy` and the process streams into `runEventStoreCli`, and sets
 * `process.exitCode`. Keeping the logic here lets Jest cover argument parsing,
 * env and token resolution, output shape, exit codes, and proxy disposal
 * without booting wrangler or touching production bindings.
 *
 * WARNING: `DISCORD_BOT_TOKEN` is resolved from `process.env` first, then
 * `worker/.dev.vars`. It is never logged; all emitted text also passes through
 * `redactSecret` as a second line of defense.
 */

import { audienceConfigFromEnv, audienceIsConfigured } from "./audience";
import { formatSeedReport, formatStatusReport, type RunSeedOptions, type SeedOutcome } from "./eventSeed";
import type { EventDb, EventStoreStatus } from "./eventStore";
import type { Env } from "./routes/shared";

export type CliCommand = "seed" | "status";

export interface CliArgs {
    command: CliCommand;
    dryRun: boolean;
    local: boolean;
}

export type ParseArgsResult = { ok: true; args: CliArgs } | { ok: false; error: string };

/** Minimal shape of the `getPlatformProxy` options the script uses. */
export interface PlatformProxyOptions {
    configPath: string;
    persist: false | { path: string };
    remoteBindings: boolean;
}

/** Minimal shape of the proxy object returned by wrangler's getPlatformProxy. */
export interface PlatformProxyLike {
    env: Record<string, unknown>;
    dispose: () => Promise<void>;
}

/** Injected dependencies so tests never boot wrangler or hit the network. */
export interface EventStoreCliDeps {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    env: Readonly<Record<string, string | undefined>>;
    readDevVars: () => string | null;
    getPlatformProxy: (options: PlatformProxyOptions) => Promise<PlatformProxyLike>;
    runSeed: (env: Env, options?: RunSeedOptions) => Promise<SeedOutcome>;
    getEventStoreStatus: (db: EventDb, options: { audienceConfigured: boolean }) => Promise<EventStoreStatus>;
    configPath: string;
    localPersistPath: string;
}

export const USAGE = "Usage: node --import tsx scripts/event-store.mjs <seed|status> [--dry-run] [--local]";

export const MISSING_TOKEN_MESSAGE =
    "no bot token.\n" +
    "  Set DISCORD_BOT_TOKEN in the environment, or create worker/.dev.vars\n" +
    "  (gitignored) containing:\n" +
    "      DISCORD_BOT_TOKEN=<token>";

/** Parse the subcommand and flags after the script path. */
export function parseCliArgs(argv: readonly string[]): ParseArgsResult {
    let command: CliCommand | undefined;
    let dryRun = false;
    let local = false;

    for (const raw of argv) {
        if (raw === "--") continue;
        if (raw === "--dry-run") {
            dryRun = true;
            continue;
        }
        if (raw === "--local") {
            local = true;
            continue;
        }
        if (raw.startsWith("-")) {
            return { ok: false, error: `unknown option: ${raw}` };
        }
        if (command !== undefined) {
            return { ok: false, error: `unexpected argument: ${raw}` };
        }
        if (raw === "seed" || raw === "status") {
            command = raw;
            continue;
        }
        return { ok: false, error: `unknown subcommand: ${raw}` };
    }

    if (command === undefined) {
        return { ok: false, error: "missing subcommand (expected seed or status)" };
    }
    if (command === "status" && dryRun) {
        return { ok: false, error: "--dry-run is only valid with seed" };
    }
    return { ok: true, args: { command, dryRun, local } };
}

/** Read a KEY=value line from worker/.dev.vars content, if present. */
export function readDevVarsValue(raw: string | null | undefined, key: string): string | undefined {
    if (!raw) return undefined;
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        if (trimmed.slice(0, eq).trim() === key) {
            return trimmed
                .slice(eq + 1)
                .trim()
                .replace(/^["']|["']$/g, "");
        }
    }
    return undefined;
}

/** Resolve the bot token from the environment first, then .dev.vars. */
export function resolveBotToken(
    env: Readonly<Record<string, string | undefined>>,
    devVarsRaw: string | null | undefined,
): string | undefined {
    const fromEnv = env.DISCORD_BOT_TOKEN?.trim();
    if (fromEnv) return fromEnv;
    const fromFile = readDevVarsValue(devVarsRaw, "DISCORD_BOT_TOKEN");
    return fromFile && fromFile.length > 0 ? fromFile : undefined;
}

/**
 * Build the Env passed to runSeed / getEventStoreStatus from the proxy env
 * plus the resolved bot token.
 *
 * NOTE: Unlike production Cloudflare bindings (methods on the prototype), the
 * Node binding objects from getPlatformProxy expose their methods as own
 * properties, so this spread copy keeps EVENTS_DB / GALLERY_KV usable while
 * injecting the token without mutating the proxy's env.
 */
export function buildCliEnv(proxyEnv: Record<string, unknown>, token: string): Env {
    return { ...proxyEnv, DISCORD_BOT_TOKEN: token } as unknown as Env;
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return "unknown error";
}

function redactSecret(text: string, secret: string | undefined): string {
    if (!secret) return text;
    return text.split(secret).join("[redacted]");
}

function writeText(write: (text: string) => void, text: string, token: string | undefined): void {
    write(`${redactSecret(text, token)}\n`);
}

/**
 * Run the CLI and return its exit code.
 *
 * Exit codes:
 *   0  seed completed (`outcome.ok`), or status read succeeded
 *   1  usage error, missing token, refused/incomplete/failed seed, D1 error,
 *      proxy error, or dispose error
 */
export async function runEventStoreCli(argv: readonly string[], deps: EventStoreCliDeps): Promise<number> {
    const parsed = parseCliArgs(argv);
    if (!parsed.ok) {
        writeText(deps.stderr, `error: ${parsed.error}`, undefined);
        writeText(deps.stderr, USAGE, undefined);
        return 1;
    }
    const args = parsed.args;

    let devVarsRaw: string | null = null;
    try {
        devVarsRaw = deps.readDevVars();
    } catch {
        devVarsRaw = null;
    }

    const token = resolveBotToken(deps.env, devVarsRaw);
    if (!token) {
        writeText(deps.stderr, `error: ${MISSING_TOKEN_MESSAGE}`, undefined);
        return 1;
    }

    const persist: false | { path: string } = args.local ? { path: deps.localPersistPath } : false;
    let proxy: PlatformProxyLike | undefined;
    let exitCode = 1;

    try {
        proxy = await deps.getPlatformProxy({
            configPath: deps.configPath,
            persist,
            remoteBindings: !args.local,
        });
        const env = buildCliEnv(proxy.env, token);

        if (args.command === "seed") {
            const outcome = await deps.runSeed(env, { dryRun: args.dryRun });
            writeText(deps.stdout, formatSeedReport(outcome), token);
            exitCode = outcome.ok ? 0 : 1;
        } else {
            if (!env.EVENTS_DB) {
                throw new Error("EVENTS_DB is not bound");
            }
            const configured = audienceIsConfigured(audienceConfigFromEnv(env));
            const status = await deps.getEventStoreStatus(env.EVENTS_DB, { audienceConfigured: configured });
            writeText(deps.stdout, formatStatusReport(status), token);
            exitCode = 0;
        }
    } catch (error) {
        writeText(deps.stderr, `error: ${errorMessage(error)}`, token);
        exitCode = 1;
    } finally {
        if (proxy) {
            try {
                await proxy.dispose();
            } catch (error) {
                writeText(deps.stderr, `error: failed to dispose platform proxy: ${errorMessage(error)}`, token);
                if (exitCode === 0) exitCode = 1;
            }
        }
    }

    return exitCode;
}
