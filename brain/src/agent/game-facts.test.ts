// Material activities track live sources while static block tags stay cached.
import assert from "node:assert/strict";
import test from "node:test";
import { BREED_FOOD_MIN } from "#src/actions/breed-animals/contract.js";
import type { MobSource, MobWhereabouts } from "../gathering/mob-source.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { FakeRuntime } from "../testing.ts";
import { GameFacts, type RanchFacts } from "./game-facts.ts";
import { getsAnimalUses, newWork, type SituationState } from "./work.ts";

test("breedableNear: a kind is breedable near only when some mob group carries the runtime's breedable fact (what the agent passes as canBreed; plan 2026-12-14-animal-breeding Task 10)", () => {
  const facts = new GameFacts(new FakeRuntime(), () => {});
  const cows = { name: "cow", kind: "animal" as const, hostile: false, count: 3, distance: 6 };
  assert.equal(facts.breedableNear({ mobs: [] }), false);
  assert.equal(facts.breedableNear({ mobs: [cows] }), false, "an older runtime, or no food carried: no fact");
  assert.equal(facts.breedableNear({ mobs: [cows, { ...cows, name: "pig", breedable: { food: "carrot", carried: 2, adults: 2 } }] }), true);
});

/** Wool can be crafted from string; beef and cod have no block or recipe source. */
function materialRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = { white_wool: { makes: 1, needs: [{ item: "string", count: 4 }] } };
  runtime.dropSources = { ...runtime.dropSources, white_wool: [], beef: [], cod: [] };
  return runtime;
}

for (const change of ["loaded", "biomes"] as const) {
  test(`material activities follow current hunt eligibility (${change})`, async () => {
    const runtime = materialRuntime();
    const facts = new GameFacts(runtime, () => {});
    const sheep: MobSource = { mob: "sheep", chance: 1, hostile: false, loaded: 0, biomes: [] };
    const items = [{ item: "white_wool", count: 3 }];
    runtime.mobDrops = { white_wool: [sheep] };
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "crafting" }]);
    runtime.mobDrops = { white_wool: [{ ...sheep, ...(change === "loaded" ? { loaded: 1 } : { biomes: ["plains"] }) }] };
    if (change === "loaded") {
      const independent = new GameFacts(runtime, () => {});
      assert.deepEqual(await independent.withActivities(items), [{ ...items[0], activity: "hunting" }]);
    }
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "hunting" }]);
    runtime.mobDrops = { white_wool: [sheep] };
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "crafting" }]);
  });
}

test("material activities refresh the dolphin margin at the fight boundary", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const dolphin: MobSource = { mob: "dolphin", chance: 1, hostile: false, loaded: 1, biomes: [], fight: { margin: 1.49, fightMargin: 1.5, estimate: "species" } };
  runtime.mobDrops = { cod: [dolphin] };
  assert.deepEqual(await facts.withActivities([{ item: "cod", count: 1 }]), []);
  runtime.mobDrops = { cod: [{ ...dolphin, fight: { ...dolphin.fight!, margin: 1.5 } }] };
  assert.deepEqual(await facts.withActivities([{ item: "cod", count: 1 }]), [{ item: "cod", count: 1, activity: "hunting" }]);
});

test("a material with no source can become hunting on the same facts instance", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const cow: MobSource = { mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: [] };
  runtime.mobDrops = { beef: [cow] };
  assert.deepEqual(await facts.withActivities([{ item: "beef", count: 2 }]), []);
  runtime.mobDrops = { beef: [{ ...cow, loaded: 1 }] };
  assert.deepEqual(await facts.withActivities([{ item: "beef", count: 2 }]), [{ item: "beef", count: 2, activity: "hunting" }]);
});

test("duplicate material rows preserve order and counts with one derivation per invocation", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const needs = runtime.craftingNeeds.bind(runtime);
  const asked: string[] = [];
  runtime.craftingNeeds = async (items, prefer) => { asked.push(...items.map(({ item }) => item)); return needs(items, prefer); };
  const items = [{ item: "white_wool", count: 3 }, { item: "beef", count: 2 }, { item: "white_wool", count: 1 }, { item: "beef", count: 4 }];
  const wool = [{ item: "white_wool", count: 3, activity: "crafting" }, { item: "white_wool", count: 1, activity: "crafting" }];
  assert.deepEqual(await facts.withActivities(items), wool);
  assert.deepEqual(asked, ["white_wool", "beef"]);
  asked.length = 0;
  assert.deepEqual(await facts.withActivities(items), wool);
  assert.deepEqual(asked, ["white_wool", "beef"]);
});

test("material mappings and static block tags survive activity refreshes", async () => {
  const runtime = materialRuntime();
  runtime.smelting = { glass: ["sand"] };
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: true }] };
  runtime.notBlocks = new Set(["beef"]);
  const kinds = runtime.blockKinds.bind(runtime);
  const asked: (readonly string[])[] = [];
  runtime.blockKinds = async (names) => { asked.push([...names]); return kinds(names); };
  const facts = new GameFacts(runtime, () => {});
  facts.foods.add("apple");
  const items = ["oak_log", "cobblestone", "dirt", "apple", "glass", "wheat", "beef"].map((item) => ({ item, count: 1 }));
  const expected = [
    { item: "oak_log", count: 1, activity: "woodcutting" }, { item: "cobblestone", count: 1, activity: "mining" },
    { item: "dirt", count: 1, activity: "digging" }, { item: "apple", count: 1, activity: "foraging" },
    { item: "glass", count: 1, activity: "crafting" }, { item: "wheat", count: 1, activity: "farming" },
  ];
  assert.deepEqual(await facts.withActivities(items), expected);
  await facts.kindsOf(["beef"]);
  const cold = [...asked];
  assert.deepEqual(cold, [["oak_log"], ["stone"], ["dirt"], ["apple"], ["beef"]]);
  assert.deepEqual(await facts.withActivities(items), expected);
  assert.deepEqual(await facts.tagsOf(["oak_log", "beef"]), { oak_log: ["logs", "mineable/axe"], beef: [] });
  assert.deepEqual(asked, cold);
  assert.deepEqual([...facts.foods], ["apple"]);
});

// ---- what an animal in sight gives that the bot lacks (plan 2026-12-16-l6-explore-enough Task 8) ----------------------

const OWN = { text: "gather oak logs", requester: null, purpose: null } as const;
const SHEEP_LINE = "mutton: you carry no food; white_wool: 3 more for a bed";
const sheepAnswer = (loaded = 3): MobWhereabouts => ({ mob: "sheep", hostile: false, loaded, drops: [{ item: "white_wool", chance: 1, food: null }, { item: "mutton", chance: 1, food: 2 }] });
const cowAnswer: MobWhereabouts = { mob: "cow", hostile: false, loaded: 2, drops: [{ item: "beef", chance: 1, food: 3 }, { item: "leather", chance: 1, food: null }] };
const mobsIn = (...mobs: NearbyMob[]): BotSnapshot => ({ ...snapshotWith([]), bedItem: "white_bed", mobs });
const animal = (name: string, count = 3, distance = 14): NearbyMob => ({ name, kind: "animal", hostile: false, count, distance });
const BREAD = { name: "bread", count: 5, points: 5, saturation: 1 };
const BED = { name: "white_bed", count: 1, families: ["bed"] };

/** A runtime that knows the bed recipe and where sheep and cows are; `reads` collects the mob lists `mobWhereabouts` was asked. */
/**
 * STOPGAP (plan 2026-12-21-ranching-food-and-gates Task 3): wheat given a wild source, so the rows that expect the fetch text
 * (`get_items wheat`) keep it. Live wheat is crop-only (`get-items-loot-and-mobs.md`), a contract check of that is still open.
 */
const WILD_WHEAT_STOPGAP = { wheat: [{ block: "wheat", chance: 1, planted: false }] } as const;

function animalRuntime(): { runtime: FakeRuntime; reads: (readonly string[])[] } {
  const runtime = new FakeRuntime();
  runtime.dropSources = { ...runtime.dropSources, ...WILD_WHEAT_STOPGAP };
  runtime.whereabouts = { sheep: sheepAnswer(), cow: cowAnswer };
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], recipes: [{ result: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }] }] });
  runtime.mobDrops = { white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 3, sightings: [] }] };
  const reads: (readonly string[])[] = [];
  const read = runtime.mobWhereabouts.bind(runtime);
  runtime.mobWhereabouts = async (mobs) => { reads.push([...mobs]); return read(mobs); };
  return { runtime, reads };
}

test("animalUses: a sheep with no food and no bed gives mutton and wool, in the line's words", async () => {
  const { runtime } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE });
});

test("animalUses: a bed carried leaves mutton, food over the reserve leaves wool, 2 of 3 wool says 1 more", async () => {
  const { runtime } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("sheep")), inventory: [BED] }), { sheep: "mutton: you carry no food" });
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("sheep")), foods: [BREAD] }), { sheep: "white_wool: 3 more for a bed" });
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("sheep")), inventory: [{ name: "white_wool", count: 2 }] }), { sheep: "mutton: you carry no food; white_wool: 1 more for a bed" });
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep")), 0), { sheep: "white_wool: 3 more for a bed" }, "the persona's reserve 0: food is no need");
});

test("animalUses: nothing lacking reads nothing; a cow with a bed need only has no use", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  const lacksNothing = { ...mobsIn(animal("sheep")), inventory: [BED], foods: [BREAD] };
  assert.deepEqual(await facts.animalUses(newWork(OWN), lacksNothing), {});
  assert.deepEqual(reads, [], "no need, no read of the world");
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("cow")), foods: [BREAD] }), {}, "a fed bot with a bed need: beef fills nothing");
});

test("animalUses: a hostile mob and a non-animal are never read; animals with a use are listed first", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  const mobs: NearbyMob[] = [animal("cow"), { name: "zombie", kind: "hostile", hostile: true, count: 2, distance: 5 }, { name: "villager", kind: "passive", hostile: false, count: 1, distance: 4 }, { name: "hoglin", kind: "animal", hostile: true, count: 1, distance: 8 }, animal("sheep")];
  const uses = await facts.animalUses(newWork(OWN), mobsIn(...mobs));
  assert.deepEqual(reads.flat().sort(), ["cow", "sheep"]);
  assert.deepEqual(uses, { cow: "beef: you carry no food", sheep: SHEEP_LINE }, "the cow's beef fills the food need too");
});

test("animalUses: an order and a situation have no uses and cause no read", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork({ ...OWN, requester: "Player1" }), mobsIn(animal("sheep"))), {});
  const situation = { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false } satisfies SituationState;
  assert.deepEqual(await facts.animalUses(newWork(OWN, null, situation), mobsIn(animal("sheep"))), {});
  assert.deepEqual(reads, []);
});

test("animalUses: animals the bot may not hunt (loaded 0 in the answer, all inside protected areas) have no use", async () => {
  const { runtime } = animalRuntime();
  runtime.whereabouts = { sheep: sheepAnswer(0) };
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), {});
});

test("animalUses: animals that may not be hunted are not asked about every step while they stay in view, and are asked again once out of view", async () => {
  const { runtime, reads } = animalRuntime();
  runtime.whereabouts = { sheep: sheepAnswer(0), cow: cowAnswer };
  const facts = new GameFacts(runtime, () => {});
  for (let step = 0; step < 3; step++) assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), {});
  assert.equal(reads.length, 1, "three steps in view, one read");
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("cow"))), { cow: "beef: you carry no food" }, "out of view: forgotten");
  runtime.whereabouts = { sheep: sheepAnswer(3), cow: cowAnswer };
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE }, "back in view with huntable animals: read again");
});

test("animalUses: a species read before keeps its drops, but is read again when it comes into sight anew: its animals now all inside protected areas have no use", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE });
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("cow"))), { cow: "beef: you carry no food" }, "the sheep went out of sight");
  const before = reads.length;
  runtime.whereabouts = { sheep: sheepAnswer(0), cow: cowAnswer };
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), {}, "back in sight, now all penned: no use though its drops are kept");
  assert.equal(reads.length, before + 1, "one read when it came into sight");
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"), animal("cow"))), { cow: "beef: you carry no food" }, "the cow came into sight: read; the sheep stays in sight: not read again");
  assert.deepEqual(reads.slice(before), [["sheep"], ["cow"]]);
  runtime.whereabouts = { sheep: sheepAnswer(3), cow: cowAnswer };
  await facts.animalUses(newWork(OWN), mobsIn());
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE }, "out of sight and back with huntable animals: a use again, from the kept drops");
});

test("animalUses at a leg's end: one read for every species asked, even one read before; penned animals and a failed read give no use", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  const both = mobsIn(animal("sheep"), animal("cow"));
  await facts.animalUses(newWork(OWN), both);
  const before = reads.length;
  assert.deepEqual(await facts.animalUses(newWork(OWN), both, undefined, "stop"), { sheep: SHEEP_LINE, cow: "beef: you carry no food" });
  assert.equal(reads.length, before + 1, "one runtime read at a leg end");
  assert.deepEqual([...reads.at(-1)!].sort(), ["cow", "sheep"]);
  runtime.whereabouts = { sheep: sheepAnswer(0), cow: cowAnswer };
  assert.deepEqual(await facts.animalUses(newWork(OWN), both, undefined, "stop"), { cow: "beef: you carry no food" }, "the sheep were penned since the prompt's read");
  assert.equal(reads.length, before + 2);
  runtime.failReads = true;
  assert.deepEqual(await facts.animalUses(newWork(OWN), both, undefined, "stop"), {}, "a read that fails leaves no stop");
});

test("animalUses at a leg's end: an order, no animal and no need make no read; the prompt's species are not forgotten", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork({ ...OWN, requester: "Player1" }), mobsIn(animal("sheep")), undefined, "stop"), {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(), undefined, "stop"), {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("sheep")), inventory: [BED], foods: [BREAD] }, undefined, "stop"), {});
  assert.deepEqual(reads, []);
  await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"), animal("cow")));
  assert.equal(reads.length, 1);
  await facts.animalUses(newWork(OWN), mobsIn(animal("cow")), undefined, "stop");
  assert.equal(reads.length, 2, "the leg-end read of the cow alone");
  await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"), animal("cow")));
  assert.equal(reads.length, 2, "a leg-end read does not make the prompt read the sheep it still sees again");
});

test("an own objective and a hungry question's work, and only they, get animal uses: the one predicate", () => {
  const situation = (kind: SituationState["info"]["kind"]) => ({ info: { kind, cause: "cause", raisedAt: 0 }, order: null, told: false }) satisfies SituationState;
  assert.equal(getsAnimalUses(newWork(OWN)), true);
  assert.equal(getsAnimalUses(newWork({ ...OWN, requester: "Player1" })), false);
  assert.equal(getsAnimalUses(newWork(OWN, null, situation("night"))), false);
  for (const kind of ["bedtime", "respawn", "low_health"] as const) assert.equal(getsAnimalUses(newWork(OWN, null, situation(kind))), false, kind);
  assert.equal(getsAnimalUses(newWork(OWN, null, situation("hungry"))), true);
});

test("animalUses: a hungry question's work has the food need open whatever the persona's reserve says", async () => {
  const { runtime } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  const hungry = newWork(OWN, null, { info: { kind: "hungry", cause: "You are hungry (4/20) and carry no food", raisedAt: 0, food: 4 }, order: null, told: false });
  assert.deepEqual(await facts.animalUses(newWork(OWN), { ...mobsIn(animal("cow")), foods: [BREAD] }, 0), {}, "an own objective with food over the reserve: no use");
  assert.deepEqual(await facts.animalUses(hungry, mobsIn(animal("cow")), 0), { cow: "beef: you carry no food" }, "reserve 0: still open");
  assert.deepEqual(await facts.animalUses(hungry, mobsIn(animal("cow")), 0, "stop"), { cow: "beef: you carry no food" }, "at a leg's end too");
});

test("animalUses: the bed's ingredients are read once for a bed item, not at every step", async () => {
  const { runtime } = animalRuntime();
  let sourceReads = 0;
  const mobSources = runtime.mobSources.bind(runtime);
  runtime.mobSources = (items) => { sourceReads++; return mobSources(items); };
  const facts = new GameFacts(runtime, () => {});
  for (let step = 0; step < 3; step++) assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE });
  assert.equal(sourceReads, 1);
});

test("animalUses: a failed read gives today's line and is read again next time; a read answer is kept per species", async () => {
  const { runtime, reads } = animalRuntime();
  const facts = new GameFacts(runtime, () => {});
  runtime.failReads = true;
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), {});
  runtime.failReads = false;
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: SHEEP_LINE }, "the failure was not kept");
  const before = reads.length;
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep", 1, 30))), { sheep: SHEEP_LINE });
  assert.equal(reads.length, before, "the drops of a species are read once for the session");
});

test("animalUses: a bed recipe that cannot be read leaves the food use", async () => {
  const { runtime } = animalRuntime();
  runtime.craftingNeeds = async () => { throw new Error("no recipe"); };
  const facts = new GameFacts(runtime, () => {});
  assert.deepEqual(await facts.animalUses(newWork(OWN), mobsIn(animal("sheep"))), { sheep: "mutton: you carry no food" });
});

// ---- what a pen would do with an animal in sight (plan 2026-12-20-ranching-sooner Task 3a) ----------------------------

const DOOR = { x: 0, y: 64, z: 0 };
const HOME_HOUSE = { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} } as const;
const HOME_RECORD: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -4, y: 64, z: -4 }, max: { x: 4, y: 70, z: 4 }, house: HOME_HOUSE };
const HOUSE_PLACE: KnownPlace = { name: "the small medieval house you built", detail: "door 0 64 0 facing north", own: true, house: HOME_HOUSE };
const CENSUS_OF_SHEEP = (adults: number): PenCensus => ({ seenAt: "2026-12-20T10:00:00Z", changedAt: "2026-12-20T10:00:00Z", animals: [{ name: "sheep", adults, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 });
const penNote = (overrides: Partial<KnownPen> = {}): KnownPen => ({ state: "ready", box: { min: { x: -2, y: 64, z: -12 }, max: { x: 2, y: 64, z: -8 } }, gate: { x: 0, y: 64, z: -8 }, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-20T10:00:00Z", homeDoor: DOOR, ...overrides });
/** Home, a ready size 5 pen built for that door, and a house of its own: the bot can work its pen from the home. */
const READY: RanchFacts = { home: HOME_RECORD, pens: [penNote()], places: [HOUSE_PLACE], self: "self" };
/** The answer for a species that says what it eats (`eats`: null for a mob with no food tag); drops and `loaded` as the other answers. */
const eatingAnswer = (mob: string, eats: string[] | null, loaded = 3): MobWhereabouts => ({ mob, hostile: false, loaded, drops: [{ item: "feather", chance: 1, food: null }], eats });
const HOLDS_NONE = "your pen holds 0: pen bring leads them in, wheat held";

/** Facts for a pen test: `ranch` is what the home and the pen say, `sheep` the runtime's answer for sheep. */
function penFacts(ranch: RanchFacts, sheep: MobWhereabouts = eatingAnswer("sheep", ["wheat"])): { runtime: FakeRuntime; facts: GameFacts } {
  const runtime = new FakeRuntime();
  runtime.dropSources = { ...runtime.dropSources, ...WILD_WHEAT_STOPGAP };
  runtime.whereabouts = { sheep };
  return { runtime, facts: new GameFacts(runtime, () => {}, () => ranch) };
}
/** A snapshot with one sheep in sight, at `position` in `dimension` (the bot stands at the home's door by default). */
const sheepAt = (position: Position = DOOR, dimension = "minecraft:overworld"): BotSnapshot => ({ ...mobsIn(animal("sheep")), position, dimension });
const penPrompt = (facts: GameFacts, snapshot: BotSnapshot = sheepAt()) => facts.penUses(newWork(OWN), snapshot);

test("penUses: no home, a home 49 blocks off, or another dimension: no pen clause; 48 blocks off is in reach", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, home: null }).facts), {}, "no home, though a house of its own is known");
  assert.deepEqual(await penPrompt(penFacts(READY).facts, sheepAt({ x: 49, y: 64, z: 0 })), {}, "49 blocks off: out of reach");
  assert.deepEqual(await penPrompt(penFacts(READY).facts, sheepAt({ x: 48, y: 64, z: 0 })), { sheep: HOLDS_NONE }, "48 blocks off: in reach");
  assert.deepEqual(await penPrompt(penFacts(READY).facts, sheepAt(DOOR, "minecraft:the_nether")), {}, "another dimension");
});

test("penUses: with the home's and the pen's plots, reach is the land's: 48 blocks past the pen's edge is in reach, 49 is not; another dimension is refused", async () => {
  const { runtime, facts } = penFacts(READY);
  const homePlot = { regionId: 1, label: "home plot", owner: "self", min: { x: -10, y: 50, z: -10 }, max: { x: 10, y: 80, z: 10 }, plot: { kind: "home" as const, centre: DOOR }, landId: 1 };
  const penPlot = { regionId: 2, label: "pen", owner: "self", min: { x: 50, y: 62, z: -4 }, max: { x: 58, y: 66, z: 4 }, plot: { kind: "pen" as const, centre: { x: 54, y: 64, z: 0 } }, landId: 1 };
  runtime.areas = [homePlot, penPlot];
  assert.deepEqual(await penPrompt(facts, sheepAt({ x: 106, y: 64, z: 0 })), { sheep: HOLDS_NONE }, "48 blocks past the pen's edge: in reach on the land");
  assert.deepEqual(await penPrompt(facts, sheepAt({ x: 107, y: 64, z: 0 })), {}, "49 blocks past the pen's edge: out of reach");
  assert.deepEqual(await penPrompt(facts, sheepAt(DOOR, "minecraft:the_nether")), {}, "another dimension, with the home's plot");
});

test("penUses: a pen of another dimension, or built for an earlier home door, is no pen to bring into", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ dimension: "the_nether" })] }).facts), {});
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ homeDoor: { x: 30, y: 64, z: 0 } })] }).facts), {});
});

test("penUses: a pen being built (its note `building`) gives no pen clause", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ state: "building" })] }).facts), {});
});

test("penUses: an order and a hungry question's work have no pen clause", async () => {
  const { facts } = penFacts({ ...READY, pens: [] });
  assert.deepEqual(await facts.penUses(newWork({ ...OWN, requester: "Player1" }), sheepAt()), {});
  const hungry = newWork(OWN, null, { info: { kind: "hungry", cause: "You are hungry (4/20) and carry no food", raisedAt: 0, food: 4 }, order: null, told: false });
  assert.deepEqual(await facts.penUses(hungry, sheepAt()), {});
});

test("penUses: no pen, a species that follows one food: `could be penned` names it; its food list absent: nothing", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [] }).facts), { sheep: "could be penned: they follow wheat" });
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [] }, eatingAnswer("sheep", null)).facts), {}, "eats null: the game has no food tag");
});

test("penUses: the food named is the first one carried, and the others are counted", async () => {
  const foods = ["wheat", "carrot", "beetroot"];
  const carrot = { ...sheepAt(), inventory: [{ name: "carrot", count: 2, families: [] }] };
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [] }, eatingAnswer("sheep", foods)).facts, carrot), { sheep: "could be penned: they follow carrot or 2 other foods" });
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [] }, eatingAnswer("sheep", foods)).facts), { sheep: "could be penned: they follow wheat or 2 other foods" }, "none carried: the first of the list");
});

test("penUses: a horse follows its tempt items, not its food list; a read with no tempt list follows its foods", async () => {
  const HORSE_FOODS = ["hay_block", "apple", "wheat", "golden_apple", "enchanted_golden_apple", "sugar", "golden_carrot"];
  const horseAt = { ...mobsIn(animal("horse")), position: DOOR, dimension: "minecraft:overworld" };
  const factsWith = (horse: MobWhereabouts): GameFacts => {
    const runtime = new FakeRuntime();
    runtime.whereabouts = { horse };
    return new GameFacts(runtime, () => {}, () => ({ ...READY, pens: [] }));
  };
  assert.deepEqual(await penPrompt(factsWith({ ...eatingAnswer("horse", HORSE_FOODS), tempts: ["golden_apple", "enchanted_golden_apple", "golden_carrot"] }), horseAt), { horse: "could be penned: they follow golden_apple or 2 other foods" });
  assert.deepEqual(await penPrompt(factsWith(eatingAnswer("horse", HORSE_FOODS)), horseAt), { horse: "could be penned: they follow hay_block or 6 other foods" }, "an older runtime with no tempt list: its foods");
});

test("penUses: a ready pen that holds fewer than 2 grown of the kind says how many it holds and the food; 2 or more: nothing", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(1) })] }).facts), { sheep: "your pen holds 1: pen bring leads them in, wheat held" });
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(2) })] }).facts), {});
});

test("penUses: a pen of size 4 is too small for a bring (size 5 is the smallest), a size 5 pen is not", async () => {
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ size: 4 })] }).facts), {}, "size 4: lead_animals refuses it");
  assert.deepEqual(await penPrompt(penFacts({ ...READY, pens: [penNote({ size: 5 })] }).facts), { sheep: HOLDS_NONE });
});

test("penUses: a failed read gives no pen clause and is read again next call", async () => {
  const { runtime, facts } = penFacts(READY);
  runtime.failReads = true;
  assert.deepEqual(await penPrompt(facts), {});
  runtime.failReads = false;
  assert.deepEqual(await penPrompt(facts), { sheep: HOLDS_NONE });
});

test("penUses at a leg's end: an animal penned since the prompt's read gives no pen clause; a failed stop read gives none", async () => {
  const { runtime, facts } = penFacts(READY);
  assert.deepEqual(await penPrompt(facts), { sheep: HOLDS_NONE });
  runtime.whereabouts = { sheep: eatingAnswer("sheep", ["wheat"], 0) };
  assert.deepEqual(await facts.penUses(newWork(OWN), sheepAt(), "stop"), {}, "loaded 0 in the stop read: all penned");
  runtime.whereabouts = { sheep: eatingAnswer("sheep", ["wheat"]) };
  runtime.failReads = true;
  assert.deepEqual(await facts.penUses(newWork(OWN), sheepAt(), "stop"), {}, "a failed stop read");
});

// ---- the pen's bill and the breed food (plan 2026-12-20-ranching-sooner Task 3b) ----------------------------------------------

/** A pen census holding these kinds, as the pen's own read keeps it. */
const CENSUS_OF = (animals: PenCensus["animals"]): PenCensus => ({ seenAt: "2026-12-20T10:00:00Z", changedAt: "2026-12-20T10:00:00Z", animals, gateOpen: false, gateMissing: 0, gone: 0 });
/** No animal in sight, at `position` (the bot stands at the home's door by default). */
const NOBODY_AT = (position: Position = DOOR): BotSnapshot => ({ ...mobsIn(), position, dimension: "minecraft:overworld" });
/** `count` grown animals of one kind in sight, the bot at `position`. */
const GROWN_AT = (position: Position, name = "sheep", count = 2): BotSnapshot => ({ ...mobsIn(animal(name, count)), position, dimension: "minecraft:overworld" });
const WHEAT_SHEEP = { animal: "sheep", where: "pen", food: "wheat", others: 0, carried: 0, pen: null } as const;

test("penBillFor and breedFood: a home 49 blocks off gives neither; with no animal in sight, a pen note gives no bill; no pen gives no breed food", async () => {
  const far = penFacts({ ...READY, pens: [] }).facts;
  assert.equal(await far.penBillFor(NOBODY_AT({ x: 49, y: 64, z: 0 })), null, "49 blocks off: out of reach");
  assert.deepEqual(await far.breedFood(NOBODY_AT({ x: 49, y: 64, z: 0 })), [], "49 blocks off: out of reach");
  assert.equal(await penFacts(READY).facts.penBillFor(NOBODY_AT()), null, "a pen note exists: no bill");
  assert.deepEqual(await far.breedFood(GROWN_AT(DOOR)), [], "no pen: nothing to breed in");
});

test("penBillFor: the fences carried are counted from the runtime's tags (22 of one fence kind: 22); the block kinds are read once for the session; a failed read gives no bill and is read again", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [] });
  runtime.blockTags = { oak_fence: ["fences"] };
  const plain = runtime.blockKinds.bind(runtime);
  const asked: (readonly string[])[] = [];
  runtime.blockKinds = async (names) => { asked.push([...names]); return plain(names); };
  const snapshot = { ...NOBODY_AT(), inventory: [{ name: "oak_fence", count: 22, families: [] }] };
  const bill = await facts.penBillFor(snapshot);
  assert.equal(bill?.carriedFences, 22);
  assert.equal(bill?.carriedGates, 0);
  assert.equal((await facts.penBillFor(snapshot))?.carriedFences, 22);
  assert.deepEqual(asked, [["oak_fence"]], "one read for two bills");
  const broken = penFacts({ ...READY, pens: [] });
  broken.runtime.blockTags = { oak_fence: ["fences"] };
  broken.runtime.blockKinds = async () => { throw new Error("no block kinds"); };
  assert.equal(await broken.facts.penBillFor(snapshot), null, "a failed read: no bill");
  broken.runtime.blockKinds = plain;
  assert.equal((await broken.facts.penBillFor(snapshot))?.carriedFences, 22, "the failure was not kept");
});

test("breedFood: a pen holding 3 grown of a kind whose food is not carried gives one pen entry, also when one is in sight", async () => {
  const { facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(3) })] });
  assert.deepEqual(await facts.breedFood(NOBODY_AT()), [{ ...WHEAT_SHEEP, adults: 3 }]);
  assert.deepEqual(await facts.breedFood(GROWN_AT(DOOR, "sheep", 3)), [{ ...WHEAT_SHEEP, adults: 3 }], "the same kind in the census and in sight: one pen entry");
});

test("breedFood: a pen kind keeps its line when its animals in sight carry the breedable fact; no food tag or an empty food list leaves a kind out", async () => {
  const penned = { ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(3) })] };
  const breedable = { ...NOBODY_AT(), mobs: [{ ...animal("sheep"), breedable: { food: "wheat", carried: 2, adults: 2 } }], inventory: [{ name: "wheat", count: 2, families: [] }] };
  assert.deepEqual(await penFacts(penned).facts.breedFood(breedable), [{ ...WHEAT_SHEEP, adults: 3, carried: 2 }]);
  assert.deepEqual(await penFacts(penned, eatingAnswer("sheep", null)).facts.breedFood(NOBODY_AT()), [], "eats null: the game has no food tag");
  assert.deepEqual(await penFacts(penned, eatingAnswer("sheep", [])).facts.breedFood(NOBODY_AT()), [], "eats empty");
});

test("breedFood: a near kind that is breedable gets no line, beside a pen kind", async () => {
  const { facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(2) })] });
  const beside = { ...NOBODY_AT(DOOR), mobs: [{ ...animal("sheep", 2) }, { ...animal("cow", 2), breedable: { food: "wheat", carried: 2, adults: 2 } }], inventory: [{ name: "wheat", count: 2, families: [] }] };
  assert.deepEqual(await facts.breedFood(beside), [{ ...WHEAT_SHEEP, adults: 2, carried: 2 }], "the cow is left to the breed line: no cow entry");
});

test("breedFood: a kind in sight and not in the pen, 2 grown: a near entry within BREED_RANGE (16) of the pen's box, not at 17 or 30 blocks", async () => {
  const { facts } = penFacts(READY);
  const near = { ...WHEAT_SHEEP, adults: 2, where: "near" };
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 0, y: 64, z: -28 })), [near], "16 blocks from the box's near edge (z -12): inside");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 0, y: 64, z: -29 })), [], "17 blocks: outside");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 0, y: 64, z: -42 })), [], "30 blocks: outside");
});

test("breedFood: a near kind with the food carried (BREED_FOOD_MIN or more) gets no entry, with less carried it keeps one (the pen kind is kept either way)", async () => {
  const { facts } = penFacts(READY);
  const withWheat = (count: number): BotSnapshot => ({ ...GROWN_AT({ x: 0, y: 64, z: -28 }), inventory: [{ name: "wheat", count, families: [] }] });
  assert.equal((await facts.breedFood(withWheat(BREED_FOOD_MIN - 1))).length, 1, "one short of the feed a pair: the near entry stays");
  assert.deepEqual(await facts.breedFood(withWheat(BREED_FOOD_MIN)), [], "the feed a pair carried: no near entry");
  assert.deepEqual(await facts.breedFood(withWheat(16)), [], "16 carried: no near entry");
  const penned = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(2) })] }).facts;
  assert.deepEqual(await penned.breedFood({ ...NOBODY_AT(), inventory: [{ name: "wheat", count: 16, families: [] }] }), [{ ...WHEAT_SHEEP, adults: 2, carried: 16 }], "a pen kind with 16 carried is kept");
});

test("breedFood: the food named is the first carried, the others are counted and the count carried is given", async () => {
  const { facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(2) })] }, eatingAnswer("sheep", ["wheat", "carrot", "beetroot"]));
  const carrots = { ...NOBODY_AT(), inventory: [{ name: "carrot", count: 2, families: [] }] };
  assert.deepEqual(await facts.breedFood(carrots), [{ animal: "sheep", adults: 2, where: "pen", pen: null, food: "carrot", others: 2, carried: 2 }]);
});

test("breedFood: three kinds ready to breed give two entries, the most grown first, then by name", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF([{ name: "sheep", adults: 2, young: 0 }, { name: "cow", adults: 3, young: 0 }, { name: "pig", adults: 2, young: 0 }]) })] });
  runtime.whereabouts = { sheep: eatingAnswer("sheep", ["wheat"]), cow: eatingAnswer("cow", ["wheat"]), pig: eatingAnswer("pig", ["carrot"]) };
  assert.deepEqual((await facts.breedFood(NOBODY_AT())).map(({ animal, adults }) => [animal, adults]), [["cow", 3], ["pig", 2]]);
});

test("breedFood reads a kind out of sight without keeping its huntable answer: the prompt that sees it again reads it", async () => {
  const ranch = { current: { ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(3) })] } };
  const runtime = new FakeRuntime();
  runtime.whereabouts = { sheep: eatingAnswer("sheep", ["wheat"]) };
  const facts = new GameFacts(runtime, () => {}, () => ranch.current);
  await facts.penUses(newWork(OWN), NOBODY_AT());
  assert.deepEqual((await facts.breedFood(NOBODY_AT())).map(({ animal }) => animal), ["sheep"], "the breed line reads the sheep");
  ranch.current = { ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(0) })] };
  runtime.whereabouts = { sheep: eatingAnswer("sheep", ["wheat"], 0) };
  assert.deepEqual(await facts.penUses(newWork(OWN), sheepAt()), {}, "loaded 0 when it comes into sight: all penned, the read is made again");
});

test("breedFood: a pen a bring cannot use (being built, size 4, another dimension, an earlier home door) gives no breed food", async () => {
  const census = CENSUS_OF_SHEEP(3);
  const cases: [string, KnownPen][] = [
    ["being built", penNote({ state: "building", census })],
    ["size 4", penNote({ size: 4, census })],
    ["another dimension", penNote({ dimension: "the_nether", census })],
    ["an earlier home door", penNote({ homeDoor: { x: 30, y: 64, z: 0 }, census })],
  ];
  for (const [why, pen] of cases) assert.deepEqual(await penFacts({ ...READY, pens: [pen] }).facts.breedFood(NOBODY_AT()), [], why);
});

test("breedFood: the census needs 2 adults (1 gives nothing), and a kind in sight needs 2 grown (young are not grown)", async () => {
  assert.deepEqual(await penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(1) })] }).facts.breedFood(NOBODY_AT()), [], "1 adult");
  assert.deepEqual(await penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_SHEEP(2) })] }).facts.breedFood(NOBODY_AT()), [{ ...WHEAT_SHEEP, adults: 2 }], "2 adults");
  const { facts } = penFacts(READY);
  const inRange = { x: 0, y: 64, z: -28 };
  const sheepWith = (count: number, young: number): BotSnapshot => ({ ...mobsIn({ ...animal("sheep", count), young }), position: inRange, dimension: "minecraft:overworld" });
  assert.deepEqual(await facts.breedFood(sheepWith(3, 1)), [{ ...WHEAT_SHEEP, adults: 2, where: "near" }], "3 in sight, 1 young: 2 grown");
  assert.deepEqual(await facts.breedFood(sheepWith(2, 1)), [], "2 in sight, 1 young: 1 grown");
  assert.deepEqual(await facts.breedFood(GROWN_AT(inRange, "sheep", 1)), [], "1 grown in sight");
});

test("breedFood: the near range is measured from the pen's box: 16 blocks east or south is in, 17 is out; a diagonal by its hypotenuse", async () => {
  const { facts } = penFacts(READY);
  const entry = { ...WHEAT_SHEEP, adults: 2, where: "near" };
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 18, y: 64, z: -10 })), [entry], "16 blocks east of the box (x 2)");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 19, y: 64, z: -10 })), [], "17 blocks east");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 2, y: 64, z: 8 })), [entry], "16 blocks south of the box (z -8)");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 2, y: 64, z: 9 })), [], "17 blocks south");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 11, y: 64, z: 4 })), [entry], "9 east, 12 south: 15 by the hypotenuse");
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 14, y: 64, z: 4 })), [], "12 east, 12 south: 16.97, out");
});

// ---- each kind's own pen (plan 2026-12-21-several-pens Task 8, D6) --------------------------------------------------------

/** A pen 20 blocks east of the home's pen (its own gate); `overrides` name its kind, census or state. */
const EAST_PEN = (overrides: Partial<KnownPen> = {}): KnownPen => penNote({ box: { min: { x: 20, y: 64, z: -12 }, max: { x: 24, y: 64, z: -8 } }, gate: { x: 22, y: 64, z: -8 }, ...overrides });
/** Cows in sight (`count` each, grown), the bot at `position` (the home's door by default). */
const COWS_AT = (position: Position = DOOR, count = 3): BotSnapshot => ({ ...mobsIn(animal("cow", count)), position, dimension: "minecraft:overworld" });

test("penUses: a cow with its own cow pen (empty) gets that pen's clause, not the clause of a pen for any kind holding cows", async () => {
  const cowPen = penNote({ animal: "cow", census: CENSUS_OF_COWS(0) });
  const { runtime, facts } = penFacts({ ...READY, pens: [cowPen, EAST_PEN({ census: CENSUS_OF_COWS(3) })] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await penPrompt(facts, COWS_AT()), { cow: "your cow pen holds 0: pen bring leads them in, wheat held" });
});

test("penUses: a pen for any kind being built gives the sheep no clause; the cow keeps its own pen's clause", async () => {
  const cowPen = penNote({ animal: "cow", census: CENSUS_OF_COWS(0) });
  const { runtime, facts } = penFacts({ ...READY, pens: [cowPen, EAST_PEN({ state: "building" })] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]), sheep: eatingAnswer("sheep", ["wheat"]) };
  const both = { ...mobsIn(animal("cow"), animal("sheep")), position: DOOR, dimension: "minecraft:overworld" };
  assert.deepEqual(await penPrompt(facts, both), { cow: "your cow pen holds 0: pen bring leads them in, wheat held" }, "the sheep's pick is the building pen: no sheep clause");
});

test("breedFood: 2 grown cows in a cow pen, 4 in a pen for any kind 36 blocks off: the bot 6 blocks from the cow pen gets one line, in the cow pen", async () => {
  const cowPen = penNote({ animal: "cow", census: CENSUS_OF_COWS(2) });
  const farPen = penNote({ box: { min: { x: -2, y: 64, z: -42 }, max: { x: 2, y: 64, z: -38 } }, gate: { x: 0, y: 64, z: -38 }, census: CENSUS_OF_COWS(4) });
  const { runtime, facts } = penFacts({ ...READY, pens: [cowPen, farPen] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 0, y: 64, z: -2 }, "cow", 2)), [{ animal: "cow", adults: 2, where: "pen", pen: "cow", food: "wheat", others: 0, carried: 0 }]);
});

test("breedFood: a pen for any kind holding 2 grown cows gives the line with no kind of pen named, also beside an empty cow pen nearer the bot (plan 2026-12-22-level6-d-fixes-brain B2, review S1 proof 4)", async () => {
  const cowPenEmpty = penNote({ box: { min: { x: 10, y: 64, z: -12 }, max: { x: 14, y: 64, z: -8 } }, gate: { x: 12, y: 64, z: -8 }, animal: "cow", census: CENSUS_OF_COWS(0) });
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_COWS(2) }), cowPenEmpty] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await facts.breedFood(NOBODY_AT({ x: 7, y: 64, z: -10 })), [{ animal: "cow", adults: 2, where: "pen", pen: null, food: "wheat", others: 0, carried: 0 }]);
});

test("breedFood: the breed line stays when an empty cow pen is added beside a pen for any kind holding 4 cows: the line is the pen of 4, pen named by none (plan 2026-12-21-several-pens, review S1 proof 4)", async () => {
  const shared = penNote({ census: CENSUS_OF_COWS(4) });
  const cowPenEmpty = penNote({ box: { min: { x: 10, y: 64, z: -12 }, max: { x: 14, y: 64, z: -8 } }, gate: { x: 12, y: 64, z: -8 }, animal: "cow", census: CENSUS_OF_COWS(0) });
  const bot = { ...mobsIn(), position: { x: 7, y: 64, z: -10 }, dimension: "minecraft:overworld" };
  const entry = { animal: "cow", adults: 4, where: "pen", pen: null, food: "wheat", others: 0, carried: 0 };
  const alone = penFacts({ ...READY, pens: [shared] });
  alone.runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await alone.facts.breedFood(bot), [entry], "the pen for any kind alone: one entry");
  const beside = penFacts({ ...READY, pens: [shared, cowPenEmpty] });
  beside.runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await beside.facts.breedFood(bot), [entry], "the empty cow pen nearer the bot does not take the line from the pen of 4");
});

test("penBillFor: a sheep pen only and 2 grown cows in sight: the bill is for cow, and the cow's clause is the pen-less one", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep", census: CENSUS_OF_SHEEP(0) })] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  assert.deepEqual(await penPrompt(facts, COWS_AT(DOOR, 2)), { cow: "could be penned: they follow wheat" }, "no pen for cow: the clause of a pen not yet built");
  assert.equal((await facts.penBillFor(GROWN_AT(DOOR, "cow", 2)))?.forAnimal, "cow");
});

test("penBillFor: a sheep pen and a pen for any kind, cows in sight: no bill (a bring of cow goes to the pen for any kind)", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep" }), EAST_PEN()] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
  await penPrompt(facts, COWS_AT(DOOR, 2));
  assert.equal(await facts.penBillFor(GROWN_AT(DOOR, "cow", 2)), null);
});

test("penBillFor: cow (3 grown) and pig (2 grown) in sight with only a sheep pen: the bill names cow, the kind with the most grown", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep" })] });
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]), pig: eatingAnswer("pig", ["carrot"]) };
  const cowAndPig = { ...mobsIn(animal("cow", 3), animal("pig", 2)), position: DOOR, dimension: "minecraft:overworld" };
  await penPrompt(facts, cowAndPig);
  assert.equal((await facts.penBillFor(cowAndPig))?.forAnimal, "cow");
});

test("penBillFor: a kind no bring can take gets no bill: one that eats nothing, or whose animals are all in protected areas (plan 2026-12-21-several-pens Task 8, review item 2)", async () => {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep", census: CENSUS_OF_SHEEP(0) })] });
  runtime.whereabouts = { donkey: eatingAnswer("donkey", null) };
  await penPrompt(facts, GROWN_AT(DOOR, "donkey", 2));
  assert.equal(await facts.penBillFor(GROWN_AT(DOOR, "donkey", 2)), null, "a kind with no food tag: no bring takes it");
  runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"], 0) };
  await penPrompt(facts, GROWN_AT(DOOR, "cow", 2));
  assert.equal(await facts.penBillFor(GROWN_AT(DOOR, "cow", 2)), null, "every cow in a protected area: none may be led");
});

test("penBillFor: the kind with the most grown in sight is named; a tie goes to the name first, and babies are not grown (plan 2026-12-21-several-pens Task 8, review item 1 a and b)", async () => {
  const cases: [NearbyMob[], string][] = [
    [[animal("pig", 2), animal("cow", 2)], "cow"],
    [[{ ...animal("cow", 3), young: 2 }, animal("pig", 2)], "pig"],
  ];
  for (const [mobs, kind] of cases) {
    const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep" })] });
    runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]), pig: eatingAnswer("pig", ["carrot"]) };
    const snapshot = { ...mobsIn(...mobs), position: DOOR, dimension: "minecraft:overworld" };
    await penPrompt(facts, snapshot);
    assert.equal((await facts.penBillFor(snapshot))?.forAnimal, kind, JSON.stringify(mobs));
  }
});

test("penUses: a pen made for sheep gives a cow its clause when it holds a cow, and `could be penned` when it holds none (plan 2026-12-21-several-pens Task 8, review item 1 c)", async () => {
  for (const [adults, clause] of [[1, "your sheep pen holds 1: pen bring leads them in, wheat held"], [0, "could be penned: they follow wheat"]] as const) {
    const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ animal: "sheep", census: CENSUS_OF_COWS(adults) })] });
    runtime.whereabouts = { cow: eatingAnswer("cow", ["wheat"]) };
    assert.deepEqual(await penPrompt(facts, COWS_AT()), { cow: clause }, `a sheep pen holding ${adults} cows`);
  }
});

test("breedFood: with two pens, the near line measures from the nearest one (the second listed), its kind named (plan 2026-12-21-several-pens Task 8, review item 1 d)", async () => {
  const far = penNote({ animal: "sheep" });
  const { runtime, facts } = penFacts({ ...READY, pens: [far, EAST_PEN({ animal: "cow" })] });
  runtime.whereabouts = { pig: eatingAnswer("pig", ["carrot"]) };
  assert.deepEqual(await facts.breedFood(GROWN_AT({ x: 30, y: 64, z: -10 }, "pig", 2)), [{ animal: "pig", adults: 2, where: "near", pen: "cow", food: "carrot", others: 0, carried: 0 }]);
});

test("penBillFor: no pen note at all: the bill of today, with no kind named", async () => {
  const { facts } = penFacts({ ...READY, pens: [] });
  const bill = await facts.penBillFor(GROWN_AT(DOOR, "cow", 2));
  assert.notEqual(bill, null);
  assert.equal(bill?.forAnimal, undefined);
});

// ---- the food a breed entry names when a crop feeds it (plan 2026-12-21-ranching-food-and-gates Task 3, spec D2) ----------

const CENSUS_OF_COWS = (adults: number): PenCensus => ({ ...CENSUS_OF_SHEEP(adults), animals: [{ name: "cow", adults, young: 0 }] });
const WHEAT_PLANTED = { wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }] } as const;
/** A pen of 3 grown cows that eat `eats`, the runtime's answer for them set; the fake's wild wheat seeds (from grass) are kept. */
function cowPen(eats: string[]): { runtime: FakeRuntime; facts: GameFacts } {
  const { runtime, facts } = penFacts({ ...READY, pens: [penNote({ census: CENSUS_OF_COWS(3) })] });
  runtime.whereabouts = { cow: eatingAnswer("cow", eats) };
  return { runtime, facts };
}
/** The number of `mobSources` reads that asked for `item`: one per `foodWay` read of it, so a count that grows is a read again. */
function countReadsOf(runtime: FakeRuntime, item: string): () => number {
  let reads = 0;
  const plain = runtime.mobSources.bind(runtime);
  runtime.mobSources = async (items) => { if (items.includes(item)) reads++; return plain(items); };
  return () => reads;
}

test("breedFood: a cow whose food only a planted crop gives, none carried, gets its entry with the farm step (grows), not a fetch", async () => {
  const { runtime, facts } = cowPen(["wheat"]);
  runtime.dropSources = { ...runtime.dropSources, ...WHEAT_PLANTED };
  assert.deepEqual(await facts.breedFood(NOBODY_AT()), [{ animal: "cow", adults: 3, where: "pen", pen: null, food: "wheat", others: 0, carried: 0, grows: { crop: "wheat", seed: "wheat_seeds" } }]);
});

test("breedFood: a kind whose foods are all rare or none gives no entry", async () => {
  const { runtime, facts } = cowPen(["apple", "rotten_flesh"]);
  runtime.dropSources = { ...runtime.dropSources, apple: [{ block: "oak_leaves", chance: 0.005, planted: false }] };
  runtime.notDropped = new Set([...runtime.notDropped, "rotten_flesh"]);
  assert.deepEqual(await facts.breedFood(NOBODY_AT()), []);
});

test("breedFood: a foodWay read that throws reads the food as fetched (today's entry, no grows) and is not kept: the next call reads again", async () => {
  const { runtime, facts } = cowPen(["wheat"]);
  runtime.dropSources = { ...runtime.dropSources, ...WHEAT_PLANTED };
  const plain = runtime.mobSources.bind(runtime);
  runtime.mobSources = async () => { throw new Error("no mob reads"); };
  assert.deepEqual(await facts.breedFood(NOBODY_AT()), [{ animal: "cow", adults: 3, where: "pen", pen: null, food: "wheat", others: 0, carried: 0 }], "the entry of today");
  runtime.mobSources = plain;
  assert.deepEqual(await facts.breedFood(NOBODY_AT()), [{ animal: "cow", adults: 3, where: "pen", pen: null, food: "wheat", others: 0, carried: 0, grows: { crop: "wheat", seed: "wheat_seeds" } }], "read again, the farm way kept");
});

test("breedFood: the way of a food is read once per carried set: the same set reads nothing, a new item carried reads again", async () => {
  const { runtime, facts } = cowPen(["wheat"]);
  runtime.dropSources = { ...runtime.dropSources, ...WHEAT_PLANTED };
  const wheatReads = countReadsOf(runtime, "wheat");
  await facts.breedFood(NOBODY_AT());
  const first = wheatReads();
  assert.ok(first > 0, "the first call reads the way");
  await facts.breedFood(NOBODY_AT());
  assert.equal(wheatReads(), first, "the same carried names: kept");
  await facts.breedFood({ ...NOBODY_AT(), inventory: [{ name: "wheat_seeds", count: 1, families: [] }] });
  assert.ok(wheatReads() > first, "a new item carried: read again");
});

test("breedFood: the kept ways are cleared past 256 entries: 256 kept, the 257th clears them, the first key reads again", async () => {
  const { runtime, facts } = cowPen(["wheat"]);
  runtime.dropSources = { ...runtime.dropSources, ...WHEAT_PLANTED };
  const wheatReads = countReadsOf(runtime, "wheat");
  const carrying = (k: number): BotSnapshot => ({ ...NOBODY_AT(), inventory: [{ name: `junk_${k}`, count: 1, families: [] }] });
  for (let k = 0; k < 256; k++) await facts.breedFood(carrying(k));
  const kept = wheatReads();
  await facts.breedFood(carrying(0));
  assert.equal(wheatReads(), kept, "256 kept: the first is not read again");
  await facts.breedFood(carrying(256));
  const cleared = wheatReads();
  await facts.breedFood(carrying(0));
  assert.ok(wheatReads() > cleared, "the 257th key cleared the map: the first is read again");
});
