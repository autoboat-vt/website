---

description: "Use when working on VT brand colors, the vtColors.ts reference module, theme tokens in app.css, dark mode, or choosing colors for new UI. Covers the VT brand palette, shading-vs-tinting rules, Impact Orange for digital text, WCAG AA contrast requirements, and the CSS custom property definitions in app.css."
applyTo: "src/lib/vtColors.ts, src/app.css, src/hooks/useTheme.ts"
---

# VT brand colors (`src/lib/vtColors.ts`)

Reference module for Virginia Tech official brand colors (source: `brand.vt.edu/identity/color.html`). Exports `VT_COLORS` (typed `VtColor` entries with `name`, `hex`, `rgb`, `cssVar`, `cmyk`, `pantone`) and the `VtColor` interface.

- **Primary**: Chicago Maroon (`#861F41`, `--vt-maroon`, PMS 208), Burnt Orange (`#CF4423`, `--vt-orange`), Hokie Stone, Yardline White.
- **Secondary**: Pylon Purple, Boundless Pink, Triumphant Yellow, Sustainable Teal, Vibrant Turquoise, Land Grant Grey, Skipper Smoke, Impact Orange.

## Brand rules

- Logo files must always be Chicago Maroon + Burnt Orange.
- Shading (darkening) of maroon/orange is permitted; **tinting (lightening) is NOT**. For a translucent look, use a multiply treatment instead.
- Hokie Stone, Yardline White, and secondary colors may be shaded OR tinted.
- "Impact Orange" replaces Burnt Orange for digital text - darker with higher contrast for WCAG AA.
- WCAG 2.1 Level AA contrast required (>=4.5:1 normal text, >=3:1 large text/UI).

The CSS custom properties (`--vt-maroon`, etc.) are NOT defined in this file - it's a reference. To use them in CSS, define them in `@theme` or `:root` in `src/app.css`.

# Theme tokens & color system (`src/app.css`)

Theme tokens live in `src/app.css` under `@theme` (light) and `.dark` (dark overrides). The `useTheme` hook toggles `.dark` on `<html>`; an inline script in `index.html` sets it before first paint to prevent FOUC.

**Color tokens** (light defaults; `.dark` overrides):

- `--color-bgcolor` - page background (`#f0eee6` light / `#1f1e1d` dark)
- `--color-fontcolor` - primary text (`#1f1e1d` light / `#f0eee6` dark)
- `--color-hovercolor` - hover text (`#3a3836` light / `#d8d4c8` dark)
- `--color-accent` - aliases `--vt-maroon` (Chicago Maroon `#861f41`)
- `--color-accent-2` - aliases `--vt-burntOrange` (Burnt Orange `#e5751f`)
- `--color-cancelled` - aliases `--vt-impactOrange` (Impact Orange `#ca4f00`). Used for the calendar's cancelled-event treatment (chip, mobile dot, modal notice). Impact Orange is the brand's designated digital-text orange and has the contrast to read on these surfaces; it is deliberately distinct from `--color-accent` so a cancelled meeting never looks like a normal event, and distinct from the muted `--color-hovercolor` grey used by `calendar-event--completed` so the two states are not confusable.

**VT brand vars** (`:root`, do NOT change between light/dark - brand rules permit shading but not tinting of maroon/orange):

- Primary: `--vt-maroon` (`#861f41`), `--vt-burntOrange` (`#e5751f`), `--vt-hokieStone` (`#75787b`), `--vt-white` (`#ffffff`), `--vt-impactOrange` (`#ca4f00` -- use for digital text instead of burnt orange, WCAG AA)
- Secondary (mirrored from `src/lib/vtColors.ts`, added when the games needed them): `--vt-purple` (`#642667`), `--vt-pink` (`#ce0058`), `--vt-yellow` (`#f7ea48`), `--vt-teal` (`#508590`), `--vt-turquoise` (`#2cd5c4`), `--vt-grey` (`#d7d2cb`). WARNING: These were referenced by the game CSS before they were defined, so pieces/tiles silently fell back to `transparent` and showed the empty-cell color. If you use a new `--vt-*` token in CSS, add it here AND to the `:root` block.

**Game tile colors** (Block Drop / 2048 / Word Guess / Minesweeper) are a separate concern: Block Drop deliberately uses the classic Tetris piece palette as literal hex (I cyan, O yellow, T purple, L orange, J blue, S green, Z red) in `.block-drop__cell--1..7`, not the VT tokens -- the fixed per-piece hues are how players read the stack. The other games use the VT tokens: 2048 tiles and Word Guess tiles use the brand palette directly (their tile text is large/bold, where 3:1 is the AA floor, so burnt orange 3.05:1 and teal 4.12:1 pass), and Minesweeper's number colors are theme-aware pairs (shaded values on light, tinted on dark) so every count clears 4.5:1 against the revealed cell in both themes -- retune the pair together, not one side.

**Layout tokens**:

- `--nav-height: 72px` desktop, `64px` mobile (`@media (max-width: 900px)` override on `:root`)

**Font tokens** (single source of truth - to change the site font, edit ONLY the `@import` URL at the top of `app.css` and `--font-app`):

- `--font-app: "Ubuntu"` (loaded via Google Fonts `@import` at the top of `app.css`)
- `--font-sans`, `--font-heading` - both derive from `--font-app`
- `--font-mono: "JetBrains Mono"` (not loaded by default - falls through to system monospace)

For alpha variants of brand colors, use `rgb(from var(--vt-maroon) r g b / a)` (relative color syntax) rather than tinting.

**Dark-mode button & status contrast (`:where(.dark)` specificity)**:

- In `src/app.css`, `:where(.dark) .btn` (`(0,1,0)`) and `:where(.dark) .btn:hover` (`(0,2,0)`) use `:where(.dark)` (zero specificity) so single-class modifiers like `.event-modal__delete`, `.event-modal__danger`, and `.image-modal__action` can override `.btn` colors and borders. Dark-mode overrides for `.event-modal__delete` and `.event-modal__danger` also use `:where(.dark)` (`(0,1,0)`) with `#ee7a20` (pairing `#a84100` in light mode) so `:where(.dark) .btn:hover` (`(0,2,0)`) still wins on hover and flips text to `--color-bgcolor` over `--color-fontcolor`.
- Panel notice/error rules (`.calendar-add__panel .calendar-add__notice` / `__error`, `.gallery-upload__panel .gallery-upload__notice` / `__error`) use `#a84100` (light) / `#ee7a20` (dark) for errors and `#e26d8f` (dark) for notices to meet WCAG 2.1 AA (4.5:1) against panel surfaces while preserving ascending specificity.

## `useTheme` hook (`src/hooks/useTheme.ts`)

Toggles the `.dark` class on `document.documentElement` and syncs `document.documentElement.style.colorScheme = theme`. Setting `root.style.colorScheme` in `useTheme` is required because `index.html`'s inline FOUC script writes `style.colorScheme` inline before first paint, which overrides CSS `:root` / `.dark` `color-scheme` rules; without syncing it on toggle, native `<select>` menus, date/time pickers, and scrollbars stay stuck in the initial page-load scheme. Persists choice in `localStorage` under the key `autoboat-theme` (wrapped in `try/catch` for blocked storage). `getInitialTheme()` checks (in order): the `.dark` class on `<html>`, then `localStorage`, then `matchMedia("(prefers-color-scheme: dark)")`. Returns `{ theme: Theme; toggleTheme: () => void }` where `Theme = "light" | "dark"`. The `.dark` variant is defined as a class strategy in `src/app.css` (`@custom-variant dark (&:where(.dark, .dark *))`), NOT `prefers-color-scheme`.

## FOUC prevention (inline script in `index.html`)

`index.html` contains an inline `<script>` in `<body>` that runs before React mounts. It reads `localStorage["autoboat-theme"]` (falling back to `matchMedia("(prefers-color-scheme: dark)")`, then light) and sets:

- `document.documentElement.style.colorScheme = "dark" | "light"` - so native UI (scrollbars, form controls) matches the theme immediately, before CSS loads.
- The `.dark` class on `<html>` - so the first paint already has the correct theme.

This MUST stay in `index.html` (not a React effect) because React mounts after first paint - moving it to React would cause a flash of light theme on every dark-mode page load. The `useTheme` hook keeps React state in sync with the DOM after hydration.
