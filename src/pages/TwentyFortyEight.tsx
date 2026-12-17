import { GamePageShell } from "../components/games/GamePageShell";
import TwentyFortyEight from "../components/games/TwentyFortyEight";

/**
 * 2048 page (`/games/2048`), the sliding-tile number puzzle.
 *
 * The game component is the whole page, so it owns the visible heading -- this
 * page adds only an sr-only h1 to keep exactly one top-level heading per page
 * (the pattern `Metrics.tsx` uses).
 */
export default function TwentyFortyEightPage() {
    return (
        <GamePageShell>
            <h1 className="sr-only">2048</h1>
            <TwentyFortyEight />
        </GamePageShell>
    );
}
