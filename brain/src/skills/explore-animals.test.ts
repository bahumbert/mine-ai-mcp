// An explore that stops for an animal in sight that gives what the bot lacks (plan 2026-12-16-l6-explore-enough Task 9, spec D6).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { GameFacts, type RanchFacts } from "../agent/game-facts.ts";
import { newWork } from "../agent/work.ts";
import type { KnownPen } from "../memory.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, HOUSE_RECIPES, knowing, MobsLoadAt } from "./skill-fixtures.test.ts";

const OWN = { text: "gather oak logs", requester: null, purpose: null } as const;
const animal = (name: string, count: number, x: number, z: number, distance: number): NearbyMob => ({ name, kind: "animal", hostile: false, count, distance, position: { x, y: 64, z } });
/** 20 blocks north of where the first leg ends (x 96). */
const SHEEP = animal("sheep", 3, 96, -20, 20);
const COW = animal("cow", 2, 96, 30, 30);
const FOOD_LINE = "mutton: you carry no food";

const answer = (mob: string, loaded: number, drops: NonNullable<MobWhereabouts["drops"]>): MobWhereabouts => ({ mob, hostile: false, loaded, drops });
const SHEEP_ANSWER = answer("sheep", 3, [{ item: "white_wool", chance: 1, food: null }, { item: "mutton", chance: 1, food: 2 }]);
const COW_ANSWER = answer("cow", 2, [{ item: "beef", chance: 1, food: 3 }, { item: "leather", chance: 1, food: null }]);

/** A walking fake that loads these animals once the bot stands at x 96, whose sheep and cow answers hold their drops, for a bot that carries no food. */
function walkingPast(...mobs: NearbyMob[]): FakeRuntime {
  const runtime = knowing([], new MobsLoadAt(96, mobs));
  runtime.notBlocks = new Set(["sheep", "cow", "pig"]);
  runtime.whereabouts = { sheep: SHEEP_ANSWER, cow: COW_ANSWER };
  return runtime;
}

/** The context an own objective's step gets: uses read at the leg end, and the species its explores already offered. */
function ownContext(runtime: FakeRuntime, offered: Set<string>, facts = new GameFacts(runtime, () => {})): SkillContext {
  const work = newWork(OWN);
  return contextFor(runtime, { animalsOffered: offered, animalUses: (snapshot) => facts.animalUses(work, snapshot, undefined, "stop") });
}

const exploreFor = (context: SkillContext, word?: string): Promise<SkillResult> =>
  runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, ...(word === undefined ? {} : { for: word }) }), context);
const textOf = (result: SkillResult): string => ("detail" in result ? result.detail : "");
const toldOf = (result: SkillResult): true | undefined => result.status === "done" ? result.told : undefined;
const exploredOf = (result: SkillResult) => result.status === "stopped" ? undefined : result.explored;
const navigations = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.tool === "navigate").length;

// Once per species and objective, the order and the situation, and the same explore sent again walking on: `agent/step-runner.test.ts` (it runs the step runner's own context).

test("a walk for a cow stops at sheep that give food the bot lacks: told, no outcome, the animal and its uses named", async () => {
  const runtime = walkingPast(SHEEP);
  const offered = new Set<string>();
  const result = await exploreFor(ownContext(runtime, offered), "cow");
  assert.equal(result.status, "done");
  assert.equal(textOf(result), `stopped for 3 sheep 20 blocks north, around 96 -20 (${FOOD_LINE}): get_items what you want from it hunts it there; this explore sent again walks on`);
  assert.equal(toldOf(result), true);
  assert.equal(exploredOf(result), undefined, "an answer is no walk: no search and no miss");
  assert.deepEqual([...offered], ["sheep"]);
  assert.equal(navigations(runtime), 1, "the walk ended at the first leg");
});

test("two species with a use are named in one stop, nearest first, and both join the set", async () => {
  const runtime = walkingPast(COW, SHEEP);
  const offered = new Set<string>();
  const result = await exploreFor(ownContext(runtime, offered), "pig");
  assert.equal(textOf(result), `stopped for 3 sheep 20 blocks north, around 96 -20 (${FOOD_LINE}); 2 cow 30 blocks south, around 96 30 (beef: you carry no food): get_items what you want from it hunts it there; this explore sent again walks on`);
  assert.deepEqual([...offered].sort(), ["cow", "sheep"]);
});

test("nothing lacking, or an animal that gives none: no stop", async () => {
  const fed = walkingPast(SHEEP);
  fed.snapshot = { ...fed.snapshot, foods: [{ name: "bread", count: 20, points: 5, saturation: 1 }] };
  const fedResult = await exploreFor(ownContext(fed, new Set<string>()), "cow");
  assert.equal(toldOf(fedResult), undefined, "food carried: nothing lacking");
  assert.equal(exploredOf(fedResult)?.target, "cow");

  const nothing = walkingPast(animal("pig", 2, 96, -20, 20));
  nothing.whereabouts = { pig: answer("pig", 2, [{ item: "leather", chance: 1, food: null }]) };
  assert.equal(toldOf(await exploreFor(ownContext(nothing, new Set<string>()), "cow")), undefined, "a drop that fills no need");
});

test("a read that fails and animals all inside protected areas stop nothing", async () => {
  const failing = walkingPast(SHEEP);
  const facts = new GameFacts(failing, () => {});
  failing.mobWhereabouts = async () => { throw new Error("read failed"); };
  const walked = await exploreFor(ownContext(failing, new Set<string>(), facts));
  assert.equal(toldOf(walked), undefined);
  assert.equal(exploredOf(walked)?.complete, true, "the walk went its whole way");

  const penned = walkingPast(SHEEP);
  penned.whereabouts = { sheep: { ...SHEEP_ANSWER, loaded: 0 } };
  const offered = new Set<string>();
  assert.equal(toldOf(await exploreFor(ownContext(penned, offered))), undefined);
  assert.deepEqual([...offered], [], "a species that may not be hunted is not offered either");
});

test("the stop counts only the animals outside protected areas, places them at the nearest free one and orders by it", async () => {
  const penned = { ...SHEEP, protected: 1, free: { distance: 40, position: { x: 96, y: 64, z: 40 } } };
  const result = await exploreFor(ownContext(walkingPast(penned, COW), new Set<string>()), "pig");
  assert.equal(textOf(result), `stopped for 2 cow 30 blocks south, around 96 30 (beef: you carry no food); 2 sheep 40 blocks south, around 96 40 (${FOOD_LINE}): get_items what you want from it hunts it there; this explore sent again walks on`);
});

test("a species with every loaded animal protected is not in the stop, whatever the separate read of its drops still counts", async () => {
  const offered = new Set<string>();
  const result = await exploreFor(ownContext(walkingPast({ ...SHEEP, protected: 3 }, COW), offered), "pig");
  assert.equal(textOf(result), "stopped for 2 cow 30 blocks south, around 96 30 (beef: you carry no food): get_items what you want from it hunts it there; this explore sent again walks on");
  assert.deepEqual([...offered], ["cow"]);
});

/** Sheep loaded where the explore starts, at every place it goes; the sheep is not hunted (its whereabouts read 0 loaded), so no stop of another kind is made. */
function loadedAtStart(...mobs: NearbyMob[]): FakeRuntime {
  const runtime = knowing([], new MobsLoadAt(0, mobs));
  runtime.notBlocks = new Set(["sheep", "cow", "pig"]);
  runtime.whereabouts = { sheep: { ...SHEEP_ANSWER, loaded: 0 } };
  return runtime;
}
const PROTECTED_SHEEP = { ...animal("sheep", 1, 96, -20, 20), protected: 1 };

test("sheep in sight only inside protected areas: the explore walks on (not already in sight) and its end says so", async () => {
  const runtime = loadedAtStart(PROTECTED_SHEEP);
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "sheep");
  assert.equal(navigations(runtime) > 0, true, "the walk is sent");
  assert.equal(textOf(result), "explored east: no sheep seen on the way; sheep: none loaded, no spawn data for this version; now 128 blocks east from where you started, at 128 64 0; unseen land from here: north 11 blocks, north-east 11 blocks, east 11 blocks, south-west 11 blocks, west 11 blocks, north-west 11 blocks, south 25 blocks, south-east 34 blocks; the sheep in sight where you started are inside protected areas");
});

test("a way refused with sheep in sight only inside protected areas: the refusal carries the clause", async () => {
  const runtime = loadedAtStart(PROTECTED_SHEEP);
  runtime.unseenAlong = async () => null;
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "sheep");
  assert.equal(result.status, "failed");
  assert.equal(textOf(result), "sheep: none loaded, no spawn data for this version; every way from here is land you have seen as far as 512 blocks: go_to a place farther than that first, then explore from there; the sheep in sight where you started are inside protected areas");
});

test("a stopped explore carries no clause", async () => {
  const runtime = loadedAtStart(PROTECTED_SHEEP);
  const controller = new AbortController();
  runtime.unseenAlong = async () => { controller.abort(); return 0; };
  const result = await exploreFor(contextFor(runtime, { signal: controller.signal }), "sheep");
  assert.deepEqual(result, { status: "stopped" });
});

test("sheep in sight, 2 with 1 protected: already in sight at the free one's place, not the protected one's", async () => {
  const free = { ...animal("sheep", 2, 96, -20, 20), protected: 1, free: { distance: 60, position: { x: 0, y: 64, z: 60 } } };
  const result = await exploreFor(ownContext(loadedAtStart(free), new Set<string>()), "sheep");
  assert.equal(result.status, "done");
  assert.equal(textOf(result), "sheep already in sight, 60 blocks south, around 0 60: get_items what you want from it hunts it there");
});

test("a mixed group in sight, free and protected sheep: no clause", async () => {
  const free = { ...animal("sheep", 2, 96, -20, 20), protected: 1, free: { distance: 60, position: { x: 0, y: 64, z: 60 } } };
  const result = await exploreFor(ownContext(loadedAtStart(free), new Set<string>()), "sheep");
  assert.equal(textOf(result).includes("inside protected areas"), false, textOf(result));
});

test("a drop explore names the nearest free source, not the first species listed", async () => {
  const runtime = knowing([], new MobsLoadAt(0, [
    { ...animal("cow", 2, 3, 0, 3), protected: 1, free: { distance: 200, position: { x: 200, y: 64, z: 0 } } },
    animal("horse", 1, 10, 0, 10),
  ]));
  runtime.names = { leather: { name: "leather", block: false, creature: false, mob: false, item: true, biome: false, biomeDimension: null, biomeCategory: null, closest: [] } };
  runtime.mobDrops = { leather: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }, { mob: "horse", chance: 1, hostile: false, loaded: 1 }] };
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "leather");
  assert.equal(textOf(result), "horse already in sight, 10 blocks east, around 10 0: a hunt step takes leather from it: hunt horse for leather");
});

test("after a walk, sheep 2 with 1 protected: the report names the free one's place, not the protected one's", async () => {
  const free = { ...animal("sheep", 2, 96, -20, 20), protected: 1, free: { distance: 4, position: { x: 100, y: 64, z: 30 } } };
  const runtime = walkingPast(free);
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "sheep");
  assert.equal(textOf(result), "explored east: now 96 blocks east from where you started, at 96 64 0; found sheep 30 blocks south, around 100 30: get_items what you want from it hunts it there; unseen land from here: north 11 blocks, north-east 11 blocks, east 11 blocks, south-west 11 blocks, west 11 blocks, north-west 11 blocks, south 25 blocks, south-east 34 blocks");
});

test("after a walk, only a protected sheep loaded: not found, the walk goes its whole way", async () => {
  const runtime = walkingPast({ ...animal("sheep", 1, 96, -20, 20), protected: 1 });
  runtime.whereabouts = { sheep: { ...SHEEP_ANSWER, loaded: 0 } };
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "sheep");
  assert.notEqual(exploredOf(result)?.found, true, textOf(result));
  assert.equal(exploredOf(result)?.complete, true, "the walk went its whole way");
});

test("the creature the explore looks for, in sight in the same leg, wins over the stop", async () => {
  const runtime = walkingPast(COW, SHEEP);
  const offered = new Set<string>();
  const result = await exploreFor(ownContext(runtime, offered), "cow");
  assert.equal(toldOf(result), undefined);
  assert.match(textOf(result), /found cow/u);
  assert.deepEqual([...offered], [], "no stop, no offer");
});

test("a stop still reports the tool the leg lost, so the model makes it again", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [{ item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" }] } },
    effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 96, y: 64, z: 0 } }; },
  };
  const result = await exploreFor(ownContext(runtime, new Set<string>()), "cow");
  assert.equal(toldOf(result), true);
  assert.match(textOf(result), /walks on; iron_pickaxe broke on the way; wooden_pickaxe remains$/u);
});

test("a leg that failed next to useful animals tells its failure, and a block in reach at that leg's end is found: no stop, no offer", async () => {
  const failed = walkingPast(SHEEP);
  failed.failNext.navigate = {
    error: "[NAVIGATION_STOPPED] Pathfinder stopped: planning_stalled.",
    effect: () => { failed.snapshot = { ...failed.snapshot, position: { x: 96, y: 64, z: 0 } }; },
  };
  const offered = new Set<string>();
  const cut = await exploreFor(ownContext(failed, offered), "cow");
  assert.equal(cut.status, "failed");
  assert.match(textOf(cut), /planning_stalled/u);
  assert.equal(exploredOf(cut)?.complete, false);
  assert.deepEqual([...offered], [], "the animals are in the next prompt's line, not offered here");

  const near = walkingPast(SHEEP);
  near.world.set("80,64,2", "oak_log");
  const found = await exploreFor(ownContext(near, offered), "oak_log");
  assert.equal(toldOf(found), undefined);
  assert.deepEqual(exploredOf(found), { target: "oak_log", label: "oak_log", found: true, complete: true, known: true });
  assert.deepEqual([...offered], []);
});

test("sheep loaded where the explore starts join the set with no stop: the model just saw them", async () => {
  const runtime = walkingPast(SHEEP);
  const base = runtime.status.bind(runtime);
  runtime.status = async () => ({ ...(await base()), mobs: [animal("sheep", 3, 10, 0, 9)] });
  const offered = new Set<string>();
  const result = await exploreFor(ownContext(runtime, offered), "cow");
  assert.equal(toldOf(result), undefined);
  assert.deepEqual([...offered].sort(), ["pen:sheep", "sheep"]);
  assert.equal(exploredOf(result)?.target, "cow");
});

test("next action from the stop: get_items for the wool hunts the sheep it named", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.simulateInventory = true;
  runtime.mobDrops = { white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 3 }] };
  const stop = await exploreFor(ownContext(runtime, new Set<string>()), "cow");
  assert.equal(toldOf(stop), true);
  const wool = await runStep({ skill: "get_items", items: [{ item: "white_wool", count: 1 }] }, contextFor(runtime));
  assert.equal(wool.status, "done", JSON.stringify(wool));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map((call) => [call.input.mob_name, call.input.drop_name]), [["sheep", "white_wool"]]);
});

/** A ready pen's note with its gate at the origin's north, as the saved note has it (no census). */
const READY_PEN: KnownPen = { state: "ready", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, facing: "north", size: 3, dimension: "overworld", madeAt: "2026-12-19T00:00:00.000Z", homeDoor: { x: 0, y: 64, z: 0 }, gates: 2 };

test("explore for a living creature in sight with a ready pen names the pen's bring first; no pen, a hostile mob, a kind with no food tag or a failed read keeps today's text", async () => {
  const sightedDetail = async (mob: NearbyMob, pen: KnownPen | null, failRead = false): Promise<string> => {
    const runtime = new FakeRuntime();
    runtime.notBlocks = new Set([mob.name]);
    runtime.snapshot = { ...runtime.snapshot, mobs: [mob] };
    runtime.whereabouts = { cow: { mob: "cow", hostile: false, loaded: 1, drops: [], eats: ["wheat"] }, donkey: { mob: "donkey", hostile: false, loaded: 1, drops: [], eats: null } };
    runtime.failReads = failRead;
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: mob.name }), contextFor(runtime, { pen: () => pen }));
    return result.status === "done" ? result.detail : "";
  };
  const cow = { name: "cow", hostile: false, kind: "animal", count: 1, distance: 40 } as const;
  const donkey = { name: "donkey", hostile: false, kind: "animal", count: 1, distance: 40 } as const;
  const zombie = { name: "zombie", hostile: true, kind: "hostile", count: 1, distance: 40 } as const;
  assert.equal(await sightedDetail(cow, READY_PEN), 'cow already in sight, 40 blocks away: pen do:"bring" leads a living one into your pen (it within 10.05 blocks of you, you within 48 of the gate); get_items what you want from it hunts it there');
  assert.equal(await sightedDetail(cow, null), "cow already in sight, 40 blocks away: get_items what you want from it hunts it there");
  assert.equal(await sightedDetail(donkey, READY_PEN), "donkey already in sight, 40 blocks away: get_items what you want from it hunts it there", "a donkey has no food tag: no bring");
  assert.equal(await sightedDetail(cow, READY_PEN, true), "cow already in sight, 40 blocks away: get_items what you want from it hunts it there", "a failed read offers no bring");
  assert.equal(await sightedDetail(zombie, READY_PEN), "zombie already in sight, 40 blocks away: hunt zombie with a hunt step if it drops what you want (get_items does not hunt a hostile mob; a hunt step needs a carried shield)");
});

// ---- a pen of the home offered at a leg's end (plan 2026-12-20-ranching-sooner Task 5) ----------------------------------

/** A home door 6 blocks from the first leg's end (x 96): in reach when the walk stops; 49 blocks off for the far case. */
const HOME_DOOR = { x: 90, y: 64, z: 0 };
const FAR_DOOR = { x: 47, y: 64, z: 0 };
const BREAD = { name: "bread", count: 20, points: 5, saturation: 1 } as const;
/** The pen bill of the smallest pen (`penBillCounts()`: 22 fences, 2 gates, size 5). */
const PEN_BILL = "a pen by your home takes 22 fences and 2 fence gates, you carry 0 and 0";
/** The sheep answer with the food list a pen needs: `eats` is the items of the sheep's food tag as the runtime's `view_block_drops` gives them (cb390d62; `world-reads.test.ts` "reads the runtime's own view_block_drops mobs output" asserts sheep eats `["wheat"]` on the fake bot's registry). */
const PEN_SHEEP: MobWhereabouts = { ...SHEEP_ANSWER, eats: ["wheat"] };

/** A home at `door` and a house of its own there: the ranch the stop's pen clauses read. */
function ranchAt(door: Position, pen: KnownPen | null = null): RanchFacts {
  const house = { size: "small", style: "medieval", door, facing: "north", materials: {} } as const;
  return {
    home: { name: "your home", door, facing: "north", dimension: "overworld", min: { x: door.x - 4, y: 64, z: door.z - 4 }, max: { x: door.x + 4, y: 70, z: door.z + 4 }, house },
    pens: pen === null ? [] : [pen],
    places: [{ name: "the small medieval house you built", detail: `door ${door.x} ${door.y} ${door.z} facing north`, own: true, house }],
    self: "",
  };
}

/** The context of an own objective's step at a home: the uses, the pen clauses and the bill, each read as the step runner reads them at a leg's end. */
function penContext(runtime: FakeRuntime, offered: Set<string>, ranch: RanchFacts, work = newWork(OWN)): SkillContext {
  const facts = new GameFacts(runtime, () => {}, () => ranch);
  return contextFor(runtime, {
    animalsOffered: offered,
    animalUses: (snapshot) => facts.animalUses(work, snapshot, undefined, "stop"),
    animalPen: (snapshot) => facts.penUses(work, snapshot, "stop"),
    penBill: (snapshot) => facts.penBillFor(snapshot),
  });
}

test("a walk that ends near the home meets sheep that give no need: stops once with the pen sentence, and no hunt sentence", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  runtime.snapshot = { ...runtime.snapshot, foods: [BREAD] };
  const offered = new Set<string>();
  const context = penContext(runtime, offered, ranchAt(HOME_DOOR));
  const result = await exploreFor(context, "cow");
  assert.equal(result.status, "done");
  assert.equal(textOf(result), `stopped for 3 sheep 20 blocks north, around 96 -20 (could be penned: they follow wheat): ${PEN_BILL}; this explore sent again walks on`);
  assert.equal(toldOf(result), true);
  assert.deepEqual([...offered], ["pen:sheep"], "a pen-only offer marks the species under its pen key, so a later food need still stops for its uses");
  const again = await exploreFor(context, "cow");
  assert.equal(toldOf(again), undefined, "sent again, the same explore walks on");
  assert.equal(exploredOf(again)?.target, "cow");
});

test("sheep that give food the bot lacks and could be penned: one stop with both, the hunt sentence first and then the pen sentence", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  const result = await exploreFor(penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR)), "cow");
  assert.equal(toldOf(result), true);
  assert.equal(textOf(result), `stopped for 3 sheep 20 blocks north, around 96 -20 (mutton: you carry no food; could be penned: they follow wheat): get_items what you want from it hunts it there: ${PEN_BILL}; this explore sent again walks on`);
  assert.equal(navigations(runtime), 1, "one stop at the first leg");
});

test("a pen stop, then a food need for the same sheep in the same objective: a second stop names only the use", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  runtime.snapshot = { ...runtime.snapshot, foods: [BREAD] };
  const context = penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR));
  assert.equal(toldOf(await exploreFor(context, "cow")), true, "the pen stop");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, foods: [] };
  const second = await exploreFor(context, "cow");
  assert.equal(textOf(second), "stopped for 3 sheep 20 blocks north, around 96 -20 (mutton: you carry no food): get_items what you want from it hunts it there; this explore sent again walks on");
});

test("an order and a far home (49 blocks off) stop for no pen: an order's sheep get no pen clause, a far home has none", async () => {
  const ordered = walkingPast(SHEEP);
  ordered.whereabouts = { ...ordered.whereabouts, sheep: PEN_SHEEP };
  ordered.snapshot = { ...ordered.snapshot, foods: [BREAD] };
  const orderWork = newWork({ ...OWN, requester: "Player1" });
  assert.equal(toldOf(await exploreFor(penContext(ordered, new Set<string>(), ranchAt(HOME_DOOR), orderWork), "cow")), undefined, "an order");

  const far = walkingPast(SHEEP);
  far.whereabouts = { ...far.whereabouts, sheep: PEN_SHEEP };
  far.snapshot = { ...far.snapshot, foods: [BREAD] };
  assert.equal(toldOf(await exploreFor(penContext(far, new Set<string>(), ranchAt(FAR_DOOR)), "cow")), undefined, "a home 49 blocks off");
});

/** A ready pen of the home's door, size 5, holding `adults` grown sheep (its census), as a bring reads it. */
const readyPenHolding = (adults: number): KnownPen => ({ state: "ready", box: { min: { x: -2, y: 64, z: -12 }, max: { x: 2, y: 64, z: -8 } }, gate: { x: 0, y: 64, z: -8 }, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-20T10:00:00Z", homeDoor: HOME_DOOR, census: { seenAt: "2026-12-20T10:00:00Z", changedAt: "2026-12-20T10:00:00Z", animals: [{ name: "sheep", adults, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });

test("a pen made for sheep only, cows met near the home: the pen sentence names the kind it is for (plan 2026-12-21-several-pens Task 8, D6)", async () => {
  const runtime = walkingPast(animal("cow", 2, 96, -20, 20));
  runtime.whereabouts = { ...runtime.whereabouts, cow: { ...COW_ANSWER, eats: ["wheat"] } };
  const sheepPen: KnownPen = { ...readyPenHolding(0), animal: "sheep" };
  const result = await exploreFor(penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR, sheepPen)), "sheep");
  assert.equal(toldOf(result), true);
  assert.equal(textOf(result), "stopped for 2 cow 20 blocks north, around 96 -20 (beef: you carry no food; could be penned: they follow wheat): get_items what you want from it hunts it there: a pen for cow by your home takes 22 fences and 2 fence gates, you carry 0 and 0; this explore sent again walks on");
});

test("a ready pen holding 3 grown sheep gives no pen clause: no stop with no need; a stop for the need alone has no pen sentence", async () => {
  const full = readyPenHolding(3);
  const fed = walkingPast(SHEEP);
  fed.whereabouts = { ...fed.whereabouts, sheep: PEN_SHEEP };
  fed.snapshot = { ...fed.snapshot, foods: [BREAD] };
  assert.equal(toldOf(await exploreFor(penContext(fed, new Set<string>(), ranchAt(HOME_DOOR, full)), "cow")), undefined, "a full pen, no need");

  const hungry = walkingPast(SHEEP);
  hungry.whereabouts = { ...hungry.whereabouts, sheep: PEN_SHEEP };
  const result = await exploreFor(penContext(hungry, new Set<string>(), ranchAt(HOME_DOOR, full)), "cow");
  assert.equal(textOf(result), "stopped for 3 sheep 20 blocks north, around 96 -20 (mutton: you carry no food): get_items what you want from it hunts it there; this explore sent again walks on", "the need alone, no pen sentence");
});

test("a ready pen holding 1 grown sheep: the stop names the pen's bring line, and no bill sentence (the home has a pen)", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  runtime.snapshot = { ...runtime.snapshot, foods: [BREAD] };
  const result = await exploreFor(penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR, readyPenHolding(1))), "cow");
  assert.equal(textOf(result), "stopped for 3 sheep 20 blocks north, around 96 -20 (your pen holds 1: pen bring leads them in, wheat held); this explore sent again walks on");
});

test("next action from the bring-line stop: pen bring runs its lead from the stop's spot (the gate within the read range), and with none near it fails with the distance from the gate", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  runtime.snapshot = { ...runtime.snapshot, foods: [BREAD] };
  // The gate stands 2 blocks south of the first leg's end (x 96, z 0): the bring's reach is the read range the stop names.
  const pen: KnownPen = { ...readyPenHolding(1), gate: { x: 96, y: 64, z: -2 } };
  const stop = await exploreFor(penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR, pen)), "cow");
  assert.equal(toldOf(stop), true);
  assert.match(textOf(stop), /your pen holds 1: pen bring leads them in/u);
  runtime.failNext.lead_animals = { error: "[LEAD_NONE_NEAR] no sheep within 10.05 blocks; the nearest is 18.0 away at 96 64 -20: walk within 10.05 blocks of it, then call again", result: { status: "failed", error: "[LEAD_NONE_NEAR] no sheep within 10.05 blocks", animal: "sheep", food: "wheat", followed: 0, inside: 0, lost: 0, gateOpen: null, at: { x: 96, y: 64, z: 0 }, nearest: { x: 96, y: 64, z: -20 } } };
  const bring = await runStep(stepSchema.parse({ skill: "pen", do: "bring", animal: "sheep" }), contextFor(runtime, { pen: () => pen }));
  assert.equal(bring.status, "failed", JSON.stringify(bring));
  assert.match(textOf(bring), /stands 18 blocks from your pen's gate/u);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "lead_animals").map((call) => call.input.animal), ["sheep"], "the bring ran its lead: no refusal of its own on reach");
});

test("a failed stop read gives no pen clause and no stop; the walk goes its whole way", async () => {
  const failing = walkingPast(SHEEP);
  failing.whereabouts = { ...failing.whereabouts, sheep: PEN_SHEEP };
  failing.snapshot = { ...failing.snapshot, foods: [BREAD] };
  failing.mobWhereabouts = async () => { throw new Error("read failed"); };
  const walked = await exploreFor(penContext(failing, new Set<string>(), ranchAt(HOME_DOOR)), "cow");
  assert.equal(toldOf(walked), undefined);
  assert.equal(exploredOf(walked)?.complete, true, "the walk went its whole way");
});

test("next action from the pen stop: get_items of a fence the bot lacks runs after the stop", async () => {
  const runtime = walkingPast(SHEEP);
  runtime.whereabouts = { ...runtime.whereabouts, sheep: PEN_SHEEP };
  runtime.snapshot = { ...runtime.snapshot, foods: [BREAD] };
  runtime.recipes = { oak_fence: HOUSE_RECIPES.oak_fence };
  const stop = await exploreFor(penContext(runtime, new Set<string>(), ranchAt(HOME_DOOR)), "cow");
  assert.equal(toldOf(stop), true);
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 4 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }] };
  const fences = await runStep({ skill: "get_items", items: [{ item: "oak_fence", count: 1 }] }, contextFor(runtime));
  assert.equal(fences.status, "done", JSON.stringify(fences));
  assert.equal(runtime.submitted.some((call) => call.tool === "craft_item"), true, "the fence is crafted, not only answered");
});
