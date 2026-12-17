import { useEffect, useState } from "react";

export type Theme = "light" | "dark";

const STORAGE_KEY = "autoboat-theme";

function getInitialTheme(): Theme {
    if (typeof document !== "undefined" && document.documentElement.classList.contains("dark")) {
        return "dark";
    }
    if (typeof window !== "undefined") {
        try {
            const stored = localStorage.getItem(STORAGE_KEY);
            if (stored === "dark" || stored === "light") return stored;
        } catch {
            // Storage blocked (private mode / site data disabled).
        }
        if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
    }
    return "light";
}

export function useTheme() {
    const [theme, setTheme] = useState<Theme>(getInitialTheme);

    useEffect(() => {
        const root = document.documentElement;
        root.classList.toggle("dark", theme === "dark");
        root.style.colorScheme = theme;
        try {
            localStorage.setItem(STORAGE_KEY, theme);
        } catch {
            // Ignore storage errors when site storage is blocked or full.
        }
    }, [theme]);

    const toggleTheme = () => setTheme((prev) => (prev === "dark" ? "light" : "dark"));

    return { theme, toggleTheme };
}
