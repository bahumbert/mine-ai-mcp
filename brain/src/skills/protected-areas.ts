// The protected areas a skill knows and checks: the nearest clear spot, how one is named, and the agent's list of them,
// kept in place by the skills that protect or release one; the overlap tests live in `protected-areas.ts`.
import { areaWords } from "../../../src/world/protected-regions.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { SITE_SEARCH } from "../building/house-site.ts";
import { describeOverlaps as describeAreas, LEVELING_LABEL, overlapsOf } from "../protected-areas.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

export { LEVELING_LABEL, overlapsOf, SITE_SEARCH };
export { overlapsBox as boxesOverlap } from "../protected-areas.ts";

/** Whether a row is a leveling job's margin: no house, land or light counts it (whose it is, the caller knows). */
export function isLevelingMargin(area: { readonly label: string }): boolean {
  return area.label.startsWith(LEVELING_LABEL);
}

/**
 * "#2 'farm' (yours)", "#1 'home' (owned by Tom)": an area named by its id, its label and whose it is (`self` is the bot's
 * name). A village row's label and owner are a sign's text: quoted, as the prompt's area lines quote them.
 */
export function areaNamed(area: ProtectedArea, self: string | undefined): string {
  const words = areaWords(area);
  const label = area.village === true ? JSON.stringify(area.label) : words.label;
  const owner = area.village === true ? JSON.stringify(area.owner) : words.owner;
  return `#${area.regionId} ${label} (${self !== undefined && sameOwner(area.owner, self) ? "yours" : `owned by ${owner}`})`;
}

/** {@link describeAreas}, with the bot's own rows told as yours whatever the case of the owner's name. */
export function describeOverlaps(context: SkillContext, overlapping: readonly ProtectedArea[]): string {
  const { self } = context;
  return describeAreas(context, self === undefined ? overlapping
    : overlapping.map((area) => area.holder === undefined && sameOwner(area.owner, self) ? { ...area, owner: self } : area));
}

/**
 * The spot nearest `origin`, at its height, whose box (`boxAt`) overlaps no protected area and that `fits` (when given)
 * accepts, within {@link SITE_SEARCH} blocks; null when none. Shared by houses (their door) and farm plots (their middle).
 */
export function nearestClearSpot(areas: readonly ProtectedArea[], origin: Position, boxAt: (spot: Position) => { readonly min: Position; readonly max: Position }, fits?: (spot: Position) => boolean): Position | null {
  for (let ring = 1; ring <= SITE_SEARCH; ring += 1) {
    const clear = ringSpots(origin, ring).find((spot) => fits?.(spot) !== false && overlapsOf(areas, boxAt(spot)).length === 0);
    if (clear !== undefined) return clear;
  }
  return null;
}

/** The spots on the square ring `ring` blocks around `origin`, at its height, nearest first. */
function ringSpots(origin: Position, ring: number): Position[] {
  const spots: Position[] = [];
  for (let dx = -ring; dx <= ring; dx += 1) {
    for (let dz = -ring; dz <= ring; dz += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) === ring) spots.push({ x: origin.x + dx, y: origin.y, z: origin.z + dz });
    }
  }
  return spots.sort((a, b) => Math.hypot(a.x - origin.x, a.z - origin.z) - Math.hypot(b.x - origin.x, b.z - origin.z));
}

export function noteArea(context: Pick<SkillContext, "areas">, area: ProtectedArea): void {
  if (context.areas === undefined) return;
  const index = context.areas.findIndex((known) => known.regionId === area.regionId);
  if (index === -1) context.areas.push(area);
  else context.areas[index] = area;
}
