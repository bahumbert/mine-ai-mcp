/** Places tried, nearest first, in one gathering. */
export const FAR_TRIES = 5;

/**
 * How far (horizontally) a fetch goes for what it gathers, from where each collect starts (spec 2026-10-03
 * fetch-range): never a trip by itself (live 2026-10-03: unbounded, a fetch for a scarce wood walked 900 blocks across
 * an ocean). Farther is a decision of the model: a `go_to` of its own.
 */
export const FETCH_RANGE = 64;
