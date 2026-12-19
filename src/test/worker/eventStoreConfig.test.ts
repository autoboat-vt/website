/**
 * @jest-environment node
 *
 * Guards the D1 binding config and the committed migration for the event store.
 *
 * WHY THIS EXISTS: the binding name, database name, migration directory, and
 * placeholder id are strings with no shared type between worker/wrangler.jsonc,
 * the migration folder, and Worker code. A rename on one side is invisible until
 * deploy or until the first event read returns 502. This is the D1 counterpart
 * to galleryConfig.test.ts's binding-drift test.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const WORKER_DIR = resolve(__dirname, "../../../worker");
const MIGRATIONS_DIR = resolve(WORKER_DIR, "migrations");

const wranglerRaw = readFileSync(resolve(WORKER_DIR, "wrangler.jsonc"), "utf8");

interface D1BindingConfig {
    binding?: string;
    database_name?: string;
    database_id?: string;
    preview_database_id?: string;
    migrations_dir?: string;
    remote?: boolean;
}

interface WranglerConfig {
    d1_databases?: D1BindingConfig[];
    kv_namespaces?: { binding?: string }[];
}

/** Strip JSONC comments (`// ...` and `/* ... *\/`) while preserving string literals. */
function parseJsonc(raw: string): WranglerConfig {
    const stripped = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match) =>
        match.startsWith('"') ? match : "",
    );
    return JSON.parse(stripped) as WranglerConfig;
}

describe("D1 event store config", () => {
    const config = parseJsonc(wranglerRaw);
    const d1 = config.d1_databases ?? [];
    const eventsDb = d1.find((entry) => entry.binding === "EVENTS_DB");

    it("declares a d1_databases binding named EVENTS_DB", () => {
        expect(eventsDb).toBeDefined();
        expect(d1.filter((entry) => entry.binding === "EVENTS_DB")).toHaveLength(1);
    });

    it("names the database autoboat-events and points at the migrations directory", () => {
        expect(eventsDb?.database_name).toBe("autoboat-events");
        expect(eventsDb?.migrations_dir).toBe("migrations");
        expect(eventsDb?.remote).toBe(true);
    });

    it("uses a real D1 database id (not an unreplaced placeholder)", () => {
        const id = eventsDb?.database_id ?? "";
        // The placeholder REPLACE_ME_D1_DATABASE_ID fails `wrangler deploy`
        // (Cloudflare rejects it as an invalid id) rather than silently binding
        // a real database. The committed id is the created autoboat-events DB.
        expect(id).not.toContain("REPLACE_ME");
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        // Omitted until a separate preview database exists.
        expect(eventsDb?.preview_database_id).toBeUndefined();
    });

    it("keeps the GALLERY_KV binding for gallery keys", () => {
        const kvBindings = (config.kv_namespaces ?? []).map((entry) => entry.binding);
        expect(kvBindings).toContain("GALLERY_KV");
    });

    it("removes ARCHIVE_CHANNEL_ID from wrangler.jsonc", () => {
        expect(wranglerRaw).not.toContain("ARCHIVE_CHANNEL_ID");
    });

    it("ships a migration that creates the event store tables and indexes", () => {
        const migrationFiles = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql"));
        expect(migrationFiles.length).toBeGreaterThan(0);
        expect(migrationFiles).toContain("0000_create_event_store.sql");

        const sql = readFileSync(join(MIGRATIONS_DIR, "0000_create_event_store.sql"), "utf8");
        for (const table of ["events", "store_state", "pending_vanished"]) {
            expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
        }
        expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_events_start_ms ON events (start_ms)");
        expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_events_audience ON events (audience)");
        expect(sql).toContain("INSERT OR IGNORE INTO store_state (id, seeded, updated_at) VALUES (1, 0, 0)");
    });

    it("declares EVENTS_DB on the Worker Env interface", () => {
        const shared = readFileSync(resolve(WORKER_DIR, "src/routes/shared.ts"), "utf8");
        expect(shared).toMatch(/\bEVENTS_DB\s*:\s*D1Database\s*;/);
    });
});
