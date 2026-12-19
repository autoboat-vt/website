/**
 * autoboat-cloudflare-helper Worker
 *
 * Route table, request dispatcher, and cron entry point. Route handlers live in
 * `worker/src/routes/*`:
 *   - `routes/shared.ts`: `Env`, CORS, response helpers, Discord REST utilities
 *   - `eventStoreSync.ts`: D1 event-store refresh and the every-5-minute reconcile cron
 *   - `routes/events.ts`: `/events`, `/calendar.ics`, `/officers/*`, `/audiences`
 *   - `routes/manage.ts`: `/manage/auth/*`, `/manage/session`, `/manage/events*`
 *   - `routes/gallery.ts`: `/gallery`, `/gallery/:photoId`, `/gallery/image/:fileId`, `/manage/gallery*`
 *   - `routes/metrics.ts`: `/telemetry/metrics`
 */

import type { Audience } from "./audience";
import { reconcileEventStore } from "./eventStoreSync";
import { syncGallery } from "./gallerySync";
import { missingDriveConfig } from "./googleAuth";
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
    type WorkerContext,
} from "./routes/shared";

export type { Env };
export { clearMetricsCache, filterByChannels, missingOAuthConfig, parseChannelFilter, resolveAllowedOrigin };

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

/**
 * Cron expressions from `worker/wrangler.jsonc` `triggers.crons`. The reconcile
 * schedule is offset 2 minutes from the gallery tick so the two jobs never
 * share one invocation; an unknown/missing `cron` value runs both.
 */
export const GALLERY_CRON = "*/5 * * * *";
export const RECONCILE_CRON = "2-59/5 * * * *";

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
    async fetch(request: Request, env: Env, ctx: WorkerContext): Promise<Response> {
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
     * Cron entry point. Two independent jobs share the trigger (both defined in
     * `worker/wrangler.jsonc` `triggers.crons`):
     *   1. Gallery sync (GALLERY_CRON, every 5 min)
     *   2. Event store reconcile against Discord (RECONCILE_CRON, every 5 min
     *      offset 2 minutes from the gallery tick so the two never collide)
     *
     * A missing/unknown cron value runs both jobs (local dev, ad hoc triggers).
     */
    async scheduled(controller: { cron?: string }, env: Env, ctx: WorkerContext): Promise<void> {
        const cron = controller?.cron;

        if (cron !== RECONCILE_CRON) {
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

        if (cron !== GALLERY_CRON) {
            ctx.waitUntil(
                reconcileEventStore(env, new Date())
                    .then((outcome) => {
                        if (outcome.skipped !== null) {
                            console.log(`event store: skipped (${outcome.skipped})`);
                            return;
                        }
                        console.log(
                            `event store: reconcile ok, ${outcome.result.upserted} upserted, ` +
                                `${outcome.result.deleted} deleted, ${outcome.result.unchanged} unchanged, ` +
                                `${outcome.result.pendingVanished} pending vanished`,
                        );
                    })
                    .catch((err: unknown) => {
                        console.error(`event store failed: ${err instanceof Error ? err.message : "unknown error"}`);
                    }),
            );
        }
    },
} satisfies ExportedHandler<Env>;
