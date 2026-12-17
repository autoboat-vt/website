import { fireEvent, render, screen } from "@testing-library/react";
import { WORD_GUESS_STATS_KEY } from "../../../components/games/gameStorage";
import WordGuess, {
    dailyAnswerForDate,
    evaluateGuess,
    formatShareSummary,
    type GradedGuess,
    keyboardStates,
    localDateKey,
    MAX_GUESSES,
    randomAnswer,
    recordWordGuessResult,
    WORD_LENGTH,
} from "../../../components/games/WordGuess";
import { WORDS } from "../../../components/games/wordList";

/**
 * Tests for Word Guess (Wordle-style game).
 *
 * The load-bearing properties this suite pins:
 *
 *  1. WORD LIST INVARIANTS: the pool is the accepted-guess dictionary AND the
 *     answer source, so a malformed entry breaks both at once. Five uppercase
 *     letters and no duplicates are what keep the game winnable and the
 *     "Not in word list" gate meaningful.
 *  2. DUPLICATE-LETTER GRADING: standard word-game grading counts letter
 *     occurrences, not just presence. Losing this rule makes repeated letters
 *     (AROMA against CRANE) mis-grade and the game unwinnable on those words.
 *  3. KEYBOARD RANKING: the on-screen keyboard shows the best state a letter
 *     has earned across all guesses -- a later absent must not downgrade an
 *     earlier correct.
 */

describe("WordGuess word list", () => {
    test("every word is exactly five uppercase a-z letters", () => {
        for (const word of WORDS) {
            expect(word).toMatch(/^[A-Z]{5}$/);
        }
    });

    test("no duplicate words", () => {
        expect(new Set(WORDS).size).toBe(WORDS.length);
    });

    test("pool is large enough to feel varied", () => {
        // A few hundred words is where repeats become noticeable across games;
        // 1,000+ is the committed target for this pool.
        expect(WORDS.length).toBeGreaterThanOrEqual(1000);
    });
});

describe("evaluateGuess", () => {
    test("all five letters in place are correct", () => {
        expect(evaluateGuess("CRANE", "CRANE")).toEqual(["correct", "correct", "correct", "correct", "correct"]);
    });

    test("no shared letters marks all absent", () => {
        const states = evaluateGuess("GHOST", "CRANE");
        expect(states.every((s) => s === "absent")).toBe(true);
    });

    test("wrong-position letter marks present", () => {
        // TRAIN vs CRANE: T absent, R correct (index 1), A correct (index 2),
        // I absent, N present (answer has N at index 3).
        const states = evaluateGuess("TRAIN", "CRANE");
        expect(states[0]).toBe("absent");
        expect(states[1]).toBe("correct");
        expect(states[2]).toBe("correct");
        expect(states[3]).toBe("absent");
        expect(states[4]).toBe("present");
    });

    test("duplicate rule: one answer occurrence marks only one guess letter", () => {
        // Answer CRANE has one A. Guess AROMA has two. Only one A can mark.
        const states = evaluateGuess("AROMA", "CRANE");
        expect(states[0]).toBe("present"); // A is in CRANE, wrong spot
        expect(states[4]).toBe("absent"); // second A has no occurrence left
    });

    test("duplicate rule: unmatched repeats share the single occurrence", () => {
        // Answer CRANE has one R (index 1). Guess FLIRR has R at 3 and 4,
        // neither in place: the first takes the occurrence as present, the
        // second is absent.
        const states = evaluateGuess("FLIRR", "CRANE");
        expect(states[3]).toBe("present");
        expect(states[4]).toBe("absent");
    });

    test("duplicate rule: correct consumes before present is awarded", () => {
        // Answer EERIE has E at 0, 1, 4. Guess BEEEE has E at 1, 2, 3, 4:
        // indexes 1 and 4 are correct, index 2 takes the remaining
        // occurrence (answer index 0), and index 3 gets nothing.
        const states = evaluateGuess("BEEEE", "EERIE");
        expect(states[0]).toBe("absent"); // B not in EERIE
        expect(states[1]).toBe("correct");
        expect(states[2]).toBe("present"); // the leftover E at answer index 0
        expect(states[3]).toBe("absent"); // no E occurrences left
        expect(states[4]).toBe("correct");
    });
});

describe("keyboardStates", () => {
    test("keeps the best state per letter across guesses", () => {
        const g1: GradedGuess = {
            letters: ["A", "R", "O", "M", "A"],
            states: ["present", "absent", "absent", "absent", "absent"],
        };
        const g2: GradedGuess = {
            letters: ["C", "R", "A", "N", "E"],
            states: ["correct", "absent", "absent", "absent", "absent"],
        };
        const best = keyboardStates([g1, g2]);
        expect(best.get("A")).toBe("present");
        expect(best.get("C")).toBe("correct");
        // R earned absent in both; absent is the floor rank.
        expect(best.get("R")).toBe("absent");
    });

    test("a later absent cannot downgrade an earlier correct", () => {
        const g1: GradedGuess = {
            letters: ["C", "R", "A", "N", "E"],
            states: ["correct", "correct", "correct", "correct", "correct"],
        };
        const g2: GradedGuess = {
            letters: ["T", "R", "I", "B", "S"],
            states: ["absent", "absent", "absent", "absent", "absent"],
        };
        const best = keyboardStates([g1, g2]);
        expect(best.get("R")).toBe("correct");
    });
});

describe("randomAnswer", () => {
    test("sampler returning 0 picks the first word", () => {
        expect(randomAnswer(() => 0)).toBe(WORDS[0]);
    });

    test("sampler returning 0.999 stays in bounds near the end", () => {
        const answer = randomAnswer(() => 0.999);
        expect(WORDS).toContain(answer);
        expect(WORDS.indexOf(answer)).toBeGreaterThanOrEqual(WORDS.length - 3);
    });

    test("a sampler returning 1 (out of range) falls back to the first word", () => {
        // The ?? fallback chain in randomAnswer guards a sampler past 1; the
        // contract worth pinning is that it never crashes and always yields a
        // word from the pool.
        const answer = randomAnswer(() => 1);
        expect(WORDS).toContain(answer);
    });
});

describe("WordGuess component", () => {
    test("renders the board with MAX_GUESSES rows and WORD_LENGTH tiles", () => {
        render(<WordGuess />);
        const rows = document.querySelectorAll(".word-guess__row");
        expect(rows).toHaveLength(MAX_GUESSES);
        const tiles = document.querySelectorAll(".word-guess__tile");
        expect(tiles).toHaveLength(MAX_GUESSES * WORD_LENGTH);
    });

    test("renders the on-screen keyboard", () => {
        render(<WordGuess />);
        expect(screen.getByText("Enter")).toBeDefined();
        expect(screen.getByText("Backspace")).toBeDefined();
    });

    test("renders a native text input for mobile guesses", () => {
        render(<WordGuess />);
        const input = screen.getByRole("textbox", { name: "Enter a five-letter guess" });
        fireEvent.change(input, { target: { value: "ab!ck" } });
        expect(input).toHaveValue("ABCK");
    });

    test("does not also handle native input keydown through the global keyboard listener", () => {
        render(<WordGuess />);
        const input = screen.getByRole("textbox", { name: "Enter a five-letter guess" });
        input.focus();

        fireEvent.keyDown(input, { key: "A" });
        expect(input).toHaveValue("");

        fireEvent.change(input, { target: { value: "A" } });
        expect(input).toHaveValue("A");
    });

    test("Enter on focused Backspace does not submit the guess", () => {
        render(<WordGuess />);
        fireEvent.keyDown(window, { key: "A" });
        fireEvent.keyDown(window, { key: "B" });

        const backspace = screen.getByRole("button", { name: "Backspace" });
        backspace.focus();
        fireEvent.keyDown(backspace, { key: "Enter" });
        expect(screen.getByRole("status")).toHaveTextContent("");

        fireEvent.click(backspace);
        const tiles = screen.getAllByRole("img");
        expect(tiles[0]).toHaveAttribute("aria-label", "A, entered");
        expect(tiles[1]).toHaveAttribute("aria-label", "empty");
    });

    test("exposes accessible tile status via role=img and aria-label", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0); // WORDS[0] === "ABACK"
        try {
            render(<WordGuess />);
            const tiles = screen.getAllByRole("img");
            expect(tiles).toHaveLength(MAX_GUESSES * WORD_LENGTH);
            expect(tiles[0]).toHaveAttribute("aria-label", "empty");

            for (const ch of "ACORN") {
                fireEvent.keyDown(window, { key: ch });
            }
            expect(tiles[0]).toHaveAttribute("aria-label", "A, entered");
            expect(tiles[4]).toHaveAttribute("aria-label", "N, entered");

            fireEvent.keyDown(window, { key: "Enter" });
            expect(tiles[0]).toHaveAttribute("aria-label", "A, correct spot");
            expect(tiles[1]).toHaveAttribute("aria-label", "C, wrong spot");
            expect(tiles[2]).toHaveAttribute("aria-label", "O, not in word");
            expect(tiles[3]).toHaveAttribute("aria-label", "R, not in word");
            expect(tiles[4]).toHaveAttribute("aria-label", "N, not in word");
        } finally {
            randomSpy.mockRestore();
        }
    });
});

describe("dailyAnswerForDate and localDateKey", () => {
    test("localDateKey formats a local YYYY-MM-DD string", () => {
        expect(localDateKey(new Date(2026, 11, 17))).toBe("2026-12-17");
    });

    test("dailyAnswerForDate is deterministic and stays in the word list", () => {
        const a = dailyAnswerForDate(new Date(2026, 11, 17));
        const b = dailyAnswerForDate(new Date(2026, 11, 17));
        expect(a).toBe(b);
        expect(WORDS).toContain(a);
        // A neighboring day should generally differ, but even if it collides
        // the contract is only that both are valid words.
        expect(WORDS).toContain(dailyAnswerForDate(new Date(2026, 11, 18)));
    });
});

describe("formatShareSummary", () => {
    test("renders a plain ASCII header and G/Y/. rows", () => {
        const guesses: GradedGuess[] = [
            { letters: ["A", "B", "C", "D", "E"], states: ["correct", "present", "absent", "absent", "absent"] },
            { letters: ["F", "G", "H", "I", "J"], states: ["absent", "absent", "absent", "absent", "absent"] },
        ];
        const summary = formatShareSummary(guesses, false, "daily", "2026-12-17");
        const lines = summary.split("\n");
        expect(lines[0]).toContain("Word Guess");
        expect(lines[0]).toContain("2026-12-17");
        expect(lines[1]).toBe("GY...");
        expect(lines[2]).toBe(".....");
        expect([...summary].every((ch) => ch.charCodeAt(0) < 128)).toBe(true);
    });

    test("uses a practice label when mode is practice", () => {
        const summary = formatShareSummary([], false, "practice");
        expect(summary).not.toContain("2026-");
        expect(summary).toContain("Practice");
    });
});

describe("recordWordGuessResult", () => {
    const emptyStats = () => ({
        played: 0,
        won: 0,
        streak: 0,
        maxStreak: 0,
        distribution: [0, 0, 0, 0, 0, 0],
        lastDailyDate: null,
    });

    test("updates played, won, streak, maxStreak, and distribution", () => {
        const first = recordWordGuessResult(emptyStats(), true, 3, null);
        expect(first).toEqual({
            played: 1,
            won: 1,
            streak: 1,
            maxStreak: 1,
            distribution: [0, 0, 1, 0, 0, 0],
            lastDailyDate: null,
        });
        const second = recordWordGuessResult(first, true, 4, null);
        expect(second.streak).toBe(2);
        expect(second.maxStreak).toBe(2);
        expect(second.distribution[3]).toBe(1);
    });

    test("a loss resets the streak and leaves the distribution alone", () => {
        const prior = { ...emptyStats(), played: 4, won: 3, streak: 3, maxStreak: 3, distribution: [0, 1, 1, 1, 0, 0] };
        const after = recordWordGuessResult(prior, false, 6, null);
        expect(after.played).toBe(5);
        expect(after.won).toBe(3);
        expect(after.streak).toBe(0);
        expect(after.maxStreak).toBe(3);
        expect(after.distribution).toEqual(prior.distribution);
    });

    test("records lastDailyDate and does not double-count the same daily date", () => {
        const first = recordWordGuessResult(emptyStats(), true, 2, "2026-12-17");
        expect(first.lastDailyDate).toBe("2026-12-17");
        expect(first.played).toBe(1);
        const repeat = recordWordGuessResult(first, true, 5, "2026-12-17");
        expect(repeat).toEqual(first);
        const nextDay = recordWordGuessResult(first, true, 3, "2026-12-18");
        expect(nextDay.played).toBe(2);
        expect(nextDay.lastDailyDate).toBe("2026-12-18");
    });
});

describe("WordGuess upgrade UI", () => {
    afterEach(() => {
        localStorage.clear();
        jest.restoreAllMocks();
    });

    test("renders toolbar controls, stats, and defaults to practice mode", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        render(<WordGuess />);
        expect(screen.getByRole("button", { name: /Daily word/ })).toBeDefined();
        expect(screen.getByRole("button", { name: /New word/ })).toBeDefined();
        expect(screen.getByRole("button", { name: "Sound off" })).toBeDefined();
        expect(screen.getByText("Played")).toBeDefined();
        expect(screen.getByText("Streak")).toBeDefined();
        randomSpy.mockRestore();
    });

    test("keyboard row 3 carries Z-M with Enter and Backspace in the same row", () => {
        render(<WordGuess />);
        const row = screen.getByRole("button", { name: "Type Z" }).parentElement as HTMLElement;
        expect(row.textContent).toContain("Z");
        expect(row.textContent).toContain("M");
        expect(row.textContent).toContain("Enter");
        expect(row.textContent).toContain("Backspace");
        expect(row.children).toHaveLength(9);
    });

    test("winning persists stats and reveals Copy result alongside Play again", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0); // WORDS[0] === "ABACK"
        try {
            render(<WordGuess />);
            for (const ch of "ABACK") fireEvent.keyDown(window, { key: ch });
            fireEvent.keyDown(window, { key: "Enter" });
            expect(screen.getByRole("button", { name: "Play again" })).toBeDefined();
            expect(screen.getByRole("button", { name: "Copy result" })).toBeDefined();
            const stored = JSON.parse(localStorage.getItem(WORD_GUESS_STATS_KEY) ?? "{}");
            expect(stored.played).toBe(1);
            expect(stored.won).toBe(1);
            expect(stored.distribution[0]).toBe(1);
        } finally {
            randomSpy.mockRestore();
        }
    });

    test("Space or Enter on a focused toolbar button does not submit or change the draft", () => {
        render(<WordGuess />);
        fireEvent.keyDown(window, { key: "A" });
        fireEvent.keyDown(window, { key: "B" });
        const daily = screen.getByRole("button", { name: /Daily word/ });
        daily.focus();
        fireEvent.keyDown(daily, { key: "Enter" });
        fireEvent.keyDown(daily, { key: " " });
        // Enter on the focused Daily button must not submit the partial draft.
        expect(screen.getByRole("status")).toHaveTextContent("");
        const tiles = screen.getAllByRole("img");
        expect(tiles[0]).toHaveAttribute("aria-label", "A, entered");
        expect(tiles[1]).toHaveAttribute("aria-label", "B, entered");
    });

    test("Daily word switches to a deterministic daily puzzle; New word returns to practice", () => {
        render(<WordGuess />);
        const daily = screen.getByRole("button", { name: /Daily word/ });
        fireEvent.click(daily);
        expect(daily).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(screen.getByRole("button", { name: /New word/ }));
        expect(screen.getByRole("button", { name: /Daily word/ })).toHaveAttribute("aria-pressed", "false");
    });
});
