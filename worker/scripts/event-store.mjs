#!/usr/bin/env node

/**
 * event-store.mjs -- operator entry point for the D1 event store.
 *
 * USAGE
 * -----
 *   cd worker
 *   bun run events:seed             # seed production D1 from legacy KV + live Discord + audit log
 *   bun run events:seed -- --dry-run
 *   bun run events:seed -- --local  # local persisted D1 (wrangler dev state), no remote bindings
 *   bun run events:status           # JSON store status, no event data
 *
 * Both subcommands reach production bindings through wrangler's
 * `getPlatformProxy` with `remoteBindings: true`; `--local` turns remote
 * bindings off and persists to the same `.wrangler/state/v3` directory as
 * `wrangler d1 migrations apply autoboat-events --local`. The proxy is always
 * disposed in a `finally`.
 *
 * The bot token is read from `process.env.DISCORD_BOT_TOKEN` first, then
 * `worker/.dev.vars` (gitignored). It is never logged.
 *
 * Must run under Node, not Bun: wrangler's remote bindings proxy refuses Bun.
 * `node --import tsx` resolves tsx from the root node_modules so this script
 * can import the Worker TS modules.
 *
 * EXIT CODES
 * ----------
 *   0  seed ok, or status read succeeded
 *   1  usage error, missing token, refused/incomplete/failed seed, D1 error,
 *      proxy error, or dispose error
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import { runSeed } from "../src/eventSeed.ts";
import { getEventStoreStatus } from "../src/eventStore.ts";
import { runEventStoreCli } from "../src/eventStoreCli.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerDir = resolve(__dirname, "..");
const configPath = resolve(workerDir, "wrangler.jsonc");
const devVarsPath = resolve(workerDir, ".dev.vars");
const localPersistPath = resolve(workerDir, ".wrangler", "state", "v3");

function readDevVarsFile() {
    try {
        return readFileSync(devVarsPath, "utf8");
    } catch {
        return null;
    }
}

const exitCode = await runEventStoreCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    readDevVars: readDevVarsFile,
    getPlatformProxy: (options) => getPlatformProxy(options),
    runSeed,
    getEventStoreStatus,
    configPath,
    localPersistPath,
});
process.exitCode = exitCode;
