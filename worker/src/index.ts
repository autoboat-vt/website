/**
 * autoboat-cloudflare-helper Worker
 *
 * Route table, request dispatcher, and cron entry point. Route handlers live in
 * `worker/src/routes/*`:
 *   - `routes/shared.ts`: `Env`, CORS, response helpers, Discord REST utilities
 *   - `routes/events.ts`: `/events`, `/calendar.ics`, `/officers/*`, `/audiences`
 *   - `routes/archive.ts`: `/archive/health`, `/manage/archive/*`, archive cron
 *   - `routes/manage.ts`: `/manage/auth/*`, `/manage/session`, `/manage/events*`
 *   - `routes/gallery.ts`: `/gallery`, `/gallery/:photoId`, `/gallery/image/:fileId`, `/manage/gallery*`
 *   - `routes/metrics.ts`: `/telemetry/metrics`
 */

import type { Audience } from "./audience";
import { syncGallery } from "./gallerySync";
import { missingDriveConfig } from "./googleAuth";
import {
    clearArchiveProbeCache,
    handleArchiveHealth,
    handleArchiveReconcile,
    handleArchiveSeed,
    reconcileEventsArchive,
} from "./routes/archive";
import {
    filterByChannels,
    handleGetAudiences,
    handleGetEvents,
    handleGetIcs,
    parseChannelFilter,
} from "./routes/events";
import {
    handleGalleryHiddenList,
    handleGalleryHide,
    handleGalleryOrderList,
    handleGallerySetOrder,
    handleGallerySync,
    handleGalleryUpload,
    handleGetGalleryImage,
    handleGetGalleryManifest,
    handleGetGalleryPhotoPage,
} from "./routes/gallery";
import {
    handleAuthCallback,
    handleAuthUrl,
    handleCreateEvent,
    handleDeleteEvent,
    handleGetSession,
    missingOAuthConfig,
} from "./routes/manage";
import { clearMetricsCache, handleGetTelemetryMetrics } from "./routes/metrics";
import {
    type Env,
    handlePreflight,
    jsonResponse,
    managementCorsHeaders,
    managementError,
    resolveAllowedOrigin,
} from "./routes/shared";

export type { Env };
export {
    clearArchiveProbeCache,
    clearMetricsCache,
    filterByChannels,
    missingOAuthConfig,
    parseChannelFilter,
    resolveAllowedOrigin,
};

type RouteEntry =
    | { kind: "json" | "ics"; audience: Audience }
    | { kind: "audiences" }
    | { kind: "auth-url" }
    | { kind: "auth-callback" | "session" | "create-event"; methods: string[] }
    | { kind: "delete-event"; methods: string[] }
    | { kind: "gallery-manifest" }
    | { kind: "gallery-photo"; methods: string[] }
    | { kind: "gallery-image"; methods: string[] }
    | { kind: "gallery-upload"; methods: string[] }
    | { kind: "gallery-sync"; methods: string[] }
    | { kind: "gallery-hidden-list"; methods: string[] }
    | { kind: "gallery-hide"; methods: string[] }
    | { kind: "gallery-order"; methods: string[] }
    | { kind: "archive-health" }
    | { kind: "archive-seed"; methods: string[] }
    | { kind: "archive-reconcile"; methods: string[] }
    | { kind: "telemetry-metrics" };

export const ROUTES: Record<string, RouteEntry> = {
    "/events": { kind: "json", audience: "public" },
    "/calendar.ics": { kind: "ics", audience: "public" },
    "/officers/events": { kind: "json", audience: "officer" },
    "/officers/calendar.ics": { kind: "ics", audience: "officer" },
    "/audiences": { kind: "audiences" },
    "/manage/auth/url": { kind: "auth-url" },
    "/manage/auth/callback": { kind: "auth-callback", methods: ["POST"] },
    "/manage/session": { kind: "session", methods: ["GET"] },
    "/manage/events": { kind: "create-event", methods: ["POST"] },
    "/gallery": { kind: "gallery-manifest" },
    "/archive/health": { kind: "archive-health" },
    "/manage/archive/seed": { kind: "archive-seed", methods: ["POST"] },
    "/manage/archive/reconcile": { kind: "archive-reconcile", methods: ["POST"] },
    "/telemetry/metrics": { kind: "telemetry-metrics" },
    "/manage/gallery": { kind: "gallery-upload", methods: ["POST"] },
    "/manage/gallery/sync": { kind: "gallery-sync", methods: ["POST"] },
    "/manage/gallery/hidden": { kind: "gallery-hidden-list", methods: ["GET"] },
    "/manage/gallery/order": { kind: "gallery-order", methods: ["GET", "PUT"] },
};

const MANAGE_EVENT_PREFIX = "/manage/events/";
const GALLERY_IMAGE_PREFIX = "/gallery/image/";
const GALLERY_PHOTO_PREFIX = "/gallery/";
const MANAGE_GALLERY_PREFIX = "/manage/gallery/";

/**
 * Drive file ids and curated photo slugs: alphanumerics, hyphens, underscores.
 */
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{4,128}$/;

/** Discord snowflake: 15-20 decimal digits. */
const SNOWFLAKE = /^\d{15,20}$/;

/** Resolve a request path to a route, including the parameterized paths. */
export function resolveRoute(
    pathname: string,
): { entry: RouteEntry; eventId?: string; fileId?: string; photoId?: string } | null {
    const exact = ROUTES[pathname];
    if (exact) return { entry: exact };

    if (pathname.startsWith(MANAGE_EVENT_PREFIX)) {
        const eventId = pathname.slice(MANAGE_EVENT_PREFIX.length);
        if (SNOWFLAKE.test(eventId)) {
            return { entry: { kind: "delete-event", methods: ["DELETE"] }, eventId };
        }
    }

    if (pathname.startsWith(GALLERY_IMAGE_PREFIX)) {
        const fileId = pathname.slice(GALLERY_IMAGE_PREFIX.length);
        if (DRIVE_FILE_ID.test(fileId)) {
            return { entry: { kind: "gallery-image", methods: ["GET"] }, fileId };
        }
    }

    if (pathname.startsWith(GALLERY_PHOTO_PREFIX)) {
        const remainder = pathname.slice(GALLERY_PHOTO_PREFIX.length);
        if (!remainder.includes("/") && remainder !== "image" && DRIVE_FILE_ID.test(remainder)) {
            return { entry: { kind: "gallery-photo", methods: ["GET"] }, photoId: remainder };
        }
    }

    if (pathname.startsWith(MANAGE_GALLERY_PREFIX)) {
        const fileId = pathname.slice(MANAGE_GALLERY_PREFIX.length);
        if (DRIVE_FILE_ID.test(fileId)) {
            return { entry: { kind: "gallery-hide", methods: ["PATCH"] }, fileId };
        }
    }

    return null;
}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        const pathname = url.pathname.replace(/\/+$/, "") || "/";
        const method = request.method.toUpperCase();

        // Resolve CORS for this request BEFORE dispatching so every response
        // (including 404/405/preflight) carries the same decision.
        env.origin = resolveAllowedOrigin(env.ALLOWED_ORIGIN, request.headers.get("Origin")) ?? undefined;

        const resolved = resolveRoute(pathname);
        if (!resolved) {
            return jsonResponse({ error: "not found" }, { status: 404 }, env);
        }
        const { entry: route, eventId, fileId, photoId } = resolved;
        const now = new Date();

        const isManagement =
            route.kind !== "json" &&
            route.kind !== "ics" &&
            route.kind !== "audiences" &&
            route.kind !== "gallery-manifest" &&
            route.kind !== "gallery-photo" &&
            route.kind !== "gallery-image" &&
            route.kind !== "archive-health" &&
            route.kind !== "telemetry-metrics";

        if (isManagement) {
            if (method === "OPTIONS") {
                return new Response(null, { status: 204, headers: managementCorsHeaders(env) });
            }
            const allowed = "methods" in route ? route.methods : ["GET"];
            if (!allowed.includes(method)) {
                return managementError(env, 405, "method not allowed");
            }
            switch (route.kind) {
                case "auth-url":
                    return handleAuthUrl(env, url);
                case "auth-callback":
                    return handleAuthCallback(env, request);
                case "session":
                    return handleGetSession(env, request);
                case "delete-event":
                    return handleDeleteEvent(env, ctx, request, eventId ?? "");
                case "gallery-upload":
                    return handleGalleryUpload(env, request, now);
                case "gallery-sync":
                    return handleGallerySync(env, request, now);
                case "gallery-hidden-list":
                    return handleGalleryHiddenList(env, request);
                case "gallery-order":
                    return method === "PUT"
                        ? handleGallerySetOrder(env, request, now)
                        : handleGalleryOrderList(env, request);
                case "gallery-hide":
                    return handleGalleryHide(env, request, fileId ?? "", now);
                case "archive-seed":
                    return handleArchiveSeed(env, request);
                case "archive-reconcile":
                    return handleArchiveReconcile(env, request);
                default:
                    return handleCreateEvent(env, ctx, request);
            }
        }

        if (method === "OPTIONS") {
            return handlePreflight(env);
        }
        if (method !== "GET") {
            return jsonResponse({ error: "method not allowed" }, { status: 405 }, env);
        }

        switch (route.kind) {
            case "ics":
                return handleGetIcs(env, ctx, route.audience, parseChannelFilter(url.searchParams));
            case "audiences":
                return handleGetAudiences(env);
            case "archive-health":
                return handleArchiveHealth(env, url, now);
            case "gallery-manifest":
                return handleGetGalleryManifest(env, ctx, now);
            case "gallery-photo":
                return handleGetGalleryPhotoPage(env, request, url, photoId ?? "");
            case "gallery-image":
                return handleGetGalleryImage(env, fileId ?? "");
            case "telemetry-metrics":
                return handleGetTelemetryMetrics(env, now);
            default:
                return handleGetEvents(env, ctx, route.audience, parseChannelFilter(url.searchParams));
        }
    },

    /**
     * Cron entry point. Two independent jobs share the trigger:
     *   1. Gallery sync (every 5 min)
     *   2. Event archive reconcile (every 15 min)
     */
    async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
        const cron = controller?.cron;

        if (cron !== "*/15 * * * *") {
            if (missingDriveConfig(env).length > 0) {
                console.warn("gallery sync skipped: Drive is not configured");
            } else {
                ctx.waitUntil(
                    syncGallery(env)
                        .then((result) => {
                            console.log(
                                `gallery sync: ${result.manifest.entries.length} images, ` +
                                    `${result.mirrored} mirrored, ${result.deleted} deleted, ` +
                                    `${result.manifest.pending.length} pending` +
                                    (result.manifest.warning ? ` (${result.manifest.warning})` : ""),
                            );
                        })
                        .catch((err: unknown) => {
                            console.error(
                                `gallery sync failed: ${err instanceof Error ? err.message : "unknown error"}`,
                            );
                        }),
                );
            }
        }

        if (cron !== "*/5 * * * *") {
            ctx.waitUntil(
                reconcileEventsArchive(env)
                    .then((outcome) => {
                        if (outcome.skipped) {
                            console.log(`event archive: skipped (${outcome.skipped})`);
                            return;
                        }
                        console.log(
                            `event archive: ${outcome.result?.posted ?? 0} posted, ` +
                                `${outcome.result?.edited ?? 0} edited, ` +
                                `${outcome.result?.deleted ?? 0} deleted, ` +
                                `${outcome.result?.unchanged ?? 0} unchanged` +
                                (outcome.result?.tooLarge.length
                                    ? `, ${outcome.result.tooLarge.length} too large`
                                    : "") +
                                (outcome.result?.warnings.length ? `, ${outcome.result.warnings.length} warnings` : ""),
                        );
                    })
                    .catch((err: unknown) => {
                        console.error(`event archive failed: ${err instanceof Error ? err.message : "unknown error"}`);
                    }),
            );
        }
    },
} satisfies ExportedHandler<Env>;
