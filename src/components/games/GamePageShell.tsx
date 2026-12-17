import { ArrowLeft } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Link } from "react-router-dom";

/**
 * The layout wrapper shared by the four game pages.
 *
 * It carries the "Back to Games" bar so every game has a way out besides the
 * browser back button. It lives in the page layer (not the game component)
 * because the game components are rendered without a router in their unit
 * tests, and a <Link> there would throw.
 */
export function GamePageShell({ children }: { children: ReactNode }): ReactElement {
    return (
        <section className="section game-page mx-auto grid max-w-275 gap-6 px-4 py-10">
            <nav className="game-breadcrumb" aria-label="Game navigation">
                <Link to="/games" className="game-breadcrumb__link">
                    <ArrowLeft size={16} aria-hidden="true" />
                    <span>Back to Games</span>
                </Link>
            </nav>
            {children}
        </section>
    );
}
