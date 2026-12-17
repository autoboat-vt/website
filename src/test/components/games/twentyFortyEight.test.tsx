import { render, screen } from "@testing-library/react";
import TwentyFortyEight, {
    columnOf,
    hasMoves,
    moveBoard,
    rowOf,
    SIZE,
    slideLine,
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
});
