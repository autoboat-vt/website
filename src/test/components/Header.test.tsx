import { fireEvent, render, screen } from "@testing-library/react";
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

describe("Header", () => {
    const realMatchMedia = window.matchMedia;

    afterEach(() => {
        window.matchMedia = realMatchMedia;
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

    it("hides only the collapsed mobile drawer via aria-hidden", () => {
        window.matchMedia = (query: string) => ({
            matches: query === "(max-width: 499px)",
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
        });

        renderHeader();

        const links = document.getElementById("site-links");
        expect(links).toHaveAttribute("aria-hidden", "true");

        fireEvent.click(screen.getByRole("button", { name: /toggle menu/i }));
        expect(links).not.toHaveAttribute("aria-hidden", "true");
    });
});
