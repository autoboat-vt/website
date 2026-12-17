/**
 * Pure, DOM-free photo identifier and alt-text helpers shared by the frontend
 * gallery view (`galleryView.ts`) and the Cloudflare Worker (`worker/src/routes/gallery.ts`).
 *
 * Kept free of imports and browser globals so `worker/tsconfig.json` can
 * compile it directly without pulling in `DOM` types or `galleryClient.ts`.
 */

/**
 * A stable, URL-safe permalink id for a curated (build-time) photo.
 *
 * WHY A SYNTHETIC ID. Curated photos are shipped with the build, so they have no
 * Drive id to key a permalink on. Without one they could not be shared at all,
 * which is exactly the bug this fixes: the lightbox offered Copy link for Drive
 * photos only.
 *
 * SHAPE: `site-<subteam>-<name>`, built from the last two path segments with the
 * extension dropped and everything outside `[a-z0-9]` collapsed to a hyphen.
 * Including the subteam directory keeps two same-named files in different
 * folders distinct, and the `site-` prefix keeps these namespaced away from
 * Drive ids.
 *
 * WARNING: These become PUBLIC URLs. A permalink someone pasted into Discord has
 * to keep working, so this derivation is effectively frozen: renaming a file in
 * `galleryImages.ts` changes its id and breaks old links. That is the same
 * contract Drive ids have (a re-uploaded photo gets a new one).
 */
export function curatedPhotoId(src: string): string {
    const segments = src.split("/").filter(Boolean);
    const name = segments.at(-1) ?? "photo";
    const folder = segments.at(-2) ?? "site";
    const slug = (value: string) =>
        value
            .replace(/\.[A-Za-z0-9]{1,5}$/, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
    return `site-${slug(folder)}-${slug(name)}`;
}

/**
 * Turn a Drive filename into readable alt text.
 *
 * WHY THIS MATTERS: a Drive folder is full of names like `IMG_4471.JPG`,
 * `regatta_day-2.jpeg`, or `2026-04-12_lake_test.jpg`. Pasting the raw filename
 * into `alt` gives a screen reader "I M G underscore four four seven one dot J
 * P G", and pasting the extension into a caption looks like a file listing. So
 * the extension is dropped, separators become spaces, and a leading date is
 * left alone (it reads fine and is genuinely informative).
 *
 * WARNING: The result can still be uninformative ("IMG 4471"). That is a limit of
 * what a filename knows -- the fix is for the team to name photos descriptively
 * in Drive, not for this function to invent a description. It must never
 * pretend to know what is in the picture.
 */
export function altFromFileName(name: string): string {
    const withoutExtension = name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
    const spaced = withoutExtension.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    return spaced || name;
}
