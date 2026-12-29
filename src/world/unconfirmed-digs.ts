// A dig the server did not confirm: its error code, and how many in a row end the work that asked for them.

/** The code of the error of a dig whose block the server never removed. */
export const DIG_NOT_CONFIRMED = "[DIG_NOT_CONFIRMED]";

/**
 * Digs in a row, with no block confirmed dug or placed between them, after which no more are tried there. Each one
 * waits its dig time and 59 world ticks; a layer of a levelling holds up to 256 cells (cj1c 2026-12-29: one job asked
 * 218 cells and dug 4 in 37 minutes).
 */
export const UNCONFIRMED_DIG_LIMIT = 8;
