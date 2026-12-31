// Tests the bed need's hunt recommendation: a refused hunt's walk (hunt-walk.ts) goes to no cave place (Task 4), so a cave-only animal is not recommended.
import test from "node:test";
import assert from "node:assert/strict";
import { findCaringNeeds, type CaringFacts } from "./caring-finders.ts";
import { snapshotWith } from "./prompt-fixtures.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import { describePlaces, type SightingPlace } from "#src/world/sighting-words.js";

const facts = (snapshot = snapshotWith([])): CaringFacts => ({ snapshot, ownHome: false, unfinished: false, ranged: null });
const need = (f: CaringFacts, kind: string) => findCaringNeeds(f).filter((entry) => entry.kind === kind);

const BED_BASE = "you carry no bed; your respawn point is world spawn 912 blocks away";
const BED_TAKES = "a white_bed takes 3 white_wool, 3 oak_planks";
const sheep = (loaded: number, sightings: readonly SightingPlace[] = []): MobSource => ({ mob: "sheep", chance: 1, hostile: false, loaded, sightings: [...sightings] });
const surfaceSheep: SightingPlace = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
const caveSheep: SightingPlace = { x: 40, y: 30, z: 12, distance: 20, minutesAgo: 2, count: 1, caveDepth: 20 };

/** The bed need's facts: a recipe whose wool comes from `from`, hunted through `hunt`, with no wool carried. */
function bedWith(from: MobSource, hunt: MobSource | null): CaringFacts {
  return {
    ...facts({ ...snapshotWith([]), respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 912 } }),
    bed: { item: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }], mobs: [{ item: "white_wool", count: 3, from, hunt }] },
  };
}
const bedText = (f: CaringFacts) => need(f, "bed")[0]?.text;
const RECOMMEND = "; hunting sheep for the 3 white_wool is strongly recommended";

test("a hunt is recommended only for a loaded animal or a surface place; a cave place alone is named with no recommendation", () => {
  const cases: readonly [label: string, from: MobSource, expected: string][] = [
    ["a cave place only", sheep(0, [caveSheep]), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: ${describePlaces("sheep", [caveSheep])}`],
    ["a cave and a surface place", sheep(0, [caveSheep, surfaceSheep]), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: ${describePlaces("sheep", [caveSheep, surfaceSheep])}${RECOMMEND}`],
    ["loaded, with a cave place", sheep(2, [caveSheep]), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: 2 loaded${RECOMMEND}`],
  ];
  for (const [label, from, expected] of cases) {
    assert.equal(bedText(bedWith(from, from)), expected, label);
  }
});
