import { Volume2, VolumeX } from "lucide-react";
import { useCallback, useState, type ReactElement } from "react";
import { loadSoundEnabled, saveSoundEnabled } from "./gameStorage";

/**
 * The shared Sound on/off state for the four games.
 *
 * The setting is global (one localStorage key) rather than per-game: a player
 * who turns sound on expects it to stay on across the arcade, and the default
 * is off so opening a game never makes noise on its own.
 */
export function useGameSound(): [boolean, () => void] {
    const [enabled, setEnabled] = useState<boolean>(() => loadSoundEnabled());
    const toggle = useCallback(() => {
        setEnabled((prev) => {
            const next = !prev;
            saveSoundEnabled(next);
            return next;
        });
    }, []);
    return [enabled, toggle];
}

/** Toolbar button showing the current sound state; toggles on click. */
export function GameSoundToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }): ReactElement {
    return (
        <button
            type="button"
            className="btn btn--sm game-toolbar__sound"
            aria-pressed={enabled}
            onClick={onToggle}
        >
            {enabled ? (
                <Volume2 size={16} aria-hidden="true" />
            ) : (
                <VolumeX size={16} aria-hidden="true" />
            )}
            <span>{enabled ? "Sound on" : "Sound off"}</span>
        </button>
    );
}
