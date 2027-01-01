// Tests of which house materials a trade is worth it for: the places the bot's own farms and home chests make known.
import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { HomeRecord } from "../mind.ts";
import type { Shortfall } from "../opportunities.ts";
import type { HouseNeed } from "../relations/trading.ts";
import { WHEAT_DROPS, wild } from "../test-support/drop-fixtures.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { others } from "./agent-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import { prepareGoalInput } from "./goal-input.ts";
import { houseTradeNeeds, type DrawPull } from "./house-trade-needs.ts";

/** A persona with no feeling either way and no hour behind it: only an unknown place is a reason to trade. */
const NEUTRAL: DrawPull = { preferences: undefined, multipliers: { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 }, chances0: {}, spent: {} };
const NO_PLACE = "you know no place for it";

const HOME: HomeRecord = {
  name: "your house", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 },
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } },
};

/** The source `houseTradeNeeds` reads, over a real memory and the game facts of `runtime`; `logs` collects its lines. */
function sourceOf(runtime: FakeRuntime) {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const persona = testPersona();
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: others(), log };
  const memory = new AgentMemory(options, new Body(runtime, log, INSTANT_TYPING));
  return { logs, memory, source: { memory, facts: new GameFacts(runtime, log), runtime, style: undefined, self: persona.username, log } };
}

const short = (item: string, count: number): Shortfall => ({ item, count, activity: "farming" });
const chest = (x: number, item: string) => ({ x, y: 64, z: 2, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item, count: 4 }] });

test("an own farm planted with the crop's seed is a known place: no reason to trade for wheat; without it, the count to carry and why", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = WHEAT_DROPS;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wheat", count: 2 }] };
  const { source, memory } = sourceOf(runtime);
  const missing = [short("wheat", 5)];
  assert.deepEqual(await houseTradeNeeds(source, runtime.snapshot, missing, NEUTRAL), [{ item: "wheat", count: 7, reason: NO_PLACE }]);
  memory.learnFarm({ crop: "wheat_seeds", size: 9, centre: { x: 10, y: 63, z: 0 }, madeAt: new Date().toISOString(), tendedAt: new Date().toISOString(), state: { planted: 80, ripe: 0, empty: 0 } });
  assert.deepEqual(await houseTradeNeeds(source, runtime.snapshot, missing, NEUTRAL), []);
});

test("what a chest inside its home holds is a known place; a chest outside the home is not", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = { oak_log: [wild("oak_log")], birch_log: [wild("birch_log")] };
  runtime.containers = [chest(1, "oak_log"), chest(9, "birch_log")];
  const { source, memory } = sourceOf(runtime);
  memory.setHome(HOME);
  const needs = await houseTradeNeeds(source, runtime.snapshot, [short("oak_log", 4), short("birch_log", 4)], NEUTRAL);
  assert.deepEqual(needs.map((need) => need.item), ["birch_log"]);
});

test("what a village warehouse's chest holds is no known place, though the chest stands inside its home", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.containers = [chest(1, "oak_log")];
  runtime.areas = [plotRow(7, "warehouse", { x: 0, y: 64, z: 2 }, "Theo")];
  const { source, memory } = sourceOf(runtime);
  memory.setHome(HOME);
  const needs = await houseTradeNeeds(source, runtime.snapshot, [short("oak_log", 4)], NEUTRAL);
  assert.deepEqual(needs.map((need) => need.item), ["oak_log"]);
});

test("the goal's trade draw is given what its temporary house still lacks of its own material, with why", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  const { source, memory } = sourceOf(runtime);
  memory.setHome(HOME);
  let house: readonly HouseNeed[] = [];
  await prepareGoalInput(source, runtime.snapshot, testPersona(), () => 0, {
    partners: ["Theo"], asksHouse: true,
    draw: async (_caringNeeds, needs) => {
      house = needs;
      return { chances: [], drawn: [], trading: {}, time: [] };
    },
  });
  assert.deepEqual(house.map(({ item, reason }) => [item, reason]), [["oak_planks", NO_PLACE]]);
  assert.ok((house[0]?.count ?? 0) > 0, "with the count to carry");
});

test("the small home's door she carries only for a trade is still a material to get", async () => {
  const runtime = new FakeRuntime();
  runtime.itemFamilies = { wooden_door: ["oak_door"] };
  runtime.recipes = { oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] }, oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const { source, memory } = sourceOf(runtime);
  const at = HOME.door;
  memory.setHome({ ...HOME, house: { template: "small-home-europe", family: "europe", door: at, facing: "north", materials: { wall: "dirt" }, starter: true } });
  let house: readonly HouseNeed[] = [];
  const owed = () => [{ item: "oak_door", count: 1, partner: "Theo", tradeId: "t1" }];
  await prepareGoalInput({ ...source, owed }, runtime.snapshot, testPersona(), () => 0, {
    partners: ["Theo"], asksHouse: true,
    draw: async (_caringNeeds, needs) => {
      house = needs;
      return { chances: [], drawn: [], trading: {}, time: [] };
    },
  });
  assert.deepEqual(house.map(({ item }) => item), ["oak_door"]);
});

test("a material that cannot be judged is logged and left out; the others are still judged", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = { oak_log: [wild("oak_log")], birch_log: [wild("birch_log")] };
  const { source, logs } = sourceOf(runtime);
  const kinds = runtime.blockKinds.bind(runtime);
  runtime.blockKinds = async (names) => {
    if (names.includes("oak_log")) throw new Error("kinds are down");
    return kinds(names);
  };
  const needs = await houseTradeNeeds(source, runtime.snapshot, [short("oak_log", 4), short("birch_log", 4)], NEUTRAL);
  assert.deepEqual(needs.map((need) => need.item), ["birch_log"]);
  assert.deepEqual(logs.filter((line) => line.startsWith("could not tell")), ["could not tell whether to trade for oak_log: Error: kinds are down"]);
});
