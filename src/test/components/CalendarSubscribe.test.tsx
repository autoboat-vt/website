import { afterEach } from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CalendarSubscribe from "../../components/CalendarSubscribe";
import { EVENTS_ICS_URL, webcalUrl } from "../../lib/discord";

/**
 * Tests for the calendar "Subscribe" control. Verifies the panel is closed
 * by default, that each calendar provider gets the right URL, and that the
 * copy button works with and without the async Clipboard API.
 */

const realClipboard = navigator.clipboard;

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    Object.defineProperty(navigator, "clipboard", {
        value: realClipboard,
        configurable: true,
        writable: true,
    });
});

function setClipboard(value: unknown) {
    Object.defineProperty(navigator, "clipboard", { value, configurable: true, writable: true });
}

describe("CalendarSubscribe", () => {
    it("hides the provider links until the toggle is clicked", () => {
        render(<CalendarSubscribe />);
        expect(screen.getByRole("button", { name: /Subscribe/i })).toHaveAttribute("aria-expanded", "false");
        expect(screen.queryByText(/Add the AutoBoat calendar/i)).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        expect(screen.getByRole("button", { name: /Subscribe/i })).toHaveAttribute("aria-expanded", "true");
        expect(screen.getByText(/Add the AutoBoat calendar/i)).toBeInTheDocument();
    });

    it("collapses the panel when the toggle is clicked again", () => {
        render(<CalendarSubscribe />);
        const toggle = screen.getByRole("button", { name: /Subscribe/i });
        fireEvent.click(toggle);
        expect(screen.getByText(/Add the AutoBoat calendar/i)).toBeInTheDocument();
        fireEvent.click(toggle);
        expect(screen.queryByText(/Add the AutoBoat calendar/i)).not.toBeInTheDocument();
    });

    it("links the OS-calendar button to the webcals:// URL", () => {
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        expect(screen.getByTestId("subscribe-webcal")).toHaveAttribute("href", webcalUrl());
        expect(webcalUrl().startsWith("webcals://")).toBe(true);
    });

    it("offers the raw .ics feed as a direct download", () => {
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        const download = screen.getByRole("link", { name: /Download .ics/i });
        expect(download).toHaveAttribute("href", EVENTS_ICS_URL);
        expect(download).toHaveAttribute("download", "autoboat.ics");
    });

    it("shows the feed URL so it can be copied by hand", () => {
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();
    });

    it("copies the feed URL via the async Clipboard API", async () => {
        const writeText = jest.fn(() => Promise.resolve());
        setClipboard({ writeText });
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));

        fireEvent.click(screen.getByRole("button", { name: "Copy feed URL" }));
        await waitFor(() => expect(screen.getByText("Copied")).toBeInTheDocument());
        expect(writeText).toHaveBeenCalledWith(EVENTS_ICS_URL);
    });

    it("falls back to execCommand when the Clipboard API is unavailable", async () => {
        // Insecure origins and jsdom have no navigator.clipboard.
        setClipboard(undefined);
        const execCommand = jest.fn(() => true);
        Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true, writable: true });

        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        fireEvent.click(screen.getByRole("button", { name: "Copy feed URL" }));

        // Both assertions must wait: the click handler is async, so the
        // "Copied" state flushes on a later microtask than execCommand runs.
        await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
        await waitFor(() => expect(screen.getByText("Copied")).toBeInTheDocument());
    });

    it("does not show Copied when execCommand returns false", async () => {
        setClipboard(undefined);
        const execCommand = jest.fn(() => false);
        Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true, writable: true });

        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        fireEvent.click(screen.getByRole("button", { name: "Copy feed URL" }));

        await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
        expect(screen.queryByText("Copied")).not.toBeInTheDocument();
        expect(document.querySelector("textarea")).toBeNull();
    });

    it("stays usable when the clipboard write is rejected", async () => {
        const writeText = jest.fn(() => Promise.reject(new Error("denied")));
        setClipboard({ writeText });
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        fireEvent.click(screen.getByRole("button", { name: "Copy feed URL" }));

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        // No "Copied" confirmation, and the panel is still rendered.
        expect(screen.queryByText("Copied")).not.toBeInTheDocument();
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();
    });

    it("appends the selected channels to every advertised URL", () => {
        render(<CalendarSubscribe selectedChannels={new Set(["111", "222"])} />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));

        // The always-visible channels ride along so the feed matches the grid.
        const url = screen.getByRole("link", { name: /Download .ics/i }).getAttribute("href") ?? "";
        expect(url).toContain("channels=");
        expect(url).toContain("111");
        expect(url).toContain("222");
        expect(url).toContain("1550594275580837921");
        expect(screen.getByText(url)).toBeInTheDocument();
        expect(screen.getByTestId("subscribe-webcal")).toHaveAttribute("href", `webcals://${url.slice(8)}`);
    });

    it("explains that the subscription is narrowed to subteams", () => {
        render(<CalendarSubscribe selectedChannels={new Set(["111"])} />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        // Anchored on the live region rather than the exact sentence: this copy
        // has already been reworded once, and a free-text assertion silently
        // rots every time it changes. Assert the meaning instead.
        const note = screen.getByRole("status");
        expect(note).toHaveTextContent(/subteams/i);
        expect(note).toHaveTextContent(/Filter/i);
    });

    it("omits the filtered note when nothing is filtered", () => {
        render(<CalendarSubscribe selectedChannels={null} />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();
    });

    it("does not send the channel-less sentinel to the Worker", () => {
        // The Worker matches real channel ids; the "Other" bucket has none, so
        // sending its key would filter every event away.
        render(<CalendarSubscribe selectedChannels={new Set(["__other__", "111"])} />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        const url = screen.getByRole("link", { name: /Download .ics/i }).getAttribute("href") ?? "";
        expect(url).toContain("111");
        expect(url).not.toContain("__other__");
    });

    it("keeps the always-visible channels in a filtered subscription", () => {
        // Member events must survive a subteam filter, matching the grid.
        render(<CalendarSubscribe selectedChannels={new Set(["111"])} />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        const url = screen.getByRole("link", { name: /Download .ics/i }).getAttribute("href") ?? "";
        expect(url).toContain("1550594275580837921");
    });

    it("closes when the other header dropdown opens", () => {
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();

        fireEvent(document, new CustomEvent("autoboat:calendar-dropdown-open", { detail: "calendar-filter" }));
        expect(screen.queryByText(EVENTS_ICS_URL)).not.toBeInTheDocument();
    });

    it("closes on Escape and returns focus to the Subscribe toggle button", () => {
        render(<CalendarSubscribe />);
        const toggle = screen.getByRole("button", { name: /Subscribe/i });
        fireEvent.click(toggle);
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();

        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByText(EVENTS_ICS_URL)).not.toBeInTheDocument();
        expect(document.activeElement).toBe(toggle);
    });

    it("closes on outside pointerdown while staying open on inside pointerdown", () => {
        render(<CalendarSubscribe />);
        fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));

        const urlCode = screen.getByText(EVENTS_ICS_URL);
        fireEvent.pointerDown(urlCode);
        expect(screen.getByText(EVENTS_ICS_URL)).toBeInTheDocument();

        fireEvent.pointerDown(document.body);
        expect(screen.queryByText(EVENTS_ICS_URL)).not.toBeInTheDocument();
    });
});
