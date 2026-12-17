# Games Quality Upgrade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade the four `/games` routes (`Word Guess`, `Block Drop`, `2048`, `Minesweeper`) and `/games` hub with polished visuals, reduced-motion-safe animations, optional Web Audio feedback, classic depth mechanics (Daily mode/stats, ghost/hold/kicks/lock-delay, Undo, chording/difficulties/long-press), and back navigation.

**Architecture:** Extract shared `localStorage` persistence, Web Audio sound synthesis, and a router-safe `GamePageShell` into `src/components/games/`, keep all component CSS inside `@layer components` of `src/app.css`, preserve backward-compatible pure helper signatures and mount defaults so existing unit/page tests continue to pass, and test every new mechanic and UI control with Jest + Testing Library.

**Tech Stack:** React 19, TypeScript 7, Tailwind CSS v4 (`@layer components` in `src/app.css`), `lucide-react`, Web Audio API, Jest 30 + React Testing Library, Biome 2.5.

**Spec:** `docs/superpowers/specs/2026-12-17-games-quality-design.md`

## Global Constraints

- Do not add new npm dependencies; use React, `lucide-react`, CSS in `src/app.css`, and Web Audio API.
- Preserve descriptive trademark-safe names (`Word Guess`, `Block Drop`) and keep `src/components/games/wordList.ts` (`WORDS`) intact without copying external Wordle answer lists.
- Put `<Link to="/games">` back-navigation inside page shells (`src/pages/*` via `GamePageShell`), NOT inside `src/components/games/*` (whose existing tests render without `<MemoryRouter>`), and keep `<h1 className="sr-only">` literally in each `src/pages/{WordGuess,BlockDrop,TwentyFortyEight,Minesweeper}.tsx` so `src/test/pages/headings.test.tsx` passes.
- Keep `WordGuess` defaulting to random mode (`randomAnswer()`), `BlockDrop` `stepGravity` locking immediately on `collides(board, lowered)`, `TwentyFortyEight` storage key `"autoboat-2048-best"`, and `Minesweeper` defaulting to Beginner (`9x9`, 10 mines).
- Wrap all `localStorage` reads/writes in `try/catch`, default Web Audio sound to `false` (off), gate all animations in `@media (prefers-reduced-motion: no-preference)`, and write plain ASCII only (no unicode emojis or em-dashes in source, docs, or share output).
- Use relative imports and keep all CSS inside `@layer components` in `src/app.css` (verify `bun run check`, `./node_modules/.bin/tsc --noEmit`, `bun run test`, and `bun run build`).

## Review Focus

- Restricted or corrupt `localStorage` (throwing on `getItem`/`setItem` or holding invalid JSON) across `gameStorage.ts`, Word Guess stats, Block Drop best score, 2048 best score, and Minesweeper best times must fall back cleanly to defaults without throwing (pinned in Tasks 1, 3, 4, 5, 6).
- Pressing `Space` or `Enter` while focus is on interactive controls (`Sound off`, `Daily word`, `Undo`, `Hold`, `Beginner`) with window-level keyboard listeners active must not fire extra game moves or hard drops (pinned in Tasks 3, 4, 5).
- Calling `holdPiece` twice before locking a Block Drop piece must ignore the second hold (`canHold === false`) and must never mutate `nextQueue` (pinned in Task 4).
- Chording a Minesweeper numbered cell whose adjacent flags match its count, when one flag is on a non-mine cell, must reveal the unflagged adjacent mine, mark wrong flags distinctly, reveal all mines, and end the round as `"lost"` (pinned in Task 6).
- Playing on narrow viewports (`Expert` `16x30` Minesweeper grid) or in environments without `AudioContext` (jsdom, muted browsers) must adapt grid column width cleanly via `--ms-cols` with contained overflow and safely no-op sound playback (pinned in Tasks 1, 6).

---

### Task 1: Shared Game Storage, Web Audio Synth, and Sound Toggle

**Files:**
- Create: `src/components/games/gameStorage.ts`
- Create: `src/components/games/gameSound.ts`
- Create: `src/components/games/GameSoundToggle.tsx`
- Test: `src/test/components/games/gameShared.test.tsx`

**Interfaces:**
- Produces (`src/components/games/gameStorage.ts`):
  - `SOUND_STORAGE_KEY = "autoboat-games-sound"`, `WORD_GUESS_STATS_KEY = "autoboat-word-guess-stats"`, `BLOCK_DROP_BEST_KEY = "autoboat-block-drop-best"`, `TWENTY_FORTY_EIGHT_BEST_KEY = "autoboat-2048-best"`, `MINESWEEPER_BEST_KEY = "autoboat-minesweeper-best"`
  - `DEFAULT_SOUND_ENABLED = false`
  - `WordGuessStats`, `BlockDropBest`, `MinesweeperBest`
  - `readJsonStorage<T>(key: string, fallback: T, isValid: (value: unknown) => value is T): T`
  - `writeJsonStorage(key: string, value: unknown): void`
  - `loadSoundEnabled(): boolean`, `saveSoundEnabled(enabled: boolean): void`
  - `loadWordGuessStats(): WordGuessStats`, `saveWordGuessStats(stats: WordGuessStats): void`
  - `loadBlockDropBest(): BlockDropBest`, `saveBlockDropBest(best: BlockDropBest): void`
  - `loadBest2048Score(): number`, `saveBest2048Score(score: number): void`
  - `loadMinesweeperBest(): MinesweeperBest`, `saveMinesweeperBest(best: MinesweeperBest): void`
- Produces (`src/components/games/gameSound.ts`):
  - `export type GameSoundCue = "tap" | "merge" | "clear" | "lock" | "win" | "lose";`
  - `export function playGameSound(cue: GameSoundCue, enabled: boolean): void`
- Produces (`src/components/games/GameSoundToggle.tsx`):
  - `export function useGameSound(): [boolean, () => void]`
  - `export function GameSoundToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }): ReactElement` (import `ReactElement` from `"react"`, avoiding ambient `JSX.Element`)

- [ ] **Step 1: Write the failing tests for storage safety, sound no-op, and toggle UI**

Create `src/test/components/games/gameShared.test.tsx`:
```tsx
import { fireEvent, render, screen } from "@testing-library/react";
import { GameSoundToggle, useGameSound } from "../../../components/games/GameSoundToggle";
import { playGameSound } from "../../../components/games/gameSound";
import {
    DEFAULT_SOUND_ENABLED,
    loadBlockDropBest,
    loadMinesweeperBest,
    loadSoundEnabled,
    loadWordGuessStats,
    saveSoundEnabled,
    SOUND_STORAGE_KEY,
    WORD_GUESS_STATS_KEY,
} from "../../../components/games/gameStorage";

function SoundHarness() {
    const [enabled, toggle] = useGameSound();
    return <GameSoundToggle enabled={enabled} onToggle={toggle} />;
}

describe("gameStorage", () => {
    afterEach(() => {
        localStorage.clear();
        jest.restoreAllMocks();
    });

    test("returns safe defaults when localStorage throws or holds corrupt JSON", () => {
        localStorage.setItem(WORD_GUESS_STATS_KEY, "{not json");
        expect(loadWordGuessStats()).toEqual({
            played: 0,
            won: 0,
            streak: 0,
            maxStreak: 0,
            distribution: [0, 0, 0, 0, 0, 0],
            lastDailyDate: null,
        });

        jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("blocked");
        });
        expect(loadBlockDropBest()).toEqual({ highScore: 0, maxLevel: 1 });
        expect(loadMinesweeperBest()).toEqual({ beginner: null, intermediate: null, expert: null });
        expect(loadSoundEnabled()).toBe(DEFAULT_SOUND_ENABLED);
    });

    test("ignores storage errors on write", () => {
        jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect(() => saveSoundEnabled(true)).not.toThrow();
    });
});

describe("gameSound and GameSoundToggle", () => {
    test("playGameSound is a safe no-op when disabled or when AudioContext is missing", () => {
        expect(() => playGameSound("tap", false)).not.toThrow();
        expect(() => playGameSound("win", true)).not.toThrow();
    });

    test("GameSoundToggle defaults to Sound off and persists toggling", () => {
        localStorage.clear();
        render(<SoundHarness />);
        const btn = screen.getByRole("button", { name: "Sound off" });
        expect(btn).toHaveAttribute("aria-pressed", "false");
        fireEvent.click(btn);
        expect(screen.getByRole("button", { name: "Sound on" })).toHaveAttribute("aria-pressed", "true");
        expect(localStorage.getItem(SOUND_STORAGE_KEY)).toBe("true");
    });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./node_modules/.bin/jest src/test/components/games/gameShared.test.tsx`
Expected: FAIL because `gameStorage.ts`, `gameSound.ts`, and `GameSoundToggle.tsx` do not exist.

- [ ] **Step 3: Implement `gameStorage.ts`, `gameSound.ts`, and `GameSoundToggle.tsx`**

- In `src/components/games/gameStorage.ts`, implement strict runtime type-guard validators (`isWordGuessStats`, `isBlockDropBest`, `isMinesweeperBest`) and `try/catch`-wrapped helpers over `window.localStorage` (keeping flat `MinesweeperBest` keys `beginner | intermediate | expert` in `gameStorage.ts` to avoid a circular import with `Minesweeper.tsx`), storing numeric `"autoboat-2048-best"` via `String(score)` / `Number.parseInt` for backward compatibility with `TwentyFortyEight.tsx`.
- In `src/components/games/gameSound.ts`, lazily reuse a single Web Audio `AudioContext` (checking `globalThis.AudioContext` and `webkitAudioContext`), returning early when `!enabled` or unavailable, and wrapping oscillator/gain node creation in `try/catch`.
- In `src/components/games/GameSoundToggle.tsx`, implement `useGameSound` and `GameSoundToggle` using `Volume2` / `VolumeX` (`aria-hidden="true"`) from `lucide-react` with class `btn btn--sm`.

- [ ] **Step 4: Run test to verify it passes**

Run: `./node_modules/.bin/jest src/test/components/games/gameShared.test.tsx`
Expected: PASS (4 passed).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/gameStorage.ts src/components/games/gameSound.ts src/components/games/GameSoundToggle.tsx src/test/components/games/gameShared.test.tsx
git commit -m "feat: add shared game storage and sound utilities"
```

---

### Task 2: Game Page Shell, Back Navigation, and Hub Stat Badges

**Files:**
- Create: `src/components/games/GamePageShell.tsx`
- Modify: `src/components/PageCards.tsx:10-63`
- Modify: `src/pages/Games.tsx:1-48`
- Modify: `src/pages/WordGuess.tsx:1-17`
- Modify: `src/pages/BlockDrop.tsx:1-17`
- Modify: `src/pages/TwentyFortyEight.tsx:1-17`
- Modify: `src/pages/Minesweeper.tsx:1-17`
- Modify: `src/app.css:3411-3420` (game chrome/nav bar helpers)
- Modify: `src/test/pages/Games.test.tsx`

**Interfaces:**
- Consumes (`src/components/games/gameStorage.ts`): `loadWordGuessStats`, `loadBlockDropBest`, `loadBest2048Score`, `loadMinesweeperBest`.
- Produces (`src/components/games/GamePageShell.tsx`):
  - `export function GamePageShell({ children }: { children: ReactNode }): ReactElement` (renders `<section className="section mx-auto grid max-w-275 gap-6 px-4 py-10">` with a `<nav aria-label="Game navigation">` link `<Link to="/games">` labeled `Back to Games`, then `{children}`).
- Produces (`src/components/PageCards.tsx`):
  - Adds `badge?: string` to `PageCardLink` and renders it inside `PageCard` when set.
- Produces (`src/pages/Games.tsx`):
  - Renders `<nav aria-label="Games navigation">` link `<Link to="/other-pages">` labeled `Back to Other Pages` alongside exact card `badge` values:
    - `/games/word-guess`: ``streak > 0 ? `Streak: ${streak}` : played > 0 ? `Played: ${played}` : undefined``
    - `/games/block-drop`: ``highScore > 0 ? `High: ${highScore}` : undefined``
    - `/games/2048`: ``best > 0 ? `Best: ${best}` : undefined``
    - `/games/minesweeper`: lowest non-null best time across `beginner`/`intermediate`/`expert` -> ``Best: ${min}s`` (or `undefined`)

- [ ] **Step 1: Write failing tests in `src/test/pages/Games.test.tsx`**

Append tests to `src/test/pages/Games.test.tsx` checking:
1. `Games` renders a `Back to Other Pages` link pointing to `/other-pages`, and renders saved stats badges (e.g. `Best: 2048`, `Streak: 3`, `High: 4200`, `Best: 18s`) inside the matching cards when `localStorage` is populated (cleaning up `localStorage` in `afterEach`).
2. `GamePageShell` (or rendering `WordGuessPage`, `BlockDropPage`, `TwentyFortyEightPage`, `MinesweeperPage` inside `<MemoryRouter>`) includes a `Back to Games` link pointing to `/games` while keeping exactly one `<h1>`.

- [ ] **Step 2: Run tests to verify failure**

Run: `./node_modules/.bin/jest src/test/pages/Games.test.tsx`
Expected: FAIL because `Back to Other Pages`, stat badges, and `Back to Games` are not rendered yet.

- [ ] **Step 3: Implement `GamePageShell.tsx`, `PageCards.tsx` `badge`, `Games.tsx` badges + back link, and wrap the 4 `src/pages/*` game pages**

- Keep `<h1 className="sr-only">Word Guess</h1>` (and equivalents) literally inside each `src/pages/*.tsx` file as required by `src/test/pages/headings.test.tsx:131-135`.
- Keep `export const GAMES: PageCardLink[]` exported from `src/pages/Games.tsx`, building `gamesWithStats` inside `Games()` from `gameStorage.ts`.
- Keep the `Open <Title>` element in `PageCards.tsx` as a `<span>` so `Games.test.tsx` line 59 passes.
- Add `.game-breadcrumb` / `.game-toolbar` utility layout styles in `src/app.css` inside `@layer components`.

- [ ] **Step 4: Run tests to verify pass**

Run: `./node_modules/.bin/jest src/test/pages/Games.test.tsx src/test/pages/headings.test.tsx src/test/pages/OtherPages.test.tsx`
Expected: PASS (all tests in all 3 suites pass).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/GamePageShell.tsx src/components/PageCards.tsx src/pages/Games.tsx src/pages/WordGuess.tsx src/pages/BlockDrop.tsx src/pages/TwentyFortyEight.tsx src/pages/Minesweeper.tsx src/app.css src/test/pages/Games.test.tsx
git commit -m "feat: add game navigation shells and hub stat badges"
```

---

### Task 3: Word Guess Upgrade (Daily Mode, Stats, Share Summary, Flip/Pop/Shake Animations)

**Files:**
- Modify: `src/components/games/WordGuess.tsx`
- Modify: `src/app.css:3417-3540`
- Modify: `src/test/components/games/wordGuess.test.tsx`

**Interfaces:**
- Consumes (`Task 1`): `loadWordGuessStats`, `saveWordGuessStats`, `WordGuessStats`, `useGameSound`, `GameSoundToggle`, `playGameSound`.
- Produces (`src/components/games/WordGuess.tsx`):
  - Keep all existing exports (`LetterState`, `GradedGuess`, `WORD_LENGTH`, `MAX_GUESSES`, `evaluateGuess`, `keyboardStates`, `randomAnswer`, default `WordGuess`).
  - `export type WordGuessMode = "practice" | "daily";`
  - `export function localDateKey(date?: Date): string` (`YYYY-MM-DD` in local time).
  - `export function dailyAnswerForDate(date?: Date): string` (deterministic FNV-1a style hash of `localDateKey(date)` mod `WORDS.length`).
  - `export function formatShareSummary(guesses: readonly GradedGuess[], solved: boolean, mode: WordGuessMode, dateKey?: string): string` (plain ASCII header + `G`/`Y`/`.` rows + `G=spot Y=wrong .=miss` legend; zero emojis).
  - `export function recordWordGuessResult(stats: WordGuessStats, won: boolean, guessCount: number, dailyDateKey: string | null): WordGuessStats`

- [ ] **Step 1: Write failing tests in `src/test/components/games/wordGuess.test.tsx`**

Add tests asserting:
1. `dailyAnswerForDate` is deterministic for a date and returns a word in `WORDS`.
2. `formatShareSummary` renders plain ASCII grid lines (`G`/`Y`/`.`) with no non-ASCII chars.
3. `recordWordGuessResult` updates `played`, `won`, `streak`, `maxStreak`, `distribution[guessCount - 1]`, and `lastDailyDate` (resets `streak` to 0 on loss).
4. Component toolbar renders `"Daily word"` toggle, `"New word"` button, `"Sound off"` button, and stats readout (`Played`, `Streak`), and defaults to practice mode (`Math.random` spy returning `0` still picks `WORDS[0]`).
5. Winning updates persisted stats in `localStorage` and reveals a `"Copy result"` button alongside `"Play again"`.
6. Keyboard row 3 renders `"Enter"` and `"Backspace"` in the same key row as `"Z"`..`"M"`, and pressing `Space` or `Enter` on `"Daily word"` / `"Sound off"` / `"New word"` does not submit or modify the draft guess.

- [ ] **Step 2: Run test to verify it fails**

Run: `./node_modules/.bin/jest src/test/components/games/wordGuess.test.tsx`
Expected: FAIL because new exports and UI controls do not exist yet.

- [ ] **Step 3: Implement Word Guess upgrades in `src/components/games/WordGuess.tsx` and CSS animations in `src/app.css`**

- Keep `<p className="word-guess__message" role="status" aria-live="polite">{message}</p>` intact (`wordGuess.test.tsx:171` asserts on `getByRole("status")`).
- Guard the `window` `keydown` handler so `Enter`/`Space` targeting `button, a, input, select, textarea` is ignored (preventing `"Daily word"`, `"New word"`, `"Sound off"`, and on-screen key buttons from double-firing or corrupting the draft), and ignore modifier chords (`ctrlKey`, `metaKey`, `altKey`).
- In `recordWordGuessResult`, skip incrementing stats again when `dailyDateKey !== null && stats.lastDailyDate === dailyDateKey`; when clicking `"New word"` in `"daily"` mode, switch cleanly to `"practice"` mode and start a fresh random round.
- Add `@keyframes wg-pop`, `@keyframes wg-flip`, `@keyframes wg-shake`, and `@keyframes wg-win` in `@layer components` of `src/app.css` wrapped in `@media (prefers-reduced-motion: no-preference)`.
- Trigger `shakeRow` briefly on `"Not enough letters"` or `"Not in word list"` (cleaning timeout via ref on unmount), `pop` when typing a letter, `flip` reveal classes on submitted rows, and `playGameSound` cues (`tap`, `clear`, `win`, `lose`).
- Implement `Copy result` using `navigator.clipboard?.writeText` with `document.execCommand("copy")` boolean fallback.

- [ ] **Step 4: Run test to verify it passes**

Run: `./node_modules/.bin/jest src/test/components/games/wordGuess.test.tsx`
Expected: PASS (all existing + new tests pass).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/WordGuess.tsx src/app.css src/test/components/games/wordGuess.test.tsx
git commit -m "feat: upgrade Word Guess with daily mode, stats, and animations"
```

---

### Task 4: Block Drop Upgrade (Ghost Piece, Hold, 3-Piece Next, Wall Kicks, Drop Scoring, Touch Gestures)

**Files:**
- Modify: `src/components/games/BlockDrop.tsx`
- Modify: `src/app.css:3542-3685`
- Modify: `src/test/components/games/blockDrop.test.tsx`

**Interfaces:**
- Consumes (`Task 1`): `loadBlockDropBest`, `saveBlockDropBest`, `useGameSound`, `GameSoundToggle`, `playGameSound`.
- Produces (`src/components/games/BlockDrop.tsx`):
  - Extend `GameState` with optional `held?: number | null` and `canHold?: boolean` (default `null` / `true` in `freshState()`, `stepGravity` resets `canHold: true` on lock).
  - Extend `MoveAction` with `"hold"` (`c`/`C`/`Shift` in `KEY_ACTIONS`).
  - `export function ghostRow(board: readonly number[], piece: ActivePiece): number`
  - `export function holdPiece(state: GameState): GameState`
  - `export function tryRotate(piece: ActivePiece, board: readonly number[]): ActivePiece` (multi-offset `[dc, dr]` wall kicks `[[0, 0], [-1, 0], [1, 0], [0, -1], [-2, 0], [2, 0], [-1, -1], [1, -1]]`, advancing `(piece.rotation + 1) % 4` at `(col + dc, row + dr)` and returning the first non-colliding `ActivePiece`, or `piece` unchanged if none fit).
  - `refill` guarantees at least 3 upcoming pieces in `nextQueue` so 3 previews render in `.block-drop__side`.

- [ ] **Step 1: Write failing tests in `src/test/components/games/blockDrop.test.tsx`**

Add tests asserting:
1. `ghostRow` returns the lowest non-colliding row for the active piece above the floor or stack.
2. `holdPiece`:
   - When `held` is null, stores `current.piece`, spawns `nextQueue[0]` (leaving `nextQueue` unmutated with `>= 3` items), sets `canHold: false`.
   - When `held` is set, swaps `current.piece` with `held` at spawn position (`rotation: 0`, `row: 0`) and sets `canHold: false`.
   - Second consecutive `holdPiece` when `canHold === false` returns the exact same state (`toBe(before)`).
   - After `stepGravity` locks a piece, `canHold` resets to `true`.
3. `tryRotate` kicks an I-piece two cells away from the right wall (`[-2, 0]`) instead of refusing rotation.
4. `actionForKey("c")`, `actionForKey("C")`, `actionForKey("Shift")` return `"hold"` (while `actionForKey("Enter")` still returns `null`).
5. Component UI renders `Hold` panel, `Best` score panel, 3 upcoming pieces in `Next`, ghost cells (`.block-drop__cell--ghost`), soft-drop (+1) / hard-drop (+2 per cell) scoring, persists high score to `localStorage`, and supports `Hold` button + `Sound off` toggle without breaking button `Space`/`Enter` focus isolation.

- [ ] **Step 2: Run test to verify it fails**

Run: `./node_modules/.bin/jest src/test/components/games/blockDrop.test.tsx`
Expected: FAIL because `ghostRow`, `holdPiece`, `Hold` UI, and drop scoring are not implemented.

- [ ] **Step 3: Implement Block Drop upgrades in `src/components/games/BlockDrop.tsx` and CSS in `src/app.css`**

- Keep `stepGravity` pure and locking immediately when `collides(board, lowered)` so existing `stepGravity` tests pass unchanged (inspect `blockDrop.test.tsx` `stepGravity` expectations so optional `canHold` only updates cleanly without breaking strict key comparisons if present); add a 400ms lock-delay grace counter (capped at 8 move/rotate resets, cleared on pause/game-over/unmount) in the UI timer `useEffect` (note: manual `hardDrop` and `softDrop` still step/lock immediately so the existing `for (let i = 0; i < 30; i++) fireEvent.keyDown(window, { key: " " })` game-over test in `blockDrop.test.tsx:418-425` passes immediately).
- Award `+1` on soft-drop row step (`move(0, 1)`) and `+2 * distance` (`ghostRow(board, current) - current.row`) on hard drop, updating `saveBlockDropBest` whenever `score > best.highScore` or `level > best.maxLevel`.
- Guard `window` `keydown` against interactive targets (`input, select, textarea`, plus `button, a` when key is `" "` or `"Enter"`).
- Add touch/pointer gesture handlers on `.block-drop__board` (`touch-none`, horizontal/downward drag step every `>= 28px`, tap `< 12px` delta -> rotate), resetting gesture state cleanly on unmount or pause.
- Style `.block-drop__cell--1..7` with subtle bevel highlight/shadow, `.block-drop__cell--ghost` with dashed border/low opacity preview, and 3-slot `.block-drop__preview` grid in `src/app.css`.

- [ ] **Step 4: Run test to verify it passes**

Run: `./node_modules/.bin/jest src/test/components/games/blockDrop.test.tsx`
Expected: PASS (all existing + new tests pass).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/BlockDrop.tsx src/app.css src/test/components/games/blockDrop.test.tsx
git commit -m "feat: upgrade Block Drop with ghost piece, hold, wall kicks, and drop scoring"
```

---

### Task 5: 2048 Upgrade (Undo Stack, Spawn/Merge Animations, High-Tile Styles, Focus Guard)

**Files:**
- Modify: `src/components/games/TwentyFortyEight.tsx`
- Modify: `src/app.css:3688-3849`
- Modify: `src/test/components/games/twentyFortyEight.test.tsx`

**Interfaces:**
- Consumes (`Task 1`): `TWENTY_FORTY_EIGHT_BEST_KEY` (alias `BEST_SCORE_KEY`), `loadBest2048Score`, `saveBest2048Score`, `useGameSound`, `GameSoundToggle`, `playGameSound`.
- Produces (`src/components/games/TwentyFortyEight.tsx`):
  - Keep all existing exports (`SIZE`, `WINNING_TILE`, `Direction`, `slideLine`, `rowOf`, `columnOf`, `moveBoard`, `spawnTile`, `hasMoves`, `BEST_SCORE_KEY`, default `TwentyFortyEight`) with exact original return shapes (`{ line, moved, gained }` and `{ board, moved, gained }`) so existing unit tests stay untouched.
  - `export const MAX_UNDO_HISTORY = 10;`
  - `export function slideLineWithMerges(line: readonly number[]): { line: number[]; moved: boolean; gained: number; mergedOffsets: number[] }`
  - `export function moveBoardWithMerges(board: readonly number[], direction: Direction): { board: number[]; moved: boolean; gained: number; mergedIndices: number[] }` (with `slideLine` and `moveBoard` delegating to these and stripping merge-index arrays).

- [ ] **Step 1: Write failing tests in `src/test/components/games/twentyFortyEight.test.tsx`**

Add tests asserting:
1. `moveBoardWithMerges` reports exact `mergedIndices` for horizontal and vertical merges (e.g. `[2, 2, 0, 0]` left -> `[0]`, right -> `[3]`), while `moveBoard` keeps its 3-field return value.
2. `Undo` restores previous `board`, `score`, and `won` state (via `Undo` button and `z` key, even after `!hasMoves` game-over, while preserving best score), disables `Undo` when history is empty, caps history at `MAX_UNDO_HISTORY`, and clears history on `New game`.
3. Newly spawned and merged cells get `.tf2048__tile--new` and `.tf2048__tile--merged` classes after a move, tile `4096` gets `.tf2048__tile--4096`, and tiles `> 4096` get `.tf2048__tile--super`.
4. Keyboard handler ignores events targeting `input, select, textarea` and `Space`/`Enter` on focused buttons, corrupt/throwing `localStorage` falls back cleanly via `loadBest2048Score`/`saveBest2048Score`, and `Sound off` toggle works in the header.

- [ ] **Step 2: Run test to verify it fails**

Run: `./node_modules/.bin/jest src/test/components/games/twentyFortyEight.test.tsx`
Expected: FAIL because `moveBoardWithMerges`, `Undo`, `MAX_UNDO_HISTORY`, and animation classes do not exist yet.

- [ ] **Step 3: Implement 2048 upgrades in `src/components/games/TwentyFortyEight.tsx` and CSS in `src/app.css`**

- Use `loadBest2048Score` / `saveBest2048Score` from `gameStorage.ts` instead of direct unguarded `localStorage` calls.
- Add `@keyframes tf-spawn` and `@keyframes tf-merge` in `@layer components` of `src/app.css` gated under `@media (prefers-reduced-motion: no-preference)`.
- Add `.tf2048__tile--1024`, `.tf2048__tile--2048`, `.tf2048__tile--4096`, and `.tf2048__tile--super` font-size tuning (`calc(var(--tf-tile) * 0.28)`) and distinct colors with verified contrast.
- Play `merge`, `tap`, and `win` sounds via `playGameSound`.

- [ ] **Step 4: Run test to verify it passes**

Run: `./node_modules/.bin/jest src/test/components/games/twentyFortyEight.test.tsx`
Expected: PASS (all existing + new tests pass).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/TwentyFortyEight.tsx src/app.css src/test/components/games/twentyFortyEight.test.tsx
git commit -m "feat: upgrade 2048 with undo stack, animations, and 4096+ styling"
```

---

### Task 6: Minesweeper Upgrade (Difficulties, Chording, Long-Press Flag, Icons, Best Times)

**Files:**
- Modify: `src/components/games/Minesweeper.tsx`
- Modify: `src/app.css:3850-4018`
- Modify: `src/test/components/games/minesweeper.test.tsx`

**Interfaces:**
- Consumes (`Task 1`): `loadMinesweeperBest`, `saveMinesweeperBest`, `MinesweeperBest`, `useGameSound`, `GameSoundToggle`, `playGameSound`.
- Produces (`src/components/games/Minesweeper.tsx`):
  - Keep `SIZE = 9`, `MINE_COUNT = 10`, `Cell`, `Board`, `isSolved`, and default-parameter signatures for `emptyBoard(count = SIZE * SIZE)`, `neighborsOf(i, rows = SIZE, cols = SIZE)`, `plantMines(board, firstIndex, sampler = Math.random, rows = SIZE, cols = SIZE, mines = MINE_COUNT)`, `neighborMines(board, i, rows = SIZE, cols = SIZE)`, `revealCell(board, index, rows = SIZE, cols = SIZE)`.
  - `export type Difficulty = "beginner" | "intermediate" | "expert";`
  - `export const DIFFICULTIES: Record<Difficulty, { label: string; rows: number; cols: number; mines: number }>` (`beginner`: 9x9/10, `intermediate`: 16x16/40, `expert`: 16x30/99).
  - `export function chordReveal(board: Board, index: number, rows = SIZE, cols = SIZE): { board: Board; hitMine: boolean }`

- [ ] **Step 1: Write failing tests in `src/test/components/games/minesweeper.test.tsx`**

Add tests asserting:
1. `chordReveal` is a no-op when flag count != `cell.adjacent`, floods safe neighbors when flag count matches correctly, and returns `hitMine: true` when a mis-flagged neighbor causes an unflagged mine reveal.
2. `plantMines` and `revealCell` work for Intermediate (`16x16`, 40 mines) and Expert (`16x30`, 99 mines).
3. Switching difficulty in the UI updates cell count (`256`, `480`) and mine counter (`0 / 40`, `0 / 99`) while keeping `Beginner` (`81` cells, `0 / 10`) as the default.
4. Long-press (`pointerDown` + `400ms` timer) flags an unrevealed cell and suppresses the trailing `click`, while cancelling on `pointerMove` / `pointerUp` clears the timer cleanly.
5. On loss: exploded cell gets `.minesweeper__cell--exploded`, wrongly flagged non-mine cell gets `.minesweeper__cell--wrong-flag`, icons render with `aria-hidden="true"` inside buttons while keeping `"Cell r,c: mine|flag|..."` `aria-label`s.
6. Winning records per-difficulty best time in `localStorage` and displays it in the header.

- [ ] **Step 2: Run test to verify it fails**

Run: `./node_modules/.bin/jest src/test/components/games/minesweeper.test.tsx`
Expected: FAIL because `chordReveal`, `DIFFICULTIES`, icons, long-press, and best times do not exist yet.

- [ ] **Step 3: Implement Minesweeper upgrades in `src/components/games/Minesweeper.tsx` and CSS in `src/app.css`**

- Keep revealed numbered cells clickable (`disabled={status !== "playing" || (cell.revealed && cell.adjacent === 0)}`) so clicking a satisfied revealed numbered cell triggers `chordReveal` (while revealed `0`-adjacent empty cells remain disabled).
- Only arm the `400ms` long-press flag timer for touch/pen pointers (`e.pointerType !== "mouse"`), canceling cleanly on pointer move `> 10px`, `pointerUp`, `pointerCancel`, and unmount via `useEffect`, and suppressing the trailing `click` event after flagging.
- Render `<Flag aria-hidden="true" />` and `<Bomb aria-hidden="true" />` (`lucide-react`) inside cell buttons (and `<X aria-hidden="true" />` or `.minesweeper__cell--wrong-flag` styling for mis-flagged cells on loss).
- Wrap `.minesweeper__board` in `.minesweeper__board-wrap` (`max-width: 100%; overflow-x: auto;`) and set `style={{ "--ms-cols": cols } as CSSProperties}` on `.minesweeper` with `--ms-cell: clamp(1.25rem, min(calc(88vw / var(--ms-cols, 9)), 6vh), 4rem)` + `grid-template-columns: repeat(var(--ms-cols, 9), var(--ms-cell))` in `src/app.css` so 9, 16, and 30 columns scale cleanly without page horizontal overflow.
- Order `.minesweeper__cell*` selectors cleanly (`base -> :hover -> --revealed -> --revealed:hover -> --mine -> --exploded -> --flagged -> --wrong-flag -> --n1..n8 -> .dark .minesweeper__cell--n1..n6`) so Biome `noDescendingSpecificity` passes with 0 warnings.

- [ ] **Step 4: Run test to verify it passes**

Run: `./node_modules/.bin/jest src/test/components/games/minesweeper.test.tsx`
Expected: PASS (all existing + new tests pass).

- [ ] **Step 5: Commit**

```bash
git add src/components/games/Minesweeper.tsx src/app.css src/test/components/games/minesweeper.test.tsx
git commit -m "feat: upgrade Minesweeper with difficulties, chording, icons, and best times"
```

---

### Task 7: Full Verification, Conventions Audit, and Docs Sync

**Files:**
- Modify (if needed): `AGENTS.md` (document new `src/components/games/{gameStorage,gameSound,GameSoundToggle,GamePageShell}.tsx` modules)

- [ ] **Step 1: Update `AGENTS.md` games section for any newly added files or storage keys**

Document `gameStorage.ts`, `gameSound.ts`, `GameSoundToggle.tsx`, and `GamePageShell.tsx` concisely in plain ASCII under the `/games` paragraph in `AGENTS.md`.

- [ ] **Step 2: Run Biome lint + format check (root and worker)**

Run: `bun run check && bun run --cwd worker check`
Expected: Exit code `0`, `0` errors, `0` warnings.

- [ ] **Step 3: Run TypeScript typecheck**

Run: `./node_modules/.bin/tsc --noEmit`
Expected: Exit code `0`, `0` diagnostics.

- [ ] **Step 4: Run the full Jest test suite**

Run: `bun run test`
Expected: Exit code `0`, all test suites pass with `0` failures and `0` skipped tests.

- [ ] **Step 5: Run the production build**

Run: `bun run build`
Expected: Exit code `0`, Vite build and all post-build scripts (`spa-fallback`, `prerender-meta`, `generate-sitemap`, `docs-stubs`) succeed.

- [ ] **Step 6: Verify plain ASCII compliance across all changed files**

Run:
```bash
node -e 'const fs=require("fs"),path=require("path");const roots=["src/components/games","src/test/components/games","src/pages/Games.tsx","src/pages/WordGuess.tsx","src/pages/BlockDrop.tsx","src/pages/TwentyFortyEight.tsx","src/pages/Minesweeper.tsx","src/components/PageCards.tsx","src/test/pages/Games.test.tsx","AGENTS.md","docs/superpowers"];function walk(p){if(!fs.existsSync(p))return[];if(fs.statSync(p).isDirectory())return fs.readdirSync(p).flatMap(c=>walk(path.join(p,c)));return[p];}for(const f of roots.flatMap(walk)){const t=fs.readFileSync(f,"utf8");if(/[^\x00-\x7f]/.test(t)){console.error("non-ascii in",f);process.exitCode=1;}}'
```
Expected: Exit code `0`, zero non-ASCII characters in any games code, tests, docs, or `AGENTS.md`.

- [ ] **Step 7: Commit final docs sync**

```bash
git add AGENTS.md
git commit -m "docs: document upgraded games architecture and storage modules"
```
