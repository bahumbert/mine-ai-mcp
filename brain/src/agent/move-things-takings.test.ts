// What move_things takes out of the bot's own old chests is its own stock, never a partner's payment or a delivery for a
// posted need, though the partner it is owed by stands beside it or comes home later (join review of 2026-12-27).
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { memoryNote } from "../memory.ts";
import { TradeBoard } from "../relations/board.ts";
import { chest, known, playChests } from "../skills/chest-fixtures.test.ts";
import { VillageBoard } from "../village/board.ts";
import { homeAt, plotRow } from "../village/village-fixtures.test.ts";
import type { FakeRuntime } from "../testing.ts";
import { clockUntil, onClock, say } from "./agent-fixtures.test.ts";
import { ACCEPT_THEO, heldTrade, MIN, moodyAgent, PREFS, THEO_OFFER, tradingRuntime } from "./trade-fixtures.test.ts";

const OLD = { x: 0, y: 64, z: 0 };
const NEW = { x: 40, y: 64, z: 0 };
const OLD_CHEST = { x: 2, y: 64, z: -2 };
const ORDER = { spoken_to: ["Ayla"], asks: "", language: "English", say: "On my way.", route: "act", request: "carry your things from your old house to your new home", work: "building" };

/** As in game, `use_container` walks to its chest: a call on the old one leaves the bot beside it, and beside Theo when he stands there. */
function standsAtOldChest(runtime: FakeRuntime): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    const { x, z } = input as { x?: unknown; z?: unknown };
    if (tool === "use_container" && x === OLD_CHEST.x && z === OLD_CHEST.z) runtime.snapshot = { ...runtime.snapshot, position: { x: OLD_CHEST.x + 0.5, y: OLD_CHEST.y, z: OLD_CHEST.z + 1.5 } };
    return submit(tool, input);
  };
}

/** Ayla moved house, its old chest holding 5 iron_ingot, with Theo, `theoX` along, owing it 5 iron_ingot; a board for needs. */
async function movedAyla(clock: FakeClock, t: Parameters<typeof moodyAgent>[0], theoX: number) {
  const runtime = tradingRuntime();
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  // The walk to the new home takes time, as it does in game: the ticks see the hauled goods in the bag.
  runtime.durations.navigate = 5_000;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 1.5 }, chestItem: "chest", players: [{ username: "Theo", position: { x: 42, y: 64, z: 1 } }] };
  // Theo's village home makes it a member: what a need is asked of.
  runtime.areas.push(plotRow(1, "home", OLD, "Ayla"), { ...plotRow(2, "home", NEW, "Ayla"), landId: 2 }, { ...plotRow(3, "home", { x: 80, y: 64, z: 0 }, "Theo", { village: true }), landId: 3 });
  const chests = [chest(OLD_CHEST, { iron_ingot: 5 }), chest({ x: 39, y: 64, z: -1 })];
  runtime.containers = chests.map((one) => ({ ...known(one), placedBy: "Ayla" }));
  playChests(runtime, chests);
  standsAtOldChest(runtime);
  runtime.notes.push(
    memoryNote({ kind: "home", home: { ...homeAt(NEW), dimension: runtime.snapshot.dimension, moved: true } }),
    memoryNote({ kind: "haul", oldDoor: OLD, carried: [], released: { doors: [], centres: [] } }),
  );
  const trades = new TradeBoard();
  trades.post(THEO_OFFER);
  const village = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS }, { tradeBoard: trades, villageBoard: village });
  built.chat.reply(ACCEPT_THEO, ORDER);
  built.action.reply({ step: { skill: "move_things" } }, { done: "my things are moved" });
  await clock.advance(1_000);
  await built.agent.handle(say("Theo", "Ayla, take the deal"));
  await clockUntil(clock, () => heldTrade(built.agent)?.state === "agreed").catch((error: unknown) => {
    throw new Error(`no trade agreed: ${built.logs.join(" | ")} | ${String(error)}`);
  });
  /** Theo where the test has it from here on: it spoke beside her. */
  const theoGoes = () => { runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: theoX, y: 64, z: 0 } }] }; };
  return { runtime, village, theoGoes, ...built };
}

/** The order to move, until the old chest was emptied and the ticks have read the bag. */
async function moveThings(clock: FakeClock, world: Awaited<ReturnType<typeof movedAyla>>): Promise<void> {
  await world.agent.handle(say("Theo", "Ayla, move your things"));
  world.theoGoes();
  await clockUntil(clock, () => world.runtime.submitted.some((call) => call.input.operation === "withdraw"), 2 * MIN);
  await clock.advance(10_000);
}

for (const [where, theoX] of [["beside the old chest", 2], ["out of reach", 200]] as const) {
  test(`what move_things takes out pays nothing of what a partner ${where} owes, when it is taken or when the trade is due`, onClock(async (clock, t) => {
    const world = await movedAyla(clock, t, theoX);
    await moveThings(clock, world);
    assert.deepEqual(heldTrade(world.agent)?.received, []);
    // Past the time to pay back: what came while nobody was seen is credited then, unless it was the bot's own.
    await clock.advance(30 * MIN);
    assert.deepEqual(heldTrade(world.agent)?.received, []);
  }));
}

test("what move_things takes out is no delivery for a posted need whose taker stands by the new home she carries it to", onClock(async (clock, t) => {
  const world = await movedAyla(clock, t, 42);
  const bounds = { answerMs: 2 * MIN, startMs: 10 * MIN, quietMs: 15 * MIN };
  world.village.join("Theo", {});
  assert.equal(world.village.postNeed({ id: "n1", poster: "Ayla", items: [{ item: "iron_ingot", count: 5 }], activity: "mining", to: ["Theo"], bounds }), true);
  world.village.whispered("n1", ["Theo"]);
  assert.equal(world.village.takeNeed("n1", "Theo"), true);
  world.theoGoes();
  await clock.advance(5_000);
  await moveThings(clock, world);
  assert.deepEqual(world.village.needOf("n1")?.received, []);
}));
