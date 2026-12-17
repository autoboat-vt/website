import { CalendarPlus, Check, ChevronDown, Copy, Link as LinkIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { FaCalendar } from "react-icons/fa6";
import { EVENTS_ICS_URL, OFFICERS_ICS_URL, toWebcal, withChannelFilter } from "../lib/discord";
import type { ChannelSelection } from "../lib/eventChannels";
import { workerChannelIds } from "../lib/eventChannels";
import { announceDropdownOpen, useCloseOnOtherDropdownOpen } from "./calendarDropdown";

/**
 * "Subscribe" affordance for the calendar page.
 *
 * The events come from Discord, but there's no way to add a Discord
 * scheduled-events list to a personal calendar. The Worker publishes the same
 * events as an iCalendar feed (`GET /calendar.ics`), and this panel offers
 * the two ways to consume it:
 *
 *  - `webcals://` -> hands the URL to the OS calendar app (Apple Calendar,
 *                    Outlook desktop). This is a true *subscription*: the app
 *                    re-fetches the feed on its own schedule.
 *  - Copy / download the feed URL, for every other client (Google Calendar,
 *                    Thunderbird, Fastmail, Proton, ...) that takes a URL.
 *
 * There is deliberately no Google or Outlook deep link: Google's
 * `calendar/render?cid=` handler is broken for external feeds (Google support
 * confirmed users must add via Settings > Add calendar > From URL instead),
 * and Outlook's addfromweb endpoint is similarly unreliable. Users of those
 * apps paste the feed URL from the row below instead.
 */

/** The single provider card: the OS calendar handler. */
interface Provider {
    key: string;
    href: string;
    label: string;
    hint: string;
    icon: React.ComponentType<{ size?: number }>;
    testId?: string;
}

export interface CalendarSubscribeProps {
    /**
     * Which feed to advertise. The officer variant appears on the
     * `/calendar/officers` page and points at the officer feed, which includes
     * events the public feed hides. It is the same component so the two panels
     * cannot drift.
     */
    variant?: "public" | "officer";
    /**
     * The calendar's current channel selection, so a subscription can be
     * narrowed to the same groups the month grid is showing. EMPTY MEANS "ALL
     * EVENTS" and produces the unfiltered feed URL unchanged.
     *
     * Optional because the panel is rendered on its own in tests; omitting it
     * behaves exactly like an empty selection.
     */
    selectedChannels?: ChannelSelection;
}

export default function CalendarSubscribe({ variant = "public", selectedChannels }: CalendarSubscribeProps) {
    const isOfficer = variant === "officer";
    const baseIcsUrl = isOfficer ? OFFICERS_ICS_URL : EVENTS_ICS_URL;
    // Only real Discord channel ids are sent: the "Other" bucket holding
    // channel-less events has no id the Worker could match, so it contributes
    // nothing to the query (see `workerChannelIds`).
    const channelIds = workerChannelIds(selectedChannels ?? null);
    // The URLs actually advertised. Both are derived from the same filtered
    // feed so the webcal button, the copy row, and the download link can never
    // point at different event sets.
    const icsUrl = withChannelFilter(baseIcsUrl, channelIds);
    const [open, setOpen] = useState(false);
    const [copied, setCopied] = useState(false);
    const panelId = useId();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const close = useCallback(() => setOpen(false), []);
    useCloseOnOtherDropdownOpen("calendar-subscribe", close);

    useEffect(() => {
        if (!open) return;

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            close();
            toggleBtnRef.current?.focus();
        };

        const onPointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Node && rootRef.current?.contains(target)) return;
            close();
        };

        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("pointerdown", onPointerDown);
        };
    }, [open, close]);

    useEffect(() => {
        return () => {
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        };
    }, []);

    /**
     * Copy the feed URL to the clipboard. Returns whether the copy succeeded
     * so the caller can decide whether to show the "Copied" confirmation.
     */
    const copyFeedUrl = async (): Promise<boolean> => {
        try {
            // navigator.clipboard is undefined on insecure origins (http://)
            // and in jsdom; fall back to a hidden textarea + execCommand so
            // the button still works in those environments.
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(icsUrl);
                return true;
            }
            const textarea = document.createElement("textarea");
            textarea.value = icsUrl;
            textarea.setAttribute("readonly", "");
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            try {
                textarea.select();
                const ok = document.execCommand("copy");
                return Boolean(ok);
            } finally {
                document.body.removeChild(textarea);
            }
        } catch {
            // Clipboard permission denied. Callers fall back to showing the
            // URL for manual copying rather than surfacing an error.
            return false;
        }
    };

    const flashCopied = () => {
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    };

    const handleCopy = async () => {
        if (await copyFeedUrl()) flashCopied();
    };

    const providers: Provider[] = [
        {
            key: "webcal",
            href: toWebcal(icsUrl),
            label: "Open in your calendar app",
            hint: "Outlook, Thunderbird, Apple Calendar, etc.",
            icon: FaCalendar,
            testId: "subscribe-webcal",
        },
    ];

    return (
        <div ref={rootRef} className={`calendar-subscribe${open ? " calendar-subscribe--open" : ""}`}>
            <button
                ref={toggleBtnRef}
                type="button"
                className="btn btn--sm calendar-subscribe__toggle"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() =>
                    setOpen((wasOpen) => {
                        if (!wasOpen) announceDropdownOpen("calendar-subscribe");
                        return !wasOpen;
                    })
                }
            >
                <CalendarPlus size={16} aria-hidden="true" />
                Subscribe
                <ChevronDown size={15} className="calendar-subscribe__chevron" aria-hidden="true" />
            </button>

            {open && (
                <div className="calendar-subscribe__panel" id={panelId}>
                    <div className="calendar-subscribe__header">
                        <h3 className="calendar-subscribe__title">
                            {isOfficer ? "Subscribe to the officers calendar" : "Subscribe to this calendar"}
                        </h3>
                        <p className="calendar-subscribe__intro">
                            {isOfficer
                                ? "Includes officer-only events, which the public calendar leaves out. Anyone with this link can read it, so keep it inside the team."
                                : "Add the AutoBoat calendar to your own calendar app. It updates automatically as events change in Discord."}
                        </p>
                        {channelIds.length > 0 && (
                            <p className="calendar-subscribe__intro" role="status">
                                This subscription only includes events from the subteams you selected in the Filter
                                panel.
                            </p>
                        )}
                    </div>

                    <div className="calendar-subscribe__providers">
                        {providers.map((p) => {
                            const Icon = p.icon;
                            return (
                                <a
                                    key={p.key}
                                    className="calendar-subscribe__provider"
                                    href={p.href}
                                    data-testid={p.testId}
                                >
                                    <span className="calendar-subscribe__provider-icon" aria-hidden="true">
                                        <Icon size={17} />
                                    </span>
                                    <span className="calendar-subscribe__provider-text">
                                        <span className="calendar-subscribe__provider-label">{p.label}</span>
                                        <span className="calendar-subscribe__provider-hint">{p.hint}</span>
                                    </span>
                                </a>
                            );
                        })}
                    </div>

                    <div className="calendar-subscribe__divider">
                        <span>or add it by URL</span>
                    </div>

                    <div className="calendar-subscribe__url-row">
                        <LinkIcon size={14} aria-hidden="true" className="calendar-subscribe__url-icon" />
                        <code className="calendar-subscribe__url">{icsUrl}</code>
                        <button
                            type="button"
                            className="calendar-subscribe__copy"
                            onClick={handleCopy}
                            aria-label={copied ? "Feed URL copied" : "Copy feed URL"}
                        >
                            {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                            <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
                        </button>
                    </div>

                    <div className="calendar-subscribe__footer">
                        <a
                            className="calendar-subscribe__download"
                            href={icsUrl}
                            download={isOfficer ? "autoboat-officers.ics" : "autoboat.ics"}
                        >
                            Download .ics
                        </a>
                        <p className="calendar-subscribe__hint">
                            In Google Calendar, Thunderbird, or another app, choose "Add calendar from URL" (Google:
                            Settings &gt; Add calendar &gt; From URL) and paste this link.
                        </p>
                    </div>
                </div>
            )}
        </div>
    );
}
