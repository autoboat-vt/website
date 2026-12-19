import { TextDecoder, TextEncoder } from "node:util";
import "@testing-library/jest-dom";

// react-router's development bundle references TextEncoder/TextDecoder,
// which jsdom does not expose on the global object.
if (typeof globalThis.TextEncoder === "undefined") {
    globalThis.TextEncoder = TextEncoder;
}
if (typeof globalThis.TextDecoder === "undefined") {
    globalThis.TextDecoder = TextDecoder;
}

// jsdom does not implement window.matchMedia. useTheme() calls it to read the
// prefers-color-scheme media query; stub it with a no-op matcher so hooks
// that depend on it render without error in tests.
//
// Guarded on `window` existing at all: this file is `setupFilesAfterEach`
// for EVERY suite, including the ones that opt into the node environment via a
// `@jest-environment node` docblock (the Worker route tests). Touching
// `window` unguarded there throws `ReferenceError: window is not defined`
// before a single test runs.
// jsdom does not implement PointerEvent, so fireEvent.pointerDown falls back
// to a bare Event that drops clientX/clientY/pointerType. A tiny MouseEvent
// subclass restores the fields the games' pointer handlers read.
if (typeof window !== "undefined" && typeof window.PointerEvent === "undefined") {
    class PointerEventPolyfill extends window.MouseEvent {
        pointerType: string;
        constructor(type: string, init: PointerEventInit = {}) {
            super(type, init);
            this.pointerType = init.pointerType ?? "";
        }
    }
    window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

// jsdom does not implement window.scrollTo (App.tsx calls it on navigation).
// Without a stub every render spams "Not implemented: window.scrollTo".
if (typeof window !== "undefined" && typeof window.scrollTo !== "function") {
    window.scrollTo = (() => {}) as typeof window.scrollTo;
}

// jsdom's HTMLCanvasElement.getContext throws "Not implemented" without the
// `canvas` package. seo.test.ts treats a null context as "no text metrics in
// this environment" and skips the pixel-width assertion, so return null quietly.
if (typeof window !== "undefined" && typeof window.HTMLCanvasElement !== "undefined") {
    const canvasProto = window.HTMLCanvasElement.prototype;
    if (typeof canvasProto.getContext === "function") {
        canvasProto.getContext = (() => null) as typeof canvasProto.getContext;
    }
}

if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
    window.matchMedia = (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
    });
}
