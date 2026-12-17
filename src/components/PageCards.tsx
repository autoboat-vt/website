import { ArrowRight, ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";

/**
 * A destination that gets a link card in a hub grid (Other Pages or Games).
 *
 * The route exists regardless of what's listed here -- these arrays only
 * control what the hub page advertises.
 */
export interface PageCardLink {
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
    /**
     * Optional short stat line shown above the CTA (e.g. a saved best score or
     * streak). Rendered as a pill so it is not confused with the description.
     */
    badge?: string;
}

/** Shared card styling so the internal and external branches cannot drift. */
const CARD_CLASS =
    "group flex flex-col gap-3 rounded-2xl border border-cardborder bg-card p-6 text-left text-fontcolor no-underline backdrop-blur-md transition-[border-color] duration-200 hover:border-fontcolor/20 hover:text-fontcolor focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fontcolor";

/**
 * One card in a grid: title, description, and an affordance styled as a
 * button. The affordance is deliberately a <span> -- the whole card is already
 * the link, and nesting an interactive element inside a link is invalid HTML.
 */
function PageCard({ page }: { page: PageCardLink }) {
    return (
        <>
            <h3 className="m-0 font-heading text-xl font-extrabold">{page.title}</h3>
            <p className="m-0 text-[0.95rem] leading-relaxed text-hovercolor">{page.description}</p>
            {page.badge && <span className="page-card__badge">{page.badge}</span>}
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

/** The card grid shared by the hub pages (Other Pages and Games). */
export function PageCardGrid({ pages }: { pages: PageCardLink[] }) {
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
