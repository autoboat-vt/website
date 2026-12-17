import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GameSoundToggle, useGameSound } from "./GameSoundToggle";
import { playGameSound } from "./gameSound";
import { loadWordGuessStats, saveWordGuessStats, type WordGuessStats } from "./gameStorage";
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

export type WordGuessMode = "practice" | "daily";

/** Formats a local calendar date as YYYY-MM-DD (never UTC, so the "day" flips at local midnight). */
export function localDateKey(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

/**
 * Deterministic daily answer: a small FNV-1a-style hash of the local date key
 * reduced into the word list. Everyone opening the page on the same date sees
 * the same word, and no server or storage is needed to pick it.
 */
export function dailyAnswerForDate(date: Date = new Date()): string {
    const key = localDateKey(date);
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    const index = hash % WORDS.length;
    return WORDS[index] ?? WORDS[0] ?? "";
}

/**
 * Plain-ASCII shareable summary: a header plus one row per guess where
 * G = correct spot, Y = wrong spot, . = not in word. No emoji by design.
 */
export function formatShareSummary(
    guesses: readonly GradedGuess[],
    solved: boolean,
    mode: WordGuessMode,
    dateKey?: string,
): string {
    const header =
        mode === "daily" && dateKey
            ? `Word Guess ${dateKey} ${solved ? `${guesses.length}/${MAX_GUESSES}` : `X/${MAX_GUESSES}`}`
            : `Word Guess Practice ${solved ? `${guesses.length}/${MAX_GUESSES}` : `X/${MAX_GUESSES}`}`;
    const rows = guesses.map((guess) =>
        guess.states.map((state) => (state === "correct" ? "G" : state === "present" ? "Y" : ".")).join(""),
    );
    return [header, ...rows, "G=spot Y=wrong .=miss"].join("\n");
}

/**
 * Folds one finished round into persisted stats.
 *
 * A daily round for the same date is counted once: re-solving the same day's
 * word updates nothing. `lastDailyDate` is only set for daily rounds, so
 * practice games do not block the daily puzzle later that day.
 */
export function recordWordGuessResult(
    stats: WordGuessStats,
    won: boolean,
    guessCount: number,
    dailyDateKey: string | null,
): WordGuessStats {
    if (dailyDateKey !== null && stats.lastDailyDate === dailyDateKey) {
        return stats;
    }
    const distribution = [...stats.distribution];
    if (won && guessCount >= 1 && guessCount <= MAX_GUESSES) {
        distribution[guessCount - 1] = (distribution[guessCount - 1] ?? 0) + 1;
    }
    const streak = won ? stats.streak + 1 : 0;
    return {
        played: stats.played + 1,
        won: won ? stats.won + 1 : stats.won,
        streak,
        maxStreak: Math.max(stats.maxStreak, streak),
        distribution,
        lastDailyDate: dailyDateKey ?? stats.lastDailyDate,
    };
}

/** Copies text to the clipboard with a legacy fallback for browsers without the async API. */
function copyText(text: string): void {
    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
        return;
    }
    try {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        document.body.removeChild(area);
    } catch {
        // Copy is best-effort; the summary is also shown in the status line.
    }
}

const KEY_ROWS = ["QWERTYUIOP", "ASDFGHJKL"];

export default function WordGuess() {
    const [mode, setMode] = useState<WordGuessMode>("practice");
    const [answer, setAnswer] = useState(() => randomAnswer());
    const [guesses, setGuesses] = useState<GradedGuess[]>([]);
    const [draft, setDraft] = useState("");
    const [message, setMessage] = useState("");
    const [stats, setStats] = useState<WordGuessStats>(() => loadWordGuessStats());
    const [shakeRow, setShakeRow] = useState<number | null>(null);
    const [revealingRow, setRevealingRow] = useState<number | null>(null);
    const [soundEnabled, toggleSound] = useGameSound();
    const recordedRef = useRef(false);
    const shakeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const dailyKey = useRef<string | null>(null);

    const solved = guesses.length > 0 && guesses[guesses.length - 1]?.letters.join("") === answer;
    const outOfGuesses = !solved && guesses.length >= MAX_GUESSES;
    const finished = solved || outOfGuesses;

    useEffect(() => {
        return () => {
            if (shakeTimer.current) clearTimeout(shakeTimer.current);
            if (revealTimer.current) clearTimeout(revealTimer.current);
        };
    }, []);

    // Record the round exactly once, when the game transitions to finished.
    useEffect(() => {
        if (!finished || recordedRef.current) return;
        recordedRef.current = true;
        const won = solved;
        const next = recordWordGuessResult(stats, won, guesses.length, dailyKey.current);
        setStats(next);
        saveWordGuessStats(next);
        playGameSound(won ? "win" : "lose", soundEnabled);
    }, [finished, solved, guesses.length, stats, soundEnabled]);

    const triggerShake = useCallback((row: number) => {
        setShakeRow(row);
        if (shakeTimer.current) clearTimeout(shakeTimer.current);
        shakeTimer.current = setTimeout(() => setShakeRow(null), 400);
    }, []);

    const submit = useCallback(() => {
        const word = draft;
        if (word.length < WORD_LENGTH) {
            setMessage("Not enough letters");
            triggerShake(guesses.length);
            return;
        }
        if (!WORDS.includes(word)) {
            setMessage("Not in word list");
            triggerShake(guesses.length);
            return;
        }
        const states = evaluateGuess(word, answer);
        const rowIndex = guesses.length;
        setGuesses((prev) => [...prev, { letters: word.split(""), states }]);
        setDraft("");
        setRevealingRow(rowIndex);
        if (revealTimer.current) clearTimeout(revealTimer.current);
        revealTimer.current = setTimeout(() => setRevealingRow(null), 520);
        const hits = states.filter((state) => state !== "absent").length;
        playGameSound(hits > 0 ? "clear" : "lock", soundEnabled);
        if (word === answer) {
            setMessage("Solved! Nice work.");
        } else if (rowIndex + 1 >= MAX_GUESSES) {
            setMessage(`Out of guesses -- the word was ${answer}`);
        } else {
            setMessage("");
        }
    }, [draft, answer, guesses.length, triggerShake, soundEnabled]);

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
                playGameSound("tap", soundEnabled);
            }
        },
        [finished, submit, draft.length, soundEnabled],
    );

    // Physical keyboard support. Listens on window so the page does not need a
    // focused input, and ignores events with modifiers so browser shortcuts
    // (Ctrl+R, Cmd+R) keep working while the game is open. Native editable
    // fields handle their own key input; Enter/Space on other focused controls
    // belongs to that control instead of the game.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target;
            if (target instanceof Element && target.closest("input, select, textarea")) return;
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

    const keyboard = useMemo(() => keyboardStates(guesses), [guesses]);

    const startRound = useCallback((nextMode: WordGuessMode) => {
        recordedRef.current = false;
        setMode(nextMode);
        if (nextMode === "daily") {
            const today = new Date();
            dailyKey.current = localDateKey(today);
            setAnswer(dailyAnswerForDate(today));
            setMessage("Daily puzzle loaded.");
        } else {
            dailyKey.current = null;
            setAnswer(randomAnswer());
            setMessage("New game -- good luck!");
        }
        setGuesses([]);
        setDraft("");
        setRevealingRow(null);
        setShakeRow(null);
    }, []);

    const shareSummary = () => {
        if (!finished) return;
        const text = formatShareSummary(guesses, solved, mode, dailyKey.current ?? undefined);
        copyText(text);
        setMessage("Result copied.");
    };

    const draftRow = guesses.length;

    return (
        <div className="word-guess">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Word Guess</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Guess the five-letter word in six tries. Teal squares are right, orange squares are in the wrong spot.
            </p>
            <div className="game-toolbar word-guess__toolbar">
                <button
                    type="button"
                    className="btn btn--sm"
                    aria-pressed={mode === "daily"}
                    onClick={() => startRound(mode === "daily" ? "practice" : "daily")}
                >
                    Daily word
                </button>
                <button type="button" className="btn btn--sm" onClick={() => startRound("practice")}>
                    New word
                </button>
                <GameSoundToggle enabled={soundEnabled} onToggle={toggleSound} />
                <span className="game-toolbar__chip">
                    <span className="game-toolbar__chip-label">Played</span>
                    <span>{stats.played}</span>
                </span>
                <span className="game-toolbar__chip">
                    <span className="game-toolbar__chip-label">Streak</span>
                    <span>{stats.streak}</span>
                </span>
            </div>
            <div className="word-guess__board">
                {Array.from({ length: MAX_GUESSES }, (_, row) => {
                    const guess = guesses[row];
                    const isDraftRow = !guess && row === draftRow;
                    const rowClasses = ["word-guess__row"];
                    if (row === shakeRow) rowClasses.push("word-guess__row--shake");
                    if (row === revealingRow) rowClasses.push("word-guess__row--revealing");
                    return (
                        <div key={row} className={rowClasses.join(" ")}>
                            {Array.from({ length: WORD_LENGTH }, (_, col) => {
                                const letter = guess?.letters[col] ?? (isDraftRow ? draft[col] : undefined);
                                const state = guess?.states[col];
                                const classes = ["word-guess__tile"];
                                if (state) classes.push(`word-guess__tile--${state}`);
                                else if (isDraftRow && draft[col]) classes.push("word-guess__tile--draft");
                                if (isDraftRow && draft[col] && col === draft.length - 1) {
                                    classes.push("word-guess__tile--pop");
                                }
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
                                    <span
                                        key={col}
                                        className={classes.join(" ")}
                                        style={row === revealingRow ? { animationDelay: `${col * 60}ms` } : undefined}
                                        role="img"
                                        aria-label={tileLabel}
                                    >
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
            <input
                className="word-guess__input"
                type="text"
                inputMode="text"
                enterKeyHint="enter"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={WORD_LENGTH}
                value={draft}
                aria-label="Enter a five-letter guess"
                placeholder="Tap to type"
                onChange={(event) => {
                    setDraft(
                        event.target.value
                            .replace(/[^a-z]/gi, "")
                            .toUpperCase()
                            .slice(0, WORD_LENGTH),
                    );
                    setMessage("");
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        submit();
                    }
                }}
                disabled={finished}
            />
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
                    {"ZXCVBNM".split("").map((letter) => {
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
                <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                    <button
                        type="button"
                        className="btn btn--sm border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white"
                        onClick={() => startRound(mode)}
                    >
                        Play again
                    </button>
                    <button type="button" className="btn btn--sm" onClick={shareSummary}>
                        Copy result
                    </button>
                </div>
            )}
        </div>
    );
}
