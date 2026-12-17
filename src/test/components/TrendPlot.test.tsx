import { render, screen } from "@testing-library/react";
import TrendPlot from "../../components/TrendPlot";
import type { BoatSample } from "../../hooks/useBoatHistory";

describe("TrendPlot", () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("renders empty state when samples are undefined or empty", () => {
        const { container, rerender } = render(
            <TrendPlot samples={undefined} field="speed" label="Speed" unit="kn" color="#861f41" />,
        );

        expect(screen.getByText("Speed")).toBeInTheDocument();
        expect(screen.getByText("No data yet")).toBeInTheDocument();
        expect(screen.getByRole("img", { name: "Speed trend over the last 5 minutes" })).toBeInTheDocument();
        expect(container.querySelector("polyline")).toBeNull();
        expect(container.querySelector(".trend-plot__current")).toBeNull();

        rerender(<TrendPlot samples={[]} field="speed" label="Speed" unit="kn" color="#861f41" />);
        expect(screen.getByText("No data yet")).toBeInTheDocument();
    });

    it("filters out stale samples older than 5 minutes and samples missing the target field", () => {
        const now = 10_000_000;
        jest.spyOn(Date, "now").mockReturnValue(now);

        const samples: BoatSample[] = [
            { t: now - 5 * 60 * 1000 - 1, speed: 9.9, distance: 10 },
            { t: now - 60_000, distance: 25 },
        ];

        const { rerender } = render(
            <TrendPlot samples={samples} field="speed" label="Speed" unit="m/s" color="#861f41" />,
        );

        expect(screen.getByText("No data yet")).toBeInTheDocument();

        rerender(
            <TrendPlot
                samples={[...samples, { t: now - 10_000, speed: 4.2 }]}
                field="speed"
                label="Speed"
                unit="m/s"
                color="#861f41"
            />,
        );

        expect(screen.queryByText("No data yet")).toBeNull();
        expect(screen.getByText("4.2 m/s")).toBeInTheDocument();
    });

    it("pads y-range for a single sample and flat series without NaN SVG coordinates", () => {
        const now = 10_000_000;
        jest.spyOn(Date, "now").mockReturnValue(now);

        const singleSample: BoatSample[] = [{ t: now - 30_000, distance: 0 }];
        const { container, rerender } = render(
            <TrendPlot samples={singleSample} field="distance" label="Distance" unit="m" color="#e5751f" />,
        );

        const checkSvg = () => {
            const polyline = container.querySelector("polyline");
            const path = container.querySelector("path");
            const circle = container.querySelector("circle");
            expect(polyline).not.toBeNull();
            expect(path).not.toBeNull();
            expect(circle).not.toBeNull();

            const pointsAttr = polyline?.getAttribute("points") ?? "";
            const dAttr = path?.getAttribute("d") ?? "";
            const cx = Number(circle?.getAttribute("cx"));
            const cy = Number(circle?.getAttribute("cy"));

            expect(pointsAttr).not.toContain("NaN");
            expect(dAttr).not.toContain("NaN");
            expect(Number.isFinite(cx)).toBe(true);
            expect(Number.isFinite(cy)).toBe(true);
        };

        checkSvg();
        expect(screen.getByText("1.0")).toBeInTheDocument();
        expect(screen.getByText("-1.0")).toBeInTheDocument();

        const flatSeries: BoatSample[] = [
            { t: now - 120_000, distance: 20 },
            { t: now - 60_000, distance: 20 },
            { t: now, distance: 20 },
        ];
        rerender(<TrendPlot samples={flatSeries} field="distance" label="Distance" unit="m" color="#e5751f" />);

        checkSvg();
        expect(screen.getByText("22.0")).toBeInTheDocument();
        expect(screen.getByText("18.0")).toBeInTheDocument();
    });

    it("renders axis labels and applies convert and decimals formatting", () => {
        const now = 10_000_000;
        jest.spyOn(Date, "now").mockReturnValue(now);

        const samples: BoatSample[] = [
            { t: now - 120_000, speed: 1 },
            { t: now - 60_000, speed: 3 },
        ];

        render(
            <TrendPlot
                samples={samples}
                field="speed"
                label="Speed"
                unit="kn"
                color="#861f41"
                convert={(mps) => mps * 2}
                decimals={2}
            />,
        );

        expect(screen.getByText("6.00 kn")).toBeInTheDocument();
        expect(screen.getByText("6.40")).toBeInTheDocument();
        expect(screen.getByText("1.60")).toBeInTheDocument();
        expect(screen.getByText("\u22125m")).toBeInTheDocument();
        expect(screen.getByText("now")).toBeInTheDocument();
    });
});
