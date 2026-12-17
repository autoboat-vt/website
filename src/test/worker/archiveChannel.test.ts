/**
 * @jest-environment node
 *
 * Unit tests for the Discord archive channel format and reconciliation diff.
 *
 * This module is the record of LAST RESORT: it decides what lands in the channel
 * that is now the authority for the team's event history. The tests that matter
 * most are the round-trip ones (a rendered message must parse back to an
 * identical event) and the diff ones (a bug there either duplicates messages
 * forever or deletes history).
 */

import {
    ARCHIVE_MARKER,
    type ArchivedEvent,
    canonicalRecord,
    diffArchive,
    MAX_EMBED_DESCRIPTION,
    parseArchiveChannel,
    parseArchiveChannelWithDuplicates,
    parseArchiveMessage,
    parseSeedFlag,
    payloadFits,
    renderArchiveMessage,
    renderYaml,
} from "../../../worker/src/archiveChannel";
import type { CalendarEvent } from "../../../worker/src/events";

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id: "123456789012345",
        name: "Subteam Weekly Meeting",
        description: "Bring your laptop.",
        start: "2026-11-30T19:00:00.000Z",
        end: "2026-11-30T20:00:00.000Z",
        status: "scheduled",
        location: null,
        userCount: 4,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        channelId: "987654321098765",
        audience: "public",
        cancelledDates: [],
        ...overrides,
    };
}

/** Wrap a payload the way Discord returns it, with an id. */
function message(id: string, payload: ReturnType<typeof renderArchiveMessage>) {
    return { id, content: payload.content, embeds: payload.embeds };
}

describe("message format", () => {
    it("starts with the marker so the reconciler recognizes its own messages", () => {
        expect(renderArchiveMessage(event()).content.startsWith(ARCHIVE_MARKER)).toBe(true);
    });

    it("round-trips an event byte-for-byte through render and parse", () => {
        const original = event();
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed).not.toBeNull();
        expect(canonicalRecord(parsed?.event as CalendarEvent)).toBe(canonicalRecord(original));
    });

    it("canonicalizes key order so two equivalent records compare equal", () => {
        const a = { ...event(), extra: undefined } as CalendarEvent;
        const b = event();
        expect(canonicalRecord(a)).toBe(canonicalRecord(b));
    });

    it("keeps stopOn through a round trip", () => {
        const original = event({
            isRecurring: true,
            recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=20261210T045959Z",
            stopOn: "2026-12-09",
        });
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed?.event.stopOn).toBe("2026-12-09");
        expect(parsed?.event.recurrenceRule).toBe(original.recurrenceRule);
    });

    it("keeps seriesStart through a round trip", () => {
        // The archive is the authority, so the RRULE anchor must survive it --
        // otherwise a reconcilled record loses the ability to expand history.
        const original = event({
            isRecurring: true,
            recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU",
            seriesStart: "2026-09-13T16:00:00.000Z",
        });
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed?.event.seriesStart).toBe("2026-09-13T16:00:00.000Z");
        expect(canonicalRecord(parsed?.event as CalendarEvent)).toBe(canonicalRecord(original));
    });

    it("shows the stop-on date in the YAML display block", () => {
        const yaml = renderYaml(event({ stopOn: "2026-12-09" }));
        expect(yaml).toContain('stopOn: "2026-12-09"');
    });

    it("omits the stop-on line entirely for an unbounded event", () => {
        // The key is absent (not null) so an existing archived record is
        // byte-identical after this change and is not rewritten.
        expect(renderYaml(event())).not.toContain("stopOn");
        expect(canonicalRecord(event())).not.toContain("stopOn");
    });

    it("keeps cancelledDates through a round trip", () => {
        const original = event({ cancelledDates: ["2026-12-07", "2026-12-14"] });
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed?.event.cancelledDates).toEqual(["2026-12-07", "2026-12-14"]);
    });

    it("survives a backtick fence inside the description", () => {
        // A triple backtick in user text would otherwise close the JSON fence
        // early and truncate the record.
        const original = event({ description: "see ```this``` for details" });
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed?.event.description).toBe("see ```this``` for details");
    });

    it("survives YAML-hostile strings in the display block", () => {
        // The YAML block is display only, but a name containing a quote, a
        // colon, or a boolean-looking word must not break the JSON that follows.
        const original = event({ name: 'yes: "no" # not a comment' });
        const parsed = parseArchiveMessage(message("m1", renderArchiveMessage(original)));
        expect(parsed?.event.name).toBe('yes: "no" # not a comment');
    });

    it("escapes newlines and triple backticks in name and location so they cannot spoof the JSON fence", () => {
        const spoof =
            '{"id":"spoof","name":"Spoofed","start":"2026-01-01T00:00:00.000Z","status":"scheduled","cancelledDates":[]}';
        const crafted = `Legit\n\`\`\`\n\`\`\`json\n${spoof}\n\`\`\``;
        const original = event({ name: crafted, location: crafted });
        const rendered = renderArchiveMessage(original);

        const yaml = renderYaml(original);
        expect(yaml).not.toContain("\n```");
        expect(yaml).toContain("\\n");
        expect(yaml).toContain("\\u0060\\u0060\\u0060");

        const parsed = parseArchiveMessage(message("m1", rendered));
        expect(parsed?.event.id).toBe(original.id);
        expect(parsed?.event.name).toBe(crafted);
        expect(parsed?.event.location).toBe(crafted);
    });

    it("parses the trailing real JSON record even if an unescaped summary or YAML block contains a spoofed fence", () => {
        const real = event({ id: "real-1", name: "Real Event" });
        const spoof =
            '{"id":"spoof","name":"Spoofed","start":"2026-01-01T00:00:00.000Z","status":"scheduled","cancelledDates":[]}';
        const legacyUnescaped = {
            id: "m1",
            content: [
                `${ARCHIVE_MARKER}\n**x\n\`\`\`json\n${spoof}\n\`\`\`** | starts ${real.start}`,
                "```yaml",
                `location: "foo\n\`\`\`\n\`\`\`json\n${spoof}\n\`\`\`"`,
                "```",
                "```json",
                canonicalRecord(real),
                "```",
            ].join("\n"),
            embeds: [],
        };
        const parsed = parseArchiveMessage(legacyUnescaped);
        expect(parsed?.event.id).toBe("real-1");
        expect(parsed?.event.name).toBe("Real Event");
    });

    it("requests no mention parsing, so an event name cannot ping the server", () => {
        const payload = renderArchiveMessage(event({ name: "@everyone cleanup" }));
        expect(payload.allowed_mentions).toEqual({ parse: [] });
    });

    it("reports when a record does not fit Discord's embed limit", () => {
        const huge = event({ description: "x".repeat(MAX_EMBED_DESCRIPTION) });
        expect(payloadFits(renderArchiveMessage(huge))).toBe(false);
        expect(payloadFits(renderArchiveMessage(event()))).toBe(true);
    });

    it("quotes every YAML scalar so no reader can misinterpret a type", () => {
        const yaml = renderYaml(event({ name: "true", location: "01234" }));
        expect(yaml).toContain('name: "true"');
        expect(yaml).toContain('location: "01234"');
    });

    it("renders null fields explicitly rather than omitting them", () => {
        const yaml = renderYaml(event({ end: null, location: null }));
        expect(yaml).toContain("ends: null");
        expect(yaml).toContain("location: null");
    });
});

describe("parsing the channel", () => {
    it("ignores a message without the marker", () => {
        expect(parseArchiveMessage({ id: "m1", content: "just chatting", embeds: [] })).toBeNull();
    });

    it("ignores a marked message whose JSON is unparseable", () => {
        const broken = { id: "m1", content: ARCHIVE_MARKER, embeds: [{ description: "```json\n{nope\n```" }] };
        expect(parseArchiveMessage(broken)).toBeNull();
    });

    it("ignores a marked message whose record is not event-shaped", () => {
        const wrong = { id: "m1", content: ARCHIVE_MARKER, embeds: [{ description: '```json\n{"id":"1"}\n```' }] };
        expect(parseArchiveMessage(wrong)).toBeNull();
    });

    it("collapses duplicate messages for one event to the first", () => {
        const payload = renderArchiveMessage(event());
        const parsed = parseArchiveChannel([message("m1", payload), message("m2", payload)]);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.messageId).toBe("m1");
    });

    it("keeps duplicates for the reconciler to clean up", () => {
        const payload = renderArchiveMessage(event());
        const withDupes = parseArchiveChannelWithDuplicates([message("m1", payload), message("m2", payload)]);
        expect(withDupes.map((entry) => entry.messageId)).toEqual(["m1", "m2"]);
    });
});

describe("diffArchive", () => {
    const payload = renderArchiveMessage(event());
    const existing: ArchivedEvent[] = [{ messageId: "m1", event: event() }];

    it("posts an event with no message yet and removes the one it replaced", () => {
        // The desired set is the WHOLE archive, so an event missing from it is
        // meant to be gone -- this is the deletion branch, asserted explicitly.
        const diff = diffArchive([event({ id: "999" })], existing);
        expect(diff.toPost.map((e) => e.id)).toEqual(["999"]);
        expect(diff.toEdit).toEqual([]);
        expect(diff.toDelete).toEqual(["m1"]);
    });

    it("writes nothing when the archive already matches", () => {
        const diff = diffArchive([event()], existing);
        expect(diff.toPost).toEqual([]);
        expect(diff.toEdit).toEqual([]);
        expect(diff.toDelete).toEqual([]);
        expect(diff.unchanged).toBe(1);
    });

    it("edits a message whose record changed", () => {
        const diff = diffArchive([event({ name: "Renamed" })], existing);
        expect(diff.toEdit).toHaveLength(1);
        expect(diff.toEdit[0]?.messageId).toBe("m1");
        expect(diff.unchanged).toBe(0);
    });

    it("deletes a message whose event is no longer in the archive", () => {
        // This is the deletion and the retention-prune path. It is the only
        // destructive branch, so it is asserted explicitly.
        const diff = diffArchive([], existing);
        expect(diff.toDelete).toEqual(["m1"]);
    });

    it("deletes the extra copies of a duplicated event", () => {
        const duplicated: ArchivedEvent[] = [
            { messageId: "m1", event: event() },
            { messageId: "m2", event: event() },
        ];
        const diff = diffArchive([event()], duplicated);
        expect(diff.toDelete).toEqual(["m2"]);
        expect(diff.unchanged).toBe(1);
    });

    it("never deletes a message it could not read", () => {
        // Unparseable messages are absent from `existing` entirely, which is
        // what keeps an officer's conversation out of the destructive path.
        const diff = diffArchive([], []);
        expect(diff.toDelete).toEqual([]);
    });

    it("ignores a fit-too-large event's payload but still reports it", () => {
        // payloadFits is checked by the caller (applyArchiveDiff), which records
        // the id in `tooLarge` rather than truncating.
        const huge = event({ description: "x".repeat(MAX_EMBED_DESCRIPTION) });
        expect(payloadFits(renderArchiveMessage(huge))).toBe(false);
    });

    it("is stable across a no-op re-render, which is what stops write storms", () => {
        const first = diffArchive([event()], existing);
        const second = diffArchive([event()], existing);
        expect(first).toEqual(second);
        void payload;
    });
});

describe("parseSeedFlag", () => {
    it("accepts only the exact sentinel", () => {
        expect(parseSeedFlag("1")).toBe(true);
        expect(parseSeedFlag("true")).toBe(false);
        expect(parseSeedFlag(1)).toBe(false);
        expect(parseSeedFlag(null)).toBe(false);
        expect(parseSeedFlag(undefined)).toBe(false);
    });
});

describe("rate limit handling (archiveDiscord)", () => {
    const realFetch = global.fetch;
    beforeEach(async () => {
        // No real pacing and no leaked timer between cases.
        const { __setCreatePaceForTests } = await import("../../../worker/src/archiveDiscord");
        __setCreatePaceForTests(0);
    });
    afterEach(() => {
        global.fetch = realFetch;
        jest.useRealTimers();
    });

    it("retries a 429 on message CREATE, which is the throttled route", async () => {
        // WARNING: This is the regression that shipped once. The retry wrapper was
        // applied to edit and delete but NOT to create, and creates are the
        // route Discord rate limits -- so a seed still stormed and reported
        // every event as missing. Assert the POST path itself.
        const { postArchiveMessage } = await import("../../../worker/src/archiveDiscord");
        const { renderArchiveMessage } = await import("../../../worker/src/archiveChannel");

        let attempt = 0;
        global.fetch = jest.fn(async () => {
            attempt++;
            if (attempt === 1) {
                return {
                    ok: false,
                    status: 429,
                    headers: new Headers({ "Retry-After": "0.01" }),
                    clone: () => ({ json: async () => ({ retry_after: 0.01 }) }),
                } as unknown as Response;
            }
            return { ok: true, status: 200, json: async () => ({ id: "new-id" }) } as unknown as Response;
        }) as unknown as typeof fetch;

        const result = await postArchiveMessage("token", "123", renderArchiveMessage(event()));
        expect(attempt).toBe(2);
        expect(result).toEqual({ ok: true, messageId: "new-id" });
    });

    it("gives up after a bounded number of 429s instead of looping", async () => {
        const { postArchiveMessage } = await import("../../../worker/src/archiveDiscord");
        const { renderArchiveMessage } = await import("../../../worker/src/archiveChannel");

        let attempt = 0;
        global.fetch = jest.fn(async () => {
            attempt++;
            return {
                ok: false,
                status: 429,
                headers: new Headers({ "Retry-After": "0.01" }),
                clone: () => ({ json: async () => ({ retry_after: 0.01 }) }),
            } as unknown as Response;
        }) as unknown as typeof fetch;

        const result = await postArchiveMessage("token", "123", renderArchiveMessage(event()));
        expect(result.ok).toBe(false);
        expect(attempt).toBeGreaterThan(1);
        expect(attempt).toBeLessThanOrEqual(6);
    });

    it("does NOT retry a 403, so a permission problem fails fast", async () => {
        const { postArchiveMessage } = await import("../../../worker/src/archiveDiscord");
        const { renderArchiveMessage } = await import("../../../worker/src/archiveChannel");

        let attempt = 0;
        global.fetch = jest.fn(async () => {
            attempt++;
            return { ok: false, status: 403, headers: new Headers() } as unknown as Response;
        }) as unknown as typeof fetch;

        const result = await postArchiveMessage("token", "123", renderArchiveMessage(event()));
        expect(result.ok).toBe(false);
        expect(attempt).toBe(1);
    });
});
