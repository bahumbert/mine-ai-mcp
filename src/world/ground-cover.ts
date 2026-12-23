/**
 * Ground cover by the game's block tags: what a player clears off soil without a thought, the replaceable plants (grass,
 * ferns, snow layers) and the flowers, saplings never (the flowers tag holds the mangrove propagule too). Shared by the
 * tend, which clears it, and the farm's growth, whose ring it does not block.
 */
export function isGroundCoverTags(tags: readonly string[]): boolean {
  return !tags.includes("saplings") && (tags.includes("replaceable") || tags.includes("flowers"));
}
