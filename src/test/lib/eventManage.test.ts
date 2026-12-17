/**
 * @jest-environment jsdom
 *
 * Unit tests for the officer event management client (`src/lib/eventManage.ts`).
 */

import {
    beginLogin,
    clearSession,
    completeLogin,
    createEvent,
    deleteEvent,
    loadSession,
    MANAGE_URL,
    ManageError,
    type ManageSession,
    reconcileArchive,
} from "../../lib/eventManage";

const SESSION: ManageSession = {
    token: "officer-token",
    name: "Officer Ada",
    expiresAt: Date.now() + 60 * 60 * 1000,
};

const realFetch = global.fetch;

function mockResponse(body: unknown, status = 200): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    } as Response;
}

function mockInvalidJsonResponse(status = 200): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
            throw new SyntaxError("Unexpected token <");
        },
    } as unknown as Response;
}

function mockHangingFetch(): jest.Mock {
    const fn = jest.fn().mockImplementation((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
    });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
}

describe("eventManage", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        global.fetch = realFetch;
        localStorage.clear();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe("beginLogin", () => {
        it("navigates to the Worker-supplied Discord authorize URL", async () => {
            global.fetch = jest
                .fn()
                .mockResolvedValue(
                    mockResponse({ url: "https://discord.com/oauth2/authorize?client_id=1" }),
                ) as unknown as typeof fetch;
            const navigate = jest.fn();

            await beginLogin(navigate, "/gallery/");

            expect(global.fetch).toHaveBeenCalledWith(
                `${MANAGE_URL}/auth/url?return=%2Fgallery%2F`,
                expect.objectContaining({ cache: "no-store" }),
            );
            expect(navigate).toHaveBeenCalledWith("https://discord.com/oauth2/authorize?client_id=1");
        });

        it("throws a 502 ManageError when a 2xx response is not JSON", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockInvalidJsonResponse(200)) as unknown as typeof fetch;

            const err = await beginLogin(jest.fn()).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
        });

        it("throws a 502 ManageError when a 2xx JSON body contains an error string", async () => {
            global.fetch = jest
                .fn()
                .mockResolvedValue(mockResponse({ error: "Upstream proxy error" }, 200)) as unknown as typeof fetch;

            const err = await beginLogin(jest.fn()).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
            expect((err as ManageError).message).toBe("Upstream proxy error");
        });

        it("throws a 504 ManageError when the request times out", async () => {
            jest.useFakeTimers();
            mockHangingFetch();

            const pending = beginLogin(jest.fn());
            const assertion = pending.catch((e: unknown) => e);
            jest.advanceTimersByTime(8_000);
            const err = await assertion;

            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(504);
            expect((err as ManageError).message).toMatch(/timed out/i);
        });
    });

    describe("completeLogin", () => {
        it("persists the session and defaults returnPath to /calendar/", async () => {
            global.fetch = jest
                .fn()
                .mockResolvedValue(
                    mockResponse({ token: "t1", name: "Ada", expiresIn: 3600 }),
                ) as unknown as typeof fetch;

            const session = await completeLogin("code-1", "state-1");

            expect(session.token).toBe("t1");
            expect(session.name).toBe("Ada");
            expect(session.returnPath).toBe("/calendar/");
            expect(loadSession()?.token).toBe("t1");

            clearSession();
            expect(loadSession()).toBeNull();
        });

        it("throws a 502 ManageError on non-JSON 2xx response", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockInvalidJsonResponse(200)) as unknown as typeof fetch;

            const err = await completeLogin("code", "state").catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
        });

        it("throws a 502 ManageError on 2xx JSON error payload", async () => {
            global.fetch = jest
                .fn()
                .mockResolvedValue(mockResponse({ error: "Gateway rejected JSON" }, 200)) as unknown as typeof fetch;

            const err = await completeLogin("code", "state").catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
            expect((err as ManageError).message).toBe("Gateway rejected JSON");
        });

        it("throws a 502 ManageError when required login fields are missing", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockResponse({ token: "t1" })) as unknown as typeof fetch;

            const err = await completeLogin("code", "state").catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
        });

        it("throws a 504 ManageError on timeout", async () => {
            jest.useFakeTimers();
            mockHangingFetch();

            const pending = completeLogin("code", "state");
            const assertion = pending.catch((e: unknown) => e);
            jest.advanceTimersByTime(8_000);
            const err = await assertion;

            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(504);
        });
    });

    describe("createEvent", () => {
        const input = { name: "Build Session", start: "2026-11-05T19:00:00.000Z", location: "Lab" };

        it("returns the created event payload on success", async () => {
            const created = {
                event: { id: "1340000000000000001", name: "Build Session", start: input.start, audience: "public" },
                officerOnly: false,
            };
            global.fetch = jest.fn().mockResolvedValue(mockResponse(created)) as unknown as typeof fetch;

            await expect(createEvent(SESSION, input)).resolves.toEqual(created);
        });

        it("throws a 502 ManageError on non-JSON 2xx response", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockInvalidJsonResponse(200)) as unknown as typeof fetch;

            const err = await createEvent(SESSION, input).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(502);
        });

        it("throws a 502 ManageError on null or 2xx error body", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockResponse(null, 200)) as unknown as typeof fetch;

            const nullErr = await createEvent(SESSION, input).catch((e: unknown) => e);
            expect(nullErr).toBeInstanceOf(ManageError);
            expect((nullErr as ManageError).status).toBe(502);

            global.fetch = jest
                .fn()
                .mockResolvedValue(mockResponse({ error: "Malformed proxy body" }, 200)) as unknown as typeof fetch;

            const bodyErr = await createEvent(SESSION, input).catch((e: unknown) => e);
            expect(bodyErr).toBeInstanceOf(ManageError);
            expect((bodyErr as ManageError).status).toBe(502);
            expect((bodyErr as ManageError).message).toBe("Malformed proxy body");
        });

        it("throws a 504 ManageError on timeout", async () => {
            jest.useFakeTimers();
            mockHangingFetch();

            const pending = createEvent(SESSION, input);
            const assertion = pending.catch((e: unknown) => e);
            jest.advanceTimersByTime(8_000);
            const err = await assertion;

            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(504);
        });
    });

    describe("deleteEvent", () => {
        it("rejects malformed event ids locally without calling fetch", async () => {
            const fn = jest.fn();
            global.fetch = fn as unknown as typeof fetch;

            const err = await deleteEvent(SESSION, "not-a-snowflake").catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(400);
            expect(fn).not.toHaveBeenCalled();
        });

        it("throws a 504 ManageError on timeout", async () => {
            jest.useFakeTimers();
            mockHangingFetch();

            const pending = deleteEvent(SESSION, "1340000000000000001");
            const assertion = pending.catch((e: unknown) => e);
            jest.advanceTimersByTime(8_000);
            const err = await assertion;

            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(504);
        });
    });

    describe("reconcileArchive", () => {
        it("returns the reconcile summary when reconciled is true", async () => {
            const result = {
                reconciled: true as const,
                posted: 1,
                edited: 0,
                deleted: 0,
                unchanged: 4,
                tooLarge: [],
                warnings: [],
            };
            global.fetch = jest.fn().mockResolvedValue(mockResponse(result)) as unknown as typeof fetch;

            await expect(reconcileArchive(SESSION)).resolves.toEqual(result);
        });

        it("throws a 502 ManageError on non-JSON 2xx response or missing reconciled flag", async () => {
            global.fetch = jest.fn().mockResolvedValue(mockInvalidJsonResponse(200)) as unknown as typeof fetch;

            const invalidErr = await reconcileArchive(SESSION).catch((e: unknown) => e);
            expect(invalidErr).toBeInstanceOf(ManageError);
            expect((invalidErr as ManageError).status).toBe(502);

            global.fetch = jest
                .fn()
                .mockResolvedValue(mockResponse({ reconciled: false }, 200)) as unknown as typeof fetch;

            const flagErr = await reconcileArchive(SESSION).catch((e: unknown) => e);
            expect(flagErr).toBeInstanceOf(ManageError);
            expect((flagErr as ManageError).status).toBe(502);
        });

        it("throws a 504 ManageError on timeout", async () => {
            jest.useFakeTimers();
            mockHangingFetch();

            const pending = reconcileArchive(SESSION);
            const assertion = pending.catch((e: unknown) => e);
            jest.advanceTimersByTime(8_000);
            const err = await assertion;

            expect(err).toBeInstanceOf(ManageError);
            expect((err as ManageError).status).toBe(504);
        });
    });
});
