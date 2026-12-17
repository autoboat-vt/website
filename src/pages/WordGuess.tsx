import WordGuess from "../components/games/WordGuess";

/**
 * Word Guess page (`/games/word-guess`), a Wordle-style word game.
 *
 * The game component is the whole page, so it owns the visible heading -- this
 * page adds only an sr-only h1 to keep exactly one top-level heading per page
 * (the pattern `Metrics.tsx` uses).
 */
export default function WordGuessPage() {
    return (
        <section className="section mx-auto grid max-w-275 gap-6 px-4 py-10">
            <h1 className="sr-only">Word Guess</h1>
            <WordGuess />
        </section>
    );
}
