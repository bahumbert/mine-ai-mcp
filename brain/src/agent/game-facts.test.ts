// Material activities track live sources while static block tags stay cached.
import assert from "node:assert/strict";
import test from "node:test";
import type { MobSource, MobWhereabouts } from "../gathering/mob-source.ts";
import type { HomeRecord } from "../mind.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { FakeRuntime } from "../testing.ts";
import { GameFacts } from "./game-facts.ts";
import { getsAnimalUses, newWork, type SituationState } from "./work.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const HOME: HomeRecord = {
  name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -1, y: 63, z: 1 }, max: { x: 1, y: 66, z: 3 },
  house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} },
};

test("homeInReach: no home, another dimension and 49 blocks out are out of reach; 48 blocks out is in (plan 2026-12-14-animal-farm-pen a8)", () => {
  const facts = new GameFacts(new FakeRuntime(), () => {});
  const at = (x: number, dimension = "minecraft:overworld") => ({ position: { x, y: 64, z: 0 }, dimension });
  assert.equal(facts.homeInReach(null, at(0)), false);
  assert.equal(facts.homeInReach(HOME, at(0, "minecraft:the_nether")), false);
  assert.equal(facts.homeInReach(HOME, at(49)), false);
  assert.equal(facts.homeInReach(HOME, at(48)), true);
});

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
function animalRuntime(): { runtime: FakeRuntime; reads: (readonly string[])[] } {
  const runtime = new FakeRuntime();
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
