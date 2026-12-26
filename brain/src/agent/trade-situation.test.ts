// A hand-off and a situation (a night, a hit, a respawn) at agent level: neither is lost to the other (review 2026-12-24
// level 6 s4 B2, plan 2026-12-24-level6-f-fixes T2).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import type { BrainEvent } from "../brain-log.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, type Scope, talkOptions } from "./agent-fixtures.test.ts";
import type { SituationInfo } from "./situations.ts";
import { acquaintanceNotes, savedRelations, tradingRuntime } from "./trade-fixtures.test.ts";
import type { Work } from "./work.ts";

interface Inner {
  stack: Work[];
  situations: { raise(info: SituationInfo, snapshot: BotSnapshot): void };
  tradePlaces: { places: { told(name: string, at: { x: number; y: number; z: number }): void } };
  relations: { trades: { onDecision(d: unknown, speaker: string, snapshot: BotSnapshot, seen: unknown): Promise<unknown>; onItsWay(id: string, by: string): Promise<void> } };
}

const LISTENING: BoardPeer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} };
const NIGHT = { phase: "night" as const, minutesUntilChange: 9, timeOfDay: 13_500 };

/** Ayla with Theo online and out of sight; a walk goes on until it is cancelled. */
function trader(t: Scope, o: { readonly night?: boolean } = {}) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null, lastDeath: null, players: [{ username: "Theo", position: null }], ...(o.night === true && { clock: NIGHT }) };
  runtime.notes.push(...acquaintanceNotes("Theo"));
  runtime.durations.navigate = 100_000;
  const board = new TradeBoard();
  board.join("Theo", LISTENING);
  const events: BrainEvent[] = [];
  const bot = agentFor(t, runtime, { settings: noChanceTalkSettings() }, talkOptions({ tradeBoard: board, otherAgents: others("Theo"), journal: (e) => events.push(e), random: () => 0 }));
  const inner = bot.agent as unknown as Inner;
  /** Theo's offer agreed; with `first` "me" (I give first) a give is taken, else my wait for theirs. */
  const deal = async (first: "me" | "them"): Promise<void> => {
    inner.tradePlaces.places.told("Theo", { x: 400, y: 64, z: 0 });
    board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 5 }], first: first === "me" ? "them" : "me", postedAt: Date.now() });
    await inner.relations.trades.onDecision({ action: "accept", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 3 }], first }, "Theo", runtime.snapshot, { heardAt: Date.now(), seenOfferId: "Theo-Ayla-1" });
  };
  const handoffRuns = (): boolean => inner.stack.at(-1)?.objective.handoff !== undefined && inner.stack.at(-1)?.step !== null;
  const situationWork = (): Work | undefined => inner.stack.find((w) => w.situation !== null);
  const handoffWork = (): Work | undefined => inner.stack.find((w) => w.objective.handoff !== undefined);
  const situationEvents = (): string[] => events.flatMap((e) => (e.kind === "situation" ? [`${e.situation} ${e.event}:${e.detail ?? e.answer ?? ""}`] : []));
  return { runtime, board, events, inner, deal, handoffRuns, situationWork, handoffWork, situationEvents, ...bot };
}

const HIT = { attacker: "Bob", direct: null, kind: "player_attack", near: [], relation: null, hits: 1, minutes: 10 };
const ROWS: readonly { readonly info: SituationInfo; readonly night: boolean; readonly step: Step }[] = [
  { info: { kind: "night", cause: "Night has just fallen", raisedAt: 0 }, night: true, step: { skill: "dig_shelter" } },
  { info: { kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: HIT }, night: false, step: { skill: "go_to", x: 5, z: 5 } },
  { info: { kind: "respawn", cause: "You died and respawned", raisedAt: 0 }, night: false, step: { skill: "go_to", x: 5, z: 5 } },
];

for (const { info, night, step } of ROWS) {
  for (const [role, first] of [["wait for the giver on its way", "them"], ["give's walk", "me"]] as const) {
    test(`B2 probe 2: a ${info.kind} during the ${role} stops it at once, and the hand-off stays below the ${info.kind}`, onClock(async (clock, t) => {
      const bot = trader(t);
      await clock.advance(1_000);
      await bot.deal(first);
      await clockUntil(clock, bot.handoffRuns, 20_000);
      if (first === "them") await bot.inner.relations.trades.onItsWay("Theo-Ayla-1", "Theo");
      await clock.advance(2_000);
      const { running, objective } = bot.handoffWork()!;
      bot.action.reply({ step });
      if (night) bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: NIGHT };
      const at = clock.now();
      bot.inner.situations.raise(info, bot.runtime.snapshot);
      await clockUntil(clock, () => bot.situationWork()?.running != null, 15_000).catch(() => undefined);
      assert.ok(bot.situationWork()?.running != null, `the ${info.kind}'s step has not begun after ${(clock.now() - at) / 1000} s: ${bot.situationEvents().join(" | ")}`);
      assert.deepEqual(bot.inner.stack.map((w) => w.objective.handoff?.kind ?? w.situation?.info.kind), [first === "me" ? "give" : "await", info.kind], "set aside below it, not dropped");
      assert.equal(running?.words, objective.text, "the hand-off was a running step with its own words");
    }));
  }
}

test("a fetch from my chest set aside for a hit is not queued a second time, and takes what was left for me once", onClock(async (clock, t) => {
  const bot = trader(t);
  const { runtime } = bot;
  runtime.simulateInventory = true;
  runtime.succeedEffects.use_container = () => runtime.addItem("iron_ingot", 3);
  runtime.durations.use_container = 100_000;
  await clock.advance(1_000);
  await bot.deal("them");
  bot.board.leftInChest("Theo-Ayla-1", "Theo", "Ayla", { x: 10, y: 64, z: 0 }, [{ item: "iron_ingot", count: 3 }]);
  const fetches = (operation: string): number => runtime.submitted.filter((call) => call.input.operation === operation).length;
  const kinds = () => bot.inner.stack.map((w) => w.objective.handoff?.kind ?? w.situation?.info.kind);
  // Theo's side is paid, so hers is due: gone with the bread, it leaves the fetch alone.
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  delete runtime.durations.navigate;
  await clockUntil(clock, () => fetches("inspect") === 1, 60_000);
  runtime.durations.navigate = 100_000;
  bot.action.reply({ step: { skill: "go_to", x: 60, z: 5 } }, { done: "away from Bob" });
  bot.inner.situations.raise(ROWS[1]!.info, runtime.snapshot);
  await clockUntil(clock, () => bot.situationWork()?.running != null, 90_000);
  await clock.advance(45_000); // past the wait after which a dropped fetch is taken again
  assert.deepEqual(kinds(), ["fetch", "hit"]);
  runtime.durations.use_container = 1;
  runtime.durations.navigate = 1;
  bot.situationWork()!.running!.controller.abort();
  await clockUntil(clock, () => bot.situationWork() === undefined && bot.handoffWork() === undefined, 5 * 60_000);
  await clock.advance(60_000);
  assert.deepEqual([fetches("inspect"), fetches("withdraw")], [2, 1], "the way the hit cut, and the one that took it");
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "iron_ingot")?.count, 3);
}));

test("B2 probe 3: a give that comes due in my night shelter is put below it and cuts nothing", onClock(async (clock, t) => {
  const bot = trader(t, { night: true });
  await clock.advance(1_000);
  bot.action.reply({ step: { skill: "go_to", x: 5, z: 5 } });
  bot.inner.situations.raise({ raisedAt: 0, kind: "night", cause: "Night has just fallen" }, bot.runtime.snapshot);
  await clockUntil(clock, () => bot.situationWork()?.running != null, 30_000);
  const step = bot.situationWork()!.running!.controller;
  await bot.deal("me");
  await clock.advance(10_000);
  assert.equal(step.signal.aborted, false, "the night's step was cut for the hand-off");
  assert.deepEqual(bot.inner.stack.map((w) => w.objective.handoff?.kind ?? w.situation?.info.kind), ["give", "night"]);
}));

for (const [role, first] of [["give", "me"], ["wait", "them"]] as const) {
  test(`B2 next action: the ${role} set aside for a hit runs again once the hit is dealt with, and ends`, onClock(async (clock, t) => {
    const bot = trader(t);
    await clock.advance(1_000);
    await bot.deal(first);
    await clockUntil(clock, bot.handoffRuns, 20_000);
    bot.action.reply({ step: { skill: "go_to", x: 5, z: 5 } }, { done: "away from Bob" });
    bot.inner.situations.raise(ROWS[1]!.info, bot.runtime.snapshot);
    await clockUntil(clock, () => bot.situationWork()?.running != null, 90_000);
    const handoff = bot.handoffWork();
    assert.ok(handoff !== undefined, "the hand-off stays on the stack below the hit");
    bot.situationWork()!.running!.controller.abort();
    await clockUntil(clock, () => bot.situationWork() === undefined && bot.handoffRuns(), 90_000);
    assert.equal(bot.handoffWork(), handoff, "the same hand-off, taken up again");
    // The give finds Theo and tosses; the wait, unpaid, ends at its own bound.
    delete bot.runtime.durations.navigate;
    bot.runtime.snapshot = { ...bot.runtime.snapshot, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
    await clockUntil(clock, () => bot.handoffWork() !== handoff, 15 * 60_000);
  }));
}

test("G5: a night during the drop waits for its answer, and the give counts", onClock(async (clock, t) => {
  const bot = trader(t);
  await clock.advance(1_000);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  bot.runtime.durations.navigate = 1;
  bot.runtime.durations.drop_item = 3;
  bot.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true } });
  // The drop is out until the night's answer has stopped the hand-off.
  let release = (): void => {};
  const answered = new Promise<void>((resolve) => { release = resolve; });
  const wait = bot.runtime.wait.bind(bot.runtime);
  bot.runtime.wait = async (id) => { if (bot.runtime.submitted.at(-1)?.tool === "drop_item") await answered; return wait(id); };
  await bot.deal("me");
  await clockUntil(clock, () => bot.runtime.submitted.some((c) => c.tool === "drop_item"), 20_000);
  bot.action.reply({ step: { skill: "dig_shelter" } });
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: NIGHT };
  bot.inner.situations.raise(ROWS[0]!.info, bot.runtime.snapshot);
  await clockUntil(clock, () => bot.situationEvents().some((e) => e.startsWith("night decided")), 20_000);
  await clock.advance(2_000);
  release();
  await clockUntil(clock, () => bot.situationWork()?.running != null, 90_000);
  assert.deepEqual(bot.runtime.cancelled, [], "the drop ran to its answer");
  assert.equal(savedRelations(bot.runtime)[0]?.trades[0]?.state, "i_gave");
}));

for (const [during, between] of [
  ["a hand-off is taken", async (bot: ReturnType<typeof trader>, clock: FakeClock) => { await bot.deal("me"); await clockUntil(clock, () => bot.handoffWork() !== undefined, 20_000); }],
  ["a give ends", async (bot: ReturnType<typeof trader>, clock: FakeClock) => {
    await clockUntil(clock, () => bot.handoffWork() === undefined, 90_000);
  }],
] as const) {
  test(`G2: ${during} while the night question is open: the answer still counts`, onClock(async (clock, t) => {
    const bot = trader(t);
    await clock.advance(1_000);
    if (during === "a give ends") {
      bot.runtime.durations.navigate = 20;
      await bot.deal("me");
      await clockUntil(clock, bot.handoffRuns, 20_000);
    }
    const release = bot.action.hold();
    bot.action.reply({ step: { skill: "dig_shelter" } });
    bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: NIGHT };
    bot.inner.situations.raise(ROWS[0]!.info, bot.runtime.snapshot);
    await clockUntil(clock, () => bot.action.requests.length > 0, 20_000);
    await between(bot, clock);
    release();
    await clockUntil(clock, () => bot.situationWork()?.running != null, 90_000).catch(() => undefined);
    assert.ok(bot.situationWork()?.running != null, `no shelter: ${bot.situationEvents().join(" | ")}`);
  }));
}

test("G2: bedtime over a give starts its bed: the stopped give does not void it", onClock(async (clock, t) => {
  const bot = trader(t);
  await clock.advance(1_000);
  await bot.deal("me");
  await clockUntil(clock, bot.handoffRuns, 20_000);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: { ...NIGHT, sleeping: false }, inventory: [...bot.runtime.snapshot.inventory, { name: "white_bed", count: 1 }] };
  bot.action.reply({ step: { skill: "sleep" } });
  bot.inner.situations.raise({ raisedAt: 0, kind: "bedtime", cause: "Beds work now" }, bot.runtime.snapshot);
  const slept = (): boolean => bot.runtime.submitted.some((c) => c.tool === "sleep");
  await clockUntil(clock, slept, 90_000).catch(() => undefined);
  assert.ok(slept(), `no sleep: ${bot.situationEvents().join(" | ")}`);
}));

test("G1: in a night shelter a paid trade's partner is told its clock waits, and hears the pause end in the morning", onClock(async (clock, t) => {
  const told: (string | null)[] = [];
  const bot = trader(t);
  bot.board.join("Theo", { ...LISTENING, payBackPaused: async (_id: string, _by: string, why: string | null) => { told.push(why); } });
  await clock.advance(1_000);
  await bot.deal("them");
  await clockUntil(clock, bot.handoffRuns, 20_000);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 3 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  await clock.advance(5_000);
  bot.action.reply({ step: { skill: "dig_shelter" } });
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: NIGHT, players: [{ username: "Theo", position: null }] };
  bot.inner.situations.raise(ROWS[0]!.info, bot.runtime.snapshot);
  await clockUntil(clock, () => told.length > 0, 90_000);
  assert.deepEqual(told, ["is sheltering until day"]);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 9, timeOfDay: 1_000 } };
  await clockUntil(clock, () => told.length > 1, 90_000);
  assert.deepEqual(told, ["is sheltering until day", null]);
}));
