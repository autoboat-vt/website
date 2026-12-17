import { ArrowDown, ArrowLeft, ArrowRight, ChevronsDown, RotateCcw, RotateCw } from "lucide-react";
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
export const NEXT_PREVIEW_COUNT = 5;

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

/** Refills the queue so at least six pieces remain ahead of the active one. */
function refill(queue: number[]): number[] {
    // Always a fresh array: stepGravity shifts from the result, and mutating
    // the previous state's queue breaks React's pure-updater contract (a
    // StrictMode double-invocation would consume a piece twice). Keeping >= 6
    // items ensures all 5 NEXT preview slots stay full before and after spawn.
    return queue.length >= 6 ? [...queue] : [...queue, ...makeBag()];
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

function rotateWithKicks(piece: ActivePiece, board: readonly number[], delta: 1 | -1): ActivePiece {
    const rotations = ROTATIONS[piece.piece] ?? [];
    if (rotations.length === 0) return piece;
    const count = rotations.length;
    const nextRotation = (piece.rotation + delta + count) % count;
    for (const [dc, dr] of WALL_KICKS) {
        const candidate: ActivePiece = { ...piece, rotation: nextRotation, col: piece.col + dc, row: piece.row + dr };
        if (!collides(board, candidate)) return candidate;
    }
    return piece;
}

export function tryRotate(piece: ActivePiece, board: readonly number[]): ActivePiece {
    return rotateWithKicks(piece, board, 1);
}

export function tryRotateCcw(piece: ActivePiece, board: readonly number[]): ActivePiece {
    return rotateWithKicks(piece, board, -1);
}

export type MoveAction = "left" | "right" | "rotate" | "rotateCcw" | "softDrop" | "hardDrop" | "hold";

/** Keyboard bindings: arrow keys, WASD, Z (CCW), X (CW), C/Shift (hold), Space (drop). */
const KEY_ACTIONS: Record<string, MoveAction> = {
    ArrowLeft: "left",
    ArrowRight: "right",
    ArrowUp: "rotate",
    ArrowDown: "softDrop",
    a: "left",
    d: "right",
    w: "rotate",
    s: "softDrop",
    x: "rotate",
    z: "rotateCcw",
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

interface PiecePreviewGrid {
    grid: number[];
    rows: number;
    cols: number;
}

function PiecePreview({ preview }: { preview: PiecePreviewGrid }) {
    return (
        <div className="block-drop__preview">
            {chunkGrid(preview.grid, preview.rows, preview.cols).map((row, r) => (
                <div
                    key={r}
                    className="block-drop__preview-row"
                    style={{ gridTemplateColumns: `repeat(${preview.cols}, auto)` }}
                >
                    {row.map((cell, c) => (
                        <span
                            key={c}
                            className={`block-drop__cell block-drop__cell--preview${cell ? ` block-drop__cell--filled block-drop__cell--${cell}` : " block-drop__cell--empty"}`}
                        />
                    ))}
                </div>
            ))}
        </div>
    );
}

const CLEAR_LABELS = ["", "SINGLE", "DOUBLE", "TRIPLE", "QUAD"];
const LOCK_DELAY_MS = 500;
const MAX_LOCK_RESETS = 15;
const DAS_DELAY_MS = 140;
const ARR_INTERVAL_MS = 22;
const PAD_ARR_INTERVAL_MS = 48;
const SOFT_DROP_DELAY_MS = 60;
const SOFT_DROP_INTERVAL_MS = 35;

export default function BlockDrop() {
    const [state, setState] = useState<GameState>(freshState);
    const [running, setRunning] = useState(false);
    const [started, setStarted] = useState(false);
    const [best, setBest] = useState<BlockDropBest>(() => loadBlockDropBest());
    const [soundEnabled, toggleSound] = useGameSound();
    const [combo, setCombo] = useState(0);
    const [callout, setCallout] = useState<string | null>(null);
    const [lockPulse, setLockPulse] = useState(false);

    const touchStart = useRef<{
        x: number;
        y: number;
        lastStepX: number;
        lastStepY: number;
        step: number;
        acted: boolean;
        heldSwiped: boolean;
    } | null>(null);
    const soundEnabledRef = useRef(soundEnabled);
    soundEnabledRef.current = soundEnabled;

    const prevBoardRef = useRef(state.board);
    const prevLinesRef = useRef(state.lines);
    const prevOverRef = useRef(state.over);
    const prevHeldRef = useRef(state.held);
    const lockResetsRef = useRef(0);
    const groundedKeyRef = useRef<string | null>(null);
    const comboStreakRef = useRef(-1);
    const b2bRef = useRef(false);
    const calloutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lockPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const dasTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const arrIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const heldDirRef = useRef<"left" | "right" | "softDrop" | null>(null);
    const padRepeatTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const padRepeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const pointerHandledActionRef = useRef<MoveAction | null>(null);

    const clearRepeatTimers = useCallback(() => {
        if (dasTimeoutRef.current !== null) {
            clearTimeout(dasTimeoutRef.current);
            dasTimeoutRef.current = null;
        }
        if (arrIntervalRef.current !== null) {
            clearInterval(arrIntervalRef.current);
            arrIntervalRef.current = null;
        }
        heldDirRef.current = null;
    }, []);

    const stopPadRepeat = useCallback((clearSuppress = true) => {
        if (padRepeatTimeoutRef.current !== null) {
            clearTimeout(padRepeatTimeoutRef.current);
            padRepeatTimeoutRef.current = null;
        }
        if (padRepeatIntervalRef.current !== null) {
            clearInterval(padRepeatIntervalRef.current);
            padRepeatIntervalRef.current = null;
        }
        if (clearSuppress) pointerHandledActionRef.current = null;
    }, []);

    useEffect(() => {
        return () => {
            if (calloutTimerRef.current !== null) clearTimeout(calloutTimerRef.current);
            if (lockPulseTimerRef.current !== null) clearTimeout(lockPulseTimerRef.current);
            clearRepeatTimers();
            stopPadRepeat(true);
        };
    }, [clearRepeatTimers, stopPadRepeat]);

    const start = useCallback(() => {
        clearRepeatTimers();
        stopPadRepeat(true);
        touchStart.current = null;
        const fresh = freshState();
        prevBoardRef.current = fresh.board;
        prevLinesRef.current = 0;
        prevOverRef.current = false;
        prevHeldRef.current = fresh.held;
        lockResetsRef.current = 0;
        groundedKeyRef.current = null;
        comboStreakRef.current = -1;
        b2bRef.current = false;
        setCombo(0);
        setCallout(null);
        setLockPulse(false);
        setState(fresh);
        setRunning(true);
        setStarted(true);
    }, [clearRepeatTimers, stopPadRepeat]);

    // Air gravity loop: only moves falling pieces down one row when the space
    // below is open. Grounded locking is handled separately by the lock-delay
    // effect below so mid-air horizontal taps never stall gravity.
    useEffect(() => {
        if (!running || state.over) return;
        const interval = setInterval(() => {
            setState((prev) => {
                if (prev.over || !prev.current) return prev;
                const lowered: ActivePiece = { ...prev.current, row: prev.current.row + 1 };
                return collides(prev.board, lowered) ? prev : { ...prev, current: lowered };
            });
        }, dropInterval(state.level));
        return () => clearInterval(interval);
    }, [running, state.over, state.level]);

    // Grounded lock delay: gives up to 500ms of grace after touchdown, reset by
    // horizontal shifts or rotations up to MAX_LOCK_RESETS times per piece.
    useEffect(() => {
        if (state.held !== prevHeldRef.current) {
            prevHeldRef.current = state.held;
            lockResetsRef.current = 0;
            groundedKeyRef.current = null;
        }
        if (!running || state.over || !state.current) {
            groundedKeyRef.current = null;
            return;
        }
        const lowered: ActivePiece = { ...state.current, row: state.current.row + 1 };
        if (!collides(state.board, lowered)) {
            groundedKeyRef.current = null;
            return;
        }
        const key = `${state.current.piece}:${state.current.rotation}:${state.current.row}:${state.current.col}`;
        if (groundedKeyRef.current !== null && groundedKeyRef.current !== key) {
            lockResetsRef.current += 1;
        }
        groundedKeyRef.current = key;
        const delay = lockResetsRef.current >= MAX_LOCK_RESETS ? 40 : LOCK_DELAY_MS;
        const timer = setTimeout(() => {
            setState((prev) => stepGravity(prev));
        }, delay);
        return () => clearTimeout(timer);
    }, [running, state.over, state.board, state.current, state.held]);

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

    // Lock flash, line clear callouts/combos, and sound cues keyed on committed state transitions.
    useEffect(() => {
        const boardChanged = state.board !== prevBoardRef.current;
        const clearedDelta = state.lines - prevLinesRef.current;
        const overNow = state.over && !prevOverRef.current;

        if (boardChanged) {
            prevBoardRef.current = state.board;
            lockResetsRef.current = 0;
            groundedKeyRef.current = null;
        }
        prevLinesRef.current = state.lines;
        prevOverRef.current = state.over;

        if (overNow) {
            playGameSound("lose", soundEnabledRef.current);
            clearRepeatTimers();
            return;
        }

        if (!started || !boardChanged) return;

        if (clearedDelta > 0) {
            comboStreakRef.current += 1;
            const currentCombo = comboStreakRef.current;
            setCombo(currentCombo);
            const isQuad = clearedDelta >= 4;
            const b2bActive = isQuad && b2bRef.current;
            b2bRef.current = isQuad;

            const baseLabel = CLEAR_LABELS[clearedDelta] ?? `${clearedDelta} LINES`;
            const parts = [b2bActive ? `B2B ${baseLabel}` : baseLabel];
            if (currentCombo > 0) parts.push(`${currentCombo} COMBO`);
            setCallout(parts.join(" / "));
            if (calloutTimerRef.current !== null) clearTimeout(calloutTimerRef.current);
            calloutTimerRef.current = setTimeout(() => setCallout(null), 1400);

            playGameSound("clear", soundEnabledRef.current);
            return;
        }

        if (state.board.some((cell) => cell !== 0)) {
            comboStreakRef.current = -1;
            setCombo(0);
            setLockPulse(true);
            if (lockPulseTimerRef.current !== null) clearTimeout(lockPulseTimerRef.current);
            lockPulseTimerRef.current = setTimeout(() => setLockPulse(false), 110);
            playGameSound("lock", soundEnabledRef.current);
        }
    }, [started, state.board, state.lines, state.over, clearRepeatTimers]);

    const move = useCallback(
        (action: MoveAction) => {
            if (!running) return;
            if (action === "hold") {
                playGameSound("tap", soundEnabledRef.current);
                setState((prev) => holdPiece(prev));
                return;
            }
            if (action === "rotate" || action === "rotateCcw") {
                playGameSound("tap", soundEnabledRef.current);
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
                    case "rotateCcw":
                        return { ...prev, current: tryRotateCcw(prev.current, prev.board) };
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

    // Physical keyboard support with crisp client-side DAS/ARR for left/right/down.
    useEffect(() => {
        if (!running || state.over) {
            clearRepeatTimers();
            stopPadRepeat(true);
            touchStart.current = null;
            return;
        }
        const onKeyDown = (event: KeyboardEvent) => {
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
            if (event.repeat) return;

            move(action);

            if (action === "left" || action === "right" || action === "softDrop") {
                clearRepeatTimers();
                heldDirRef.current = action;
                const das = action === "softDrop" ? SOFT_DROP_DELAY_MS : DAS_DELAY_MS;
                const arr = action === "softDrop" ? SOFT_DROP_INTERVAL_MS : ARR_INTERVAL_MS;
                dasTimeoutRef.current = setTimeout(() => {
                    arrIntervalRef.current = setInterval(() => {
                        move(action);
                    }, arr);
                }, das);
            }
        };

        const onKeyUp = (event: KeyboardEvent) => {
            const action = actionForKey(event.key);
            if (action && action === heldDirRef.current) {
                clearRepeatTimers();
            }
        };

        const onBlur = () => {
            clearRepeatTimers();
            stopPadRepeat(true);
            touchStart.current = null;
        };

        window.addEventListener("keydown", onKeyDown);
        window.addEventListener("keyup", onKeyUp);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
            window.removeEventListener("keyup", onKeyUp);
            window.removeEventListener("blur", onBlur);
            onBlur();
        };
    }, [running, state.over, move, clearRepeatTimers, stopPadRepeat]);

    // Touch/mouse button press-and-hold repeat for Left/Right/Down thumbpad controls.
    const startPadRepeat = useCallback(
        (action: "left" | "right" | "softDrop", event: React.PointerEvent<HTMLButtonElement>) => {
            if (event.pointerType === "mouse" && event.button !== 0) return;
            stopPadRepeat(false);
            pointerHandledActionRef.current = action;
            move(action);
            const delay = action === "softDrop" ? SOFT_DROP_DELAY_MS : DAS_DELAY_MS;
            const rate = action === "softDrop" ? SOFT_DROP_INTERVAL_MS : PAD_ARR_INTERVAL_MS;
            padRepeatTimeoutRef.current = setTimeout(() => {
                padRepeatIntervalRef.current = setInterval(() => move(action), rate);
            }, delay);
        },
        [move, stopPadRepeat],
    );

    const repeatButtonProps = (action: "left" | "right" | "softDrop") => ({
        onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => startPadRepeat(action, event),
        onPointerUp: () => stopPadRepeat(false),
        onPointerLeave: () => stopPadRepeat(true),
        onPointerCancel: () => stopPadRepeat(true),
        onClick: () => {
            if (pointerHandledActionRef.current === action) {
                pointerHandledActionRef.current = null;
                return;
            }
            move(action);
        },
    });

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

    function previewFor(pieceIndex: number | null | undefined): PiecePreviewGrid | null {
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
        () => state.nextQueue.slice(0, NEXT_PREVIEW_COUNT).map((index) => previewFor(index)),
        [state.nextQueue],
    );
    const heldPreview = useMemo(() => previewFor(state.held), [state.held]);

    // Touch/pen gestures on the board: column-matched horizontal drag, downward
    // soft drop, upward swipe to Hold, and a short tap (< 12px) to rotate.
    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!running || state.over) return;
        const width = e.currentTarget.getBoundingClientRect().width;
        const step = width > 0 ? Math.max(16, Math.round(width / COLS)) : 22;
        touchStart.current = {
            x: e.clientX,
            y: e.clientY,
            lastStepX: e.clientX,
            lastStepY: e.clientY,
            step,
            acted: false,
            heldSwiped: false,
        };
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const start = touchStart.current;
        if (!start) return;
        if (!start.acted && !start.heldSwiped && e.clientY - start.y <= -44 && Math.abs(e.clientX - start.x) < 24) {
            move("hold");
            start.heldSwiped = true;
            start.acted = true;
            return;
        }
        const { step } = start;
        let dx = e.clientX - start.lastStepX;
        let dy = e.clientY - start.lastStepY;
        while (Math.abs(dx) >= step || dy >= step) {
            if (Math.abs(dx) >= step) {
                move(dx > 0 ? "right" : "left");
                start.lastStepX += dx > 0 ? step : -step;
                dx = e.clientX - start.lastStepX;
                start.acted = true;
            } else {
                move("softDrop");
                start.lastStepY += step;
                dy = e.clientY - start.lastStepY;
                start.acted = true;
            }
        }
    };

    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        const start = touchStart.current;
        touchStart.current = null;
        if (!start || start.acted) return;
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 12) move("rotate");
    };

    const onPointerCancel = () => {
        touchStart.current = null;
    };

    const gameOver = started && state.over;
    const holdUsed = state.canHold === false;
    const levelLines = state.lines % 10;
    const meterPercent = levelLines * 10;

    return (
        <div className="block-drop">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Block Drop</h2>
            <div className="block-drop__stage">
                <div className="block-drop__arena">
                    <div className="block-drop__wing block-drop__wing--hold">
                        <div className="block-drop__wing-inner">
                            <h3 className="block-drop__wing-title">Hold</h3>
                            <div
                                className={`block-drop__wing-well block-drop__wing-well--hold${holdUsed ? " block-drop__wing-well--used" : ""}`}
                            >
                                {heldPreview ? (
                                    <PiecePreview preview={heldPreview} />
                                ) : (
                                    <span className="block-drop__empty-slot" aria-hidden="true" />
                                )}
                            </div>
                        </div>
                    </div>

                    <aside className="block-drop__left-panel">
                        <div className="block-drop__actions">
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
                            <GameSoundToggle enabled={soundEnabled} onToggle={toggleSound} />
                        </div>
                        <div className="block-drop__callout" role="status" aria-live="polite">
                            {callout && <span className="block-drop__callout-badge">{callout}</span>}
                        </div>
                    </aside>

                    <div className="block-drop__center">
                        <div className="block-drop__matrix-row">
                            <div
                                className={`block-drop__board${lockPulse ? " block-drop__board--thump" : ""}`}
                                role="img"
                                aria-label="Block Drop board"
                                onPointerDown={onPointerDown}
                                onPointerMove={onPointerMove}
                                onPointerUp={onPointerUp}
                                onPointerCancel={onPointerCancel}
                            >
                                {chunkBoard(displayBoard).map((row, r) => (
                                    <div key={r} className="block-drop__row">
                                        {row.map((cell, c) => {
                                            const index = r * COLS + c;
                                            const classes = ["block-drop__cell"];
                                            if (cell) {
                                                classes.push("block-drop__cell--filled", `block-drop__cell--${cell}`);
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
                                                Game over -- score {state.score.toLocaleString()}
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
                            <div
                                className="block-drop__meter"
                                role="progressbar"
                                aria-label={`Level progress: ${levelLines} of 10 lines`}
                                aria-valuenow={levelLines}
                                aria-valuemin={0}
                                aria-valuemax={10}
                            >
                                <div className="block-drop__meter-fill" style={{ height: `${meterPercent}%` }} />
                            </div>
                        </div>

                        <div className="block-drop__hud">
                            <div className="block-drop__hud-primary">
                                <div>
                                    <h3 className="sr-only">Score</h3>
                                    <p className="block-drop__hud-score">{state.score.toLocaleString()}</p>
                                </div>
                                <div className="block-drop__hud-level-wrap">
                                    <h3 className="sr-only">Level</h3>
                                    <p className="block-drop__hud-level">{state.level}</p>
                                    <span className="block-drop__hud-pip" aria-hidden="true" />
                                </div>
                            </div>
                            <div className="block-drop__hud-meta">
                                <div className="block-drop__stat">
                                    <h3 className="block-drop__stat-label">Best</h3>
                                    <p className="block-drop__stat-value">{best.highScore.toLocaleString()}</p>
                                </div>
                                <div className="block-drop__stat">
                                    <h3 className="block-drop__stat-label">Lines</h3>
                                    <p className="block-drop__stat-value">{state.lines}</p>
                                </div>
                                <div className="block-drop__stat">
                                    <h3 className="block-drop__stat-label">Combo</h3>
                                    <p className="block-drop__stat-value">{combo > 0 ? `x${combo}` : "0"}</p>
                                </div>
                            </div>
                        </div>
                    </div>

                    <aside className="block-drop__right">
                        <div className="block-drop__wing block-drop__wing--next">
                            <div className="block-drop__wing-inner">
                                <h3 className="block-drop__wing-title">Next</h3>
                                <div className="block-drop__wing-well block-drop__previews">
                                    {nextPreviews.map((preview, i) => (
                                        <div key={i} className="block-drop__preview-slot">
                                            {preview && <PiecePreview preview={preview} />}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>
                    </aside>
                </div>
            </div>

            {/* Split thumbpad controls for touch devices; the window key listener
                covers physical keyboards. */}
            <div className="block-drop__controls">
                <fieldset className="block-drop__pad-group" aria-label="Movement controls">
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn"
                        aria-label="Move left"
                        {...repeatButtonProps("left")}
                    >
                        <ArrowLeft size={16} aria-hidden="true" />
                        <span>Left</span>
                    </button>
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn"
                        aria-label="Soft drop"
                        {...repeatButtonProps("softDrop")}
                    >
                        <ArrowDown size={16} aria-hidden="true" />
                        <span>Down</span>
                    </button>
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn"
                        aria-label="Move right"
                        {...repeatButtonProps("right")}
                    >
                        <ArrowRight size={16} aria-hidden="true" />
                        <span>Right</span>
                    </button>
                </fieldset>
                <fieldset className="block-drop__pad-group" aria-label="Rotation and drop controls">
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn"
                        onClick={() => move("rotateCcw")}
                        aria-label="Rotate left"
                    >
                        <RotateCcw size={16} aria-hidden="true" />
                        <span>CCW</span>
                    </button>
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn"
                        onClick={() => move("rotate")}
                        aria-label="Rotate piece"
                    >
                        <RotateCw size={16} aria-hidden="true" />
                        <span>Rotate</span>
                    </button>
                    <button
                        type="button"
                        className="btn btn--sm block-drop__pad-btn block-drop__pad-btn--drop"
                        onClick={() => move("hardDrop")}
                        aria-label="Hard drop"
                    >
                        <ChevronsDown size={16} aria-hidden="true" />
                        <span>Drop</span>
                    </button>
                </fieldset>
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
