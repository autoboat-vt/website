import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GameSoundToggle, useGameSound } from "./GameSoundToggle";
import { playGameSound } from "./gameSound";
import { type BlockDropBest, loadBlockDropBest, saveBlockDropBest } from "./gameStorage";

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
    /** Piece id (index into ROTATIONS) currently on hold, or null. */
    held?: number | null;
    /** Reset to true on every lock; false after a hold until the piece locks. */
    canHold?: boolean;
}

/** The row the active piece would land on if dropped straight down. */
export function ghostRow(board: readonly number[], piece: ActivePiece): number {
    let row = piece.row;
    for (let guard = 0; guard < ROWS + 4; guard++) {
        const next = { ...piece, row: row + 1 };
        if (collides(board, next)) break;
        row += 1;
    }
    return row;
}

/**
 * Swaps the active piece with the held one (or stores it on first use).
 *
 * `canHold` gates it to once per lock, and `nextQueue` is copied rather than
 * shifted in place so React's pure-updater contract holds.
 */
export function holdPiece(state: GameState): GameState {
    if (state.over || !state.current) return state;
    if (state.canHold === false) return state;
    const currentId = state.current.piece;
    const held = state.held ?? null;
    if (held === null) {
        const nextQueue = refill([...state.nextQueue]);
        const nextId = nextQueue.shift();
        const nextPiece = nextId === undefined ? null : spawnPiece(nextId);
        if (nextPiece && collides(state.board, nextPiece)) {
            return { ...state, current: null, nextQueue, held: currentId, canHold: false, over: true };
        }
        return { ...state, current: nextPiece, nextQueue, held: currentId, canHold: false };
    }
    const swapped = spawnPiece(held);
    if (collides(state.board, swapped)) {
        return { ...state, current: null, held: currentId, canHold: false, over: true };
    }
    return { ...state, current: swapped, held: currentId, canHold: false };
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
    return queue.length >= 4 ? [...queue] : [...queue, ...makeBag()];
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
        held: null,
        canHold: true,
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
        return { ...state, board, current: null, nextQueue, score, lines, level, over: true, canHold: true };
    }
    return { ...state, board, current: spawned, nextQueue, score, lines, level, over: false, canHold: true };
}

function shift(piece: ActivePiece, dc: number): ActivePiece {
    return { ...piece, col: piece.col + dc };
}

/** Offsets tried in order when a rotation collides in place: (dc, dr). */
const WALL_KICKS: readonly (readonly [number, number])[] = [
    [0, 0],
    [-1, 0],
    [1, 0],
    [0, -1],
    [-2, 0],
    [2, 0],
    [-1, -1],
    [1, -1],
];

export function tryRotate(piece: ActivePiece, board: readonly number[]): ActivePiece {
    const rotations = ROTATIONS[piece.piece] ?? [];
    if (rotations.length === 0) return piece;
    const nextRotation = (piece.rotation + 1) % rotations.length;
    for (const [dc, dr] of WALL_KICKS) {
        const candidate: ActivePiece = { ...piece, rotation: nextRotation, col: piece.col + dc, row: piece.row + dr };
        if (!collides(board, candidate)) return candidate;
    }
    return piece;
}

export type MoveAction = "left" | "right" | "rotate" | "softDrop" | "hardDrop" | "hold";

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
    c: "hold",
    Shift: "hold",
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
    const [best, setBest] = useState<BlockDropBest>(() => loadBlockDropBest());
    const [soundEnabled, toggleSound] = useGameSound();
    const touchStart = useRef<{ x: number; y: number; lastStepX: number; lastStepY: number } | null>(null);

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

    // Persist a new best score/level whenever either rises.
    useEffect(() => {
        if (state.score <= best.highScore && state.level <= best.maxLevel) return;
        const next: BlockDropBest = {
            highScore: Math.max(best.highScore, state.score),
            maxLevel: Math.max(best.maxLevel, state.level),
        };
        setBest(next);
        saveBlockDropBest(next);
    }, [state.score, state.level, best.highScore, best.maxLevel]);

    // Sound on line clears and game over. Refs hold the previous values so a
    // cue fires on the transition, not on every unrelated state change.
    const prevLines = useRef(state.lines);
    useEffect(() => {
        if (state.lines > prevLines.current) playGameSound("clear", soundEnabled);
        prevLines.current = state.lines;
    }, [state.lines, soundEnabled]);

    const prevOver = useRef(state.over);
    useEffect(() => {
        if (state.over && !prevOver.current) playGameSound("lose", soundEnabled);
        prevOver.current = state.over;
    }, [state.over, soundEnabled]);

    const move = useCallback(
        (action: MoveAction) => {
            if (!running) return;
            if (action === "hold") {
                setState((prev) => holdPiece(prev));
                return;
            }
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
                    case "softDrop": {
                        const next = stepGravity(prev);
                        const descended = next.current?.row === prev.current.row + 1;
                        return descended ? { ...next, score: next.score + 1 } : next;
                    }
                    case "hardDrop": {
                        let piece = prev.current;
                        for (let guard = 0; guard < ROWS + 4; guard++) {
                            const lowered = { ...piece, row: piece.row + 1 };
                            if (collides(prev.board, lowered)) break;
                            piece = lowered;
                        }
                        const distance = piece.row - prev.current.row;
                        const dropped = stepGravity({ ...prev, current: piece });
                        return { ...dropped, score: dropped.score + distance * 2 };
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

    const ghost = useMemo(() => {
        if (!started || !state.current || state.over) return null;
        const landing = ghostRow(state.board, state.current);
        const cells = mergePiece(state.board, { ...state.current, row: landing });
        return { piece: state.current.piece + 1, cells };
    }, [started, state]);

    function previewFor(pieceIndex: number | null | undefined) {
        if (pieceIndex === undefined || pieceIndex === null) return null;
        const cells = cellsFor(pieceIndex, 0);
        if (cells.length === 0) return null;
        const rows = Math.max(...cells.map(([r]) => r)) + 1;
        const cols = Math.max(...cells.map(([, c]) => c)) + 1;
        const grid = new Array<number>(rows * cols).fill(0);
        for (const [r, c] of cells) {
            grid[r * cols + c] = pieceIndex + 1;
        }
        return { grid, rows, cols };
    }

    const nextPreviews = useMemo(
        () => state.nextQueue.slice(0, 3).map((index) => previewFor(index)),
        [state.nextQueue],
    );
    const heldPreview = useMemo(() => previewFor(state.held), [state.held]);

    // Touch/pen gestures on the board: drag horizontally or down to step the
    // piece every 28px, and a short tap (< 12px movement) rotates.
    const onPointerDown = (e: React.PointerEvent) => {
        if (!running || state.over) return;
        touchStart.current = { x: e.clientX, y: e.clientY, lastStepX: e.clientX, lastStepY: e.clientY };
    };

    const onPointerMove = (e: React.PointerEvent) => {
        const start = touchStart.current;
        if (!start) return;
        const step = 28;
        let dx = e.clientX - start.lastStepX;
        let dy = e.clientY - start.lastStepY;
        while (Math.abs(dx) >= step || Math.abs(dy) >= step) {
            if (Math.abs(dx) >= step) {
                move(dx > 0 ? "right" : "left");
                start.lastStepX += dx > 0 ? step : -step;
                dx = e.clientX - start.lastStepX;
            } else {
                move("softDrop");
                start.lastStepY += dy > 0 ? step : -step;
                dy = e.clientY - start.lastStepY;
            }
        }
    };

    const onPointerUp = (e: React.PointerEvent) => {
        const start = touchStart.current;
        touchStart.current = null;
        if (!start) return;
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 12) move("rotate");
    };

    const gameOver = started && state.over;
    const holdUsed = state.canHold === false;

    return (
        <div className="block-drop">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Block Drop</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Stack falling pieces and fill rows to clear them. Arrow keys or WASD move and rotate, C or Shift holds a
                piece, and space drops straight down. Ten lines clears a level.
            </p>
            <div className="game-toolbar block-drop__toolbar">
                <GameSoundToggle enabled={soundEnabled} onToggle={toggleSound} />
            </div>
            <div className="block-drop__layout">
                <div
                    className="block-drop__board"
                    role="img"
                    aria-label="Block Drop board"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                >
                    {chunkBoard(displayBoard).map((row, r) => (
                        <div key={r} className="block-drop__row">
                            {row.map((cell, c) => {
                                const index = r * COLS + c;
                                const classes = ["block-drop__cell"];
                                if (cell) {
                                    classes.push(`block-drop__cell--${cell}`);
                                } else if (ghost && ghost.cells[index] === ghost.piece) {
                                    classes.push("block-drop__cell--ghost");
                                }
                                return <span key={c} className={classes.join(" ")} />;
                            })}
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
                        <h3 className="block-drop__label">Best</h3>
                        <p className="block-drop__value">{best.highScore}</p>
                    </div>
                    <div className="block-drop__panel">
                        <h3 className="block-drop__label">Lines</h3>
                        <p className="block-drop__value">{state.lines}</p>
                    </div>
                    <div className="block-drop__panel">
                        <h3 className="block-drop__label">Level</h3>
                        <p className="block-drop__value">{state.level}</p>
                    </div>
                    <div className="block-drop__panel block-drop__panel--hold">
                        <h3 className="block-drop__label">Hold</h3>
                        {heldPreview ? (
                            <div className="block-drop__preview">
                                {chunkGrid(heldPreview.grid, heldPreview.rows, heldPreview.cols).map((row, r) => (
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
                        ) : (
                            <p className="block-drop__value block-drop__value--muted">-</p>
                        )}
                    </div>
                    <div className="block-drop__panel block-drop__panel--next">
                        <h3 className="block-drop__label">Next</h3>
                        <div className="block-drop__previews">
                            {nextPreviews.map((preview, i) => (
                                <div key={i} className="block-drop__preview-slot">
                                    {preview && (
                                        <div className="block-drop__preview">
                                            {chunkGrid(preview.grid, preview.rows, preview.cols).map((row, r) => (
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
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>
                    <div className="flex flex-col gap-2">
                        <button
                            type="button"
                            className="btn btn--sm"
                            disabled={!started || state.over || holdUsed}
                            onClick={() => move("hold")}
                        >
                            Hold
                        </button>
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
