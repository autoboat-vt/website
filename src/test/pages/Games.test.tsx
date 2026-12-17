import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Games from "../../pages/Games";

/**
 * Tests for the Games hub (`/games`). It is linked from the Other Pages hub,
 * and each game card's href is load-bearing -- a typo here makes a game
 * unreachable from the UI except by typing its URL.
 */

function renderGames() {
    return render(
        <MemoryRouter>
            <Games />
        </MemoryRouter>,
    );
}

describe("Games page", () => {
    it("links to each game page", () => {
        renderGames();

        const games: Array<[string, string]> = [
            ["Word Guess", "/games/word-guess"],
            ["Block Drop", "/games/block-drop"],
            ["2048", "/games/2048"],
            ["Minesweeper", "/games/minesweeper"],
        ];
        for (const [title, href] of games) {
            expect(screen.getByText(title).closest("a")).toHaveAttribute("href", href);
        }
    });

    it("renders exactly one h1 and a visible Games heading", () => {
        renderGames();

        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(screen.getByRole("heading", { level: 2, name: "Games" })).toBeInTheDocument();
    });

    it("keeps game cards as internal links with no new-tab treatment", () => {
        renderGames();

        for (const title of ["Word Guess", "Block Drop", "2048", "Minesweeper"]) {
            const card = screen.getByText(title).closest("a") as HTMLElement;
            expect(card).not.toHaveAttribute("target");
            expect(card).not.toHaveAttribute("rel");
        }
    });

    it("styles the Open affordance as a non-interactive span", () => {
        // Same guard as OtherPages.test.tsx: the whole card is the <a>, so the
        // button-looking span must not be an interactive element.
        renderGames();

        for (const title of ["Word Guess", "Block Drop", "2048", "Minesweeper"]) {
            const card = screen.getByText(title).closest("a") as HTMLElement;
            const cta = within(card).getByText(/^Open /);
            expect(cta.tagName).toBe("SPAN");
            expect(card.querySelectorAll("a, button, input")).toHaveLength(0);
        }
    });
});
