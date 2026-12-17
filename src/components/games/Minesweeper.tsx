import { useCallback, useEffect, useState } from "react";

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

export function emptyBoard(): Board {
    return Array.from({ length: SIZE * SIZE }, emptyCell);
}

/** All in-bounds neighbor indexes around index i. */
export function neighborsOf(i: number): number[] {
    const r = Math.floor(i / SIZE);
    const c = i % SIZE;
    const out: number[] = [];
    for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (nr < 0 || nr >= SIZE || nc < 0 || nc >= SIZE) continue;
            out.push(nr * SIZE + nc);
        }
    }
    return out;
}

/**
 * Plants MINE_COUNT mines, excluding the first-clicked cell and its
 * neighbors so the opening reveal is never a loss and always has room to
 * flood. Accepts a sampler so tests can pin the mine placement.
 */
export function plantMines(board: Board, firstIndex: number, sampler: () => number = Math.random): Board {
    const forbidden = new Set<number>([firstIndex, ...neighborsOf(firstIndex)]);
    const candidates = board.map((_, i) => i).filter((i) => !forbidden.has(i));
    const next = board.map((cell) => ({ ...cell }));
    let placed = 0;
    while (placed < MINE_COUNT && candidates.length > 0) {
        const pick = Math.floor(sampler() * candidates.length);
        const index = candidates.splice(pick, 1)[0];
        if (index === undefined) break;
        const target = next[index];
        if (target) target.mine = true;
        placed += 1;
    }
    for (let i = 0; i < next.length; i++) {
        const cell = next[i];
        if (cell) cell.adjacent = neighborsOf(i).filter((n) => next[n]?.mine).length;
    }
    return next;
}

/** Adjacent mine count for a cell, for tests. */
export function neighborMines(board: Board, i: number): number {
    return neighborsOf(i).filter((n) => board[n]?.mine).length;
}

/**
 * Reveals a cell. If it has zero adjacent mines, floods to every connected
 * zero-count cell and their borders. Revealing a mine loses the game; a flag
 * protects a cell from being revealed.
 */
export function revealCell(board: Board, index: number): { board: Board; hitMine: boolean } {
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
            for (const n of neighborsOf(i)) {
                const neighbor = next[n];
                if (neighbor && !neighbor.revealed && !neighbor.flagged && !neighbor.mine) {
                    stack.push(n);
                }
            }
        }
    }
    return { board: next, hitMine: false };
}

/** True when every non-mine cell is revealed. */
export function isSolved(board: Board): boolean {
    return board.every((cell) => cell.revealed || cell.mine);
}

function countFlags(board: Board): number {
    return board.filter((cell) => cell.flagged).length;
}

export default function Minesweeper() {
    const [board, setBoard] = useState<Board>(emptyBoard);
    const [status, setStatus] = useState<"new" | "playing" | "won" | "lost">("new");
    const [flagMode, setFlagMode] = useState(false);
    const [elapsed, setElapsed] = useState(0);

    const started = status === "playing";
    const finished = status === "won" || status === "lost";
    const flagsUsed = countFlags(board);

    const restart = useCallback(() => {
        setBoard(emptyBoard());
        setStatus("new");
        setElapsed(0);
    }, []);

    // Timer runs only while playing.
    useEffect(() => {
        if (!started) return;
        const interval = setInterval(() => setElapsed((prev) => prev + 1), 1000);
        return () => clearInterval(interval);
    }, [started]);

    const handleCell = useCallback(
        (index: number) => {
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
            if (status === "new") {
                // First click: plant mines away from it, then reveal.
                const planted = plantMines(board, index);
                const result = revealCell(planted, index);
                setBoard(result.board);
                setStatus(result.hitMine ? "lost" : "playing");
                return;
            }
            const result = revealCell(board, index);
            if (result.hitMine) {
                // Reveal every mine so the player sees what they missed.
                const revealed = result.board.map((c) => (c.mine ? { ...c, revealed: true } : c));
                setBoard(revealed);
                setStatus("lost");
                return;
            }
            setBoard(result.board);
            if (isSolved(result.board)) setStatus("won");
        },
        [board, status, flagMode, finished],
    );

    // Right-click flags a cell on pointer devices (see onContextMenu below).

    const flagCountText = `${flagsUsed} / ${MINE_COUNT}`;

    return (
        <div className="minesweeper">
            <h2 className="m-0 mb-2 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Minesweeper</h2>
            <p className="m-0 mb-4 text-sm text-hovercolor">
                Clear the 9x9 grid without hitting a mine. Right-click (or toggle flag mode) to flag a suspected mine.
                The first click is always safe.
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
                <button
                    type="button"
                    className={`btn btn--sm ${flagMode ? "border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white" : ""}`}
                    aria-pressed={flagMode}
                    onClick={() => setFlagMode((prev) => !prev)}
                >
                    Flag mode {flagMode ? "on" : "off"}
                </button>
                <button type="button" className="btn btn--sm" onClick={restart}>
                    New game
                </button>
            </div>
            <div className="minesweeper__grid">
                {board.map((cell, i) => {
                    const classes = ["minesweeper__cell"];
                    if (cell.revealed) classes.push("minesweeper__cell--revealed");
                    if (cell.revealed && cell.mine) classes.push("minesweeper__cell--mine");
                    if (cell.flagged) classes.push("minesweeper__cell--flagged");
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
                    return (
                        <button
                            key={i}
                            type="button"
                            className={classes.join(" ")}
                            onClick={() => handleCell(i)}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                if (finished || cell.revealed) return;
                                setBoard((prev) => {
                                    const next = prev.map((c) => ({ ...c }));
                                    const target = next[i];
                                    if (target) target.flagged = !target.flagged;
                                    return next;
                                });
                            }}
                            aria-label={`Cell ${Math.floor(i / SIZE) + 1},${(i % SIZE) + 1}: ${label}`}
                        >
                            {cell.revealed
                                ? cell.mine
                                    ? "X"
                                    : cell.adjacent > 0
                                      ? cell.adjacent
                                      : ""
                                : cell.flagged
                                  ? "F"
                                  : ""}
                        </button>
                    );
                })}
            </div>
            {finished && (
                <p className="minesweeper__status" role="status" aria-live="polite">
                    {status === "won" ? "Cleared! Nice work." : "Boom -- you hit a mine."}
                </p>
            )}
        </div>
    );
}
