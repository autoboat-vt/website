import { useCallback, useEffect, useMemo, useState } from "react";
import { WORDS } from "./wordList";

/**
 * Word Guess, a Wordle-style word game.
 *
 * Pure, DOM-free game logic is exported for unit tests:
 * - `evaluateGuess` grades one guess against the answer
 * - `keyboardStates` derives the on-screen keyboard coloring
 * - `randomAnswer` picks the target word
 *
 * Naming: "Wordle" is a New York Times trademark, so the page and route use a
 * descriptive name. The mechanics of a word-guessing game are not protectable,
 * but the name and their curated answer list are -- the word pool lives in
 * `wordList.ts` and is hand-written for this site.
 */

/** The three tile states the UI distinguishes. */
export type LetterState = "correct" | "present" | "absent";

/** One graded guess: the typed letters plus a state per letter. */
export interface GradedGuess {
    letters: string[];
    states: LetterState[];
}

export const WORD_LENGTH = 5;
export const MAX_GUESSES = 6;

/**
 * Grades a guess against the answer.
 *
 * Standard word-game grading with the duplicate rule handled correctly: a
 * letter in the guess can only mark as correct/present as many times as it
 * appears in the answer. Correct matches consume an occurrence first, so
 * guessing LLAMA against an answer with one L marks only one L.
 *
 * Assumes both inputs are uppercase and WORD_LENGTH long; the caller enforces
 * that before submitting.
 */
export function evaluateGuess(guess: string, answer: string): LetterState[] {
    const states: LetterState[] = new Array(WORD_LENGTH).fill("absent");
    const remaining = new Map<string, number>();
    for (let i = 0; i < WORD_LENGTH; i++) {
        const guessLetter = guess[i] ?? "";
        const answerLetter = answer[i] ?? "";
        if (guessLetter !== "" && guessLetter === answerLetter) {
            states[i] = "correct";
        } else {
            remaining.set(answerLetter, (remaining.get(answerLetter) ?? 0) + 1);
        }
    }
    for (let i = 0; i < WORD_LENGTH; i++) {
        if (states[i] === "correct") continue;
        const letter = guess[i] ?? "";
        const left = remaining.get(letter) ?? 0;
        if (letter !== "" && left > 0) {
            states[i] = "present";
            remaining.set(letter, left - 1);
        }
    }
    return states;
}

/**
 * Keyboard coloring across all graded guesses, keeping the best state each
 * letter has earned (correct beats present beats absent).
 */
export function keyboardStates(guesses: GradedGuess[]): Map<string, LetterState> {
    const rank: Record<LetterState, number> = { absent: 0, present: 1, correct: 2 };
    const best = new Map<string, LetterState>();
    for (const guess of guesses) {
        guess.letters.forEach((letter, i) => {
            const state = guess.states[i];
            if (!state) return;
            const current = best.get(letter);
            if (!current || rank[state] > rank[current]) {
                best.set(letter, state);
            }
        });
    }
    return best;
}

/** Picks the target word. Accepts a 0-1 sampler so tests can pin the answer. */
export function randomAnswer(sampler: () => number = Math.random): string {
    const index = Math.floor(sampler() * WORDS.length);
    return WORDS[index] ?? WORDS[0] ?? "";
}

const KEY_ROWS = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];

export default function WordGuess() {
    const [answer, setAnswer] = useState(() => randomAnswer());
    const [guesses, setGuesses] = useState<GradedGuess[]>([]);
    const [draft, setDraft] = useState("");
    const [message, setMessage] = useState("");

    const solved = guesses.length > 0 && guesses[guesses.length - 1]?.letters.join("") === answer;
    const outOfGuesses = !solved && guesses.length >= MAX_GUESSES;
    const finished = solved || outOfGuesses;

    const submit = useCallback(() => {
        const word = draft;
        if (word.length < WORD_LENGTH) {
            setMessage("Not enough letters");
            return;
        }
        if (!WORDS.includes(word)) {
            setMessage("Not in word list");
            return;
        }
        const states = evaluateGuess(word, answer);
        setGuesses((prev) => [...prev, { letters: word.split(""), states }]);
        setDraft("");
        if (word === answer) {
            setMessage("Solved! Nice work.");
        } else if (guesses.length + 1 >= MAX_GUESSES) {
            setMessage(`Out of guesses -- the word was ${answer}`);
        } else {
            setMessage("");
        }
    }, [draft, answer, guesses.length]);

    const type = useCallback(
        (key: string) => {
            if (finished) return;
            if (key === "Enter") {
                submit();
            } else if (key === "Backspace") {
                setDraft((prev) => prev.slice(0, -1));
                setMessage("");
            } else if (/^[a-z]$/i.test(key) && draft.length < WORD_LENGTH) {
                setDraft((prev) => (prev + key).toUpperCase());
                setMessage("");
            }
        },
        [finished, submit, draft.length],
    );

    // Physical keyboard support. Listens on window so the page does not need a
    // focused input, and ignores events with modifiers so browser shortcuts
    // (Ctrl+R, Cmd+R) keep working while the game is open.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target;
            if (
                (event.key === "Enter" || event.key === " ") &&
                target instanceof Element &&
                target.closest("button, a, input, select, textarea")
            ) {
                return;
            }
            type(event.key);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [type]);

    // Announce grading results for screen readers once the DOM has them.
    const keyboard = useMemo(() => keyboardStates(guesses), [guesses]);

    const restart = () => {
        setAnswer(randomAnswer());
        setGuesses([]);
        setDraft("");
        setMessage("New game -- good luck!");
    };

    return (
        <div className="word-guess">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Word Guess</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Guess the five-letter word in six tries. Teal squares are right, orange squares are in the wrong spot.
            </p>
            <div className="word-guess__board">
                {Array.from({ length: MAX_GUESSES }, (_, row) => {
                    const guess = guesses[row];
                    const isDraftRow = !guess && row === guesses.length;
                    return (
                        <div key={row} className="word-guess__row">
                            {Array.from({ length: WORD_LENGTH }, (_, col) => {
                                const letter = guess?.letters[col] ?? (isDraftRow ? draft[col] : undefined);
                                const state = guess?.states[col];
                                const classes = ["word-guess__tile"];
                                if (state) classes.push(`word-guess__tile--${state}`);
                                else if (isDraftRow && draft[col]) classes.push("word-guess__tile--draft");
                                const tileLabel = letter
                                    ? state === "correct"
                                        ? `${letter}, correct spot`
                                        : state === "present"
                                          ? `${letter}, wrong spot`
                                          : state === "absent"
                                            ? `${letter}, not in word`
                                            : `${letter}, entered`
                                    : "empty";
                                return (
                                    <span key={col} className={classes.join(" ")} role="img" aria-label={tileLabel}>
                                        {letter ?? ""}
                                    </span>
                                );
                            })}
                        </div>
                    );
                })}
            </div>
            <p className="word-guess__message" role="status" aria-live="polite">
                {message}
            </p>
            <div className="word-guess__keyboard">
                {KEY_ROWS.map((row) => (
                    <div key={row} className="word-guess__keys">
                        {row.split("").map((letter) => {
                            const state = keyboard.get(letter);
                            const classes = ["word-guess__key"];
                            if (state) classes.push(`word-guess__key--${state}`);
                            return (
                                <button
                                    key={letter}
                                    type="button"
                                    className={classes.join(" ")}
                                    onClick={() => type(letter)}
                                    aria-label={`Type ${letter}`}
                                >
                                    {letter}
                                </button>
                            );
                        })}
                    </div>
                ))}
                <div className="word-guess__keys">
                    <button
                        type="button"
                        className="word-guess__key word-guess__key--wide"
                        onClick={() => type("Enter")}
                    >
                        Enter
                    </button>
                    <button
                        type="button"
                        className="word-guess__key word-guess__key--wide"
                        onClick={() => type("Backspace")}
                    >
                        Backspace
                    </button>
                </div>
            </div>
            {finished && (
                <div className="mt-4 flex items-center gap-3">
                    <button
                        type="button"
                        className="btn btn--sm border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white"
                        onClick={restart}
                    >
                        Play again
                    </button>
                </div>
            )}
        </div>
    );
}
