import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * Block Drop, a Tetris-style falling-block game.
 *
 * Naming: "Tetris" is a trademark of The Tetris Company, so the page and route
 * use a descriptive name. The falling-block mechanic itself is not
 * protectable; the brand name is.
 *
 * Pure, DOM-free game logic is exported for unit tests:
 * - `ROTATIONS` / `collides` / `mergePiece` / `clearLines` / `scoreLines`
 * - `makeBag` (7-bag randomizer), `stepGravity`, `dropInterval`, `levelFor`
 *
 * The board is a flat array of ROWS*COLS cells; 0 is empty, otherwise the cell
 * holds the 1-based piece id, which is also the color class index.
 */

export const COLS = 10;
export const ROWS = 20;

/** Base shapes as [row, col] offsets, normalized to non-negative coordinates. */
const BASE_SHAPES: readonly (readonly [number, number][])[] = [
    [
        [0, 0],
        [0, 1],
        [0, 2],
        [0, 3],
    ], // I
    [
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1],
    ], // O
    [
        [0, 1],
        [1, 0],
        [1, 1],
        [1, 2],
    ], // T
    [
        [0, 2],
        [1, 0],
        [1, 1],
        [1, 2],
    ], // L
    [
        [0, 0],
        [1, 0],
        [1, 1],
        [1, 2],
    ], // J
    [
        [0, 1],
        [0, 2],
        [1, 0],
        [1, 1],
    ], // S
    [
        [0, 0],
        [0, 1],
        [1, 1],
        [1, 2],
    ], // Z
];

export type Cells = [number, number][];

function normalizeCells(cells: readonly (readonly [number, number])[]): Cells {
    const minR = Math.min(...cells.map(([r]) => r));
    const minC = Math.min(...cells.map(([, c]) => c));
    return cells.map(([r, c]) => [r - minR, c - minC] as [number, number]);
}

/** Rotates cell offsets  90 degrees clockwise around the origin. */
export function rotateCells(cells: readonly (readonly [number, number])[]): Cells {
    return cells.map(([r, c]) => [c, -r] as [number, number]);
}

/**
 * All four rotation states per piece, each normalized. Indexing is
 * ROTATIONS[pieceIndex][rotationIndex]. The O piece's four states are all the
 * same 2x2 square, which is correct: rotating an O changes nothing.
 */
export const ROTATIONS: readonly Cells[][] = BASE_SHAPES.map((base) => {
    const states: Cells[] = [normalizeCells(base)];
    let current = base;
    for (let i = 0; i < 3; i++) {
        current = rotateCells(current);
        states.push(normalizeCells(current));
    }
    return states;
});

function cellsFor(piece: number, rotation: number): Cells {
    const pieceRotations = ROTATIONS[piece] ?? [];
    const count = pieceRotations.length;
    if (count === 0) return [];
    const index = ((rotation % count) + count) % count;
    return pieceRotations[index] ?? [];
}

/** A piece's position on the board and its current rotation index. */
export interface ActivePiece {
    piece: number; // index into ROTATIONS
    rotation: number;
    row: number;
    col: number;
}

/**
 * True if the piece at its position overlaps a filled cell, a wall, or the
 * floor. Cells above the top (negative row) only collide with walls.
 */
export function collides(board: readonly number[], piece: ActivePiece): boolean {
    const cells = cellsFor(piece.piece, piece.rotation);
    for (const [dr, dc] of cells) {
        const r = piece.row + dr;
        const c = piece.col + dc;
        if (c < 0 || c >= COLS || r >= ROWS) return true;
        if (r >= 0 && board[r * COLS + c] !== 0) return true;
    }
    return false;
}

/**
 * Writes the piece's id into a copy of the board. Cells above the top are
 * skipped, so a freshly spawned piece renders partially until it falls.
 */
export function mergePiece(board: readonly number[], piece: ActivePiece): number[] {
    const next = [...board];
    const cells = cellsFor(piece.piece, piece.rotation);
    for (const [dr, dc] of cells) {
        const r = piece.row + dr;
        const c = piece.col + dc;
        if (r >= 0 && r < ROWS && c >= 0 && c < COLS) {
            next[r * COLS + c] = piece.piece + 1;
        }
    }
    return next;
}

/**
 * Removes every full row, shifting the rows above down. Returns the new board
 * and how many rows cleared.
 */
export function clearLines(board: readonly number[]): { board: number[]; cleared: number } {
    const rows = chunkBoard(board);
    const kept = rows.filter((row) => row.some((cell) => cell === 0));
    const cleared = rows.length - kept.length;
    if (cleared === 0) return { board: [...board], cleared: 0 };
    const fresh: number[][] = Array.from({ length: cleared }, () => new Array<number>(COLS).fill(0));
    return { board: [...fresh, ...kept].flat(), cleared };
}

function chunkBoard(board: readonly number[]): number[][] {
    const rows: number[][] = [];
    for (let r = 0; r < ROWS; r++) {
        rows.push([...board.slice(r * COLS, r * COLS + COLS)]);
    }
    return rows;
}

/** Classic scoring: 100/300/500/800 for 1/2/3/4 lines, times the level. */
export function scoreLines(lines: number, level: number): number {
    const table = [0, 100, 300, 500, 800];
    return (table[lines] ?? 0) * level;
}

/**
 * The 7-bag randomizer: all seven pieces appear before any repeats. Accepts a
 * shuffle function so tests can pin the sequence.
 */
export function makeBag(shuffle: <T>(items: T[]) => T[] = fisherYates): number[] {
    return shuffle([0, 1, 2, 3, 4, 5, 6]);
}

function fisherYates<T>(items: T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const temp = copy[i] as T;
        copy[i] = copy[j] as T;
        copy[j] = temp;
    }
    return copy;
}

/** Milliseconds per gravity step at a level (levels start at 1). */
export function dropInterval(level: number): number {
    return Math.max(80, 1000 - (level - 1) * 90);
}

/** Level from total lines cleared: 10 lines per level. */
export function levelFor(lines: number): number {
    return Math.floor(lines / 10) + 1;
}

export interface GameState {
    board: number[];
    current: ActivePiece | null;
    nextQueue: number[]; // upcoming piece indices
    score: number;
    lines: number;
    level: number;
    over: boolean;
}

function spawnPiece(piece: number): ActivePiece {
    const cells = cellsFor(piece, 0);
    const width = cells.length > 0 ? Math.max(...cells.map(([, c]) => c)) + 1 : 0;
    return { piece, rotation: 0, row: 0, col: Math.floor((COLS - width) / 2) };
}

function emptyBoard(): number[] {
    return new Array<number>(ROWS * COLS).fill(0);
}

/** Refills the queue so it always holds at least two upcoming pieces. */
function refill(queue: number[]): number[] {
    // Always a fresh array: stepGravity shifts from the result, and mutating
    // the previous state's queue breaks React's pure-updater contract (a
    // StrictMode double-invocation would consume a piece twice).
    return queue.length >= 2 ? [...queue] : [...queue, ...makeBag()];
}

function freshState(): GameState {
    const [first, ...rest] = makeBag();
    return {
        board: emptyBoard(),
        current: first === undefined ? null : spawnPiece(first),
        nextQueue: refill(rest),
        score: 0,
        lines: 0,
        level: 1,
        over: false,
    };
}

/** One lockstep gravity step: move down, or lock the piece if it cannot. */
export function stepGravity(state: GameState): GameState {
    if (state.over || !state.current) return state;
    const lowered: ActivePiece = { ...state.current, row: state.current.row + 1 };
    if (!collides(state.board, lowered)) {
        return { ...state, current: lowered };
    }
    // Lock: merge, clear lines, then pull the next piece from the queue.
    const merged = mergePiece(state.board, state.current);
    const { board, cleared } = clearLines(merged);
    const lines = state.lines + cleared;
    const level = levelFor(lines);
    const score = state.score + scoreLines(cleared, level);
    const nextQueue = refill(state.nextQueue);
    const nextPiece = nextQueue.shift();
    const spawned = nextPiece === undefined ? null : spawnPiece(nextPiece);
    if (spawned && collides(board, spawned)) {
        return { board, current: null, nextQueue, score, lines, level, over: true };
    }
    return { board, current: spawned, nextQueue, score, lines, level, over: false };
}

function shift(piece: ActivePiece, dc: number): ActivePiece {
    return { ...piece, col: piece.col + dc };
}

function tryRotate(piece: ActivePiece, board: readonly number[]): ActivePiece {
    const rotations = ROTATIONS[piece.piece] ?? [];
    if (rotations.length === 0) return piece;
    const rotated: ActivePiece = { ...piece, rotation: (piece.rotation + 1) % rotations.length };
    if (!collides(board, rotated)) return rotated;
    // Basic wall kick: nudge left, then right, before giving up.
    for (const dc of [-1, 1]) {
        const nudged = shift(rotated, dc);
        if (!collides(board, nudged)) return nudged;
    }
    return piece;
}

export type MoveAction = "left" | "right" | "rotate" | "softDrop" | "hardDrop";

/** Keyboard bindings: arrow keys and WASD, plus space to hard drop. */
const KEY_ACTIONS: Record<string, MoveAction> = {
    ArrowLeft: "left",
    ArrowRight: "right",
    ArrowUp: "rotate",
    ArrowDown: "softDrop",
    a: "left",
    d: "right",
    w: "rotate",
    s: "softDrop",
    " ": "hardDrop",
};

/**
 * Resolve a `KeyboardEvent.key` to a game action, or null for unrelated keys.
 * Single-character keys are matched case-insensitively so Caps Lock or Shift
 * still moves the piece.
 */
export function actionForKey(key: string): MoveAction | null {
    const normalized = key.length === 1 ? key.toLowerCase() : key;
    return KEY_ACTIONS[normalized] ?? null;
}

export default function BlockDrop() {
    const [state, setState] = useState<GameState>(freshState);
    const [running, setRunning] = useState(false);
    const [started, setStarted] = useState(false);

    const start = useCallback(() => {
        setState(freshState());
        setRunning(true);
        setStarted(true);
    }, []);

    // Gravity loop. The interval is keyed on the level only, so it survives
    // unrelated state changes and speeds up exactly when the level does.
    useEffect(() => {
        if (!running || state.over) return;
        const interval = setInterval(() => {
            setState((prev) => stepGravity(prev));
        }, dropInterval(state.level));
        return () => clearInterval(interval);
    }, [running, state.over, state.level]);

    const move = useCallback(
        (action: MoveAction) => {
            if (!running) return;
            setState((prev) => {
                if (prev.over || !prev.current) return prev;
                switch (action) {
                    case "left": {
                        const moved = shift(prev.current, -1);
                        return collides(prev.board, moved) ? prev : { ...prev, current: moved };
                    }
                    case "right": {
                        const moved = shift(prev.current, 1);
                        return collides(prev.board, moved) ? prev : { ...prev, current: moved };
                    }
                    case "rotate":
                        return { ...prev, current: tryRotate(prev.current, prev.board) };
                    case "softDrop":
                        return stepGravity(prev);
                    case "hardDrop": {
                        let piece = prev.current;
                        for (let guard = 0; guard < ROWS + 4; guard++) {
                            const lowered = { ...piece, row: piece.row + 1 };
                            if (collides(prev.board, lowered)) break;
                            piece = lowered;
                        }
                        return stepGravity({ ...prev, current: piece });
                    }
                }
            });
        },
        [running],
    );

    // Physical keyboard support, window-level so no focused input is needed.
    // preventDefault stops the page from scrolling on arrow and space keys.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (!running || state.over) return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const target = event.target;
            if (
                (event.key === " " || event.key === "Enter") &&
                target instanceof Element &&
                target.closest("button, a, input, select, textarea")
            ) {
                return;
            }
            const action = actionForKey(event.key);
            if (!action) return;
            event.preventDefault();
            move(action);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [running, state.over, move]);

    // Board plus the current piece, computed for rendering only.
    const displayBoard = useMemo(
        () => (state.current && !state.over ? mergePiece(state.board, state.current) : state.board),
        [state],
    );

    const nextPreview = useMemo(() => {
        const pieceIndex = state.nextQueue[0];
        if (pieceIndex === undefined) return null;
        const cells = cellsFor(pieceIndex, 0);
        if (cells.length === 0) return null;
        const rows = Math.max(...cells.map(([r]) => r)) + 1;
        const cols = Math.max(...cells.map(([, c]) => c)) + 1;
        const grid = new Array<number>(rows * cols).fill(0);
        for (const [r, c] of cells) {
            grid[r * cols + c] = pieceIndex + 1;
        }
        return { grid, rows, cols };
    }, [state.nextQueue]);

    const gameOver = started && state.over;

    return (
        <div className="block-drop">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Block Drop</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Stack falling pieces and fill rows to clear them. Arrow keys or WASD move and rotate; space drops the
                piece straight down. Ten lines clears a level.
            </p>
            <div className="block-drop__layout">
                <div className="block-drop__board" role="img" aria-label="Block Drop board">
                    {chunkBoard(displayBoard).map((row, r) => (
                        <div key={r} className="block-drop__row">
                            {row.map((cell, c) => (
                                <span
                                    key={c}
                                    className={`block-drop__cell${cell ? ` block-drop__cell--${cell}` : ""}`}
                                />
                            ))}
                        </div>
                    ))}
                    {(!started || gameOver) && (
                        <div className="block-drop__overlay">
                            {gameOver && (
                                <p className="block-drop__overlay-text" role="status" aria-live="polite">
                                    Game over -- score {state.score}
                                </p>
                            )}
                            <button
                                type="button"
                                className="btn btn--sm border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white"
                                onClick={start}
                            >
                                {gameOver ? "Play again" : "Start game"}
                            </button>
                        </div>
                    )}
                </div>
                <div className="block-drop__side">
                    <div className="block-drop__panel">
                        <h3 className="block-drop__label">Score</h3>
                        <p className="block-drop__value">{state.score}</p>
                    </div>
                    <div className="block-drop__panel">
                        <h3 className="block-drop__label">Lines</h3>
                        <p className="block-drop__value">{state.lines}</p>
                    </div>
                    <div className="block-drop__panel">
                        <h3 className="block-drop__label">Level</h3>
                        <p className="block-drop__value">{state.level}</p>
                    </div>
                    {nextPreview && (
                        <div className="block-drop__panel">
                            <h3 className="block-drop__label">Next</h3>
                            <div className="block-drop__preview">
                                {chunkGrid(nextPreview.grid, nextPreview.rows, nextPreview.cols).map((row, r) => (
                                    <div key={r} className="block-drop__row">
                                        {row.map((cell, c) => (
                                            <span
                                                key={c}
                                                className={`block-drop__cell block-drop__cell--preview${cell ? ` block-drop__cell--${cell}` : ""}`}
                                            />
                                        ))}
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                    <div className="flex flex-col gap-2">
                        <button
                            type="button"
                            className="btn btn--sm"
                            disabled={!started || state.over}
                            onClick={() => setRunning((prev) => !prev)}
                        >
                            {running ? "Pause" : "Resume"}
                        </button>
                        <button type="button" className="btn btn--sm" onClick={start}>
                            Restart
                        </button>
                    </div>
                </div>
            </div>
            {/* On-screen controls for touch devices; the window key listener
                covers physical keyboards. */}
            <div className="block-drop__controls">
                <button type="button" className="btn btn--sm" onClick={() => move("left")} aria-label="Move left">
                    Left
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("rotate")} aria-label="Rotate piece">
                    Rotate
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("right")} aria-label="Move right">
                    Right
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("softDrop")} aria-label="Soft drop">
                    Down
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("hardDrop")} aria-label="Hard drop">
                    Drop
                </button>
            </div>
        </div>
    );
}

function chunkGrid(grid: readonly number[], rows: number, cols: number): number[][] {
    const out: number[][] = [];
    for (let r = 0; r < rows; r++) {
        out.push([...grid.slice(r * cols, r * cols + cols)]);
    }
    return out;
}
