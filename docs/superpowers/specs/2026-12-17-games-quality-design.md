# Games Quality Upgrade Design

Date: 2026-12-17
Scope: `/games` hub (`src/pages/Games.tsx`), the four game pages (`src/pages/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx`), the four game components (`src/components/games/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx`), shared game utilities/chrome, and `src/app.css`.

## 1. Intent and Goals

Upgrade all four browser games from minimalist static prototypes to polished, responsive arcade games across two axes:

1. **Feel and visuals**: Smooth reduced-motion-safe tile/clear animations, crisp `lucide-react` icons instead of plain ASCII `"X"`/`"F"` markers, Block Drop ghost-piece preview and tactile block shading, higher-value 2048 tile color ramp and font sizing, accessible per-difficulty Minesweeper layout, consistent game-page navigation back to `/games`, and an optional Web Audio sound effects toggle.
2. **Gameplay depth and replayability**:
   - **Word Guess**: Daily deterministic puzzle mode alongside random practice mode, persisted win/streak stats (deduplicating repeated solves on the same `lastDailyDate`), inline result copy (plain ASCII grid), keyboard layout with `Enter`/`Backspace` flanking the third row, and mid-round restart (`New word` switches cleanly back to Practice if clicked during Daily mode).
   - **Block Drop**: Ghost piece projection, Hold piece (`C`/`Shift` or Hold button, once per lock), 3-piece Next queue, expanded wall-kick rotation table, soft/hard drop scoring, lock-delay grace window on touchdown, touch swipe/tap controls on the board, and persisted high score.
   - **2048**: Multi-step Undo history (up to 10 moves, restoring board/score/won while keeping best score), merge index tracking for spawn/merge animations (preserving backward-compatible `slideLine` / `moveBoard` return objects), 4096+ tile styling, and safe keyboard target filtering.
   - **Minesweeper**: Chord reveal on clicking satisfied numbered cells, touch/pen long-press to flag, Beginner (`9x9`/10), Intermediate (`16x16`/40), and Expert (`16x30`/99) difficulty presets (responsive `--ms-cols` sizing with contained horizontal scroll fallback on narrow screens), distinct exploded-mine and wrong-flag reveal states, and persisted per-difficulty best times.
   - **Games Hub**: Displays saved best scores/streaks/times on the four cards in `/games` and links back to `/other-pages`.

## 2. Non-Goals and Constraints

- **No new npm dependencies**: Use React 19, TypeScript, `lucide-react`, CSS animations in `@layer components` of `src/app.css`, and Web Audio API.
- **Trademark and dataset rules**: Keep descriptive names `Word Guess` and `Block Drop` (never rename to Wordle or Tetris). Do not replace `src/components/games/wordList.ts` (`WORDS`) with external trademarked word lists; keep all words 5 uppercase ASCII letters with no duplicates (`>= 1000` words).
- **Heading and router test invariants**:
  - `src/test/pages/headings.test.tsx` asserts every page file in `src/pages/` literally contains `<h1` and its title text, and renders exactly one `<h1>`.
  - Existing component tests (`src/test/components/games/*.test.tsx`) render `<WordGuess />`, `<BlockDrop />`, `<TwentyFortyEight />`, and `<Minesweeper />` without `<MemoryRouter>`. Therefore `<Link to="/games">` back-navigation must live in a page shell (`GamePageShell`) used by `src/pages/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx`, not inside `src/components/games/*.tsx`.
  - `src/test/pages/Games.test.tsx` asserts card link `href`s, `Open <title>` non-interactive `<span>` CTAs, and zero nested interactive elements inside `<a>`.
- **Backward-compatible default states and pure logic contracts**:
  - `<WordGuess />` defaults to random mode (`randomAnswer()`) so `Math.random` pinning in `wordGuess.test.tsx` passes without breakage; Daily mode is toggled in the toolbar.
  - `stepGravity` in `BlockDrop.tsx` remains pure and locks immediately on `collides(board, lowered)` so existing gravity tests remain valid; lock-delay grace lives in the UI timer loop.
  - `<TwentyFortyEight />` keeps storage key `"autoboat-2048-best"`.
  - `<Minesweeper />` defaults to Beginner (`9x9`, 10 mines) and preserves default-parameter compatibility on `emptyBoard`, `neighborsOf`, `plantMines`, `revealCell`, and `isSolved`.
- **Storage, reduced motion, and ASCII**:
  - Wrap every `localStorage` read/write in `try/catch`.
  - Gate animations with `@media (prefers-reduced-motion: no-preference)`.
  - Plain ASCII only in source, comments, docs, and UI text (no emojis in share text or icons).
  - Default sound toggle to `false` (off) so opening a game in class/lab never plays audio unexpectedly.

## 3. Architecture Summary

- `src/components/games/gameStorage.ts`: Typed `localStorage` helpers (`readJsonStorage`, `writeJsonStorage`) and storage schemas/keys for all four games plus the shared sound setting.
- `src/components/games/gameSound.ts`: Dependency-free Web Audio cue synthesizer (`playGameSound`) with graceful fallback when `AudioContext` is unavailable.
- `src/components/games/GamePageShell.tsx`: Shared page wrapper used by `src/pages/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx` providing the "Back to Games" `<Link to="/games">` bar while leaving `<h1 className="sr-only">` inside each page file.
- `src/components/PageCards.tsx` + `src/pages/Games.tsx`: Optional `badge?: string` metadata on `PageCardLink` showing persisted stats/best scores on `/games` cards plus a "Back to Other Pages" link.
- `src/components/games/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx`: Pure logic helpers exported for unit testing alongside upgraded UI controls.
- `src/app.css`: All new game layouts, board animations, ghost/hold/undo/difficulty styling added under `@layer components` within the existing `/* --- Games --- */` section.
