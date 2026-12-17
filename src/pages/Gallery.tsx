import { AlertCircle, ChevronLeft, ChevronRight, EyeOff, GripVertical, LinkIcon, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import GalleryUpload from "../components/GalleryUpload";
import ImageModal from "../components/ImageModal";
import { clearSession, loadSession, ManageError, type ManageSession, subscribeSession } from "../lib/eventManage";
import {
    type GalleryImage as DriveImage,
    fetchGalleryManifest,
    type GalleryManifest,
    galleryImageUrl,
    galleryPermalinkUrl,
    saveGalleryOrder,
    setPhotoHidden,
} from "../lib/galleryClient";
import { ALL_GALLERY_IMAGES } from "../lib/galleryImages";
import { applyTileOrder, buildGalleryTiles, galleryStatusNote, moveWithin, tileKeysOf } from "../lib/galleryView";
import { SITE_URL } from "../lib/seo";

/**
 * The public gallery.
 *
 * TWO SOURCES, ONE GRID. The curated photos in `src/lib/galleryImages.ts` are
 * part of the site's design and ship with the build. Everything else comes from
 * a Google Drive folder, resolved at runtime -- that is what lets officers add a
 * photo without a redeploy. They are merged here, Drive photos first.
 *
 * WHY A FAILED FETCH IS NOT AN ERROR PAGE. The curated photos are always
 * available, and they are a perfectly good gallery on their own. So a Drive
 * outage degrades to the curated set plus a short note rather than replacing the
 * page with an error. That also means this page cannot be "broken" by a Worker
 * problem -- which matters because the Worker is a different origin.
 */
export default function Gallery() {
    /**
     * The photo id from `/gallery/:photoId`, or undefined on the plain grid.
     *
     * The URL is the single source of truth for which photo is open, rather than
     * component state. That is what makes a shared `/gallery/<id>` link land on
     * the photo instead of the grid, and it keeps back/forward working: opening
     * a photo pushes a history entry, so Back closes the lightbox.
     */
    const { photoId } = useParams<{ photoId?: string }>();
    const navigate = useNavigate();
    /**
     * This entry's router key -- "default" means there is no in-app page behind it.
     */
    const location = useLocation();
    const [manifest, setManifest] = useState<GalleryManifest | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    /** Bumped to re-run the fetch after an upload or a hide. */
    const [reloadToken, setReloadToken] = useState(0);
    /**
     * The current officer session, if any.
     *
     * Re-read on focus so a session that expired while the tab sat open stops
     * offering actions that would only 401.
     */
    const [session, setSession] = useState<ManageSession | null>(() => loadSession());
    /** Set while a hide request is in flight, to disable the button. */
    const [hiding, setHiding] = useState(false);
    /** A failed hide, shown inside the lightbox rather than replacing the page. */
    const [hideError, setHideError] = useState<string | null>(null);
    /**
     * The officer's drag-to-reorder state.
     *
     * Only DEFINES behaviour when a session exists -- a visitor's tiles are not
     * draggable at all, so these stay null for them.
     */
    const [dragKey, setDragKey] = useState<string | null>(null);
    const [overKey, setOverKey] = useState<string | null>(null);
    /** A failed order save, shown above the grid. */
    const [orderError, setOrderError] = useState<string | null>(null);
    /**
     * When the last drag ended, in epoch ms.
     *
     * WARNING: A state flag cannot do this job. `dragEnd` clears the drag state and
     * the browser then dispatches `click`, so by the time the click handler runs
     * the drag looks long finished -- an `if (dragKey) return` guard is dead
     * code. A short time window is the only reliable signal, and it must be a
     * ref: storing it in state would re-render the grid on every drag for a
     * value only the click handler reads.
     */
    const lastDragEndRef = useRef(0);
    const saveSeqRef = useRef(0);
    const pointerDragRef = useRef<{
        pointerId: number;
        key: string;
        startX: number;
        startY: number;
        active: boolean;
        target: HTMLElement;
    } | null>(null);
    const overKeyRef = useRef<string | null>(null);
    const [orderAnnouncement, setOrderAnnouncement] = useState("");
    /**
     * Set while a reorder save is in flight.
     *
     * Deliberately NOT used to disable the whole grid: the save is optimistic, so
     * the officer keeps dragging and each drop supersedes the last. Blocking
     * input here would make a slow connection feel broken.
     */
    const [savingOrder, setSavingOrder] = useState(false);

    useEffect(() => subscribeSession(() => setSession(loadSession())), []);

    useEffect(() => {
        const controller = new AbortController();
        let active = true;

        setLoading(true);
        fetchGalleryManifest(controller.signal)
            .then((next) => {
                if (!active) return;
                setManifest(next);
                setLoadError(null);
            })
            .catch((err: unknown) => {
                if (!active) return;
                // An aborted request is this effect cleaning up, not a failure.
                if (err instanceof Error && err.name === "AbortError") return;
                setLoadError(err instanceof Error ? err.message : "Could not load photos from Google Drive.");
            })
            .finally(() => {
                if (active) setLoading(false);
            });

        return () => {
            active = false;
            controller.abort();
        };
    }, [reloadToken]);

    const refresh = useCallback(() => setReloadToken((n) => n + 1), []);

    /**
     * Open a photo by navigating to its permalink.
     *
     * ONE MECHANISM FOR BOTH SOURCES. Every tile carries a `photoId` (a Drive id,
     * or a stable slug for a curated photo -- see `curatedPhotoId`), so every
     * photo has a real URL. An earlier version kept curated photos in local
     * state because they had no id, which meant they could not be linked at all
     * and the lightbox had no Copy link control for them.
     */
    const openPhoto = useCallback(
        (tile: { photoId: string }) => {
            setHideError(null);
            // `replace: false` so Back closes the lightbox instead of leaving
            // the gallery entirely.
            navigate(`/gallery/${encodeURIComponent(tile.photoId)}`);
        },
        [navigate],
    );

    /** Close the lightbox by returning to the plain grid. */
    const closePhoto = useCallback(() => {
        setHideError(null);
        // WARNING: Do NOT test `window.history.length` here. It counts the whole
        // browser session, so a shared link opened in a fresh tab (the common
        // case for a permalink!) reports a long history and `navigate(-1)` would
        // send the visitor back to whatever site they came from -- off our site
        // entirely. react-router's `key` is "default" only for the app's first
        // entry, which is exactly "there is no in-app page to go back to".
        if (location.key !== "default") navigate(-1);
        else navigate("/gallery", { replace: true });
    }, [navigate, location.key]);

    const tiles = useMemo(() => {
        const drive: DriveImage[] = manifest?.images ?? [];
        const built = buildGalleryTiles(drive, ALL_GALLERY_IMAGES, galleryImageUrl);
        return applyTileOrder(built, manifest?.order ?? []);
    }, [manifest]);

    const statusNote = manifest ? galleryStatusNote(manifest.pending, manifest.warning) : null;
    const driveCount = manifest?.images.length ?? 0;
    /**
     * A local override of the tile order, applied while a drag is being saved.
     *
     * WHY IT EXISTS. The grid is derived from `manifest`, and a refetch after a
     * save takes a round trip -- during which the photos would snap back to the
     * old order and then jump again. Holding the reordered list here keeps the
     * drop looking instant. It is cleared whenever a fresh manifest arrives.
     */
    const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);

    // A new manifest supersedes any local override, so the page converges on the
    // server's answer rather than a stale optimistic one.
    useEffect(() => {
        setPendingOrder(null);
    }, [manifest]);

    const renderedTiles = useMemo(() => {
        if (pendingOrder === null) return tiles;
        return applyTileOrder(tiles, pendingOrder);
    }, [tiles, pendingOrder]);

    /**
     * The photo the lightbox shows, derived entirely from `photoId` + the tiles.
     *
     * WHY DERIVED AND NOT `useState`: the URL already identifies the photo, and a
     * parallel state copy drifts from it -- open a shared link, press Back, and
     * the lightbox stays open over a URL that no longer names that photo.
     * Deriving means there is exactly one answer and Back is correct for free.
     *
     * Matches on `photoId`, which EVERY tile has, so this works for curated
     * photos as well as Drive ones.
     *
     * Declared AFTER `renderedTiles` because it reads that value, and `const`
     * bindings are not hoisted.
     */
    const urlPhoto = useMemo(() => {
        if (!photoId) return null;
        return renderedTiles.find((tile) => tile.photoId === photoId) ?? null;
    }, [photoId, renderedTiles]);

    const modalImage = urlPhoto;

    /**
     * Whether to explain that the requested photo is gone.
     *
     * Gated on `!loading` so it does not flash while the manifest is in flight --
     * before the fetch resolves, EVERY id looks missing.
     */
    const missingPhoto = Boolean(photoId) && !loading && manifest !== null && urlPhoto === null;

    /**
     * Take the open photo off the public gallery.
     *
     * WARNING: HIDES, DOES NOT DELETE. The Drive file and its mirror stay put; the
     * photo can be restored with the "Add photos" panel. That is why there is no
     * confirmation dialog -- undoing it costs one click, so a modal would be
     * friction without protection.
     *
     * Declared after `modalImage` because it reads the open photo, and a `const`
     * is not hoisted into an earlier closure's dependency array.
     */
    const hideCurrent = useCallback(async () => {
        const driveId = modalImage?.driveId;
        if (!session || !driveId) return;
        setHiding(true);
        setHideError(null);
        try {
            await setPhotoHidden(session, driveId, true);
            closePhoto();
            refresh();
        } catch (err) {
            if (err instanceof ManageError && err.status === 401) {
                // Dead token: clear everywhere so sibling controls stay in sync.
                clearSession();
                setSession(null);
            }
            setHideError(err instanceof Error ? err.message : "Could not remove that photo.");
        } finally {
            setHiding(false);
        }
    }, [modalImage, session, refresh, closePhoto]);

    /**
     * Reorder by dragging or moving one photo to another position.
     *
     * Only for a signed-in officer. A visitor's tiles are not draggable and have
     * no move controls (see the grid markup), so this cannot be reached without
     * a session -- and the Worker checks the token again on the write anyway.
     */
    const reorderTo = useCallback(
        (fromKey: string, toKey: string) => {
            if (!session || fromKey === toKey) return;

            const fromIndex = renderedTiles.findIndex((tile) => tile.key === fromKey);
            const toIndex = renderedTiles.findIndex((tile) => tile.key === toKey);
            if (fromIndex < 0 || toIndex < 0) return;

            const next = moveWithin(renderedTiles, fromIndex, toIndex);
            // Tile keys, not Drive ids: the curated photos have no Drive id, and
            // an id-only sequence is why some images could not be reordered.
            const keys = tileKeysOf(next);
            const seq = ++saveSeqRef.current;
            setPendingOrder(keys);
            setOrderError(null);
            setSavingOrder(true);

            saveGalleryOrder(session, keys)
                .then(() => {
                    if (saveSeqRef.current !== seq) return;
                    // Refetch so the manifest (and therefore every other viewer)
                    // reflects the new order, then drop the local override.
                    refresh();
                })
                .catch((err: unknown) => {
                    if (saveSeqRef.current !== seq) return;
                    if (err instanceof ManageError && err.status === 401) {
                        clearSession();
                        setSession(null);
                    }
                    // Roll back to the server's order: showing a saved-looking
                    // arrangement that was not stored is worse than a jump.
                    setPendingOrder(null);
                    setOrderAnnouncement("");
                    setOrderError(err instanceof Error ? err.message : "Could not save the new order.");
                })
                .finally(() => {
                    if (saveSeqRef.current === seq) setSavingOrder(false);
                });
        },
        [renderedTiles, session, refresh],
    );

    const reorderByOffset = useCallback(
        (key: string, delta: -1 | 1) => {
            const fromIndex = renderedTiles.findIndex((tile) => tile.key === key);
            if (fromIndex < 0) return;
            const targetIndex = fromIndex + delta;
            const movedTile = renderedTiles[fromIndex];
            const targetTile = renderedTiles[targetIndex];
            if (!movedTile || !targetTile) return;
            setOrderAnnouncement(`Moved ${movedTile.alt} to position ${targetIndex + 1} of ${renderedTiles.length}.`);
            reorderTo(key, targetTile.key);
        },
        [renderedTiles, reorderTo],
    );

    const clearPointerDrag = useCallback((event: React.PointerEvent<HTMLElement>) => {
        const drag = pointerDragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        try {
            if (drag.target.hasPointerCapture?.(event.pointerId)) {
                drag.target.releasePointerCapture?.(event.pointerId);
            }
        } catch {
            // Pointer capture may already be released.
        }
        pointerDragRef.current = null;
        overKeyRef.current = null;
        setDragKey(null);
        setOverKey(null);
    }, []);

    return (
        <>
            {/* mt-14 (56px) puts the title at roughly the same distance below
                the nav as the first Card on the sibling pages (~56-115px).
                It sat at 24px with the old mt-6, which read as cramped against
                the header. */}
            <div className="mx-4 mt-14 mb-8 text-center">
                {/* sr-only: the visible "Gallery" text below is a section
                    heading (h2). Every page needs exactly one h1 for its
                    document outline, and this page's title is really the
                    same word, so an outline-only h1 avoids duplicating it
                    on screen. */}
                <h1 className="sr-only">Gallery</h1>
                <h2 className="font-heading text-[clamp(22px,3vw,36px)] font-extrabold">Gallery</h2>

                {/* The upload control sits with the heading rather than in the
                    nav: it is officer-only and useless to a visitor, so it
                    belongs on the page it acts on. It renders the sign-in
                    affordance for everyone -- the Worker is the gate, and
                    hiding it would leave an officer unable to discover it. */}
                <div className="mt-4 flex justify-center">
                    <GalleryUpload onUploaded={refresh} />
                </div>
                {statusNote && (
                    <p className="gallery-status" role="status" aria-live="polite">
                        <Loader2 size={14} aria-hidden="true" className="animate-spin" />
                        {statusNote}
                    </p>
                )}
                {loadError && (
                    <p className="gallery-status gallery-status--error" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        {loadError} Showing the team&apos;s featured photos.
                    </p>
                )}
                {/* A shared link whose photo is no longer published. The grid is
                    still shown underneath, so the visitor gets the gallery
                    rather than a dead end. */}
                {missingPhoto && (
                    <p className="gallery-status" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        That photo is no longer in the gallery. Here are the rest of them.
                    </p>
                )}
                {/* Only an officer can reorder, so only an officer is told they
                    can. Showing this to a visitor would advertise a control that
                    does nothing. */}
                {session && renderedTiles.length > 1 && (
                    <>
                        <p className="gallery-status gallery-status--hint" role="note">
                            <GripVertical size={14} aria-hidden="true" />
                            Drag a photo to reorder the gallery, or use the move buttons on each tile.
                            {savingOrder ? " Saving..." : ""}
                        </p>
                        <div className="sr-only" aria-live="polite" aria-atomic="true">
                            {orderAnnouncement}
                        </div>
                    </>
                )}
                {orderError && (
                    <p className="gallery-status gallery-status--error" role="alert">
                        <AlertCircle size={14} aria-hidden="true" />
                        {orderError}
                    </p>
                )}
            </div>
            {/* Two columns on mobile (matching the Our Team gallery) rather
                than one: the list is ~38 photos, and a single full-width
                column turns the page into an ~11,000px scroll. */}
            <div className="photo-container mx-auto grid max-w-275 grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3 px-4 pb-50 max-[620px]:grid-cols-2 max-[620px]:gap-2">
                {renderedTiles.map((photo, index) => {
                    // EVERY tile is draggable for an officer now -- curated photos
                    // included, which is what "some images can't be reordered"
                    // was about. Ordering is a property of the KEY, not of a Drive
                    // id, so both sources share one sequence.
                    const canReorder = Boolean(session);
                    const isDragging = dragKey === photo.key;
                    const isDropTarget = overKey === photo.key && dragKey !== null && dragKey !== photo.key;

                    return (
                        <div
                            key={photo.key}
                            data-tile-key={photo.key}
                            className={[
                                "gallery-tile",
                                canReorder ? "gallery-tile--draggable" : "",
                                isDragging ? "gallery-tile--dragging" : "",
                                isDropTarget ? "gallery-tile--drop-target" : "",
                            ]
                                .filter(Boolean)
                                .join(" ")}
                        >
                            <button
                                type="button"
                                draggable={canReorder}
                                className="group block cursor-pointer border-none bg-none p-0 m-0 focus-visible:rounded-[10px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fontcolor gallery-tile__trigger"
                                onDragStart={(event) => {
                                    if (!canReorder) return;
                                    setDragKey(photo.key);
                                    setOrderError(null);
                                    // Firefox will not start a drag without data, and
                                    // `effectAllowed` is what makes the cursor read as
                                    // "move" instead of "copy".
                                    event.dataTransfer.effectAllowed = "move";
                                    event.dataTransfer.setData("text/plain", photo.key);
                                }}
                                onDragOver={(event) => {
                                    if (!canReorder || dragKey === null) return;
                                    // preventDefault is what marks the tile a valid
                                    // drop target; without it `drop` never fires.
                                    event.preventDefault();
                                    event.dataTransfer.dropEffect = "move";
                                    // Guarded: dragover fires continuously, and an
                                    // unguarded setState re-renders the whole grid on
                                    // every pointer move.
                                    if (overKey !== photo.key) setOverKey(photo.key);
                                }}
                                onDrop={(event) => {
                                    if (!canReorder) return;
                                    event.preventDefault();
                                    if (dragKey !== null) reorderTo(dragKey, photo.key);
                                    setDragKey(null);
                                    setOverKey(null);
                                }}
                                onDragEnd={() => {
                                    // Always clear, including a cancelled drag (Escape,
                                    // or dropped outside the grid) -- a stuck
                                    // highlight makes the page look broken.
                                    setDragKey(null);
                                    setOverKey(null);
                                    // Record the end so the click that follows a drag
                                    // can be ignored. See `lastDragEndRef`.
                                    lastDragEndRef.current = Date.now();
                                }}
                                onClick={() => {
                                    // A drag is usually followed by a click, which
                                    // would pop the lightbox for the photo the
                                    // officer just moved. The window is short enough
                                    // that a deliberate click is never swallowed.
                                    if (Date.now() - lastDragEndRef.current < 250) return;
                                    openPhoto(photo);
                                }}
                            >
                                {/* overflow-hidden clips the hover scale-up to the rounded corners. */}
                                <div className="overflow-hidden rounded-lg">
                                    <img
                                        src={photo.src}
                                        alt={photo.alt}
                                        loading="lazy"
                                        decoding="async"
                                        /* A dragged image intercepts the browser's own
                                           drag preview without this. */
                                        draggable={false}
                                        className="block aspect-4/3 w-full object-cover transition-[transform,box-shadow] duration-300 group-hover:scale-[1.04] group-hover:shadow-[0_8px_16px_rgba(0,0,0,0.12)] dark:group-hover:shadow-[0_8px_16px_rgba(0,0,0,0.3)]"
                                    />
                                </div>
                            </button>
                            {canReorder && renderedTiles.length > 1 && (
                                <div className="gallery-tile__controls">
                                    <button
                                        type="button"
                                        className="gallery-tile__move"
                                        aria-label={`Move ${photo.alt} earlier`}
                                        aria-disabled={index === 0}
                                        onClick={() => {
                                            if (index > 0) reorderByOffset(photo.key, -1);
                                        }}
                                    >
                                        <ChevronLeft size={14} aria-hidden="true" />
                                    </button>
                                    <span
                                        className="gallery-tile__handle"
                                        aria-hidden="true"
                                        onPointerDown={(event) => {
                                            if (!canReorder || event.pointerType === "mouse") return;
                                            try {
                                                event.currentTarget.setPointerCapture?.(event.pointerId);
                                            } catch {
                                                // Synthetic pointer events in tests may not have an active pointer.
                                            }
                                            overKeyRef.current = null;
                                            pointerDragRef.current = {
                                                pointerId: event.pointerId,
                                                key: photo.key,
                                                startX: event.clientX,
                                                startY: event.clientY,
                                                active: false,
                                                target: event.currentTarget,
                                            };
                                        }}
                                        onPointerMove={(event) => {
                                            const drag = pointerDragRef.current;
                                            if (!drag || drag.pointerId !== event.pointerId) return;
                                            if (!drag.active) {
                                                const dx = event.clientX - drag.startX;
                                                const dy = event.clientY - drag.startY;
                                                if (
                                                    !Number.isFinite(dx) ||
                                                    !Number.isFinite(dy) ||
                                                    Math.hypot(dx, dy) <= 8
                                                ) {
                                                    return;
                                                }
                                                drag.active = true;
                                                setDragKey(drag.key);
                                                setOrderError(null);
                                            }
                                            if (typeof document.elementFromPoint === "function") {
                                                const hit = document.elementFromPoint(event.clientX, event.clientY);
                                                const targetKey =
                                                    hit?.closest("[data-tile-key]")?.getAttribute("data-tile-key") ??
                                                    null;
                                                if (overKeyRef.current !== targetKey) {
                                                    overKeyRef.current = targetKey;
                                                    setOverKey(targetKey);
                                                }
                                            }
                                        }}
                                        onPointerUp={(event) => {
                                            const drag = pointerDragRef.current;
                                            if (!drag || drag.pointerId !== event.pointerId) return;
                                            try {
                                                if (drag.target.hasPointerCapture?.(event.pointerId)) {
                                                    drag.target.releasePointerCapture?.(event.pointerId);
                                                }
                                            } catch {
                                                // Pointer capture may already be released.
                                            }
                                            const fromKey = drag.key;
                                            const wasActive = drag.active;
                                            const fallbackKey = overKeyRef.current ?? overKey;
                                            const pointKey =
                                                typeof document.elementFromPoint === "function"
                                                    ? (document
                                                          .elementFromPoint(event.clientX, event.clientY)
                                                          ?.closest("[data-tile-key]")
                                                          ?.getAttribute("data-tile-key") ?? null)
                                                    : null;
                                            const targetKey = pointKey ?? fallbackKey;
                                            pointerDragRef.current = null;
                                            overKeyRef.current = null;
                                            setDragKey(null);
                                            setOverKey(null);
                                            if (wasActive) {
                                                lastDragEndRef.current = Date.now();
                                                if (targetKey && targetKey !== fromKey) {
                                                    reorderTo(fromKey, targetKey);
                                                }
                                            }
                                        }}
                                        onPointerCancel={clearPointerDrag}
                                    >
                                        <GripVertical size={14} />
                                    </span>
                                    <button
                                        type="button"
                                        className="gallery-tile__move"
                                        aria-label={`Move ${photo.alt} later`}
                                        aria-disabled={index === renderedTiles.length - 1}
                                        onClick={() => {
                                            if (index < renderedTiles.length - 1) reorderByOffset(photo.key, 1);
                                        }}
                                    >
                                        <ChevronRight size={14} aria-hidden="true" />
                                    </button>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {/* The Drive-loading state lives BELOW the grid so the curated
                photos paint immediately instead of waiting on the Worker. */}
            {loading && driveCount === 0 && (
                <p className="gallery-status" role="status">
                    <Loader2 size={14} aria-hidden="true" className="animate-spin" />
                    Loading photos from Google Drive...
                </p>
            )}

            <ImageModal
                src={modalImage?.src}
                alt={modalImage?.alt}
                caption={modalImage?.caption}
                onClose={closePhoto}
                actions={
                    // EVERY photo gets Copy link, because every tile has a
                    // `photoId` (a Drive id or a curated slug). Only the REMOVE
                    // action is conditional: a curated photo has no Drive file,
                    // so the hide endpoint would 404 on it.
                    modalImage ? (
                        <>
                            {/* The shareable link is THIS page's URL, on the
                                site's own domain -- not the Worker URL the <img>
                                loads from. */}
                            <CopyLinkButton photoId={modalImage.photoId} />
                            {session && modalImage.driveId ? (
                                <>
                                    <button
                                        type="button"
                                        className="btn btn--sm image-modal__action"
                                        onClick={hideCurrent}
                                        disabled={hiding}
                                    >
                                        <EyeOff size={15} aria-hidden="true" />
                                        {hiding ? "Removing..." : "Remove from gallery"}
                                    </button>
                                    {hideError && (
                                        <p className="image-modal__error" role="alert">
                                            {hideError}
                                        </p>
                                    )}
                                </>
                            ) : null}
                        </>
                    ) : null
                }
            />
        </>
    );
}

/**
 * Copy the photo's site-domain permalink to the clipboard.
 *
 * WHY IT EXISTS AT ALL: the address bar already holds this URL once the photo is
 * open, so this is mostly discoverability -- the alternative is telling people
 * "open the photo and copy the URL", which nobody does. It also makes it obvious
 * that the shareable link is `autoboat.aoe.vt.edu`, not the `workers.dev` host
 * the image bytes happen to come from.
 *
 * WARNING: `navigator.clipboard` requires a secure context and can be absent
 * (older browsers) or reject (permissions policy). A failed copy must not look
 * like a failed page, so the label flips to "Copy failed" and reverts.
 */
function CopyLinkButton({ photoId }: { photoId: string }) {
    const [label, setLabel] = useState("Copy link");
    /**
     * The revert timer, so it can be cleared on unmount.
     *
     * WARNING: Without this the timer fires into an unmounted component -- a
     * stray setState after the lightbox closes (React logs a warning, and the
     * update is discarded). It also keeps a test that closes the lightbox from
     * leaking a pending timer.
     */
    const revertRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (revertRef.current) clearTimeout(revertRef.current);
        };
    }, []);

    // Reset when the lightbox moves to a different photo, or the label would say
    // "Link copied" for a photo that was never copied.
    useEffect(() => {
        if (revertRef.current) {
            clearTimeout(revertRef.current);
            revertRef.current = null;
        }
        setLabel("Copy link");
    }, [photoId]);

    const copy = useCallback(async () => {
        const url = galleryPermalinkUrl(photoId, SITE_URL);
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(url);
            } else {
                const textarea = document.createElement("textarea");
                textarea.value = url;
                textarea.setAttribute("readonly", "");
                textarea.style.position = "fixed";
                textarea.style.opacity = "0";
                document.body.appendChild(textarea);
                textarea.select();
                const ok = document.execCommand("copy");
                document.body.removeChild(textarea);
                if (!ok) throw new Error("copy failed");
            }
            setLabel("Link copied");
        } catch {
            setLabel("Copy failed");
        }
        // Revert on a timer so the control stays truthful for the next photo.
        if (revertRef.current) clearTimeout(revertRef.current);
        revertRef.current = setTimeout(() => setLabel("Copy link"), 2000);
    }, [photoId]);

    return (
        <button type="button" className="btn btn--sm image-modal__action" onClick={copy}>
            <LinkIcon size={15} aria-hidden="true" />
            {label}
        </button>
    );
}
