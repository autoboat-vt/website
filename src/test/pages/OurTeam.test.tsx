import { render } from "@testing-library/react";
import OurTeam from "../../pages/OurTeam";

describe("OurTeam page", () => {
    it("marks decorative subteam dots and section dividers as aria-hidden", () => {
        const { container } = render(<OurTeam />);

        const dots = container.querySelectorAll(".subteam-badge__dot");
        expect(dots.length).toBeGreaterThan(0);
        for (const dot of dots) {
            expect(dot).toHaveAttribute("aria-hidden", "true");
        }

        const hairlines = container.querySelectorAll(".fleet-section-title span.h-px");
        expect(hairlines.length).toBeGreaterThan(0);
        for (const line of hairlines) {
            expect(line).toHaveAttribute("aria-hidden", "true");
        }
    });

    it("lazy-loads subteam gallery images with async decoding", () => {
        const { container } = render(<OurTeam />);

        const imgs = Array.from(container.querySelectorAll(".gallery img"));
        expect(imgs.length).toBeGreaterThan(0);
        for (const img of imgs) {
            expect(img).toHaveAttribute("loading", "lazy");
            expect(img).toHaveAttribute("decoding", "async");
        }
    });
});
