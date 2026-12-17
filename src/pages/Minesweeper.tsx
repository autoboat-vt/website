import { GamePageShell } from "../components/games/GamePageShell";
import Minesweeper from "../components/games/Minesweeper";

/**
 * Minesweeper page (`/games/minesweeper`).
 *
 * The game component is the whole page, so it owns the visible heading -- this
 * page adds only an sr-only h1 to keep exactly one top-level heading per page
 * (the pattern `Metrics.tsx` uses).
 */
export default function MinesweeperPage() {
    return (
        <GamePageShell>
            <h1 className="sr-only">Minesweeper</h1>
            <Minesweeper />
        </GamePageShell>
    );
}
