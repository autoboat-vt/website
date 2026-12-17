/**
 * Shared localStorage persistence for the browser games.
 *
 * Every read and write is guarded: storage can throw (private-mode Safari,
 * blocked third-party storage, quota) or hold corrupt JSON left behind by an
 * older build. The games treat storage as optional -- a bad value falls back
 * to the same default a first-time player gets rather than breaking a round.
 */

export const SOUND_STORAGE_KEY = "autoboat-games-sound";
export const WORD_GUESS_STATS_KEY = "autoboat-word-guess-stats";
export const BLOCK_DROP_BEST_KEY = "autoboat-block-drop-best";
export const TWENTY_FORTY_EIGHT_BEST_KEY = "autoboat-2048-best";
export const MINESWEEPER_BEST_KEY = "autoboat-minesweeper-best";

/** Sound is opt-in: a game opened in a lecture hall or lab must stay quiet. */
export const DEFAULT_SOUND_ENABLED = false;

export interface WordGuessStats {
    played: number;
    won: number;
    streak: number;
    maxStreak: number;
    /** Counts per win length: index 0 is solved in 1 guess, index 5 in 6. */
    distribution: number[];
    /** The most recent Daily word (YYYY-MM-DD) that was recorded. */
    lastDailyDate: string | null;
}

export interface BlockDropBest {
    highScore: number;
    maxLevel: number;
}

/**
 * Per-difficulty best clear times in seconds, or null when not yet cleared.
 *
 * Keys are flat strings (not the `Difficulty` union) so this module does not
 * import from `Minesweeper.tsx` and create a cycle.
 */
export interface MinesweeperBest {
    beginner: number | null;
    intermediate: number | null;
    expert: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function isWordGuessStats(value: unknown): value is WordGuessStats {
    if (!isRecord(value)) return false;
    const distribution = value.distribution;
    if (!Array.isArray(distribution) || distribution.length !== 6) return false;
    if (!distribution.every(isFiniteNumber)) return false;
    return (
        isFiniteNumber(value.played) &&
        isFiniteNumber(value.won) &&
        isFiniteNumber(value.streak) &&
        isFiniteNumber(value.maxStreak) &&
        (typeof value.lastDailyDate === "string" || value.lastDailyDate === null)
    );
}

function isBlockDropBest(value: unknown): value is BlockDropBest {
    return isRecord(value) && isFiniteNumber(value.highScore) && isFiniteNumber(value.maxLevel);
}

function isBestTime(value: unknown): value is number | null {
    return value === null || isFiniteNumber(value);
}

function isMinesweeperBest(value: unknown): value is MinesweeperBest {
    return (
        isRecord(value) &&
        isBestTime(value.beginner) &&
        isBestTime(value.intermediate) &&
        isBestTime(value.expert)
    );
}

/** Reads and validates a JSON value from localStorage, falling back on any failure. */
export function readJsonStorage<T>(key: string, fallback: T, isValid: (value: unknown) => value is T): T {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return fallback;
        const parsed: unknown = JSON.parse(raw);
        return isValid(parsed) ? parsed : fallback;
    } catch {
        return fallback;
    }
}

/** Writes a JSON value to localStorage, silently ignoring storage failures. */
export function writeJsonStorage(key: string, value: unknown): void {
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // Storage is optional; a failed write must not break a round.
    }
}

export function loadSoundEnabled(): boolean {
    try {
        const raw = window.localStorage.getItem(SOUND_STORAGE_KEY);
        if (raw === null) return DEFAULT_SOUND_ENABLED;
        return raw === "true";
    } catch {
        return DEFAULT_SOUND_ENABLED;
    }
}

export function saveSoundEnabled(enabled: boolean): void {
    try {
        window.localStorage.setItem(SOUND_STORAGE_KEY, String(enabled));
    } catch {
        // Ignore storage failures.
    }
}

function defaultWordGuessStats(): WordGuessStats {
    return {
        played: 0,
        won: 0,
        streak: 0,
        maxStreak: 0,
        distribution: [0, 0, 0, 0, 0, 0],
        lastDailyDate: null,
    };
}

export function loadWordGuessStats(): WordGuessStats {
    return readJsonStorage(WORD_GUESS_STATS_KEY, defaultWordGuessStats(), isWordGuessStats);
}

export function saveWordGuessStats(stats: WordGuessStats): void {
    writeJsonStorage(WORD_GUESS_STATS_KEY, stats);
}

export function loadBlockDropBest(): BlockDropBest {
    return readJsonStorage(BLOCK_DROP_BEST_KEY, { highScore: 0, maxLevel: 1 }, isBlockDropBest);
}

export function saveBlockDropBest(best: BlockDropBest): void {
    writeJsonStorage(BLOCK_DROP_BEST_KEY, best);
}

export function loadBest2048Score(): number {
    try {
        const raw = window.localStorage.getItem(TWENTY_FORTY_EIGHT_BEST_KEY);
        if (raw === null) return 0;
        // Stored as a bare number string for backward compatibility with the
        // original 2048 page, not as JSON.
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
        return 0;
    }
}

export function saveBest2048Score(score: number): void {
    try {
        window.localStorage.setItem(TWENTY_FORTY_EIGHT_BEST_KEY, String(score));
    } catch {
        // Ignore storage failures.
    }
}

export function loadMinesweeperBest(): MinesweeperBest {
    return readJsonStorage(
        MINESWEEPER_BEST_KEY,
        { beginner: null, intermediate: null, expert: null },
        isMinesweeperBest,
    );
}

export function saveMinesweeperBest(best: MinesweeperBest): void {
    writeJsonStorage(MINESWEEPER_BEST_KEY, best);
}
