import { act, fireEvent, render, screen } from "@testing-library/react";
import Minesweeper, {
    type Board,
    chordReveal,
    DIFFICULTIES,
    emptyBoard,
    isSolved,
    MINE_COUNT,
    MINESWEEPER_BEST_KEY,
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

describe("chordReveal", () => {
    test("is a no-op when adjacent flag count does not match the cell number", () => {
        const board = boardWithMines([idx(0, 0)]);
        const cell = board[idx(1, 1)];
        if (cell) cell.revealed = true;
        // No flags placed, adjacent count is 1 -> mismatch, nothing revealed.
        const result = chordReveal(board, idx(1, 1));
        expect(result.hitMine).toBe(false);
        expect(result.board.filter((c) => c.revealed)).toHaveLength(1);
    });

    test("floods safe neighbors when the flag count matches", () => {
        const board = boardWithMines([idx(0, 0), idx(8, 8)]);
        const center = board[idx(1, 1)];
        if (center) center.revealed = true;
        const flag = board[idx(0, 0)];
        if (flag) flag.flagged = true;
        // Adjacent count at (1,1) is 1, matching the one flag at (0,0).
        const result = chordReveal(board, idx(1, 1));
        expect(result.hitMine).toBe(false);
        expect(result.board[idx(2, 2)]?.revealed).toBe(true);
    });

    test("reveals an unflagged mine and reports hitMine when a flag is wrong", () => {
        const board = boardWithMines([idx(0, 0), idx(0, 1)]);
        const target = board[idx(1, 1)];
        if (target) target.revealed = true;
        // Wrong flag: (0, 1) is a mine but the flag goes on a safe neighbor.
        const wrong = board[idx(1, 2)];
        if (wrong) wrong.flagged = true;
        // Adjacent count at (1,1) is 2; place one correct flag too.
        const correct = board[idx(0, 0)];
        if (correct) correct.flagged = true;
        const result = chordReveal(board, idx(1, 1));
        expect(result.hitMine).toBe(true);
        expect(result.board[idx(0, 1)]?.revealed).toBe(true);
    });
});

describe("difficulty presets", () => {
    test("defines beginner, intermediate, and expert presets", () => {
        expect(DIFFICULTIES.beginner).toEqual({ label: "Beginner", rows: 9, cols: 9, mines: 10 });
        expect(DIFFICULTIES.intermediate).toEqual({ label: "Intermediate", rows: 16, cols: 16, mines: 40 });
        expect(DIFFICULTIES.expert).toEqual({ label: "Expert", rows: 16, cols: 30, mines: 99 });
    });

    test("default parameters still describe the beginner board", () => {
        expect(SIZE).toBe(9);
        expect(MINE_COUNT).toBe(10);
    });

    test("plantMines and revealCell work on the expert board", () => {
        const rows = DIFFICULTIES.expert.rows;
        const cols = DIFFICULTIES.expert.cols;
        const mines = DIFFICULTIES.expert.mines;
        const board = emptyBoard(rows * cols);
        const planted = plantMines(board, Math.floor((rows * cols) / 2), Math.random, rows, cols, mines);
        expect(planted.filter((c) => c.mine)).toHaveLength(mines);
        const result = revealCell(planted, Math.floor((rows * cols) / 2), rows, cols);
        expect(result.hitMine).toBe(false);
    });
});

describe("Minesweeper upgrade UI", () => {
    afterEach(() => {
        localStorage.clear();
    });

    test("switching difficulty updates cell count and mine counter", () => {
        render(<Minesweeper />);
        expect(document.querySelectorAll(".minesweeper__cell")).toHaveLength(81);
        expect(screen.getByText("0 / 10")).toBeDefined();

        fireEvent.click(screen.getByRole("button", { name: "Intermediate" }));
        expect(document.querySelectorAll(".minesweeper__cell")).toHaveLength(256);
        expect(screen.getByText("0 / 40")).toBeDefined();

        fireEvent.click(screen.getByRole("button", { name: "Expert" }));
        expect(document.querySelectorAll(".minesweeper__cell")).toHaveLength(480);
        expect(screen.getByText("0 / 99")).toBeDefined();

        fireEvent.click(screen.getByRole("button", { name: "Beginner" }));
        expect(document.querySelectorAll(".minesweeper__cell")).toHaveLength(81);
        expect(screen.getByText("0 / 10")).toBeDefined();
    });

    test("renders difficulty buttons, Sound toggle, and best time readout", () => {
        render(<Minesweeper />);
        expect(screen.getByRole("button", { name: "Beginner" })).toHaveAttribute("aria-pressed", "true");
        expect(screen.getByRole("button", { name: "Intermediate" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Expert" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Sound off" })).toBeDefined();
        expect(screen.getByText("Best")).toBeDefined();
    });

    test("long-press on a cell with a touch pointer flags it and suppresses the click", () => {
        jest.useFakeTimers();
        try {
            render(<Minesweeper />);
            const cell = document.querySelectorAll(".minesweeper__cell")[idx(4, 4)];
            if (!cell) throw new Error("cell not found");
            fireEvent.pointerDown(cell, { pointerType: "touch", clientX: 10, clientY: 10 });
            act(() => {
                jest.advanceTimersByTime(450);
            });
            expect(cell.className).toContain("minesweeper__cell--flagged");
            fireEvent.pointerUp(cell, { pointerType: "touch", clientX: 10, clientY: 10 });
            fireEvent.click(cell);
            // The trailing click after a long-press flag must not reveal the cell.
            expect(cell.className).not.toContain("minesweeper__cell--revealed");
        } finally {
            jest.useRealTimers();
        }
    });

    test("a pointer move cancels the long-press flag timer", () => {
        jest.useFakeTimers();
        try {
            render(<Minesweeper />);
            const cell = document.querySelectorAll(".minesweeper__cell")[idx(4, 4)];
            if (!cell) throw new Error("cell not found");
            fireEvent.pointerDown(cell, { pointerType: "touch", clientX: 10, clientY: 10 });
            fireEvent.pointerMove(cell, { pointerType: "touch", clientX: 40, clientY: 10 });
            act(() => {
                jest.advanceTimersByTime(450);
            });
            expect(cell.className).not.toContain("minesweeper__cell--flagged");
            fireEvent.pointerUp(cell, { pointerType: "touch", clientX: 40, clientY: 10 });
        } finally {
            jest.useRealTimers();
        }
    });

    test("cells render lucide icons with aria-hidden while keeping aria-labels", () => {
        render(<Minesweeper />);
        const cell = document.querySelectorAll(".minesweeper__cell")[idx(4, 4)];
        if (!cell) throw new Error("cell not found");
        // Flag the cell in flag mode so the flag icon renders.
        fireEvent.click(screen.getByRole("button", { name: /Flag mode/ }));
        fireEvent.click(cell);
        expect(cell.getAttribute("aria-label")).toContain("Cell 5,5: flag");
        const icon = cell.querySelector("svg");
        expect(icon).not.toBeNull();
        expect(icon?.getAttribute("aria-hidden")).toBe("true");
    });

    test("displays a stored best time in the header", () => {
        localStorage.setItem(MINESWEEPER_BEST_KEY, JSON.stringify({ beginner: 12, intermediate: null, expert: null }));
        render(<Minesweeper />);
        expect(screen.getByText("12s")).toBeDefined();
    });

    test("winning records a best time in localStorage", () => {
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        try {
            render(<Minesweeper />);
            const cells = document.querySelectorAll(".minesweeper__cell");
            // With the sampler pinned to 0, first-clicking (4,4) plants mines
            // at indices 0-9, so every cell from 10 on is safe.
            const first = cells[idx(4, 4)];
            if (!first) throw new Error("cell not found");
            fireEvent.click(first);
            for (let i = 10; i < cells.length; i++) {
                const cell = cells[i];
                if (cell && !cell.className.includes("minesweeper__cell--revealed")) fireEvent.click(cell);
            }
            expect(screen.getByText("Cleared! Nice work.")).toBeDefined();
            const stored = JSON.parse(localStorage.getItem(MINESWEEPER_BEST_KEY) ?? "{}");
            expect(stored.beginner).toBe(0);
        } finally {
            randomSpy.mockRestore();
        }
    });

    test("chording a satisfied number in the UI reveals its neighbors", () => {
        const sampler = () => 0.37;
        const planted = plantMines(emptyBoard(), idx(4, 4), sampler);
        const opened = revealCell(planted, idx(4, 4));
        // Find a revealed numbered cell with at least one hidden mine and one
        // hidden safe neighbor.
        const chordIndex = opened.board.findIndex((cell, i) => {
            if (!cell.revealed || cell.adjacent === 0) return false;
            const ns = neighborsOf(i);
            const mineNeighbors = ns.filter((n) => opened.board[n]?.mine && !opened.board[n]?.revealed);
            const safeNeighbors = ns.filter((n) => !opened.board[n]?.mine && !opened.board[n]?.revealed);
            return mineNeighbors.length === cell.adjacent && mineNeighbors.length > 0 && safeNeighbors.length > 0;
        });
        expect(chordIndex).toBeGreaterThanOrEqual(0);
        const cell = opened.board[chordIndex];
        if (!cell) throw new Error("cell not found");
        const ns = neighborsOf(chordIndex);
        const mines = ns.filter((n) => opened.board[n]?.mine);
        const safeNeighbors = ns.filter((n) => !opened.board[n]?.mine && !opened.board[n]?.revealed);

        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0.37);
        try {
            render(<Minesweeper />);
            const cells = document.querySelectorAll(".minesweeper__cell");
            fireEvent.click(cells[idx(4, 4)] as HTMLElement);
            // Flag each adjacent mine in flag mode.
            fireEvent.click(screen.getByRole("button", { name: /Flag mode/ }));
            for (const m of mines) fireEvent.click(cells[m] as HTMLElement);
            fireEvent.click(screen.getByRole("button", { name: /Flag mode/ }));
            // Click the satisfied number to chord-reveal.
            fireEvent.click(cells[chordIndex] as HTMLElement);
            for (const safe of safeNeighbors) {
                expect((cells[safe] as HTMLElement).className).toContain("minesweeper__cell--revealed");
            }
        } finally {
            randomSpy.mockRestore();
        }
    });

    test("expert difficulty sets --ms-cols to 30 for responsive sizing", () => {
        render(<Minesweeper />);
        fireEvent.click(screen.getByRole("button", { name: "Expert" }));
        const root = document.querySelector(".minesweeper") as HTMLElement;
        expect(root.style.getPropertyValue("--ms-cols")).toBe("30");
    });

    test("a mis-flagged safe cell is marked wrong and mines are revealed on loss", () => {
        // Compute the same layout the component will produce so the test knows
        // which cells are hidden safe / hidden mine after the opening flood.
        const sampler = () => 0.37;
        const planted = plantMines(emptyBoard(), idx(4, 4), sampler);
        const opened = revealCell(planted, idx(4, 4));
        const hiddenSafe = opened.board.findIndex((c) => !c.revealed && !c.mine);
        const hiddenMine = opened.board.findIndex((c) => !c.revealed && c.mine);
        expect(hiddenSafe).toBeGreaterThanOrEqual(0);
        expect(hiddenMine).toBeGreaterThanOrEqual(0);

        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0.37);
        try {
            render(<Minesweeper />);
            const cells = document.querySelectorAll(".minesweeper__cell");
            const first = cells[idx(4, 4)];
            if (!first) throw new Error("cell not found");
            fireEvent.click(first);

            // Flag a hidden safe cell, then hit a hidden mine.
            fireEvent.click(screen.getByRole("button", { name: /Flag mode/ }));
            const safeCell = cells[hiddenSafe];
            if (!safeCell) throw new Error("cell not found");
            fireEvent.click(safeCell);
            fireEvent.click(screen.getByRole("button", { name: /Flag mode/ }));

            const mineCell = cells[hiddenMine];
            if (!mineCell) throw new Error("cell not found");
            fireEvent.click(mineCell);

            expect(screen.getByText("Boom -- you hit a mine.")).toBeDefined();
            expect(mineCell.className).toContain("minesweeper__cell--mine");
            expect(mineCell.className).toContain("minesweeper__cell--exploded");
            expect(safeCell.className).toContain("minesweeper__cell--wrong-flag");
        } finally {
            randomSpy.mockRestore();
        }
    });
});
