import BlockDrop from "../components/games/BlockDrop";

/**
 * Block Drop page (`/games/block-drop`), a Tetris-style falling-block game.
 *
 * The game component is the whole page, so it owns the visible heading -- this
 * page adds only an sr-only h1 to keep exactly one top-level heading per page
 * (the pattern `Metrics.tsx` uses).
 */
export default function BlockDropPage() {
    return (
        <section className="section mx-auto grid max-w-275 gap-6 px-4 py-10">
            <h1 className="sr-only">Block Drop</h1>
            <BlockDrop />
        </section>
    );
}
