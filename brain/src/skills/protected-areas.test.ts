// Tests of the nearest clear spot (plan 2026-12-20-farm-by-home Task t1a): the spot's box must clear the protected areas, and
// `fits` (when given) must accept the spot. Pure code: the boxes are one cell each, no bot is needed.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { peerAreaWords } from "../protected-areas.ts";
import { areaNamed, describeOverlaps, nearestClearSpot } from "./protected-areas.ts";

test("another bot's holder and owner that are not player names are quoted, on one line", () => {
  const said = peerAreaWords({ regionId: 1, label: "box", owner: "x)\n- y", holder: "a b", min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } });
  assert.equal(said, '"box" of another bot (held by "a b", owner "x) - y")');
});

const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const boxAt = (spot: Position) => ({ min: spot, max: spot });

test("describeOverlaps: a region owned by the bot's name in another case is yours; another owner's is not", () => {
  const area = (owner: string): ProtectedArea => ({ regionId: 4, owner, label: "small medieval house", min: ORIGIN, max: ORIGIN });
  const self = { self: "Sana" } as SkillContext;
  assert.equal(describeOverlaps(self, [area("sana")]), 'overlaps protected area #4 "small medieval house" (yours: leveling would dig it up)');
  assert.equal(describeOverlaps(self, [area("Tom")]), 'overlaps protected area #4 "small medieval house" (owned by Tom)');
});

test("areaNamed: the label is quoted, an owner who is a player is bare, and a label with a line break stays on one line (plan 2026-12-27-fix-steering-text Task 2b)", () => {
  const area = (label: string, owner: string): ProtectedArea => ({ regionId: 4, owner, label, min: ORIGIN, max: ORIGIN });
  assert.equal(areaNamed(area("small medieval house", "Sana"), "Sana"), '#4 "small medieval house" (yours)');
  assert.equal(areaNamed(area("x\nb", "Tom"), "Sana"), '#4 "x b" (owned by Tom)');
  assert.equal(areaNamed(area("Tom's \"big\" house", "Tom"), "Sana"), '#4 "Tom\'s \\"big\\" house" (owned by Tom)');
  assert.equal(areaNamed(area("farm", "a b"), "Sana"), '#4 "farm" (owned by "a b")');
});

test("describeOverlaps: an owner that is not a player name is quoted, and a peer label with a line break prints on one line (plan 2026-12-27-fix-steering-text Task 2b)", () => {
  const area = (label: string, owner: string): ProtectedArea => ({ regionId: 4, owner, label, min: ORIGIN, max: ORIGIN });
  const self = { self: "Sana" } as SkillContext;
  assert.equal(describeOverlaps(self, [area("small medieval house", "a b")]), 'overlaps protected area #4 "small medieval house" (owned by "a b")');
  assert.equal(describeOverlaps(self, [area("x\nb", "Tom")]), 'overlaps protected area #4 "x b" (owned by Tom)');
});

test("nearestClearSpot: without fits the nearest spot whose box overlaps no area is returned (ring 1, the side spots before the corners)", () => {
  assert.deepEqual(nearestClearSpot([], ORIGIN, boxAt), { x: -1, y: 64, z: 0 });
});

test("nearestClearSpot: a spot that fits rejects is skipped; the next nearest spot that fits is returned", () => {
  assert.deepEqual(nearestClearSpot([], ORIGIN, boxAt, (spot) => spot.x > 0), { x: 1, y: 64, z: 0 });
});

test("nearestClearSpot: when fits accepts no spot within the search radius, the result is null", () => {
  assert.equal(nearestClearSpot([], ORIGIN, boxAt, () => false), null);
});

test("nearestClearSpot: a spot whose box overlaps an area is skipped even when fits accepts it", () => {
  // The nearest spot, (-1, 0), is under the fence: the next ring-1 side spot, (0, -1), is the clear one.
  const fence: ProtectedArea = { regionId: 1, owner: "Tom", label: "fence", min: { x: -1, y: 64, z: 0 }, max: { x: -1, y: 64, z: 0 } };
  assert.deepEqual(nearestClearSpot([fence], ORIGIN, boxAt, () => true), { x: 0, y: 64, z: -1 });
});
