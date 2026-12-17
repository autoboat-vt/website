import { act, fireEvent, render, screen } from "@testing-library/react";
import BlockDrop, {
    type ActivePiece,
    actionForKey,
    type Cells,
    COLS,
    clearLines,
    collides,
    dropInterval,
    type GameState,
    ghostRow,
    holdPiece,
    levelFor,
    makeBag,
    mergePiece,
    NEXT_PREVIEW_COUNT,
    ROTATIONS,
    ROWS,
    rotateCells,
    scoreLines,
    stepGravity,
    tryRotate,
    tryRotateCcw,
} from "../../../components/games/BlockDrop";
import { BLOCK_DROP_BEST_KEY } from "../../../components/games/gameStorage";

/**
 * Tests for Block Drop (falling-blocks game).
 *
 * The load-bearing properties this suite pins:
 *
 *  1. ROTATION TABLE: `ROTATIONS` is precomputed at module load. If the
 *     normalization or the rotate function drifts, every piece renders and
 *     collides wrong with no error -- wall checks silently break.
 *  2. COLLISION SEMANTICS: cells above the top (negative row) collide only
 *     with walls, never with the board, or a fresh spawn over a partial stack
 *     would immediately lock and the game would be unplayable.
 *  3. LOCK + CLEAR + SCORE CHAIN: stepGravity ties gravity, locking, line
 *     clearing, leveling, and queue refill into one state transition. These
 *     tests construct GameState by hand because the module keeps its
 *     fresh-state helpers private.
 *  4. QUEUE IMMUTABILITY: stepGravity must not mutate the state it was given
 *     (React updaters must be pure; StrictMode double-invokes them, and a
 *     mutated queue would consume a piece twice).
 */

/** Empty board: flat ROWS*COLS array of zeros. */
function emptyBoard(): number[] {
    return new Array<number>(ROWS * COLS).fill(0);
}

/** A piece at rotation 0 placed at the given row/col. */
function piece(pieceIdx: number, row: number, col: number): ActivePiece {
    return { piece: pieceIdx, rotation: 0, row, col };
}

/** Builds a GameState with the given board, current piece, and queue. */
function state(board: number[], current: ActivePiece | null, nextQueue: number[]): GameState {
    return { board, current, nextQueue, score: 0, lines: 0, level: 1, over: false };
}

describe("rotateCells", () => {
    test("rotates 90 degrees clockwise around the origin", () => {
        // [r, c] -> [c, -r]. Inputs with nonzero rows avoid JS -0, which the
        // raw rotation returns for 0-valued coordinates (normalization in the
        // ROTATIONS table is what cleans that up for real pieces).
        expect(rotateCells([[2, 1]])).toEqual([[1, -2]]);
        expect(rotateCells([[1, 3]])).toEqual([[3, -1]]);
    });

    test("four rotations return to the original cell set", () => {
        const original: Cells = [
            [0, 1],
            [1, 1],
            [2, 1],
        ];
        let cells: Cells = original;
        for (let i = 0; i < 4; i++) cells = rotateCells(cells);
        const key = (cs: Cells) =>
            cs
                .map(([r, c]) => `${r},${c}`)
                .sort()
                .join(" ");
        expect(key(cells)).toBe(key(original));
    });
});

describe("ROTATIONS table", () => {
    test("every piece has exactly 4 rotation states", () => {
        for (const states of ROTATIONS) {
            expect(states).toHaveLength(4);
        }
    });

    test("every rotation is normalized to non-negative offsets", () => {
        for (const states of ROTATIONS) {
            for (const cells of states) {
                for (const [r, c] of cells) {
                    expect(r).toBeGreaterThanOrEqual(0);
                    expect(c).toBeGreaterThanOrEqual(0);
                }
            }
        }
    });

    test("each rotation state has exactly 4 cells", () => {
        for (const states of ROTATIONS) {
            for (const cells of states) {
                expect(cells).toHaveLength(4);
            }
        }
    });

    test("O piece rotations are all identical", () => {
        const oStates = ROTATIONS[1] ?? [];
        const key = (cells: Cells) =>
            cells
                .map(([r, c]) => `${r},${c}`)
                .sort()
                .join(" ");
        const first = key(oStates[0] ?? []);
        for (const cells of oStates) {
            expect(key(cells)).toBe(first);
        }
    });

    test("I piece has distinct horizontal and vertical states", () => {
        const iStates = ROTATIONS[0] ?? [];
        const key = (cells: Cells) =>
            cells
                .map(([r, c]) => `${r},${c}`)
                .sort()
                .join(" ");
        const keys = iStates.map(key);
        expect(new Set(keys).size).toBe(2); // horizontal + vertical, twice each
    });
});

describe("collides", () => {
    test("left wall", () => {
        // O piece at col -1 puts a cell at column -1.
        expect(collides(emptyBoard(), piece(1, 5, -1))).toBe(true);
    });

    test("right wall", () => {
        // I piece at rotation 0 spans 4 columns; at col COLS-3 it overflows.
        expect(collides(emptyBoard(), piece(0, 5, COLS - 3))).toBe(true);
    });

    test("floor", () => {
        // Any piece pushed past the last row.
        expect(collides(emptyBoard(), piece(1, ROWS, 0))).toBe(true);
    });

    test("stacked blocks", () => {
        const board = emptyBoard();
        const bottomRow = (ROWS - 1) * COLS;
        for (let c = 0; c < COLS; c++) board[bottomRow + c] = 1;
        // O piece one row above the full bottom row.
        expect(collides(board, piece(1, ROWS - 2, 0))).toBe(true);
    });

    test("free space does not collide", () => {
        expect(collides(emptyBoard(), piece(2, 5, 4))).toBe(false);
    });

    test("cells above the top do not collide with the board, only walls", () => {
        const board = emptyBoard();
        const topRow = 0;
        for (let c = 0; c < COLS; c++) board[topRow + c] = 1;
        // A piece entirely above row 0 sees the filled top row only through
        // its negative-row cells, which must be ignored by the stack check.
        expect(collides(board, piece(1, -2, 4))).toBe(false);
        // ...but the wall check still applies to those same cells.
        expect(collides(board, piece(1, -2, -1))).toBe(true);
    });
});

describe("mergePiece", () => {
    test("writes 1-based piece ids into the flat board", () => {
        const board = emptyBoard();
        // T piece is index 2, so its cells hold id 3.
        const merged = mergePiece(board, piece(2, 5, 4));
        const cells = ROTATIONS[2]?.[0] ?? [];
        for (const [dr, dc] of cells) {
            expect(merged[(5 + dr) * COLS + (4 + dc)]).toBe(3);
        }
        expect(merged.filter((cell) => cell === 3)).toHaveLength(4);
    });

    test("does not mutate the input board", () => {
        const board = emptyBoard();
        mergePiece(board, piece(2, 5, 4));
        expect(board.every((cell) => cell === 0)).toBe(true);
    });

    test("negative-row cells are skipped without throwing", () => {
        expect(() => mergePiece(emptyBoard(), piece(2, -2, 4))).not.toThrow();
    });
});

describe("clearLines", () => {
    test("removes full rows and prepends empties", () => {
        const board = emptyBoard();
        const bottomRow = (ROWS - 1) * COLS;
        for (let c = 0; c < COLS; c++) board[bottomRow + c] = 1;
        const result = clearLines(board);
        expect(result.cleared).toBe(1);
        expect(result.board).toHaveLength(ROWS * COLS);
        // The full row is gone and an empty row is prepended; rows above
        // shift down by one (old row ROWS-2 is now at ROWS-1).
        expect(result.board.filter((cell) => cell === 1)).toHaveLength(0);
        expect(result.board[bottomRow + 0]).toBe(0);
        expect(result.board[0]).toBe(0);
    });

    test("partial rows are kept", () => {
        const board = emptyBoard();
        const bottomRow = (ROWS - 1) * COLS;
        for (let c = 0; c < COLS; c++) board[bottomRow + c] = 1;
        board[bottomRow] = 0; // one gap: not a full line
        const result = clearLines(board);
        expect(result.cleared).toBe(0);
        expect(result.board).toEqual(board);
    });

    test("clears multiple full rows", () => {
        const board = emptyBoard();
        for (const r of [ROWS - 1, ROWS - 2, ROWS - 3]) {
            for (let c = 0; c < COLS; c++) board[r * COLS + c] = 2;
        }
        const result = clearLines(board);
        expect(result.cleared).toBe(3);
        expect(result.board.filter((cell) => cell === 2)).toHaveLength(0);
    });
});

describe("scoring and levels", () => {
    test("scoreLines uses the classic line-value table", () => {
        expect(scoreLines(0, 1)).toBe(0);
        expect(scoreLines(1, 1)).toBe(100);
        expect(scoreLines(2, 1)).toBe(300);
        expect(scoreLines(3, 1)).toBe(500);
        expect(scoreLines(4, 1)).toBe(800);
        expect(scoreLines(5, 1)).toBe(0); // beyond the table: impossible, but 0
    });

    test("scoreLines scales with level", () => {
        expect(scoreLines(1, 2)).toBe(200);
        expect(scoreLines(4, 3)).toBe(2400);
    });

    test("levelFor steps every 10 lines", () => {
        expect(levelFor(0)).toBe(1);
        expect(levelFor(9)).toBe(1);
        expect(levelFor(10)).toBe(2);
        expect(levelFor(19)).toBe(2);
        expect(levelFor(20)).toBe(3);
    });

    test("dropInterval floors at 80ms", () => {
        expect(dropInterval(1)).toBe(1000);
        expect(dropInterval(2)).toBe(910);
        expect(dropInterval(11)).toBe(100);
        expect(dropInterval(50)).toBe(80);
    });
});

describe("makeBag", () => {
    test("identity shuffle yields the seven piece indices in order", () => {
        expect(makeBag((items) => items)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    });

    test("contains each piece exactly once", () => {
        const bag = makeBag();
        expect([...bag].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    });
});

describe("stepGravity", () => {
    test("lowers the piece one row when space is free", () => {
        const before = state(emptyBoard(), piece(2, 5, 4), [0, 1]);
        const after = stepGravity(before);
        expect(after.current?.row).toBe(6);
        expect(after.current?.col).toBe(4);
        expect(after.current?.piece).toBe(2);
        expect(after.board).toEqual(before.board);
    });

    test("locks at the floor and pulls the next piece", () => {
        const board = emptyBoard();
        const before = state(board, piece(1, ROWS - 2, 0), [2, 3]);
        const after = stepGravity(before);
        expect(after.current).not.toBeNull();
        expect(after.current?.piece).toBe(2); // first queue entry spawned
        expect(after.lines).toBe(0);
        expect(after.score).toBe(0);
        // O piece (id 2) landed on the bottom two rows, columns 0-1.
        expect(after.board[(ROWS - 1) * COLS + 0]).toBe(2);
        expect(after.board[(ROWS - 1) * COLS + 1]).toBe(2);
        expect(after.board[(ROWS - 2) * COLS + 0]).toBe(2);
        expect(after.board[(ROWS - 2) * COLS + 1]).toBe(2);
    });

    test("locking a completed row clears and scores it", () => {
        const board = emptyBoard();
        const bottomRow = (ROWS - 1) * COLS;
        for (let c = 0; c < COLS; c++) board[bottomRow + c] = 1;
        // Leave a 2-wide gap for the O piece, columns 4-5.
        board[bottomRow + 4] = 0;
        board[bottomRow + 5] = 0;
        const before = state(board, piece(1, ROWS - 2, 4), [2, 3]);
        const after = stepGravity(before);
        expect(after.lines).toBe(1);
        expect(after.score).toBe(100);
        // The O's upper row (ROWS-2) is only partially filled by the piece:
        // columns 4-5 hold id 2 there and survive the clear, shifted down.
        // The completed bottom row is gone entirely.
        expect(after.board.filter((cell) => cell === 1)).toHaveLength(0);
        expect(after.board.filter((cell) => cell === 2)).toHaveLength(2);
        // After clearing one row, the old ROWS-2 row now sits at ROWS-1.
        expect(after.board[(ROWS - 1) * COLS + 4]).toBe(2);
        expect(after.board[(ROWS - 1) * COLS + 5]).toBe(2);
    });

    test("game over when the spawn point is blocked", () => {
        const board = emptyBoard();
        // Row 1 filled except one gap at column 9 (so the lock below cannot
        // complete a row -- a clear would prepend an empty row right at the
        // spawn point and undo the block). The T piece at row 0 already sits
        // on the stack: lowering collides, so it locks with a cell at (0,4).
        // The next piece (I, spawn row 0 cols 3-6) then collides with it.
        for (let c = 0; c < COLS; c++) board[1 * COLS + c] = c === 9 ? 0 : 1;
        const before = state(board, piece(2, 0, 3), [0, 1]);
        const after = stepGravity(before);
        expect(after.over).toBe(true);
        expect(after.current).toBeNull();
    });

    test("a finished game is a no-op returning the same reference", () => {
        const before = state(emptyBoard(), piece(2, 5, 4), [0, 1]);
        const finished: GameState = { ...before, over: true };
        expect(stepGravity(finished)).toBe(finished);
    });

    test("does not mutate the input state's queue", () => {
        // Regression: refill used to return the same array when the queue was
        // long enough, and stepGravity's shift() then consumed a piece from
        // the PREVIOUS state -- a StrictMode double-invocation would eat two.
        const before = state(emptyBoard(), piece(1, ROWS - 2, 0), [2, 3, 4]);
        const queueBefore = [...before.nextQueue];
        stepGravity(before);
        expect(before.nextQueue).toEqual(queueBefore);
    });

    test("refills a short queue so two pieces are always upcoming", () => {
        const before = state(emptyBoard(), piece(1, ROWS - 2, 0), [2]);
        const after = stepGravity(before);
        expect(after.nextQueue.length).toBeGreaterThanOrEqual(2);
        // The O's queue [2] is refilled: piece 2 spawns, and the bag appends.
        expect(after.current?.piece).toBe(2);
    });
});

describe("actionForKey", () => {
    test("arrow keys map to the same actions as before", () => {
        expect(actionForKey("ArrowLeft")).toBe("left");
        expect(actionForKey("ArrowRight")).toBe("right");
        expect(actionForKey("ArrowUp")).toBe("rotate");
        expect(actionForKey("ArrowDown")).toBe("softDrop");
        expect(actionForKey(" ")).toBe("hardDrop");
    });

    test("WASD maps to the arrow-key actions", () => {
        expect(actionForKey("a")).toBe("left");
        expect(actionForKey("d")).toBe("right");
        expect(actionForKey("w")).toBe("rotate");
        expect(actionForKey("s")).toBe("softDrop");
    });

    test("WASD is matched case-insensitively so Caps Lock still moves", () => {
        expect(actionForKey("A")).toBe("left");
        expect(actionForKey("D")).toBe("right");
        expect(actionForKey("W")).toBe("rotate");
        expect(actionForKey("S")).toBe("softDrop");
    });

    test("unrelated keys return null", () => {
        expect(actionForKey("Enter")).toBeNull();
        expect(actionForKey("q")).toBeNull();
        expect(actionForKey("ArrowUp")).toBe("rotate");
        expect(actionForKey("ArrowLeft")).toBe("left");
        expect(actionForKey("Escape")).toBeNull();
    });
});

describe("BlockDrop component", () => {
    test("renders the start overlay and board before play", () => {
        render(<BlockDrop />);
        expect(screen.getByText("Start game")).toBeDefined();
        expect(screen.getByRole("img", { name: "Block Drop board" })).toBeDefined();
    });

    test("WASD keys drive the piece after the game starts", () => {
        // The window key listener is the only thing wiring keys to actions, so
        // a keymap that never reaches move() would pass the pure-key tests and
        // still leave WASD dead in the browser.
        render(<BlockDrop />);
        fireEvent.click(screen.getByText("Start game"));
        const boardBefore = screen.getByRole("img", { name: "Block Drop board" }).innerHTML;
        fireEvent.keyDown(window, { key: "a" });
        expect(screen.getByRole("img", { name: "Block Drop board" }).innerHTML).not.toBe(boardBefore);
    });

    test("Pause/Resume button is disabled before start and after game over", () => {
        render(<BlockDrop />);
        const pauseResume = screen.getByRole("button", { name: "Resume" });
        expect(pauseResume).toBeDisabled();

        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();

        // Hard-drop pieces until the stack reaches the top and triggers game over.
        for (let i = 0; i < 30; i++) {
            if (screen.queryByText(/Game over/i)) break;
            fireEvent.keyDown(window, { key: " " });
        }

        expect(screen.getByText(/Game over/i)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Pause|Resume/ })).toBeDisabled();
    });

    test("Space/Enter on focused buttons and keys while paused do not hard-drop or move the piece", () => {
        render(<BlockDrop />);
        const board = screen.getByRole("img", { name: "Block Drop board" });

        // Before start: Space does not move anything.
        const beforeStartHtml = board.innerHTML;
        fireEvent.keyDown(window, { key: " " });
        expect(board.innerHTML).toBe(beforeStartHtml);

        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const pauseBtn = screen.getByRole("button", { name: "Pause" });
        pauseBtn.focus();

        // Space on a focused button must not trigger hardDrop via window listener.
        const whileRunningHtml = board.innerHTML;
        fireEvent.keyDown(pauseBtn, { key: " " });
        expect(board.innerHTML).toBe(whileRunningHtml);

        // Enter on Restart button must not trigger anything on window listener.
        const restartBtn = screen.getByRole("button", { name: "Restart" });
        restartBtn.focus();
        fireEvent.keyDown(restartBtn, { key: "Enter" });
        expect(board.innerHTML).toBe(whileRunningHtml);

        // Pause the game and verify arrow keys / Space do not change the board.
        fireEvent.click(pauseBtn);
        expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
        const pausedHtml = board.innerHTML;
        fireEvent.keyDown(window, { key: "ArrowLeft" });
        fireEvent.keyDown(window, { key: " " });
        expect(board.innerHTML).toBe(pausedHtml);
    });
});

describe("ghostRow", () => {
    test("returns the lowest non-colliding row above the floor", () => {
        const board = emptyBoard();
        // T piece at row 0, rotation 0: shape is 2 rows tall, so the piece
        // rests with its bottom row at ROWS-1, i.e. row ROWS-2.
        const row = ghostRow(board, piece(2, 0, 3));
        expect(row).toBe(ROWS - 2);
        expect(collides(board, { ...piece(2, row, 3), row: row + 1 })).toBe(true);
    });

    test("stops on top of an existing stack", () => {
        const board = emptyBoard();
        const stackTop = 10;
        for (let c = 0; c < COLS; c++) board[stackTop * COLS + c] = 1;
        const row = ghostRow(board, piece(1, 0, 0));
        expect(row).toBe(stackTop - 2);
    });
});

describe("holdPiece", () => {
    test("stores the current piece and spawns the next one without mutating the queue", () => {
        const before = state(emptyBoard(), piece(2, 5, 4), [0, 1, 3]);
        const queueBefore = [...before.nextQueue];
        const after = holdPiece(before);
        expect(after.held).toBe(2);
        expect(after.current?.piece).toBe(0);
        expect(after.current?.rotation).toBe(0);
        expect(after.current?.row).toBe(0);
        expect(after.canHold).toBe(false);
        expect(after.nextQueue.length).toBeGreaterThanOrEqual(3);
        expect(before.nextQueue).toEqual(queueBefore);
        // The spawned piece came off the front of the queue.
        expect(after.nextQueue[0]).toBe(1);
    });

    test("swaps the current piece with the held one", () => {
        const before: GameState = { ...state(emptyBoard(), piece(4, 5, 4), [0, 1, 3]), held: 6, canHold: true };
        const after = holdPiece(before);
        expect(after.held).toBe(4);
        expect(after.current?.piece).toBe(6);
        expect(after.current?.rotation).toBe(0);
        expect(after.current?.row).toBe(0);
        expect(after.canHold).toBe(false);
    });

    test("a second hold before locking is ignored and returns the same state", () => {
        const before = state(emptyBoard(), piece(2, 5, 4), [0, 1, 3]);
        const after = holdPiece(before);
        const second = holdPiece(after);
        expect(second).toBe(after);
    });

    test("stepGravity resets canHold when a piece locks", () => {
        const board = emptyBoard();
        const before: GameState = { ...state(board, piece(1, ROWS - 2, 0), [2, 3, 4]), canHold: false };
        const after = stepGravity(before);
        expect(after.canHold).toBe(true);
    });
});

describe("tryRotate wall kicks", () => {
    test("kicks an I piece two cells away from the right wall", () => {
        const board = emptyBoard();
        // Vertical I (rotation 1, one column wide) two columns from the right
        // edge: rotating to the 4-wide horizontal needs a 2-cell left kick.
        const verticalI: ActivePiece = { piece: 0, rotation: 1, row: 4, col: COLS - 2 };
        expect(collides(board, verticalI)).toBe(false);
        const rotated = tryRotate(verticalI, board);
        expect(rotated).not.toEqual(verticalI);
        expect(rotated.rotation).toBe(2);
        expect(rotated.col).toBe(COLS - 4);
        expect(collides(board, rotated)).toBe(false);
    });

    test("returns the same piece unchanged when no rotation fits", () => {
        const board = emptyBoard();
        // Fill everything around a 1-wide pit: no rotation can fit anywhere.
        for (let r = 0; r < ROWS; r++) {
            for (let c = 0; c < COLS; c++) board[r * COLS + c] = 1;
        }
        // Clear column 0 for the whole height so a vertical I fits, but a
        // horizontal I cannot.
        for (let r = 0; r < ROWS; r++) board[r * COLS + 0] = 0;
        const verticalI: ActivePiece = { piece: 0, rotation: 1, row: 4, col: 0 };
        expect(collides(board, verticalI)).toBe(false);
        expect(tryRotate(verticalI, board)).toEqual(verticalI);
    });
    test("tryRotateCcw rotates counter-clockwise with wall kicks", () => {
        const board = emptyBoard();
        const verticalI: ActivePiece = { piece: 0, rotation: 1, row: 4, col: COLS - 2 };
        const ccw = tryRotateCcw(verticalI, board);
        expect(ccw.rotation).toBe(0);
        expect(ccw.col).toBe(COLS - 4);
        expect(collides(board, ccw)).toBe(false);
    });
});

describe("hold and rotation key bindings", () => {
    test("c, C, and Shift map to hold; z maps to rotateCcw; x maps to rotate; Enter returns null", () => {
        expect(actionForKey("c")).toBe("hold");
        expect(actionForKey("C")).toBe("hold");
        expect(actionForKey("Shift")).toBe("hold");
        expect(actionForKey("z")).toBe("rotateCcw");
        expect(actionForKey("Z")).toBe("rotateCcw");
        expect(actionForKey("x")).toBe("rotate");
        expect(actionForKey("Enter")).toBeNull();
    });
});

describe("BlockDrop upgrade UI", () => {
    afterEach(() => {
        localStorage.clear();
        jest.useRealTimers();
    });

    test("renders Hold, Best, five Next previews, level progress meter, and a Sound toggle", () => {
        render(<BlockDrop />);
        expect(screen.getByRole("heading", { name: "Hold" })).toBeDefined();
        expect(screen.getByRole("heading", { name: "Best" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Sound off" })).toBeDefined();
        expect(screen.getByLabelText("Level progress: 0 of 10 lines")).toBeDefined();
        const previews = document.querySelectorAll(".block-drop__preview-slot");
        expect(previews).toHaveLength(NEXT_PREVIEW_COUNT);
        expect(document.querySelectorAll(".block-drop__wing--next .block-drop__cell--filled")).toHaveLength(
            NEXT_PREVIEW_COUNT * 4,
        );
    });

    test("shows a ghost piece on the board after starting", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        expect(document.querySelectorAll(".block-drop__cell--ghost").length).toBeGreaterThan(0);
    });

    test("clicking Hold holds the piece, dims the Hold slot, and disables Hold until lock", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const holdButton = screen.getByRole("button", { name: /Hold/ });
        expect(holdButton).toBeEnabled();
        expect(document.querySelector(".block-drop__wing-well--used")).toBeNull();
        fireEvent.click(holdButton);
        expect(screen.getByRole("button", { name: /Hold/ })).toBeDisabled();
        expect(document.querySelector(".block-drop__wing-well--used")).not.toBeNull();
    });

    test("persists the high score to localStorage after a hard drop", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        fireEvent.keyDown(window, { key: " " });
        const stored = JSON.parse(localStorage.getItem(BLOCK_DROP_BEST_KEY) ?? "{}");
        expect(stored.highScore).toBeGreaterThan(0);
    });

    test("Space on a focused toolbar button does not hard-drop", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const sound = screen.getByRole("button", { name: "Sound off" });
        sound.focus();
        const board = screen.getByRole("img", { name: "Block Drop board" });
        const before = board.innerHTML;
        fireEvent.keyDown(sound, { key: " " });
        expect(board.innerHTML).toBe(before);
    });

    test("swiping up on the board holds the active piece", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const board = screen.getByRole("img", { name: "Block Drop board" });
        fireEvent.pointerDown(board, { clientX: 100, clientY: 120 });
        fireEvent.pointerMove(board, { clientX: 102, clientY: 60 });
        fireEvent.pointerUp(board, { clientX: 102, clientY: 60 });
        expect(screen.getByRole("button", { name: /Hold/ })).toBeDisabled();
        expect(document.querySelector(".block-drop__wing-well--used")).not.toBeNull();
    });

    test("dragging horizontally on the board shifts the piece without rotating on release", () => {
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const board = screen.getByRole("img", { name: "Block Drop board" });
        const startHtml = board.innerHTML;
        fireEvent.pointerDown(board, { clientX: 100, clientY: 100 });
        fireEvent.pointerMove(board, { clientX: 124, clientY: 100 });
        const shiftedHtml = board.innerHTML;
        expect(shiftedHtml).not.toBe(startHtml);
        fireEvent.pointerUp(board, { clientX: 124, clientY: 100 });
        expect(board.innerHTML).toBe(shiftedHtml);
    });

    test("touch pad repeat slides while held and avoids double-firing on trailing click", () => {
        jest.useFakeTimers();
        render(<BlockDrop />);
        fireEvent.click(screen.getByRole("button", { name: "Start game" }));
        const board = screen.getByRole("img", { name: "Block Drop board" });
        const leftBtn = screen.getByRole("button", { name: "Move left" });

        // Quick tap: pointerDown moves once, pointerUp + click must not move twice.
        const beforeTap = board.innerHTML;
        fireEvent.pointerDown(leftBtn, { pointerType: "touch", button: 0 });
        const afterDown = board.innerHTML;
        expect(afterDown).not.toBe(beforeTap);
        fireEvent.pointerUp(leftBtn, { pointerType: "touch" });
        fireEvent.click(leftBtn);
        expect(board.innerHTML).toBe(afterDown);

        // Hold past DAS (140ms) + ARR (48ms): piece continues moving left cleanly.
        const rightBtn = screen.getByRole("button", { name: "Move right" });
        fireEvent.pointerDown(rightBtn, { pointerType: "touch", button: 0 });
        const afterHoldStart = board.innerHTML;
        act(() => {
            jest.advanceTimersByTime(200);
        });
        expect(board.innerHTML).not.toBe(afterHoldStart);
        fireEvent.pointerLeave(rightBtn, { pointerType: "touch" });
        const afterRelease = board.innerHTML;
        act(() => {
            jest.advanceTimersByTime(150);
        });
        expect(board.innerHTML).toBe(afterRelease);
    });
});
