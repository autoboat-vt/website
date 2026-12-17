import { Menu, Moon, Sun, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink } from "react-router-dom";
import { useTheme } from "../hooks/useTheme";

interface NavLinkItem {
    to: string;
    label: string;
    end?: boolean;
}

const NAV_LINKS: NavLinkItem[] = [
    { to: "/", label: "About", end: true },
    { to: "/ourteam", label: "Meet the Team" },
    { to: "/fleet", label: "Our Fleet" },
    { to: "/sponsors", label: "Sponsors" },
    // Other Pages is the entry point to the feature pages that don't get their
    // own nav slot (/live, /calendar, /gallery). Those routes still exist and
    // are reachable directly by URL -- this link is just how people find them.
    { to: "/other-pages", label: "Other Pages" },
];

export default function Header() {
    const [open, setOpen] = useState(false);
    const [animating, setAnimating] = useState(false);
    const [isMobile, setIsMobile] = useState(() =>
        typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 499px)").matches : false,
    );
    const { theme, toggleTheme } = useTheme();
    const navRef = useRef<HTMLElement | null>(null);
    const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
    const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearAnimTimer = useCallback(() => {
        if (animTimerRef.current !== null) {
            clearTimeout(animTimerRef.current);
            animTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        return () => clearAnimTimer();
    }, [clearAnimTimer]);

    useEffect(() => {
        if (typeof window.matchMedia !== "function") return;
        const mq = window.matchMedia("(max-width: 499px)");
        const onChange = () => setIsMobile(mq.matches);
        mq.addEventListener("change", onChange);
        return () => mq.removeEventListener("change", onChange);
    }, []);

    // Close immediately on explicit dismissals (Escape, outside click, NavLink click,
    // or resizing above the mobile breakpoint) without blocking on the 300ms toggle lock.
    const closeMenu = useCallback(() => {
        clearAnimTimer();
        setAnimating(false);
        setOpen(false);
    }, [clearAnimTimer]);

    const toggleMenu = () => {
        if (animating) return;
        clearAnimTimer();
        setAnimating(true);
        setOpen((prev) => !prev);
        animTimerRef.current = setTimeout(() => {
            animTimerRef.current = null;
            setAnimating(false);
        }, 300);
    };

    useEffect(() => {
        if (!isMobile && open) {
            closeMenu();
        }
    }, [isMobile, open, closeMenu]);

    useEffect(() => {
        if (!open) return;

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            closeMenu();
            toggleBtnRef.current?.focus();
        };

        const onPointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Node && navRef.current?.contains(target)) return;
            closeMenu();
        };

        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("pointerdown", onPointerDown);
        };
    }, [open, closeMenu]);

    useEffect(() => {
        document.body.style.overflow = open ? "hidden" : "";
        return () => {
            document.body.style.overflow = "";
        };
    }, [open]);

    return (
        <header>
            <nav
                ref={navRef}
                className={`nav relative grid h-(--nav-height) grid-cols-[48px_1fr_auto] items-center bg-transparent px-4 min-[1200px]:grid-cols-[200px_1fr_200px]${open ? " nav--open" : ""}`}
                id="site-nav"
            >
                <div className="nav__brand flex min-w-0 items-center justify-self-start gap-2">
                    <Link
                        to="/"
                        aria-label="AutoBoat Home"
                        className="nav__logo inline-block h-8 w-8"
                        onClick={closeMenu}
                    >
                        <img
                            className="block h-8 w-8 rounded-md bg-white object-contain p-0.5"
                            src="/images/favicon.ico"
                            alt=""
                            aria-hidden="true"
                            width="32"
                            height="32"
                            loading="eager"
                            fetchPriority="high"
                            decoding="sync"
                        />
                    </Link>
                    <Link
                        to="/"
                        onClick={closeMenu}
                        className="hidden whitespace-nowrap font-heading font-bold text-fontcolor no-underline min-[1200px]:inline"
                    >
                        AutoBoat
                    </Link>
                </div>

                <div
                    className="nav__links flex items-center justify-self-center gap-6 whitespace-nowrap max-[1099px]:gap-5 max-[999px]:gap-4 max-[799px]:gap-3 max-[599px]:gap-2 max-[499px]:gap-1.5"
                    id="site-links"
                    aria-hidden={isMobile && !open ? true : undefined}
                >
                    {NAV_LINKS.map((link) => (
                        <NavLink
                            key={link.to}
                            to={link.to}
                            end={link.end}
                            tabIndex={isMobile && !open ? -1 : undefined}
                            className={({ isActive }) =>
                                `nav__link rounded-lg px-4 py-2 font-heading font-bold no-underline transition-[background-color,color] duration-200 ease-out max-[1099px]:px-3 max-[1099px]:py-1.5 max-[999px]:px-2.5 max-[999px]:py-1.5 max-[799px]:px-2 max-[799px]:py-1 max-[799px]:text-sm max-[599px]:px-1 max-[599px]:py-1 max-[599px]:text-xs max-[499px]:px-1 max-[499px]:py-0.5${
                                    isActive
                                        ? " is-active bg-accent text-white hover:bg-accent hover:text-white"
                                        : " text-fontcolor hover:bg-black/5 dark:hover:bg-white/10"
                                }`
                            }
                            onClick={closeMenu}
                        >
                            {link.label}
                        </NavLink>
                    ))}
                </div>

                <div className="nav__actions flex items-center justify-self-end gap-2">
                    <button
                        className="nav__theme-toggle inline-flex h-9 w-9 items-center justify-center rounded-lg border-none bg-transparent text-fontcolor transition-colors duration-150 hover:bg-black/5 hover:text-hovercolor focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current dark:hover:bg-white/10"
                        type="button"
                        aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                        title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                        onClick={toggleTheme}
                    >
                        {theme === "dark" ? (
                            <Sun size={20} strokeWidth={2.25} aria-hidden="true" />
                        ) : (
                            <Moon size={20} strokeWidth={2.25} aria-hidden="true" />
                        )}
                    </button>

                    <button
                        ref={toggleBtnRef}
                        className={`nav__toggle hidden rounded-lg border-none px-1 leading-none transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current max-[499px]:flex max-[499px]:items-center max-[499px]:gap-1.5${
                            open ? " bg-accent text-white" : " bg-transparent text-fontcolor hover:text-hovercolor"
                        }`}
                        type="button"
                        aria-label="Toggle menu"
                        aria-controls="site-links"
                        aria-expanded={open}
                        onClick={toggleMenu}
                    >
                        <span className="nav__icon block h-7 w-7" aria-hidden="true">
                            {open ? <X size={28} strokeWidth={2.5} /> : <Menu size={28} strokeWidth={2.5} />}
                        </span>
                    </button>
                </div>
            </nav>
        </header>
    );
}
