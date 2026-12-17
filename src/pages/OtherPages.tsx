import { ArrowRight, ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";

/**
 * A feature page that isn't in the main navigation but is still public.
 * The route exists regardless of what's listed here -- this array only
 * controls what the Other Pages page advertises.
 */
interface FeaturePage {
    /**
     * An in-app route (e.g. `/gallery`) for internal entries, or a full URL
     * (e.g. `https://autoboat.aoe.vt.edu/documentation/`) when `external` is
     * set.
     */
    to: string;
    title: string;
    description: string;
    /**
     * True for a destination on a different host, which is rendered as an
     * `<a target="_blank">` instead of a react-router `<Link>`.
     *
     * WARNING: This flag is what selects the element, so it must match the
     * shape of `to`. A `Link` pointing at an absolute external URL would be
     * treated as an in-app path.
     */
    external?: boolean;
}

const FEATURE_PAGES: FeaturePage[] = [
    {
        to: "/live",
        title: "Live Map",
        description:
            "Real-time GPS positions, waypoints, and telemetry from our boats. Most of the time these are simulation runs; the real boats only appear during testing and competitions.",
    },
    {
        to: "/calendar",
        title: "Calendar",
        description:
            "Meeting times, work sessions, and competition dates, pulled straight from our Discord server. You can also subscribe to it from your own calendar app.",
    },
    {
        to: "/gallery",
        title: "Gallery",
        description: "Photos of the team at work in the Ware Lab and out on the water.",
    },
    {
        to: "/metrics",
        title: "Server Metrics",
        description:
            "Live metrics from our telemetry server: request counts, error rates, response latency, and database activity.",
    },
    {
        // External: the docs site is a separate deployment of the `documentation`
        // repo, not a route in this app. `external: true` renders it as a plain <a>.
        //
        // NOTE: Points at OUR domain, not the Cloudflare host. The content is
        // served by Cloudflare Pages (https://autoboat-docs.pages.dev), but
        // /documentation/ on the main site is a loader page that frames it. That
        // is the URL people share, and it keeps them on the team's domain. The
        // GitHub Pages copy (autoboat-vt.github.io/documentation) is a mirror of
        // the same build.
        to: "https://autoboat.aoe.vt.edu/documentation/",
        title: "Documentation",
        description: "Technical write-ups, build logs, and guides for our boats and software, maintained by the team.",
        external: true,
    },
];

/**
 * Browser games, all in-app routes.
 *
 * Naming: "Wordle" and "Tetris" are trademarks (New York Times, The Tetris
 * Company), so the games use descriptive names and the trademarked words
 * appear only as style descriptions ("a Wordle-style word game"). See the
 * header comments on each game component for the full rationale.
 */
const GAMES: FeaturePage[] = [
    {
        to: "/games/word-guess",
        title: "Word Guess",
        description:
            "A Wordle-style word puzzle: guess the hidden five-letter word in six tries, with color clues after every guess.",
    },
    {
        to: "/games/block-drop",
        title: "Block Drop",
        description:
            "A Tetris-style falling-block game: stack the pieces, fill rows to clear them, and keep the stack off the floor.",
    },
    {
        to: "/games/2048",
        title: "2048",
        description:
            "Slide and merge numbered tiles on a 4x4 grid until you build the 2048 tile. Your best score is saved.",
    },
    {
        to: "/games/minesweeper",
        title: "Minesweeper",
        description:
            "Clear a 9x9 grid of ten hidden mines using the number clues. The first click is always safe, and you can flag suspected mines.",
    },
];

/** Shared card styling so the internal and external branches cannot drift. */
const CARD_CLASS =
    "group flex flex-col gap-3 rounded-2xl border border-cardborder bg-card p-6 text-left text-fontcolor no-underline backdrop-blur-md transition-[border-color] duration-200 hover:border-fontcolor/20 hover:text-fontcolor focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fontcolor";

/**
 * One card in a grid: title, description, and an affordance styled as a
 * button. The affordance is deliberately a <span> -- the whole card is already
 * the link, and nesting an interactive element inside a link is invalid HTML.
 */
function PageCard({ page }: { page: FeaturePage }) {
    return (
        <>
            <h3 className="m-0 font-heading text-xl font-extrabold">{page.title}</h3>
            <p className="m-0 text-[0.95rem] leading-relaxed text-hovercolor">{page.description}</p>
            {/* The maroon fill + white text matches the Header nav pill and the
                Home page buttons. NOTE: the `hover:*` utilities are load-bearing
                -- the shared `.btn:hover` rule flips the fill to
                `--color-fontcolor` (near-black) and the global `a:hover` flips
                the text, both of which would break the white-on-maroon pairing.
                The hover fill is burnt orange (`hover:bg-accent-2`), chosen by
                the maintainer -- see the note on `--color-accent-2` in app.css
                for the measured contrast. */}
            <span className="btn btn--sm mt-auto w-fit border-transparent bg-accent font-bold text-white hover:border-transparent hover:bg-accent-2 hover:text-white">
                {page.external ? "Visit" : "Open"} {page.title}
                {page.external ? (
                    <ExternalLink size={16} aria-hidden="true" />
                ) : (
                    <ArrowRight size={16} aria-hidden="true" />
                )}
            </span>
        </>
    );
}

/** The card grid shared by both sections. */
function CardGrid({ pages }: { pages: FeaturePage[] }) {
    return (
        <div className="grid gap-4 min-[700px]:grid-cols-2 min-[1000px]:grid-cols-3">
            {pages.map((page) =>
                // External destinations leave the site, so they get a plain
                // anchor with the same new-tab treatment as Footer.tsx.
                // In-app destinations stay react-router <Link>s so client
                // navigation and SPA routing keep working.
                page.external ? (
                    <a key={page.to} href={page.to} target="_blank" rel="noopener noreferrer" className={CARD_CLASS}>
                        <PageCard page={page} />
                        <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                ) : (
                    <Link key={page.to} to={page.to} className={CARD_CLASS}>
                        <PageCard page={page} />
                    </Link>
                ),
            )}
        </div>
    );
}

export default function OtherPages() {
    return (
        <section className="section mx-auto grid max-w-275 gap-8 px-4 py-16">
            {/* The card grid is the whole page now -- keep an accessible page
                heading for screen readers without rendering a visible intro. */}
            <h1 className="sr-only">Other Pages</h1>
            <div className="grid gap-4">
                <h2 className="m-0 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Pages</h2>
                <CardGrid pages={FEATURE_PAGES} />
            </div>
            <div className="grid gap-4">
                <h2 className="m-0 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Games</h2>
                <CardGrid pages={GAMES} />
            </div>
        </section>
    );
}
