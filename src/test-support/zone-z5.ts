/**
 * The layout of village run Z5 (28 Dec), its x and z as stored and the doors' row moved from 102 to 64: Dirk's and
 * Ayla's homes, Ayla's two farms and pen, and the free house Ayla built for a newcomer beside that pen. The sign of
 * that house is read as a claim of "newcomer", whose 9 x 9 square shares column 249 with the pen's plot.
 */
import { Vec3 } from "vec3";
import { claim, farmAt, p, ringAt, type Point } from "./zone-fixtures.js";

/** A claim as the sign watch reads a small house: the 9 x 9 square on its door, the sign where the run saw it. */
function smallClaim(owner: string, door: Point, sign: Point) {
  return { ...claim(owner, door), sign, min: p(door.x - 4, door.y - 4, door.z - 4), max: p(door.x + 4, door.y + 10, door.z + 4) };
}

const DIRK = smallClaim("Dirk", p(235, 64, 387), p(236, 64, 386));
const AYLA_Z5 = smallClaim("Ayla", p(256, 64, 384), p(255, 64, 385));
const NEWCOMER = smallClaim("newcomer", p(245, 64, 399), p(246, 64, 398));
const FARM_EAST = p(273, 63, 383);
const FARM_NORTH = p(252, 63, 367);
/** The pen's ring, its two gates on the north side as in the run; its middle is (256, 402). */
const RING = { ...ringAt(p(251, 64, 397), 261, 407), "257,64,397": "oak_fence_gate" };

export const Z5 = {
  claims: [DIRK, AYLA_Z5, NEWCOMER],
  NEWCOMER,
  AYLA_PEN: p(256, 64, 402),
  FARM_EAST,
  FARM_NORTH,
  /** The fence the run's hunt dug. */
  DUG_FENCE: p(261, 64, 404),
  cells: { ...RING, ...farmAt(FARM_EAST), ...farmAt(FARM_NORTH) },
  feet: new Vec3(245, 64, 390),
};
