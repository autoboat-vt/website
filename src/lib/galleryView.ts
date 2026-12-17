/**
 * Presentation logic for the gallery grid.
 *
 * Kept separate from `galleryClient.ts` (which does network I/O) so the merge
 * and alt-text rules can be unit-tested without a fetch, and separate from the
 * page so the same rules can be reused if another page ever lists photos.
 */

import type { GalleryImage } from "./galleryClient";
import { altFromFileName, curatedPhotoId } from "./galleryPhoto";

export { altFromFileName, curatedPhotoId };

/** One tile as the page renders it. */
export interface GalleryTile {
    /** Stable React key. */
    key: string;
    /** Resolved image URL. */
    src: string;
    /** Alt text and, in the lightbox, the caption. */
    alt: string;
    /** Optional longer caption shown under the enlarged photo. */
    caption?: string;
    /**
     * The id this photo is shared by, i.e. the `<id>` in `/gallery/<id>`.
     *
     * WARNING: This is present on EVERY tile, from BOTH sources, and that is the
     * point. It used to be that only Drive photos had an id, so only they could
     * be linked -- curated photos opened in local state and therefore had no
     * shareable URL and no Copy link control. A curated photo now gets a stable
     * slug from `curatedPhotoId`, so every photo in the grid behaves the same.
     */
    photoId: string;
    /**
     * The Drive file id, for tiles that came from the Drive manifest.
     *
     * WARNING: Undefined for the curated (build-time) tiles. Those are part of the
     * site's design, not the team's photo library, so there is nothing to hide
     * -- and the hide endpoint would 404 on them. The page uses this to decide
     * whether to offer the photo's REMOVAL action.
     *
     * NOTE: An absent id does NOT mean the tile cannot be reordered or linked.
     * Ordering uses `key` (see `tileKeysOf`), and linking uses `photoId`.
     */
    driveId?: string;
}

/**
 * Build the tiles the grid renders.
 *
 * ORDER: the Drive images come first, newest first (the Worker already sorts
 * them that way), then the curated site photos. Reason: the Drive folder is
 * where new photos land, so a visitor should see the latest activity first;
 * the curated set is the historical/editorial selection and reads as an
 * archive underneath.
 *
 * DEDUPE: by `src`. The two sources cannot collide today -- curated images are
 * `/images/...` paths on this origin while Drive images are Worker URLs -- but
 * a future change that served a Drive photo through a local path would
 * otherwise render the same tile twice and trip React's duplicate-key warning.
 * The first occurrence wins, so the Drive (newer) copy is kept.
 */
export function buildGalleryTiles(
    drive: readonly GalleryImage[],
    curated: readonly { src: string; alt: string; caption?: string }[],
    imageUrl: (id: string) => string,
): GalleryTile[] {
    const tiles: GalleryTile[] = [];
    const seen = new Set<string>();

    for (const image of drive) {
        const src = imageUrl(image.id);
        if (seen.has(src)) continue;
        seen.add(src);
        const alt = altFromFileName(image.name);
        tiles.push({ key: `drive:${image.id}`, src, alt, photoId: image.id, driveId: image.id });
    }

    for (const image of curated) {
        if (seen.has(image.src)) continue;
        seen.add(image.src);
        tiles.push({
            key: `site:${image.src}`,
            src: image.src,
            alt: image.alt,
            // A synthetic, stable id -- see `curatedPhotoId`. This is what lets a
            // curated photo be linked and reordered like a Drive one.
            photoId: curatedPhotoId(image.src),
            ...(image.caption ? { caption: image.caption } : {}),
        });
    }

    return tiles;
}

/**
 * Every tile key, in display order -- the sequence a reorder request sends.
 *
 * WARNING: This uses `key`, not `driveId`. Curated photos have no Drive id, and an
 * id-based sequence could therefore only ever describe the Drive half of the
 * grid -- which is why "some images can't be reordered". Keys are unique across
 * BOTH sources (`drive:<id>` / `site:<src>`), so one sequence can express the
 * whole grid.
 */
export function tileKeysOf(tiles: readonly GalleryTile[]): string[] {
    return tiles.map((tile) => tile.key);
}

/**
 * Re-apply a saved order to a tile list, for immediate feedback.
 *
 * Works on EVERY tile, curated included. Keys in `order` that are not in the list
 * are skipped (a photo may have left Drive), and tiles the order does not name
 * keep their relative order after the named ones -- mirroring the Worker's
 * `sortEntriesByOrder`, so the optimistic page and the server cannot disagree
 * about where something goes.
 */
export function applyTileOrder(tiles: readonly GalleryTile[], order: readonly string[]): GalleryTile[] {
    if (order.length === 0) return [...tiles];

    const byKey = new Map<string, GalleryTile>();
    for (const tile of tiles) byKey.set(tile.key, tile);

    const placed = new Set<string>();
    const ordered: GalleryTile[] = [];
    for (const key of order) {
        const tile = byKey.get(key);
        if (!tile || placed.has(key)) continue;
        ordered.push(tile);
        placed.add(key);
    }
    // Anything the order did not name follows, keeping its current position --
    // which is what lets a newly uploaded photo appear at the end.
    for (const tile of tiles) {
        if (!placed.has(tile.key)) ordered.push(tile);
    }

    return ordered;
}

/**
 * Move one item within a list, returning a NEW array.
 *
 * Out-of-range indices are ignored (the list can change between the render that
 * produced the drag and the drop), and a same-index move returns a copy so a
 * caller can compare by identity if it wants.
 */
export function moveWithin<T>(items: readonly T[], from: number, to: number): T[] {
    if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) {
        return [...items];
    }
    const next = [...items];
    const [moved] = next.splice(from, 1);
    if (moved === undefined) return [...items];
    next.splice(to, 0, moved);
    return next;
}

/**
 * The sentence under the heading when part of the folder is still copying.
 *
 * Returns null when there is nothing worth saying, so the page does not render
 * an empty status line. A `pending` count of 0 with a `warning` present means
 * the last sync failed for another reason, and the warning is used as-is
 * because it already reads as a sentence.
 */
export function galleryStatusNote(pending: number, warning: string | null): string | null {
    if (pending > 0) {
        return `${pending} more ${pending === 1 ? "photo is" : "photos are"} still being added. Refresh in a minute.`;
    }
    return warning;
}
