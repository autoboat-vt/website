import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App, { RouteErrorBoundary } from "../App";

describe("App shell", () => {
    it("renders a skip-to-main-content link before the header", () => {
        const { container } = render(
            <MemoryRouter initialEntries={["/"]}>
                <App />
            </MemoryRouter>,
        );

        const skipLink = screen.getByRole("link", { name: "Skip to main content" });
        expect(skipLink).toHaveAttribute("href", "#main-content");
        expect(skipLink).toHaveClass("skip-link");

        const header = container.querySelector("header");
        expect(header).not.toBeNull();
        if (header) {
            expect(skipLink.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        }
    });

    it("provides a focusable #main-content landmark target", () => {
        render(
            <MemoryRouter initialEntries={["/"]}>
                <App />
            </MemoryRouter>,
        );

        const main = screen.getByRole("main");
        expect(main).toHaveAttribute("id", "main-content");
        expect(main).toHaveAttribute("tabindex", "-1");

        main.focus();
        expect(document.activeElement).toBe(main);
    });
});

function Bomb({ shouldThrow }: { shouldThrow: boolean }) {
    if (shouldThrow) {
        throw new Error("boom");
    }
    return <div>Healthy child</div>;
}

describe("RouteErrorBoundary", () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("renders healthy children when no error occurs", () => {
        render(
            <RouteErrorBoundary>
                <Bomb shouldThrow={false} />
            </RouteErrorBoundary>,
        );

        expect(screen.getByText("Healthy child")).toBeInTheDocument();
        expect(screen.queryByText("Something went wrong")).toBeNull();
    });

    it("renders fallback UI with Reload page button when a child throws", () => {
        jest.spyOn(console, "error").mockImplementation(() => {});

        render(
            <RouteErrorBoundary>
                <Bomb shouldThrow />
            </RouteErrorBoundary>,
        );

        expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
        const reloadButton = screen.getByRole("button", { name: "Reload page" });
        expect(reloadButton).toBeInTheDocument();
        fireEvent.click(reloadButton);
    });

    it("resets error state when the key prop changes", () => {
        jest.spyOn(console, "error").mockImplementation(() => {});

        const { rerender } = render(
            <RouteErrorBoundary key="/broken">
                <Bomb shouldThrow />
            </RouteErrorBoundary>,
        );

        expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();

        rerender(
            <RouteErrorBoundary key="/recovered">
                <Bomb shouldThrow={false} />
            </RouteErrorBoundary>,
        );

        expect(screen.getByText("Healthy child")).toBeInTheDocument();
        expect(screen.queryByText("Something went wrong")).toBeNull();
    });
});
