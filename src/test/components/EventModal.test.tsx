/**
 * Tests for the event modal's officer delete control.
 *
 * WARNING: The Worker is the real gate (see src/test/worker/eventCreate.routes.test.ts).
 * These tests cover the two things the UI itself is responsible for: that the
 * control only appears for a signed-in session, and that deletion takes a
 * deliberate confirmation rather than a single stray click.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import EventModal from "../../components/EventModal";
import type { CalendarEvent, ExpandedOccurrence } from "../../lib/discord";
import { clearSession, MANAGE_URL } from "../../lib/eventManage";

const SESSION_KEY = "autoboat.calendar.session";
const MANAGE = MANAGE_URL;

const EVENT_ID = "1340000000000000001";

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    return {
        id: EVENT_ID,
        name: "Software Meeting",
        description: null,
        start: "2026-11-05T19:00:00.000Z",
        end: null,
        status: "scheduled",
        location: null,
        userCount: null,
        isRecurring: false,
        image: null,
        recurrenceRule: null,
        cancelledDates: [],
        channelId: null,
        ...overrides,
    };
}

function makeOccurrence(overrides: Partial<CalendarEvent> = {}): ExpandedOccurrence {
    const event = makeEvent(overrides);
    return { event, start: new Date(event.start), end: new Date(event.start), isCancelled: false };
}

function seedSession() {
    localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ token: "session-token", name: "Officer Ada", expiresAt: Date.now() + 60 * 60 * 1000 }),
    );
}

function jsonResponse(body: unknown, status = 200): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    } as Response;
}

const realFetch = global.fetch;

beforeEach(() => {
    localStorage.clear();
});

afterEach(() => {
    global.fetch = realFetch;
    localStorage.clear();
    jest.restoreAllMocks();
});

describe("officer delete control", () => {
    it("is absent when nobody is signed in", () => {
        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        expect(screen.queryByRole("button", { name: /delete event/i })).not.toBeInTheDocument();
    });

    it("appears for a signed-in officer", () => {
        seedSession();
        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        expect(screen.getByRole("button", { name: /delete event/i })).toBeInTheDocument();
    });

    it("requires a confirmation before deleting", async () => {
        seedSession();
        const fetchMock = jest.fn(async () => jsonResponse({ deleted: EVENT_ID }));
        global.fetch = fetchMock as unknown as typeof fetch;

        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));

        // The first click only reveals the prompt: an irreversible action must
        // not be one stray click away.
        expect(fetchMock).not.toHaveBeenCalled();
        expect(screen.getByText(/cannot be undone/i)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /yes, delete/i }));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(`${MANAGE}/events/${EVENT_ID}`);
        expect(init.method).toBe("DELETE");
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session-token");
    });

    it("can be cancelled without deleting", () => {
        seedSession();
        const fetchMock = jest.fn();
        global.fetch = fetchMock as unknown as typeof fetch;

        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));
        fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

        expect(fetchMock).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: /delete event/i })).toBeInTheDocument();
    });

    it("closes the modal and refreshes after a successful delete", async () => {
        seedSession();
        global.fetch = jest.fn(async () => jsonResponse({ deleted: EVENT_ID })) as unknown as typeof fetch;
        const onClose = jest.fn();
        const onDeleted = jest.fn();

        render(<EventModal occurrence={makeOccurrence()} onClose={onClose} onDeleted={onDeleted} />);
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));
        fireEvent.click(screen.getByRole("button", { name: /yes, delete/i }));

        await waitFor(() => expect(onDeleted).toHaveBeenCalled());
        expect(onClose).toHaveBeenCalled();
    });

    it("finishes the recurrence row with the series end", () => {
        const occurrence = makeOccurrence({
            isRecurring: true,
            recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU;UNTIL=20261210T045959Z",
            stopOn: "2026-12-09",
        });
        render(<EventModal occurrence={occurrence} onClose={() => {}} />);

        // "Every week on Sunday until December 9, 2026"
        const repeatRow = screen.getByText(/every week on sunday/i).closest(".event-modal__meta-row");
        expect(repeatRow?.textContent).toMatch(/until December 9, 2026/i);
        // The officer's date, never rrule's UTC rendering of the UNTIL instant.
        expect(screen.queryByText(/december 10/i)).not.toBeInTheDocument();
    });

    it("keeps the cadence and the series end in one flex item", () => {
        const occurrence = makeOccurrence({
            isRecurring: true,
            recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU;UNTIL=20261210T045959Z",
            stopOn: "2026-12-09",
        });
        render(<EventModal occurrence={occurrence} onClose={() => {}} />);

        // The cadence and the end date must share ONE element. As siblings of
        // the flex row they were blockified and each picked up the row's
        // 0.5rem gap, so the rendered line read "Every week on Wednesday
        //  until December 9, 2026" and the row looked oddly spaced. textContent
        // cannot see a gap, so assert the nesting instead.
        const repeatRow = screen.getByText(/every week on sunday/i).closest(".event-modal__meta-row");
        const until = screen.getByText(/until December 9, 2026/i);
        expect(until.parentElement).toBe(repeatRow?.querySelector(".event-modal__recurrence"));
        expect(until.parentElement).not.toBe(repeatRow);
    });

    it("keeps the date row free of the end date", () => {
        const occurrence = makeOccurrence({
            isRecurring: true,
            recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU;UNTIL=20261210T045959Z",
            stopOn: "2026-12-09",
        });
        render(<EventModal occurrence={occurrence} onClose={() => {}} />);

        // The first line answers "when is the next meeting", not "how long does
        // the series run"; mixing the two made both harder to scan.
        const timeRow = screen.getByText(/at \d{1,2}:\d{2} [AP]M/i).closest(".event-modal__meta-row");
        expect(timeRow?.textContent).not.toMatch(/until/i);
    });

    it("shows no end date for an unbounded series", () => {
        render(
            <EventModal
                occurrence={makeOccurrence({ isRecurring: true, recurrenceRule: "FREQ=WEEKLY;BYDAY=WE" })}
                onClose={() => {}}
            />,
        );
        expect(screen.queryByText(/until/i)).not.toBeInTheDocument();
    });

    it("warns that a recurring event is deleted in full", () => {
        seedSession();
        render(
            <EventModal
                occurrence={makeOccurrence({ isRecurring: true, recurrenceRule: "FREQ=WEEKLY;BYDAY=WE" })}
                onClose={() => {}}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));
        // One Discord record backs every occurrence, so deleting removes the
        // series -- the prompt has to say so.
        expect(screen.getByText(/every occurrence/i)).toBeInTheDocument();
    });

    it("surfaces a refusal instead of silently failing", async () => {
        seedSession();
        global.fetch = jest.fn(async () =>
            jsonResponse(
                {
                    error: "Only officers can remove events.",
                    reason: "missing-role",
                    member: true,
                    canCreateEvents: false,
                },
                403,
            ),
        ) as unknown as typeof fetch;

        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));
        fireEvent.click(screen.getByRole("button", { name: /yes, delete/i }));

        expect(await screen.findByRole("alert")).toHaveTextContent(/officer role/i);
    });

    it("clears a pending confirmation when a different event opens", async () => {
        seedSession();
        const { rerender } = render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: /delete event/i }));
        expect(screen.getByText(/cannot be undone/i)).toBeInTheDocument();

        // Switching events must not carry the armed confirmation across --
        // otherwise the next click would delete the newly opened event.
        rerender(<EventModal occurrence={makeOccurrence({ id: "1340000000000000002" })} onClose={() => {}} />);
        expect(screen.queryByText(/cannot be undone/i)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: /delete event/i })).toBeInTheDocument();
    });

    it("updates delete availability when the session changes", async () => {
        render(<EventModal occurrence={makeOccurrence()} onClose={() => {}} />);
        expect(screen.queryByRole("button", { name: /delete event/i })).not.toBeInTheDocument();

        seedSession();
        fireEvent(document, new CustomEvent("autoboat:session-change"));
        await waitFor(() => {
            expect(screen.getByRole("button", { name: /delete event/i })).toBeInTheDocument();
        });

        act(() => {
            clearSession();
        });
        await waitFor(() => {
            expect(screen.queryByRole("button", { name: /delete event/i })).not.toBeInTheDocument();
        });
    });
});

describe("focus trap and modal lifecycle", () => {
    afterEach(() => {
        document.body.style.overflow = "";
    });

    it("locks body overflow, traps Tab/Shift+Tab, recovers from dynamic button unmount, and restores focus on Escape", () => {
        seedSession();

        function Wrapper() {
            const [open, setOpen] = useState(false);
            return (
                <>
                    <button type="button" onClick={() => setOpen(true)}>
                        Open event
                    </button>
                    <EventModal occurrence={open ? makeOccurrence() : null} onClose={() => setOpen(false)} />
                </>
            );
        }

        render(<Wrapper />);
        const trigger = screen.getByRole("button", { name: "Open event" });
        trigger.focus();
        fireEvent.click(trigger);

        const closeBtn = screen.getByRole("button", { name: "Close" });
        const deleteBtn = screen.getByRole("button", { name: /delete event/i });

        expect(document.activeElement).toBe(closeBtn);
        expect(document.body.style.overflow).toBe("hidden");

        fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(deleteBtn);

        fireEvent.keyDown(document, { key: "Tab" });
        expect(document.activeElement).toBe(closeBtn);

        // Clicking Delete event unmounts that button while it was focused.
        deleteBtn.focus();
        fireEvent.click(deleteBtn);
        expect(screen.queryByRole("button", { name: /delete event/i })).not.toBeInTheDocument();

        // Tab/Shift+Tab should recover focus inside the modal rather than escaping.
        fireEvent.keyDown(document, { key: "Tab" });
        expect(document.activeElement).toBe(closeBtn);

        fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(screen.getByRole("button", { name: /^cancel$/i }));

        fireEvent.keyDown(document, { key: "Escape" });
        expect(document.body.style.overflow).toBe("");
        expect(document.activeElement).toBe(trigger);
    });
});
