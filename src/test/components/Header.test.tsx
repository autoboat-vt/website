import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Header from "../../components/Header";

/**
 * Tests for the top nav. The five primary links plus the Other Pages hub entry
 * -- the feature pages (/live, /calendar, /gallery) deliberately live off-nav
 * and are only reachable by URL or through /other-pages.
 */

function renderHeader() {
    return render(
        <MemoryRouter>
            <Header />
        </MemoryRouter>,
    );
}

function mockMobileMedia(initialMatches: boolean) {
    let matches = initialMatches;
    const listeners = new Set<() => void>();
    const mobileMq: MediaQueryList = {
        get matches() {
            return matches;
        },
        media: "(max-width: 499px)",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
            if (typeof cb === "function") {
                listeners.add(cb as () => void);
            }
        },
        removeEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
            if (typeof cb === "function") {
                listeners.delete(cb as () => void);
            }
        },
        dispatchEvent: () => false,
    };
    window.matchMedia = (query: string) =>
        query === "(max-width: 499px)"
            ? mobileMq
            : {
                  matches: false,
                  media: query,
                  onchange: null,
                  addListener: () => {},
                  removeListener: () => {},
                  addEventListener: () => {},
                  removeEventListener: () => {},
                  dispatchEvent: () => false,
              };
    return {
        setMatches(next: boolean) {
            matches = next;
            for (const listener of listeners) listener();
        },
    };
}

describe("Header", () => {
    const realMatchMedia = window.matchMedia;

    afterEach(() => {
        window.matchMedia = realMatchMedia;
        document.body.style.overflow = "";
    });

    it("renders the primary nav links in order", () => {
        renderHeader();

        const labels = Array.from(document.querySelectorAll(".nav__links .nav__link")).map((el) => el.textContent);
        expect(labels).toEqual(["About", "Meet the Team", "Our Fleet", "Sponsors", "Other Pages"]);
    });

    it("points the Other Pages link at /other-pages", () => {
        renderHeader();

        expect(screen.getByText("Other Pages").closest("a")).toHaveAttribute("href", "/other-pages");
    });

    it("keeps the feature pages out of the nav", () => {
        renderHeader();

        for (const label of ["Calendar", "Live Map", "Gallery"]) {
            expect(screen.queryByText(label)).not.toBeInTheDocument();
        }
    });

    it("does not hide desktop navigation from assistive technology", () => {
        renderHeader();

        const links = document.getElementById("site-links");
        expect(links).not.toBeNull();
        expect(links).not.toHaveAttribute("aria-hidden", "true");
    });

    it("hides only the collapsed mobile drawer via aria-hidden and tabIndex=-1", () => {
        mockMobileMedia(true);

        renderHeader();

        const links = document.getElementById("site-links");
        expect(links).toHaveAttribute("aria-hidden", "true");
        for (const link of document.querySelectorAll(".nav__links .nav__link")) {
            expect(link).toHaveAttribute("tabindex", "-1");
        }

        fireEvent.click(screen.getByRole("button", { name: /toggle menu/i }));
        expect(links).not.toHaveAttribute("aria-hidden", "true");
        for (const link of document.querySelectorAll(".nav__links .nav__link")) {
            expect(link).not.toHaveAttribute("tabindex");
        }
    });

    it("closes the mobile drawer on Escape, returns focus to toggle, and unlocks scroll immediately", () => {
        mockMobileMedia(true);
        renderHeader();

        const toggle = screen.getByRole("button", { name: /toggle menu/i });
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");
        expect(document.body.style.overflow).toBe("hidden");

        // Even immediately within the 300ms animation window, Escape must close and restore focus.
        fireEvent.keyDown(document, { key: "Escape" });
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(document.body.style.overflow).toBe("");
        expect(document.activeElement).toBe(toggle);
    });

    it("closes the mobile drawer on outside pointerdown but stays open on inside pointerdown", () => {
        mockMobileMedia(true);
        renderHeader();

        const toggle = screen.getByRole("button", { name: /toggle menu/i });
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");

        const nav = document.getElementById("site-nav");
        expect(nav).not.toBeNull();
        if (nav) fireEvent.pointerDown(nav);
        expect(toggle).toHaveAttribute("aria-expanded", "true");

        fireEvent.pointerDown(document.body);
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(document.body.style.overflow).toBe("");
    });

    it("closes the drawer and unlocks body scroll when resizing above 499px", () => {
        const media = mockMobileMedia(true);
        renderHeader();

        const toggle = screen.getByRole("button", { name: /toggle menu/i });
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");
        expect(document.body.style.overflow).toBe("hidden");

        act(() => {
            media.setMatches(false);
        });

        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(document.body.style.overflow).toBe("");
    });

    it("marks the theme toggle Sun/Moon icons as aria-hidden", () => {
        renderHeader();

        const themeBtn = screen.getByRole("button", { name: /switch to (dark|light) mode/i });
        const icon = themeBtn.querySelector("svg");
        expect(icon).toHaveAttribute("aria-hidden", "true");

        fireEvent.click(themeBtn);
        const toggledBtn = screen.getByRole("button", { name: /switch to (dark|light) mode/i });
        expect(toggledBtn.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    });
});
