import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Home from "../../pages/Home";

describe("Home page", () => {
    it("marks decorative scroll arrow, subteam dots, and CTA button icon as aria-hidden", () => {
        const { container } = render(
            <MemoryRouter>
                <Home />
            </MemoryRouter>,
        );

        expect(container.querySelector(".hero__scroll-arrow")).toHaveAttribute("aria-hidden", "true");

        const dots = container.querySelectorAll(".subteam-badge__dot");
        expect(dots).toHaveLength(4);
        for (const dot of dots) {
            expect(dot).toHaveAttribute("aria-hidden", "true");
        }

        const btnIcon = container.querySelector(".btn__icon");
        expect(btnIcon).toHaveAttribute("aria-hidden", "true");
    });
});
