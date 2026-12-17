# AGENTS.md

Guidance for AI coding agents working in the `autoboat-website` repository.

## Maintaining This File

**This file is the living source of truth for project knowledge.** `README.md` is a short quick-start overview; everything else lives here. **Update this file frequently and proactively** - every time you learn something new, change a convention, fix a gotcha, bump a version, add a route, or discover a footgun. Treat maintenance as a continuous duty, not a one-time write: a stale `AGENTS.md` is worse than none because it actively misleads the next agent.

When you discover or establish new project information, **add it to this file** (for always-relevant conventions) or to a `.github/instructions/*.instructions.md` file (for topic-specific details that only apply when editing certain files - see "On-demand instructions" below). When you CHANGE something (refactor, rename, remove a file, alter a config, fix a bug that was documented as a workaround), **update the corresponding entry in the same change** - don't let the docs drift from the code. Things worth recording:

- **Conventions & patterns** - naming, file organization, import rules, component patterns that aren't obvious from one file.
- **Gotchas** - non-obvious behavior, footguns, environment quirks, config discovery issues (e.g. the Biome `--config-path` gotcha, Tailwind v4 layer cascade).
- **Architecture decisions** - why a component is structured a certain way, data flow, key constants and their rationale.
- **Build/deploy/CI details** - commands, env vars, auth requirements, what runs where.
- **Verified facts** - dependency versions, route tables, token scopes (verify against the actual codebase before recording, don't trust stale docs).

When adding to this file:

1. **Find the right section.** Use the existing structure (see the section headings). Add a subsection under the most relevant top-level section rather than appending to the end.
2. **Be concise.** Bullet points and short prose, not essays. Link to files/symbols with backticks.
3. **Don't duplicate.** Search the file first (`grep_search` for the key term) - if it's already covered, edit/update rather than adding a parallel entry. If a topic only applies when editing specific files, put it in a `.github/instructions/*.instructions.md` file instead of here (see "On-demand instructions").
4. **Keep it accurate and in sync.** If you correct a stale claim, update it in place. Verify versions/paths against `node_modules/` or the actual source before recording them as fact. **When you change code or config that this file describes, update the relevant entry in the same change** - don't leave the docs describing the old behavior. Err on the side of updating too often rather than too little.
5. **Don't move or rewrite unrelated sections** unless asked - make targeted additions/edits.

If a new topic doesn't fit any existing section, add a new `## Section` in a sensible position (e.g. architecture topics near the top, operational topics near the deploy/CI sections).

## Project Overview

React + TypeScript + Vite website for Virginia Tech's AutoBoat team. Styled with Tailwind CSS v4, routed with `react-router-dom`, linted with Biome, tested with Jest. Deployed to `autoboat.aoe.vt.edu` via VT's S4 (Static Site Storage) service backed by Amazon S3.

## Working With This Repo As An Agent

Use this repo as a small, opinionated web app: prefer the existing patterns over introducing new abstractions, and make the smallest change that solves the problem.

- Start with the relevant component/page, its nearby tests, and any matching instruction file before editing.
- For bugs or regressions, reproduce the issue first and add or update a focused test when practical.
- Prefer minimal, repo-consistent changes. Reuse existing components, hooks, and utilities rather than creating new ones unless the existing abstraction is clearly insufficient.
- Verify before claiming completion. Run the most relevant test(s) and the repo check command when the change affects behavior, styling, or shared utilities.
- Avoid unnecessary churn in deployment, SEO, and asset files unless the task explicitly requires it.
- When a request is ambiguous (routes, copy, assets, deploy behavior, or public-facing content), ask for clarification instead of guessing.

A change is not done until the relevant checks are run and the result is reviewed in context.

## Writing Style

Write in plain ASCII. Do not use emojis, decorative unicode, or characters/tics that only an LLM would produce (sparkles/rocket/pointing-hand emoji, em dashes where a hyphen suffices, curly quotes instead of straight `"`, heavy use of `**bold**` for emphasis). Code, comments, commit messages, PR descriptions, and documentation should read like they were written by a human teammate, not an AI. **There are no sanctioned emoji exceptions** - in particular, do not use the warning-triangle emoji anywhere (it was used historically and has been removed). Flag a critical gotcha with the ASCII text `WARNING:` instead, and soften one with `NOTE:`. Do not sprinkle either.

## Essential Commands

```bash
bun install            # install deps
bun run dev            # dev server at http://localhost:3000
bun run build          # production build -> dist/ (+ SPA fallback copies)
bun run test           # jest unit tests
bun run test:watch     # jest watch mode
bun run lint           # biome lint (MUST use --config-path=./biome.json)
bun run format         # biome format --write
bun run check          # biome check (lint + format)
bun run check:write    # biome check --write (auto-fix)
```

Prefer `bun` over `npm`/`yarn`. Node.js 18+ required.

## Tech Stack

- **React 19** + **Vite 8** + **TypeScript 7** (no `tsc` in build - editor support only)
- **Tailwind CSS v4** (CSS-first config via `@tailwindcss/vite`, no `tailwind.config.js` JS config)
- **Biome 2.5.4** (lint + format, single config at `./biome.json`)
- **Jest 30** with `@swc/jest` for TS/JSX transform, `jest-environment-jsdom`
- **react-router-dom 7** for routing
- **Leaflet 1.9 + react-leaflet 5** for the live map at `/live`
- **lucide-react** + **react-icons** for icons
- ESM project (`"type": "module"`)
- All deps in `package.json` are pinned to `"latest"` (floating) - `bun install` resolves at install time. Lockfile is `bun.lock`.

## Repository Structure

```
src/
  main.tsx              # app entry
  App.tsx               # routes + layout (Header / main / Footer) + RouteErrorBoundary
  app.css               # Tailwind entry, theme tokens, component-layer CSS
  components/           # shared UI (Header, Footer, Card, Gallery, etc.) + games/ (self-contained browser games)
  pages/                # one component per route (Home, OurTeam, Fleet, ...)
  hooks/                # useBoatHistory, useTheme, usePageMeta (per-route SEO tags), useDialogFocusTrap (modal focus trap + scroll lock)
  lib/                  # telemetry.ts (REST client), discord.ts, eventChannels.ts (subteam grouping + filter), eventManage.ts (officer session + event CRUD), galleryClient.ts (gallery API + upload), galleryPhoto.ts (DOM-free curatedPhotoId/altFromFileName), galleryView.ts (tile merge/alt text), imageConvert.ts (browser WebP conversion), loginRedirect.ts (shared ?code= exchange), mapTiles.ts (shared MapTiler tile URL), team.ts (shared giving URL, email, subteam metadata), vtColors.ts, galleryImages.ts (curated gallery data), metricsClient.ts (reduced telemetry metrics), seo.ts + seoRoutes.json (route metadata)
  test/                 # jest tests + __mocks__/
scripts/
  deploy.sh             # manual deploy: site to VT GitLab (S4 -> S3) AND the Cloudflare Worker
  spa-fallback.mjs      # copies index.html to route paths for S3 SPA routing (route list derived from src/lib/seoRoutes.json; AUTOBOAT_DIST_DIR override)
  prerender-meta.mjs    # bakes per-route title/description/canonical/OG into each built index.html (AUTOBOAT_DIST_DIR override)
  generate-sitemap.mjs  # writes dist/sitemap.xml from src/lib/seoRoutes.json (AUTOBOAT_DIST_DIR override)
  docs-stubs.mjs        # copies the /documentation loader to dist/documentation/<path>/index.html for every page in src/lib/docsPaths.json (AUTOBOAT_DIST_DIR override)
  sync-docs-paths.mjs   # regenerates src/lib/docsPaths.json from the sibling documentation repo (run after docs pages change)
  configure-dependabot-automerge.sh  # configures repo auto-merge + main branch protection for Dependabot PRs
  bump-cicd.sh          # pulls upstream cicd files into external/cicd/ (vendored, not a submodule)
worker/                 # Cloudflare Worker proxying Discord scheduled events, gallery, and metrics
  wrangler.jsonc        # worker config (KV/R2 bindings, env vars, observability logs + traces)
  src/index.ts          # route table, request dispatch, scheduled cron, and re-exports
  src/routes/           # route handlers split by domain (shared, events, archive, manage, gallery, metrics)
  src/events.ts         # normalization of Discord payloads -> CalendarEvent (no bindings, unit-testable); applies audience filtering
  src/archive.ts        # retention: merge fresh over stored, keep every event Discord drops (except audit-log deletions), mark ended ones completed
  src/archiveChannel.ts # archive channel message format (marker + YAML display block + JSON record), parse, diff, seed flag (pure, unit-testable)
  src/archiveDiscord.ts # archive channel HTTP: paginated message read, post/edit/delete, channel verify (no merge logic)
  src/archiveSync.ts    # archive authority rules: seeded/configured gates, apply diff, reconcile orchestration, health payload
  src/audit.ts          # guild audit-log action type 102 -> deleted event ids, plus the pagination watermark helpers (pure, unit-testable)
  src/audience.ts       # officer-channel -> audience (public|officer) classification; the officer-visibility rule
  src/cancellations.ts  # parses the description's `Cancelled:` convention into excludedDates + EXDATE values
  src/stopOn.ts         # parses the description's `Stop-On:` convention into an inclusive RRULE UNTIL (Discord rejects a recurrence end)
  src/ics.ts            # iCalendar (RFC 5545) serializer for the subscribable feed
  src/recurrence.ts     # Discord's structured recurrence_rule object -> RFC 5545 RRULE body
  src/session.ts        # stateless HMAC session tokens + OAuth state (Web Crypto, no bindings)
  src/permissions.ts    # Discord permission gate: MANAGE_EVENTS only, so only officers can create events
  src/oauth.ts          # OAuth2 authorize-URL construction + response parsing
  src/eventCreate.ts    # create-event validation -> Discord create payload (pure, unit-testable)
  src/googleAuth.ts     # Google service-account auth: RS256 JWT assertion -> access token (Web Crypto, no googleapis)
  src/drive.ts          # Drive client: list the gallery folder, multipart upload, alt=media download
  src/gallery.ts        # pure reconciliation: manifest build, mirror-complete filtering, R2 delete sweep
  src/gallerySync.ts    # Drive -> manifest -> R2 orchestration, used by the cron and the upload path
  src/galleryUpload.ts  # upload validation + magic-byte sniffing (HEIC gets its own message)
  README.md             # one-time setup: Discord bot + KV namespace + secrets + OAuth + gallery service account
worker/scripts/         # channel-audit.mjs (read-only officer-channel finder)
external/cicd/          # vendored copy of VT S4 CI templates (owned upstream by s4-hosting-sites/cicd on code.vt.edu) - committed directly, updated via bump-cicd.sh
public/                 # static assets, _redirects, images
.github/instructions/   # on-demand instruction files (*.instructions.md) - loaded by Copilot when matching files are edited
```

## Routes

| Path        | Page          | NavLink label  |
| ----------- | ------------- | -------------- |
| `/`         | Home (About)  | "About"        |
| `/ourteam`  | Our Team      | "Meet the Team" |
| `/fleet`    | Our Fleet     | "Our Fleet"    |
| `/sponsors` | Sponsors      | "Sponsors"     |
| `/other-pages` | Other Pages | "Other Pages" |
| `/live`     | Live Boat Map | (not in nav)   |
| `/metrics`  | Server Metrics | (not in nav)  |
| `/calendar` | Calendar      | (not in nav)   |
| `/gallery`  | Gallery       | (not in nav)   |
| `/gallery/:photoId` | Gallery (photo open) | (not in nav, **param route**) |
| `/calendar/officers` | Officers Calendar | (not in nav, **unlisted**) |
| `/games` | Games (hub) | (not in nav) |
| `/games/word-guess` | Word Guess | (not in nav) |
| `/games/block-drop` | Block Drop | (not in nav) |
| `/games/2048` | 2048 | (not in nav) |
| `/games/minesweeper` | Minesweeper | (not in nav) |

NavLink items are defined in `src/components/Header.tsx` as `NAV_LINKS`. The home link uses `end: true` (react-router's `end` prop) so it's only active on exact `/`.

The nav carries only the five primary pages. `/live`, `/metrics`, `/calendar`, and `/gallery` are deliberately **out of the nav but still public routes** - they're reachable directly by URL and linked from `/other-pages`, the hub page (`src/pages/OtherPages.tsx`). `FEATURE_PAGES` in that file controls what the hub advertises; adding a feature means adding a `Route` + a `seoRoutes.json` entry + a `FEATURE_PAGES` entry + the README row. Don't add these back to `NAV_LINKS` without checking the width budget below. WARNING: **A `FEATURE_PAGES` entry with `external: true` renders as an off-site `<a target="_blank" rel="noopener noreferrer">` instead of a react-router `<Link>`**, and needs no route registration at all - the docs site is the current example, and it links to `https://autoboat.aoe.vt.edu/documentation/` (this site's own loader page) rather than the Cloudflare host, so shared links stay on the team domain. The flag must match the shape of `to`, or an absolute URL gets handed to `Link` (or an internal route opens a blank tab).

The `/games` hub page (`src/pages/Games.tsx`) is a card in `FEATURE_PAGES` on `/other-pages`, and its own `GAMES` array links out to the four game routes (`/games/word-guess`, `/games/block-drop`, `/games/2048`, `/games/minesweeper`). Both hubs share the card markup in `src/components/PageCards.tsx`; `PageCardLink.badge` shows a saved stat (streak, best score, best time) on the hub cards, read from `src/components/games/gameStorage.ts`. WARNING: **The names are deliberately descriptive, not the originals**: "Wordle" (NYT) and "Tetris" (The Tetris Company) are trademarks, and this is a public university domain, so the games are Word Guess and Block Drop; the game *mechanics* are not protectable, only the names. Word Guess draws its answers from `src/components/games/wordList.ts`, a hand-written bundled list (1,600+ five-letter words) -- **do not copy the real Wordle answer list into that file**; if the team chooses a different list, paste it in there (one uppercase five-letter word per entry, sorted, unique). Block Drop accepts arrow keys and WASD (plus space to hard drop) through `actionForKey`; the keymap is a pure function so the bindings are unit-tested. Game boards scale with the window through CSS custom properties on each game root (`--wg-tile`, `--bd-cell`, `--tf-tile`, `--ms-cell`, each a `clamp()` over `vw`/`vh`; Minesweeper also takes an inline `--ms-cols` per difficulty so a 30-column Expert grid fits without page overflow) rather than fixed pixel sizes -- keep the viewport-aware formulas when touching the games CSS. Block Drop uses the classic Tetris piece colors as literal hex in `.block-drop__cell--1..7` (not VT tokens); the other games use the VT palette, including the secondary `--vt-*` tokens that were added to `:root` in `app.css`. Shared game modules live in `src/components/games/`: `gameStorage.ts` (typed, try/catch-guarded localStorage helpers; keys `autoboat-games-sound`, `autoboat-word-guess-stats`, `autoboat-block-drop-best`, `autoboat-2048-best`, `autoboat-minesweeper-best`), `gameSound.ts` (Web Audio cue synth, no-op when disabled or unavailable; sound defaults OFF), `GameSoundToggle.tsx` (`useGameSound` + toolbar button), and `GamePageShell.tsx` (the `<Link to="/games">` back bar and section wrapper used by the four `src/pages/*` game pages -- the game components themselves render without a router in tests, so the Link must stay in the shell). Game feature summary: Word Guess has practice/daily modes, stats (played/streak, daily deduped by `lastDailyDate`), and a plain-ASCII Copy result; Block Drop has a ghost piece, Hold (c/C/Shift) with a once-per-lock gate, 3-piece Next previews, wall-kick rotation, soft/hard drop scoring, touch drag/tap gestures, and a persisted high score; 2048 has a 10-step Undo stack (z key), merge-index spawn/merge animations, and 4096+/super tile styles; Minesweeper has Beginner/Intermediate/Expert presets, chord reveal on satisfied numbers, touch long-press flagging (400ms, mouse skipped because right-click flags), lucide Flag/Bomb icons, exploded/wrong-flag loss states, and per-difficulty best times. All animations are gated under `@media (prefers-reduced-motion: no-preference)`.

WARNING: **`/metrics` is a page, not a panel on `/live`.** `MetricsPanel` used to render below the map, which put a second independent poller on a page someone opened to watch a boat and made two screenshots (map and dashboard) that could not be linked separately. `src/pages/Metrics.tsx` is now a thin shell that renders the panel as the whole page; do not re-add it to `LiveMap.tsx`. The panel keeps its own `<h2>` and the page supplies an outline-only `<h1>` (the `Gallery.tsx` pattern), so `src/test/pages/Metrics.test.tsx` asserts one `h1` and a distinct `h2` rather than matching the heading text, which appears twice.

WARNING: **Each metric gets exactly ONE tile in `MetricsPanel`.** `Requests` and `DB queries` once rendered twice -- a headline number AND a sparkline tile -- because the stat row and the trend grid had each been given the same four metrics. The fix made the trend grid the only home for anything with a series, leaving the stat row to hold just the two metrics that have none (`Error rate`, derived from two counters; `Mean latency`, a single running mean). `src/test/components/MetricsPanel.test.tsx` asserts every label appears exactly once, so re-introducing a duplicate fails CI. NOTE: the error rate is deliberately printed to 12 decimal places on the maintainer's request -- it is a joke, not a formatting bug, and "tidying" it to one decimal place is a regression.

### `/documentation` (loader page, not a route)

`public/documentation/index.html` is a static loader that renders the
Cloudflare-hosted docs site (`https://autoboat-docs.pages.dev/`) full-viewport in
an **iframe**, so `https://autoboat.aoe.vt.edu/documentation/` keeps the aoe.vt.edu
URL while the content comes from Cloudflare. It ships as a plain file through
`public/` and is **not** an app route.

WARNING: **Deep links need a real file at each path.** VT S4 is plain S3, which has no directory-index fallback: `/documentation/getting_started/setting_up_dev_environment/` was a hard **404** until stubs existed (verified against production before the fix). `scripts/docs-stubs.mjs` (last step of `bun run build`) copies the loader to `dist/documentation/<path>/index.html` for every entry in `src/lib/docsPaths.json`. The loader derives which page to frame from `window.location.pathname`, so **one** HTML file serves all 63 pages and a deep link lands on the matching docs page rather than the docs home.

WARNING: **`src/lib/docsPaths.json` is generated and committed, not computed at build time.** The pages are Markdown in the *separate* `documentation` repo, which this repo's CI never checks out, so the path list must be shipped. Regenerate after adding, renaming, or deleting a docs page:

```sh
bun run sync-docs-paths   # node scripts/sync-docs-paths.mjs
```

Missing this is silent in one direction: the new page works on `pages.dev` but 404s at the aoe.vt.edu URL. `src/test/lib/docsPlaceholder.test.ts` re-runs the generator and compares when the docs repo happens to be checked out alongside, which catches the drift locally (it is skipped in CI, where only one repo exists).

WARNING: **It must live in `public/`, not in the S4 repo.** `scripts/deploy.sh` step 7 runs `git rm -rf .` on the `aoe_sites` worktree and copies `dist/` in, so anything hand-committed on the VT side is deleted on the next website deploy. Vite copies `public/` verbatim into `dist/`, which is the only place a page survives.

WARNING: **Never add `/documentation` to `src/lib/seoRoutes.json`.** `scripts/spa-fallback.mjs` copies `dist/index.html` over `dist/<route>/index.html` for every route in that JSON, which would overwrite this page with the React SPA shell. `src/test/lib/docsPlaceholder.test.ts` asserts this, along with a cross-repo check that the loader's docs origin matches `PAGES_PROJECT` in the docs repo's `.github/workflows/deploy-docs.yml`.

WARNING: **Framing is granted by the docs repo, not this one.** `documentation/docs/_headers` sets `Content-Security-Policy: frame-ancestors` for the two site origins. If that file is removed or the origins change, this page goes blank with no error - check the browser console for "Refused to frame". Do not try to fix it with `X-Frame-Options`, which would break the arrangement outright.

The page is `noindex, follow` with a canonical pointing at the corresponding pages.dev URL (rewritten per path at runtime), so it does not compete with the real docs in search.



`/calendar` reads Discord guild scheduled events via a Cloudflare Worker in `worker/` (see `discord-events.instructions.md` for the backend and `calendar.instructions.md` for the page UI). The Worker also serves the same events as a subscribable iCalendar feed at `GET /calendar.ics`, surfaced by the page's **Subscribe** control (`src/components/CalendarSubscribe.tsx`).

`/gallery` merges two sources: the curated photos in `src/lib/galleryImages.ts` (shipped with the build, also shown on Meet the Team) and every image in a **Google Drive folder**, fetched at runtime from the Worker's `GET /gallery`. Officers upload from the page itself with the **Add photos** control (`src/components/GalleryUpload.tsx`), which reuses the calendar's Discord session -- there is no second login system. WARNING: **"Remove from gallery" HIDES a photo, it does not delete it.** The lightbox button flips a flag; the Drive file and the R2 mirror are untouched, and the photo can be restored from the officer panel. That is the whole point -- removing the wrong photo has to be undoable, and the Worker cannot recover a file deleted from Drive. WARNING: **The hidden set lives on its own KV key, not only in the manifest**, because the manifest is rebuilt from Drive on every sync and a flag kept only there would be erased. See `gallery.instructions.md`. Officers can also **reorder** the gallery directly on the grid; the order is likewise a separate KV key (`gallery:order:v1`), and `sortEntriesByOrder` appends any photo the saved order does not name so a new upload lands at the end rather than displacing an arranged one. WARNING: **A signed-in officer reorders directly on the grid** (mouse HTML5 drag, a touch/pen Pointer Events `.gallery-tile__handle` with `touch-action: none`, and sibling Move earlier / Move later buttons using `aria-disabled` plus an `aria-live="polite"` status announcement), and that is the only reorder UI -- the panel's duplicate drag list was removed. **Every tile is reorderable, curated ones included**, and the saved order is a list of tile keys (`drive:<id>` / `site:<src>`), not Drive ids -- an id-only sequence cannot describe the curated half of the grid, which is exactly what made some photos un-reorderable. The click that follows a drag is suppressed by a timestamp, not a state flag, because `dragEnd` clears the state before the click runs. Receiving a `401` `ManageError` in `reorderTo` (`Gallery.tsx`) or `RemovedPhotos.restore` (`GalleryUpload.tsx`) calls `clearSession()`. Uploads are **converted to WebP in the browser** (`src/lib/imageConvert.ts`) before being sent, so Drive and R2 both hold WebP; the Worker has no image encoder, and conversion failure always falls back to the original file rather than blocking the upload. WARNING: **Drive is the source of truth but is never served to the browser.** Its download URLs are rate-limited and rotate, so the Worker mirrors the bytes into **R2** and the page loads them from `GET /gallery/image/{id}`. A cron trigger every 5 minutes reconciles the folder, so dropping a photo into Drive publishes it with no redeploy. WARNING: **A service account has no storage quota**, so the folder must live in a Shared Drive owned by the VT Workspace (`autoboat@vt.edu`) -- a personal `@gmail.com` account cannot create one, and an upload into My Drive fails with a quota error. WARNING: **A failed Drive fetch degrades to the curated photos plus a note, never an error page**; the curated set is a complete gallery on its own. See `gallery.instructions.md`.

WARNING: **A gallery photo has TWO URLs on different hosts, and only the PAGE one is on the site domain.** `https://autoboat.aoe.vt.edu/gallery/<photoId>` is the shareable page (`/gallery/:photoId`, built by `galleryPermalinkUrl` and surfaced by the lightbox's Copy link control, which is on EVERY photo); the `<img src>` is still `<worker>/gallery/image/<driveId>`. That split is forced: `autoboat.aoe.vt.edu` is plain S3 behind VT's DNS, so no Worker route exists in front of it. Serving bytes from the site domain would need VT to front the domain with Cloudflare, an S3 redirect rule, or copying photos into the build (which undoes Drive-as-source-of-truth). Do not "fix" `galleryImageUrl` - `VITE_GALLERY_IMAGE_BASE` (wired in `vite.config.ts`, empty today) moves the bytes with an env var if that infra change ever lands. WARNING: every tile carries a `photoId` - a Drive id, or a `site-<subteam>-<name>` slug from `curatedPhotoId` in DOM-free `src/lib/galleryPhoto.ts` (re-exported by `galleryView.ts`) for a build-time photo - which is what lets curated photos be linked too. Renaming a file in `galleryImages.ts` therefore breaks its pasted links. NOTE: In `worker/src/routes/gallery.ts`, `GET /gallery/:photoId` serves HTTP 200 per-photo Open Graph HTML tags (fetching `${SITE_ORIGIN}/404.html` with an `X-Autoboat-Worker: 1` loop guard or falling back to standalone HTML5; `404` when missing) and `GET /gallery/image/:fileId` proxies curated `site-` images from `SITE_ORIGIN`; on raw S3 alone, `/gallery/<id>` still returns HTTP 404 with `index.html`. WARNING: `closePhoto` must NOT test `window.history.length` - it counts the whole browser session, so a permalink opened in a fresh tab would `navigate(-1)` off the site entirely; it checks react-router's `location.key !== "default"` instead. See `gallery.instructions.md`.

Users can narrow the calendar to specific **subteams** with the **Filter** control (`src/components/CalendarFilter.tsx`), which reads `src/lib/eventChannels.ts`. Events are grouped by the Discord voice channel they were scheduled in (the `channelId` the Worker already ships). WARNING: **The filter narrows subteam events only.** General member events are always visible, and officer events are always visible on the page that reaches them -- their visibility is the audience filter's job, not the picker's. WARNING: **The selection type is `null | ReadonlySet<string>`; `null` means "all subteams" and an empty set means "none".** Do not collapse them -- with one subteam present, that would make it impossible to uncheck (the empty set would read back as "all"). The same selection is carried into the feed URL as `?channels=`, which the Worker filters on; `workerChannelIds()` adds the always-visible channels so a subscription cannot silently drop general member events. WARNING: **There is deliberately no per-group event count.** A payload record count reads "1" for a recurring weekly meeting (one Discord record, many calendar entries), and an occurrence count would have to track the visible month and run recurrence expansion to render a checkbox list. Don't add the badges back.

Events are **color-coded by subteam**: grid chips, mobile day dots, and the filter panel's row swatches all carry a shared `subteam--<slug>` class. The chain is `SUBTEAM_CHANNELS[].slug` (in `eventChannels.ts`) -> `subteamSlugFor()` -> the `subteam--<slug>` class in `app.css`, which sets ONE variable (`--subteam-color`) that every colored part of a chip reads (left border, background fill, hover fill). WARNING: **`subteam--<slug>` is deliberately a standalone class, not a `calendar-event--<slug>` modifier** -- day dots and swatches are not `.calendar-event` elements, and a shared class is what keeps the three surfaces from disagreeing about a subteam's color. `--subteam-default` is the base brand maroon, so general member, officer, and channel-less events look exactly as they did before. WARNING: **The chip fill is a tint of the subteam hue, so the hue cannot also be the time text** -- at 44% light / 34% dark the raw hue measures 2.26-3.57:1 there. The time text is `color-mix(... 33%, var(--color-fontcolor))`, and all six chips clear WCAG AA at rest and on hover in both themes. WARNING: **A new subteam needs THREE things: a `slug` in `SUBTEAM_CHANNELS`, a `--subteam-<slug>` token in BOTH the `:root` and `.dark` blocks of `app.css`, and a `subteam--<slug>` rule** -- a slug with no token falls back to maroon silently. See `calendar.instructions.md` "Subteam colors".

WARNING: **A recurring event's `scheduled_start_time` ROLLS FORWARD and must never be the RRULE's `dtstart`.** Discord advances it to the next occurrence, so expanding from it generates only future meetings -- which is why past meetings disappeared even though the archive held them. `recurrence_rule.start` keeps the original anchor; `resolveSeriesStart` in `events.ts` takes the earliest of the two and ships it as `seriesStart`, and both `expandRecurrences` and `ics.ts` anchor on it. The `.ics` `DTEND` still measures duration from the event's own start/end pair. See `discord-events.instructions.md`.

WARNING: **The site's edge 403s any URL over 274 characters**, and the OAuth callback is one. The signed `state` is deliberately compact (single-letter keys, an allowlist INDEX instead of the path string) to leave room for `?code=` and `&iss=`. A verbose state made every login land on an Apache "403 Forbidden" before the SPA could run. `redirectUriFitsCallbackLimit` refuses an over-long `OAUTH_REDIRECT_URI` up front. See `discord-events.instructions.md`.

WARNING: **Past events only stay on the calendar because the Worker archives them, not because anything filters them.** Discord's scheduled-events endpoint returns only `SCHEDULED`/`ACTIVE` events -- `COMPLETED` and `CANCELED` are terminal, so an event leaves the API the moment it ends. The KV value is therefore an archive (`{ fetchedAt, events }`) and each refresh merges the fresh events over the stored ones. **Retention is unbounded: every event the Worker has seen is kept**, which is what makes past events work; `RETENTION_DAYS` is an opt-in escape hatch for age-based pruning, not the default. WARNING: **Deleting an event removes it**, which is the one exception to keep-everything: the list endpoint cannot distinguish a deletion from a completion, but the guild audit log can, so the Worker reads `GET /guilds/{id}/audit-logs?action_type=102` on each refresh and drops the ids it names (see `worker/src/audit.ts`). That read is best-effort and adds no KV write -- if it fails or the bot lacks `VIEW_AUDIT_LOG`, the archive keeps everything as before. Nothing client-side filters past events -- `publicEvents()` filters by audience only and `expandRecurrences()` clips only *cancelled* series -- so widening the render window would not recover anything. Freshness lives in `fetchedAt`, not KV's expiry (the key is written with no expiry by default), so the write budget (one write per stale read) is unchanged. See `discord-events.instructions.md`.

WARNING: **The store moved: an officer-only Discord channel is now the AUTHORITY and KV is a cache.** Set by `ARCHIVE_CHANNEL_ID` (production `1577180088313839707`). One message per event in that channel, each with a marker line, a readable YAML block, and a JSON record that is the actual data. The merge rules above are unchanged -- only where the merged result lives. A cron reconciles the channel every 15 minutes, and `GET /archive/health` reports whether the setup is working (making zero Discord API calls by default; passing `?probe=1` runs the live `readArchiveChannel` probe with a 60s per-channel cache). **Three rules, each of which loses history if removed:** (1) never write the channel from a partial read -- a failed page fails the whole read and nothing is written; (2) never treat the channel as authoritative before the `archive:seeded:v1` KV flag is set, which is why an unseeded, wrong, or half-seeded channel is harmless rather than catastrophic; (3) never write the channel while `audienceIsConfigured` is false, because every event normalizes as `public` and the mislabel would be permanent. **YAML is display only, JSON is storage** -- YAML's implicit typing would corrupt the only copy of the history. **There are no tombstones**: deleting an event deletes its message. **Two deletion signals, not one**: the audit log (time-bounded, expires) and an event that vanished BEFORE it started (never expires, since it cannot have completed) -- the second requires two agreeing reads so a truncated response cannot erase a real event, and it runs in the cron over the CHANNEL's events, never on the read path or off the cache. `GET /archive/health` reports `pendingVanished`. `src/test/worker/archiveChannel.routes.test.ts` asserts all three rules and caught a real violation of rule 3 during development. Design rationale and internals: `discord-events.instructions.md` "The archive channel" (why the channel is the authority, rejected alternatives, known-id floor, repair rules, failure behavior); operations: `worker/README.md` "The archive channel". WARNING: A stale or cold cache read also reconciles the channel, not just the cron; the known-id floor stops a blind read from re-posting the archive, and a recreated or re-pointed `ARCHIVE_CHANNEL_ID` is treated as unseeded until re-seeded.

`/calendar/officers` is the same calendar pointed at the Worker's `/officers/events` route, which includes officer-only events the public feed hides. WARNING: **It is unlisted but NOT access-controlled** - the URL is unguessable, not protected. It is deliberately absent from `NAV_LINKS`, from `OtherPages.tsx` `FEATURE_PAGES`, and from the README routes table, because all of those are public surfaces. It requires only the `App.tsx` + `seoRoutes.json` registrations (the SPA fallback follows from the JSON; it skips the README and `FEATURE_PAGES` halves of the four-place ritual). Audience gating lives in `worker/src/audience.ts`; verify the real configuration with `curl <worker-url>/audiences`.

WARNING: **Only officers can create or delete events from the website.** The `Add event` control (`src/components/EventCreator.tsx`) renders a Discord OAuth2 sign-in for everyone; the Worker rejects anyone without `MANAGE_EVENTS` in the team guild. Deletion is the `Delete event` button in the event modal (`src/components/EventModal.tsx`), rendered only when a session exists and gated behind a confirmation click. WARNING: **`CREATE_EVENTS` is deliberately NOT accepted** -- ordinary members hold it, so honoring that bit would let anyone in the server publish events, including into the officer channel. The gate is `worker/src/permissions.ts` and it is load-bearing: events are created and deleted with the BOT's token (which holds `MANAGE_EVENTS`), so Discord itself will not stop an unauthorized caller. WARNING: **Deletion reuses the `canCreateEvents` claim rather than adding a `canDeleteEvents` flag** -- "may manage the calendar" is one decision, and two flags would drift. Sessions are **bearer tokens in `localStorage`, not cookies**, because the site and the Worker are different origins and a Worker-set cookie is third-party (blocked by Safari). Tokens are stateless (zero KV writes per login) and expire after 2 hours; the permission decision is carried in the signed token, so a demotion takes effect within that window. A successful create costs one KV write so the new event is visible immediately; a delete removes the id from the archive in one write. Neither affects the read path's one-write-per-miss invariant. Config: `DISCORD_CLIENT_ID` + `OAUTH_REDIRECT_URI` in `wrangler.jsonc`; `DISCORD_CLIENT_SECRET` and `SESSION_SECRET` as `wrangler secret put`. See `worker/README.md` "Creating events from the website".

WARNING: **A refused sign-in is explained, not just rejected.** The Worker returns a structured `reason` (`not-a-member` or `missing-role`) plus `account` and `guildName`, and `ManageError.remedy` in `src/lib/eventManage.ts` turns it into a sentence naming the Discord account that was refused and the server it should be a member of. The usual cause is a second, personal Discord account, so the `not-a-member` case offers "sign in with a different account" while `missing-role` does not -- a re-login cannot grant a role, and offering it would loop the user. Do not collapse the two reasons back into one message.

WARNING: **Officer events are identified by VOICE CHANNEL ID, not by category** (`OFFICERS_CHANNEL_ID`, default `DEFAULT_OFFICERS_CHANNEL_ID` in `audience.ts`). Every event voice channel - officer, subteam, and general member - lives under ONE shared category, so `parent_id` is identical for all of them and identifies nothing; an earlier version classified by category and was both useless and actively harmful (it would hide every public event while still leaking the officer ones). Classification is `channel_id === OFFICERS_CHANNEL_ID ? "officer" : "public"`, which needs no channel list at all. Exactly one officer channel is expected; everything else is public. A blank `OFFICERS_CHANNEL_ID` is the one fail-**closed** state: the Worker serves nothing and reports `X-Audience-Configured: false`.

WARNING: Two different `/officers` paths exist and they are NOT the same thing: the **page** is `/calendar/officers` (nested under the public `/calendar`), while the **Worker API route** is `<worker-url>/officers/events` / `/officers/calendar.ics`, which is an origin-level path on the Worker itself and is unrelated to site routing. Don't "harmonize" one to match the other.

If you add a route, update **all four**: `src/App.tsx`, `src/lib/seoRoutes.json` (title/description/canonical/sitemap entry), the README routes table, and - if the page is a non-nav feature page - `FEATURE_PAGES` in `src/pages/OtherPages.tsx` so the hub advertises it. WARNING: `scripts/spa-fallback.mjs` derives its route list from `src/lib/seoRoutes.json`, so it no longer needs hand-editing - but it still cannot verify that `App.tsx` agrees, and a route missing from the JSON gets no SPA fallback and no per-route metadata. `src/test/lib/seo.test.ts` cross-checks the JSON against `App.tsx`'s `<Route>` elements and fails if they drift; keep that test passing rather than trusting the two files by eye.

WARNING: **A param route needs `"param": "<name>"` and `indexable: false`, and all three build scripts must keep filtering it out.** `/gallery/:photoId` is the live example. It has metadata (so a shared photo link is not titled with the home page's title) but no build file, no sitemap entry, and no prerendered HTML - one route cannot be prerendered into an unbounded family of URLs. `spa-fallback.mjs` would otherwise create `dist/gallery/:photoId/`, `prerender-meta.mjs` would write into it, and `generate-sitemap.mjs` would advertise a URL containing `:photoId`. Each script carries its own `isParamRoute` check because they run in node and cannot import `seo.ts`; `seo.ts` additionally throws at load time if a param route is marked `indexable`.

Don't add a feature page to `NAV_LINKS` unless you've checked the horizontal width budget. The nav row is a single non-wrapping flex line, so its width is fixed at any given viewport; if the row's natural width exceeds the space left for the middle grid column, the overflow pushes the theme toggle off the right edge of the screen (the row cannot shrink, and the grid column will not shrink below its content). The `max-[1099px]:` / `max-[999px]:` / `max-[799px]:` / `max-[599px]:` / `max-[499px]:` step-downs in `Header.tsx` are what keep it fitting; below 500px the whole row falls back to the hamburger dropdown (`@media (max-width: 499px)` in `app.css`).

WARNING: Two traps when tuning those tiers:

1. **Tailwind v4's `max-[Npx]:` is exclusive** - it compiles to `@media (width < Npx)`, not `<=`. A tier labelled `max-[799px]` stops applying at exactly 799px. So a gap at the 799-> 800 boundary is real; verify at both N-1 and N.
2. **Every tier that sets a property must keep setting it, or the value leaks from the tier below.** Dropping `text-sm` from the `max-[799px]` tier while keeping it on `max-[599px]` meant 600-799px inherited the 20px base font and the nav overflowed again. When you widen a tier's range, re-check that each property it previously set is still set.

Measure with the actual nodes rather than reasoning about it: compare `.nav__links`'s natural width against the space available (viewport - nav padding - brand column - actions column) and assert `.nav__actions` sits fully inside the viewport. Five links fit comfortably; six was already at the edge.

## Navigation constants

- **`NAV_LINKS`** (`src/components/Header.tsx`): `[{ to, label, end? }]` - the top nav. Order matters (rendered left-to-right).
- **`FOOTER_LINKS`** (`src/components/Footer.tsx`): `[{ href, label, external, icon }]` - footer social/external links (giving URL and email come from `src/lib/team.ts`). Each link renders an icon + a visible `<span>{label}</span>`; external links additionally get `target="_blank"` `rel="noopener noreferrer"` + an sr-only "(opens in a new tab)" span. Internal links (e.g. `mailto:`) open in the same tab. Tests query with `getByText(label)` (visible label text).

## On-demand instructions

Detailed, topic-specific guidance lives in `.github/instructions/*.instructions.md` files. Copilot auto-loads these when you edit files matching their `applyTo` patterns (and they can also be discovered on-demand via their `description`). This keeps `AGENTS.md` lean and avoids loading detailed reference material into context when it's not relevant.

| File | Applies to | Covers |
| --- | --- | --- |
| `workflow.instructions.md` | `src/**`, `scripts/**`, `.github/**`, `AGENTS.md`, `README.md`, `package.json` | Default workflow for routine feature work and bug fixes: inspect first, reproduce or confirm behavior, add focused tests when practical, implement the smallest consistent change, and verify before declaring success |
| `telemetry.instructions.md` | `src/lib/telemetry.ts` | Typed REST client API, wire format (BoatStatus/Sailboat/Motorboat payloads), GPS sentinel, `BoatWithPosition` type, `useBoatHistory` hook |
| `live-map.instructions.md` | `src/pages/LiveMap.tsx`, `src/components/Boat*.tsx`, `src/components/Waypoints.tsx`, `src/components/TrendPlot.tsx`, `src/hooks/useBoatHistory.ts` | Polling, in-flight cancellation, visibility-aware polling, boat selection, `CenterOnFirstData`/`RecenterOnTrigger`/`ScaleControl`, MapTiler tiles, `BoatMarker` rotationAngle imperative-update gotcha |
| `css.instructions.md` | `src/app.css`, `src/components/BoatDetails.tsx`, `src/pages/Fleet.tsx` | Tailwind v4 layer cascade, utilities-beats-components gotcha, `!important` layer reversal, shorthand syntax, `app.css` file structure, `transform: scale()` footgun, hash-link navigation |
| `components.instructions.md` | `src/components/{Card,Gallery,ImageModal,Hyperlink,PageCards}.tsx`, `src/components/games/**`, `src/hooks/useDialogFocusTrap.ts`, `src/pages/**` | `Card`, `Gallery`, `ImageModal` (focus trap/scroll lock), `Hyperlink` (with `UrlString`), `Fleet` status/hotspots, page component pattern, React 19 `fetchPriority` |
| `vt-colors.instructions.md` | `src/lib/vtColors.ts`, `src/app.css`, `src/hooks/useTheme.ts` | VT brand palette, shading-vs-tinting rules, Impact Orange, WCAG AA, theme tokens, `useTheme` + `colorScheme` sync, `:where(.dark)` button specificity, FOUC prevention |
| `testing.instructions.md` | `src/test/**`, `jest.config.js` | Jest config, `moduleNameMapper`, react-leaflet mock architecture, `setup.ts` polyfills, `runTests` tool gotcha, `MemoryRouter` wrapping |
| `deploy.instructions.md` | `scripts/**`, `.github/**` | `deploy.sh`, `spa-fallback.mjs`, `docs-stubs.mjs` + `sync-docs-paths.mjs` (the `/documentation` deep-link stubs), `bump-cicd.sh` (vendor-update), `build.yml`, vendored `external/cicd/` model, git workflow |
| `calendar.instructions.md` | `src/pages/Calendar.tsx`, `src/pages/Officers.tsx`, `src/components/CalendarSubscribe.tsx`, `src/components/CalendarFilter.tsx`, `src/components/EventModal.tsx`, `src/components/EventMap.tsx`, `src/components/calendarDropdown.ts`, `src/lib/discord.ts`, `src/lib/eventChannels.ts`, `src/app.css`, `src/test/pages/Calendar.test.tsx`, `src/test/pages/Officers.test.tsx`, `src/test/components/Calendar{,Subscribe,Filter,Modal,Map}.test.tsx`, `src/test/lib/{discord,eventChannels,feedUrls}.test.ts` | Calendar page UI: `buildMonthGrid` + the zero-duration and DST traps, the 700px markup branch, the month-nav header layout (`flex: 1 1 100%`, `justify-content: center`, no `min-width: 0`, `.btn--sm` not `.btn-sm`), the Subscribe and Filter dropdown anchors, the per-subteam event colors + the shared `subteam--<slug>` class, the event modal (the two notions of cancelled, the `:has()` pin nudge), the Nominatim-geocoded map (and why `EventMap.tsx` must import `leaflet.css` itself), `discord.ts` client exports, client-side `expandRecurrences`/`describeRecurrence` (and its `Stop-On` rewording), 4-place route registration, and the calendar test suites |
| `discord-events.instructions.md` | `worker/**`, `src/test/worker/**`, `src/components/EventCreator.tsx`, `src/lib/eventManage.ts`, `src/test/components/EventCreator.test.tsx` | Discord Worker backend: architecture + the routes, the Discord archive channel as the authoritative store (message format, seeded flag, the three safety rules, cron reconcile, `/archive/health`, no tombstones), KV as a cache, CORS origin echo, the write budget (one write per miss, TTL >= 180, plus the archive cron's ~192/day), audience gating (officer channel -> officer/public, fail-open), the `/calendar.ics` + `/officers/*` feeds, the `?channels=` query half, Discord's recurrence_rule object -> RRULE conversion, the in-description cancellation convention, the in-description Stop-On series end (Discord rejects a recurrence end), `wrangler.jsonc` vars + secrets, officer event creation/deletion over OAuth (`EventCreator` + `eventManage`), and the worker test suites |
| `gallery.instructions.md` | `worker/src/{googleAuth,drive,gallery,gallerySync,galleryUpload}.ts`, `worker/src/routes/gallery.ts`, `src/lib/{galleryClient,galleryPhoto,galleryView,loginRedirect}.ts`, `src/components/{GalleryUpload,ImageModal}.tsx`, `src/pages/Gallery.tsx`, `worker/wrangler.jsonc`, gallery test suites | Gallery: Drive as source of truth + R2 as delivery mirror, why a service account needs a Shared Drive (no storage quota), the Web-Crypto JWT auth, the three-way reconciliation and its batch limits, HEIC rejection, hide/restore (hiding never deletes), touch/pointer/keyboard grid reordering, `/gallery/:photoId` OG HTML & curated proxy, the two registered OAuth redirect URIs and the return-path allowlist, and the gallery test suites |

When adding a new instruction file, add a row to this table so it's discoverable.

**`applyTo` must be a comma-separated string, not an array.** VS Code Copilot rejects the YAML array form (`applyTo: ["a", "b"]`) with "The 'applyTo' attribute must be a string." Use `applyTo: "src/components/**, src/pages/**"` (single string, comma-separated) or `applyTo: "**/*.ts"` (single pattern). The reference docs show both forms as valid; the validator is stricter - trust the validator.

### Cross-repo contracts

- **Telemetry API**: `src/lib/telemetry.ts` is a REST client for the `autoboat-vt/telemetry_server` Flask app. The server's AGENTS.md is the source of truth for the route surface (§5), the `boat_status_mapping` ctypes fast-update binary format (§3.4), the `json.loads(request.json)` double-JSON encoding (§5), and the route error-code ladder (§3.12). Wire-format changes on either side require a coordinated update to both repos and to the boat firmware.
- **Enum sync**: `DiagnosticMessageIntensity` (1=INFO, 2=WARNING, 3=ERROR) is defined on the server and consumed here as a plain int. If the server changes the int mapping, this repo's display logic must follow.

## Critical Conventions & Gotchas

### Biome config discovery

Biome walks UP the directory tree looking for `biome.json`/`biome.jsonc`. A parent directory (`../autoboat_vt/biome.jsonc`) gets picked up instead of the local config if you don't pass `--config-path` explicitly. **All biome scripts in `package.json` already pass `--config-path=./biome.json`** - keep it that way. Never run bare `biome lint` / `biome check` without the flag.

The VS Code Biome extension has the same discovery problem. `.vscode/settings.json` (committed - see `.vscode` convention below) sets `"biome.configurationPath": "./biome.json"` so the extension uses the local config too. Don't delete that setting.

### Tailwind CSS v4 layer cascade (summary)

Tailwind v4's layer order is `theme, base, utilities`; `@layer components` in `src/app.css` comes BEFORE `utilities`. Normal utility declarations always beat `@layer components` regardless of specificity - use `!important` on overrides. Full details (shorthand syntax, `!important` reversal, `biome-ignore` placement, `app.css` structure, `transform: scale()` footgun, hash-link navigation) are in `css.instructions.md`, loaded when editing `src/app.css`.

### TypeScript config (`tsconfig.json`)

- `"target": "ES2023"`, `"module": "ESNext"`, `"moduleResolution": "bundler"` - modern ESM, bundler-resolved imports.
- `"strict": true` plus `noUncheckedIndexedAccess`, `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch` - strictest practical settings.
- `"noEmit": true` - TypeScript is editor/typecheck-only; Vite/SWC handles emission.
- `"types": []` - no `@types/*` auto-inclusion; types are imported explicitly per-file.
- `"jsx": "react-jsx"` - automatic runtime (no `import React`).
- `"isolatedModules": true` + `"moduleDetection": "force"` - every file is a module; required for SWC/Vite per-file transpilation.
- `"include": ["src", "vite.config.ts"]` - `external/`, `scripts/`, `public/` are NOT typechecked.
- `"exclude": ["src/test/worker"]` - the Worker tests import `worker/src/*`, which needs `@cloudflare/workers-types` (loaded only by `worker/tsconfig.json`). The exclusion keeps `tsc --noEmit` on this config green while the Worker gets its own typecheck (`cd worker && tsc --noEmit`). NOTE: that means `src/test/worker` is typechecked by neither config; the Worker suite relies on Jest's SWC transform (which does not typecheck) plus the shared modules being covered from `worker/src`.

### Biome config (`biome.json`)

- `"root": true` - but this alone does NOT prevent parent-config discovery (see `biome_config_discovery` gotcha). All `package.json` scripts pass `--config-path=./biome.json` explicitly.
- `files.includes`: first entry `**`, then `!`-negations for `dist`, `node_modules`, `coverage`, `public`, `external`, `**/*.sh`, `**/*.svg`, `package-lock.json`, `bun.lock`. (`external/` is excluded because it's a vendored copy of an upstream repo - its files are YAML S4 templates, not autoboat source.)
- Formatter: 4-space indent, 120-char line width, LF line endings.
- JS formatter: double quotes, semicolons always, trailing commas all, arrow parens always, JSX double quotes.
- CSS parser: `tailwindDirectives: true` (recognizes `@apply`, `@theme`, etc.).
- Linter: `preset: "recommended"` (no custom rules).

### Vite config notes

- Dev server runs on port 3000 with `open: true`.
- Plugins: `@vitejs/plugin-react` + `@tailwindcss/vite` (Tailwind v4 CSS-first, no `tailwind.config.js`).
- `define` maps `globalThis.__VITE_TELEMETRY_URL__` from `process.env.VITE_TELEMETRY_URL` at build time. Source reads `globalThis`, not `import.meta.env`, so Jest can polyfill it - `import.meta` is syntax (can't be polyfilled in Jest's CJS runtime). `telemetry.ts` declares `global var __VITE_TELEMETRY_URL__: string | undefined`.
- No `tsc` in the Vite build -- TypeScript errors won't fail `bun run build` directly, though CI (`build.yml`) runs `bun run check`, `tsc --noEmit`, worker `check` + `tsc --noEmit`, `bun run test`, and `bun run build`.
- `scripts/spa-fallback.mjs` runs as a post-build step (see `package.json` `build` script) to copy `dist/index.html` to each route path for S3 SPA routing.
- **Routes are code-split** (`src/App.tsx`): every page except `Home` is `lazy()` + a single `<Suspense>` around `<Routes>`. WARNING: **Keep `Home` eager.** It is both the landing page and the `*` fallback, so splitting it adds a round trip before the first paint and the prerendered HTML already carries its content. Before the split the app shipped one 546 kB chunk (Leaflet + calendar + event UI on every page); first load is now ~324 kB raw / ~95 kB gzip. The largest remaining chunk is `index` (~248 kB, React + router) plus `TileLayer` (~153 kB, Leaflet, only pulled in by `/live`).
- WARNING: **`src/test/lib/seo.test.ts` regex-parses route paths out of `src/App.tsx`** to check them against `src/lib/seoRoutes.json`. It cannot tell prose from JSX, so a literal path attribute in a comment becomes a phantom route and the sync test fails. Keep each `<Route>` on one line with `path` first, and never write an example route in a comment there.

### Modals, theme sync, and skip link

- **Skip-to-main-content link** (`src/App.tsx`, `src/app.css`): `App.tsx` renders `<a href="#main-content" className="skip-link">Skip to main content</a>` before `<Header />` and `<main id="main-content" tabIndex={-1}>` (`main:focus { outline: none; }` in `@layer base`).
- **Modal focus trapping and scroll lock** (`src/hooks/useDialogFocusTrap.ts`): traps `Tab`/`Shift+Tab` within visible, enabled descendants of `containerRef` (recovering focus back inside the container if `document.activeElement` leaves it), calls `onEscape` (stored in a ref so inline callbacks do not rerun setup), locks `document.body.style.overflow = "hidden"`, and saves/restores `document.activeElement` and body overflow on deactivate/unmount. Dialogs with two-phase `mounted` transitions (`ImageModal`, `EventModal`, `VesselImageModal` in `Fleet.tsx`) must gate `active` on the open-and-mounted state (`Boolean(src) && mounted`, `Boolean(occurrence) && mounted`, `mounted && !closing`) so focus and scroll lock release when closing starts.
- **Theme `colorScheme` sync** (`src/hooks/useTheme.ts`): `index.html`'s inline FOUC script sets `document.documentElement.style.colorScheme` inline, which overrides CSS rules. `useTheme` must set `root.style.colorScheme = theme` alongside toggling `.dark`, or native form controls and scrollbars remain stuck in the initial page-load scheme after toggling.

### File naming & import conventions

- Components are `PascalCase.tsx` (e.g., `BoatMarker.tsx`, `ImageModal.tsx`). Pages match their route name: `OurTeam.tsx`, `LiveMap.tsx`.
- Non-component modules are `camelCase.ts` (e.g., `telemetry.ts`, `vtColors.ts`).
- Hooks are `use<Thing>.ts` in `src/hooks/`.
- Tests mirror the source path under `src/test/`: `src/components/Footer.tsx` -> `src/test/components/Footer.test.tsx`.
- Import paths: use relative imports (`./components/Header`), not path aliases. Test imports from `src/test/components/` need two levels up (`../../components/`).
- CSS is imported once in `src/main.tsx` (`import "./app.css"`). Don't add per-component CSS files - put component styles in `@layer components` in `src/app.css`.

### Environment variables & secrets

- `VITE_TELEMETRY_URL` - base URL for the live-boat telemetry API, wired through `vite.config.ts` `define` -> `globalThis.__VITE_TELEMETRY_URL__`. Empty string if unset (falls back to default URL in `src/lib/telemetry.ts`).
- `VITE_EVENTS_URL` - base URL for the Discord events Cloudflare Worker (`globalThis.__VITE_EVENTS_URL__`). Falls back to the placeholder in `src/lib/discord.ts` if unset.
- `VITE_METRICS_URL` - base URL of the Worker serving reduced telemetry metrics (`globalThis.__VITE_METRICS_URL__`, read in `src/lib/metricsClient.ts`).
- `VITE_GALLERY_IMAGE_BASE` - optional base URL override for `/gallery` image bytes (`globalThis.__VITE_GALLERY_IMAGE_BASE__`, read in `src/lib/galleryClient.ts`). Empty by default.
- `.env`, `.env.local`, `.env.*.local` are gitignored. Don't commit real env files.
- `.vscode/` policy: `.gitignore` has `.vscode/*` then `!.vscode/settings.json` -- everything in `.vscode/` is ignored EXCEPT `settings.json`, which is committed so the Biome config-discovery fix (`biome.configurationPath`) is shared with the team. Don't commit personal files like `extensions.json`, `launch.json`, or `tasks.json` -- add a new `!.vscode/<file>` negation only if a setting is genuinely project-shared.
- **`chat.tools.terminal.autoApprove` in `.vscode/settings.json` pre-approves the local toolchain** (`npx jest`, `npx tsc`, `bun run test|check|lint|format|build|dev`, plus `grep`/`sed`/`tail`/`head`) so agent runs do not prompt on every command. WARNING: **Keys are either a literal command (`"grep"`) or a DELIMITED regex (`"/^npx jest(\\s|$)/"`)** -- a bare string like `"npx *"` is a literal and matches nothing. WARNING: **auto-approve splits compound commands (`&&`, `;`, `|`) and matches each segment independently**, so this really is a security boundary: it is what lets `git push` and `npx wrangler deploy` stay unprompted only because they are NOT listed. `node`/`python3` are broad (arbitrary code execution) and exist only for `node -e` probes; drop them first if auditing. `enableAutoApprove` already defaults `true`, so an empty allowlist still prompts for anything not in VS Code's built-in read-only defaults.
- The deploy script uses cached VT GitLab SSH credentials -- it does not read a token from env. `scripts/bump-cicd.sh` (manual upstream sync of `external/cicd/`) also uses locally-cached VT GitLab creds -- anonymous HTTPS fetch of `code.vt.edu` returns 403. There is no automated CI workflow for syncing `external/cicd/` (the old `submodule-update.yml` was removed when the submodule was converted to vendored files).
- MapTiler API key lives in `src/lib/mapTiles.ts` (read-only map tiles, shared by `LiveMap.tsx` and `EventMap.tsx`). If you move it to an env var, use the `VITE_` prefix and wire through `vite.config.ts` `define`.

### Image & asset conventions

- Site images live in `public/images/` organized by page: `a_front_image/`, `fleet/` (the three vessel photos: `ducky.webp`, `theseus.webp`, `lumpy.webp`), `our_team_images/` (with subdirs per subteam with photos: `electronics/`, `mechanical/`, `software/`), `sponsors/` (sponsor logos, referenced from the `SPONSORS` array in `src/pages/Sponsors.tsx`), plus the home hero at `images/hero.webp`. WARNING: **`public/images/gallery/` no longer exists.** The general team photos moved to the team's Google Drive folder and are served at runtime, so `GALLERY_PHOTOS` was removed from `src/lib/galleryImages.ts`. Don't recreate the folder -- a photo added there ships with the build and needs a redeploy, which is exactly what Drive replaced.
- WARNING: Sponsor logos render on a band that is hard-coded `bg-white` in both themes (sponsor marks are designed for light backgrounds), so a logo with a white or very light wordmark will be invisible. Check new logos against white. SVG is fine -- the `webp-convert` CI job only matches `.png`/`.jpg`/`.jpeg` under `public/images/`.
- Reference images from components/pages as absolute paths from `public/` (e.g., `/images/fleet/ducky.webp`). Vite serves `public/` at the root.
- `BoatMarker` uses `/images/boat-icon.webp` (50px square, centered anchor) - keep this asset in `public/images/`.
- Lazy-load gallery and below-the-fold images (`loading="lazy"`) - they shift layout, which is why the hash-link scroll effect re-scrolls on a decay schedule.
- `public/_redirects` is for Netlify/Cloudflare Pages hosts only. On raw S3 it's ignored - SPA routing is handled by `scripts/spa-fallback.mjs` instead.
- `public/robots.txt` is a real, deployed file (Vite copies `public/` into `dist/`). It allows crawling (`User-agent: *`) and points to `Sitemap: https://autoboat.aoe.vt.edu/sitemap.xml` (`Disallow: /images/` was removed so all `/images/` assets are indexable).
- `sitemap.xml` is NOT in `public/` - it is generated at build time into `dist/` by `scripts/generate-sitemap.mjs`. The old hand-written root-level `robots.txt` / `sitemap.xml` were never deployed (Vite only reads `public/`) and were deleted; don't recreate either at the repo root.
- `public/googleeba451f5e3aecfef.html` is the Google Search Console verification file - don't modify without checking Search Console ownership.

### SEO

Route metadata lives in **one** JSON file, `src/lib/seoRoutes.json` (`siteUrl`, `siteName`, `ogImagePath`, and a `routes` array of `{ path, title, description, changefreq, priority, indexable }`). It has **three** consumers, deliberately:

| Consumer | When | What it does |
| --- | --- | --- |
| `src/hooks/usePageMeta.ts` | runtime (called from `App.tsx`) | upserts `<title>`, description, canonical, `robots`, and OG/Twitter tags per route |
| `scripts/prerender-meta.mjs` | build | rewrites the same tags in each built `index.html` for non-JS crawlers |
| `scripts/generate-sitemap.mjs` | build | writes `dist/sitemap.xml` |

Why three: this is a client-rendered SPA, so every route used to ship an identical `<head>`. Google executes JS and saw the runtime tags, but link-preview bots, social crawlers, and plain `curl` all read the raw HTML and saw the home page's title on every URL.

WARNING: `scripts/spa-fallback.mjs` also derives its route list from this JSON, so adding a route there updates the SPA fallback, the sitemap, and the metadata together. But **`src/App.tsx` is checked by nothing at build time** - `src/test/lib/seo.test.ts` cross-checks the two and is the only thing that catches drift.

WARNING: `indexable` drives BOTH the sitemap listing and the `robots` meta tag, so a route cannot be advertised in the sitemap while asking not to be indexed. `/calendar/officers` is `false` (unlisted, but reachable by URL). JSON is untyped, so a missing/typo'd key would read as falsy and silently de-index a page - `seo.ts` validates the field at module load and throws instead. Two routes were briefly left on a stale `inSitemap` key because of exactly that.

WARNING: canonical and sitemap URLs for non-root routes carry a **trailing slash** (`/fleet/`). S3 serves each page from `<route>/index.html`, so the bare `/fleet` returns a **302** to `/fleet/` rather than a 301. Since the redirect is temporary, the canonical tag is the only thing that consolidates the two addresses - so it must name the URL that actually returns 200. Verified against production.

NOTE: `usePageMeta.ts` computes runtime canonical and `og:url` links through `canonicalForPathname()` in `src/lib/seo.ts`, which preserves segment case for dynamic param routes (such as case-sensitive `/gallery/:photoId` Drive IDs), lowercases static routes with a trailing slash, and normalizes unmatched `*` fallback paths to `/`.

WARNING: `og:image` must be an **absolute URL in a raster format**. It was a relative `/images/favicon.ico`, which no crawler can resolve or render, so shared links had no preview image. It is now `https://autoboat.aoe.vt.edu/images/hero.webp` (the Home hero image, set by `ogImagePath` in the JSON). WARNING: **This must point at a committed file, not a Drive image.** Crawlers fetch it directly without running JS, so a Worker-served gallery photo would either 404 or expose the gallery endpoint.

`vite.config.ts` has no SEO plugin and `index.html`'s head is the **home-page default**, not the whole story - do not treat its values as authoritative.

### `index.html` metadata

- `<link rel="preconnect">` for `https://fonts.googleapis.com` and `https://fonts.gstatic.com` (`crossorigin`) to warm up the Ubuntu font connection.
- `<meta name="theme-color">` - both light (`#f0eee6`) and dark (`#1f1e1d`) variants via `media="(prefers-color-scheme: ...)"`. Controls the mobile browser UI bar color.
- The `<head>` also carries default canonical/`robots`/OG/Twitter tags and a JSON-LD `@graph` (`Organization` + `WebSite`, including `sameAs` social profiles). Those defaults describe the home page; the build and runtime writers overwrite the per-route ones. Static because they describe the site as a whole.
- WARNING: `scripts/prerender-meta.mjs` **upserts** these tags rather than requiring them, specifically so that reverting or editing `index.html` cannot fail the build with an error pointing at the script instead of the missing tag.
- Favicon: `/images/favicon.ico`.

### Git hooks

- There are **no git hooks** in this repo. The old `.githooks/pre-commit` hook (which blocked content edits under `external/`) was removed when `external/cicd` was converted from a read-only submodule to vendored tracked files -- content edits are now the legitimate update mechanism (via `scripts/bump-cicd.sh`). Branch protection on GitHub (`main`) and the CI `build.yml` workflow (`bun run check`, worker `bun run check` + `tsc --noEmit`, `bun run test`, and `bun run build`) are the enforcement layers.
- `package.json` has no `prepare` script (it previously activated `.githooks/`).

### Dependabot

- `.github/dependabot.yml` runs weekly (Monday). The `github-actions` ecosystem is active and groups all workflow action bumps into one PR (commit prefix `ci:`, labels `dependencies` + `github-actions`). Auto-merge is handled by `.github/workflows/dependabot-automerge.yml` (NOT by `enable-auto-merge: true` in `dependabot.yml` - that key is not in Dependabot's YAML schema and GitHub rejects it with "Property enable-auto-merge is not allowed"). The workflow runs `gh pr merge --auto --squash` on PRs opened by `dependabot[bot]`; the PR merges automatically once the required `build` status check passes. Requires repo-level "Allow auto-merge" enabled and `build` as a required status check on the `main` branch protection rule (required reviews = 0). See deploy.instructions.md "Auto-merge" for setup details.
- The `npm` ecosystem is configured but **disabled** (`open-pull-requests-limit: 0` plus an `ignore: "*"` guard) because all `package.json` deps are pinned to `"latest"` (floating) - Dependabot would try to pin them, fighting the convention. Re-enable by raising the limit if the team moves to pinned versions. Details in `.github/instructions/deploy.instructions.md`.

### CITATION.cff

- `CITATION.cff` (repo root) provides citation metadata for the project (CFF schema 1.2.0). GitHub renders a "Cite this repository" button on the repo page from this file.
- The `date-released` field is kept **dynamic** by `.github/workflows/update-citation-date.yml`, which runs once a month (cron `0 0 1 * *`, 00:00 UTC on the 1st) and via `workflow_dispatch`. If `date-released` is stale (not today's UTC date), the workflow updates it via `sed`, commits as `github-actions[bot]` on a `chore/citation-date-<DATE>` branch, opens a PR, and calls `gh pr merge --auto --squash`. The PR auto-merges once the required `build` status check passes. It no longer runs on every push to `main`, so a stale date persists until the next monthly run (or a manual dispatch). Don't edit `date-released` by hand - the workflow will overwrite it on the next monthly run.
- WARNING: The workflow uses a **PR + auto-merge**, not a direct push to `main`. `main` is branch-protected with `build` as a required status check (strict), so a direct push from `github-actions[bot]` is rejected with `GH006: Protected branch update failed - Required status check "build" is expected.` This is the same pattern as `dependabot-automerge.yml`. Auto-merge requires the same three repo settings (allow auto-merge enabled, `build` as a required check, required reviews = 0) - see "Auto-merge" in `.github/instructions/deploy.instructions.md`.

## Working Style Notes

- **Terminal output exceeds scrollback** in this environment. Redirect long output to `/tmp/*.log` and `read_file` it back rather than reading terminal output directly.
- When making multiple independent edits, batch them for efficiency.
- Prefer reading large file chunks over many small reads.
- Don't pass `...existing code...` markers or omitted-line markers to edit tools - include exact literal text with 3-5 lines of context before and after.
- If a task touches UI, logic, and tests, update all three in the same pass rather than leaving the repo half-finished.
- Use the existing repo scripts (`bun run test`, `bun run check`, `bun run build`) before reporting success; do not rely on assumptions or partial inspection.

## Commit Message Conventions

This repo doesn't enforce conventional commits, but the existing history uses short lowercase prefixes in the imperative mood ("add route", not "added route"):

- `feat: ...` / `fix: ...` - app code
- `css: ...` / `ui: ...` - styling or component changes
- `docs: ...` - README/docs only
- `ci: ...` - GitHub workflow changes
- `chore: ...` - deps, tooling, vendored `external/cicd/` bumps
- `deploy: ...` - `scripts/deploy.sh` or S4/S3 deploy behavior

## Things To Avoid

- Using emojis, decorative unicode (curly quotes, em dashes, arrow glyphs outside of code), or LLM-typical tics (sparkles/rocket/pointing-hand emoji, excessive `**bold**`) in code, comments, commit messages, PR descriptions, or docs. Write plain ASCII. There are no exceptions - see "Writing Style" above.
- Editing files under `external/cicd/` directly without running `scripts/bump-cicd.sh` - that directory is a vendored copy of an upstream repo and is updated by re-running the bump script, not by hand-editing.
- Editing files under `dist/`, `node_modules/`, `coverage/`, or `build/` - these are build outputs.
- Leaving `.github/instructions/*.instructions.md` or `AGENTS.md` stale after a codebase change. Stale instructions mislead every subsequent agent session. Update them in the same PR as the code change, always. Trust source over memory - `read_file` the actual code before editing an instruction file.
- Using `applyTo: ["a", "b"]` array form in any `.instructions.md` frontmatter - VS Code Copilot rejects it; use the comma-separated string form.
- Running bare `biome lint` / `biome check` without `--config-path=./biome.json` - a parent directory's `biome.json`/`biome.jsonc` will be picked up instead. All `package.json` scripts already pass the flag; keep it that way.
- Adding per-component CSS files - component styles go in `@layer components` in `src/app.css` (imported once in `src/main.tsx`).
- Modifying `public/googleeba451f5e3aecfef.html` (the Search Console verification file) without checking Search Console ownership.
- Recreating `robots.txt` or a hand-written `sitemap.xml` at the **repo root** - neither is deployed (Vite only copies `public/`), and the sitemap is generated into `dist/` at build time by `scripts/generate-sitemap.mjs`.
- Hard-coding a page title, description, or canonical URL in a component or a build script. They all come from `src/lib/seoRoutes.json`, which is the single source of truth for the app, the prerendered HTML, and the sitemap.
- Committing `.env`, `.env.local`, or personal `.vscode/` files (only `.vscode/settings.json` is committed, for the shared Biome config-discovery fix). Build outputs `dist/` and `coverage/` are gitignored too - don't `git add` them.
