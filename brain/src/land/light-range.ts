// How far the bot reads or lights its land: a constant of its own, so `land/plots.ts` reads it without importing the
// light plan, which imports the plots (plan 2026-12-22-level6-d-fixes-brain B11).

/** How far (blocks, horizontal) from the door the bot reads or lights its home. */
export const HOME_LIGHT_RANGE = 48;
