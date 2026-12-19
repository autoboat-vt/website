/**
 * @jest-environment node
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPTS_DIR = resolve(__dirname, "../../../scripts");
const SEO_ROUTES_PATH = resolve(__dirname, "../../lib/seoRoutes.json");
const DOCS_PATHS_PATH = resolve(__dirname, "../../lib/docsPaths.json");

const BASE_HTML = `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8" />
    <title>Default Title</title>
    <meta name="description" content="Default description" />
    <meta name="robots" content="index, follow" />
    <link rel="canonical" href="https://autoboat.aoe.vt.edu/" />
    <meta property="og:title" content="Default Title" />
    <meta property="og:description" content="Default description" />
    <meta property="og:url" content="https://autoboat.aoe.vt.edu/" />
    <meta name="twitter:title" content="Default Title" />
    <meta name="twitter:description" content="Default description" />
</head>
<body><div id="root"></div></body>
</html>
`;

function runNodeScript(scriptName: string, args: string[], env: Record<string, string | undefined> = {}): string {
    // Pipe stderr so the scripts' deliberate failure cases (generate-sitemap,
    // docs-stubs) do not dump their stack traces into the Jest output. The
    // thrown error still carries stderr for callers that want to assert on it.
    return execFileSync(process.execPath, [join(SCRIPTS_DIR, scriptName), ...args], {
        encoding: "utf8",
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
    });
}

describe("build scripts", () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir) rmSync(dir, { recursive: true, force: true });
        }
    });

    it("spa-fallback.mjs copies index.html to every non-param route and 404.html", () => {
        const distDir = makeTempDir("autoboat-dist-");
        writeFileSync(join(distDir, "index.html"), BASE_HTML);

        runNodeScript("spa-fallback.mjs", [], { AUTOBOAT_DIST_DIR: distDir });

        expect(existsSync(join(distDir, "404.html"))).toBe(true);
        expect(readFileSync(join(distDir, "ourteam/index.html"), "utf8")).toBe(BASE_HTML);
        expect(readFileSync(join(distDir, "calendar/officers/index.html"), "utf8")).toBe(BASE_HTML);
        expect(existsSync(join(distDir, "gallery/:photoId"))).toBe(false);
    });

    it("prerender-meta.mjs bakes per-route SEO and Open Graph metadata into each route file", () => {
        const distDir = makeTempDir("autoboat-dist-");
        writeFileSync(join(distDir, "index.html"), BASE_HTML);

        runNodeScript("spa-fallback.mjs", [], { AUTOBOAT_DIST_DIR: distDir });
        runNodeScript("prerender-meta.mjs", [], { AUTOBOAT_DIST_DIR: distDir });

        const seo = JSON.parse(readFileSync(SEO_ROUTES_PATH, "utf8")) as {
            routes: Array<{ path: string; title: string; description: string; indexable: boolean }>;
        };
        const fleet = seo.routes.find((r) => r.path === "/fleet");
        const officers = seo.routes.find((r) => r.path === "/calendar/officers");
        expect(fleet).toBeDefined();
        expect(officers).toBeDefined();

        const fleetHtml = readFileSync(join(distDir, "fleet/index.html"), "utf8");
        expect(fleetHtml).toContain(`<title>${fleet?.title}</title>`);
        expect(fleetHtml).toContain(`content="${fleet?.description}"`);
        expect(fleetHtml).toContain('content="index, follow"');
        expect(fleetHtml).toContain('<link rel="canonical" href="https://autoboat.aoe.vt.edu/fleet/"');
        expect(fleetHtml).toContain('property="og:url" content="https://autoboat.aoe.vt.edu/fleet/"');

        const officersHtml = readFileSync(join(distDir, "calendar/officers/index.html"), "utf8");
        expect(officersHtml).toContain(`<title>${officers?.title}</title>`);
        expect(officersHtml).toContain('content="noindex, nofollow"');
        expect(officersHtml).toContain('<link rel="canonical" href="https://autoboat.aoe.vt.edu/calendar/officers/"');
    });

    it("generate-sitemap.mjs writes sitemap.xml for indexable non-param routes and rejects missing HTML", () => {
        const distDir = makeTempDir("autoboat-dist-");
        writeFileSync(join(distDir, "index.html"), BASE_HTML);

        expect(() => runNodeScript("generate-sitemap.mjs", [], { AUTOBOAT_DIST_DIR: distDir })).toThrow();

        runNodeScript("spa-fallback.mjs", [], { AUTOBOAT_DIST_DIR: distDir });
        runNodeScript("generate-sitemap.mjs", [], { AUTOBOAT_DIST_DIR: distDir });

        const xml = readFileSync(join(distDir, "sitemap.xml"), "utf8");
        expect(xml).toContain("<loc>https://autoboat.aoe.vt.edu/</loc>");
        expect(xml).toContain("<loc>https://autoboat.aoe.vt.edu/fleet/</loc>");
        expect(xml).not.toContain("/calendar/officers");
        expect(xml).not.toContain(":photoId");
    });

    it("docs-stubs.mjs copies the documentation loader for every page in docsPaths.json", () => {
        const distDir = makeTempDir("autoboat-dist-");

        expect(() => runNodeScript("docs-stubs.mjs", [], { AUTOBOAT_DIST_DIR: distDir })).toThrow();

        const loaderContent = "<!doctype html><html><body>Docs Loader</body></html>";
        mkdirSync(join(distDir, "documentation"), { recursive: true });
        writeFileSync(join(distDir, "documentation/index.html"), loaderContent);

        runNodeScript("docs-stubs.mjs", [], { AUTOBOAT_DIST_DIR: distDir });

        const docsManifest = JSON.parse(readFileSync(DOCS_PATHS_PATH, "utf8")) as {
            pages: Array<{ path: string; title: string }>;
        };
        const deepPages = docsManifest.pages.filter((p) => p.path !== "/");
        expect(deepPages.length).toBeGreaterThan(0);

        for (const page of deepPages.slice(0, 5)) {
            const segments = page.path.split("/").filter(Boolean);
            const stubPath = join(distDir, "documentation", ...segments, "index.html");
            expect(readFileSync(stubPath, "utf8")).toBe(loaderContent);
        }
    });

    it("sync-docs-paths.mjs derives URL paths and titles from a docs directory via --docs-root and --stdout", () => {
        const docsRoot = makeTempDir("autoboat-docs-");
        mkdirSync(join(docsRoot, "docs/getting_started"), { recursive: true });
        mkdirSync(join(docsRoot, "docs/_partials"), { recursive: true });

        writeFileSync(join(docsRoot, "docs/index.md"), "---\ntitle: Home Page\n---\n\n# Ignored Heading\n");
        writeFileSync(join(docsRoot, "docs/getting_started/setup.md"), "# Setting Up Dev Environment\n\nBody text.\n");
        writeFileSync(join(docsRoot, "docs/getting_started/plain_guide.md"), "No frontmatter or H1 heading here.\n");
        writeFileSync(join(docsRoot, "docs/getting_started/index.md"), "# Getting Started\n");
        writeFileSync(join(docsRoot, "docs/_partials/snippet.md"), "# Should be skipped\n");

        const stdout = runNodeScript("sync-docs-paths.mjs", ["--docs-root", docsRoot, "--stdout"]);
        const parsed = JSON.parse(stdout) as { pages: Array<{ path: string; title: string }> };

        expect(parsed.pages).toEqual([
            { path: "/", title: "Home Page" },
            { path: "/getting_started/", title: "Getting Started" },
            { path: "/getting_started/plain_guide/", title: "Plain guide" },
            { path: "/getting_started/setup/", title: "Setting Up Dev Environment" },
        ]);
    });
});
