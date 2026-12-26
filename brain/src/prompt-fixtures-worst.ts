// Test inputs of the brain's prompts at their worst: the goal prompt's caring hints, farm hints and pen lines (test-only).
import { caringNeeds } from "./caring.ts";
import { findOpportunities, type Opportunity } from "./opportunities.ts";
import type { GoalInput } from "./mind.ts";
import type { KnownPen } from "./memory.ts";
import type { Position } from "./runtime-client.ts";
import { filler, goalP50 } from "./prompt-fixtures.ts";

/** The goal prompt's caring hints at their worst, shared by goalWorst and goalWorstApart (the bench measures both, plus goalWorstSafety, in `fixturePrompts` of .agent/bench/prompt-cases.ts): the home, bed, chest and light needs, armour, craftable gear. */
export function worstCaring() {
  const home = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: false, unfinished: false, ranged: null,
    smallHouse: (["foundation", "floor", "wall", "roof"] as const).map((role) => ({ role, count: 999 })),
    carriedBlocks: Array.from({ length: 5 }, (_, index) => ({ name: filler(24, `block${index}`), count: 999 })),
  }, 2);
  // The gear hints at their worst: four better worn-slot entries, four craftable entries needing a table (one per slot,
  // the hand left to the weapon need), and the first armour piece once its raw iron is smelted (the feet, empty; 327
  // characters against 225 for the old six-entry list, which named two slots twice and so could take no piece).
  // The names are fillers of a real item name's length (16 characters), not game names: the length is what the ledger measures.
  const gearName = (seed: string) => filler(16, seed).replaceAll(" ", "_");
  const gearSnapshot = {
    ...goalP50().snapshot,
    armourNext: [{ slot: "feet" as const, item: gearName("piece"), table: true, missing: [], smelt: [{ item: gearName("raw"), count: 8 }] }],
    gearBetter: [
      { slot: "head" as const, item: gearName("better0"), sourceSlot: 3 },
      { slot: "torso" as const, item: gearName("better1"), sourceSlot: 4 },
      { slot: "legs" as const, item: gearName("better2"), sourceSlot: 5 },
      { slot: "feet" as const, item: gearName("better3"), sourceSlot: 6 },
    ],
    gearCraftable: [
      { slot: "head" as const, item: gearName("craft0"), table: true },
      { slot: "torso" as const, item: gearName("craft1"), table: true },
      { slot: "legs" as const, item: gearName("craft2"), table: true },
      { slot: "off-hand" as const, item: gearName("craft3"), table: true },
    ],
  };
  const gear = caringNeeds({ snapshot: gearSnapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [] }, 1);
  const armour = gear.find((need) => need.kind === "armour_unworn")!;
  const craftable = gear.find((need) => need.kind === "gear_craftable")!;
  // The chest need at its worst: an own home with no chest in its box, and the longest craft clause (three missing items,
  // fillers of a real item name's length: the length is what the ledger measures).
  const chest = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [],
    chest: { item: gearName("chest0"), homeChests: 0, craft: { status: "missing_materials", missing: [0, 1, 2].map((index) => ({ item: gearName(`plank${index}`), count: 8 })) } },
  }, 1).find((need) => need.kind === "chest")!;
  // The inside light at its worst: no torch carried, the craft clause with three missing items (fillers, as the chest's).
  const light = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [],
    homeLight: { interiorUncovered: 3, areaUncovered: null, block: null, lightBlock: "torch", craft: `{"skill":"get_items","items":[{"item":"torch","count":8}]} gets the ${[0, 1, 2].map((index) => `8 ${gearName(`stick${index}`)}`).join(", ")} and makes them` },
  }, 1).find((need) => need.kind === "home_light")!;
  return { home: home.filter((need) => need.kind === "home" || need.kind === "bed"), armour, craftable, chest, light, gearName };
}

/** Four drawn activity hints of 230 characters each. */
export const farmHints = () => Array.from({ length: 4 }, (_, index) => ({ activities: ["farming" as const], text: filler(230, `farm${index}`) }));

/**
 * The pen line at its longest (plan 2026-12-14-animal-farm-herd e4): four kinds of 20-character names, adults and young,
 * the gate open, two gates and three fences missing, a previous census with fewer of each kind, and a gate 424 blocks off
 * on the diagonal (300 on each axis: three digits of distance). Found by the real finder, so the fixture is the line the goal prompt gets.
 */
export function penWorst(): Opportunity[] {
  const snapshot = goalP50().snapshot;
  const { x, y, z } = snapshot.position;
  return ranchingHints(snapshot, [worstPen({ x: x + 300, y, z: z + 300 })]);
}

/** The census the worst pen line is made of: four 20-character kinds, adults and young, gate open, two gates and three fences missing, one fewer per kind, seen at {@link WORST_PEN_SEEN}. */
const WORST_PEN_SEEN = "2026-12-19T10:00:00.000Z";

/** A ready pen at `gate` whose census has every clause of the pen line, for the kinds numbered `kinds` (four by default); `animal` makes it a pen for one kind. */
function worstPen(gate: Position, animal?: string, kinds: readonly number[] = [0, 1, 2, 3]): KnownPen {
  const animals = kinds.map((index) => ({ name: filler(20, `kind${index}`), adults: 5 - (index % 4), young: index % 4 }));
  const census = { seenAt: WORST_PEN_SEEN, changedAt: WORST_PEN_SEEN, animals, gateOpen: true, gateMissing: 2, gone: 3 };
  const previous = { ...census, animals: animals.map((kind) => ({ ...kind, adults: kind.adults + 1 })) };
  return { state: "ready", box: { min: gate, max: gate }, gate, facing: "north", size: 5, dimension: "overworld", madeAt: WORST_PEN_SEEN, homeDoor: gate, gates: 2, census, previous, ...(animal !== undefined && { animal }) };
}

/** The ranching hints the real finder makes for these pens, three minutes after their census: what the goal prompt gets. */
function ranchingHints(snapshot: GoalInput["snapshot"], pens: readonly KnownPen[]): Opportunity[] {
  return findOpportunities({ now: Date.parse(WORST_PEN_SEEN) + 3 * 60_000, snapshot, farms: [], unfinished: null, ownHome: true, houseShortfall: [], smallHouse: [], carriedBlocks: [], temporaryHouse: null, penNotes: pens }, [], []).filter((hint) => hint.activities.includes("ranching"));
}

/**
 * The several-pens line at its longest (plan 2026-12-21-several-pens Task 2): four pens, each for a kind with a
 * 20-character name and two kinds of 20-character names (the most a part names, the next pen sharing one), with every
 * clause, so the line has the head with four kinds summed and one more, three parts and the `1 more pen` tail, the gates
 * 424 blocks off on the diagonal.
 */
export function pensWorst(): Opportunity[] {
  const snapshot = goalP50().snapshot;
  const { x, y, z } = snapshot.position;
  return ranchingHints(snapshot, Array.from({ length: 4 }, (_, index) => worstPen({ x: x + 300 + index, y, z: z + 300 + index }, filler(20, `pen${index}`), [index, index + 1])));
}
