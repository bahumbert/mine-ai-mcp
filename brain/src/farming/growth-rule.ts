// First-ripe crop timing from the Minecraft growth rule.
import type { FarmSize } from "./plot.ts";

/** The game default gamerule randomTickSpeed (our runs set 3: .agent/scripts/live-run/templates/setup.sh:182). */
export const RANDOM_TICK_SPEED = 3;

const SECTION_BLOCKS = 4_096;
const TICKS_PER_MINUTE = 1_200;
const SURROUNDING_OFFSETS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1], [0, 1],
  [1, -1], [1, 0], [1, 1],
] as const;

/** The fastest cell's stages per minute at 20 tps over a square plot of one crop around one water cell. */
export function fastestPace(size: FarmSize, watered: boolean): number {
  const half = (size - 1) / 2;
  let fastest = 0;
  for (let x = -half; x <= half; x += 1) {
    for (let z = -half; z <= half; z += 1) {
      if (x === 0 && z === 0) continue;
      fastest = Math.max(fastest, cellPace(x, z, half, watered));
    }
  }
  return fastest;
}

/** Dry only when a tend saw no water on the plot and dry farmland. */
export function isWatered(after: { readonly water?: number; readonly dryFarmland?: number }): boolean {
  return !(after.water === 0 && (after.dryFarmland ?? 0) > 0);
}

/** Near-minutes after a tend until its first cell may be ripe. */
export function firstRipeIn(size: FarmSize, watered: boolean, stage: number, ripeAge: number): number {
  const remaining = ripeAge - stage;
  if (remaining <= 0) return 0;
  return Math.max(0, (remaining - Math.sqrt(remaining)) / fastestPace(size, watered));
}

/** Stages per minute for one crop cell from the farmland and crops around it. */
function cellPace(x: number, z: number, half: number, watered: boolean): number {
  const moisture = watered ? 3 : 1;
  let growth = 1 + moisture;
  let diagonalCrop = false;
  let horizontalCrop = false;
  let verticalCrop = false;
  for (const [dx, dz] of SURROUNDING_OFFSETS) {
    const neighbourX = x + dx;
    const neighbourZ = z + dz;
    if (isCropCell(neighbourX, neighbourZ, half)) {
      growth += moisture / 4;
      if (dx === 0) verticalCrop = true;
      else if (dz === 0) horizontalCrop = true;
      else diagonalCrop = true;
    }
  }
  if (diagonalCrop || (horizontalCrop && verticalCrop)) growth /= 2;
  const chance = 1 / (Math.floor(25 / growth) + 1);
  return RANDOM_TICK_SPEED / SECTION_BLOCKS * chance * TICKS_PER_MINUTE;
}

/** Whether a plot coordinate is a crop cell rather than the middle water cell. */
function isCropCell(x: number, z: number, half: number): boolean {
  return Math.abs(x) <= half && Math.abs(z) <= half && (x !== 0 || z !== 0);
}
