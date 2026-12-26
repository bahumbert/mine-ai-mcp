import assert from "node:assert/strict";
import test from "node:test";
import type { TradeDecision } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { checkTradeDecision, isAwaitedGift, isGiftToMe, termsDifferFromWords } from "./checks.ts";
import type { Trade } from "./types.ts";

const decision = (over: Partial<TradeDecision> = {}): TradeDecision => ({ action: "propose", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "me", ...over });
const snapshotWithTheoAt = (x: number | null): BotSnapshot => ({
  ...new FakeRuntime().snapshot,
  inventory: [{ name: "bread", count: 10 }],
  players: x === null ? [] : [{ username: "Theo", position: { x, y: 64, z: 0 } }],
});
const openTrade = (over: Partial<Trade> = {}): Trade => ({ id: "Ayla-Theo-1", partner: "Theo", give: [], get: [], first: "me", state: "proposed", createdAt: 1, agreedAt: null, receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [], ...over });
const check = (d: TradeDecision, theoAt: number | null, over: { trades?: Trade[]; maxOpenTrades?: number; agent?: boolean; told?: boolean } = {}) =>
  checkTradeDecision({ decision: d, speaker: "Theo", snapshot: snapshotWithTheoAt(theoAt), trades: over.trades ?? [], maxOpenTrades: over.maxOpenTrades ?? 3, reach: 32, agent: over.agent ?? false, told: over.told ?? false });

test("3b an agent of this brain seen at 100 blocks passes the reach check; unseen it is refused out of sight; a player at 100 is refused with the distance", () => {
  assert.equal(check(decision(), 100, { agent: true }), null);
  assert.match(check(decision(), null, { agent: true }) ?? "", /^Theo is too far away to trade with \(out of sight\): no trade from here; say they can come to you$/u);
  assert.match(check(decision(), 100, { agent: false }) ?? "", /^Theo is too far away to trade with \(100 blocks away\)/u);
});

test("8b an agent of this brain unseen but with a told place passes the reach check; without one it is refused out of sight, and a player with one is too", () => {
  assert.equal(check(decision(), null, { agent: true, told: true }), null);
  assert.match(check(decision(), null, { agent: true, told: false }) ?? "", /^Theo is too far away to trade with \(out of sight\)/u);
  assert.match(check(decision(), null, { agent: false, told: true }) ?? "", /^Theo is too far away to trade with \(out of sight\)/u);
});

test("F10 a propose from a speaker 40 blocks away is refused with the distance; unseen, with 'out of sight'", () => {
  assert.match(check(decision(), 40) ?? "", /^Theo is too far away to trade with \(40 blocks away\): no trade from here; say they can come to you$/u);
  assert.match(check(decision(), null) ?? "", /^Theo is too far away to trade with \(out of sight\): no trade from here; say they can come to you$/u);
});

test("F10 an accept of my own open proposal from a speaker now out of reach is refused", () => {
  assert.match(check(decision({ action: "accept" }), 50, { trades: [openTrade()] }) ?? "", /too far away to trade with \(50 blocks away\)/u);
});

test("F10 a speaker exactly at the reach passes; a decline and a cancel pass at any distance, seen or not", () => {
  assert.equal(check(decision(), 32), null);
  for (const action of ["decline", "cancel"] as const) {
    assert.equal(check(decision({ action }), 500), null);
    assert.equal(check(decision({ action }), null), null);
  }
});

test("F10 a speaker in reach still meets every other check", () => {
  assert.match(check(decision({ get: [{ item: "not_an_item", count: 1 }] }), 5) ?? "", /not a Minecraft item id/u);
  assert.match(check(decision({ give: [{ item: "bread", count: 50 }] }), 5) ?? "", /you carry 10 bread, not 50/u);
  assert.match(check(decision(), 5, { trades: [openTrade({ state: "agreed" })] }) ?? "", /already have a trade open with Theo/u);
  assert.match(check(decision(), 5, { trades: [openTrade({ partner: "Mia" }), openTrade({ partner: "Bo" })], maxOpenTrades: 2 }) ?? "", /2 trades open, the most at once/u);
  assert.match(check(decision({ get: [{ item: "oak_log", count: 64 * 40 }] }), 5) ?? "", /no room in your inventory/u);
});

test("a propose to a partner I already have a proposal open with passes (it replaces it); an agreed trade still blocks", () => {
  assert.equal(check(decision(), 5, { trades: [openTrade()] }), null);
  assert.match(check(decision(), 5, { trades: [openTrade({ state: "agreed" })] }) ?? "", /already have a trade open with Theo \(agreed\)/u);
  assert.match(check(decision(), 5, { trades: [openTrade({ state: "they_gave" })] }) ?? "", /already have a trade open with Theo \(they_gave\)/u);
});

test("a replacing propose at maxOpenTrades passes; another partner's proposal at the limit is still refused", () => {
  const full = [openTrade(), openTrade({ id: "x", partner: "Mia" }), openTrade({ id: "y", partner: "Bo" })];
  assert.equal(check(decision(), 5, { trades: full, maxOpenTrades: 3 }), null);
  assert.match(check(decision(), 5, { trades: full.slice(1), maxOpenTrades: 2 }) ?? "", /2 trades open, the most at once/u);
});

test("an accept refused for an amount says how many I may propose instead; none when I carry nothing of it", () => {
  assert.match(check(decision({ action: "accept", give: [{ item: "bread", count: 18 }] }), 5) ?? "", /you carry 10 bread, not 18: you may propose 10 instead$/u);
  assert.doesNotMatch(check(decision({ action: "accept", give: [{ item: "cobblestone", count: 18 }] }), 5) ?? "", /you may propose/u);
  const promised = openTrade({ id: "p", partner: "Mia", state: "agreed", give: [{ item: "bread", count: 4 }] });
  assert.match(check(decision({ action: "accept", give: [{ item: "bread", count: 18 }] }), 5, { trades: [promised] }) ?? "", /you carry 10 bread, 4 of them promised in other trades, not 18: you may propose 6 instead$/u);
});

test("an accept refused for an amount names a held payment apart from the promised ones", () => {
  const heldBread = [{ item: "bread", count: 3, partner: "Mia", tradeId: "h", held: true as const }];
  const run = (over: { trades?: Trade[]; held?: typeof heldBread }) => checkTradeDecision({ decision: decision({ action: "accept", give: [{ item: "bread", count: 18 }] }), speaker: "Theo", snapshot: snapshotWithTheoAt(5), trades: over.trades ?? [], maxOpenTrades: 3, reach: 32, agent: false, ...(over.held === undefined ? {} : { held: over.held }) }) ?? "";
  assert.match(run({ held: heldBread }), /you carry 10 bread, 3 of them Mia handed over for a trade that ended, not given back, not 18: you may propose 7 instead$/u);
  assert.doesNotMatch(run({ held: heldBread }), /promised/u, "a held payment is not a promise");
  const promised = openTrade({ id: "p", partner: "Bo", state: "agreed", give: [{ item: "bread", count: 4 }] });
  assert.match(run({ trades: [promised], held: heldBread }), /you carry 10 bread, 4 of them promised in other trades, 3 of them Mia handed over for a trade that ended, not given back, not 18: you may propose 3 instead$/u);
  assert.doesNotMatch(run({ held: [{ ...heldBread[0]!, partner: "Theo" }] }), /handed over/u, "the speaker's own payment is not held back from them");
});

test("termsDifferFromWords names a number the words give an item of the terms that is not the terms' count", () => {
  const terms = [{ item: "glass_pane", count: 1 }, { item: "cobblestone", count: 18 }];
  assert.deepEqual(termsDifferFromWords("I give 16 glass panes for 18 cobblestone", terms), ["trade: terms differ from the words: glass_pane 1 in terms, 16 in the line"]);
  assert.deepEqual(termsDifferFromWords("16 glass_pane for 18 cobblestone?", terms), ["trade: terms differ from the words: glass_pane 1 in terms, 16 in the line"]);
  assert.deepEqual(termsDifferFromWords("1 glass pane for 18 cobblestone", terms), []);
  assert.deepEqual(termsDifferFromWords("deal, glass panes for cobblestone", terms), [], "no number: nothing to compare");
  assert.deepEqual(termsDifferFromWords(undefined, terms), []);
});

test("an awaited gift is an agreed trade I give nothing in, with no bot of this brain", () => {
  const coming = openTrade({ state: "agreed", get: [{ item: "dirt", count: 10 }] });
  const nobody = () => false;
  assert.equal(isAwaitedGift(coming, nobody), true);
  assert.equal(isAwaitedGift(coming, (name) => name === "Theo"), false, "a bot hands over by itself");
  assert.equal(isAwaitedGift({ ...coming, give: [{ item: "bread", count: 1 }] }, nobody), false);
  for (const state of ["proposed", "they_gave", "done", "cancelled"] as const) assert.equal(isAwaitedGift({ ...coming, state }, nobody), false, state);
});

test("a gift to me is a propose or accept that gives nothing and gets something", () => {
  const toMe = decision({ action: "accept", give: [] });
  assert.equal(isGiftToMe(toMe), true);
  assert.equal(isGiftToMe({ ...toMe, action: "propose" }), true);
  assert.equal(isGiftToMe({ ...toMe, action: "cancel" }), false);
  assert.equal(isGiftToMe({ ...toMe, action: "decline" }), false);
  assert.equal(isGiftToMe({ ...toMe, give: [{ item: "bread", count: 1 }] }), false);
  assert.equal(isGiftToMe({ ...toMe, get: [] }), false);
});

// T1 (K1): only carried slots count against the 36 of the main inventory; worn armour sits in its own slots.
const row = (name: string, count: number, location?: string): BotSnapshot["inventory"][number] => ({ name, count, ...(location === undefined ? {} : { location }) });
const mainRows = (names: readonly string[], count = 1): BotSnapshot["inventory"] => names.map((name) => row(name, count, "main"));
const WORN: BotSnapshot["inventory"] = [row("iron_helmet", 1, "head"), row("iron_chestplate", 1, "torso"), row("iron_leggings", 1, "legs"), row("iron_boots", 1, "feet"), row("shield", 1, "off-hand")];
/** Theo five blocks away, with `inventory` in my bag: the trade check of `decision`'s terms. */
const checkWith = (inventory: BotSnapshot["inventory"], d: TradeDecision, givenOutside?: ReadonlyMap<string, number>) =>
  checkTradeDecision({ decision: d, speaker: "Theo", snapshot: { ...new FakeRuntime().snapshot, inventory, players: [{ username: "Theo", position: { x: 5, y: 64, z: 0 } }] }, trades: [], maxOpenTrades: 3, reach: 32, agent: false, told: false, givenOutside });
const dirts = (n: number) => mainRows(Array.from({ length: n }, (_, i) => `dirt_${i}`));

const NO_ROOM_FOR_ONE_STICK = /there is no room in your inventory for what you get: it needs 1 free slots and you have 0/u;
/** One trade per case: its bag, its terms, what the partner already took, and the refusal it gets (null: allowed). */
const T1_ROOM_CASES: readonly { readonly title: string; readonly inventory: BotSnapshot["inventory"]; readonly give: TradeDecision["give"]; readonly get: TradeDecision["get"]; readonly givenOutside?: ReadonlyMap<string, number>; readonly refusal: RegExp | null }[] = [
  { title: "T1 worn armour takes no slot: 33 main rows and 5 worn pieces, a trade getting 1 new item is allowed", inventory: [row("bread", 10, "main"), ...dirts(32), ...WORN], give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 1 }], refusal: null },
  { title: "T1 a stack given whole frees its slot: 36 main rows, cobblestone 64,64,64,64,58, give 64 and get 1 stick is allowed", inventory: [...dirts(31), ...[64, 64, 64, 64, 58].map((count) => row("cobblestone", count, "main"))], give: [{ item: "cobblestone", count: 64 }], get: [{ item: "stick", count: 1 }], refusal: null },
  { title: "T1 a part of a stack frees no slot: 36 main rows, cobblestone 32,32, give 10 and get 1 stick is refused for room", inventory: [...dirts(34), row("cobblestone", 32, "main"), row("cobblestone", 32, "main")], give: [{ item: "cobblestone", count: 10 }], get: [{ item: "stick", count: 1 }], refusal: NO_ROOM_FOR_ONE_STICK },
  { title: "T1 a stack the partner already took counts as given, so it frees no slot of mine: 36 main rows, cobblestone 64 x5, 64 taken, get 1 stick is refused for room", inventory: [...dirts(31), ...[1, 2, 3, 4, 5].map(() => row("cobblestone", 64, "main"))], give: [{ item: "cobblestone", count: 64 }], get: [{ item: "stick", count: 1 }], givenOutside: new Map([["cobblestone", 64]]), refusal: NO_ROOM_FOR_ONE_STICK },
  { title: "T1 a give frees only what is emptied whichever row it comes from: cobblestone 10 and 40, give 20, get 1 stick is refused for room", inventory: [...dirts(34), row("cobblestone", 10, "main"), row("cobblestone", 40, "main")], give: [{ item: "cobblestone", count: 20 }], get: [{ item: "stick", count: 1 }], refusal: NO_ROOM_FOR_ONE_STICK },
  { title: "T1 a worn or off-hand row of the given item frees no main slot: 36 main rows and an off-hand shield, give 1 shield and get 1 stick is refused for room", inventory: [...dirts(36), row("shield", 1, "off-hand")], give: [{ item: "shield", count: 1 }], get: [{ item: "stick", count: 1 }], refusal: NO_ROOM_FOR_ONE_STICK },
];
for (const c of T1_ROOM_CASES) {
  test(c.title, () => {
    const refusal = checkWith(c.inventory, decision({ give: c.give, get: c.get }), c.givenOutside);
    if (c.refusal === null) assert.equal(refusal, null);
    else assert.match(refusal ?? "", c.refusal);
  });
}