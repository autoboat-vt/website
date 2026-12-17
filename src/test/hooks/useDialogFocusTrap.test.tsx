import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { useDialogFocusTrap } from "../../hooks/useDialogFocusTrap";

function TrapHarness({
    active,
    onEscape,
    useInitialRef = true,
    showMiddleButton = true,
}: {
    active: boolean;
    onEscape: () => void;
    useInitialRef?: boolean;
    showMiddleButton?: boolean;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const firstRef = useRef<HTMLButtonElement>(null);

    useDialogFocusTrap({
        active,
        containerRef,
        onEscape,
        initialFocusRef: useInitialRef ? firstRef : undefined,
    });

    return (
        <div>
            <button type="button">Outside trigger</button>
            {active && (
                <div ref={containerRef} role="dialog" aria-modal="true" aria-label="Test dialog">
                    <button type="button" ref={firstRef}>
                        First
                    </button>
                    {showMiddleButton && <button type="button">Middle</button>}
                    <button type="button" disabled>
                        Disabled
                    </button>
                    <button type="button" tabIndex={-1}>
                        Negative tabindex
                    </button>
                    <button type="button" hidden>
                        Hidden
                    </button>
                    <button type="button">Last</button>
                </div>
            )}
        </div>
    );
}

describe("useDialogFocusTrap", () => {
    afterEach(() => {
        document.body.style.overflow = "";
    });

    it("focuses initialFocusRef, locks body overflow, and restores both on deactivation", () => {
        document.body.style.overflow = "auto";
        const { rerender } = render(<TrapHarness active={false} onEscape={jest.fn()} />);

        const trigger = screen.getByRole("button", { name: "Outside trigger" });
        trigger.focus();
        expect(document.activeElement).toBe(trigger);

        rerender(<TrapHarness active={true} onEscape={jest.fn()} />);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "First" }));
        expect(document.body.style.overflow).toBe("hidden");

        rerender(<TrapHarness active={false} onEscape={jest.fn()} />);
        expect(document.body.style.overflow).toBe("auto");
        expect(document.activeElement).toBe(trigger);
    });

    it("falls back to the first focusable descendant when initialFocusRef is omitted", () => {
        render(<TrapHarness active={true} onEscape={jest.fn()} useInitialRef={false} />);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "First" }));
    });

    it("wraps Tab from last to first and Shift+Tab from first to last, skipping disabled/hidden/-1", () => {
        render(<TrapHarness active={true} onEscape={jest.fn()} />);

        const first = screen.getByRole("button", { name: "First" });
        const last = screen.getByRole("button", { name: "Last" });

        expect(document.activeElement).toBe(first);
        fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(last);

        fireEvent.keyDown(document, { key: "Tab" });
        expect(document.activeElement).toBe(first);
    });

    it("recovers focus into the container when activeElement leaves (e.g. dynamic child unmount)", () => {
        const { rerender } = render(<TrapHarness active={true} onEscape={jest.fn()} showMiddleButton={true} />);

        const middle = screen.getByRole("button", { name: "Middle" });
        middle.focus();
        expect(document.activeElement).toBe(middle);

        // Unmount the currently focused element; focus falls back to document.body.
        rerender(<TrapHarness active={true} onEscape={jest.fn()} showMiddleButton={false} />);
        expect(document.activeElement).toBe(document.body);

        fireEvent.keyDown(document, { key: "Tab" });
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "First" }));

        // Move focus outside again and press Shift+Tab -> lands on Last.
        const outside = screen.getByRole("button", { name: "Outside trigger" });
        outside.focus();
        fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Last" }));
    });

    it("calls the latest onEscape callback without resetting focus when the callback changes", () => {
        const firstEscape = jest.fn();
        const secondEscape = jest.fn();
        const { rerender } = render(<TrapHarness active={true} onEscape={firstEscape} />);

        const last = screen.getByRole("button", { name: "Last" });
        last.focus();

        rerender(<TrapHarness active={true} onEscape={secondEscape} />);
        // Changing onEscape must not re-run the trap setup and yank focus back to First.
        expect(document.activeElement).toBe(last);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(firstEscape).not.toHaveBeenCalled();
        expect(secondEscape).toHaveBeenCalledTimes(1);
    });

    it("restores body overflow when unmounted while active", () => {
        function Wrapper() {
            const [show, setShow] = useState(true);
            return (
                <>
                    <button type="button" onClick={() => setShow(false)}>
                        Unmount
                    </button>
                    {show && <TrapHarness active={true} onEscape={jest.fn()} />}
                </>
            );
        }

        document.body.style.overflow = "scroll";
        render(<Wrapper />);
        expect(document.body.style.overflow).toBe("hidden");

        fireEvent.click(screen.getByRole("button", { name: "Unmount" }));
        expect(document.body.style.overflow).toBe("scroll");
    });
});
