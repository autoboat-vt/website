/**
 * Shared team, giving, and subteam constants used across public pages and the footer.
 *
 * Kept free of `galleryImages.ts` imports so eager pages like Home do not pull
 * the curated gallery metadata into the initial bundle.
 */

export const VT_GIVING_URL =
    "https://giving.adv.vt.edu/gift?fund=821082&amt=25&frequency=onetime&desc=AutoBoat%20Design%20Team";

export const TEAM_EMAIL = "autoboat@vt.edu";
export const TEAM_MAILTO = `mailto:${TEAM_EMAIL}`;

export type SubteamId = "software" | "electronics" | "mechanical" | "business";

export interface SubteamMeta {
    id: SubteamId;
    label: string;
    dot: SubteamId;
}

export const SUBTEAM_META: readonly SubteamMeta[] = [
    { id: "software", label: "Software", dot: "software" },
    { id: "electronics", label: "Electronics", dot: "electronics" },
    { id: "mechanical", label: "Mechanical", dot: "mechanical" },
    { id: "business", label: "Business", dot: "business" },
];
