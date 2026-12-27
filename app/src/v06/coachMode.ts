/** v0.7: how a selected passage is explained — one step at a time, or all at once. */
export type CoachMode = "step" | "all";

export const COACH_MODE_KEY = "rr.v07.coachMode";

export function readCoachMode(): CoachMode {
  try {
    return window.localStorage.getItem(COACH_MODE_KEY) === "all" ? "all" : "step";
  } catch {
    return "step";
  }
}

export function writeCoachMode(mode: CoachMode): void {
  try {
    window.localStorage.setItem(COACH_MODE_KEY, mode);
  } catch {
    /* storage is best-effort */
  }
}
