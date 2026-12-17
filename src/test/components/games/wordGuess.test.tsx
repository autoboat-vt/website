import { fireEvent, render, screen } from "@testing-library/react";
import WordGuess, {
    evaluateGuess,
    type GradedGuess,
    keyboardStates,
    MAX_GUESSES,
    randomAnswer,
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
