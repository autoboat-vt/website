import { type TouchEvent, useCallback, useEffect, useRef, useState } from "react";

/**
 * 2048, the sliding-tile number puzzle.
 *
 * Pure, DOM-free game logic is exported for unit tests:
 * - `slideLine` collapses and merges one row toward index 0
 * - `moveBoard` slides the whole grid in a direction
 * - `spawnTile` adds a 2 or 4 at a random empty cell
 * - `hasMoves` detects a stuck board
 *
 * Board is a flat 16-cell array; 0 is empty.
 */

export const SIZE = 4;
export const WINNING_TILE = 2048;

export type Direction = "left" | "right" | "up" | "down";

/**
 * Collapses one line toward index 0, merging equal neighbors once each.
 * Returns the new line plus whether anything changed. The line must be exactly
 * SIZE cells; trailing cells after a merge are zero-filled.
 */
export function slideLine(line: readonly number[]): { line: number[]; moved: boolean; gained: number } {
    const values = line.filter((v) => v !== 0);
    const out: number[] = [];
    let gained = 0;
    let i = 0;
    while (i < values.length) {
        const a = values[i] ?? 0;
        const b = values[i + 1] ?? 0;
        if (a === b) {
            const merged = a + b;
            out.push(merged);
            gained += merged;
            i += 2;
        } else {
            out.push(a);
            i += 1;
        }
    }
    while (out.length < SIZE) out.push(0);
    const moved = out.some((v, idx) => v !== (line[idx] ?? 0));
    return { line: out, moved, gained };
}

/** Extracts row r from the flat board. */
export function rowOf(board: readonly number[], r: number): number[] {
    return [...board.slice(r * SIZE, r * SIZE + SIZE)];
}

/** Extracts column c from the flat board. */
export function columnOf(board: readonly number[], c: number): number[] {
    const col: number[] = [];
    for (let r = 0; r < SIZE; r++) col.push(board[r * SIZE + c] ?? 0);
    return col;
}

/** Writes a row back into a board copy. */
function withRow(board: readonly number[], r: number, row: readonly number[]): number[] {
    const next = [...board];
    for (let c = 0; c < SIZE; c++) {
        next[r * SIZE + c] = row[c] ?? 0;
    }
    return next;
}

/** Writes a column back into a board copy. */
function withColumn(board: readonly number[], c: number, col: readonly number[]): number[] {
    const next = [...board];
    for (let r = 0; r < SIZE; r++) {
        next[r * SIZE + c] = col[r] ?? 0;
    }
    return next;
}

/**
 * Slides the whole board in a direction. Returns the new board, whether any
 * tile moved, and the points gained from merges.
 */
export function moveBoard(
    board: readonly number[],
    direction: Direction,
): { board: number[]; moved: boolean; gained: number } {
    let next = [...board];
    let moved = false;
    let gained = 0;
    for (let i = 0; i < SIZE; i++) {
        if (direction === "left" || direction === "right") {
            const row = rowOf(board, i);
            const source = direction === "right" ? [...row].reverse() : row;
            const result = slideLine(source);
            const final = direction === "right" ? [...result.line].reverse() : result.line;
            if (result.moved) {
                moved = true;
                gained += result.gained;
                next = withRow(next, i, final);
            }
        } else {
            const col = columnOf(board, i);
            const source = direction === "down" ? [...col].reverse() : col;
            const result = slideLine(source);
            const final = direction === "down" ? [...result.line].reverse() : result.line;
            if (result.moved) {
                moved = true;
                gained += result.gained;
                next = withColumn(next, i, final);
            }
        }
    }
    return { board: next, moved, gained };
}

/**
 * Places a 2 (90%) or 4 (10%) at a random empty cell. Returns the new board,
 * or the same board if it is full. Accepts a sampler so tests can pin the
 * position and value.
 */
export function spawnTile(
    board: readonly number[],
    sampler: () => number = Math.random,
): { board: number[]; value: number; index: number } {
    const empty = board.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);
    if (empty.length === 0) return { board: [...board], value: 0, index: -1 };
    const index = empty[Math.floor(sampler() * empty.length)] ?? -1;
    if (index < 0) return { board: [...board], value: 0, index: -1 };
    const value = sampler() < 0.9 ? 2 : 4;
    const next = [...board];
    next[index] = value;
    return { board: next, value, index };
}

/**
 * True if any legal move exists: an empty cell, or two equal neighbors
 * anywhere on the board.
 */
export function hasMoves(board: readonly number[]): boolean {
    if (board.some((v) => v === 0)) return true;
    for (let r = 0; r < SIZE; r++) {
        for (let c = 0; c < SIZE; c++) {
            const v = board[r * SIZE + c] ?? 0;
            const right = c + 1 < SIZE ? (board[r * SIZE + c + 1] ?? 0) : 0;
            const below = r + 1 < SIZE ? (board[(r + 1) * SIZE + c] ?? 0) : 0;
            if (v === right || v === below) return true;
        }
    }
    return false;
}

function emptyBoard(): number[] {
    return new Array<number>(SIZE * SIZE).fill(0);
}

function freshBoard(): number[] {
    let board = emptyBoard();
    board = spawnTile(board).board;
    board = spawnTile(board).board;
    return board;
}

export const BEST_SCORE_KEY = "autoboat-2048-best";

export default function TwentyFortyEight() {
    const [board, setBoard] = useState<number[]>(freshBoard);
    const [score, setScore] = useState(0);
    const [best, setBest] = useState(() => {
        try {
            const stored = window.localStorage.getItem(BEST_SCORE_KEY);
            const parsed = stored === null ? 0 : Number.parseInt(stored, 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        } catch {
            return 0;
        }
    });
    const [won, setWon] = useState(false);
    const [keptPlaying, setKeptPlaying] = useState(false);
    const [message, setMessage] = useState("");
    const touchStartRef = useRef<{ x: number; y: number } | null>(null);

    const stuck = !hasMoves(board);
    // The end-state overlay covers stuck boards and the win prompt.
    const showOverlay = stuck || (won && !keptPlaying);

    const restart = useCallback(() => {
        setBoard(freshBoard());
        setScore(0);
        setWon(false);
        setKeptPlaying(false);
        setMessage("");
    }, []);

    const move = useCallback(
        (direction: Direction) => {
            if (showOverlay) return;
            const { board: next, moved, gained } = moveBoard(board, direction);
            if (!moved) return;
            const spawned = spawnTile(next).board;
            setBoard(spawned);
            if (gained > 0) setScore((s) => s + gained);
            if (!won && next.includes(WINNING_TILE)) {
                setWon(true);
                setMessage("2048! You can keep playing or start over.");
            }
        },
        [board, won, showOverlay],
    );

    // Persist the best score whenever it rises.
    useEffect(() => {
        if (score > best) {
            setBest(score);
            try {
                window.localStorage.setItem(BEST_SCORE_KEY, String(score));
            } catch {
                // Ignore storage errors (private mode, blocked storage, quota exceeded).
            }
        }
    }, [score, best]);

    // Physical keyboard support, window-level so no focused input is needed.
    useEffect(() => {
        const map: Record<string, Direction> = {
            ArrowLeft: "left",
            ArrowRight: "right",
            ArrowUp: "up",
            ArrowDown: "down",
            a: "left",
            d: "right",
            w: "up",
            s: "down",
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (showOverlay) return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
            const direction = map[key];
            if (!direction) return;
            event.preventDefault();
            move(direction);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [move, showOverlay]);

    const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
        if (event.touches.length !== 1) {
            touchStartRef.current = null;
            return;
        }
        const touch = event.touches[0];
        if (!touch) return;
        touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    };

    const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        if (!start || showOverlay || event.touches.length > 0 || event.changedTouches.length !== 1) return;
        const touch = event.changedTouches[0];
        if (!touch) return;
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (Math.max(absX, absY) < 30) return;
        if (absX >= absY) {
            move(dx > 0 ? "right" : "left");
        } else {
            move(dy > 0 ? "down" : "up");
        }
    };

    return (
        <div className="tf2048">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">2048</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Slide tiles with the arrow keys (or WASD). Equal tiles merge; reach 2048 to win.
            </p>
            <div className="tf2048__header">
                <div className="tf2048__score-box">
                    <span className="tf2048__score-label">Score</span>
                    <span className="tf2048__score-value">{score}</span>
                </div>
                <div className="tf2048__score-box">
                    <span className="tf2048__score-label">Best</span>
                    <span className="tf2048__score-value">{best}</span>
                </div>
                <button type="button" className="btn btn--sm" onClick={restart}>
                    New game
                </button>
            </div>
            <div
                className="tf2048__board touch-none"
                onTouchStart={handleTouchStart}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={() => {
                    touchStartRef.current = null;
                }}
            >
                {board.map((value, i) => (
                    <span key={i} className={`tf2048__tile${value ? ` tf2048__tile--${value}` : ""}`}>
                        {value || ""}
                    </span>
                ))}
                {showOverlay && (
                    <div className="tf2048__overlay">
                        <p className="tf2048__overlay-text" role="status" aria-live="polite">
                            {stuck ? "No moves left" : "You win!"}
                        </p>
                        {stuck ? (
                            <button
                                type="button"
                                className="btn btn--sm border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white"
                                onClick={restart}
                            >
                                Try again
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="btn btn--sm border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white"
                                onClick={() => {
                                    setKeptPlaying(true);
                                    setMessage("");
                                }}
                            >
                                Keep playing
                            </button>
                        )}
                    </div>
                )}
            </div>
            <p className="tf2048__message" role="status" aria-live="polite">
                {message}
            </p>
            {/* On-screen controls for touch devices; the window key listener
                covers physical keyboards. */}
            <div className="tf2048__controls">
                <button type="button" className="btn btn--sm" onClick={() => move("left")} aria-label="Move left">
                    Left
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("up")} aria-label="Move up">
                    Up
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("down")} aria-label="Move down">
                    Down
                </button>
                <button type="button" className="btn btn--sm" onClick={() => move("right")} aria-label="Move right">
                    Right
                </button>
            </div>
        </div>
    );
}
