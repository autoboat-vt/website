/**
 * Tiny Web Audio synthesizer for the browser games.
 *
 * Cues are generated from short oscillator bursts instead of audio files --
 * there are no audio assets to ship or preload, and a cue is a few lines of
 * math. The context is created lazily on the first enabled cue because
 * browsers block AudioContext creation before a user gesture, and every step
 * is guarded so a browser without Web Audio (or with audio muted) degrades to
 * a silent no-op.
 */

export type GameSoundCue = "tap" | "merge" | "clear" | "lock" | "win" | "lose";

interface CueNote {
    /** Starting frequency in Hz. */
    frequency: number;
    /** Offset from the cue start, in seconds. */
    delay: number;
    /** How long the note rings, in seconds. */
    duration: number;
    wave: OscillatorType;
    gain: number;
}

const CUES: Record<GameSoundCue, CueNote[]> = {
    tap: [{ frequency: 520, delay: 0, duration: 0.05, wave: "triangle", gain: 0.12 }],
    merge: [
        { frequency: 440, delay: 0, duration: 0.06, wave: "triangle", gain: 0.12 },
        { frequency: 660, delay: 0.05, duration: 0.08, wave: "triangle", gain: 0.12 },
    ],
    clear: [
        { frequency: 523.25, delay: 0, duration: 0.08, wave: "square", gain: 0.08 },
        { frequency: 659.25, delay: 0.06, duration: 0.08, wave: "square", gain: 0.08 },
        { frequency: 783.99, delay: 0.12, duration: 0.12, wave: "square", gain: 0.08 },
    ],
    lock: [{ frequency: 190, delay: 0, duration: 0.05, wave: "sawtooth", gain: 0.06 }],
    win: [
        { frequency: 523.25, delay: 0, duration: 0.12, wave: "triangle", gain: 0.14 },
        { frequency: 659.25, delay: 0.1, duration: 0.12, wave: "triangle", gain: 0.14 },
        { frequency: 783.99, delay: 0.2, duration: 0.12, wave: "triangle", gain: 0.14 },
        { frequency: 1046.5, delay: 0.3, duration: 0.22, wave: "triangle", gain: 0.14 },
    ],
    lose: [
        { frequency: 392, delay: 0, duration: 0.14, wave: "sawtooth", gain: 0.08 },
        { frequency: 311.13, delay: 0.12, duration: 0.14, wave: "sawtooth", gain: 0.08 },
        { frequency: 246.94, delay: 0.24, duration: 0.22, wave: "sawtooth", gain: 0.08 },
    ],
};

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
    const scope = globalThis as unknown as {
        AudioContext?: AudioContextCtor;
        webkitAudioContext?: AudioContextCtor;
    };
    return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

let sharedContext: AudioContext | null = null;

function getContext(): AudioContext | null {
    if (sharedContext) return sharedContext;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
        sharedContext = new Ctor();
        return sharedContext;
    } catch {
        return null;
    }
}

/**
 * Plays one cue, or does nothing when sound is disabled or Web Audio is
 * unavailable. Never throws -- a missing audio device must not break a turn.
 */
export function playGameSound(cue: GameSoundCue, enabled: boolean): void {
    if (!enabled) return;
    const context = getContext();
    if (!context) return;
    const notes = CUES[cue];
    const start = context.currentTime;
    try {
        for (const note of notes) {
            const oscillator = context.createOscillator();
            const gainNode = context.createGain();
            oscillator.type = note.wave;
            oscillator.frequency.setValueAtTime(note.frequency, start + note.delay);
            gainNode.gain.setValueAtTime(note.gain, start + note.delay);
            gainNode.gain.exponentialRampToValueAtTime(0.0001, start + note.delay + note.duration);
            oscillator.connect(gainNode);
            gainNode.connect(context.destination);
            oscillator.start(start + note.delay);
            oscillator.stop(start + note.delay + note.duration + 0.02);
        }
    } catch {
        // Audio output is best-effort only.
    }
}
