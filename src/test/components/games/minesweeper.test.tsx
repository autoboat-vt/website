import { act, fireEvent, render, screen } from "@testing-library/react";
import Minesweeper, {
    type Board,
    emptyBoard,
    isSolved,
    MINE_COUNT,
    neighborMines,
    neighborsOf,
    plantMines,
    revealCell,
    SIZE,
} from "../../../components/games/Minesweeper";

/**
 * Tests for Minesweeper.
 *
 * The load-bearing properties this suite pins:
 *
 *  1. FIRST-CLICK SAFETY: plantMines excludes the clicked cell and its
 *     neighbors, so the opening reveal is never a loss and always has room
 *     to flood. Losing this rule makes the game a coin flip.
 *  2. FLOOD FILL: revealing a zero-count cell cascades to every connected
 *     zero-count region and its border cells, but stops at flags and mines.
 *  3. NO INPUT MUTATION: plantMines and revealCell return copies. React
 *     state updates must be pure; mutating the prior board breaks
 *     StrictMode's double-invocation and time-travel debugging.
 */

/** A board index for row r, column c. */
const idx = (r: number, c: number) => r * SIZE + c;

/** Sets mine flags at the given indexes on a fresh board. */
function boardWithMines(indexes: number[]): Board {
    const board = emptyBoard();
    for (const i of indexes) {
        const cell = board[i];
        if (cell) cell.mine = true;
    }
    // Recompute adjacency the way plantMines does.
    for (let i = 0; i < board.length; i++) {
        const cell = board[i];
        if (cell) cell.adjacent = neighborsOf(i).filter((n) => board[n]?.mine).length;
    }
    return board;
}

/** A planted board where the sampler always picks the first candidate. */
function plantedFirstClick(firstIndex: number): Board {
    return plantMines(emptyBoard(), firstIndex, () => 0);
}

describe("neighborsOf", () => {
    test("corner cell has 2 neighbors... on a corner", () => {
        // Top-left corner (0,0): neighbors are (0,1) and (1,0) and (1,1).
        expect(neighborsOf(idx(0, 0))).toEqual([idx(0, 1), idx(1, 0), idx(1, 1)]);
    });

    test("edge cell has 5 neighbors", () => {
        // Top edge, column 4: 5 in-bounds neighbors.
        expect(neighborsOf(idx(0, 4))).toHaveLength(5);
    });

    test("center cell has 8 neighbors", () => {
        expect(neighborsOf(idx(4, 4))).toHaveLength(8);
    });

    test("never includes the cell itself", () => {
        for (let i = 0; i < SIZE * SIZE; i++) {
            expect(neighborsOf(i)).not.toContain(i);
        }
    });
});

describe("plantMines", () => {
    test("places exactly MINE_COUNT mines", () => {
        const board = plantedFirstClick(idx(4, 4));
        expect(board.filter((cell) => cell.mine)).toHaveLength(MINE_COUNT);
    });

    test("keeps the first-click zone mine-free", () => {
        const first = idx(0, 0);
        const board = plantedFirstClick(first);
        const forbidden = new Set([first, ...neighborsOf(first)]);
        for (const i of forbidden) {
            expect(board[i]?.mine).toBe(false);
        }
    });

    test("recomputes adjacency counts for every cell", () => {
        const board = plantedFirstClick(idx(4, 4));
        for (let i = 0; i < board.length; i++) {
            expect(board[i]?.adjacent).toBe(neighborMines(board, i));
        }
    });

    test("does not mutate the input board", () => {
        const board = emptyBoard();
        plantMines(board, idx(4, 4), () => 0);
        expect(board.every((cell) => !cell.mine)).toBe(true);
    });
});

describe("revealCell", () => {
    test("revealing a numbered cell reveals only that cell", () => {
        const board = boardWithMines([idx(0, 0)]);
        // Cell (1,1) neighbors the mine at (0,0): adjacent count 1.
        const result = revealCell(board, idx(1, 1));
        expect(result.hitMine).toBe(false);
        expect(result.board[idx(1, 1)]?.revealed).toBe(true);
        expect(result.board.filter((cell) => cell.revealed)).toHaveLength(1);
    });

    test("revealing a zero cell floods the connected region", () => {
        // One mine in the far corner; the opposite corner is zero-adjacent and
        // floods a large region bounded by the mine's neighbors.
        const board = boardWithMines([idx(0, 0)]);
        const result = revealCell(board, idx(8, 8));
        expect(result.hitMine).toBe(false);
        // Every non-mine cell except the mine's neighbors (which are numbered
        // border cells) gets revealed by the flood.
        const revealed = result.board.filter((cell) => cell.revealed).length;
        expect(revealed).toBeGreaterThan(50);
        expect(revealed).toBeLessThan(81);
    });

    test("flood fill stops at numbered borders, not just at mines", () => {
        // Mine at (0,0); its neighbor (1,1) has adjacent 1 and is a border.
        const board = boardWithMines([idx(0, 0)]);
        const result = revealCell(board, idx(8, 8));
        expect(result.board[idx(1, 1)]?.revealed).toBe(true); // border IS revealed
        expect(result.board[idx(0, 0)]?.revealed).toBe(false); // the mine is not
    });

    test("revealing a mine hits and reveals only that cell", () => {
        const board = boardWithMines([idx(4, 4)]);
        const result = revealCell(board, idx(4, 4));
        expect(result.hitMine).toBe(true);
        expect(result.board[idx(4, 4)]?.revealed).toBe(true);
        expect(result.board.filter((cell) => cell.revealed)).toHaveLength(1);
    });

    test("a flagged cell is protected from reveal", () => {
        const board = boardWithMines([idx(0, 0)]);
        const target = board[idx(8, 8)];
        if (target) target.flagged = true;
        const result = revealCell(board, idx(8, 8));
        expect(result.board[idx(8, 8)]?.revealed).toBe(false);
        expect(result.board).toBe(board); // early return, same reference
    });

    test("an already-revealed cell is a no-op", () => {
        const board = boardWithMines([idx(0, 0)]);
        const once = revealCell(board, idx(1, 1));
        const twice = revealCell(once.board, idx(1, 1));
        expect(twice.board).toBe(once.board);
    });

    test("does not mutate the input board", () => {
        const board = boardWithMines([idx(0, 0)]);
        revealCell(board, idx(8, 8));
        expect(board.every((cell) => !cell.revealed)).toBe(true);
    });
});

describe("isSolved", () => {
    test("a fresh board is not solved", () => {
        expect(isSolved(emptyBoard())).toBe(false);
    });

    test("all non-mine cells revealed is solved", () => {
        const board = boardWithMines([idx(0, 0)]);
        for (const cell of board) {
            if (!cell.mine) cell.revealed = true;
        }
        expect(isSolved(board)).toBe(true);
    });

    test("mines stay unrevealed in a solved board", () => {
        const board = boardWithMines([idx(0, 0)]);
        for (const cell of board) {
            if (!cell.mine) cell.revealed = true;
        }
        expect(board[idx(0, 0)]?.revealed).toBe(false);
        expect(isSolved(board)).toBe(true);
    });
});

describe("Minesweeper component", () => {
    test("renders the header, flag toggle, and all 81 cells", () => {
        render(<Minesweeper />);
        expect(screen.getByText("Minesweeper", { selector: "h2" })).toBeDefined();
        expect(screen.getByText("Flag mode off")).toBeDefined();
        expect(screen.getByText("New game")).toBeDefined();
        const cells = document.querySelectorAll(".minesweeper__cell");
        expect(cells).toHaveLength(SIZE * SIZE);
        expect(screen.getByText("0 / 10")).toBeDefined();
    });

    test("first click reveals a region and plants mines safely", () => {
        render(<Minesweeper />);
        const firstCell = document.querySelectorAll(".minesweeper__cell")[idx(4, 4)];
        if (!firstCell) throw new Error("cell not found");
        fireEvent.click(firstCell);
        // The first click must never end the game.
        expect(screen.queryByText("Boom -- you hit a mine.")).toBeNull();
        // And it reveals more than one cell (the flood).
        const revealed = document.querySelectorAll(".minesweeper__cell--revealed");
        expect(revealed.length).toBeGreaterThan(1);
    });

    test("flag mode toggle changes the button label and aria-pressed", () => {
        render(<Minesweeper />);
        const toggle = screen.getByRole("button", { name: /Flag mode/ });
        expect(toggle.getAttribute("aria-pressed")).toBe("false");
        fireEvent.click(toggle);
        expect(screen.getByText("Flag mode on")).toBeDefined();
        expect(toggle.getAttribute("aria-pressed")).toBe("true");
    });

    test("clicking a flagged cell on a new board does not plant mines or start the clock", () => {
        jest.useFakeTimers();
        try {
            render(<Minesweeper />);
            const cell = document.querySelectorAll(".minesweeper__cell")[idx(2, 2)] as HTMLElement;

            // Flag the cell via right-click before any reveal.
            fireEvent.contextMenu(cell);
            expect(cell).toHaveClass("minesweeper__cell--flagged");
            expect(screen.getByText("1 / 10")).toBeInTheDocument();

            // Clicking the flagged cell with Flag mode off must be a no-op.
            fireEvent.click(cell);
            expect(document.querySelectorAll(".minesweeper__cell--revealed")).toHaveLength(0);

            act(() => {
                jest.advanceTimersByTime(3000);
            });
            expect(screen.getByText("0s")).toBeInTheDocument();
        } finally {
            jest.useRealTimers();
        }
    });
});
