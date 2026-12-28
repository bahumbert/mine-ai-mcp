// A leveling job's margin: the region it sets aside while it works, left behind if the job is killed. It is no ground.

/** The label of the region a leveling job sets aside (the label is the one fact of the row that tells it). */
export const LEVELING_LABEL = "leveling ";

/**
 * Whether a row is a leveling job's margin: its bot's own row, and no house, land or light counts it (whose it is, the
 * caller knows). A row read with no label is none.
 */
export function isLevelingMargin(row: { readonly label?: string | undefined }): boolean {
  return row.label?.startsWith(LEVELING_LABEL) === true;
}
