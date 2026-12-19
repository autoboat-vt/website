/**
 * @jest-environment node
 *
 * Route-level tests for the gallery endpoints.
 *
 * These drive the real `fetch` handler because the failure that matters is
 * WIRING: an upload endpoint reachable without a valid session. The Drive write
 * uses the SERVICE ACCOUNT's credentials, so Google enforces nothing about the
 * caller -- the session check is the only gate, exactly as with event creation
 * (see permissions.ts). A fail-open here lets anyone publish a photo to the
 * team's public site.
 *
 * The OAuth tests cover the return path added for the gallery: Discord requires
 * one fixed redirect URI, so the destination rides in the signed state. That
 * makes it an open-redirect candidate if the allowlist is ever loosened.
 */

import { generateKeyPairSync } from "node:crypto";
import { clearTokenCache } from "../../../worker/src/googleAuth";
import worker from "../../../worker/src/index";
import { RETURN_PATH_ALLOWLIST } from "../../../worker/src/oauth";
import { createSession, signPayload } from "../../../worker/src/session";
import { ALL_GALLERY_IMAGES } from "../../lib/galleryImages";
import { curatedPhotoId } from "../../lib/galleryPhoto";

const realFetch = global.fetch;
afterEach(() => {
    global.fetch = realFetch;
    clearTokenCache();
});

const SECRET = "test-session-secret";
const GUILD = "1017960606403416085";
const PROD_ORIGIN = "https://autoboat.aoe.vt.edu";

const ENV = {
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_GUILD_ID: GUILD,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    CACHE_TTL_SECONDS: "180",
    OFFICERS_CHANNEL_ID: "1550594891766308997",
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_CLIENT_SECRET: "client-secret",
    SESSION_SECRET: SECRET,
    OAUTH_REDIRECT_URI: `${PROD_ORIGIN}/calendar/`,
    DRIVE_GALLERY_FOLDER_ID: "folder-id",
    GOOGLE_SERVICE_ACCOUNT_EMAIL: "svc@project.iam.gserviceaccount.com",
    GOOGLE_PRIVATE_KEY: "not-a-real-key",
    GALLERY_SYNC_TOKEN: "sync-token",
};

/** KV stub. */
function makeKv(store: Record<string, unknown> = {}) {
    return {
        store,
        async get(key: string) {
            return key in store ? store[key] : null;
        },
        async put(key: string, value: string) {
            store[key] = JSON.parse(value);
        },
    };
}

/** R2 stub: enough of the API for the mirror and the delete sweep. */
function makeBucket(objects: Record<string, { body: string; contentType: string }> = {}) {
    const deleted: string[] = [];
    return {
        objects,
        deleted,
        async get(key: string) {
            const found = objects[key];
            if (!found) return null;
            return {
                body: found.body,
                httpEtag: `"${key}"`,
                writeHttpMetadata(headers: Headers) {
                    headers.set("Content-Type", found.contentType);
                    headers.set("Cache-Control", "public, max-age=31536000, immutable");
                },
            };
        },
        async put(key: string, _value: unknown, options?: { httpMetadata?: { contentType?: string } }) {
            objects[key] = { body: "bytes", contentType: options?.httpMetadata?.contentType ?? "" };
        },
        async delete(key: string) {
            deleted.push(key);
            delete objects[key];
        },
        async list() {
            return { objects: Object.keys(objects).map((key) => ({ key })), truncated: false, cursor: undefined };
        },
    };
}

function makeCtx() {
    const promises: Promise<unknown>[] = [];
    return {
        ctx: {
            waitUntil: (p: Promise<unknown>) => {
                promises.push(p);
            },
            passThroughOnException: () => {},
        },
        promises,
    };
}

/**
 * The Worker's fetch handler, widened for tests.
 *
 * WARNING: Typed through `unknown`, not `any` -- the real signature demands the
 * full Cloudflare `Env` (bindings are structural interfaces with dozens of
 * members), and a stub env is deliberately not that. A single named cast keeps
 * the escape hatch in one place instead of repeating `as any` at every call
 * site, and lint rejects the latter.
 */
const fetchWorker = worker.fetch as unknown as (
    request: Request,
    env: Record<string, unknown>,
    ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void },
) => Promise<Response>;

async function call(
    path: string,
    method = "GET",
    options: { token?: string; body?: unknown; env?: Record<string, unknown>; headers?: Record<string, string> } = {},
) {
    const env = { ...ENV, GALLERY_KV: makeKv(), GALLERY_BUCKET: makeBucket(), ...options.env };
    const { ctx } = makeCtx();
    const headers: Record<string, string> = { Origin: PROD_ORIGIN, ...options.headers };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    const request = new Request(`https://worker.example${path}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const res = await fetchWorker(request, env, ctx);
    return { res, env };
}

async function officerToken() {
    return (await createSession(SECRET, { id: "1", name: "Officer", canCreateEvents: true })).token;
}

async function memberToken() {
    return (await createSession(SECRET, { id: "2", name: "Member", canCreateEvents: false })).token;
}

describe("GET /gallery", () => {
    it("serves an empty manifest when nothing has synced", async () => {
        const { res } = await call("/gallery");
        expect(res.status).toBe(200);
        const body = (await res.json()) as { images: unknown[]; syncedAt: unknown };
        expect(body.images).toEqual([]);
        expect(body.syncedAt).toBeNull();
    });

    it("is readable without a session", async () => {
        // The gallery is public; only the upload is gated.
        const { res } = await call("/gallery");
        expect(res.status).toBe(200);
    });

    it("only reports images whose bytes are mirrored", async () => {
        // An advertised image the bucket does not hold renders as a broken
        // tile, so the manifest must not mention it.
        const manifest = {
            syncedAt: Date.now(),
            entries: [
                { id: "ready", name: "r.jpg", key: "gallery/ready", mirroredAt: 1 },
                { id: "pending", name: "p.jpg", key: "gallery/pending", mirroredAt: null },
            ],
            pending: ["pending"],
            warning: "1 image still copying.",
        };
        const { res } = await call("/gallery", "GET", {
            env: { GALLERY_KV: makeKv({ "gallery:manifest:v1": manifest }) },
        });
        const body = (await res.json()) as { images: { id: string }[]; pending: number };
        expect(body.images.map((i) => i.id)).toEqual(["ready"]);
        expect(body.pending).toBe(1);
    });

    it("returns 503 when Drive is not configured, rather than pretending it is empty", async () => {
        // An empty 200 reads as "all the photos are gone".
        const { res } = await call("/gallery", "GET", {
            env: { DRIVE_GALLERY_FOLDER_ID: "", GOOGLE_SERVICE_ACCOUNT_EMAIL: "", GOOGLE_PRIVATE_KEY: "" },
        });
        expect(res.status).toBe(503);
    });

    it("names the missing configuration value", async () => {
        const { res } = await call("/gallery", "GET", { env: { DRIVE_GALLERY_FOLDER_ID: "" } });
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("DRIVE_GALLERY_FOLDER_ID");
    });
});

describe("GET /gallery/image/:id", () => {
    it("serves a mirrored image with its stored content type", async () => {
        const bucket = makeBucket({ "gallery/filed-1": { body: "jpegbytes", contentType: "image/jpeg" } });
        const { res } = await call("/gallery/image/filed-1", "GET", { env: { GALLERY_BUCKET: bucket } });
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    });

    it("is immutable-cacheable, since the key is a Drive id", async () => {
        const bucket = makeBucket({ "gallery/filed-1": { body: "x", contentType: "image/png" } });
        const { res } = await call("/gallery/image/filed-1", "GET", { env: { GALLERY_BUCKET: bucket } });
        expect(res.headers.get("Cache-Control")).toContain("immutable");
    });

    it("404s for an image that has not been mirrored", async () => {
        const { res } = await call("/gallery/image/nothere-1", "GET");
        expect(res.status).toBe(404);
    });

    it("404s a malformed id instead of treating it as a key", async () => {
        // R2 keys are flat strings, so an unvalidated suffix could address a
        // different object. The id is validated as part of route matching.
        const { res } = await call("/gallery/image/..%2Fsecret", "GET");
        expect(res.status).toBe(404);
    });

    it("does not require a session", async () => {
        const bucket = makeBucket({ "gallery/filed-1": { body: "x", contentType: "image/png" } });
        const { res } = await call("/gallery/image/filed-1", "GET", { env: { GALLERY_BUCKET: bucket } });
        expect(res.status).toBe(200);
    });

    it("is a READ route, so it must not advertise write methods", async () => {
        // Widening this to the management header set would advertise POST and
        // an Authorization header on a public image endpoint, and would make
        // the browser preflight every image.
        const res = await call("/gallery/image/filed-1", "OPTIONS");
        expect(res.res.status).toBe(204);
        expect(res.res.headers.get("Access-Control-Allow-Methods") ?? "").not.toContain("POST");
    });

    it("prefers R2 over curated proxy when the object exists in GALLERY_BUCKET", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected at least one curated image");
        const id = curatedPhotoId(curated.src);
        const bucket = makeBucket({ [`gallery/${id}`]: { body: "r2-bytes", contentType: "image/webp" } });

        let fetchCalled = false;
        global.fetch = (async () => {
            fetchCalled = true;
            return new Response("upstream", { status: 200 });
        }) as unknown as typeof fetch;

        const { res } = await call(`/gallery/image/${id}`, "GET", { env: { GALLERY_BUCKET: bucket } });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("r2-bytes");
        expect(fetchCalled).toBe(false);
    });

    it("proxies curated site- images from canonical origin when absent from R2", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected at least one curated image");
        const id = curatedPhotoId(curated.src);
        const requestedUrls: string[] = [];

        global.fetch = (async (input: RequestInfo | URL) => {
            requestedUrls.push(String(input));
            return new Response("webp-bytes", {
                status: 200,
                headers: { "Content-Type": "image/webp" },
            });
        }) as unknown as typeof fetch;

        const { res } = await call(`/gallery/image/${id}`, "GET", {
            env: { SITE_ORIGIN: "https://preview.example.com/" },
        });
        expect(res.status).toBe(200);
        expect(requestedUrls).toEqual([`https://preview.example.com${curated.src}`]);
        expect(res.headers.get("Content-Type")).toBe("image/webp");
        expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
        expect(res.headers.get("Vary")).toBe("Origin");
        expect(await res.text()).toBe("webp-bytes");
    });

    it("proxies curated site- images even when GALLERY_BUCKET is unset", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected at least one curated image");
        const id = curatedPhotoId(curated.src);

        global.fetch = (async () =>
            new Response("webp-bytes", {
                status: 200,
                headers: { "Content-Type": "image/webp" },
            })) as unknown as typeof fetch;

        const { res } = await call(`/gallery/image/${id}`, "GET", {
            env: { GALLERY_BUCKET: undefined },
        });
        expect(res.status).toBe(200);
    });

    it("returns 502 with CORS headers when curated upstream fails or errors", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected at least one curated image");
        const id = curatedPhotoId(curated.src);

        global.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
        const failed = await call(`/gallery/image/${id}`, "GET");
        expect(failed.res.status).toBe(502);
        expect(failed.res.headers.get("Cache-Control")).toBe("no-store");
        expect(failed.res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);

        global.fetch = (async () => {
            throw new Error("network timeout");
        }) as unknown as typeof fetch;
        const thrown = await call(`/gallery/image/${id}`, "GET");
        expect(thrown.res.status).toBe(502);
        expect(thrown.res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
    });

    it("404s an unknown site- id without making any outbound fetch", async () => {
        let fetchCalled = false;
        global.fetch = (async () => {
            fetchCalled = true;
            return new Response("nope", { status: 404 });
        }) as unknown as typeof fetch;

        const { res } = await call("/gallery/image/site-unknown-missing", "GET");
        expect(res.status).toBe(404);
        expect(fetchCalled).toBe(false);
    });

    it("returns 503 when GALLERY_BUCKET is unset and id is not a curated site- photo", async () => {
        const { res } = await call("/gallery/image/drive-1234", "GET", {
            env: { GALLERY_BUCKET: undefined },
        });
        expect(res.status).toBe(503);
    });
});

describe("GET /gallery/:photoId", () => {
    it("serves 200 OG HTML for a published Drive photo", async () => {
        const manifest = {
            syncedAt: Date.now(),
            entries: [
                {
                    id: "drive-photo-1",
                    name: "lake_test_2026.webp",
                    key: "gallery/drive-photo-1",
                    mirroredAt: 1,
                },
            ],
            pending: [],
            warning: null,
        };
        const { res } = await call("/gallery/drive-photo-1", "GET", {
            env: { GALLERY_KV: makeKv({ "gallery:manifest:v1": manifest }) },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
        expect(res.headers.get("Vary")).toBe("Origin");
        const html = await res.text();
        expect(html).toContain("<title>lake test 2026 | AutoBoat</title>");
        expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(html).toContain('<link rel="canonical" href="https://autoboat.aoe.vt.edu/gallery/drive-photo-1/">');
        expect(html).toContain(
            '<meta property="og:image" content="https://worker.example/gallery/image/drive-photo-1">',
        );
        expect(html).toContain('<meta property="og:image:alt" content="lake test 2026">');
    });

    it("does not expose hidden or unmirrored Drive photos (returns 404)", async () => {
        const manifest = {
            syncedAt: Date.now(),
            entries: [
                { id: "hidden-1", name: "secret.webp", key: "gallery/hidden-1", mirroredAt: 1, hidden: true },
                { id: "pending-1", name: "pending.webp", key: "gallery/pending-1", mirroredAt: null },
            ],
            pending: ["pending-1"],
            warning: null,
        };
        const kv = makeKv({ "gallery:manifest:v1": manifest });

        const hiddenRes = await call("/gallery/hidden-1", "GET", { env: { GALLERY_KV: kv } });
        expect(hiddenRes.res.status).toBe(404);
        expect(hiddenRes.res.headers.get("Cache-Control")).toBe("no-store");

        const pendingRes = await call("/gallery/pending-1", "GET", { env: { GALLERY_KV: kv } });
        expect(pendingRes.res.status).toBe(404);
    });

    it("serves 200 OG HTML for curated photos (both captioned and uncaptioned)", async () => {
        const captioned = ALL_GALLERY_IMAGES.find((img) => Boolean(img.caption));
        const uncaptioned = ALL_GALLERY_IMAGES.find((img) => !img.caption);
        if (!captioned || !uncaptioned) throw new Error("expected captioned and uncaptioned curated images");

        const res1 = await call(`/gallery/${curatedPhotoId(captioned.src)}`, "GET");
        expect(res1.res.status).toBe(200);
        const html1 = await res1.res.text();
        expect(html1).toContain(`<title>${captioned.alt} | AutoBoat</title>`);
        expect(html1).toContain(`<meta property="og:description" content="${captioned.caption}">`);
        expect(html1).toContain(`<meta property="og:image" content="https://autoboat.aoe.vt.edu${captioned.src}">`);

        const res2 = await call(`/gallery/${curatedPhotoId(uncaptioned.src)}`, "GET");
        expect(res2.res.status).toBe(200);
        const html2 = await res2.res.text();
        expect(html2).toContain(`<title>${uncaptioned.alt} | AutoBoat</title>`);
        expect(html2).toContain("A photo from the AutoBoat at Virginia Tech gallery");
    });

    it("upserts multi-line OG tags into SITE_ORIGIN /404.html with X-Autoboat-Worker: 1", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected curated image");
        const id = curatedPhotoId(curated.src);

        const seenHeaders: HeadersInit[] = [];
        const fetchedUrls: string[] = [];
        global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            fetchedUrls.push(String(input));
            if (init?.headers) seenHeaders.push(init.headers);
            return new Response(
                [
                    "<!doctype html>",
                    "<html><head>",
                    "<title>Old Title</title>",
                    '<meta\n  name="description"\n  content="Old description"\n>',
                    '<meta name="robots" content="index, follow">',
                    '<link rel="canonical" href="https://autoboat.aoe.vt.edu/">',
                    '<meta property="og:title" content="Old OG">',
                    '<meta\n  property="og:description"\n  content="Old OG Desc"\n>',
                    '<meta property="og:image" content="https://autoboat.aoe.vt.edu/images/hero.webp">',
                    "</head><body><div id='root'></div></body></html>",
                ].join("\n"),
                { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
        }) as unknown as typeof fetch;

        const { res } = await call(`/gallery/${id}`, "GET", {
            env: { SITE_ORIGIN: "https://site.example.edu/" },
        });
        expect(res.status).toBe(200);
        expect(fetchedUrls).toEqual(["https://site.example.edu/404.html"]);
        expect((seenHeaders[0] as Record<string, string>)["X-Autoboat-Worker"]).toBe("1");

        const html = await res.text();
        expect(html).toContain("<div id='root'></div>");
        expect(html).not.toContain("Old Title");
        expect(html).not.toContain("Old description");
        expect(html).toContain(`<title>${curated.alt} | AutoBoat</title>`);
        expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(html).toContain(`<link rel="canonical" href="https://site.example.edu/gallery/${id}/">`);
        expect(html).toContain(`<meta property="og:image" content="https://site.example.edu${curated.src}">`);
    });

    it("falls back to standalone HTML5 on /404.html non-HTML, error, loop guard, or invalid SITE_ORIGIN", async () => {
        const curated = ALL_GALLERY_IMAGES[0];
        if (!curated) throw new Error("expected curated image");
        const id = curatedPhotoId(curated.src);

        // 1. Incoming loop guard: X-Autoboat-Worker: 1 skips fetch
        let fetchCount = 0;
        global.fetch = (async () => {
            fetchCount++;
            return new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
        }) as unknown as typeof fetch;

        const looped = await call(`/gallery/${id}`, "GET", {
            env: { SITE_ORIGIN: "https://site.example.edu" },
            headers: { "X-Autoboat-Worker": "1" },
        });
        expect(looped.res.status).toBe(200);
        expect(fetchCount).toBe(0);
        expect(await looped.res.text()).toContain("<!doctype html>");

        // 2. Invalid SITE_ORIGIN values are ignored without fetching
        for (const badOrigin of [
            "https://site.example.edu/subpath",
            "https://site.example.edu/?a=1",
            "https://site.example.edu/#frag",
            "https://user:pass@site.example.edu",
            "ftp://site.example.edu",
            "not a url",
        ]) {
            const invalid = await call(`/gallery/${id}`, "GET", {
                env: { SITE_ORIGIN: badOrigin },
            });
            expect(invalid.res.status).toBe(200);
            expect(fetchCount).toBe(0);
            expect(await invalid.res.text()).toContain(
                `<link rel="canonical" href="https://autoboat.aoe.vt.edu/gallery/${id}/">`,
            );
        }

        // 3. Non-HTML Content-Type falls back cleanly
        global.fetch = (async () =>
            new Response('{"error":"not html"}', {
                status: 200,
                headers: { "Content-Type": "application/json" },
            })) as unknown as typeof fetch;
        const nonHtml = await call(`/gallery/${id}`, "GET", {
            env: { SITE_ORIGIN: "https://site.example.edu" },
        });
        expect(nonHtml.res.status).toBe(200);
        const nonHtmlBody = await nonHtml.res.text();
        expect(nonHtmlBody).toContain("<!doctype html>");
        expect(nonHtmlBody).not.toContain('{"error":"not html"}');

        // 4. Non-OK /404.html falls back cleanly
        global.fetch = (async () =>
            new Response("<h1>500</h1>", {
                status: 500,
                headers: { "Content-Type": "text/html" },
            })) as unknown as typeof fetch;
        const nonOk = await call(`/gallery/${id}`, "GET", {
            env: { SITE_ORIGIN: "https://site.example.edu" },
        });
        expect(nonOk.res.status).toBe(200);
        expect(await nonOk.res.text()).toContain("<!doctype html>");
    });

    it("escapes HTML special characters and $ tokens in metadata", async () => {
        const manifest = {
            syncedAt: Date.now(),
            entries: [
                {
                    id: "xss-1",
                    name: "Test <script>\"&$1'</script>.webp",
                    key: "gallery/xss-1",
                    mirroredAt: 1,
                },
            ],
            pending: [],
            warning: null,
        };
        global.fetch = (async () =>
            new Response("<!doctype html><html><head><title>x</title></head><body></body></html>", {
                status: 200,
                headers: { "Content-Type": "text/html" },
            })) as unknown as typeof fetch;

        const { res } = await call("/gallery/xss-1", "GET", {
            env: {
                GALLERY_KV: makeKv({ "gallery:manifest:v1": manifest }),
                SITE_ORIGIN: "https://site.example.edu",
            },
        });
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).not.toContain("<script>");
        expect(html).toContain("&lt;script&gt;&quot;&amp;$1&#39;&lt;/script&gt;");
    });

    it("returns 404 HTML with gallery fallback metadata for unknown photo ids", async () => {
        const { res } = await call("/gallery/unknown-photo-id", "GET");
        expect(res.status).toBe(404);
        expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const html = await res.text();
        expect(html).toContain("<title>Gallery | AutoBoat</title>");
        expect(html).toContain('<link rel="canonical" href="https://autoboat.aoe.vt.edu/gallery/">');
        expect(html).toContain('<meta property="og:image" content="https://autoboat.aoe.vt.edu/images/hero.webp">');
    });

    it("rejects /gallery/image and multi-segment /gallery/a/b as 404 JSON and keeps OPTIONS read-only", async () => {
        const bareImage = await call("/gallery/image", "GET");
        expect(bareImage.res.status).toBe(404);
        expect(bareImage.res.headers.get("Content-Type")).toContain("application/json");

        const multiSegment = await call("/gallery/a/b", "GET");
        expect(multiSegment.res.status).toBe(404);

        const optionsRes = await call("/gallery/unknown-photo-id", "OPTIONS");
        expect(optionsRes.res.status).toBe(204);
        expect(optionsRes.res.headers.get("Access-Control-Allow-Methods") ?? "").not.toContain("POST");
    });
});

describe("POST /manage/gallery", () => {
    /**
     * A minimal multipart body, as the browser would build it.
     *
     * NOTE: the bytes are wrapped in a fresh `ArrayBuffer` slice because
     * `Uint8Array<ArrayBufferLike>` is not assignable to `BlobPart` -- a
     * `Uint8Array` can be backed by a `SharedArrayBuffer`, which `Blob` cannot
     * accept. Copying gives it a concrete `ArrayBuffer`.
     */
    function multipart(file: { name: string; type: string; bytes: Uint8Array }) {
        const form = new FormData();
        const copy = new Uint8Array(file.bytes).buffer;
        form.append("file", new File([copy], file.name, { type: file.type }));
        return form;
    }

    async function upload(options: {
        token?: string;
        file?: { name: string; type: string; bytes: Uint8Array };
        env?: Record<string, unknown>;
    }) {
        const env = { ...ENV, GALLERY_KV: makeKv(), GALLERY_BUCKET: makeBucket(), ...options.env };
        const { ctx, promises } = makeCtx();
        const headers: Record<string, string> = { Origin: PROD_ORIGIN };
        if (options.token) headers.Authorization = `Bearer ${options.token}`;
        const request = new Request("https://worker.example/manage/gallery", {
            method: "POST",
            headers,
            body: multipart(options.file ?? { name: "boat.jpg", type: "image/jpeg", bytes: JPEG }),
        });
        const res = await fetchWorker(request, env, ctx);
        await Promise.all(promises);
        return { res, env };
    }

    /** A minimal valid JPEG header. */
    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    it("rejects an unauthenticated upload", async () => {
        // THE CRITICAL TEST. The Drive write uses the service account, so
        // Discord enforces nothing -- this check is the whole gate.
        const { res } = await upload({});
        expect(res.status).toBe(401);
    });

    it("rejects a forged token", async () => {
        const { res } = await upload({
            token: await createSession("wrong-secret", { id: "1", name: "X", canCreateEvents: true }).then(
                (s) => s.token,
            ),
        });
        expect(res.status).toBe(401);
    });

    it("rejects a member without the officer permission", async () => {
        const { res } = await upload({ token: await memberToken() });
        expect(res.status).toBe(403);
    });

    it("rejects an expired session", async () => {
        const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const { token } = await createSession(SECRET, { id: "1", name: "Officer", canCreateEvents: true }, past);
        const { res } = await upload({ token });
        expect(res.status).toBe(401);
    });

    it("rejects a body that is not multipart", async () => {
        const env = { ...ENV, GALLERY_KV: makeKv(), GALLERY_BUCKET: makeBucket() };
        const { ctx } = makeCtx();
        const request = new Request("https://worker.example/manage/gallery", {
            method: "POST",
            headers: { Authorization: `Bearer ${await officerToken()}`, "Content-Type": "application/json" },
            body: JSON.stringify({ file: "nope" }),
        });
        const res = await fetchWorker(request, env, ctx);
        expect(res.status).toBe(400);
    });

    it("rejects a file whose bytes are not an image, even under an image name", async () => {
        // The declared type is the OS's guess at the extension, so the bytes
        // get the final say.
        const { res } = await upload({
            token: await officerToken(),
            file: {
                name: "fake.jpg",
                type: "image/jpeg",
                bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 0, 0, 0, 0, 0, 0, 0]),
            },
        });
        expect(res.status).toBe(400);
    });

    it("explains a HEIC rejection instead of failing generically", async () => {
        const heic = new Uint8Array(32);
        heic.set([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70], 0);
        heic.set([0x68, 0x65, 0x69, 0x63], 8); // "heic"
        const { res } = await upload({
            token: await officerToken(),
            file: { name: "IMG_1.heic", type: "image/heic", bytes: heic },
        });
        const body = (await res.json()) as { error: string };
        expect(res.status).toBe(400);
        expect(body.error).toContain("HEIC");
    });

    it("still reaches byte sniffing and explains HEIC when File.type is blank", async () => {
        const heic = new Uint8Array(32);
        heic.set([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70], 0);
        heic.set([0x68, 0x65, 0x69, 0x63], 8); // "heic"
        const { res } = await upload({
            token: await officerToken(),
            file: { name: "IMG_1.heic", type: "", bytes: heic },
        });
        const body = (await res.json()) as { error: string };
        expect(res.status).toBe(400);
        expect(body.error).toContain("HEIC");
    });

    it("uploads to Drive, mirrors to R2, updates manifest, and returns 201", async () => {
        const { privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 2048,
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
            publicKeyEncoding: { type: "spki", format: "pem" },
        });
        global.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("oauth2.googleapis.com/token")) {
                return new Response(JSON.stringify({ access_token: "goog-token", expires_in: 3600 }), { status: 200 });
            }
            if (url.includes("upload/drive/v3/files")) {
                return new Response(JSON.stringify({ id: "drive-new-1", name: "boat.jpg" }), { status: 200 });
            }
            if (url.includes("drive/v3/files/drive-new-1")) {
                return new Response(JPEG, { status: 200, headers: { "Content-Type": "image/jpeg" } });
            }
            return new Response("unexpected", { status: 404 });
        }) as unknown as typeof fetch;

        const bucket = makeBucket();
        const kv = makeKv();
        const { res } = await upload({
            token: await officerToken(),
            file: { name: "boat.jpg", type: "", bytes: JPEG },
            env: { GOOGLE_PRIVATE_KEY: privateKey, GALLERY_BUCKET: bucket, GALLERY_KV: kv },
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { id: string; name: string; mirrored: boolean };
        expect(body).toEqual({ id: "drive-new-1", name: "boat.jpg", mirrored: true });
        expect(bucket.objects["gallery/drive-new-1"]).toBeDefined();
        expect(kv.store["gallery:manifest:v1"]).toBeDefined();
    });

    it("returns 503 when Drive is not configured, after the session check", async () => {
        const env = { ...ENV, GALLERY_KV: makeKv(), GALLERY_BUCKET: makeBucket(), DRIVE_GALLERY_FOLDER_ID: "" };
        const { ctx } = makeCtx();
        const request = new Request("https://worker.example/manage/gallery", {
            method: "POST",
            headers: { Authorization: `Bearer ${await officerToken()}`, Origin: PROD_ORIGIN },
            body: multipart({ name: "boat.jpg", type: "image/jpeg", bytes: JPEG }),
        });
        const res = await fetchWorker(request, env, ctx);
        expect(res.status).toBe(503);
    });

    it("still refuses a non-officer even when Drive is unconfigured", async () => {
        // The session check must run FIRST, so configuration state cannot be
        // used to probe the endpoint.
        const env = { ...ENV, GALLERY_KV: makeKv(), GALLERY_BUCKET: makeBucket(), DRIVE_GALLERY_FOLDER_ID: "" };
        const { ctx } = makeCtx();
        const request = new Request("https://worker.example/manage/gallery", {
            method: "POST",
            headers: { Authorization: `Bearer ${await memberToken()}`, Origin: PROD_ORIGIN },
            body: multipart({ name: "boat.jpg", type: "image/jpeg", bytes: JPEG }),
        });
        const res = await fetchWorker(request, env, ctx);
        expect(res.status).toBe(403);
    });
});

describe("POST /manage/gallery/sync", () => {
    it("is disabled when no token is configured", async () => {
        const { res } = await call("/manage/gallery/sync", "POST", { env: { GALLERY_SYNC_TOKEN: "" } });
        expect(res.status).toBe(503);
    });

    it("is disabled when GALLERY_SYNC_TOKEN is whitespace-only", async () => {
        const { res } = await call("/manage/gallery/sync", "POST", { env: { GALLERY_SYNC_TOKEN: "   " } });
        expect(res.status).toBe(503);
    });

    it("rejects a wrong token", async () => {
        const { res } = await call("/manage/gallery/sync", "POST", { token: "wrong" });
        expect(res.status).toBe(401);
    });

    it("rejects a request with no token", async () => {
        const { res } = await call("/manage/gallery/sync", "POST");
        expect(res.status).toBe(401);
    });

    it("503s with CORS headers when Drive is not configured", async () => {
        const { res } = await call("/manage/gallery/sync", "POST", {
            token: "sync-token",
            env: { DRIVE_GALLERY_FOLDER_ID: "" },
        });
        expect(res.status).toBe(503);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
    });

    it("502s with managementError JSON when sync fails unexpectedly", async () => {
        const { privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 2048,
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
            publicKeyEncoding: { type: "spki", format: "pem" },
        });
        global.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("oauth2.googleapis.com/token")) {
                return new Response(JSON.stringify({ access_token: "goog-token", expires_in: 3600 }), { status: 200 });
            }
            if (url.includes("drive/v3/files")) {
                return new Response(JSON.stringify({ files: [] }), { status: 200 });
            }
            return new Response("unexpected", { status: 404 });
        }) as unknown as typeof fetch;

        const bucket = {
            ...makeBucket(),
            async list() {
                throw new Error("R2 outage");
            },
        };
        const { res } = await call("/manage/gallery/sync", "POST", {
            token: "sync-token",
            env: { GOOGLE_PRIVATE_KEY: privateKey, GALLERY_BUCKET: bucket },
        });
        expect(res.status).toBe(502);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("R2 outage");
    });
});

describe("auth return path", () => {
    it("accepts an allowlisted return path", async () => {
        const { res } = await call("/manage/auth/url?return=/gallery/");
        expect(res.status).toBe(200);
        const body = (await res.json()) as { url: string };
        expect(body.url).toContain("discord.com/oauth2/authorize");
        // The redirect URI itself must remain the single registered value.
        expect(new URL(body.url).searchParams.get("redirect_uri")).toBe(`${PROD_ORIGIN}/calendar/`);
    });

    it("normalizes a bare path to the allowlisted form", async () => {
        const { res } = await call("/manage/auth/url?return=/gallery");
        const body = (await res.json()) as { url: string };
        const state = new URL(body.url).searchParams.get("state") as string;
        const payload = JSON.parse(
            atob(state.split(".")[1] as string)
                .replace(/-/g, "+")
                .replace(/_/g, "/"),
        );
        expect(payload.r).toBe(RETURN_PATH_ALLOWLIST.indexOf("/gallery/"));
    });

    it("refuses an off-site return path, preventing an open redirect", async () => {
        // Without the allowlist this would be a phishing primitive: sign in
        // with Discord, then land wherever the attacker pointed.
        const { res } = await call("/manage/auth/url?return=https://evil.example/steal");
        const body = (await res.json()) as { url: string };
        const state = new URL(body.url).searchParams.get("state") as string;
        const payload = JSON.parse(
            atob(state.split(".")[1] as string)
                .replace(/-/g, "+")
                .replace(/_/g, "/"),
        );
        expect(payload.r).toBe(RETURN_PATH_ALLOWLIST.indexOf("/calendar/"));
    });

    it("refuses a protocol-relative return path", async () => {
        const { res } = await call("/manage/auth/url?return=//evil.example");
        const body = (await res.json()) as { url: string };
        const state = new URL(body.url).searchParams.get("state") as string;
        const payload = JSON.parse(
            atob(state.split(".")[1] as string)
                .replace(/-/g, "+")
                .replace(/_/g, "/"),
        );
        expect(payload.r).toBe(RETURN_PATH_ALLOWLIST.indexOf("/calendar/"));
    });

    it("defaults to the calendar when no return path is given", async () => {
        const { res } = await call("/manage/auth/url");
        const body = (await res.json()) as { url: string };
        const state = new URL(body.url).searchParams.get("state") as string;
        const payload = JSON.parse(
            atob(state.split(".")[1] as string)
                .replace(/-/g, "+")
                .replace(/_/g, "/"),
        );
        expect(payload.r).toBe(RETURN_PATH_ALLOWLIST.indexOf("/calendar/"));
    });

    it("ignores a tampered return path in the state", async () => {
        // The state is signed, so a rewritten `ret` fails verification rather
        // than redirecting somewhere new.
        const forged = await signPayload(SECRET, {
            n: "x",
            e: Math.floor(Date.now() / 1000) + 600,
            p: "s",
            r: RETURN_PATH_ALLOWLIST.indexOf("/gallery/"),
        });
        const tampered = `${forged.slice(0, forged.lastIndexOf("."))}.AAAA`;
        const { res } = await call("/manage/auth/callback", "POST", {
            body: { code: "the-code", state: tampered },
        });
        expect(res.status).toBe(400);
    });
});
