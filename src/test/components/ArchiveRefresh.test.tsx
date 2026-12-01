import { fireEvent } from "@testing-library/dom";
import { render, screen, waitFor } from "@testing-library/react";
import ArchiveRefresh from "../../components/ArchiveRefresh";
import type { ManageSession } from "../../lib/eventManage";

/**
 * Tests for the officers-calendar "Update archive" control.
 *
 * The behavior worth pinning is the WIRING: the button must send the officer's
 * bearer token to the reconcile route, must explain a missing session instead of
 * firing an unauthenticated request, and must surface the Worker's refusal
 * (409 not seeded / 403 not an officer) rather than looking broken.
 */

const SESSION: ManageSession = {
    token: "test-token",
    name: "Turtle",
    expiresAt: Date.now() + 60_000,
};

beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
});

function signedIn() {
    localStorage.setItem("autoboat.calendar.session", JSON.stringify(SESSION));
}

function mockFetch(response: { ok: boolean; status?: number; body: unknown }) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return {
            ok: response.ok,
            status: response.status ?? (response.ok ? 200 : 400),
            json: async () => response.body,
        } as unknown as Response;
    }) as unknown as typeof fetch;
    return calls;
}

describe("ArchiveRefresh", () => {
    it("renders the control", () => {
        render(<ArchiveRefresh />);
        expect(screen.getByRole("button", { name: /update archive/i })).toBeInTheDocument();
    });

    it("does not call the Worker when nobody is signed in, and says why", async () => {
        const calls = mockFetch({ ok: true, body: {} });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/sign in/i);
        });
        expect(calls).toHaveLength(0);
    });

    it("posts to the reconcile route with the session token", async () => {
        signedIn();
        const calls = mockFetch({
            ok: true,
            body: { reconciled: true, posted: 2, edited: 0, deleted: 0, unchanged: 1, tooLarge: [], warnings: [] },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/2 posted/i);
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toContain("/manage/archive/reconcile");
        const headers = calls[0]?.init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${SESSION.token}`);
        expect(calls[0]?.init?.method).toBe("POST");
    });

    it("summarizes what changed, including unchanged events", async () => {
        signedIn();
        mockFetch({
            ok: true,
            body: { reconciled: true, posted: 1, edited: 3, deleted: 2, unchanged: 9, tooLarge: [], warnings: [] },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            const status = screen.getByRole("status");
            expect(status).toHaveTextContent("1 posted");
            expect(status).toHaveTextContent("3 edited");
            expect(status).toHaveTextContent("2 removed");
            expect(status).toHaveTextContent("9 unchanged");
        });
    });

    it("omits counts that did not happen instead of printing zeros", async () => {
        // The header row is narrow: "0 edited, 0 removed" wrapped the line onto
        // a second row for no information.
        signedIn();
        mockFetch({
            ok: true,
            body: { reconciled: true, posted: 8, edited: 0, deleted: 0, unchanged: 0, tooLarge: [], warnings: [] },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent("Archive updated: 8 posted.");
        });
        expect(screen.getByRole("status")).not.toHaveTextContent(/0 edited/);
        expect(screen.getByRole("status")).not.toHaveTextContent(/0 removed/);
    });

    it("says nothing changed when every count is zero", async () => {
        signedIn();
        mockFetch({
            ok: true,
            body: { reconciled: true, posted: 0, edited: 0, deleted: 0, unchanged: 0, tooLarge: [], warnings: [] },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/nothing to change/i);
        });
    });

    it("marks the status line as an error so it can be styled distinctly", async () => {
        signedIn();
        mockFetch({ ok: false, status: 409, body: { error: "archive channel has not been seeded" } });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveClass("calendar-archive-refresh__status--error");
        });
    });

    it("clears the error styling on the next successful run", async () => {
        signedIn();
        mockFetch({ ok: false, status: 401, body: { error: "invalid token" } });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveClass("calendar-archive-refresh__status--error");
        });
        mockFetch({
            ok: true,
            body: { reconciled: true, posted: 1, edited: 0, deleted: 0, unchanged: 0, tooLarge: [], warnings: [] },
        });
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).not.toHaveClass("calendar-archive-refresh__status--error");
        });
    });

    it("summarizes what changed, including unchanged events", async () => {
        signedIn();
        mockFetch({
            ok: true,
            body: { reconciled: true, posted: 1, edited: 3, deleted: 2, unchanged: 9, tooLarge: [], warnings: [] },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            const status = screen.getByRole("status");
            expect(status).toHaveTextContent("1 posted");
            expect(status).toHaveTextContent("3 edited");
            expect(status).toHaveTextContent("2 removed");
            expect(status).toHaveTextContent("9 unchanged");
        });
    });

    it("surfaces a refusal (archive not seeded) instead of looking broken", async () => {
        signedIn();
        mockFetch({ ok: false, status: 409, body: { error: "archive channel has not been seeded" } });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/has not been seeded/i);
        });
    });

    it("surfaces an expired session rather than retrying silently", async () => {
        signedIn();
        mockFetch({ ok: false, status: 401, body: { error: "invalid token" } });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/invalid token/i);
        });
    });

    it("mentions warnings when a run had non-fatal problems", async () => {
        // A partial run (some posts rate limited) must not read as full success.
        signedIn();
        mockFetch({
            ok: true,
            body: {
                reconciled: true,
                posted: 5,
                edited: 0,
                deleted: 0,
                unchanged: 0,
                tooLarge: [],
                warnings: ["discord returned 429", "discord returned 429"],
            },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/2 warnings/i);
        });
    });

    it("singularizes a single warning", async () => {
        signedIn();
        mockFetch({
            ok: true,
            body: {
                reconciled: true,
                posted: 1,
                edited: 0,
                deleted: 0,
                unchanged: 0,
                tooLarge: [],
                warnings: ["discord returned 429"],
            },
        });
        render(<ArchiveRefresh />);
        fireEvent.click(screen.getByRole("button", { name: /update archive/i }));
        await waitFor(() => {
            expect(screen.getByRole("status")).toHaveTextContent(/1 warning/i);
        });
        expect(screen.getByRole("status")).not.toHaveTextContent(/1 warnings/i);
    });
});
