import { type RefObject, useEffect, useRef } from "react";

export interface UseDialogFocusTrapOptions {
    active: boolean;
    containerRef: RefObject<HTMLElement | null>;
    onEscape: () => void;
    initialFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR = [
    "a[href]",
    "area[href]",
    "button:not(:disabled)",
    "input:not(:disabled):not([type='hidden'])",
    "select:not(:disabled)",
    "textarea:not(:disabled)",
    "iframe",
    "object",
    "embed",
    "[contenteditable='true']",
    "[contenteditable='']",
    "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isElementVisible(el: HTMLElement, root: HTMLElement): boolean {
    if (el.hasAttribute("hidden") || el.closest("[hidden], [inert]") !== null) {
        return false;
    }
    if (window.getComputedStyle(el).visibility === "hidden") {
        return false;
    }
    let current: HTMLElement | null = el;
    while (current) {
        if (window.getComputedStyle(current).display === "none") {
            return false;
        }
        if (current === root) break;
        current = current.parentElement;
    }
    return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
    const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    const result: HTMLElement[] = [];
    for (const el of candidates) {
        if (el.tabIndex < 0) continue;
        if ("disabled" in el && (el as HTMLButtonElement).disabled) continue;
        if (!isElementVisible(el, container)) continue;
        result.push(el);
    }
    return result;
}

/**
 * Traps keyboard focus inside an open dialog container, handles Escape dismissal,
 * locks document body scroll while active, and restores saved focus and body
 * overflow on deactivation or unmount.
 */
export function useDialogFocusTrap({
    active,
    containerRef,
    onEscape,
    initialFocusRef,
}: UseDialogFocusTrapOptions): void {
    const onEscapeRef = useRef(onEscape);
    onEscapeRef.current = onEscape;

    useEffect(() => {
        if (!active) return;

        const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";

        const container = containerRef.current;
        const initialTarget = initialFocusRef?.current ?? (container ? getFocusableElements(container)[0] : undefined);
        initialTarget?.focus();

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                onEscapeRef.current();
                return;
            }
            if (e.key !== "Tab") return;

            const currentContainer = containerRef.current;
            if (!currentContainer) return;

            const focusables = getFocusableElements(currentContainer);
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (!first || !last) {
                e.preventDefault();
                return;
            }

            const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            const inside = activeEl !== null && currentContainer.contains(activeEl);

            if (!inside || activeEl === currentContainer) {
                e.preventDefault();
                if (e.shiftKey) last.focus();
                else first.focus();
                return;
            }

            if (e.shiftKey) {
                if (activeEl === first) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (activeEl === last) {
                e.preventDefault();
                first.focus();
            }
        };

        document.addEventListener("keydown", handleKeyDown);

        return () => {
            document.removeEventListener("keydown", handleKeyDown);
            document.body.style.overflow = prevOverflow;
            if (prevActive?.isConnected) {
                prevActive.focus();
            }
        };
    }, [active, containerRef, initialFocusRef]);
}
