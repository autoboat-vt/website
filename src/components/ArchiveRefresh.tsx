import { AlertCircle, Check, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { loadSession, ManageError, type ManageSession, reconcileArchive } from "../lib/eventManage";

/**
 * "Update archive" control for the officers calendar.
 *
 * The Worker reconciles the Discord archive channel with Discord's live event
 * list on a 15-minute cron. This button runs the same reconcile on demand, which
 * matters for two cases the cron cannot serve well: an officer who just changed
 * something and does not want to wait, and a first setup where the channel needs
 * catching up interactively.
 *
 * Rendered for EVERYONE, like `EventCreator`, and for the same reason: the
 * browser cannot evaluate Discord roles, so hiding it would leave an officer
 * with no way to discover it. The Worker rejects a caller without the
 * `canCreateEvents` claim, and that refusal is surfaced rather than swallowed.
 *
 * WARNING: The button does not require the archive to be seeded -- the Worker
 * answers 409 with a message saying so, which is the useful thing to show an
 * officer who is mid-setup. Nothing is written in that state.
 */
export default function ArchiveRefresh() {
    // Same accessor as EventCreator, so both controls agree about who is
    // signed in without a second source of truth.
    const [session, setSession] = useState<ManageSession | null>(() => loadSession());
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    // The calendar page can finish a login in another control, so re-read when
    // the tab regains focus rather than only on mount.
    useEffect(() => {
        const refresh = () => setSession(loadSession());
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, []);

    const run = useCallback(async () => {
        const current = session ?? loadSession();
        setSession(current);
        if (!current) {
            setError("Sign in with the Add event control first -- updating the archive needs an officer session.");
            return;
        }
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
            const result = await reconcileArchive(current);
            // Only report what actually happened: "0 edited, 0 removed" is
            // noise that pushed this line onto a second row in the header.
            const parts: string[] = [];
            if (result.posted > 0) parts.push(`${result.posted} posted`);
            if (result.edited > 0) parts.push(`${result.edited} edited`);
            if (result.deleted > 0) parts.push(`${result.deleted} removed`);
            if (result.unchanged > 0) parts.push(`${result.unchanged} unchanged`);
            const summary = parts.length > 0 ? parts.join(", ") : "nothing to change";
            const warningCount = result.warnings.length;
            const warningLabel = warningCount === 1 ? "1 warning" : `${warningCount} warnings`;
            setMessage(
                warningCount > 0
                    ? `Archive updated: ${summary}. ${warningLabel} -- see the Worker log.`
                    : `Archive updated: ${summary}.`,
            );
        } catch (err) {
            // A 401 or 403 is not a generic failure: it means the session is
            // stale or the officer role was lost, and the wording has to say so
            // or the button looks broken.
            if (err instanceof ManageError) {
                setError(err.message);
            } else {
                setError("Could not update the archive. Check your connection and try again.");
            }
        } finally {
            setBusy(false);
        }
    }, [session]);

    return (
        <div className="calendar-archive-refresh">
            <button
                type="button"
                className="btn btn--sm gap-1.5"
                onClick={run}
                disabled={busy}
                aria-busy={busy}
                title="Reconcile the Discord archive channel with Discord now, instead of waiting for the 15-minute sync."
            >
                {busy ? (
                    <Loader2 size={14} className="calendar-archive-refresh__spin" aria-hidden="true" />
                ) : error ? (
                    <AlertCircle size={14} aria-hidden="true" />
                ) : message ? (
                    <Check size={14} aria-hidden="true" />
                ) : (
                    <RefreshCw size={14} aria-hidden="true" />
                )}
                {busy ? "Updating" : "Update archive"}
            </button>
            {/* Announced politely so a screen reader hears the outcome without
                stealing focus from the button. The class is nested under the
                wrapper on purpose -- see the CSS note. */}
            <p
                role="status"
                aria-live="polite"
                className={`calendar-archive-refresh__status${
                    error ? " calendar-archive-refresh__status--error" : ""
                }`}
            >
                {error ?? message ?? ""}
            </p>
        </div>
    );
}
