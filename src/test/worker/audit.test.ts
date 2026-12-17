/**
 * @jest-environment node
 *
 * Unit tests for guild audit-log deletion parsing (worker/src/audit.ts).
 *
 * `routes.test.ts` covers the end-to-end behavior through the Worker's real
 * `fetch` handler; these pin the payload shape directly. The module is pure
 * (no bindings, no fetch), so it is imported by relative path the same way the
 * other Worker suites import their modules.
 */

import {
    compareSnowflakes,
    GUILD_SCHEDULED_EVENT_DELETE,
    newestSnowflake,
    pageReachedWatermark,
    parseDeletedEventEntries,
    parseDeletedEventIds,
} from "../../../worker/src/audit";

/** One audit-log entry of the given action type. */
function entry(action_type: number, target_id: unknown) {
    return { id: "log-1", action_type, target_id, user_id: "1" };
}

describe("parseDeletedEventIds", () => {
    it("exposes Discord's delete action type as 102", () => {
        // The one magic number in this module; pin it so a typo cannot quietly
        // stop matching every real entry.
        expect(GUILD_SCHEDULED_EVENT_DELETE).toBe(102);
    });

    it("collects the target_id of every deletion entry", () => {
        const payload = {
            audit_log_entries: [
                entry(GUILD_SCHEDULED_EVENT_DELETE, "event-1"),
                entry(GUILD_SCHEDULED_EVENT_DELETE, "event-2"),
            ],
        };

        expect([...parseDeletedEventIds(payload)].sort()).toEqual(["event-1", "event-2"]);
    });

    it("ignores every other action type", () => {
        // CREATE (100) and UPDATE (101) must not read as deletions or the
        // archive would drop live events. A completed event does NOT produce a
        // 102, which is what makes this signal mean "deleted" specifically.
        const payload = {
            audit_log_entries: [
                entry(100, "created-1"),
                entry(101, "updated-1"),
                entry(72, "a-message"),
                entry(GUILD_SCHEDULED_EVENT_DELETE, "deleted-1"),
            ],
        };

        expect([...parseDeletedEventIds(payload)]).toEqual(["deleted-1"]);
    });

    it("deduplicates repeated ids", () => {
        const payload = {
            audit_log_entries: [
                entry(GUILD_SCHEDULED_EVENT_DELETE, "event-1"),
                entry(GUILD_SCHEDULED_EVENT_DELETE, "event-1"),
            ],
        };

        expect(parseDeletedEventIds(payload).size).toBe(1);
    });

    it("returns an empty set for an empty log", () => {
        expect(parseDeletedEventIds({ audit_log_entries: [] }).size).toBe(0);
    });

    it("returns an empty set rather than throwing on an unrecognisable payload", () => {
        // The audit log is an enhancement over the archive's keep-everything
        // default, so a malformed payload must degrade to "no deletions known"
        // -- never to a throw that would fail the whole response.
        for (const payload of [
            null,
            undefined,
            42,
            "nope",
            {},
            { audit_log_entries: "no" },
            { audit_log_entries: [null] },
        ]) {
            expect(parseDeletedEventIds(payload).size).toBe(0);
        }
    });

    it("skips deletion entries with a missing or unusable target_id", () => {
        const payload = {
            audit_log_entries: [
                entry(GUILD_SCHEDULED_EVENT_DELETE, null),
                entry(GUILD_SCHEDULED_EVENT_DELETE, ""),
                entry(GUILD_SCHEDULED_EVENT_DELETE, 12345),
                entry(GUILD_SCHEDULED_EVENT_DELETE, "real-1"),
            ],
        };

        expect([...parseDeletedEventIds(payload)]).toEqual(["real-1"]);
    });
});

describe("audit pagination", () => {
    /** A deletion entry carrying its own snowflake, which is the page cursor. */
    function paged(action_type: number, target_id: string, snowflake: string) {
        return { id: snowflake, action_type, target_id };
    }

    it("exposes each deletion's snowflake alongside its target id", () => {
        const entries = parseDeletedEventEntries({
            audit_log_entries: [paged(GUILD_SCHEDULED_EVENT_DELETE, "event-1", "900000000000000001")],
        });
        expect(entries).toEqual([{ id: "event-1", snowflake: "900000000000000001" }]);
    });

    it("reports a null snowflake rather than inventing one", () => {
        // A malformed id cannot move a cursor, and the caller must stop paging
        // rather than loop on the same page forever.
        const entries = parseDeletedEventEntries({
            audit_log_entries: [{ id: "not-a-snowflake", action_type: 102, target_id: "event-1" }],
        });
        expect(entries).toEqual([{ id: "event-1", snowflake: null }]);
    });

    it("pages back until the oldest entry on the page is no newer than the watermark", () => {
        // Watermark 950 means everything down to 950 was already consumed.
        // A page whose OLDEST entry is 005 has reached (and passed) known ground.
        expect(pageReachedWatermark(["900000000000000010", "900000000000000005"], "900000000000000950")).toBe(true);
        // A page still entirely newer than the watermark has not reached it yet,
        // so another page is needed.
        expect(pageReachedWatermark(["900000000000000990", "900000000000000970"], "900000000000000950")).toBe(false);
    });

    it("stops paging when there is no watermark to compare against", () => {
        // The first run adopts a watermark from what it reads, so it must not
        // claim to have reached a point it has never seen.
        expect(pageReachedWatermark(["900000000000000005"], null)).toBe(false);
    });

    it("stops paging when a snowflake is missing, rather than looping", () => {
        expect(pageReachedWatermark([null], "900000000000000950")).toBe(true);
    });

    it("takes the newest snowflake on a page as the next watermark", () => {
        expect(newestSnowflake(["900000000000000005", "900000000000000900"], null)).toBe("900000000000000900");
    });

    it("keeps the previous watermark when a page has no usable snowflakes", () => {
        // A malformed response must not move the cursor backwards and re-read
        // pages that were already consumed.
        expect(newestSnowflake([null, null], "900000000000000900")).toBe("900000000000000900");
    });

    it("prefers the newest snowflake over the previous watermark", () => {
        expect(newestSnowflake(["900000000000000999"], "900000000000000100")).toBe("900000000000000999");
    });

    it("keeps the previous watermark when the page is older than it", () => {
        expect(newestSnowflake(["900000000000000001"], "900000000000000900")).toBe("900000000000000001");
    });

    it("preserves BigInt precision for 19-digit snowflakes differing by 1", () => {
        // Above Number.MAX_SAFE_INTEGER, Number("1577180088313839701") === Number("1577180088313839702").
        const older = "1577180088313839701";
        const newer = "1577180088313839702";
        expect(pageReachedWatermark([newer], older)).toBe(false);
        expect(pageReachedWatermark([older], newer)).toBe(true);
        expect(newestSnowflake([older, newer], null)).toBe(newer);
        expect(compareSnowflakes(older, newer)).toBe(-1);
        expect(compareSnowflakes(newer, older)).toBe(1);
        expect(compareSnowflakes(older, older)).toBe(0);
    });
});
