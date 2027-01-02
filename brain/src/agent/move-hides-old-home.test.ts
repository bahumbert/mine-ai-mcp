// While a mover's move is pending with its partner here, no place and no hint gives a step that builds its old home
// (plan 2026-12-25-collab-after-trust Task 1c, second round).
import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { standsAsTemporary } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { createVillage } from "../village/controller.ts";
import { plotRow, World } from "../village/village-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "./house-opportunities.ts";

const DOOR: Position = { x: 0, y: 64, z: 2 };

type Move = "no move" | "partner here" | "partner away" | "move ended" | "the old home is beside the partner";
/** Whether each tells the step that builds the old home. */
const TOLD: ReadonlyArray<readonly [Move, boolean]> = [
  ["no move", true], ["partner here", false], ["partner away", true], ["move ended", true], ["the old home is beside the partner", true],
];

/** A bot with its memory and the village controller wired as the agent wires them, moving (or not) beside Bruno. */
function scene(move: Move) {
  const runtime = new FakeRuntime();
  const persona = testPersona();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const village = createVillage(
    { villageBoard: new World([persona.username, "Bruno"]).board, persona, runtime, otherAgents: { names: () => ["Bruno"] }, log: () => {} },
    memory,
    { rating: () => 70, recordOwnWhisper: () => {}, helped: async () => {}, gifted: async () => {}, paid: async () => {} },
  )!;
  const door = { x: move === "the old home is beside the partner" ? 21 : 200, y: 64, z: 2 };
  if (move !== "no move") village.load({ pending: { partner: "Bruno", role: "mover", door, at: new Date().toISOString() }, refusedBy: null });
  if (move === "move ended") village.load({ pending: null, refusedBy: null });
  const players = move === "partner away" ? [] : [{ username: "Bruno", position: { x: 3, y: 64, z: 3 } }];
  const snapshot: BotSnapshot = { ...runtime.snapshot, players, inventory: [], mobs: [] };
  runtime.snapshot = snapshot;
  village.saw(snapshot);
  const source: OpportunitySource = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: persona.username, village };
  return { runtime, memory, source, snapshot };
}

/** The hints that name a build step or the old house itself, as the goal tier reads them. */
async function houseHints({ source, snapshot }: ReturnType<typeof scene>): Promise<string[]> {
  const caring = await caringFor(source, snapshot, 1);
  return opportunitiesFor(source, snapshot, [], caring).map((hint) => hint.text).filter((text) => /"skill":"build"|unfinished|temporary|small home has|half built/u.test(text));
}

const halfBuilt = (self: string, extra: Partial<UnfinishedHouse> = {}): UnfinishedHouse => ({ kind: "small medieval house", template: "medieval-small", site: { door: DOOR, facing: "north" }, part: 1, owner: self, dimension: "overworld", ...extra });
const RESUME = `{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2}`;

// A plain fact that the house exists stays; the step to build there goes. A normal house, so no small-home line speaks too.
test("the unfinished old home's step is told in no place and no hint while the partner is here", async () => {
  for (const [move, told] of TOLD) {
    const bot = scene(move);
    bot.memory.building.unfinished = halfBuilt(bot.memory.username);
    const name = "your unfinished small medieval house";
    assert.deepEqual(bot.memory.knownPlaces(), [{ name, detail: told ? `door 0 64 2; ${RESUME} walks there and goes on with it` : "door 0 64 2" }], move);
    assert.deepEqual((await houseHints(bot)).filter((hint) => hint.includes("x\":0")), told ? [`${name}, door at 0 64 2: ${RESUME}`] : [], move);
  }
});

// Only the old home of its own is the move's concern: a wall, a free house and a house for another are work still to do.
test("an unfinished house that is no home of its own keeps its step while the partner is here", () => {
  for (const [name, extra, place, step] of [
    ["a house for another", { owner: "Tom" }, "your unfinished small medieval house for Tom", `{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2,"for":"Tom"}`],
    ["a free house", { as: "free" as const }, "your unfinished small medieval house", `{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2,"as":"free"}`],
  ] as const) {
    const bot = scene("partner here");
    bot.memory.building.unfinished = halfBuilt(bot.memory.username, extra);
    const [told] = bot.memory.knownPlaces();
    assert.equal(told?.name, place, name);
    assert.match(told?.detail ?? "", /walks there and goes on with it$/u, name);
    assert.ok(told?.detail.includes(step.slice(0, step.indexOf(",\"x\""))), `${name}: ${told?.detail}`);
  }
});

// The mover with no home is told to build beside its partner, never also to walk away from another's land to build.
test("a homeless mover is not told to walk away from another's land while the partner is here", async () => {
  for (const [move, told] of TOLD.filter(([move]) => move !== "the old home is beside the partner")) {
    const bot = scene(move);
    bot.runtime.queryBotData = async () => [];
    bot.memory.areas.push(plotRow(9, "home", { x: -40, y: 64, z: 2 }, "Tom"));
    const snapshot = { ...bot.snapshot, inventory: [{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }] };
    const home = (await caringFor(bot.source, snapshot, 1)).needs.find((need) => need.kind === "home")?.text ?? "";
    assert.equal(home.includes("walk away from it to build"), told, `${move}: ${home}`);
  }
});

/** The bot's small home at DOOR with no door hung. */
function doorless(memory: AgentMemory): void {
  const house = { template: "small-home-europe", family: "europe", door: DOOR, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" }, starter: true, hung: false };
  memory.setHome({ name: "home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -2, y: 64, z: 2 }, max: { x: 2, y: 67, z: 6 }, house });
}

test("the old small home with no door gives no step to hang it while the partner is here", async () => {
  const line = `your small home has no door: craft_item makes one oak_door from what you carry, get_items fetches what is short, then {"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":2}; you carry no bed; 7 spots of your home's area have no light near them: monsters can spawn there in the dark; you carry no torch`;
  for (const [move, told] of TOLD) {
    const bot = scene(move);
    bot.runtime.itemFamilies = { wooden_door: ["oak_door"] };
    doorless(bot.memory);
    assert.deepEqual(await houseHints(bot), told ? [line] : [], move);
  }
});

// The record says its door hangs and the loaded cell has none: the move's hint and the home's line must not say two things.
test("a move's own house whose door is gone is told to get the door first, not only its claim sign", async () => {
  const bot = scene("the old home is beside the partner");
  bot.runtime.itemFamilies = { wooden_door: ["oak_door"] };
  const house = { template: "small-home-europe", family: "europe", door: DOOR, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" }, starter: true, hung: true, forMove: true as const, dimension: "overworld" };
  bot.memory.setHome({ name: "home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -2, y: 64, z: 2 }, max: { x: 2, y: 67, z: 6 }, house });
  const move = (await opportunitiesFor(bot.source, bot.snapshot, [], await caringFor(bot.source, bot.snapshot, 1))).map((hint) => hint.text).filter((text) => text.startsWith("your house beside"));
  assert.deepEqual(move, [`your house beside "Bruno" has no door yet: get a door, then {"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true}; after that it needs its claim sign: carry a sign and walk back to it from farther off, if the sign's spot is free`]);
});

test("the old temporary house is not told to be improved while the partner is here", async () => {
  for (const [move, told] of TOLD) {
    const bot = scene(move);
    const house = { template: "medieval-small", family: "europe", door: DOOR, facing: "north" as const, materials: { wall: "dirt" }, dimension: "overworld" };
    bot.memory.learnPlace({ name: "the house you built", detail: "door 0 64 2 facing north", own: true, house });
    standsAsTemporary(bot.runtime, house);
    const hints = await houseHints(bot);
    assert.deepEqual(hints.filter((hint) => hint.startsWith("your house at door")), told ? [`your house at door 0 64 2 is temporary: wall dirt (the house's own: oak_planks)`] : [], `${move}: ${hints.join(" | ")}`);
  }
});
