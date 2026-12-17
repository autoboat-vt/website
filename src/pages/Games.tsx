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
            "A Wordle-style word puzzle: guess the hidden five-letter word in six tries, with color clues after every guess.",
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

export default function Games() {
    return (
        <section className="section mx-auto grid max-w-275 gap-8 px-4 py-16">
            <h1 className="sr-only">Games</h1>
            <div className="grid gap-4">
                <h2 className="m-0 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Games</h2>
                <PageCardGrid pages={GAMES} />
            </div>
        </section>
    );
}
