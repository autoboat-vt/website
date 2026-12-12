/**
 * @jest-environment node
 *
 * Tests for the in-description `Stop-On:` convention:
 *
 *     Location: **Lavery Hall 335**
 *     Stop-On: 2026-12-09
 *
 * Discord's recurrence rule documents `end` as "cannot be set by the
 * client / application", so a series created from the website cannot carry an
 * end date. The description is the only field that survives Discord, the
 * archive rebuild, and the read path, so it is where the bound lives.
 *
 * What matters most here is that the bound is INCLUSIVE and that it lands on
 * the right instant: a stop-on is a local calendar date, and a series whose
 * last meeting starts in the evening in Virginia is the next day in UTC.
 *
 * Imports `worker/src/stopOn.ts` by relative path -- Jest's `testMatch` only
 * covers `src/**`, so a Worker-module test must live here to run (same pattern
 * as `cancellations.test.ts` / `recurrence.test.ts`).
 */

import {
    isIsoDate,
    isoDateInTimeZone,
    parseStopOnBound,
    parseStopOnDate,
    stopOnUntil,
    stripStopOnNote,
    TEAM_TIMEZONE,
    withStopOnLine,
} from "../../../worker/src/stopOn";

const YEAR = 2026;

describe("parseStopOnDate", () => {
    describe("the documented convention", () => {
        it("parses the canonical two-line example", () => {
            const desc = "Location: **Lavery Hall 335**\nStop-On: December 9th 2026";
            expect(parseStopOnDate(desc, YEAR)).toBe("2026-12-09");
        });

        it("parses a bare label", () => {
            expect(parseStopOnDate("Stop-On: 2026-12-09", YEAR)).toBe("2026-12-09");
        });

        it("parses the month-name form without an ordinal suffix", () => {
            expect(parseStopOnDate("Stop-On: December 9 2026", YEAR)).toBe("2026-12-09");
        });

        it("parses a comma before the year", () => {
            expect(parseStopOnDate("Stop-On: Dec 9, 2026", YEAR)).toBe("2026-12-09");
        });

        it("accepts the label spellings officers write by hand", () => {
            for (const label of ["Stop on", "Stops on", "stop-on", "Repeat until"]) {
                expect(parseStopOnDate(`${label}: December 9 2026`, YEAR)).toBe("2026-12-09");
            }
        });

        it("accepts a dash separator", () => {
            expect(parseStopOnDate("Stop-On - December 9 2026", YEAR)).toBe("2026-12-09");
        });
    });

    describe("bounds", () => {
        it("takes the reference year when the date omits one", () => {
            // The event's own start year, not today's.
            expect(parseStopOnDate("Stop-On: December 9th", 2027)).toBe("2027-12-09");
        });

        it("keeps the latest date when several are written", () => {
            // A stop-on is a single bound; keeping the first would stop a
            // series earlier than the description says.
            expect(parseStopOnDate("Stop-On: December 9th 2026, December 16th 2026", YEAR)).toBe("2026-12-16");
        });
    });

    describe("ignored input", () => {
        it("returns null with no description", () => {
            expect(parseStopOnDate(null, YEAR)).toBeNull();
            expect(parseStopOnDate(undefined, YEAR)).toBeNull();
            expect(parseStopOnDate("", YEAR)).toBeNull();
        });

        it("ignores a bare date with no label", () => {
            // A mention must never truncate a series.
            expect(parseStopOnDate("We wrap up around December 9th 2026", YEAR)).toBeNull();
        });

        it("ignores impossible dates", () => {
            expect(parseStopOnDate("Stop-On: February 30th 2026", YEAR)).toBeNull();
            expect(parseStopOnDate("Stop-On: 2026-13-01", YEAR)).toBeNull();
        });

        it("ignores a note with no date", () => {
            expect(parseStopOnDate("Stop-On: end of term", YEAR)).toBeNull();
        });
    });
});

describe("stopOnUntil", () => {
    it("ends 1 ms before local midnight AFTER the named date, so that day is included", () => {
        // Dec 9 2026 is EST (UTC-5), so local midnight after it is 05:00Z.
        expect(stopOnUntil("2026-12-09", TEAM_TIMEZONE)).toBe("20261210T045959Z");
    });

    it("follows the zone into daylight time", () => {
        // May 2 2027 is EDT (UTC-4), so local midnight after it is 04:00Z.
        expect(stopOnUntil("2027-05-02", TEAM_TIMEZONE)).toBe("20270503T035959Z");
    });

    it("returns null for a bad date or an unknown zone", () => {
        expect(stopOnUntil("not-a-date", TEAM_TIMEZONE)).toBeNull();
        expect(stopOnUntil("2026-02-30", TEAM_TIMEZONE)).toBeNull();
        expect(stopOnUntil("2026-12-09", "Not/AZone")).toBeNull();
    });
});

describe("parseStopOnBound", () => {
    it("returns the date and its inclusive UNTIL together", () => {
        expect(parseStopOnBound("Stop-On: December 9th 2026", YEAR)).toEqual({
            date: "2026-12-09",
            until: "20261210T045959Z",
        });
    });

    it("returns null when the description carries no note", () => {
        expect(parseStopOnBound("Bring your laptop.", YEAR)).toBeNull();
    });
});

describe("isoDateInTimeZone", () => {
    it("reads a late-evening local instant as its local date, not the UTC date", () => {
        // 2026-12-10T02:00Z is 9pm on Dec 9 in Virginia.
        expect(isoDateInTimeZone(new Date("2026-12-10T02:00:00.000Z"), TEAM_TIMEZONE)).toBe("2026-12-09");
    });

    it("returns null for an invalid date", () => {
        expect(isoDateInTimeZone(new Date("nope"), TEAM_TIMEZONE)).toBeNull();
    });
});

describe("isIsoDate", () => {
    it("accepts real dates only", () => {
        expect(isIsoDate("2026-12-09")).toBe(true);
        expect(isIsoDate("2028-02-29")).toBe(true);
    });

    it("rejects impossible or differently-shaped values", () => {
        expect(isIsoDate("2026-02-30")).toBe(false);
        expect(isIsoDate("2027-02-29")).toBe(false);
        expect(isIsoDate("12/09/2026")).toBe(false);
        expect(isIsoDate(42)).toBe(false);
        expect(isIsoDate(null)).toBe(false);
    });
});

describe("stripStopOnNote", () => {
    it("removes the note line and leaves the prose", () => {
        expect(stripStopOnNote("Bring your laptop.\nStop-On: December 9th 2026")).toBe("Bring your laptop.");
    });

    it("returns null when the note was the only content", () => {
        expect(stripStopOnNote("Stop-On: 2026-12-09")).toBeNull();
    });

    it("leaves a description without a note untouched", () => {
        expect(stripStopOnNote("Bring your laptop.")).toBe("Bring your laptop.");
    });
});

describe("withStopOnLine", () => {
    it("appends the note to an existing description", () => {
        expect(withStopOnLine("Bring your laptop.", "2026-12-09")).toBe("Bring your laptop.\n\nStop-On: 2026-12-09");
    });

    it("uses the note alone when there is no description", () => {
        expect(withStopOnLine(null, "2026-12-09")).toBe("Stop-On: 2026-12-09");
    });

    it("replaces an existing note rather than adding a second one", () => {
        const once = withStopOnLine("Bring your laptop.", "2026-12-09");
        expect(withStopOnLine(once, "2026-12-16")).toBe("Bring your laptop.\n\nStop-On: 2026-12-16");
    });
});
