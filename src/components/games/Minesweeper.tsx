import { Bomb, Flag } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { GameSoundToggle, useGameSound } from "./GameSoundToggle";
import { playGameSound } from "./gameSound";
import { loadMinesweeperBest, MINESWEEPER_BEST_KEY, type MinesweeperBest, saveMinesweeperBest } from "./gameStorage";

export { MINESWEEPER_BEST_KEY };

/**
 * Minesweeper, the classic mine-clearing puzzle.
 *
 * Pure, DOM-free game logic is exported for unit tests:
 * - `plantMines` places mines after the first reveal, keeping the first click
 *   and its neighbors mine-free
 * - `neighborMines` counts adjacent mines for a cell
 * - `revealCell` flood-fills zero-count regions
 * - `countFlags` / `isSolved` detect win
 *
 * Board is a flat array of cell records; SIZE x SIZE cells, MINE_COUNT mines.
 */

export const SIZE = 9;
export const MINE_COUNT = 10;

export type Difficulty = "beginner" | "intermediate" | "expert";

export interface DifficultyPreset {
    label: string;
    rows: number;
    cols: number;
    mines: number;
}

export const DIFFICULTIES: Record<Difficulty, DifficultyPreset> = {
    beginner: { label: "Beginner", rows: 9, cols: 9, mines: 10 },
    intermediate: { label: "Intermediate", rows: 16, cols: 16, mines: 40 },
    expert: { label: "Expert", rows: 16, cols: 30, mines: 99 },
};

export interface Cell {
    /** True once a mine has been planted on this cell. */
    mine: boolean;
    /** Adjacent mine count, computed after planting. */
    adjacent: number;
    revealed: boolean;
    flagged: boolean;
}

export type Board = Cell[];

function emptyCell(): Cell {
    return { mine: false, adjacent: 0, revealed: false, flagged: false };
}

export function emptyBoard(count: number = SIZE * SIZE): Board {
    return Array.from({ length: count }, emptyCell);
}

/** All in-bounds neighbor indexes around index i on a rows x cols grid. */
export function neighborsOf(i: number, rows: number = SIZE, cols: number = SIZE): number[] {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const out: number[] = [];
    for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
            out.push(nr * cols + nc);
        }
    }
    return out;
}

/**
 * Plants MINE_COUNT mines, excluding the first-clicked cell and its
 * neighbors so the opening reveal is never a loss and always has room to
 * flood. Accepts a sampler so tests can pin the mine placement.
 */
export function plantMines(
    board: Board,
    firstIndex: number,
    sampler: () => number = Math.random,
    rows: number = SIZE,
    cols: number = SIZE,
    mines: number = MINE_COUNT,
): Board {
    const forbidden = new Set<number>([firstIndex, ...neighborsOf(firstIndex, rows, cols)]);
    const candidates = board.map((_, i) => i).filter((i) => !forbidden.has(i));
    const next = board.map((cell) => ({ ...cell }));
    let placed = 0;
    while (placed < mines && candidates.length > 0) {
        const pick = Math.floor(sampler() * candidates.length);
        const index = candidates.splice(pick, 1)[0];
        if (index === undefined) break;
        const target = next[index];
        if (target) target.mine = true;
        placed += 1;
    }
    for (let i = 0; i < next.length; i++) {
        const cell = next[i];
        if (cell) cell.adjacent = neighborsOf(i, rows, cols).filter((n) => next[n]?.mine).length;
    }
    return next;
}

/** Adjacent mine count for a cell, for tests. */
export function neighborMines(board: Board, i: number, rows: number = SIZE, cols: number = SIZE): number {
    return neighborsOf(i, rows, cols).filter((n) => board[n]?.mine).length;
}

/**
 * Reveals a cell. If it has zero adjacent mines, floods to every connected
 * zero-count cell and their borders. Revealing a mine loses the game; a flag
 * protects a cell from being revealed.
 */
export function revealCell(
    board: Board,
    index: number,
    rows: number = SIZE,
    cols: number = SIZE,
): { board: Board; hitMine: boolean } {
    const cell = board[index];
    if (!cell || cell.revealed || cell.flagged) return { board, hitMine: false };
    if (cell.mine) {
        const next = board.map((c) => ({ ...c }));
        const target = next[index];
        if (target) target.revealed = true;
        return { board: next, hitMine: true };
    }
    const next = board.map((c) => ({ ...c }));
    const stack = [index];
    while (stack.length > 0) {
        const i = stack.pop();
        if (i === undefined) break;
        const target = next[i];
        if (!target || target.revealed || target.flagged) continue;
        target.revealed = true;
        if (target.adjacent === 0) {
            for (const n of neighborsOf(i, rows, cols)) {
                const neighbor = next[n];
                if (neighbor && !neighbor.revealed && !neighbor.flagged && !neighbor.mine) {
                    stack.push(n);
                }
            }
        }
    }
    return { board: next, hitMine: false };
}

/**
 * Chord reveal: clicking a revealed numbered cell whose adjacent flag count
 * matches its number reveals every unflagged neighbor. If a flag was wrong,
 * one of those neighbors is a mine and the chord loses.
 */
export function chordReveal(
    board: Board,
    index: number,
    rows: number = SIZE,
    cols: number = SIZE,
): { board: Board; hitMine: boolean } {
    const cell = board[index];
    if (!cell?.revealed || cell.adjacent === 0 || cell.mine) {
        return { board, hitMine: false };
    }
    const neighbors = neighborsOf(index, rows, cols);
    const flagged = neighbors.filter((n) => board[n]?.flagged).length;
    if (flagged !== cell.adjacent) return { board, hitMine: false };
    let current = board;
    let hitMine = false;
    for (const n of neighbors) {
        const neighbor = current[n];
        if (!neighbor || neighbor.revealed || neighbor.flagged) continue;
        const result = revealCell(current, n, rows, cols);
        current = result.board;
        if (result.hitMine) {
            hitMine = true;
            break;
        }
    }
    return { board: current, hitMine };
}

/** True when every non-mine cell is revealed. */
export function isSolved(board: Board): boolean {
    return board.every((cell) => cell.revealed || cell.mine);
}

function countFlags(board: Board): number {
    return board.filter((cell) => cell.flagged).length;
}

interface LossState {
    exploded: number | null;
}

export default function Minesweeper() {
    const [difficulty, setDifficulty] = useState<Difficulty>("beginner");
    const preset = DIFFICULTIES[difficulty];
    const [board, setBoard] = useState<Board>(() => emptyBoard(preset.rows * preset.cols));
    const [status, setStatus] = useState<"new" | "playing" | "won" | "lost">("new");
    const [flagMode, setFlagMode] = useState(false);
    const [elapsed, setElapsed] = useState(0);
    const [loss, setLoss] = useState<LossState>({ exploded: null });
    const [best, setBest] = useState<MinesweeperBest>(() => loadMinesweeperBest());
    const [soundEnabled, toggleSound] = useGameSound();
    const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const suppressClick = useRef(false);
    const pressOrigin = useRef<{ x: number; y: number } | null>(null);

    const started = status === "playing";
    const finished = status === "won" || status === "lost";
    const flagsUsed = countFlags(board);

    const clearLongPress = useCallback(() => {
        if (longPressTimer.current) {
            clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
        }
        pressOrigin.current = null;
    }, []);

    useEffect(() => clearLongPress, [clearLongPress]);

    const restartFor = useCallback(
        (next: Difficulty) => {
            const nextPreset = DIFFICULTIES[next];
            setDifficulty(next);
            setBoard(emptyBoard(nextPreset.rows * nextPreset.cols));
            setStatus("new");
            setElapsed(0);
            setLoss({ exploded: null });
            suppressClick.current = false;
            clearLongPress();
        },
        [clearLongPress],
    );

    const restart = useCallback(() => restartFor(difficulty), [restartFor, difficulty]);

    // Timer runs only while playing.
    useEffect(() => {
        if (!started) return;
        const interval = setInterval(() => setElapsed((prev) => prev + 1), 1000);
        return () => clearInterval(interval);
    }, [started]);

    const recordWin = useCallback(
        (time: number) => {
            setBest((prev) => {
                const current = prev[difficulty];
                if (current !== null && current <= time) return prev;
                const next: MinesweeperBest = { ...prev, [difficulty]: time };
                saveMinesweeperBest(next);
                return next;
            });
        },
        [difficulty],
    );

    const finishLoss = useCallback(
        (result: { board: Board; hitMine: boolean }, index: number) => {
            // Reveal every mine so the player sees what they missed, and mark
            // flagged safe cells as revealed so they render as wrong flags.
            const revealed = result.board.map((c) => {
                if (c.mine || c.flagged) return { ...c, revealed: true };
                return c;
            });
            setBoard(revealed);
            setStatus("lost");
            setLoss({ exploded: result.hitMine ? index : null });
            playGameSound("lose", soundEnabled);
        },
        [soundEnabled],
    );

    const handleCell = useCallback(
        (index: number) => {
            if (suppressClick.current) {
                suppressClick.current = false;
                return;
            }
            if (finished) return;
            if (!flagMode && board[index]?.flagged) return;
            if (flagMode) {
                setBoard((prev) => {
                    const cell = prev[index];
                    if (!cell || cell.revealed) return prev;
                    const next = prev.map((c) => ({ ...c }));
                    const target = next[index];
                    if (target) target.flagged = !target.flagged;
                    return next;
                });
                return;
            }
            let nextBoard: Board;
            let nextStatus: "playing" | "won" | "lost" = "playing";
            if (status === "new") {
                // First click: plant mines away from it, then reveal. A flood
                // this early can clear the whole board, so the win check runs
                // here too rather than leaving the game stuck in "playing".
                const planted = plantMines(board, index, Math.random, preset.rows, preset.cols, preset.mines);
                const result = revealCell(planted, index, preset.rows, preset.cols);
                if (result.hitMine) {
                    finishLoss(result, index);
                    return;
                }
                nextBoard = result.board;
                nextStatus = isSolved(nextBoard) ? "won" : "playing";
            } else if (board[index]?.revealed && (board[index]?.adjacent ?? 0) > 0) {
                // Clicking a revealed numbered cell chording-reveals its neighbors.
                const chorded = chordReveal(board, index, preset.rows, preset.cols);
                if (chorded.hitMine) {
                    finishLoss(chorded, -1);
                    return;
                }
                nextBoard = chorded.board;
                nextStatus = isSolved(nextBoard) ? "won" : "playing";
            } else {
                const result = revealCell(board, index, preset.rows, preset.cols);
                if (result.hitMine) {
                    finishLoss(result, index);
                    return;
                }
                nextBoard = result.board;
                nextStatus = isSolved(nextBoard) ? "won" : "playing";
            }
            setBoard(nextBoard);
            setStatus(nextStatus);
            if (nextStatus === "won") {
                recordWin(elapsed);
                playGameSound("win", soundEnabled);
            }
        },
        [board, status, flagMode, finished, preset, elapsed, finishLoss, recordWin, soundEnabled],
    );

    const toggleFlag = useCallback((index: number) => {
        setBoard((prev) => {
            const cell = prev[index];
            if (!cell || cell.revealed) return prev;
            const next = prev.map((c) => ({ ...c }));
            const target = next[index];
            if (target) target.flagged = !target.flagged;
            return next;
        });
    }, []);

    // Touch/pen long-press flags a cell. Mouse pointers are skipped because
    // right-click already flags. Moving > 10px cancels the timer.
    const startLongPress = (index: number, e: React.PointerEvent) => {
        if (finished || e.pointerType === "mouse") return;
        if (board[index]?.revealed) return;
        clearLongPress();
        pressOrigin.current = { x: e.clientX, y: e.clientY };
        longPressTimer.current = setTimeout(() => {
            longPressTimer.current = null;
            suppressClick.current = true;
            toggleFlag(index);
        }, 400);
    };

    const moveLongPress = (e: React.PointerEvent) => {
        const origin = pressOrigin.current;
        if (!origin) return;
        if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) clearLongPress();
    };

    // Right-click flags a cell on pointer devices (see onContextMenu below).

    const flagCountText = `${flagsUsed} / ${preset.mines}`;
    const bestTime = best[difficulty];
    const cellStyle = { "--ms-cols": preset.cols } as CSSProperties;

    return (
        <div className="minesweeper" style={cellStyle}>
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Minesweeper</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Clear the grid without hitting a mine. Right-click or long-press (or toggle flag mode) to flag a
                suspected mine, and click a satisfied number to chord-reveal its neighbors. The first click is always
                safe.
            </p>
            <div className="minesweeper__header">
                <div className="minesweeper__readout">
                    <span className="minesweeper__readout-label">Mines</span>
                    <span className="minesweeper__readout-value">{flagCountText}</span>
                </div>
                <div className="minesweeper__readout">
                    <span className="minesweeper__readout-label">Time</span>
                    <span className="minesweeper__readout-value">{elapsed}s</span>
                </div>
                <div className="minesweeper__readout">
                    <span className="minesweeper__readout-label">Best</span>
                    <span className="minesweeper__readout-value">{bestTime === null ? "-" : `${bestTime}s`}</span>
                </div>
                <fieldset className="minesweeper__difficulties" aria-label="Difficulty">
                    {(Object.keys(DIFFICULTIES) as Difficulty[]).map((key) => (
                        <button
                            key={key}
                            type="button"
                            className={`btn btn--sm ${difficulty === key ? "border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white" : ""}`}
                            aria-pressed={difficulty === key}
                            onClick={() => restartFor(key)}
                        >
                            {DIFFICULTIES[key].label}
                        </button>
                    ))}
                </fieldset>
                <button
                    type="button"
                    className={`btn btn--sm ${flagMode ? "border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white" : ""}`}
                    aria-pressed={flagMode}
                    onClick={() => setFlagMode((prev) => !prev)}
                >
                    Flag mode {flagMode ? "on" : "off"}
                </button>
                <GameSoundToggle enabled={soundEnabled} onToggle={toggleSound} />
                <button type="button" className="btn btn--sm" onClick={restart}>
                    New game
                </button>
            </div>
            <div className="minesweeper__board-wrap">
                <div className="minesweeper__grid">
                    {board.map((cell, i) => {
                        const classes = ["minesweeper__cell"];
                        if (cell.revealed) classes.push("minesweeper__cell--revealed");
                        if (cell.revealed && cell.mine) classes.push("minesweeper__cell--mine");
                        if (cell.revealed && cell.mine && i === loss.exploded)
                            classes.push("minesweeper__cell--exploded");
                        if (cell.flagged) classes.push("minesweeper__cell--flagged");
                        if (cell.flagged && cell.revealed && !cell.mine) classes.push("minesweeper__cell--wrong-flag");
                        if (cell.revealed && cell.adjacent > 0) classes.push(`minesweeper__cell--n${cell.adjacent}`);
                        const label = cell.revealed
                            ? cell.mine
                                ? "mine"
                                : cell.adjacent > 0
                                  ? String(cell.adjacent)
                                  : "empty"
                            : cell.flagged
                              ? "flag"
                              : "hidden";
                        const wrongFlag = cell.flagged && cell.revealed && !cell.mine;
                        return (
                            <button
                                key={i}
                                type="button"
                                className={classes.join(" ")}
                                disabled={finished || (cell.revealed && (cell.adjacent === 0 || cell.mine))}
                                onClick={() => handleCell(i)}
                                onPointerDown={(e) => startLongPress(i, e)}
                                onPointerMove={moveLongPress}
                                onPointerUp={clearLongPress}
                                onPointerCancel={clearLongPress}
                                onContextMenu={(e) => {
                                    e.preventDefault();
                                    if (finished || cell.revealed) return;
                                    toggleFlag(i);
                                }}
                                aria-label={`Cell ${Math.floor(i / preset.cols) + 1},${(i % preset.cols) + 1}: ${label}`}
                            >
                                {cell.flagged ? (
                                    <Flag
                                        size="70%"
                                        strokeWidth={2.5}
                                        aria-hidden="true"
                                        className={wrongFlag ? "minesweeper__icon minesweeper__icon--wrong" : undefined}
                                    />
                                ) : cell.revealed && cell.mine ? (
                                    <Bomb size="70%" strokeWidth={2.5} aria-hidden="true" />
                                ) : cell.revealed && cell.adjacent > 0 ? (
                                    cell.adjacent
                                ) : (
                                    ""
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>
            {finished && (
                <p className="minesweeper__status" role="status" aria-live="polite">
                    {status === "won" ? "Cleared! Nice work." : "Boom -- you hit a mine."}
                </p>
            )}
        </div>
    );
}
