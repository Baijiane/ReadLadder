/**
 * v0.8 home hero preference: which document the library's big cobalt card shows.
 * `recent` = most recently opened document (default), `newest` = most recently imported.
 */
export type HomeHero = "recent" | "newest";

export const HOME_HERO_KEY = "rr.v08.homeHero";

export function readHomeHero(): HomeHero {
  try {
    return localStorage.getItem(HOME_HERO_KEY) === "newest" ? "newest" : "recent";
  } catch {
    return "recent";
  }
}

export function writeHomeHero(value: HomeHero): void {
  try {
    localStorage.setItem(HOME_HERO_KEY, value);
  } catch {
    /* storage may be unavailable; the in-memory state still applies */
  }
}
