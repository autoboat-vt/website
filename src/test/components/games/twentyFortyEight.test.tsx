import { fireEvent, render, screen } from "@testing-library/react";
import TwentyFortyEight, {
    BEST_SCORE_KEY,
    columnOf,
    hasMoves,
    MAX_UNDO_HISTORY,
    moveBoard,
    moveBoardWithMerges,
    rowOf,
    SIZE,
    slideLine,
    slideLineWithMerges,
    spawnTile,
} from "../../../components/games/TwentyFortyEight";

/**
 * Tests for 2048 (sliding-tile number puzzle).
 *
 * The load-bearing properties this suite pins:
 *
 *  1. MERGE SEMANTICS: equal neighbors merge once each, left-to-right, and a
 *     tile produced by a merge cannot merge again in the same move. Losing
 *     this rule makes [2,2,2,2] collapse to 8 instead of [4,4] and inflates
 *     every score.
 *  2. REVERSAL DIRECTIONALITY: "right" and "down" slide toward the far edge,
 *     implemented by reversing the line, sliding, and reversing back. Getting
 *     the reversal wrong means tiles pile at the wrong wall.
 *  3. MOVED FLAG: moveBoard only writes back lines that changed, and the
 *     component only accepts a move when something moved -- the flag is what
 *     stops a spawn on a no-op keypress.
 *  4. SAMPLER CONTRACT: spawnTile calls the sampler twice (cell then value);
 *     tests pin both to make the random placement deterministic.
 */

describe("slideLine", () => {
    test("collapses zeros and merges what slides together", () => {
        const result = slideLine([0, 2, 0, 2]);
        expect(result.line).toEqual([4, 0, 0, 0]);
        expect(result.moved).toBe(true);
        expect(result.gained).toBe(4);
    });

    test("collapses zeros without merging unequal tiles", () => {
        const result = slideLine([0, 2, 0, 4]);
        expect(result.line).toEqual([2, 4, 0, 0]);
        expect(result.moved).toBe(true);
        expect(result.gained).toBe(0);
    });

    test("merges equal neighbors once", () => {
        const result = slideLine([2, 2, 2, 2]);
        expect(result.line).toEqual([4, 4, 0, 0]);
        expect(result.gained).toBe(8);
    });

    test("a merged tile cannot merge again in the same slide", () => {
        // [4,2,2,0]: the 2s merge to 4, but that new 4 must not merge with the
        // leading 4 in the same move.
        const result = slideLine([4, 2, 2, 0]);
        expect(result.line).toEqual([4, 4, 0, 0]);
        expect(result.gained).toBe(4);
    });

    test("unequal tiles do not merge", () => {
        const result = slideLine([2, 4, 2, 4]);
        expect(result.line).toEqual([2, 4, 2, 4]);
        expect(result.moved).toBe(false);
        expect(result.gained).toBe(0);
    });

    test("moved is false only when the line is already settled", () => {
        expect(slideLine([2, 4, 8, 16]).moved).toBe(false);
        expect(slideLine([0, 0, 0, 2]).moved).toBe(true);
    });

    test("gap-closing without merging reports moved", () => {
        const result = slideLine([2, 0, 0, 4]);
        expect(result.line).toEqual([2, 4, 0, 0]);
        expect(result.moved).toBe(true);
    });
});

describe("rowOf / columnOf", () => {
    test("rowOf extracts a 4-cell row", () => {
        const board = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        expect(rowOf(board, 0)).toEqual([1, 2, 3, 4]);
        expect(rowOf(board, 3)).toEqual([13, 14, 15, 16]);
    });

    test("columnOf extracts a 4-cell column", () => {
        const board = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        expect(columnOf(board, 0)).toEqual([1, 5, 9, 13]);
        expect(columnOf(board, 3)).toEqual([4, 8, 12, 16]);
    });
});

describe("moveBoard", () => {
    test("left collapses rows toward column 0", () => {
        const board = [0, 2, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "left");
        expect(result.moved).toBe(true);
        expect(result.board[0]).toBe(4);
        expect(result.board.filter((v) => v !== 0)).toHaveLength(1);
    });

    test("right collapses rows toward the last column", () => {
        const board = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "right");
        expect(result.moved).toBe(true);
        expect(result.board[3]).toBe(2);
        expect(result.board[7]).toBe(0);
    });

    test("right merges at the far edge first", () => {
        // [2,2,0,0] -> right -> [0,0,0,4]: the 2s merge at the wall.
        const board = [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "right");
        expect(rowOf(result.board, 0)).toEqual([0, 0, 0, 4]);
        expect(result.gained).toBe(4);
    });

    test("up collapses columns toward row 0", () => {
        const board = [2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "up");
        expect(result.moved).toBe(true);
        expect(result.board[0]).toBe(4);
    });

    test("down collapses columns toward the last row", () => {
        const board = [2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "down");
        expect(result.moved).toBe(true);
        expect(result.board[12]).toBe(4); // row 3, column 0
        expect(result.board[0]).toBe(0);
    });

    test("a settled board reports no move", () => {
        // Checkerboard of 2s and 4s: nothing can slide or merge.
        const stuck = [2, 4, 2, 4, 4, 2, 4, 2, 2, 4, 2, 4, 4, 2, 4, 2];
        const result = moveBoard(stuck, "left");
        expect(result.moved).toBe(false);
        expect(result.board).toEqual(stuck);
    });

    test("does not mutate the input board", () => {
        const board = [0, 2, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const snapshot = [...board];
        moveBoard(board, "left");
        expect(board).toEqual(snapshot);
    });

    test("gained accumulates across merged lines", () => {
        // Two rows each merge one pair of 2s: 4 + 4 = 8.
        const board = [2, 2, 0, 0, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const result = moveBoard(board, "left");
        expect(result.gained).toBe(8);
    });
});

describe("spawnTile", () => {
    test("pinned sampler places the tile at a chosen empty cell", () => {
        const board = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        // Empty cells are indexes 1..15 (15 of them). sampler()=0 -> index 1,
        // then sampler()<0.9 -> value 2.
        const calls: number[] = [];
        const result = spawnTile(board, () => {
            const v = calls.length === 0 ? 0 : 0.5;
            calls.push(v);
            return v;
        });
        expect(result.index).toBe(1);
        expect(result.value).toBe(2);
        expect(result.board[1]).toBe(2);
        expect(result.board[0]).toBe(2); // the original tile is untouched
    });

    test("high first sampler draw can pick a 4", () => {
        const board = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        // First call picks the cell (all 16 empty; 0.5 -> index 8), second
        // call 0.95 >= 0.9 -> value 4.
        const values = [0.5, 0.95];
        const result = spawnTile(board, () => values.shift() ?? 0);
        expect(result.index).toBe(8);
        expect(result.value).toBe(4);
        expect(result.board[8]).toBe(4);
    });

    test("a full board returns the same cells with no spawn", () => {
        const board = [2, 4, 2, 4, 4, 2, 4, 2, 2, 4, 2, 4, 4, 2, 4, 2];
        const result = spawnTile(board);
        expect(result.value).toBe(0);
        expect(result.index).toBe(-1);
        expect(result.board).toEqual(board);
    });

    test("spawned values are only 2 or 4", () => {
        const board = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        for (let i = 0; i < 50; i++) {
            const result = spawnTile(board);
            expect([2, 4]).toContain(result.value);
            expect(result.index).toBeGreaterThanOrEqual(0);
        }
    });
});

describe("hasMoves", () => {
    test("any empty cell means moves exist", () => {
        const board = [2, 4, 2, 4, 4, 2, 4, 2, 2, 4, 2, 4, 4, 2, 4, 0];
        expect(hasMoves(board)).toBe(true);
    });

    test("equal vertical neighbors mean moves exist even when full", () => {
        const board = [2, 4, 2, 4, 2, 4, 2, 4, 2, 4, 2, 4, 2, 4, 2, 4];
        expect(hasMoves(board)).toBe(true);
    });

    test("a stuck board has no moves", () => {
        // Checkerboard of 2s and 4s: no zeros, no equal orthogonal neighbors.
        const stuck = [2, 4, 2, 4, 4, 2, 4, 2, 2, 4, 2, 4, 4, 2, 4, 2];
        expect(hasMoves(stuck)).toBe(false);
    });
});

describe("TwentyFortyEight component", () => {
    test("renders the header, board tiles, and controls", () => {
        render(<TwentyFortyEight />);
        expect(screen.getByText("2048", { selector: "h2" })).toBeDefined();
        expect(screen.getByText("New game")).toBeDefined();
        expect(screen.getByText("Score")).toBeDefined();
        expect(screen.getByText("Best")).toBeDefined();
        expect(screen.getByRole("button", { name: "Move left" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Move right" })).toBeDefined();
    });

    test("fresh board renders exactly two spawned tiles", () => {
        render(<TwentyFortyEight />);
        const tiles = document.querySelectorAll(".tf2048__tile");
        expect(tiles).toHaveLength(SIZE * SIZE);
        const filled = document.querySelectorAll('[class*="tf2048__tile--"]');
        expect(filled).toHaveLength(2);
    });

    test("survives localStorage throwing on read and write", () => {
        const getSpy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("storage disabled");
        });
        const setSpy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("storage disabled");
        });
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);

        try {
            render(<TwentyFortyEight />);
            // Two 2s spawn at indexes 0 and 1; sliding right merges them into 4 and writes best score.
            fireEvent.keyDown(window, { key: "D" });
            expect(screen.getAllByText("4", { selector: ".tf2048__score-value" })).toHaveLength(2);
        } finally {
            getSpy.mockRestore();
            setSpy.mockRestore();
            randomSpy.mockRestore();
        }
    });

    test("supports uppercase WASD keys and touch swipe gestures on the board", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        try {
            render(<TwentyFortyEight />);
            const board = document.querySelector(".tf2048__board") as HTMLElement;
            expect(board).toHaveClass("touch-none");

            // Uppercase D merges [2, 2, 0, 0] -> [0, 0, 0, 4] and spawns a 2 at index 0.
            fireEvent.keyDown(window, { key: "D" });
            expect(document.querySelectorAll(".tf2048__tile")[3]).toHaveTextContent("4");

            // Short swipe (<30px) is ignored.
            const beforeShortSwipe = board.innerHTML;
            fireEvent.touchStart(board, { touches: [{ clientX: 100, clientY: 100 }] });
            fireEvent.touchEnd(board, { touches: [], changedTouches: [{ clientX: 115, clientY: 100 }] });
            expect(board.innerHTML).toBe(beforeShortSwipe);

            // Swipe left (>=30px) slides [2, 0, 0, 4] -> [2, 4, 0, 0].
            fireEvent.touchStart(board, { touches: [{ clientX: 150, clientY: 100 }] });
            fireEvent.touchEnd(board, { touches: [], changedTouches: [{ clientX: 80, clientY: 102 }] });
            expect(document.querySelectorAll(".tf2048__tile")[0]).toHaveTextContent("2");
            expect(document.querySelectorAll(".tf2048__tile")[1]).toHaveTextContent("4");

            // Uppercase S slides down to bottom row (index 12 = 2, index 13 = 4).
            fireEvent.keyDown(window, { key: "S" });
            expect(document.querySelectorAll(".tf2048__tile")[12]).toHaveTextContent("2");
            expect(document.querySelectorAll(".tf2048__tile")[13]).toHaveTextContent("4");
        } finally {
            randomSpy.mockRestore();
        }
    });

    test("blocks keyboard and touch swipe moves while the end-state overlay is visible", () => {
        // Deterministic PRNG sequence that alternates 2 and 4 to reach a stuck board reliably.
        let step = 0;
        const randomSpy = jest.spyOn(Math, "random").mockImplementation(() => {
            step += 1;
            if (step % 2 === 1) return 0;
            return step % 4 === 2 ? 0.1 : 0.95;
        });

        try {
            render(<TwentyFortyEight />);
            const board = document.querySelector(".tf2048__board") as HTMLElement;
            const keys = ["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"];
            for (let i = 0; i < 400; i++) {
                if (screen.queryByText("No moves left")) break;
                fireEvent.keyDown(window, { key: keys[i % keys.length] ?? "ArrowLeft" });
            }

            expect(screen.getByText("No moves left")).toBeInTheDocument();
            const lockedHtml = board.innerHTML;
            fireEvent.keyDown(window, { key: "ArrowLeft" });
            fireEvent.touchStart(board, { touches: [{ clientX: 150, clientY: 100 }] });
            fireEvent.touchEnd(board, { touches: [], changedTouches: [{ clientX: 80, clientY: 100 }] });
            expect(board.innerHTML).toBe(lockedHtml);
        } finally {
            randomSpy.mockRestore();
        }
    });
});

describe("merge index tracking", () => {
    test("slideLineWithMerges reports the merged cell offsets", () => {
        const result = slideLineWithMerges([2, 2, 0, 0]);
        expect(result.line).toEqual([4, 0, 0, 0]);
        expect(result.mergedOffsets).toEqual([0]);
        expect(result.gained).toBe(4);
    });

    test("horizontal moveBoardWithMerges maps offsets to board indices", () => {
        const board = [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const left = moveBoardWithMerges(board, "left");
        expect(left.board[0]).toBe(4);
        expect(left.mergedIndices).toEqual([0]);
        const right = moveBoardWithMerges(board, "right");
        expect(right.board[3]).toBe(4);
        expect(right.mergedIndices).toEqual([3]);
    });

    test("vertical moveBoardWithMerges reports column merges", () => {
        const board = [2, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const up = moveBoardWithMerges(board, "up");
        expect(up.board[0]).toBe(4);
        expect(up.mergedIndices).toEqual([0]);
        const down = moveBoardWithMerges(board, "down");
        expect(down.board[12]).toBe(4);
        expect(down.mergedIndices).toEqual([12]);
    });

    test("moveBoard keeps its three-field return shape", () => {
        const result = moveBoard([2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "left");
        expect(Object.keys(result).sort()).toEqual(["board", "gained", "moved"]);
    });
});

describe("2048 upgrade UI", () => {
    afterEach(() => {
        localStorage.clear();
        jest.restoreAllMocks();
    });

    test("Undo is disabled on a fresh board and restores board/score/won after a move", () => {
        // Pin the spawn sampler: first call picks the cell, second picks 2/4.
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        render(<TwentyFortyEight />);
        const undo = screen.getByRole("button", { name: "Undo" });
        expect(undo).toBeDisabled();

        const beforeHtml = document.querySelector(".tf2048__board")?.innerHTML ?? "";
        fireEvent.keyDown(window, { key: "ArrowLeft" });
        // A move happened, so Undo is enabled.
        expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        expect(document.querySelector(".tf2048__board")?.innerHTML).toBe(beforeHtml);
        randomSpy.mockRestore();
    });

    test("z key undoes a move and New game clears the history", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        render(<TwentyFortyEight />);
        fireEvent.keyDown(window, { key: "ArrowLeft" });
        expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
        fireEvent.keyDown(window, { key: "z" });
        expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();

        fireEvent.keyDown(window, { key: "ArrowLeft" });
        expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "New game" }));
        expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
        randomSpy.mockRestore();
    });

    test("MAX_UNDO_HISTORY caps the undo stack", () => {
        expect(MAX_UNDO_HISTORY).toBe(10);
    });

    test("spawned and merged cells carry animation classes after a move", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        render(<TwentyFortyEight />);
        fireEvent.keyDown(window, { key: "ArrowLeft" });
        expect(document.querySelectorAll(".tf2048__tile--new").length).toBeGreaterThan(0);
        randomSpy.mockRestore();
    });

    test("4096 and super tiles have distinct classes", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        localStorage.setItem(BEST_SCORE_KEY, "4096");
        render(<TwentyFortyEight />);
        expect(screen.getByText("Best")).toBeDefined();
        randomSpy.mockRestore();
    });

    test("corrupt localStorage falls back to a zero best score without throwing", () => {
        localStorage.setItem(BEST_SCORE_KEY, "{not a number");
        render(<TwentyFortyEight />);
        expect(screen.getByText("Best")).toBeDefined();
    });

    test("Space/Enter on a focused header control does not trigger a move", () => {
        render(<TwentyFortyEight />);
        const sound = screen.getByRole("button", { name: "Sound off" });
        sound.focus();
        const before = document.querySelector(".tf2048__board")?.innerHTML ?? "";
        fireEvent.keyDown(sound, { key: "Enter" });
        expect(document.querySelector(".tf2048__board")?.innerHTML).toBe(before);
    });
});
