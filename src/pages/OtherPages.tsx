import { PageCardGrid, type PageCardLink } from "../components/PageCards";

/**
 * A feature page that isn't in the main navigation but is still public.
 * The route exists regardless of what's listed here -- this array only
 * controls what the Other Pages page advertises.
 */
const FEATURE_PAGES: PageCardLink[] = [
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
    {
        to: "/games",
        title: "Games",
        description: "A small collection of browser games: Word Guess, Block Drop, 2048, and Minesweeper.",
    },
];

export default function OtherPages() {
    return (
        <section className="section mx-auto grid max-w-275 gap-8 px-4 py-16">
            {/* The card grid is the whole page now -- keep an accessible page
                heading for screen readers without rendering a visible intro. */}
            <h1 className="sr-only">Other Pages</h1>
            <div className="grid gap-4">
                <h2 className="m-0 font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Pages</h2>
                <PageCardGrid pages={FEATURE_PAGES} />
            </div>
        </section>
    );
}
