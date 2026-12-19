/**
 * Gallery routes (`/gallery`, `/gallery/:photoId`, `/gallery/image/:fileId`,
 * and `/manage/gallery*`).
 */

import { ALL_GALLERY_IMAGES } from "../../../src/lib/galleryImages";
import { altFromFileName, curatedPhotoId } from "../../../src/lib/galleryPhoto";
import { driveTileKey, hiddenEntries, renderableEntries } from "../gallery";
import {
    loadManifest,
    loadOrder,
    manifestIsStale,
    setGalleryOrder,
    setPhotoHidden,
    syncGallery,
    uploadGalleryImage,
} from "../gallerySync";
import { checkImageBytes, validateGalleryUpload } from "../galleryUpload";
import { missingDriveConfig } from "../googleAuth";
import { bearerToken, verifySession } from "../session";
import {
    corsHeaders,
    type Env,
    jsonResponse,
    managementError,
    managementJson,
    timingSafeEqualStrings,
    WORKER_USER_AGENT,
    type WorkerContext,
} from "./shared";

const DEFAULT_SITE_ORIGIN = "https://autoboat.aoe.vt.edu";
const SITE_SHELL_TIMEOUT_MS = 3_000;
const CURATED_IMAGE_TIMEOUT_MS = 5_000;

interface PhotoMeta {
    title: string;
    description: string;
    canonical: string;
    imageUrl: string;
    imageAlt: string;
}

/**
 * Parse `env.SITE_ORIGIN` strictly.
 *
 * Requires `http:`/`https:`, no embedded credentials, and no non-root path,
 * query, or hash. Returns the normalized `origin` or `null` when unset/invalid.
 */
export function parseSiteOrigin(raw: string | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    if (trimmed.includes("?") || trimmed.includes("#")) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        if (parsed.username || parsed.password) return null;
        if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function upsertHeadTag(html: string, pattern: RegExp, tag: string): string {
    if (pattern.test(html)) {
        return html.replace(pattern, () => tag);
    }
    if (/<\/head>/i.test(html)) {
        return html.replace(/<\/head>/i, () => `        ${tag}\n    </head>`);
    }
    return `${tag}\n${html}`;
}

function upsertPhotoMetaIntoHtml(template: string, meta: PhotoMeta): string {
    const title = escapeHtml(meta.title);
    const description = escapeHtml(meta.description);
    const canonical = escapeHtml(meta.canonical);
    const imageUrl = escapeHtml(meta.imageUrl);
    const imageAlt = escapeHtml(meta.imageAlt);

    let html = template;
    html = upsertHeadTag(html, /<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`);
    html = upsertHeadTag(
        html,
        /<link[^>]*\srel=(["'])canonical\1[^>]*>/i,
        `<link rel="canonical" href="${canonical}">`,
    );

    const metaTags: { attr: "name" | "property"; key: string; content: string }[] = [
        { attr: "name", key: "description", content: description },
        { attr: "name", key: "robots", content: "noindex, nofollow" },
        { attr: "property", key: "og:type", content: "website" },
        { attr: "property", key: "og:site_name", content: "AutoBoat at Virginia Tech" },
        { attr: "property", key: "og:title", content: title },
        { attr: "property", key: "og:description", content: description },
        { attr: "property", key: "og:url", content: canonical },
        { attr: "property", key: "og:image", content: imageUrl },
        { attr: "property", key: "og:image:alt", content: imageAlt },
        { attr: "name", key: "twitter:card", content: "summary_large_image" },
        { attr: "name", key: "twitter:title", content: title },
        { attr: "name", key: "twitter:description", content: description },
        { attr: "name", key: "twitter:image", content: imageUrl },
    ];

    for (const entry of metaTags) {
        const re = new RegExp(`<meta[^>]*\\s${entry.attr}=(["'])${escapeRegex(entry.key)}\\1[^>]*>`, "i");
        html = upsertHeadTag(html, re, `<meta ${entry.attr}="${entry.key}" content="${entry.content}">`);
    }

    return html;
}

function renderStandalonePhotoHtml(meta: PhotoMeta): string {
    const title = escapeHtml(meta.title);
    const description = escapeHtml(meta.description);
    const canonical = escapeHtml(meta.canonical);
    const imageUrl = escapeHtml(meta.imageUrl);
    const imageAlt = escapeHtml(meta.imageAlt);

    return [
        "<!doctype html>",
        '<html lang="en">',
        "    <head>",
        '        <meta charset="UTF-8">',
        '        <meta name="viewport" content="width=device-width, initial-scale=1">',
        `        <title>${title}</title>`,
        `        <meta name="description" content="${description}">`,
        '        <meta name="robots" content="noindex, nofollow">',
        `        <link rel="canonical" href="${canonical}">`,
        '        <meta property="og:type" content="website">',
        '        <meta property="og:site_name" content="AutoBoat at Virginia Tech">',
        `        <meta property="og:title" content="${title}">`,
        `        <meta property="og:description" content="${description}">`,
        `        <meta property="og:url" content="${canonical}">`,
        `        <meta property="og:image" content="${imageUrl}">`,
        `        <meta property="og:image:alt" content="${imageAlt}">`,
        '        <meta name="twitter:card" content="summary_large_image">',
        `        <meta name="twitter:title" content="${title}">`,
        `        <meta name="twitter:description" content="${description}">`,
        `        <meta name="twitter:image" content="${imageUrl}">`,
        "    </head>",
        "    <body>",
        `        <p><a href="${canonical}">${title}</a></p>`,
        "    </body>",
        "</html>",
        "",
    ].join("\n");
}

async function fetchSiteNotFoundShell(validSiteOrigin: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SITE_SHELL_TIMEOUT_MS);
    try {
        const res = await fetch(`${validSiteOrigin}/404.html`, {
            method: "GET",
            headers: {
                "X-Autoboat-Worker": "1",
                Accept: "text/html",
                "User-Agent": WORKER_USER_AGENT,
            },
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const contentType = res.headers.get("Content-Type") ?? "";
        if (!/\btext\/html\b/i.test(contentType)) return null;
        return await res.text();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * `GET /gallery/:photoId` -- per-photo Open Graph HTML page (and SPA shell host).
 *
 * Looks up `photoId` across published (mirrored, non-hidden) Drive photos first
 * and curated photos second. Returns HTTP 200 with per-photo OG tags when
 * found, or HTTP 404 with gallery fallback tags when not found.
 */
export async function handleGetGalleryPhotoPage(
    env: Env,
    request: Request,
    url: URL,
    photoId: string,
): Promise<Response> {
    const validSiteOrigin = parseSiteOrigin(env.SITE_ORIGIN);
    const canonicalOrigin = validSiteOrigin ?? DEFAULT_SITE_ORIGIN;
    const isWorkerLoop = request.headers.get("X-Autoboat-Worker") === "1";

    const manifest = env.GALLERY_KV ? await loadManifest(env) : null;
    const driveEntry = manifest ? renderableEntries(manifest).find((entry) => entry.id === photoId) : undefined;
    const curated = !driveEntry ? ALL_GALLERY_IMAGES.find((img) => curatedPhotoId(img.src) === photoId) : undefined;

    const found = Boolean(driveEntry || curated);
    let meta: PhotoMeta;
    if (driveEntry) {
        const alt = altFromFileName(driveEntry.name);
        meta = {
            title: `${alt} | AutoBoat`,
            description: `Photo from the AutoBoat at Virginia Tech gallery: ${alt}.`,
            canonical: `${canonicalOrigin}/gallery/${encodeURIComponent(photoId)}/`,
            imageUrl: `${url.origin}/gallery/image/${encodeURIComponent(driveEntry.id)}`,
            imageAlt: alt,
        };
    } else if (curated) {
        meta = {
            title: `${curated.alt} | AutoBoat`,
            description:
                curated.caption ??
                "A photo from the AutoBoat at Virginia Tech gallery, showing the team designing, building, and testing autonomous sailboats and electric motorboats.",
            canonical: `${canonicalOrigin}/gallery/${encodeURIComponent(photoId)}/`,
            imageUrl: `${canonicalOrigin}${curated.src}`,
            imageAlt: curated.alt,
        };
    } else {
        meta = {
            title: "Gallery | AutoBoat",
            description:
                "Photos of the AutoBoat team designing, building, and testing autonomous sailboats and electric motorboats at Virginia Tech.",
            canonical: `${canonicalOrigin}/gallery/`,
            imageUrl: `${canonicalOrigin}/images/hero.webp`,
            imageAlt: "AutoBoat at Virginia Tech autonomous vessel on the water",
        };
    }

    const template = validSiteOrigin && !isWorkerLoop ? await fetchSiteNotFoundShell(validSiteOrigin) : null;
    const html = template !== null ? upsertPhotoMetaIntoHtml(template, meta) : renderStandalonePhotoHtml(meta);

    const headers = new Headers(corsHeaders(env));
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", found ? "public, max-age=60" : "no-store");
    return new Response(html, { status: found ? 200 : 404, headers });
}

/** `GET /gallery` -- the public gallery manifest. */
export async function handleGetGalleryManifest(env: Env, ctx: WorkerContext, now: Date): Promise<Response> {
    const missing = missingDriveConfig(env);
    if (missing.length > 0) {
        return jsonResponse(
            {
                error: `Gallery is not configured. Missing: ${missing.join(", ")}.`,
                images: [],
            },
            { status: 503, headers: { "Cache-Control": "no-store" } },
            env,
        );
    }

    const manifest = await loadManifest(env);
    const stale = manifestIsStale(manifest, now);
    if (stale) {
        ctx.waitUntil(syncGallery(env, now).catch(() => undefined));
    }

    return jsonResponse(
        {
            syncedAt: manifest?.syncedAt ?? null,
            images: manifest ? renderableEntries(manifest) : [],
            pending: manifest?.pending.length ?? 0,
            warning: manifest?.warning ?? null,
            order: await loadOrder(env),
        },
        { status: 200, headers: { "Cache-Control": "public, max-age=60" } },
        env,
    );
}

/**
 * `GET /gallery/image/:fileId` -- one mirrored image's bytes (or curated proxy).
 *
 * Checks R2 first, then falls back to proxying curated `site-` photos from
 * `SITE_ORIGIN` (or `https://autoboat.aoe.vt.edu`).
 */
export async function handleGetGalleryImage(env: Env, fileId: string): Promise<Response> {
    if (env.GALLERY_BUCKET) {
        const key = `gallery/${fileId}`;
        const object = await env.GALLERY_BUCKET.get(key);
        if (object) {
            const headers = new Headers();
            object.writeHttpMetadata(headers);
            if (!headers.get("Content-Type")) headers.set("Content-Type", "application/octet-stream");
            if (!headers.get("Cache-Control")) headers.set("Cache-Control", "public, max-age=31536000, immutable");
            headers.set("ETag", object.httpEtag);
            headers.set("Vary", "Origin");
            return new Response(object.body, { status: 200, headers });
        }
    }

    if (fileId.startsWith("site-")) {
        const curated = ALL_GALLERY_IMAGES.find((img) => curatedPhotoId(img.src) === fileId);
        if (curated) {
            const canonicalOrigin = parseSiteOrigin(env.SITE_ORIGIN) ?? DEFAULT_SITE_ORIGIN;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), CURATED_IMAGE_TIMEOUT_MS);
            let upstreamRes: Response;
            try {
                upstreamRes = await fetch(`${canonicalOrigin}${curated.src}`, {
                    method: "GET",
                    headers: { "User-Agent": WORKER_USER_AGENT },
                    signal: controller.signal,
                });
            } catch {
                return jsonResponse(
                    { error: "upstream image unavailable" },
                    { status: 502, headers: { "Cache-Control": "no-store" } },
                    env,
                );
            } finally {
                clearTimeout(timer);
            }

            if (!upstreamRes.ok) {
                return jsonResponse(
                    { error: "upstream image unavailable" },
                    { status: 502, headers: { "Cache-Control": "no-store" } },
                    env,
                );
            }

            const headers = new Headers(corsHeaders(env));
            headers.set("Content-Type", upstreamRes.headers.get("Content-Type") || "image/webp");
            headers.set("Cache-Control", "public, max-age=86400");
            headers.set("Vary", "Origin");
            return new Response(upstreamRes.body, { status: 200, headers });
        }
    }

    if (!env.GALLERY_BUCKET) {
        return jsonResponse({ error: "gallery not configured" }, { status: 503 }, env);
    }

    return jsonResponse({ error: "not found" }, { status: 404 }, env);
}

/** `PATCH /manage/gallery/{id}` -- hide or restore a photo. */
export async function handleGalleryHide(env: Env, request: Request, fileId: string, now: Date): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can change which photos are shown.");
    }

    let body: { hidden?: unknown };
    try {
        body = (await request.json()) as typeof body;
    } catch {
        return managementError(env, 400, "Expected a JSON body.");
    }
    if (typeof body.hidden !== "boolean") {
        return managementError(env, 400, 'Expected { "hidden": true } or { "hidden": false }.');
    }

    const updated = await setPhotoHidden(env, fileId, body.hidden, now);
    if (updated === null) {
        return managementError(env, 404, "That photo is not in the gallery.");
    }

    return managementJson({ id: fileId, hidden: body.hidden }, { status: 200 }, env);
}

/** `GET /manage/gallery/hidden` -- the photos an officer has removed. */
export async function handleGalleryHiddenList(env: Env, request: Request): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can see removed photos.");
    }
    const manifest = await loadManifest(env);
    return managementJson(
        {
            images: manifest
                ? hiddenEntries(manifest).map((entry) => ({
                      id: entry.id,
                      name: entry.name,
                      width: entry.width,
                      height: entry.height,
                      modifiedTime: entry.modifiedTime,
                  }))
                : [],
        },
        { status: 200 },
        env,
    );
}

/** `GET /manage/gallery/order` -- the photos an officer can reorder. */
export async function handleGalleryOrderList(env: Env, request: Request): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can reorder photos.");
    }
    const manifest = await loadManifest(env);
    const visible = manifest ? renderableEntries(manifest) : [];
    return managementJson(
        {
            images: visible.map((entry) => ({
                id: entry.id,
                name: entry.name,
                width: entry.width,
                height: entry.height,
                modifiedTime: entry.modifiedTime,
            })),
        },
        { status: 200 },
        env,
    );
}

/** `PUT /manage/gallery/order` -- set the display order. */
export async function handleGallerySetOrder(env: Env, request: Request, now: Date): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can reorder photos.");
    }

    let body: { keys?: unknown; ids?: unknown };
    try {
        body = (await request.json()) as typeof body;
    } catch {
        return managementError(env, 400, "Expected a JSON body.");
    }

    const raw = body.keys ?? body.ids;
    if (!Array.isArray(raw)) {
        return managementError(env, 400, 'Expected { "keys": ["drive:<id>", ...] }.');
    }
    if (raw.some((entry) => typeof entry !== "string")) {
        return managementError(env, 400, "Every entry in keys must be a string.");
    }
    const keys = (raw as string[]).map((entry) => (entry.includes(":") ? entry : driveTileKey(entry)));

    const updated = await setGalleryOrder(env, keys, now);
    if (updated === null) {
        return managementError(env, 404, "The gallery has not been synced yet.");
    }

    return managementJson({ keys, count: keys.length }, { status: 200 }, env);
}

/** `POST /manage/gallery` -- an officer uploads a photo. */
export async function handleGalleryUpload(env: Env, request: Request, now: Date): Promise<Response> {
    const auth = await verifySession(env.SESSION_SECRET, bearerToken(request.headers.get("Authorization")));
    if (!auth.ok) return managementError(env, 401, auth.reason);
    if (!auth.payload.canCreateEvents) {
        return managementError(env, 403, "Only officers can add photos.");
    }
    if (missingDriveConfig(env).length > 0) {
        return managementError(env, 503, "The gallery is not configured yet.");
    }

    let form: FormData;
    try {
        form = await request.formData();
    } catch {
        return managementError(env, 400, "Expected a multipart form upload.");
    }

    const candidate = form.get("file");
    if (!candidate || typeof candidate === "string") {
        return managementError(env, 400, "No file was included.");
    }

    const declared = validateGalleryUpload({
        name: candidate.name,
        mimeType: candidate.type,
        size: candidate.size,
    });
    if (!declared.ok) return managementError(env, 400, declared.error);

    const bytes = new Uint8Array(await candidate.arrayBuffer());
    const sniffed = checkImageBytes(bytes);
    if (!sniffed.ok) return managementError(env, 400, sniffed.error);

    try {
        const created = await uploadGalleryImage(
            env,
            { name: declared.value.name, mimeType: sniffed.mimeType, bytes },
            now,
        );
        return managementJson(
            {
                id: created.id,
                name: created.name,
                mirrored: created.mirrored,
            },
            { status: 201 },
            env,
        );
    } catch (err) {
        const detail = err instanceof Error ? err.message : "The upload failed.";
        return managementError(env, 502, detail);
    }
}

/** `POST /manage/gallery/sync` -- force a sync now. */
export async function handleGallerySync(env: Env, request: Request, now: Date): Promise<Response> {
    const expected = env.GALLERY_SYNC_TOKEN?.trim();
    if (!expected) return managementError(env, 503, "Gallery sync is not enabled.");
    const provided = bearerToken(request.headers.get("Authorization"));
    if (!provided || !(await timingSafeEqualStrings(provided, expected))) {
        return managementError(env, 401, "Invalid sync token.");
    }
    if (missingDriveConfig(env).length > 0) {
        return managementError(env, 503, "The gallery is not configured yet.");
    }
    try {
        const result = await syncGallery(env, now);
        return managementJson(
            {
                syncedAt: result.manifest.syncedAt,
                images: result.manifest.entries.length,
                mirrored: result.mirrored,
                deleted: result.deleted,
                pending: result.manifest.pending.length,
                warning: result.manifest.warning,
            },
            { status: 200 },
            env,
        );
    } catch (err) {
        const detail = err instanceof Error ? err.message : "Gallery sync failed.";
        return managementError(env, 502, detail);
    }
}
