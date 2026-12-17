import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SUBTEAM_META, TEAM_EMAIL, TEAM_MAILTO, VT_GIVING_URL } from "../../lib/team";

describe("shared team and giving constants", () => {
    it("exports the VT giving URL and team contact email/mailto", () => {
        expect(VT_GIVING_URL).toBe(
            "https://giving.adv.vt.edu/gift?fund=821082&amt=25&frequency=onetime&desc=AutoBoat%20Design%20Team",
        );
        expect(TEAM_EMAIL).toBe("autoboat@vt.edu");
        expect(TEAM_MAILTO).toBe("mailto:autoboat@vt.edu");
    });

    it("lists all four subteams in display order", () => {
        expect(SUBTEAM_META).toEqual([
            { id: "software", label: "Software", dot: "software" },
            { id: "electronics", label: "Electronics", dot: "electronics" },
            { id: "mechanical", label: "Mechanical", dot: "mechanical" },
            { id: "business", label: "Business", dot: "business" },
        ]);
    });

    it("does not import galleryImages so eager Home stays lean", () => {
        const source = readFileSync(resolve(__dirname, "../../lib/team.ts"), "utf8");
        expect(source).not.toMatch(/\bfrom\s+["'][^"']*galleryImages/);
        expect(source).not.toMatch(/\bimport\b[^;]*SUBTEAM_IMAGES/);
    });
});
