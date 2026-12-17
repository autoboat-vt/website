import { fireEvent, render, screen } from "@testing-library/react";
import { GameSoundToggle, useGameSound } from "../../../components/games/GameSoundToggle";
import { playGameSound } from "../../../components/games/gameSound";
import {
    DEFAULT_SOUND_ENABLED,
    loadBlockDropBest,
    loadMinesweeperBest,
    loadSoundEnabled,
    loadWordGuessStats,
    SOUND_STORAGE_KEY,
    saveSoundEnabled,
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
