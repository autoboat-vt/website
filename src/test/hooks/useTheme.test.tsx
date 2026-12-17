import { fireEvent, render, screen } from "@testing-library/react";
import { useTheme } from "../../hooks/useTheme";

function ThemeProbe() {
    const { theme, toggleTheme } = useTheme();
    return (
        <div>
            <span data-testid="theme">{theme}</span>
            <button type="button" onClick={toggleTheme}>
                Toggle
            </button>
        </div>
    );
}

describe("useTheme", () => {
    const realMatchMedia = window.matchMedia;

    beforeEach(() => {
        localStorage.clear();
        document.documentElement.classList.remove("dark");
        document.documentElement.style.colorScheme = "";
    });

    afterEach(() => {
        window.matchMedia = realMatchMedia;
        jest.restoreAllMocks();
        localStorage.clear();
        document.documentElement.classList.remove("dark");
        document.documentElement.style.colorScheme = "";
    });

    it("syncs documentElement.classList and style.colorScheme on mount and toggle", () => {
        render(<ThemeProbe />);

        expect(screen.getByTestId("theme")).toHaveTextContent("light");
        expect(document.documentElement.classList.contains("dark")).toBe(false);
        expect(document.documentElement.style.colorScheme).toBe("light");

        fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
        expect(screen.getByTestId("theme")).toHaveTextContent("dark");
        expect(document.documentElement.classList.contains("dark")).toBe(true);
        expect(document.documentElement.style.colorScheme).toBe("dark");
        expect(localStorage.getItem("autoboat-theme")).toBe("dark");

        fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
        expect(screen.getByTestId("theme")).toHaveTextContent("light");
        expect(document.documentElement.classList.contains("dark")).toBe(false);
        expect(document.documentElement.style.colorScheme).toBe("light");
        expect(localStorage.getItem("autoboat-theme")).toBe("light");
    });

    it("respects an existing .dark root class on initial mount", () => {
        document.documentElement.classList.add("dark");
        render(<ThemeProbe />);

        expect(screen.getByTestId("theme")).toHaveTextContent("dark");
        expect(document.documentElement.style.colorScheme).toBe("dark");
    });

    it("does not throw when localStorage throws", () => {
        jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("blocked");
        });
        jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("blocked");
        });

        render(<ThemeProbe />);
        expect(screen.getByTestId("theme")).toHaveTextContent("light");
        fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
        expect(screen.getByTestId("theme")).toHaveTextContent("dark");
        expect(document.documentElement.style.colorScheme).toBe("dark");
    });

    it("reads initial dark theme from localStorage", () => {
        localStorage.setItem("autoboat-theme", "dark");
        render(<ThemeProbe />);

        expect(screen.getByTestId("theme")).toHaveTextContent("dark");
        expect(document.documentElement.classList.contains("dark")).toBe(true);
        expect(document.documentElement.style.colorScheme).toBe("dark");
    });

    it("reads initial light theme from localStorage even when prefers-color-scheme is dark", () => {
        localStorage.setItem("autoboat-theme", "light");
        window.matchMedia = jest.fn().mockImplementation((query: string) => ({
            matches: query === "(prefers-color-scheme: dark)",
            media: query,
            onchange: null,
            addListener: jest.fn(),
            removeListener: jest.fn(),
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            dispatchEvent: jest.fn(),
        }));

        render(<ThemeProbe />);

        expect(screen.getByTestId("theme")).toHaveTextContent("light");
        expect(document.documentElement.classList.contains("dark")).toBe(false);
        expect(document.documentElement.style.colorScheme).toBe("light");
    });

    it("falls back to matchMedia when localStorage has an invalid value", () => {
        localStorage.setItem("autoboat-theme", "sepia");
        window.matchMedia = jest.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: jest.fn(),
            removeListener: jest.fn(),
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            dispatchEvent: jest.fn(),
        }));

        render(<ThemeProbe />);

        expect(screen.getByTestId("theme")).toHaveTextContent("light");
        expect(document.documentElement.classList.contains("dark")).toBe(false);
        expect(document.documentElement.style.colorScheme).toBe("light");
    });

    it("falls back to prefers-color-scheme dark when localStorage is empty", () => {
        window.matchMedia = jest.fn().mockImplementation((query: string) => ({
            matches: query === "(prefers-color-scheme: dark)",
            media: query,
            onchange: null,
            addListener: jest.fn(),
            removeListener: jest.fn(),
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            dispatchEvent: jest.fn(),
        }));

        render(<ThemeProbe />);

        expect(window.matchMedia).toHaveBeenCalledWith("(prefers-color-scheme: dark)");
        expect(screen.getByTestId("theme")).toHaveTextContent("dark");
        expect(document.documentElement.classList.contains("dark")).toBe(true);
        expect(document.documentElement.style.colorScheme).toBe("dark");
    });
});
