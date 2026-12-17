import { renderHook } from "@testing-library/react";
import { useBoatHistory } from "../../hooks/useBoatHistory";
import type { BoatWithPosition } from "../../lib/telemetry";

function makeBoat(
    id: number,
    opts: {
        position?: { lat: number; lng: number } | null;
        speed?: number;
        distance?: number;
    } = {},
): BoatWithPosition {
    return {
        instance: {
            instance_id: id,
            instance_identifier: `boat-${id}`,
            user: "tester",
            current_config_hash: "hash",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
        },
        status:
            opts.speed !== undefined || opts.distance !== undefined
                ? {
                      latitude: 37.22,
                      longitude: -80.41,
                      speed: opts.speed,
                      distance_to_next_waypoint: opts.distance,
                  }
                : null,
        lastUpdated: 1000,
        position: opts.position === undefined ? { lat: 37.22, lng: -80.41 } : opts.position,
        waypoints: null,
    };
}

describe("useBoatHistory", () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("does nothing when lastUpdated is null", () => {
        const boats = [makeBoat(1, { speed: 2.5, distance: 100 })];
        const { result } = renderHook(() => useBoatHistory(boats, null));

        expect(result.current.size).toBe(0);
    });

    it("appends samples only for boats with a position", () => {
        jest.spyOn(Date, "now").mockReturnValue(1_000_000);
        const boats = [
            makeBoat(1, { speed: 3.2, distance: 42.5 }),
            makeBoat(2, { position: null, speed: 1.0, distance: 10 }),
        ];

        const { result } = renderHook(() => useBoatHistory(boats, 1_000_000));

        expect(result.current.get(1)).toEqual([{ t: 1_000_000, speed: 3.2, distance: 42.5 }]);
        expect(result.current.has(2)).toBe(false);
    });

    it("dedupes when re-rendered with the same lastUpdated", () => {
        const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
        const initialBoats = [makeBoat(1, { speed: 1.5, distance: 50 })];

        const { result, rerender } = renderHook(
            ({ boats, lastUpdated }: { boats: BoatWithPosition[]; lastUpdated: number | null }) =>
                useBoatHistory(boats, lastUpdated),
            { initialProps: { boats: initialBoats, lastUpdated: 1_000_000 } },
        );

        expect(result.current.get(1)).toHaveLength(1);

        nowSpy.mockReturnValue(1_003_000);
        rerender({
            boats: [makeBoat(1, { speed: 2.5, distance: 40 })],
            lastUpdated: 1_000_000,
        });

        expect(result.current.get(1)).toEqual([{ t: 1_000_000, speed: 1.5, distance: 50 }]);
    });

    it("trims samples older than 5 minutes", () => {
        const t0 = 1_000_000;
        const nowSpy = jest.spyOn(Date, "now").mockReturnValue(t0);
        const { result, rerender } = renderHook(
            ({ boats, lastUpdated }: { boats: BoatWithPosition[]; lastUpdated: number | null }) =>
                useBoatHistory(boats, lastUpdated),
            { initialProps: { boats: [makeBoat(1, { speed: 1.0 })], lastUpdated: t0 } },
        );

        const t1 = t0 + 4 * 60 * 1000;
        nowSpy.mockReturnValue(t1);
        rerender({ boats: [makeBoat(1, { speed: 2.0 })], lastUpdated: t1 });
        expect(result.current.get(1)).toHaveLength(2);

        const t2 = t0 + 5 * 60 * 1000 + 1;
        nowSpy.mockReturnValue(t2);
        rerender({ boats: [makeBoat(1, { speed: 3.0 })], lastUpdated: t2 });

        expect(result.current.get(1)).toEqual([
            { t: t1, speed: 2.0, distance: undefined },
            { t: t2, speed: 3.0, distance: undefined },
        ]);
    });

    it("removes boats that disappeared from the fleet", () => {
        const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
        const { result, rerender } = renderHook(
            ({ boats, lastUpdated }: { boats: BoatWithPosition[]; lastUpdated: number | null }) =>
                useBoatHistory(boats, lastUpdated),
            {
                initialProps: {
                    boats: [makeBoat(1, { speed: 1.0 }), makeBoat(2, { speed: 2.0 })],
                    lastUpdated: 1_000_000,
                },
            },
        );

        expect(result.current.has(1)).toBe(true);
        expect(result.current.has(2)).toBe(true);

        nowSpy.mockReturnValue(1_003_000);
        rerender({
            boats: [makeBoat(1, { speed: 1.5 })],
            lastUpdated: 1_003_000,
        });

        expect(result.current.has(1)).toBe(true);
        expect(result.current.has(2)).toBe(false);
    });
});
