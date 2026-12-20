// An explore that stops for an animal in sight that gives what the bot lacks (plan 2026-12-16-l6-explore-enough Task 9, spec D6).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { newWork } from "../agent/work.ts";
import type { KnownPen } from "../memory.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, knowing, MobsLoadAt } from "./skill-fixtures.test.ts";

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
  assert.deepEqual([...offered], ["sheep"]);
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

test("explore for a living creature in sight with a ready pen names the pen's bring first; no pen or a hostile mob keeps today's text", async () => {
  const sightedDetail = async (mob: NearbyMob, pen: KnownPen | null): Promise<string> => {
    const runtime = new FakeRuntime();
    runtime.notBlocks = new Set([mob.name]);
    runtime.snapshot = { ...runtime.snapshot, mobs: [mob] };
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: mob.name }), contextFor(runtime, { pen: () => pen }));
    return result.status === "done" ? result.detail : "";
  };
  const cow = { name: "cow", hostile: false, kind: "animal", count: 1, distance: 40 } as const;
  const zombie = { name: "zombie", hostile: true, kind: "hostile", count: 1, distance: 40 } as const;
  assert.equal(await sightedDetail(cow, READY_PEN), 'cow already in sight, 40 blocks away: pen do:"bring" leads a living one into your pen (it within 10.05 blocks of you, you within 48 of the gate); get_items what you want from it hunts it there');
  assert.equal(await sightedDetail(cow, null), "cow already in sight, 40 blocks away: get_items what you want from it hunts it there");
  assert.equal(await sightedDetail(zombie, READY_PEN), "zombie already in sight, 40 blocks away: hunt zombie with a hunt step if it drops what you want (get_items does not hunt a hostile mob; a hunt step needs a carried shield)");
});
