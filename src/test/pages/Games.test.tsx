import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import {
    BLOCK_DROP_BEST_KEY,
    MINESWEEPER_BEST_KEY,
    TWENTY_FORTY_EIGHT_BEST_KEY,
    WORD_GUESS_STATS_KEY,
} from "../../components/games/gameStorage";
import BlockDropPage from "../../pages/BlockDrop";
import Games from "../../pages/Games";
import MinesweeperPage from "../../pages/Minesweeper";
import TwentyFortyEightPage from "../../pages/TwentyFortyEight";
import WordGuessPage from "../../pages/WordGuess";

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

describe("Games hub navigation and stat badges", () => {
    afterEach(() => {
        localStorage.clear();
    });

    it("links back to Other Pages", () => {
        renderGames();

        expect(screen.getByRole("link", { name: "Back to Other Pages" })).toHaveAttribute("href", "/other-pages");
    });

    it("shows saved stats badges on the matching cards", () => {
        localStorage.setItem(TWENTY_FORTY_EIGHT_BEST_KEY, "2048");
        localStorage.setItem(
            WORD_GUESS_STATS_KEY,
            JSON.stringify({
                played: 5,
                won: 4,
                streak: 3,
                maxStreak: 4,
                distribution: [0, 0, 0, 1, 2, 1],
                lastDailyDate: null,
            }),
        );
        localStorage.setItem(BLOCK_DROP_BEST_KEY, JSON.stringify({ highScore: 4200, maxLevel: 5 }));
        localStorage.setItem(MINESWEEPER_BEST_KEY, JSON.stringify({ beginner: 18, intermediate: null, expert: 42 }));

        renderGames();

        const cases: Array<[string, string]> = [
            ["Word Guess", "Streak: 3"],
            ["Block Drop", "High: 4200"],
            ["2048", "Best: 2048"],
            ["Minesweeper", "Best: 18s"],
        ];
        for (const [title, badge] of cases) {
            const card = screen.getByText(title).closest("a") as HTMLElement;
            expect(within(card).getByText(badge)).toBeInTheDocument();
        }
    });

    it("hides badges when no stats have been saved", () => {
        renderGames();

        expect(screen.queryByText(/^(Best|High|Streak|Played):/)).toBeNull();
    });
});

describe("game page shells", () => {
    const pages: Array<[string, React.ReactElement]> = [
        ["Word Guess", <WordGuessPage />],
        ["Block Drop", <BlockDropPage />],
        ["2048", <TwentyFortyEightPage />],
        ["Minesweeper", <MinesweeperPage />],
    ];

    it.each(pages)("%s links back to the Games hub with one h1", (_name, element) => {
        const { container } = render(<MemoryRouter>{element}</MemoryRouter>);

        expect(screen.getByRole("link", { name: "Back to Games" })).toHaveAttribute("href", "/games");
        expect(container.querySelectorAll("h1")).toHaveLength(1);
    });
});
