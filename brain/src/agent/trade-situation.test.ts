// A hand-off and a situation (a night, a hit, a respawn) at agent level: neither is lost to the other (review 2026-12-24
// level 6 s4 B2, plan 2026-12-24-level6-f-fixes T2).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import type { BrainEvent } from "../brain-log.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import { DEFAULT_POLICY } from "../testing.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, type Scope, talkOptions } from "./agent-fixtures.test.ts";
import type { SituationInfo } from "./situations.ts";
import { pushSituation } from "./stack.ts";
import { acquaintanceNotes, savedRelations, tradingRuntime } from "./trade-fixtures.test.ts";
import { cannotTakeWords, isAwayOnPlayerOrder } from "./trade-work.ts";
import { newWork, type Work } from "./work.ts";

interface Inner {
  stack: Work[];
  situations: { raise(info: SituationInfo, snapshot: BotSnapshot): void };
  tradePlaces: { places: { told(name: string, at: { x: number; y: number; z: number }): void } };
  relations: { trades: { onDecision(d: unknown, speaker: string, snapshot: BotSnapshot, seen: unknown): Promise<unknown>; onItsWay(id: string, by: string): Promise<void>; partnerEnded(id: string, by: string, why: string): Promise<void> } };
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
  assert.equal(bot.board.cannotTake("Ayla"), "is sheltering until day", "a partner asks the board before its toss");
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 9, timeOfDay: 1_000 } };
  await clockUntil(clock, () => told.length > 1, 90_000);
  assert.deepEqual(told, ["is sheltering until day", null]);
  await clockUntil(clock, () => bot.board.cannotTake("Ayla") === null, 90_000);
}));

test("a shelter or a sleep, running or planned, as a plain step too, takes no goods; a hit, low health or no work can", () => {
  const work = (step: Step | null, planned: Step | null = null) => ({
    ...newWork({ text: "for the night", requester: null, purpose: null }),
    running: step === null ? null : { step, controller: new AbortController() },
    planned: planned === null ? null : { kind: "step" as const, thought: "", step: planned },
  });
  for (const step of [{ skill: "dig_shelter" }, { skill: "sleep" }] as const) {
    assert.equal(cannotTakeWords([work(step)]), "is sheltering until day", `running ${step.skill}`);
    assert.equal(cannotTakeWords([work(null, step)]), "is sheltering until day", `planned ${step.skill}`);
  }
  const homeSleep = { skill: "sleep", home: true } as const;
  assert.equal(cannotTakeWords([work(homeSleep)]), "is going home to sleep", "a walk home, by day too, is no shelter until day");
  assert.equal(cannotTakeWords([work(null, homeSleep)]), "is going home to sleep");
  assert.equal(cannotTakeWords([work({ skill: "dig_shelter" }), work(null, homeSleep)]), "is sheltering until day", "a running shelter below says it");
  assert.equal(cannotTakeWords([work({ skill: "go_to", x: 5, z: 5 }, { skill: "dig_shelter" })]), null, "what runs is read before what is planned");
  assert.equal(cannotTakeWords([work(null, { skill: "dig_shelter" }), work({ skill: "go_to", x: 5, z: 5 })]), null, "a shelter only planned below the top is not running");
  assert.equal(cannotTakeWords([work({ skill: "go_to", x: 5, z: 5 })]), null);
  assert.equal(cannotTakeWords([work(null)]), null);
  assert.equal(cannotTakeWords([]), null);
  for (const kind of ["hit", "low_health"] as const) {
    const choice = { ...work(null, { skill: "go_to", x: 5, z: 5 }), situation: { info: { kind, cause: "You are hurt", raisedAt: 0 }, order: null, told: false } };
    assert.equal(cannotTakeWords([choice]), null, `${kind}, not dug in`);
    assert.equal(cannotTakeWords([work({ skill: "dig_shelter" }), choice]), "is sheltering until day", `${kind} over a running shelter`);
  }
});

const DAY = { phase: "day" as const, minutesUntilChange: 9, timeOfDay: 1_000 };
const SHORT = "is hiding for a few minutes";
const UNTIL_DAY = "is sheltering until day";

/** Work at a shelter step: `begunByDay` given, it runs and told so; else it is planned, on the status `clock` shows (none: not read yet). */
function atShelter(step: Step, o: { readonly begunByDay?: boolean; readonly clock?: typeof DAY | typeof NIGHT } = {}): Work {
  const work = newWork({ text: "shelter", requester: null, purpose: null });
  if (o.clock !== undefined) work.lastSnapshot = { ...tradingRuntime().snapshot, clock: o.clock };
  if (o.begunByDay === undefined) work.planned = { kind: "step", thought: "", step };
  else work.running = { step, controller: new AbortController(), shelterBegunByDay: o.begunByDay };
  return work;
}

test("a hide for its minutes is said as a short one by day, as until day by night or without minutes, and not at all before its day or night is read", () => {
  const hide = { skill: "dig_shelter", minutes: 5 } as const;
  for (const step of [hide, { ...hide, home: true } as const]) {
    const at = "home" in step ? "at home" : "dug in";
    assert.equal(cannotTakeWords([atShelter(step, { begunByDay: true })]), SHORT, `${at}, begun by day`);
    assert.equal(cannotTakeWords([atShelter(step, { begunByDay: true, clock: NIGHT })]), SHORT, `${at}, begun by day, night fallen since`);
    assert.equal(cannotTakeWords([atShelter(step, { begunByDay: false, clock: DAY })]), UNTIL_DAY, `${at}, begun by night, day broken since`);
    assert.equal(cannotTakeWords([atShelter(step, { clock: DAY })]), SHORT, `${at}, planned by day`);
    assert.equal(cannotTakeWords([atShelter(step, { clock: NIGHT })]), UNTIL_DAY, `${at}, planned by night`);
    assert.equal(cannotTakeWords([atShelter(step, { clock: { ...DAY, timeOfDay: 12_500 } })]), UNTIL_DAY, `${at}, planned in the evening, which the step takes for night`);
    assert.equal(cannotTakeWords([atShelter(step)]), null, `${at}, planned before any status`);
  }
  for (const step of [{ skill: "dig_shelter" }, { skill: "dig_shelter", home: true }] as const) {
    assert.equal(cannotTakeWords([atShelter(step, { clock: DAY })]), UNTIL_DAY, "no minutes");
  }
  const short = atShelter(hide, { begunByDay: true });
  assert.equal(cannotTakeWords([atShelter({ skill: "dig_shelter" }, { begunByDay: false }), short]), UNTIL_DAY, "a night shelter below lasts longer");
  assert.equal(cannotTakeWords([atShelter({ skill: "sleep", home: true }, { begunByDay: false }), short]), SHORT, "a walk home below a short hide");
});

test("a hide by day for its minutes: a partner that still owes its side is told it is a short one, from the first it hears", onClock(async (clock, t) => {
  const told: (string | null)[] = [];
  const bot = trader(t);
  bot.board.join("Theo", { ...LISTENING, payBackPaused: async (_id: string, _by: string, why: string | null) => { told.push(why); } });
  bot.runtime.snapshot = { ...bot.runtime.snapshot, clock: DAY };
  await clock.advance(1_000);
  await bot.deal("them");
  await clockUntil(clock, bot.handoffRuns, 20_000);
  bot.action.reply({ step: { skill: "dig_shelter", minutes: 5 } });
  // Swimming: the running step is stopped only on land, so the hide stays planned over some ticks.
  bot.runtime.snapshot = { ...bot.runtime.snapshot, footing: { onGround: false, inWater: true, inLava: false } };
  bot.inner.situations.raise(ROWS[1]!.info, bot.runtime.snapshot);
  await clock.advance(3_000);
  assert.ok(bot.situationWork()?.planned != null, "the hide is still planned");
  assert.equal(bot.board.cannotTake("Ayla"), SHORT, "no toss reaches a bot about to hide");
  bot.runtime.snapshot = { ...bot.runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false } };
  await clockUntil(clock, () => told.length > 0, 90_000);
  assert.deepEqual(told, [SHORT]);
  assert.equal(bot.board.cannotTake("Ayla"), SHORT, "a partner asks the board before its toss");
}));

test("away on an order: a player's one only, with no situation and no hand-off over it", () => {
  const board = new TradeBoard();
  board.join("Theo", LISTENING);
  const order = (requester: string | null) => newWork({ text: "bring me wood", requester, purpose: null });
  assert.equal(isAwayOnPlayerOrder(order("Steve"), board), true);
  assert.equal(isAwayOnPlayerOrder(order("Steve"), undefined), true, "no board: nobody is a character of this brain");
  assert.equal(isAwayOnPlayerOrder(order("theo"), board), false, "a bot's order");
  assert.equal(isAwayOnPlayerOrder(order(null), board), false, "my own goal");
  assert.equal(isAwayOnPlayerOrder({ ...order("Steve"), objective: { text: "", requester: "Steve", purpose: null, handoff: { kind: "give", tradeId: "t", partner: "Theo", items: [] } } }, board), false, "my own hand-off");
  assert.equal(isAwayOnPlayerOrder({ ...order("Steve"), situation: { info: ROWS[1]!.info, order: null, told: false } }, board), false, "a situation");
  assert.equal(isAwayOnPlayerOrder(undefined, board), false);
});

test("on a player's order a part-paid trade's partner is told the clock waits, and hears it run again after", onClock(async (clock, t) => {
  const told: [string | null, boolean][] = [];
  const bot = trader(t);
  bot.board.join("Theo", { ...LISTENING, payBackPaused: async (_id: string, _by: string, why: string | null, clockOnly?: boolean) => { told.push([why, clockOnly === true]); } });
  await clock.advance(1_000);
  await bot.deal("them");
  await clockUntil(clock, bot.handoffRuns, 20_000);
  // Theo paid 1 of 3 iron: Ayla owes her bread on a paid trade, and no give of hers is due yet.
  bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 1 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  await clock.advance(5_000);
  // The order's step call stays unanswered: the order stays on top for as long as this reads it.
  const release = bot.action.hold();
  const order = newWork({ text: "follow me", requester: "Steve", purpose: null });
  bot.inner.stack.push(order);
  await clockUntil(clock, () => told.length > 0, 90_000);
  assert.deepEqual(told, [["is doing what a player asked", true]]);
  bot.inner.stack.splice(bot.inner.stack.indexOf(order), 1);
  await clockUntil(clock, () => told.length > 1, 90_000);
  assert.deepEqual(told[1], [null, false]);
  release();
}));

test("what an agreed trade owes is kept from the automatic eaters, and freed when the trade ends", onClock(async (clock, t) => {
  const bot = trader(t);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, policy: { ...DEFAULT_POLICY, foodKept: [] } };
  await clock.advance(1_000);
  await bot.deal("them");
  await clockUntil(clock, () => bot.runtime.foodKeptSettings.length > 0, 20_000);
  assert.deepEqual(bot.runtime.foodKeptSettings.at(-1), [{ item: "bread", count: 5 }]);
  await bot.inner.relations.trades.partnerEnded("Theo-Ayla-1", "Theo", "cancelled");
  await clockUntil(clock, () => bot.runtime.foodKeptSettings.at(-1)?.length === 0, 20_000);
}));

test("a hunger choice over a running shelter step: still takes no goods", onClock(async (clock, t) => {
  const bot = trader(t);
  await clock.advance(1_000);
  const release = bot.action.hold();
  const shelter = newWork({ text: "shelter", requester: null, purpose: null });
  shelter.running = { step: { skill: "dig_shelter" }, controller: new AbortController() };
  bot.inner.stack.push(shelter);
  await clock.advance(1_000);
  assert.equal(bot.board.cannotTake("Ayla"), "is sheltering until day", "the shelter step alone");
  pushSituation(bot.inner.stack, { info: { kind: "hungry", cause: "You are hungry", raisedAt: 0 }, order: null, told: false }, "eat", { kind: "step", thought: "", step: { skill: "eat", food: "bread" } });
  await clock.advance(1_000);
  const seen = bot.board.cannotTake("Ayla");
  release();
  assert.equal(seen, "is sheltering until day", "the shelter step still runs below the hunger choice");
}));
