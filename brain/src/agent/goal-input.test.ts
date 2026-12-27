// What the goal is told about trading (plan 2026-12-24-wild-trade-a2 Task 10b): the door, sign or swap materials its
// standing home lacks, and that no trade is put beside a missing weapon, bow, armour or food unless it brings that.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOptions } from "../agent.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { memoryNote } from "../memory.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { warehouseMember } from "../village/village-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import { prepareGoalInput } from "./goal-input.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Preferences } from "../persona.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { wild } from "../test-support/drop-fixtures.ts";
import { VillageBoard } from "../village/board.ts";
import { agentFor, noChanceTalkSettings, onClock, others, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import { acquaintanceNotes, ARMED, goalCall as goalInput, HOME_DOOR, smallHomeNote, tradingRuntime } from "./trade-fixtures.test.ts";

/** The goal's hints of Ayla, a member of the village, with `inventory` and no chest to be seen in her warehouse. */
async function warehouseHints(inventory: BotSnapshot["inventory"]): Promise<readonly string[]> {
  const { ayla } = warehouseMember();
  const persona = { ...testPersona(), username: "Ayla" };
  const runtime = ayla.runtime;
  runtime.itemFamilies = { storage: ["chest"] };
  runtime.snapshot = { ...runtime.snapshot, inventory, chestItem: "chest" };
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  memory.areas.push(...ayla.memory.areas);
  memory.home = ayla.memory.home;
  const source = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: "Ayla", village: ayla.controller };
  const { opportunities } = await prepareGoalInput(source, { ...await runtime.status(), dimension: "minecraft:overworld" }, persona, () => 0.5);
  return opportunities.map((found) => found.text).filter((text) => text.includes("shared warehouse"));
}

test("a member who carries something to store is hinted that its warehouse holds no chest yet, with the step (village run J1)", async () => {
  const [hint, ...more] = await warehouseHints([{ name: "cobblestone", count: 64 }]);
  assert.deepEqual(more, []);
  assert.ok(hint?.startsWith(`your village's shared warehouse holds no chest yet; a chest placed inside it is open to every member: {"skill":"get_items","items":[{"item":"chest","count":1}]} gets one, then {"skill":"store_items",`), hint);
  assert.deepEqual(await warehouseHints([]), [], "nothing to put in: no hint");
});

const HATES_WOOD: Preferences = { loves: [], likes: [], dislikes: [], hates: ["woodcutting"] };
/** Hating care, a weapon or armour need is found and left out of the goal's lines. */
const HATES_CARE: Preferences = { ...HATES_WOOD, hates: ["woodcutting", "caring"] };
const DOOR_CELL = `${HOME_DOOR.x},${HOME_DOOR.y},${HOME_DOOR.z}`;
const TRADE_DRAWN = /feel most like [^.]*trading items with someone/u;
const TRADE_LINE = /trade for [^"\\]*/u;

interface Setup {
  readonly home?: ReturnType<typeof smallHomeNote> | null;
  readonly snapshot?: Partial<BotSnapshot>;
  readonly preferences?: Preferences;
  readonly extra?: Partial<AgentOptions>;
  readonly partner?: string;
  readonly stance?: string;
}

/**
 * A bot that knows Theo, another bot of this brain 30 blocks away, with the planner able to make a door and a sign from
 * wood; `home` is its small home note (null: it has none). `asks` takes needs before the first goal is asked.
 */
function homeBot(t: Scope, { home = smallHomeNote(), snapshot = {}, preferences = HATES_WOOD, extra = {}, partner = "Theo", stance }: Setup = {}) {
  const runtime = tradingRuntime();
  runtime.recipes = {
    oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
    oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] },
    oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] },
    iron_sword: { makes: 1, needs: [{ item: "iron_ingot", count: 2 }] },
  };
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.notDropped = new Set([...runtime.notDropped, "oak_door", "oak_sign", "iron_sword"]);
  runtime.blockTags = { oak_log: ["logs"], oak_door: ["doors"] };
  runtime.itemFamilies = { wooden_door: ["oak_door"], sign: ["oak_sign"], sword: ["iron_sword"], axe: [] };
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: partner, position: { x: 30, y: 64, z: 0 } }], ...snapshot };
  runtime.notes = [...acquaintanceNotes("Theo"), ...(home === null ? [] : [home])];
  const settings = { ...noChanceTalkSettings(), ...(stance !== undefined && { combatStance: stance }) };
  const built = agentFor(t, runtime, { goal: "Look after your home.", preferences, settings },talkOptions({ otherAgents: others("Theo"), random: () => 0, ...extra }));
  built.planner.reply({ objective: "gather stone" });
  return { runtime, ...built, asks: (built.agent as unknown as { asks: TradeAsks }).asks };
}

/** The bot's own get of `items` failed: they are needs a trade could bring. */
const failedToGet = (asks: TradeAsks, ...items: string[]) => asks.failed(new Map(items.map((item) => [item, 1])), [], monotonicNow());
/** A step hint named `item`. */
const hinted = (asks: TradeAsks, item: string) => asks.hinted({ item, count: 4, reason: "you hate cutting wood" }, [], monotonicNow());

/** A standing small home whose walls were put up in dirt, to be swapped back. */
function dirtWalledHome(): ReturnType<typeof smallHomeNote> {
  const house = { size: "small" as const, style: "medieval", door: HOME_DOOR, facing: "north" as const, materials: { wall: "dirt" } };
  return memoryNote({ kind: "home", home: { name: "your house", door: HOME_DOOR, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house } });
}

test("a small home: a carried door is not named, with it hung the sign is, and dirt walls name what swapping them takes", onClock(async (clock, t) => {
  const carried = homeBot(t, { snapshot: { inventory: [{ name: "oak_door", count: 1 }] } });
  assert.doesNotMatch(await goalInput(clock, carried.planner), /trade for/u, "door carried");
  const hung = homeBot(t);
  hung.runtime.world.set(DOOR_CELL, "oak_door");
  assert.match(await goalInput(clock, hung.planner), /trade for 1 oak_sign \(you hate cutting wood\): ask Theo/u, "door hung");
  const swap = homeBot(t, { home: dirtWalledHome() });
  assert.match(await goalInput(clock, swap.planner), /trade for \d+ oak_(?:planks|log)\b[^"\\]*: ask Theo/u, "dirt walls");
}));

test("with no home standing, unfinished or not, no house material is traded for", onClock(async (clock, t) => {
  const site = { door: { x: 40, y: 64, z: 2 }, facing: "north" as const };
  for (const unfinished of [false, true]) {
    const built = homeBot(t, { home: unfinished ? memoryNote({ kind: "unfinished_house", house: { kind: "small medieval house", site, part: 1 } }) : null });
    assert.doesNotMatch(await goalInput(clock, built.planner), /trade for/u, `unfinished ${unfinished}`);
  }
}));

test("what an open need of its own asks its village for is not put up to trade too: one lack is asked once", onClock(async (clock, t) => {
  const village = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  const alone = homeBot(t, { home: null });
  failedToGet(alone.asks, "oak_log");
  assert.match(await goalInput(clock, alone.planner), /trade for [^"\\]*oak_log/u, "no need open");
  const asking = homeBot(t, { home: null, extra: { villageBoard: village } });
  failedToGet(asking.asks, "oak_log");
  village.postNeed({ id: "n1", poster: "Ayla", items: [{ item: "oak_log", count: 4 }], activity: "woodcutting", to: ["Theo"], bounds: { answerMs: 120_000, startMs: 600_000, quietMs: 900_000 } });
  assert.doesNotMatch(await goalInput(clock, asking.planner), /(?:trade for|could not get) [^"\\]*oak_log/u);
}));

/** The runtime's combat settings as it starts, which the persona's stance then sets. */
const RANGED_POLICY = { revision: "r1", digStraightDown: false, criticalHealth: 8, combatSet: {}, combatDefaults: { engagement: "respond_to_threats", hide: "when_recovery_possible", engage_min_health: 12, critical_health: 8, recover_to_health: 18, prefer_ranged: false, fight_margin: 1 } };

/** Each open need no other trade is put beside, as the status shows it. */
const BLOCKING: readonly (readonly [string, Setup])[] = [
  ["no weapon", { snapshot: { combat: { ...ARMED, melee: null } } }],
  ["no bow", { stance: "defend_and_run", snapshot: { policy: RANGED_POLICY } }],
  ["armour carried and not worn", { snapshot: { gearBetter: [{ slot: "torso", item: "iron_chestplate", sourceSlot: 10 }] } }],
  ["an armour piece to craft", { snapshot: { gearCraftable: [{ slot: "head", item: "iron_helmet", table: true }] } }],
  ["starving", { snapshot: { food: 4 } }],
];
/** Where a want to trade can come from. */
const SOURCES: readonly (readonly [string, Setup["home"], (asks: TradeAsks) => void])[] = [
  ["a house need", smallHomeNote(), () => undefined],
  ["a failed need", null, (asks) => failedToGet(asks, "oak_log")],
  ["a hinted need", null, (asks) => hinted(asks, "oak_log")],
];

for (const [need, setup] of BLOCKING) {
  test(`${need}: no trade line and no place for trading, with a house need, a failed need or a hinted one`, onClock(async (clock, t) => {
    for (const [source, home, want] of SOURCES) {
      const built = homeBot(t, { ...setup, home, preferences: HATES_CARE });
      want(built.asks);
      const prompt = await goalInput(clock, built.planner);
      assert.doesNotMatch(prompt, TRADE_LINE, source);
      assert.doesNotMatch(prompt, /feel most like [^.]*trading/u, source);
    }
  }));
}

test("a worn tool and food a little short hold no trade back", onClock(async (clock, t) => {
  const inventory = [{ name: "iron_pickaxe", count: 1, families: ["pickaxe"], durability: { remaining: 3, maximum: 250 } }];
  const built = homeBot(t, { snapshot: { inventory, food: 20, foods: [] } });
  const prompt = await goalInput(clock, built.planner);
  assert.match(prompt, /your iron_pickaxe has 3 uses left/u);
  assert.match(prompt, /trade for 1 oak_door/u);
  assert.match(prompt, TRADE_DRAWN);
}));

test("a bow short of arrows and a tool to craft hold no trade back", onClock(async (clock, t) => {
  for (const [name, setup] of [
    ["few arrows", { stance: "defend_and_run", snapshot: { policy: RANGED_POLICY, combat: { ...ARMED, bow: "bow", arrows: 1 } } }],
    ["a tool to craft", { snapshot: { gearCraftable: [{ slot: "hand", item: "iron_pickaxe", table: true }] } }],
  ] as const) {
    const built = homeBot(t, setup);
    assert.match(await goalInput(clock, built.planner), /trade for 1 oak_door/u, name);
  }
}));

test("once the weapon is there, the trade line is back", onClock(async (clock, t) => {
  const built = homeBot(t, { snapshot: { combat: { ...ARMED, melee: null } } });
  built.planner.reply({ objective: "gather wood" });
  built.action.reply({ done: "stone gathered" }, { done: "wood gathered" });
  assert.doesNotMatch(await goalInput(clock, built.planner), /trade for/u);
  built.runtime.snapshot = { ...built.runtime.snapshot, combat: ARMED };
  assert.match(await goalInput(clock, built.planner, 2), /trade for 1 oak_door/u);
}));

test("with no weapon, the want that is a weapon stays in the line and the others drop", onClock(async (clock, t) => {
  const both = homeBot(t, { home: null, snapshot: { combat: { ...ARMED, melee: null } } });
  failedToGet(both.asks, "oak_log", "iron_sword");
  const prompt = await goalInput(clock, both.planner);
  assert.match(prompt, /trade for 1 iron_sword \(you could not get it\): ask Theo/u);
  assert.match(prompt, TRADE_DRAWN);
  const log = homeBot(t, { home: null, snapshot: { combat: { ...ARMED, melee: null } } });
  failedToGet(log.asks, "oak_log");
  const bare = await goalInput(clock, log.planner);
  assert.doesNotMatch(bare, /trade for/u);
  assert.doesNotMatch(bare, /feel most like [^.]*trading/u);
}));

test("with no weapon, the line for a player partner and the one with the chat mod stay", onClock(async (clock, t) => {
  for (const [name, setup] of [
    ["a player", { partner: "Steve", extra: { otherAgents: others() } }],
    ["the chat mod", { extra: { localizedChat: { range: 64 } } }],
  ] as const) {
    const built = homeBot(t, { home: null, snapshot: { combat: { ...ARMED, melee: null } }, ...setup });
    (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("steve", monotonicNow());
    failedToGet(built.asks, "oak_log");
    const prompt = await goalInput(clock, built.planner);
    assert.match(prompt, /trade for oak_log you could not get: ask (?:Steve|Theo)/u, name);
    assert.match(prompt, TRADE_DRAWN, name);
  }
}));
