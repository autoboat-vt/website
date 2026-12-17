import { ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";
import {
    loadBest2048Score,
    loadBlockDropBest,
    loadMinesweeperBest,
    loadWordGuessStats,
} from "../components/games/gameStorage";
import { PageCardGrid, type PageCardLink } from "../components/PageCards";

/**
 * The games hub (`/games`), linked from the Other Pages hub.
 *
 * Naming: "Wordle" and "Tetris" are trademarks (New York Times, The Tetris
 * Company), so the games use descriptive names and the trademarked words
 * appear only as style descriptions ("a Wordle-style word game"). See the
 * header comments on each game component for the full rationale.
 */
export const GAMES: PageCardLink[] = [
    {
        to: "/games/word-guess",
        title: "Word Guess",
        description:
            "A Wordle-style word puzzle: guess the hi dden five-letter word in six tries, with color clues after every guess.",
    },
    {
        to: "/games/block-drop",
        title: "Block Drop",
        description:
            "A Tetris-style falling-block game: stack the pieces, fill rows to clear them, and keep the stack off the floor.",
    },
    {
        to: "/games/2048",
        title: "2048",
        description:
            "Slide and merge numbered tiles on a 4x4 grid until you build the 2048 tile. Your best score is saved.",
    },
    {
        to: "/games/minesweeper",
        title: "Minesweeper",
        description:
            "Clear a 9x9 grid of ten hidden mines using the number clues. The first click is always safe, and you can flag suspected mines.",
    },
];

function gameBadges(): Record<string, string | undefined> {
    const wordGuess = loadWordGuessStats();
    const wordGuessBadge =
        wordGuess.streak > 0
            ? `Streak: ${wordGuess.streak}`
            : wordGuess.played > 0
              ? `Played: ${wordGuess.played}`
              : undefined;

    const blockDrop = loadBlockDropBest();
    const blockDropBadge = blockDrop.highScore > 0 ? `High: ${blockDrop.highScore}` : undefined;

    const best2048 = loadBest2048Score();
    const best2048Badge = best2048 > 0 ? `Best: ${best2048}` : undefined;

    const minesweeper = loadMinesweeperBest();
    const times = [minesweeper.beginner, minesweeper.intermediate, minesweeper.expert].filter(
        (time): time is number => time !== null,
    );
    const minesweeperBadge = times.length > 0 ? `Best: ${Math.min(...times)}s` : undefined;

    return {
        "/games/word-guess": wordGuessBadge,
        "/games/block-drop": blockDropBadge,
        "/games/2048": best2048Badge,
        "/games/minesweeper": minesweeperBadge,
    };
}

export default function Games() {
    const badges = gameBadges();
    const pages = GAMES.map((game) => ({ ...game, badge: badges[game.to] }));
    return (
        <section className="section mx-auto grid max-w-275 gap-6 px-4 py-10">
            <h1 className="sr-only">Games</h1>
            <nav className="game-breadcrumb" aria-label="Games navigation">
                <Link to="/other-pages" className="game-breadcrumb__link">
                    <ArrowLeft size={16} aria-hidden="true" />
                    <span>Back to Other Pages</span>
                </Link>
            </nav>
            <div className="grid gap-4">
                <h2 className="m-0 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Games</h2>
                <PageCardGrid pages={pages} />
            </div>
        </section>
    );
}
