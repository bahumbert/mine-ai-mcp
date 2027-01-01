// A running agent from the goal hint of another's house to the work call that can ask (plan 2026-12-23-collab-s2a-chests
// Task 12c, spec D6): the goal prompt, the objective it picks, the first work call, and a mined block had by its drop.
import assert from "node:assert/strict";
import test from "node:test";
import { memoryNote } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { TradeAsks } from "../relations/trading.ts";
import { FakeRuntime, until } from "../testing.ts";
import { agentFor, clockUntil, onClock, others, say, steveAt, talkOptions } from "./agent-fixtures.test.ts";

/** How the offer line starts after the items it says are lacked. */
const OFFER = `"Bo" has a house near: you can ask them for items`;
const USAGE = `"skill":"ask_chest"`;

/** Ayla's small home 40 blocks off, its door not hung yet: what a standing house lacks is its door (`houseMaterials`; with no home standing nothing is lacked by name, a small home takes any full blocks). */
const DOORLESS_HOME: HomeRecord = {
  name: "your small home", door: { x: -40, y: 64, z: 0 }, facing: "north", dimension: "overworld", min: { x: -42, y: 63, z: 0 }, max: { x: -38, y: 67, z: 4 },
  house: { template: "small-home-europe", family: "europe", door: { x: -40, y: 64, z: 0 }, facing: "north", materials: { wall: "dirt" }, starter: true, dimension: "overworld" },
};

/**
 * Ayla and Bo on one chest board, Bo's claimed house two blocks off. `homed` (the default): Ayla's small home has no door
 * yet, so its house materials are lacked; false: she has no house.
 */
function nearBosHouse(t: Parameters<typeof agentFor>[0], persona: { readonly goal?: string; readonly style?: string } = {}, homed = true) {
  const runtime = new FakeRuntime();
  if (homed) runtime.notes = [memoryNote({ kind: "home", home: DOORLESS_HOME })];
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [["Bo", "structure", 1, 63, -1, 3, 66, 1, 2, 64, 0, "2026-12-23T10:00:00.000Z"]] : query(sql));
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Bo", position: { x: 2, y: 64, z: 0 } }] };
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Bo");
  const tiers = agentFor(t, runtime, persona, talkOptions({ chestBoard: board, otherAgents: others("Bo") }));
  const sent = (requests: readonly (readonly { readonly content: string }[])[], index: number) => (requests[index] ?? []).map((turn) => turn.content).join("\n");
  return { runtime, board, ...tiers, sent };
}

const GOAL = { goal: "live well", style: "medieval" };

test("a goal picked from the offer of a house gets the offer and the ask_chest line in its first work call, with no step between", async (t) => {
  const h = nearBosHouse(t, GOAL);
  h.planner.reply({ objective: "Ask Bo for planks from their chest", for: "building" });
  h.action.reply({ give_up: "enough" });
  await until(() => h.action.requests.length >= 1, 5_000);
  const goal = h.sent(h.planner.requests, 0);
  assert.match(goal, /^- you lack [^\n]*: "Bo" has a house near/mu, "the goal line names no kind of work");
  const work = h.sent(h.action.requests, 0);
  assert.match(work, new RegExp(`^- you lack [^\\n]*: ${OFFER}`, "mu"));
  assert.ok(work.includes(USAGE));
});

// Plan 2026-12-26-collab-share-and-lend Task 5b: after "you are a stranger" the offer says so and names no ask, for 30 minutes.
for (const { minutesAgo, barred } of [{ minutesAgo: 29, barred: true }, { minutesAgo: 31, barred: false }]) {
  test(`${minutesAgo} minutes after Bo lent her nothing as a stranger, the goal call and first work call ${barred ? "say Bo lends only to village and friends, with no ask_chest line" : "offer the ask again"}`, onClock(async (clock, scope) => {
    const h = nearBosHouse(scope, GOAL);
    const askedAt = monotonicNow() - minutesAgo * 60_000;
    h.board.post({ owner: "Bo", asker: "Ayla", items: [{ item: "oak_door", count: 1 }], say: "A door?", postedAt: askedAt, dimension: "overworld" });
    h.board.answer("Bo", "Ayla", { lend: "no", why: "stranger" }, askedAt);
    h.planner.reply({ objective: "Ask Bo for planks from their chest", for: "building" });
    h.action.reply({ give_up: "enough" });
    await clockUntil(clock, () => h.action.requests.length >= 1);
    const said = `"Bo" lends only to their village and friends: you can trade with them`;
    const goal = h.sent(h.planner.requests, 0);
    const work = h.sent(h.action.requests, 0);
    assert.equal(goal.includes(said), barred, goal);
    assert.equal(work.includes(said), barred, work);
    assert.equal(work.includes(USAGE), !barred, work);
  }));
}

test("a goal of asking for materials partly carried still gets the offer and the ask_chest line in its first work call", async (t) => {
  // No house: nothing is lacked for one by name (main's small homes), so the lack is the needs list's, 4 planks wanted.
  const h = nearBosHouse(t, GOAL, false);
  (h.agent as unknown as { asks: TradeAsks }).asks.needs.set([{ item: "oak_planks", count: 4 }], monotonicNow());
  // Some of the material carried, less than is needed: the goal call still says it is lacked.
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "oak_planks", count: 1 }] };
  h.planner.reply({ objective: "Ask Bo for planks from their chest", for: "building" });
  h.action.reply({ give_up: "enough" });
  await until(() => h.action.requests.length >= 1, 5_000);
  assert.match(h.sent(h.planner.requests, 0), /^- you lack [^\n]*: "Bo" has a house near/mu);
  const work = h.sent(h.action.requests, 0);
  assert.ok(work.includes(`: ${OFFER}`), work);
  assert.ok(work.includes(USAGE));
});

// Plan 2026-12-23-collab-s2a-chests Task 18, spec D11: the put offer goes with the ask_chest line, after a store that found no room.
for (const { usedSlots, offered } of [{ usedSlots: 27, offered: true }, { usedSlots: 3, offered: false }]) {
  test(`after a store_items that found ${offered ? "no room" : "room"}, the next work call ${offered ? "offers to ask Bo to keep items" : "has no ask_chest line"}`, async (t) => {
    const h = nearBosHouse(t, GOAL);
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "cobblestone", count: 8 }], chestItem: "chest" };
    h.runtime.containers = [{ x: -40, y: 64, z: 2, blockName: "chest", slotCount: 27, usedSlots }];
    h.runtime.succeedEffects.use_container = () => h.runtime.addItem("cobblestone", -8);
    h.chat.reply({ say: "On it.", route: "act", request: "store your cobblestone" });
    h.action.reply({ step: { skill: "store_items", items: [{ item: "cobblestone" }] } }, { give_up: "enough" });
    await h.agent.handle(say("Steve", "Ayla store your cobblestone"));
    await until(() => h.action.requests.length >= 2, 5_000);
    const [first, next] = [h.sent(h.action.requests, 0), h.sent(h.action.requests, 1)];
    // An order's call names who can be asked for goods; room is offered only after a store that found none.
    assert.doesNotMatch(first, /"put"|found no room/u, "before the store, no room is offered");
    assert.equal(next.includes(`- your store found no room: "Bo" has a house near: you can ask them to keep items in their chest`), offered, next);
    assert.equal(next.includes(`"skill":"ask_chest","owner":"<username>","op":"take"|"put"`), offered, next);
  });
}

test("a goal of talking to the owner of the offered house still goes to the talk, with no work call", async (t) => {
  const h = nearBosHouse(t, GOAL);
  h.planner.reply({ objective: "Chat with Bo", for: "chatting with someone" });
  h.chat.reply({ open: true, to: ["Bo"], topic: "the village", length: "short", say: "Hello Bo." });
  await until(() => h.chat.requests.length >= 1, 5_000);
  assert.match(h.sent(h.planner.requests, 0), /has a house near/u);
  assert.equal(h.action.requests.length, 0);
});

test("a failed objective of its own leaves a mined block whose drop is carried off the needs list: the next goal call does not lack it", async (t) => {
  const h = nearBosHouse(t, GOAL);
  h.runtime.simulateInventory = true;
  h.planner.reply({ objective: "Mine iron ore", for: "mining" }, { objective: "Ask Bo for planks from their chest", for: "building" });
  h.action.reply({ step: { skill: "collect_block", block: "iron_ore", count: 3 } }, { give_up: "enough" });
  await until(() => h.planner.requests.length >= 2, 5_000);
  const goal = h.sent(h.planner.requests, 1);
  assert.match(goal, /^- you lack [^\n]*: "Bo" has a house near/mu, "the house materials are still lacked");
  assert.doesNotMatch(goal.match(/^- you lack [^\n]*/mu)?.[0] ?? "", /iron_ore/u);
});

test("after a mined block whose drop is carried, the next work call offers no chest for the block", async (t) => {
  const h = nearBosHouse(t);
  h.runtime.simulateInventory = true;
  h.chat.reply({ say: "On it.", route: "act", request: "mine iron ore" });
  h.action.reply({ step: { skill: "collect_block", block: "iron_ore", count: 3 } }, { give_up: "enough" });
  await h.agent.handle(say("Steve", "Ayla mine iron ore"));
  await until(() => h.action.requests.length >= 2, 5_000);
  const next = h.sent(h.action.requests, 1);
  assert.match(next, /raw_iron/u);
  assert.doesNotMatch(next, /has a house near|you lack/u);
});
