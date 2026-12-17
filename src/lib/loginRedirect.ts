/**
 * The half of the OAuth flow that runs in the browser after Discord redirects
 * back.
 *
 * WHY THIS IS SHARED. Two pages can now complete a login: the calendar and the
 * gallery. Each has its own redirect URI registered (a single URI cannot serve
 * both without stranding the user on the other page), so both pages receive
 * `?code=...&state=...` and both must exchange it. That exchange involves a
 * single-use code, a history rewrite, and three distinct failure shapes -- all
 * things that must not be implemented twice, because the two copies would drift
 * and one of them would end up replaying a spent code.
 *
 * WHAT THIS DOES NOT DO: decide what to render. It returns the outcome and the
 * caller shows it in its own UI, which is why this returns data instead of
 * setting state.
 */

import { completeLogin, ManageError, type ManageSession } from "./eventManage";

/** What happened when a `?code=` redirect was processed. */
export type LoginCompletion =
    | { kind: "none" }
    | { kind: "success"; session: ManageSession }
    /** A permission refusal, with the remedy already worded. */
    | { kind: "denied"; error: ManageError }
    | { kind: "failed"; message: string };

const inFlightByCode = new Map<string, Promise<LoginCompletion>>();
const inFlightByPath = new Map<string, Promise<LoginCompletion>>();

/**
 * Read `?code=`/`?state=` from the current URL and, if present, complete the
 * login.
 *
 * The query string is cleared BEFORE the exchange, and unconditionally. The
 * authorization code is single-use and short-lived, so leaving it in the address
 * bar invites a refresh to replay a spent code -- which fails with a confusing
 * message that looks like the login itself is broken. Clearing first also
 * means the URL is already clean if the exchange throws.
 *
 * Concurrent calls for the same `code` (or a React StrictMode remount on the
 * same pathname while the exchange is still in flight after `replaceState`
 * stripped `?code=`) share one in-flight promise so the single-use code is
 * never dropped or exchanged twice.
 *
 * `search`/`pathname`/`history` are read from `globalThis.location`, or passed
 * in for tests (jsdom's `location` cannot be assigned).
 */
export async function completeLoginFromUrl(
    location: { search: string; pathname: string; hash: string } = globalThis.location,
    replaceState: (url: string) => void = (url) => globalThis.history.replaceState({}, "", url),
): Promise<LoginCompletion> {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    const state = params.get("state");

    // `error` is Discord's own refusal (e.g. the user clicked "Cancel" on the
    // consent screen). Handling it here means the caller shows a message rather
    // than silently doing nothing.
    const discordError = params.get("error");

    if (!code || !state) {
        if (discordError) {
            params.delete("error");
            params.delete("error_description");
            params.delete("state");
            replaceState(`${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`);
            return { kind: "failed", message: "Discord sign-in was cancelled." };
        }
        const active = inFlightByPath.get(location.pathname);
        if (active) return active;
        return { kind: "none" };
    }

    const existing = inFlightByCode.get(code);
    if (existing) return existing;

    // Clear the code from the address bar immediately -- see the note above.
    params.delete("code");
    params.delete("state");
    params.delete("iss");
    replaceState(`${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`);

    const pathKey = location.pathname;
    const promise: Promise<LoginCompletion> = completeLogin(code, state)
        .then(
            (session): LoginCompletion => ({ kind: "success", session }),
            (err: unknown): LoginCompletion => {
                if (err instanceof ManageError && err.remedy !== null) {
                    // A refusal is an EXPLAINED state (wrong account, or no officer
                    // role), not a terse error line, so it is reported separately and
                    // the caller renders it with its remedy.
                    return { kind: "denied", error: err };
                }
                return {
                    kind: "failed",
                    message: err instanceof ManageError ? err.message : "Login failed. Please try again.",
                };
            },
        )
        .finally(() => {
            if (inFlightByCode.get(code) === promise) inFlightByCode.delete(code);
            if (inFlightByPath.get(pathKey) === promise) inFlightByPath.delete(pathKey);
        });

    inFlightByCode.set(code, promise);
    inFlightByPath.set(pathKey, promise);
    return promise;
}
