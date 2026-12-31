import assert from "node:assert/strict";
import test from "node:test";
import type { Activity } from "../activities.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { ConversationBudget, ConversationController } from "../conversation/controller.ts";
import type { Clock } from "../conversation/socialise.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import type { OwedItem } from "./items.ts";
import { heardNeeds, houseTradePlan, offerFor, partnersInReach, reachOf, TradeAsks, tradeNeedsFacts, tradePlan, tradeRoutine, tradingPartners, tradingShare, wantedItems, withoutRefusedTrading, withTrading, type TradeRoutineDeps } from "./trading.ts";
import type { ActivityTime } from "../time-spent.ts";
import { newRelation, withSaid } from "./record.ts";
import type { ItemCount, Trade, TradeState } from "./types.ts";

const MIN = 60_000;
const OPEN = { open: true, to: ["Theo"], topic: "iron", length: "medium", say: "Theo! Got a minute?" };
const limits = { openingDistance: 16, talkRange: 64, maxMinutes: 6 };
const theoAt = (x: number) => [{ username: "Theo", position: { x, y: 64, z: 0 } }];
const stack = (name: string, count: number) => ({ name, count });

test("wantedItems finds the item ids an objective names, else the needs", () => {
  assert.deepEqual(wantedItems("trade Theo for 3 iron ingots", []), ["iron_ingot"]);
  assert.deepEqual(wantedItems("get some white_wool and oak_log from Theo", ["bread"]), ["white_wool", "oak_log"]);
  assert.deepEqual(wantedItems("swap with Theo for his shiny thing", ["bread", "stick"]), ["bread", "stick"]);
  assert.deepEqual(wantedItems("swap with Theo", []), []);
  assert.deepEqual(wantedItems("I want iron ingots and bread", ["stick"]), ["iron_ingot", "bread"], "a one-word item after a two-word plural, in text order");
  assert.deepEqual(wantedItems("bread then iron ingots, more bread", ["stick"]), ["bread", "iron_ingot"], "an item named twice is listed once, at its first place");
  assert.deepEqual(wantedItems("", ["bread", "stick"]), ["bread", "stick"]);
});

/** Needs of one bot's bare names: each wanted while nothing is carried (count 1). */
const bare = (items: readonly string[]): { item: string; count: number }[] => items.map((item) => ({ item, count: 1 }));

test("TradeAsks.current drops carried needs and old ones, and keeps three", () => {
  const asks = new TradeAsks();
  asks.needs.set(bare(["iron_ingot", "bread", "stick", "dirt"]), 1_000);
  assert.deepEqual(asks.needs.current(1_000, [stack("bread", 2)]), ["iron_ingot", "stick", "dirt"], "carried bread dropped");
  asks.needs.set(bare(["iron_ingot", "bread", "stick", "dirt"]), 1_000);
  assert.equal(asks.needs.current(1_000, []).length, 3, "at most 3");
  asks.needs.set(bare(["iron_ingot", "bread", "stick", "dirt"]), 1_000);
  assert.deepEqual(asks.needs.current(1_000 + 10 * MIN, []), ["iron_ingot", "bread", "stick"], "10 min old still counts");
  assert.deepEqual(asks.needs.current(1_000 + 10 * MIN + 1, []), [], "10 min and 1 ms old does not");
});

test("the same need with another count is no new need: the pause holds", () => {
  const asks = new TradeAsks();
  asks.failed(new Map([["oak_log", 25]]), [], 0);
  asks.failedFast(MIN);
  asks.failedFast(2 * MIN);
  assert.equal(asks.paused(2 * MIN), true, "two fast failures pause trading");
  asks.failed(new Map([["oak_log", 10]]), [], 3 * MIN);
  assert.equal(asks.paused(3 * MIN), true, "oak_log again, with 10 not 25: no new need, the pause holds");
});

test("a silent ask to anyone is kept per item for 10 minutes: an ask of more items leaves those", () => {
  const asks = new TradeAsks();
  asks.toAnyone.add(["iron_ingot"], 0);
  assert.deepEqual(asks.toAnyone.unasked(["oak_log", "iron_ingot"], MIN), ["oak_log"]);
  assert.deepEqual([asks.toAnyone.has(["iron_ingot"], MIN), asks.toAnyone.has(["iron_ingot", "oak_log"], MIN)], [true, false]);
  asks.toAnyone.add(["oak_log"], MIN);
  assert.equal(asks.toAnyone.has(["iron_ingot", "oak_log"], 10 * MIN), true, "both said, each within its own 10 minutes");
  assert.deepEqual(asks.toAnyone.unasked(["iron_ingot", "oak_log"], 10 * MIN + 1), ["iron_ingot"]);
});

test("TradeAsks refusals last 10 minutes and drop a need every partner refused", () => {
  const asks = new TradeAsks();
  asks.refused.add("Theo", ["iron_ingot"], 0);
  assert.equal(asks.refused.isRefused("theo", ["iron_ingot"], 5 * MIN), true);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot", "bread"], 5 * MIN), false, "a new item is a new ask");
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], 10 * MIN + 1), false);
  asks.needs.set(bare(["iron_ingot", "bread"]), 0);
  asks.dropRefused(["Theo", "Bruno"], MIN);
  assert.deepEqual(asks.needs.current(MIN, []), ["iron_ingot", "bread"], "Bruno did not refuse");
  asks.refused.add("Bruno", ["iron_ingot"], 0);
  asks.dropRefused(["Theo", "Bruno"], MIN);
  assert.deepEqual(asks.needs.current(MIN, []), ["bread"]);
  asks.dropRefused([], MIN);
  assert.deepEqual(asks.needs.current(MIN, []), ["bread"], "no partners: nothing dropped");
});

test("offerFor lists the five biggest stacks that are neither wanted nor in the house's bill", () => {
  const many = ["a", "b", "c", "d", "e", "f"].map((n, i) => stack(`oak_${n}`, i + 1)).concat([stack("iron_ingot", 99)]);
  assert.deepEqual(offerFor(many, ["iron_ingot"]).map((o) => o.item), ["oak_f", "oak_e", "oak_d", "oak_c", "oak_b"]);
  const inventory = [stack("cobblestone", 64), stack("iron_ingot", 40), stack("oak_log", 32), stack("bread", 5)];
  assert.deepEqual(offerFor(inventory, ["iron_ingot"], ["cobblestone"]), [{ item: "oak_log", count: 32 }, { item: "bread", count: 5 }], "the bill's cobblestone is in no offer");
  assert.deepEqual(offerFor(inventory, ["iron_ingot"]).map((o) => o.item), ["cobblestone", "oak_log", "bread"], "no bill: the stack is offered");
});

test("offerFor names an item once, its stacks added up, and one item takes one of the five places", () => {
  const inventory = [stack("bread", 20), stack("cobblestone", 25), stack("bread", 10), stack("dirt", 4), stack("sand", 3), stack("clay", 2), stack("coal", 1)];
  assert.deepEqual(offerFor(inventory, []).map(({ item, count }) => `${count} ${item}`), ["30 bread", "25 cobblestone", "4 dirt", "3 sand", "2 clay"]);
});

const gear = (name: string, family: string, count = 1) => ({ name, count, families: [family] });
const offered = (inventory: Parameters<typeof offerFor>[0]) => offerFor(inventory, []).map(({ item, count }) => `${count} ${item}`);

test("offerFor keeps back the last weapon and armour of each family she carries", () => {
  const sword = gear("iron_sword", "sword");
  const rest = [stack("bread", 1), stack("oak_log", 1), stack("dirt", 1), stack("sand", 1)];
  assert.deepEqual(offered([sword, ...rest]), ["1 bread", "1 oak_log", "1 dirt", "1 sand"], "one sword among five stacks");
  assert.deepEqual(offered([gear("iron_sword", "sword", 2)]), ["1 iron_sword"], "of two, one may be offered");
  assert.deepEqual(offered([gear("stone_sword", "sword"), gear("iron_sword", "sword")]), ["1 iron_sword"], "two stacks of one family");
  assert.deepEqual(offered([gear("stone_axe", "axe"), gear("bow", "bow"), gear("iron_helmet", "helmet"), gear("iron_boots", "boots"), gear("iron_pickaxe", "pickaxe")]), ["1 iron_pickaxe"], "weapons, bow and armour; a tool that is no weapon is offered");
  assert.deepEqual(offered([gear("arrow", "arrow", 32)]), ["31 arrow"]);
});

test("a partner's said need for her only sword is no offer; with a second one it is, and one is offered", async () => {
  const now = 10 * MIN;
  const said = theoNeeds(["iron_sword"], now, MIN);
  assert.deepEqual(heardNeeds([said], [gear("iron_sword", "sword")], same(now), 60), []);
  assert.equal(heardNeeds([said], [gear("iron_sword", "sword", 2)], same(now), 60)[0]?.carried, 2, "she carries two");
  const t = setup(theoAt(30));
  t.runtime.snapshot = { ...t.runtime.snapshot, inventory: [gear("iron_sword", "sword", 3)] };
  t.chat.reply(OPEN);
  const intents: unknown[] = [];
  const carry = t.talks.carryIntent.bind(t.talks);
  t.talks.carryIntent = (partner, intent) => { intents.push(intent); carry(partner, intent); };
  const running = t.run({ want: [], offer: ["iron_sword"] });
  await until(() => t.talks.current !== null);
  t.talks.said(true);
  await running;
  assert.deepEqual(intents, [{ kind: "trade", want: [], offer: [{ item: "iron_sword", count: 2 }] }]);
});

test("a need with a count stays wanted below it, set or left by a failed get: 25 logs asked for with 3 carried, not with 25 or 26; one of 1 goes once carried", () => {
  const now = monotonicNow();
  const ways: readonly ((asks: TradeAsks) => void)[] = [
    (asks) => asks.needs.set([{ item: "oak_log", count: 25 }, { item: "iron_ingot", count: 1 }], now),
    (asks) => asks.failed(new Map([["oak_log", 25], ["iron_ingot", 1]]), [stack("oak_log", 3)], now),
  ];
  for (const way of ways) {
    const needed = (inventory: ReturnType<typeof stack>[]): string[] => {
      const asks = new TradeAsks();
      way(asks);
      return asks.needs.current(now, inventory);
    };
    assert.deepEqual(needed([stack("oak_log", 3)]), ["oak_log", "iron_ingot"]);
    assert.deepEqual(needed([stack("oak_log", 3), stack("iron_ingot", 1)]), ["oak_log"]);
    assert.deepEqual(needed([stack("oak_log", 25)]), ["iron_ingot"]);
    assert.deepEqual(needed([stack("oak_log", 26), stack("iron_ingot", 1)]), []);
  }
});

test("a failed objective whose wants are all carried records nothing: the earlier need and the pause stay", () => {
  const asks = new TradeAsks();
  asks.failed(new Map([["bucket", 1]]), [], 0);
  asks.failedFast(MIN);
  asks.failedFast(2 * MIN);
  asks.failed(new Map([["oak_log", 25]]), [stack("oak_log", 25)], 3 * MIN);
  assert.deepEqual([asks.paused(3 * MIN), asks.needs.current(3 * MIN, [])], [true, ["bucket"]]);
});

test("a trading objective asks for a part-carried need it names, alone or along with another item", () => {
  const t = setup([{ username: "Cleo", position: { x: 30, y: 64, z: 0 } }]);
  const now = monotonicNow();
  const snapshot = { ...t.runtime.snapshot, inventory: [stack("oak_log", 3)] };
  assert.deepEqual(tradePlan("trade for oak logs with Cleo", ["oak_log"], ["Cleo"], t.asks, snapshot, now), { want: ["oak_log"], partner: "Cleo" }, "not 'already carry'");
  assert.deepEqual(tradePlan("trade for oak logs and bread with Cleo", ["oak_log"], ["Cleo"], t.asks, snapshot, now), { want: ["oak_log", "bread"], partner: "Cleo" });
});

function setup(players: FakeRuntime["snapshot"]["players"], startAt = 1_000_000) {
  const runtime = new FakeRuntime();
  // A walk takes time: the follow step of a talk would otherwise finish at once and be repeated without yielding.
  runtime.durations.navigate = 5;
  runtime.snapshot = { ...runtime.snapshot, players, inventory: [stack("oak_log", 32)] };
  const { chat, mind } = scriptedMind();
  let now = startAt;
  // The wall time is `now + wall.offset` plus 1 ms per reading (time passes between a talk's end and the next look: a second talk
  // starts after the first ended); a test steps the wall clock by moving the offset.
  const wall = { offset: 0, reads: 0 };
  const wallNow = (): number => now + wall.offset + wall.reads++;
  const talks = new ConversationController({
    self: "Ayla", persona: testPersona(), mind, budget: new ConversationBudget(2), modelFree: () => talks.current === null, talkRange: 64, localized: true,
    random: () => 0, now: () => now, wallNow, speak: async () => {}, journal: () => undefined, memorize: () => undefined, log: () => undefined, history: () => [],
  });
  const clock: Clock = { now: () => now, sleep: async (ms) => { now += ms; } };
  const controller = new AbortController();
  const asks = new TradeAsks();
  const reads: { partner: string; since: number }[] = [];
  let found: Trade | null = null;
  const give: ItemCount[] = [{ item: "oak_log", count: 4 }];
  const get: ItemCount[] = [{ item: "iron_ingot", count: 3 }];
  const setTrade = (state: TradeState | null) => {
    found = state === null ? null : ({ id: "t", partner: "Theo", give, get, first: "me", state, createdAt: now, agreedAt: null, receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] } as Trade);
  };
  // The fake clock jumps instead of waiting: only for the runs that wait on a partner who never comes (a fake sleep in the follow loop would never yield).
  const run = (extra: { signal?: AbortSignal; fake?: boolean; since?: number; sinceMonotonic?: number; want?: string[]; offer?: string[]; owed?: OwedItem[]; afterNo?: TradeRoutineDeps["afterNo"] } = {}) => tradeRoutine({
    runtime, signal: extra.signal ?? controller.signal, partner: "Theo", want: extra.want ?? ["iron_ingot"], ...(extra.offer !== undefined && { offer: extra.offer }), ...(extra.afterNo !== undefined && { afterNo: extra.afterNo }), asks,
    trades: { tradeOfAskWith: (partner, since) => { reads.push({ partner, since }); return found; }, owed: () => extra.owed ?? [] }, talks,
    context: { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, self: "Ayla" },
    openFacts: { activity: "trading", lately: [], lastFailed: null }, limits, since: extra.since ?? 5, sinceMonotonic: extra.sinceMonotonic ?? extra.since ?? 5, wallNow, ...(extra.fake === true && { clock }),
  });
  return { runtime, chat, talks, asks, reads, setTrade, run, controller, clock, wall, now: () => now };
}

/** Starts the routine with a partner 30 blocks away and returns it once the opening line is out. */
async function startTalk(t: ReturnType<typeof setup>) {
  t.chat.reply(OPEN);
  t.runtime.durations.navigate = 5;
  const running = t.run();
  await until(() => t.talks.current !== null);
  return running;
}

for (const state of ["agreed", "i_gave", "they_gave", "done"] as const) {
  test(`a trade ${state} with the partner ends the objective done with the terms`, async () => {
    const t = setup(theoAt(30));
    t.setTrade(state);
    const running = startTalk(t);
    await until(() => t.talks.current !== null);
    t.talks.said(true);
    assert.deepEqual(await running, { status: "done", detail: "agreed with Theo: 4 oak_log for 3 iron_ingot" });
    assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
    assert.deepEqual(t.reads, [{ partner: "Theo", since: 5 }], "read with the objective's start");
    assert.match(JSON.stringify(t.chat.requests[0]), /You came to trade: ask for iron_ingot, offer some of 32 oak_log/u);
  });
}

for (const state of [null, "cancelled", "proposed", "broken"] as const) {
  test(`${state ?? "no trade"} after the talk fails the objective and remembers the refusal`, async () => {
    const t = setup(theoAt(30));
    t.setTrade(state);
    const running = startTalk(t);
    await until(() => t.talks.current !== null);
    t.talks.said(true);
    assert.deepEqual(await running, { status: "failed", detail: "Theo did not trade iron_ingot" });
    assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true);
  });
}

test("a partner who never came once is no refusal", async () => {
  const t = setup([]);
  t.chat.reply(OPEN);
  const result = await t.run({ fake: true });
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], t.now()), false);
  assert.deepEqual(t.reads, []);
});

test("a partner who did not come twice within 10 minutes is a refusal, and trading is no longer drawn for them", async () => {
  const t = setup([]);
  for (let run = 0; run < 2; run++) {
    t.chat.reply(OPEN);
    assert.deepEqual(await t.run({ fake: true, since: t.now() + 1 }), { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  }
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], t.now()), true);
  assert.deepEqual(withoutRefusedTrading(["exploring", "trading"], ["Theo"], t.asks, t.now()), ["exploring"]);
});

test("a partner who did not come, then did not get a word in, within 10 minutes is a refusal (one miss key)", async () => {
  const t = setup([], Date.now());
  t.chat.reply(OPEN);
  assert.equal((await t.run({ fake: true, since: t.now() + 1 })).status, "failed");
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
  t.runtime.snapshot = { ...t.runtime.snapshot, players: theoAt(30) };
  assert.deepEqual(await leaverRun(t, { since: t.now() + 1 }), { status: "failed", detail: "did not get to ask Theo" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true);
});

test("a partner who did not come, a second time after 10 minutes, is a first miss again", async () => {
  const t = setup([]);
  t.chat.reply(OPEN);
  await t.run({ fake: true, since: t.now() + 1 });
  await t.clock.sleep(10 * MIN + 1, t.controller.signal);
  t.chat.reply(OPEN);
  await t.run({ fake: true, since: t.now() + 1 });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], t.now()), false);
});

test("a model that has nothing to say is no refusal", async () => {
  const t = setup(theoAt(30));
  t.chat.reply({ ...OPEN, open: false });
  const result = await t.run();
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /had nothing to say/u);
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
});

test("a model that has nothing to say twice is still no refusal", async () => {
  const t = setup(theoAt(30), Date.now());
  for (let run = 0; run < 2; run++) {
    t.chat.reply({ ...OPEN, open: false });
    assert.match((await t.run() as { detail: string }).detail, /had nothing to say/u);
  }
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
  assert.equal(t.asks.refused.refusedAnything("Theo", monotonicNow()), false);
});

test("an abort mid-talk is stopped: no refusal, no trade read", async () => {
  const t = setup(theoAt(30));
  const running = startTalk(t);
  await until(() => t.talks.current !== null);
  t.controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
  assert.deepEqual(t.reads, []);
});

test("the routine reads the trade by the objective's wall start and the ask by its monotonic start", async () => {
  const t = setup(theoAt(30));
  t.wall.offset = 1_700_000_000_000;
  t.setTrade("cancelled");
  t.chat.reply(OPEN);
  const startedWall = t.now() + t.wall.offset - 1;
  const running = t.run({ since: startedWall, sinceMonotonic: t.now() - 1 });
  await until(() => t.talks.current !== null);
  t.talks.said(true);
  assert.deepEqual(await running, { status: "failed", detail: "Theo did not trade iron_ingot" }, "the ask, said at a monotonic reading after the start, is found");
  assert.deepEqual(t.reads, [{ partner: "Theo", since: startedWall }], "the trade board is read by the wall start");
});

test("a declined offer is held 10 min of monotonic time, whatever the wall clock does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup(theoAt(30));
  t.setTrade("cancelled");
  t.chat.reply(OPEN);
  const running = t.run();
  for (let waited = 0; t.talks.current === null; waited += 5) {
    assert.ok(waited < 5_000, "the opening talk did not start within 5 s of clock");
    await clock.advance(5);
  }
  t.talks.said(true);
  await clock.settle(running, 5_000);
  await clock.advance(5 * MIN, 10_000);
  clock.stepWallClock(-2_000);
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true, "5 min later, the wall clock stepped back: still refused");
  await clock.advance(5 * MIN + 100, 10_000);
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false, "10 min and 100 ms of monotonic time: over");
});

test("tradePlan names the items and a partner, else why not", () => {
  const t = setup(theoAt(30));
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now), { want: ["iron_ingot"], partner: "Theo" });
  assert.deepEqual(tradePlan("trade with someone", ["bread"], ["Theo"], t.asks, snapshot, now), { want: ["bread"], partner: "Theo" }, "the needs when the text names none");
  assert.deepEqual(tradePlan("trade with someone", [], ["Theo"], t.asks, snapshot, now), { failed: "nothing to trade for" });
  t.asks.refused.add("Theo", ["iron_ingot"], now);
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo"], t.asks, snapshot, now), { failed: "Theo did not trade iron_ingot lately; ask someone else, or get the items yourself" });
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now), { failed: "Theo did not trade iron_ingot lately; ask someone else, or get the items yourself" }, "the named partner refused: Bruno is not asked");
  assert.deepEqual(tradePlan("trade for iron ingots", [], [], t.asks, snapshot, now), { failed: "no one to trade iron_ingot with" });
});

test("tradePlan asks only the partner the objective names", () => {
  const t = setup(theoAt(30));
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  t.asks.refused.add("Theo", ["iron_ingot"], now);
  assert.deepEqual(tradePlan("trade for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now), { want: ["iron_ingot"], partner: "Bruno" }, "names nobody: the refuser is skipped");
  assert.deepEqual(tradePlan("trade Theo or Bruno for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now), { want: ["iron_ingot"], partner: "Bruno" }, "Theo refused: the other one named is asked");
  t.asks.refused.add("Bruno", ["iron_ingot"], now);
  assert.deepEqual(tradePlan("trade Theo or Bruno for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now), { failed: "Theo and Bruno did not trade iron_ingot lately; ask someone else, or get the items yourself" }, "both named refused: the text names both");
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo", "Bruno"], t.asks, setup([{ username: "Theo", position: { x: 30, y: 64, z: 0 } }, { username: "Bruno", position: { x: 1, y: 64, z: 0 } }]).runtime.snapshot, now), { failed: "Theo did not trade iron_ingot lately; ask someone else, or get the items yourself" }, "the named one refused, the other one nearer");
});

test("tradePlan after a named partner's no in this objective asks the others", () => {
  const t = setup(theoAt(30));
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  t.asks.refused.add("Theo", ["iron_ingot"], now);
  const reach = { inReach: ["Theo", "Bruno"], heard: [], turnedDown: ["Theo"] };
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo", "Bruno"], t.asks, snapshot, now, reach), { want: ["iron_ingot"], partner: "Bruno" }, "the objective's own second ask goes on to Bruno");
});

test("tradePlan names the refuser of a goal, and asks nobody else for its items", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: [stack("oak_planks", 4)] };
  const now = Date.now();
  t.asks.refused.add("Theo", ["mutton"], now);
  const goal = "I'll go to Theo and try to offer my 4 oak_planks for some of his mutton again";
  assert.deepEqual(tradePlan(goal, [], ["Theo", "Yuki"], t.asks, snapshot, now), { failed: "Theo did not trade mutton lately; ask someone else, or get the items yourself" }, "Yuki is not asked for the mutton Theo was named for");
});

test("tradePlan does not ask for what is carried: the offer named in the objective is dropped", () => {
  const t = setup(theoAt(30));
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  assert.deepEqual(tradePlan("trade my oak logs for iron ingots", [], ["Theo"], t.asks, snapshot, now), { want: ["iron_ingot"], partner: "Theo" });
  assert.deepEqual(tradePlan("trade my oak logs to Theo", ["bread"], ["Theo"], t.asks, snapshot, now), { want: ["bread"], partner: "Theo" }, "only carried items named: they are the offer, the needs are what it asks for");
  assert.deepEqual(tradePlan("trade my oak logs to Theo", [], ["Theo"], t.asks, snapshot, now), { failed: "already carry oak_log" });
});

test("tradePlan fails 'already carry' when the objective names items and the bot carries every one", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: [stack("iron_ingot", 3), stack("oak_log", 32)] };
  const now = Date.now();
  assert.deepEqual(tradePlan("trade me 3 iron_ingot for 8 oak_log", ["bread"], ["Theo"], t.asks, snapshot, now), { want: ["bread"], partner: "Theo" }, "only carried items named: the needs are asked for");
  assert.deepEqual(tradePlan("trade me 3 iron_ingot for 8 oak_log", [], ["Theo"], t.asks, snapshot, now), { failed: "already carry iron_ingot, oak_log" }, "no needs either: nothing to ask for");
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Theo"], t.asks, snapshot, now), { failed: "already carry iron_ingot" });
  assert.deepEqual(tradePlan("trade me 3 iron_ingot for 8 oak_log", [], ["Theo"], t.asks, { ...snapshot, inventory: [stack("oak_log", 32)] }, now), { want: ["iron_ingot"], partner: "Theo" }, "partly carried: ask for the rest");
  assert.deepEqual(tradePlan("trade with someone", ["bread"], ["Theo"], t.asks, snapshot, now), { want: ["bread"], partner: "Theo" }, "naming nothing: the needs");
  assert.deepEqual(tradePlan("trade with someone", [], ["Theo"], t.asks, snapshot, now), { failed: "nothing to trade for" });
});

/** The partner ends the talk (without the bot saying a word) once the routine has walked up and started following. */
const partnerTalksThenLeaves = (t: ReturnType<typeof setup>): void => {
  t.talks.heard("Theo", "Ayla, got a minute?", ["Ayla"], "chat");
  const navigates = (): number => t.runtime.submitted.filter((call) => call.tool === "navigate").length;
  const leaveAt = navigates() + 2;
  void until(() => navigates() >= leaveAt, 5_000).then(() => t.talks.end("goodbye"));
};

/** A routine whose chance talk and extra opening are both ended by the partner before the bot speaks. */
const leaverRun = (t: ReturnType<typeof setup>, extra: { since?: number; afterNo?: TradeRoutineDeps["afterNo"] } = {}) => {
  t.talks.openSocial = async () => { partnerTalksThenLeaves(t); return true; };
  partnerTalksThenLeaves(t);
  return t.run(extra);
};

/** A routine run whose ask is said once its talk is on; `then` comes instead of the saying. */
const saidRun = async (t: ReturnType<typeof setup>, afterNo: TradeRoutineDeps["afterNo"], then: () => void = () => t.talks.said(true)) => {
  const running = t.run({ afterNo });
  await until(() => t.talks.current !== null);
  then();
  return running;
};

test("only a no or no answer is handed on, the intent released, and the routine takes what comes of it", async () => {
  const asked = { status: "done" as const, detail: "asked others" };
  type Drive = (t: ReturnType<typeof setup>, afterNo: TradeRoutineDeps["afterNo"]) => Promise<unknown>;
  // What is handed on (the end and whether the intent is still carried) and what the routine returns.
  const rows: readonly (readonly [string, ReturnType<typeof setup>, Drive, readonly unknown[], (result: unknown) => void])[] = [
    ["a no", setup(theoAt(30)), saidRun, [["Theo did not trade iron_ingot", false]], (result) => assert.deepEqual(result, asked)],
    ["no answer", setup([]), (t, afterNo) => t.run({ fake: true, afterNo }), [["Theo did not come", false]], (result) => assert.deepEqual(result, asked)],
    ["a deal", setup(theoAt(30)), (t, afterNo) => { t.setTrade("agreed"); return saidRun(t, afterNo); }, [], (result) => assert.equal((result as { status: string }).status, "done")],
    ["a stop", setup(theoAt(30)), (t, afterNo) => saidRun(t, afterNo, () => t.controller.abort()), [], (result) => assert.deepEqual(result, { status: "stopped" })],
    ["no talk", setup(theoAt(30)), (t, afterNo) => { t.chat.reply({ ...OPEN, open: false }); return t.run({ afterNo }); }, [], (result) => assert.equal((result as { status: string }).status, "failed")],
    ["never got to ask", setup(theoAt(30)), (t, afterNo) => leaverRun(t, { afterNo }), [], (result) => assert.deepEqual(result, { status: "failed", detail: "did not get to ask Theo" })],
  ];
  for (const [name, t, drive, handed, returned] of rows) {
    const calls: unknown[] = [];
    if (name !== "no talk") t.chat.reply(OPEN);
    returned(await drive(t, async (no) => {
      calls.push([no.detail, t.talks.carriesTradeWith("Theo")]);
      return asked;
    }));
    assert.deepEqual(calls, handed, name);
  }
});

test("a named ask offers from the free bag: what an agreed trade is owed is not offered", async () => {
  for (const [offer, want, left] of [[undefined, ["iron_ingot"], [{ item: "oak_log", count: 2 }]], [["oak_log"], [], []]] as const) {
    const t = setup(theoAt(30));
    t.talks.heard("Theo", "Ayla, nice day", ["Ayla"], "chat");
    const owed = [{ item: "oak_log", count: offer === undefined ? 30 : 32, partner: "Bruno", tradeId: "b" }];
    const running = t.run({ want: [...want], ...(offer !== undefined && { offer: [...offer] }), owed });
    await until(() => t.runtime.submitted.filter((call) => call.tool === "navigate").length >= 2);
    assert.deepEqual(t.talks.facts()?.intent?.kind === "trade" ? t.talks.facts()?.intent : null, { kind: "trade", partner: "Theo", want: [...want], offer: [...left] });
    t.talks.said(true);
    await running;
  }
});

test("a chance talk open when the routine starts: the bot's reply carries the intent, and that line is the ask", async () => {
  const t = setup(theoAt(30));
  t.talks.heard("Theo", "Ayla, nice day", ["Ayla"], "chat");
  const running = t.run();
  await until(() => t.runtime.submitted.filter((call) => call.tool === "navigate").length >= 2);
  assert.deepEqual(t.talks.facts()?.intent, { kind: "trade", partner: "Theo", want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] });
  t.talks.said(true, "Theo", undefined, () => true); // her reply asks Theo
  assert.deepEqual(await running, { status: "failed", detail: "Theo did not trade iron_ingot" });
  assert.equal(t.talks.askedSince("Theo", 5), true);
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true);
  assert.equal(t.chat.requests.length, 1, "only the gist: no extra opening");
});

test("a talk that ended since the start without an ask gets a second run with the intent; a trade agreed in it is done", async () => {
  const t = setup(theoAt(30));
  t.chat.reply({ gist: "Chatted." }, OPEN, { gist: "Traded." });
  t.talks.heard("Theo", "Ayla, nice day", ["Ayla"], "chat");
  t.talks.end("goodbye");
  await t.talks.finished();
  const running = t.run();
  await until(() => t.talks.current !== null);
  t.setTrade("agreed");
  assert.match(JSON.stringify(t.chat.requests[1]), /You came to trade: ask for iron_ingot, offer some of 32 oak_log/u, "the extra opening carries the intent");
  t.talks.said(true);
  assert.deepEqual(await running, { status: "done", detail: "agreed with Theo: 4 oak_log for 3 iron_ingot" });
});

test("a talk open with another bot shows no intent; once it ends, the extra run opens with the partner", async () => {
  const t = setup(theoAt(30));
  t.chat.reply({ gist: "Chatted." }, OPEN);
  t.talks.heard("Bruno", "Ayla, hello", ["Ayla"], "chat");
  const running = t.run();
  await until(() => t.talks.current !== null);
  assert.equal(t.talks.facts()?.intent, undefined);
  t.talks.said(true);
  await until(() => t.chat.requests.length >= 2 && t.talks.current !== null);
  assert.match(JSON.stringify(t.chat.requests[1]), /You came to trade/u);
  t.talks.said(true);
  assert.deepEqual(await running, { status: "failed", detail: "Theo did not trade iron_ingot" });
  assert.equal(t.talks.askedSince("Theo", 5), true);
});

test("a partner who ends the talk before the bot speaks: 'did not get to ask' the first time, a refusal the second within 10 minutes", async () => {
  const t = setup(theoAt(30));
  assert.deepEqual(await leaverRun(t), { status: "failed", detail: "did not get to ask Theo" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
  assert.deepEqual(await leaverRun(t), { status: "failed", detail: "did not get to ask Theo" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true, "the second miss is a refusal");
});

test("an ask that failed on the way says why: the walk's own reason ends the result", async () => {
  const t = setup(theoAt(30));
  t.runtime.failures.navigate = "no path to Theo: a river is in the way";
  const result = await t.run();
  assert.deepEqual(result, { status: "failed", detail: "did not get to ask Theo: no path to Theo: a river is in the way" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false, "one miss is no refusal");
});

test("an extra opening that fails is 'had nothing to say': no refusal, no miss", async () => {
  const t = setup(theoAt(30));
  for (let run = 0; run < 2; run++) {
    t.chat.reply({ gist: "Chatted." }, { ...OPEN, open: false });
    partnerTalksThenLeaves(t);
    const result = await t.run();
    assert.match(result.status === "failed" ? result.detail : "", /had nothing to say/u);
    await t.talks.finished();
  }
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
});

test("a trade agreed through the chat path before the bot asks is done, with no extra run", async () => {
  const t = setup(theoAt(30));
  t.setTrade("agreed");
  partnerTalksThenLeaves(t);
  assert.deepEqual(await t.run(), { status: "done", detail: "agreed with Theo: 4 oak_log for 3 iron_ingot" });
  assert.equal(t.chat.requests.filter((request) => /You came to trade/u.test(JSON.stringify(request))).length, 0);
});

test("a cancelled or broken trade since the start is a refusal even when no ask was said", async () => {
  for (const state of ["cancelled", "broken"] as const) {
    const t = setup(theoAt(30));
    t.setTrade(state);
    assert.deepEqual(await leaverRun(t), { status: "failed", detail: "Theo did not trade iron_ingot" });
    assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true);
  }
});

test("a proposed trade with no ask said is not a refusal", async () => {
  const t = setup(theoAt(30));
  t.setTrade("proposed");
  assert.deepEqual(await leaverRun(t), { status: "failed", detail: "did not get to ask Theo" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
});

test("an abort mid-talk releases the intent: no extra run, and a later talk shows none", async () => {
  const t = setup(theoAt(30));
  t.talks.heard("Theo", "Ayla, nice day", ["Ayla"], "chat");
  const running = t.run();
  await until(() => t.talks.current !== null);
  t.controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.equal(t.chat.requests.length, 0, "no extra opening");
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
  t.talks.end("goodbye");
  t.talks.heard("Theo", "Ayla, again", ["Ayla"], "chat");
  assert.equal(t.talks.facts()?.intent, undefined);
});

test("after the routine ends (done or failed), a later chance talk shows no intent and records no ask", async () => {
  for (const state of ["agreed", null] as const) {
    const t = setup(theoAt(30));
    t.setTrade(state);
    await leaverRun(t);
    const before = t.now();
    t.talks.heard("Theo", "Ayla, again", ["Ayla"], "chat");
    assert.equal(t.talks.facts()?.intent, undefined);
    t.talks.said(false);
    assert.equal(t.talks.askedSince("Theo", before), false);
  }
});

test("resumed after a stop where the ask was already said: no extra run", async () => {
  const t = setup(theoAt(30));
  t.chat.reply(OPEN, { gist: "Asked." });
  const first = t.run();
  await until(() => t.talks.current !== null);
  t.controller.abort();
  assert.deepEqual(await first, { status: "stopped" });
  t.talks.end("goodbye");
  await t.talks.finished();
  const requests = t.chat.requests.length;
  assert.deepEqual(await t.run({ signal: new AbortController().signal }), { status: "failed", detail: "Theo did not trade iron_ingot" });
  assert.equal(t.chat.requests.length, requests, "no new opening");
});

test("Refusals.missed notes the first miss and refuses on the second within 10 minutes; a late second is a first again", () => {
  const asks = new TradeAsks();
  asks.refused.missed("Theo", ["iron_ingot"], 0);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], 1), false);
  asks.refused.missed("THEO", ["iron_ingot"], 10 * MIN);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], 10 * MIN), true);
  asks.refused.missed("Bruno", ["bread"], 0);
  asks.refused.missed("Bruno", ["bread"], 10 * MIN + 1);
  assert.equal(asks.refused.isRefused("Bruno", ["bread"], 10 * MIN + 1), false);
});

test("refusedAnything and tradingPartners: a partner stays out for 10 minutes after any refusal, and a miss is no refusal", () => {
  const asks = new TradeAsks();
  asks.refused.add("Theo", ["iron_ingot"], 0);
  asks.refused.missed("Bruno", ["bread"], 0);
  assert.equal(asks.refused.refusedAnything("theo", MIN), true);
  assert.equal(asks.refused.refusedAnything("Theo", 10 * MIN + 1), false);
  assert.equal(asks.refused.refusedAnything("Bruno", MIN), false);
  assert.deepEqual(tradingPartners(["Theo", "Bruno"], asks, MIN), ["Bruno"]);
  assert.deepEqual(tradingPartners(["Theo"], asks, MIN), []);
  assert.deepEqual(tradingPartners(["Theo"], asks, 10 * MIN + 1), ["Theo"]);
});

test("withoutRefusedTrading drops trading only when every partner refused lately; socialising stays", () => {
  const asks = new TradeAsks();
  const available: Activity[] = ["exploring", "socialising", "trading"];
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN), available, "nobody refused");
  asks.refused.add("Theo", ["iron_ingot"], 0);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN), ["exploring", "socialising"]);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo", "Bruno"], asks, MIN), available, "Bruno did not refuse");
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 10 * MIN + 1), available, "forgotten");
  assert.deepEqual(withoutRefusedTrading(available, [], asks, MIN), available, "no partners: availableActivities already decides");
});

test("tradePlan with only carried items named asks the needs, from a partner not refused for them; every partner refused: no one", () => {
  const t = setup(theoAt(30));
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  assert.deepEqual(tradePlan("ask Ayla to trade me 1 oak_log for bread", ["bucket"], ["Theo", "Bruno"], t.asks, { ...snapshot, inventory: [stack("oak_log", 7), stack("bread", 2)] }, now), { want: ["bucket"], partner: "Theo" });
  t.asks.refused.add("Theo", ["bucket"], now);
  assert.deepEqual(tradePlan("trade my oak logs", ["bucket"], ["Theo", "Bruno"], t.asks, snapshot, now), { want: ["bucket"], partner: "Bruno" }, "the partner who refused the need is skipped");
  t.asks.refused.add("Bruno", ["bucket"], now);
  assert.deepEqual(tradePlan("trade my oak logs", ["bucket"], ["Theo", "Bruno"], t.asks, snapshot, now), { failed: "no one to trade bucket with" });
  assert.deepEqual(tradePlan("trade my oak logs and a bucket", ["wooden_hoe"], ["Theo"], new TradeAsks(), { ...snapshot, inventory: [stack("oak_log", 3)] }, now), { want: ["bucket"], partner: "Theo" }, "a missing item named: it alone, as before");
});

test("TradeAsks pauses trading after two fast failures within 5 minutes, for 5 minutes", () => {
  const available: Activity[] = ["exploring", "trading"];
  const asks = new TradeAsks();
  asks.failedFast(0);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN), available, "one fast failure: no pause");
  asks.failedFast(6 * MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 6 * MIN), available, "two 6 minutes apart: no pause");
  asks.failedFast(8 * MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 8 * MIN), ["exploring"], "two within 5 minutes: paused");
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 13 * MIN - 1), ["exploring"]);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 13 * MIN + 1), available, "back after 5 minutes");
});

test("a paused bot draws other activities and trades again once a new need comes", () => {
  const asks = new TradeAsks();
  const available: Activity[] = ["exploring", "trading"];
  asks.failed(new Map([["bucket", 1]]), [], 0);
  asks.failedFast(MIN);
  asks.failedFast(2 * MIN);
  assert.deepEqual(withTrading(["exploring"], withoutRefusedTrading(available, ["Theo"], asks, 3 * MIN), asks.needs.current(3 * MIN, [])), ["exploring"], "paused: trading is not forced in");
  asks.failed(new Map([["bucket", 1]]), [], 3 * MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 3 * MIN), ["exploring"], "the same need again is not a new need");
  asks.failed(new Map([["wheat_seeds", 1]]), [], 3 * MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 3 * MIN), available, "a new need ends the pause");
  assert.deepEqual(withTrading(["exploring"], available, asks.needs.current(3 * MIN, [])), ["exploring", "trading"]);
  asks.failedFast(4 * MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 4 * MIN), available, "the failures before the new need no longer count");
});

test("an incoming proposal (resume) ends the pause", () => {
  const asks = new TradeAsks();
  const available: Activity[] = ["exploring", "trading"];
  asks.failedFast(0);
  asks.failedFast(MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 2 * MIN), ["exploring"]);
  asks.resume();
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, 2 * MIN), available);
});

test("a trading objective that reaches the talk ends the pause", async () => {
  const t = setup(theoAt(30));
  t.asks.failedFast(0);
  t.asks.failedFast(1);
  const available: Activity[] = ["exploring", "trading"];
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], t.asks, 2), ["exploring"]);
  await leaverRun(t);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], t.asks, 2), available);
});

test("the trading routine's opening waits up to 45 s for its turn, and the socialising routine's does not", async () => {
  const t = setup(theoAt(30));
  const waits: (number | undefined)[] = [];
  t.talks.openSocial = async (_partner, _position, _facts, _signal, waitMs) => { waits.push(waitMs); return false; };
  await t.run();
  assert.deepEqual(waits, [45_000]);
});

test("a full conversation cap makes the trading routine fail 'could not open a talk (conversation limit)', with no refusal", async () => {
  const t = setup(theoAt(3));
  t.talks.openSocial = async () => false;
  Object.defineProperty(t.talks, "openRefusal", { get: () => "conversation limit" });
  const result = await t.run();
  assert.deepEqual(result, { status: "failed", detail: "could not open a talk with Theo (conversation limit)", reason: "no_talk" });
  assert.equal(t.asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
});

const trading = (endedAgo: number, minutes: number, now: number): ActivityTime => ({ activity: "trading", purpose: "trading", ended: new Date(now - endedAgo * MIN).toISOString(), minutes });
const farming = (endedAgo: number, minutes: number, now: number): ActivityTime => ({ activity: "farming", ended: new Date(now - endedAgo * MIN).toISOString(), minutes });
const NOW = 100 * MIN;

test("F9 tradingShare: 16 min of trading in the 30 min since the start is a share of 16/30 over a 30 min window", () => {
  const share = tradingShare([trading(2, 16, NOW), farming(1, 1, NOW)], NOW, NOW - 30 * MIN);
  assert.equal(share.windowMinutes, 30);
  assert.ok(Math.abs(share.share - 16 / 30) < 1e-9);
});

test("F9 tradingShare: the window never exceeds 60 min, and a step that began before it counts its part inside (20 min step ended 50 min ago, 70 min since the start)", () => {
  const share = tradingShare([trading(50, 20, NOW)], NOW, NOW - 70 * MIN);
  assert.equal(share.windowMinutes, 60);
  assert.ok(Math.abs(share.share - 10 / 60) < 1e-9, `${share.share}`);
});

test("F9 tradingShare: trading minutes from before this start do not count (a restart), and the limits wait for 10 min of window", () => {
  const share = tradingShare([trading(25, 20, NOW)], NOW, NOW - 20 * MIN);
  assert.equal(share.share, 0);
  const fresh = tradingShare([trading(0, 3, NOW)], NOW, NOW - 3 * MIN);
  assert.equal(fresh.share, 1);
  assert.equal(fresh.windowMinutes, 3);
  const asks = new TradeAsks();
  assert.deepEqual(withoutRefusedTrading(["exploring", "trading"], ["Theo"], asks, MIN, fresh), ["exploring", "trading"], "3 min in: no ceiling yet");
  assert.deepEqual(withTrading(["farming", "exploring"], ["farming", "exploring", "trading"], ["iron_ingot"], fresh), ["farming", "trading"], "3 min in: forced as today");
});

test("F9: at 40 % of a 10 min window trading is dropped, at 39.9 % it stays", () => {
  const asks = new TradeAsks();
  const available: Activity[] = ["exploring", "trading"];
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN, tradingShare([trading(0, 4, NOW)], NOW, NOW - 10 * MIN)), ["exploring"]);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN, tradingShare([trading(0, 3.99, NOW)], NOW, NOW - 10 * MIN)), available);
});

test("F9: between 25 % and 40 % trading is not forced into the draw; under 25 % it is forced", () => {
  const available: Activity[] = ["farming", "exploring", "trading"];
  const at = (minutes: number) => tradingShare([trading(0, minutes, NOW)], NOW, NOW - 30 * MIN);
  assert.deepEqual(withTrading(["farming", "exploring"], available, ["iron_ingot"], at(9)), ["farming", "exploring"], "30 %: left to its chance");
  assert.deepEqual(withTrading(["farming", "exploring"], available, ["iron_ingot"], at(7)), ["farming", "trading"], "23 %: forced");
  assert.deepEqual(withTrading(["farming", "exploring"], available, ["iron_ingot"], at(7.5)), ["farming", "exploring"], "exactly 25 %: not forced");
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], new TradeAsks(), MIN, at(9)), available, "30 %: still available");
});

const reachSnapshot = (players: FakeRuntime["snapshot"]["players"]) => ({ ...new FakeRuntime().snapshot, players });

test("F10 reachOf: seen at 32 blocks is in reach, at 33 out; no position is out of reach; the name is case-insensitive", () => {
  assert.deepEqual(reachOf("Theo", reachSnapshot(theoAt(32)), 32), { inReach: true, away: 32 });
  assert.deepEqual(reachOf("theo", reachSnapshot(theoAt(33)), 32), { inReach: false, away: 33 });
  assert.deepEqual(reachOf("Theo", reachSnapshot([]), 32), { inReach: false, away: null });
});

test("F10 reachOf gives whole blocks, rounded up (live s3c: '41.739999999999995 blocks away'): 31.6 is 32 and in reach, 32.4 is 33 and out", () => {
  const at = (x: number) => reachSnapshot(theoAt(32).map((player) => ({ ...player, position: { ...player.position!, x: player.position!.x - 32 + x } })));
  assert.deepEqual(reachOf("Theo", at(41.74), 32), { inReach: false, away: 42 });
  assert.deepEqual(reachOf("Theo", at(31.6), 32), { inReach: true, away: 32 });
  assert.deepEqual(reachOf("Theo", at(32.4), 32), { inReach: false, away: 33 });
});

test("F10 partnersInReach keeps the seen partners at most the reach away, in order; it does not filter the bot itself", () => {
  const players = [...theoAt(10), { username: "Bruno", position: { x: 200, y: 64, z: 0 } }, { username: "Ayla", position: { x: 0, y: 64, z: 0 } }];
  assert.deepEqual(partnersInReach(["Bruno", "Theo", "Mia"], reachSnapshot(players), 32), ["Theo"]);
  assert.deepEqual(partnersInReach(["theo", "AYLA"], reachSnapshot(players), 32), ["theo", "AYLA"], "the caller leaves itself out of the partners");
  assert.deepEqual(partnersInReach([], reachSnapshot(players), 32), []);
});

test("a bot reached at any distance is asked in view, or as an acquaintance listed online: not a stranger out of view, not an offline acquaintance", () => {
  const acquainted = { anyDistance: () => true, knows: () => true, told: () => false };
  const stranger = { anyDistance: () => true, knows: () => false, told: () => false };
  const unseen = reachSnapshot([{ username: "Theo", position: null }]);
  assert.deepEqual(partnersInReach(["Theo"], reachSnapshot(theoAt(300)), 32, stranger), ["Theo"]);
  assert.deepEqual(partnersInReach(["Theo"], unseen, 32, stranger), []);
  assert.deepEqual(partnersInReach(["Theo"], unseen, 32, acquainted), ["Theo"]);
  assert.deepEqual(partnersInReach(["Theo"], reachSnapshot([]), 32, acquainted), []);
});

test("8b: a bot whose place is held is asked out of view, listed online or not; a player with a held place is not", () => {
  const placed = { anyDistance: () => true, knows: () => false, told: () => true };
  const player = { anyDistance: () => false, knows: () => false, told: () => true };
  assert.deepEqual(partnersInReach(["Theo"], reachSnapshot([]), 32, placed), ["Theo"]);
  assert.deepEqual(partnersInReach(["Theo"], reachSnapshot([]), 32, player), []);
});

test("F10 withoutRefusedTrading drops trading when no partner is within reach; socialising stays; no partners at all is availableActivities' call", () => {
  const available: Activity[] = ["exploring", "socialising", "trading"];
  const asks = new TradeAsks();
  assert.deepEqual(withoutRefusedTrading(available, ["Theo", "Bruno"], asks, MIN, undefined, []), ["exploring", "socialising"]);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo", "Bruno"], asks, MIN, undefined, ["Theo"]), available, "one in reach");
  asks.refused.add("Theo", ["iron_ingot"], 0);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo", "Bruno"], asks, MIN, undefined, ["Theo"]), ["exploring", "socialising"], "the only one in reach refused lately");
  assert.deepEqual(withoutRefusedTrading(available, [], asks, MIN, undefined, []), available);
});

test("F10 tradePlan picks the partner within reach even when a far one is first in the list", () => {
  const t = setup([...theoAt(10), { username: "Bruno", position: { x: 200, y: 64, z: 0 } }]);
  const snapshot = t.runtime.snapshot;
  assert.deepEqual(tradePlan("trade for iron ingots", [], ["Bruno", "Theo"], t.asks, snapshot, Date.now(), ["Theo"]), { want: ["iron_ingot"], partner: "Theo" });
  assert.deepEqual(tradePlan("trade Theo for iron ingots", [], ["Bruno", "Theo"], t.asks, snapshot, Date.now(), ["Theo"]), { want: ["iron_ingot"], partner: "Theo" }, "a named partner within reach is picked");
});

test("F10 tradePlan fails 'too far away' when the objective names a partner out of reach, even with one near, and 'no one within reach' with none", () => {
  const t = setup([...theoAt(10), { username: "Bruno", position: { x: 200, y: 64, z: 0 } }]);
  const snapshot = t.runtime.snapshot;
  const now = Date.now();
  assert.deepEqual(tradePlan("trade Bruno for iron ingots", [], ["Bruno", "Theo"], t.asks, snapshot, now, ["Theo"]), { failed: "Bruno is too far away to trade with" });
  assert.deepEqual(tradePlan("trade for iron ingots", [], ["Bruno"], t.asks, snapshot, now, []), { failed: "no one within reach to trade iron_ingot with" });
  assert.deepEqual(tradePlan("trade for iron ingots", [], ["Mia"], t.asks, snapshot, now, []), { failed: "no one within reach to trade iron_ingot with" }, "no position at all");
  assert.deepEqual(tradePlan("trade for nothing", [], ["Bruno"], t.asks, snapshot, now, []), { failed: "nothing to trade for" }, "the items come first");
});

test("F10 two 'too far away' failures within 5 minutes pause trading for 5 minutes", () => {
  const asks = new TradeAsks();
  const available: Activity[] = ["exploring", "trading"];
  asks.failedFast(0);
  asks.failedFast(MIN);
  assert.deepEqual(withoutRefusedTrading(available, ["Theo"], asks, MIN, undefined, ["Theo"]), ["exploring"]);
});

/** Theo said, `ago` ms before `now`, that he needs the items. */
const theoNeeds = (items: readonly (string | ItemCount)[], now: number, ago = 0) => withSaid(newRelation("Theo", now - ago, 0), [], items, now - ago);
const BAG = [stack("bread", 5), stack("oak_log", 12)];
/** One reading for both clocks, where a test does not tell them apart. */
const same = (at: number) => ({ now: at, wallNow: at });

test("heardNeeds ages a said need on the wall clock and a refusal on the monotonic one: a need heard 70 min ago is stale, a refusal made 5 min ago holds, one made 11 min ago does not", () => {
  const wallNow = 1_700_000_000_000;
  const now = 20 * MIN;
  assert.deepEqual(heardNeeds([theoNeeds(["bread"], wallNow, 70 * MIN)], BAG, { now, wallNow }, 60), [], "70 min old by the wall clock");
  assert.equal(heardNeeds([theoNeeds(["bread"], wallNow, 50 * MIN)], BAG, { now, wallNow }, 60).length, 1, "50 min old by the wall clock");
  const recent = new TradeAsks();
  recent.refused.add("Theo", ["bread"], now - 5 * MIN);
  assert.deepEqual(heardNeeds([theoNeeds(["bread"], wallNow, MIN)], BAG, { now, wallNow }, 60, { asks: recent }), [], "refused 5 min ago, monotonic");
  const old = new TradeAsks();
  old.refused.add("Theo", ["bread"], now - 11 * MIN);
  assert.equal(heardNeeds([theoNeeds(["bread"], wallNow, MIN)], BAG, { now, wallNow }, 60, { asks: old }).length, 1, "refused 11 min ago: offered again");
});

test("heardNeeds lists a said need the bot carries, newest first, and leaves out one it does not carry", () => {
  const now = 10 * MIN;
  const lena = withSaid(newRelation("Lena", 0, 0), [], [{ item: "oak_log", count: 2 }], now - 5 * MIN);
  const found = heardNeeds([theoNeeds([{ item: "bread", count: 3 }, "iron_ingot"], now, MIN), lena], BAG, same(now), 60);
  assert.deepEqual(found, [
    { partner: "Theo", item: "bread", carried: 5, saidAt: now - MIN },
    { partner: "Lena", item: "oak_log", carried: 12, saidAt: now - 5 * MIN },
  ]);
});

test("heardNeeds leaves out a need said more than forgetMinutes ago though still in the record", () => {
  const now = 100 * MIN;
  assert.deepEqual(heardNeeds([theoNeeds(["bread"], now, 60 * MIN + 1)], BAG, same(now), 60), []);
  assert.equal(heardNeeds([theoNeeds(["bread"], now, 60 * MIN)], BAG, same(now), 60).length, 1, "exactly the window still counts");
});

test("heardNeeds leaves out a partner who refused that offer lately, and partners not asked for", () => {
  const now = 10 * MIN;
  const asks = new TradeAsks();
  asks.refused.add("theo", ["bread"], now - MIN);
  assert.deepEqual(heardNeeds([theoNeeds(["bread"], now)], BAG, same(now), 60, { asks }), []);
  assert.equal(heardNeeds([theoNeeds(["bread"], now)], BAG, same(now), 60, { asks: new TradeAsks() }).length, 1);
  assert.deepEqual(heardNeeds([theoNeeds(["bread"], now)], BAG, same(now), 60, { partners: ["Lena"] }), [], "Theo is not among the partners");
  assert.equal(heardNeeds([theoNeeds(["bread"], now)], BAG, same(now), 60, { partners: ["THEO"] }).length, 1, "names compare lowercased");
});

test("heardNeeds leaves out a need a trade done after it already met", () => {
  const now = 10 * MIN;
  const done = (endedAt: number): Trade => ({ id: "t", partner: "Theo", give: [{ item: "bread", count: 3 }], get: [], first: "me", state: "done", createdAt: 0, agreedAt: 0, receivedAt: null, gaveAt: null, received: [], endedAt, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] } as Trade);
  const said = theoNeeds(["bread"], now, 5 * MIN);
  assert.deepEqual(heardNeeds([{ ...said, trades: [done(now - MIN)] }], BAG, same(now), 60), [], "given after he said it");
  assert.equal(heardNeeds([{ ...said, trades: [done(now - 6 * MIN)] }], BAG, same(now), 60).length, 1, "given before he said it: a new need");
});

test("withTrading: no own need but a heard need in reach puts trading second; own need and no need are as before", () => {
  const available: Activity[] = ["farming", "exploring", "trading"];
  assert.deepEqual(withTrading(["farming", "exploring"], available, [], undefined, 1), ["farming", "trading"]);
  assert.deepEqual(withTrading(["farming", "exploring"], available, ["iron_ingot"], undefined, 1), ["farming", "trading"], "own need and heard need");
  assert.deepEqual(withTrading(["farming", "exploring"], available, [], undefined, 0), ["farming", "exploring"], "no need of either kind");
  assert.deepEqual(withTrading(["farming", "exploring"], ["farming", "exploring"], [], undefined, 2), ["farming", "exploring"], "trading unavailable");
});

test("tradePlan with a heard need only: offers the item to the partner named, else the newest heard need's partner in reach", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  const now = Date.now();
  const heard = [{ partner: "Lena", item: "oak_log", carried: 12, saidAt: now - MIN }, { partner: "Theo", item: "bread", carried: 5, saidAt: now - 2 * MIN }];
  assert.deepEqual(tradePlan("see what Theo wants", [], ["Theo", "Lena"], t.asks, snapshot, now, { inReach: ["Theo", "Lena"], heard }), { want: [], partner: "Theo", offer: ["bread"] }, "the partner the objective names");
  assert.deepEqual(tradePlan("trade with someone", [], ["Theo", "Lena"], t.asks, snapshot, now, { inReach: ["Theo", "Lena"], heard }), { want: [], partner: "Lena", offer: ["oak_log"] }, "no partner named: the newest");
  assert.deepEqual(tradePlan("trade with someone", [], ["Theo", "Lena"], t.asks, snapshot, now, { inReach: ["Theo"], heard }), { want: [], partner: "Theo", offer: ["bread"] }, "Lena is out of reach");
  assert.deepEqual(tradePlan("offer Theo my bread", [], ["Theo"], t.asks, snapshot, now, { inReach: ["Theo"], heard }), { want: [], partner: "Theo", offer: ["bread"] }, "naming the carried item is no 'already carry'");
});

test("tradePlan: the goal prompt's offer form 'Offer Lena my bread' plans the offer with no need of its own", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  const now = Date.now();
  const heard = [{ partner: "Lena", item: "bread", carried: 5, saidAt: now - MIN }];
  assert.deepEqual(tradePlan("Offer Lena my bread", [], ["Theo", "Lena"], t.asks, snapshot, now, { inReach: ["Theo", "Lena"], heard }), { want: [], partner: "Lena", offer: ["bread"] });
});

test("a heard need and a planned offer count the free bag: all owed is no offer, part owed keeps the real carried count", () => {
  const t = setup(theoAt(30));
  const now = 10 * MIN;
  const owes = (count: number): OwedItem[] => [{ item: "bread", count, partner: "Bruno", tradeId: "b" }];
  const said = theoNeeds(["bread"], now, MIN);
  assert.deepEqual(heardNeeds([said], BAG, same(now), 60, { owed: owes(5) }), []);
  assert.deepEqual(heardNeeds([said], BAG, same(now), 60, { owed: owes(4) }).map((need) => need.carried), [5]);
  const heard = [{ partner: "Theo", item: "bread", carried: 5, saidAt: now }];
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  assert.deepEqual(tradePlan("trade with Theo", [], ["Theo"], t.asks, snapshot, now, { inReach: ["Theo"], heard, owed: owes(5) }), { failed: "nothing to trade for" });
  assert.deepEqual(tradeNeedsFacts(["iron_ingot"], ["Theo"], t.asks, BAG, now, [], owes(5)).offer, [{ item: "oak_log", count: 12 }]);
});

test("tradePlan offer: the item no longer carried at plan time, an unnamed partner without a heard need, a far named partner and a refused offer fail", () => {
  const t = setup(theoAt(30));
  const now = Date.now();
  const heard = [{ partner: "Theo", item: "bread", carried: 5, saidAt: now }];
  const eaten = { ...t.runtime.snapshot, inventory: [stack("oak_log", 12)] };
  assert.deepEqual(tradePlan("trade with someone", [], ["Theo"], t.asks, eaten, now, { inReach: ["Theo"], heard }), { failed: "nothing to trade for" });
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  assert.deepEqual(tradePlan("trade with Lena", [], ["Theo", "Lena"], t.asks, snapshot, now, { inReach: ["Theo", "Lena"], heard }), { failed: "nothing to trade for" }, "Lena said nothing");
  assert.deepEqual(tradePlan("trade with Theo", [], ["Theo"], t.asks, snapshot, now, { inReach: [], heard }), { failed: "Theo is too far away to trade with" });
  t.asks.refused.add("Theo", ["bread"], now);
  assert.deepEqual(tradePlan("trade with Theo", [], ["Theo"], t.asks, snapshot, now, { inReach: ["Theo"], heard }), { failed: "nothing to trade for" }, "refused lately");
});

test("tradePlan offer: a heard need for an item the house's bill keeps is passed over, unless the objective names that item", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  const now = Date.now();
  const logs = { partner: "Theo", item: "oak_log", carried: 12, saidAt: now - MIN };
  const bread = { partner: "Theo", item: "bread", carried: 5, saidAt: now - 2 * MIN };
  const plan = (objective: string, heard: (typeof logs)[]) => tradePlan(objective, [], ["Theo"], t.asks, snapshot, now, { inReach: ["Theo"], heard, bill: ["oak_log"] });
  assert.deepEqual(plan("trade with Theo", [logs, bread]), { want: [], partner: "Theo", offer: ["bread"] }, "the next heard need");
  assert.deepEqual(plan("trade with Theo", [logs]), { failed: "nothing to trade for" });
  assert.deepEqual(plan("offer Theo my oak logs", [logs, bread]), { want: [], partner: "Theo", offer: ["oak_log"] }, "asked for that very item");
});

test("tradePlan: an own need wins over a heard one", () => {
  const t = setup(theoAt(30));
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  const heard = [{ partner: "Theo", item: "bread", carried: 5, saidAt: Date.now() }];
  assert.deepEqual(tradePlan("trade with someone", ["iron_ingot"], ["Theo"], t.asks, snapshot, Date.now(), { inReach: ["Theo"], heard }), { want: ["iron_ingot"], partner: "Theo" });
});

test("houseTradePlan: the house's materials are asked of a bot only; a player and an offer keep the plain plan unless the objective names a house material", () => {
  const t = setup([...theoAt(30), { username: "Steve", position: { x: 5, y: 64, z: 0 } }]);
  const snapshot = { ...t.runtime.snapshot, inventory: BAG };
  const now = Date.now();
  const heardOf = (item: string) => [{ partner: "Theo", item, carried: 5, saidAt: now }];
  const plan = (objective: string, needs: string[], house: string[], heard = heardOf("bread"), inReach = ["Theo", "Steve"]) => houseTradePlan(objective, needs, ["Theo", "Steve"], t.asks, snapshot, now, { inReach, heard, wanted: [...needs, ...house], isBot: (name) => name === "Theo" });
  const planks = ["oak_planks"];
  assert.deepEqual(plan("trade Steve for iron ingots", ["iron_ingot"], planks), { want: ["iron_ingot"], partner: "Steve" }, "a named player");
  assert.deepEqual(plan("trade with Steve", [], planks, []), { failed: "nothing to trade for" }, "a named player is never told a bot's house material");
  assert.deepEqual(plan("trade with someone", ["iron_ingot"], planks), { want: ["iron_ingot"], partner: "Steve" }, "no name, a player picked: the plain plan");
  assert.deepEqual(plan("trade with Theo", ["iron_ingot"], planks), { want: ["iron_ingot", "oak_planks"], partner: "Theo" }, "a bot: the house's too");
  assert.deepEqual(plan("trade with someone", [], planks, []), { want: ["oak_planks"], partner: "Theo" }, "only the house's: a bot, never the nearer player");
  assert.deepEqual(plan("trade with Theo", [], planks), { want: [], partner: "Theo", offer: ["bread"] }, "an offer to a bot is kept");
  assert.deepEqual(plan("give Theo my oak logs", [], ["oak_log"], heardOf("oak_log")), { want: [], partner: "Theo", offer: ["oak_log"] }, "the offer hands over the house material it names");
  assert.deepEqual(plan("trade Theo for oak logs", [], ["oak_log"]), { want: ["oak_log"], partner: "Theo" }, "a partly carried house material named: asked, not offered past");
  assert.deepEqual(plan("trade with someone", [], planks, [], ["Steve"]), { failed: "nothing to trade for" }, "no bot in reach");
  t.asks.refused.add("Theo", ["oak_log"], now);
  assert.deepEqual(plan("trade Theo for oak logs", [], ["oak_log"]), { want: [], partner: "Theo", offer: ["bread"] }, "refused the house material: the offer stands");
});

test("an offer routine offers only the heard item, and a declined offer is refused under the offered item", async () => {
  const t = setup(theoAt(30));
  t.runtime.snapshot = { ...t.runtime.snapshot, inventory: BAG };
  t.chat.reply(OPEN);
  const running = t.run({ want: [], offer: ["bread"] });
  await until(() => t.talks.current !== null);
  t.talks.said(true);
  assert.deepEqual(await running, { status: "failed", detail: "Theo did not trade bread" });
  assert.match(JSON.stringify(t.chat.requests[0]), /offer them your bread: they said they need it/u);
  assert.doesNotMatch(JSON.stringify(t.chat.requests[0]), /oak_log/u, "not the whole bag");
  assert.equal(t.asks.refused.isRefused("Theo", ["bread"], monotonicNow()), true, "not redrawn for that item");
});
