import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import ImageModal from "../../components/ImageModal";

describe("ImageModal", () => {
    afterEach(() => {
        jest.useRealTimers();
        document.body.style.overflow = "";
    });

    it("focuses the close button, traps Tab/Shift+Tab across actions, locks body scroll, and restores focus on close", () => {
        function Harness() {
            const [open, setOpen] = useState(false);
            return (
                <>
                    <button type="button" onClick={() => setOpen(true)}>
                        Open photo
                    </button>
                    <ImageModal
                        src={open ? "/images/test.webp" : undefined}
                        alt="Test photo"
                        onClose={() => setOpen(false)}
                        actions={
                            <>
                                <button type="button">Copy link</button>
                                <button type="button">Remove</button>
                            </>
                        }
                    />
                </>
            );
        }

        render(<Harness />);
        const trigger = screen.getByRole("button", { name: "Open photo" });
        trigger.focus();
        fireEvent.click(trigger);

        const closeBtn = screen.getByRole("button", { name: "Close preview" });
        const removeBtn = screen.getByRole("button", { name: "Remove" });

        expect(document.activeElement).toBe(closeBtn);
        expect(document.body.style.overflow).toBe("hidden");

        fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(removeBtn);

        fireEvent.keyDown(document, { key: "Tab" });
        expect(document.activeElement).toBe(closeBtn);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(document.body.style.overflow).toBe("");
        expect(document.activeElement).toBe(trigger);
    });

    it("calls onClose when clicking the backdrop but not the image panel", () => {
        const onClose = jest.fn();
        render(<ImageModal src="/images/test.webp" alt="Test photo" onClose={onClose} />);

        fireEvent.click(screen.getByAltText("Test photo"));
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("dialog", { name: "Image preview" }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("restores body overflow when unmounted while open", () => {
        const { unmount } = render(<ImageModal src="/images/test.webp" alt="Test photo" onClose={jest.fn()} />);
        expect(document.body.style.overflow).toBe("hidden");

        unmount();
        expect(document.body.style.overflow).toBe("");
    });
});
