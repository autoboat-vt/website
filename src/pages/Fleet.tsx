import { Maximize2 } from "lucide-react";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import Card from "../components/Card";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap";

interface VesselSpec {
    label: string;
    value: string;
}

interface Hotspot {
    top: string;
    left: string;
    title: string;
    text: string;
    topTooltip?: boolean;
}

enum VesselStatus {
    Active = "Active",
    InDevelopment = "In Development",
    Retired = "Retired",
}

/**
 * Presentation per status. Retired is deliberately muted and does NOT pulse --
 * the pulse reads as "live right now", which is wrong for a boat we no longer
 * run.
 */
const STATUS_STYLES: Record<VesselStatus, { text: string; dot: string; pulse: boolean }> = {
    [VesselStatus.Active]: { text: "text-emerald-600", dot: "bg-emerald-500", pulse: true },
    [VesselStatus.InDevelopment]: { text: "text-amber-600", dot: "bg-amber-500", pulse: true },
    [VesselStatus.Retired]: {
        // 60% black/white, not the more obvious 45%: at this text size 45%
        // measures only 3.27:1 against the page background, under the 4.5:1
        // WCAG AA floor. 60% gives 5.48:1 light / 6.76:1 dark and still reads
        // as visibly muted next to Active's emerald and In Development's amber.
        text: "text-black/60 dark:text-white/60",
        dot: "bg-black/45 dark:bg-white/45",
        pulse: false,
    },
};

interface Vessel {
    /**
     * Display name. Also used as the section anchor id
     * (`id={name.toLowerCase()}`), so renaming a vessel changes its
     * deep-link URL. `reverse` is a per-card flag, not derived from index --
     * when you add or reorder vessels, re-balance the flags to keep the
     * image-left / image-right zigzag alternating.
     */
    name: string;
    subtitle: string;
    status: VesselStatus;
    image: string;
    imageAlt: string;
    objectPosition?: string;
    imageZoom?: number;
    loading: "eager" | "lazy";
    description: string;
    specs: VesselSpec[];
    hotspots: Hotspot[];
    reverse: boolean;
}

const VESSELS: Vessel[] = [
    {
        name: "Ducky",
        subtitle: "Autonomous JetSki Project",
        status: VesselStatus.Active,
        image: "/images/fleet/ducky.webp",
        imageAlt: "Autonomous JetSki - Ducky",
        objectPosition: "center 40%",
        // First card on the page -- eager + high priority so it can serve as
        // the LCP element. Every other vessel is lazy.
        loading: "eager",
        description:
            "Our newest engineering challenge: converting a standard JetSki hull into a fully autonomous, electric jet propulsion vessel. The team is currently designing custom semi-solid-state battery packs, a robust and safe electrical system to manage the immense power required to drive Ducky, and a jet impeller drive coupling.",
        specs: [],
        hotspots: [],
        reverse: false,
    },
    {
        name: "Theseus",
        subtitle: "Autonomous Motorboat",
        status: VesselStatus.Active,
        image: "/images/fleet/theseus.webp",
        imageAlt: "Autonomous Motorboat - Theseus",
        objectPosition: "75% 70%",
        imageZoom: 1.75,
        loading: "lazy",
        description:
            "Theseus is our high speed autonomous electric motorboat built for Promoting Electric Propulsion (PEP) races and obstacle avoidance. It features a high power electric powertrain, hydrodynamic fittings to optimize hull speed, and real-time computer vision buoy/boat tracking systems.",
        specs: [
            { label: "Length", value: "2 Meters" },
            { label: "Max Speed", value: "15 Knots" },
            { label: "Powertrain", value: "8kW Brushless DC" },
            { label: "Battery", value: "48V LiPo" },
            { label: "Sensors", value: "Compass, GPS, Camera, IMU" },
            { label: "Hull Material", value: "Fiberglass" },
        ],
        hotspots: [
            {
                top: "68%",
                left: "82%",
                title: "Propeller",
                text: "High-pitch underwater propeller optimized for maximum electric torque and speed.",
            },
            {
                top: "65%",
                left: "78%",
                title: "Dual Rudder System",
                text: "High torque rudder system driven by a 4 bar linkage for quick turns.",
            },
            {
                top: "60%",
                left: "68%",
                title: "Watertight Powertrain and Electronics",
                text: "Waterproof electronics and powertrain compartment housing the 8kW brushless DC motor, 48V LiPo batteries, and navigation hardware.",
            },
            {
                top: "57%",
                left: "56%",
                title: "Navigation Sensors",
                text: "GPS, Compass, Camera, and IMU sensors for autonomous pathfinding.",
            },
        ],
        // Flipped to keep the zigzag alternation (image-left, image-right,
        // image-left) after Ducky moved into the first slot.
        reverse: true,
    },
    {
        name: "Lumpy",
        subtitle: "Autonomous Sailboat",
        status: VesselStatus.Retired,
        image: "/images/fleet/lumpy.webp",
        imageAlt: "Autonomous Sailboat - Lumpy",
        objectPosition: "35% 60%",
        loading: "lazy",
        description:
            "Lumpy was our autonomous sailing vessel, designed to compete in the International Robotic Sailing Regatta (also known as SailBOT). It features a fiberglass hull, custom-built rigging, and an extremely robust autonomous navigation software package that chose optimal sailing routes and avoided obstacles in the water. Lumpy has since been retired and is no longer actively sailed.",
        specs: [
            { label: "Length", value: "2 Meters" },
            { label: "Battery", value: "24V LiPo" },
            { label: "Sensors", value: "Anemometer, GPS, IMU, Compass, Camera" },
            { label: "Hull Material", value: "Fiberglass" },
        ],
        hotspots: [
            {
                top: "17%",
                left: "58%",
                topTooltip: true,
                title: "Carbon Fiber Mast",
                text: "Lightweight and high strength mast supporting the main sail and jib rigging.",
            },
            {
                top: "45%",
                left: "55%",
                title: "Main Sail",
                text: "Custom aerodynamic wing sail optimized for high lift-to-drag ratios.",
            },
            {
                top: "48%",
                left: "68%",
                title: "The Jib",
                text: "Front triangular sail used to capture crosswinds and improve maneuverability.",
            },
            {
                top: "85%",
                left: "58%",
                title: "Fiberglass Weighted Keel",
                text: "Weighted hydrodynamic keel using steel shot, which provides self-righting stability and resists drifting.",
            },
            {
                top: "70%",
                left: "60%",
                title: "Navigation Sensors",
                text: "Anemometer, GPS, IMU, Compass, and Camera sensors for autonomous pathfinding.",
            },
        ],
        // Flipped to keep the zigzag alternation (image-left, image-right,
        // image-left) after Ducky moved into the first slot.
        reverse: false,
    },
];

function Hotspot({ hotspot, active, onToggle }: { hotspot: Hotspot; active: boolean; onToggle: () => void }) {
    const btnRef = useRef<HTMLButtonElement>(null);
    const tooltipRef = useRef<HTMLSpanElement>(null);

    // Shift the tooltip so it stays within the image container instead of
    // overflowing when a pin sits near an edge. Measured on hover/focus using
    // pre-transform layout sizes (offsetWidth/Height) so the scale(0.9) rest
    // state doesn't skew the calculation. Sets CSS vars imperatively to avoid
    // a one-frame flash before a React state update would land.
    const measure = () => {
        const btn = btnRef.current;
        const tip = tooltipRef.current;
        if (!btn || !tip) return;
        const container = btn.closest(".fleet-image-container");
        if (!container) return;
        const cRect = container.getBoundingClientRect();
        const bRect = btn.getBoundingClientRect();
        // The button has transform: translate(-50%, -50%), so its rect center
        // is the pin center.
        const pinX = bRect.left + bRect.width / 2 - cRect.left;
        const pinY = bRect.top + bRect.height / 2 - cRect.top;
        const tipW = tip.offsetWidth;
        const tipH = tip.offsetHeight;
        const margin = 8;

        let x = 0;
        const leftEdge = pinX - tipW / 2;
        const rightEdge = pinX + tipW / 2;
        if (leftEdge < margin) x = margin - leftEdge;
        else if (rightEdge > cRect.width - margin) x = cRect.width - margin - rightEdge;

        let y = 0;
        if (hotspot.topTooltip) {
            // --top variant: tooltip extends downward from the pin.
            const bottomEdge = pinY + 1.2 * tipH;
            if (bottomEdge > cRect.height - margin) y = cRect.height - margin - bottomEdge;
        } else {
            // Default: tooltip extends upward from the pin.
            const topEdge = pinY - 1.2 * tipH;
            if (topEdge < margin) y = margin - topEdge;
        }

        tip.style.setProperty("--tooltip-shift-x", `${x}px`);
        tip.style.setProperty("--tooltip-shift-y", `${y}px`);
    };

    return (
        <button
            ref={btnRef}
            type="button"
            className={`hotspot${hotspot.topTooltip ? " hotspot--top" : ""}${active ? " is-active" : ""}`}
            style={{ top: hotspot.top, left: hotspot.left }}
            onMouseEnter={measure}
            onFocus={measure}
            onClick={(e) => {
                e.stopPropagation();
                measure();
                onToggle();
            }}
            aria-label={`${hotspot.title}: ${hotspot.text}`}
        >
            <span className="hotspot__pin" aria-hidden="true"></span>
            <span ref={tooltipRef} className="hotspot__tooltip" role="tooltip">
                <h4>{hotspot.title}</h4>
                <p>{hotspot.text}</p>
            </span>
        </button>
    );
}

function VesselImage({ vessel }: { vessel: Vessel }) {
    const [activeHotspotTitle, setActiveHotspotTitle] = useState<string | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const zoom = vessel.imageZoom ?? 1;
    const [oxStr, oyStr] = (vessel.objectPosition ?? "50% 50%").split(/\s+/);
    const ox = Number.parseFloat(oxStr ?? "50") || 50;
    const oy = Number.parseFloat(oyStr ?? "50") || 50;

    useEffect(() => {
        if (activeHotspotTitle === null) return;

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") setActiveHotspotTitle(null);
        };
        const handleOutside = (e: Event) => {
            const target = e.target;
            const isOwnHotspot =
                target instanceof Element &&
                Boolean(containerRef.current?.contains(target)) &&
                Boolean(target.closest(".hotspot"));
            if (!isOwnHotspot) setActiveHotspotTitle(null);
        };

        document.addEventListener("keydown", handleKeyDown);
        document.addEventListener("pointerdown", handleOutside);
        document.addEventListener("click", handleOutside);
        return () => {
            document.removeEventListener("keydown", handleKeyDown);
            document.removeEventListener("pointerdown", handleOutside);
            document.removeEventListener("click", handleOutside);
        };
    }, [activeHotspotTitle]);

    return (
        <div
            ref={containerRef}
            className="fleet-image-container relative aspect-4/3 w-full rounded-xl shadow-[0_4px_20px_rgba(0,0,0,0.08)]"
        >
            <div className="absolute inset-0 overflow-hidden rounded-xl">
                <img
                    className="block h-full w-full object-cover"
                    src={vessel.image}
                    alt={vessel.imageAlt}
                    loading={vessel.loading}
                    decoding={vessel.loading === "lazy" ? "async" : undefined}
                    style={{
                        ...(vessel.objectPosition ? { objectPosition: vessel.objectPosition } : {}),
                        ...(zoom !== 1
                            ? {
                                  transform: `scale(${zoom})`,
                                  transformOrigin: vessel.objectPosition ?? "center",
                              }
                            : {}),
                    }}
                    {...(vessel.loading === "eager" ? { fetchPriority: "high" } : {})}
                />
            </div>
            {vessel.hotspots.map((h) => {
                const left = Number.parseFloat(h.left);
                const top = Number.parseFloat(h.top);
                return (
                    <Hotspot
                        key={h.title}
                        active={activeHotspotTitle === h.title}
                        onToggle={() => setActiveHotspotTitle((prev) => (prev === h.title ? null : h.title))}
                        hotspot={{
                            ...h,
                            left: `${ox + zoom * (left - ox)}%`,
                            top: `${oy + zoom * (top - oy)}%`,
                        }}
                    />
                );
            })}
        </div>
    );
}

function VesselImageModal({ vessel, onClose }: { vessel: Vessel; onClose: () => void }) {
    const panelRef = useRef<HTMLDivElement>(null);
    const closeBtnRef = useRef<HTMLButtonElement>(null);
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [isOpen, setIsOpen] = useState(false);
    const [mounted, setMounted] = useState(false);
    const [closing, setClosing] = useState(false);

    useEffect(() => {
        setMounted(true);
        const raf = requestAnimationFrame(() => setIsOpen(true));
        return () => {
            cancelAnimationFrame(raf);
            if (closeTimerRef.current !== null) {
                clearTimeout(closeTimerRef.current);
                closeTimerRef.current = null;
            }
        };
    }, []);

    const handleClose = () => {
        if (closeTimerRef.current !== null) return;
        setClosing(true);
        setIsOpen(false);
        closeTimerRef.current = setTimeout(() => {
            closeTimerRef.current = null;
            onClose();
        }, 200);
    };

    useDialogFocusTrap({
        active: mounted && !closing,
        containerRef: panelRef,
        onEscape: handleClose,
        initialFocusRef: closeBtnRef,
    });

    const handleBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
        if (e.target === e.currentTarget) handleClose();
    };

    if (!mounted) return null;

    return (
        <div
            className={`image-modal${isOpen ? " is-open" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label={`${vessel.name} image`}
            onClick={handleBackdropClick}
            onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) handleClose();
            }}
        >
            <div ref={panelRef} className="vessel-image-modal__panel">
                <button
                    type="button"
                    ref={closeBtnRef}
                    className="absolute -top-10 right-0 cursor-pointer border-0 bg-transparent text-3xl leading-none text-white"
                    aria-label="Close preview"
                    onClick={handleClose}
                >
                    &times;
                </button>
                <VesselImage vessel={vessel} />
            </div>
        </div>
    );
}

function FleetCard({ vessel, onImageClick }: { vessel: Vessel; onImageClick: () => void }) {
    const imageCol = (
        <div className="relative self-center max-[900px]:order-1">
            {/* biome-ignore lint/a11y/useSemanticElements: VesselImage contains hotspot <button> elements; a <button> cannot nest another <button>. */}
            <div
                role="button"
                tabIndex={0}
                onClick={onImageClick}
                onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onImageClick();
                    }
                }}
                className="group peer block w-full cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
                aria-label={`Expand ${vessel.name} image`}
            >
                <VesselImage vessel={vessel} />
            </div>
            <p className="mt-2 flex items-center justify-center gap-1.5 text-xs text-black/60 dark:text-white/60">
                <Maximize2 size={12} aria-hidden="true" />
                Click image to expand
            </p>
        </div>
    );

    const infoCol = (
        <div className="flex max-[900px]:order-2 flex-col justify-center">
            <span className="kicker">{vessel.subtitle}</span>
            <p className="text-[1.1rem]">{vessel.description}</p>
            {vessel.specs.length > 0 && (
                <div className="mt-6 grid grid-cols-2 gap-4 border-t border-black/8 pt-6 dark:border-white/10">
                    {vessel.specs.map((spec) => (
                        <div key={spec.label}>
                            <span className="data-callout__label">{spec.label}</span>
                            <span className="data-callout__value">{spec.value}</span>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );

    return (
        <Card
            className={`fleet-card my-6! grid grid-cols-[1.4fr_1fr] gap-8! p-6! max-[900px]:grid-cols-1 max-[900px]:gap-4! max-[900px]:!p-4${vessel.reverse ? " fleet-card--reverse min-[901px]:grid-cols-[1fr_1.4fr]" : ""}`}
        >
            {vessel.reverse ? (
                <>
                    {infoCol}
                    {imageCol}
                </>
            ) : (
                <>
                    {imageCol}
                    {infoCol}
                </>
            )}
        </Card>
    );
}

export default function Fleet() {
    const [modalVessel, setModalVessel] = useState<Vessel | null>(null);

    return (
        <section className="section mx-auto grid max-w-275 gap-4 px-4 py-6" id="fleet-section">
            {/* sr-only: the visible headings on this page are the per-vessel
                h2s, so there was no h1 and the document outline started at
                level 2. This restores one h1 without adding a visible heading
                above the first vessel card. Absolutely positioned by
                `sr-only`, so it does not take a grid track or add a gap. */}
            <h1 className="sr-only">Our Fleet</h1>
            {/* Order is deliberate: active vessels first (Ducky, Theseus),
                then the retired one (Lumpy). Because the id is derived from
                the name, renaming a vessel silently changes its anchor --
                see the note on the Vessel interface. */}
            {VESSELS.map((vessel, i) => (
                <div key={vessel.name} className="contents">
                    <div
                        id={vessel.name.toLowerCase()}
                        className={`fleet-section-title mx-auto flex w-[min(1100px,90%)] items-center gap-4${i === 0 ? " mt-16" : " mt-10"}`}
                    >
                        <span className="h-px flex-1 bg-black/10 dark:bg-white/15" />
                        <h2 className="m-0! flex items-center gap-2.5 font-heading text-[clamp(18px,2.5vw,28px)] font-extrabold">
                            {vessel.name}
                            <span
                                className={`inline-flex items-center gap-1.5 align-middle text-[0.5em] font-semibold uppercase tracking-wide ${STATUS_STYLES[vessel.status].text}`}
                            >
                                <span
                                    className={`inline-block h-2 w-2 rounded-full ${STATUS_STYLES[vessel.status].dot}${STATUS_STYLES[vessel.status].pulse ? " fleet-status-dot" : ""}`}
                                    aria-hidden="true"
                                />
                                {vessel.status}
                            </span>
                        </h2>
                        <span className="h-px flex-1 bg-black/10 dark:bg-white/15" />
                    </div>
                    <FleetCard vessel={vessel} onImageClick={() => setModalVessel(vessel)} />
                </div>
            ))}
            {modalVessel && <VesselImageModal vessel={modalVessel} onClose={() => setModalVessel(null)} />}
        </section>
    );
}
