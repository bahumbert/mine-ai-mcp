import assert from "node:assert/strict";
import test from "node:test";
import { testScoring } from "../testing.ts";
import { newRelation, withTrade } from "./record.ts";
import { RelationBook } from "./book.ts";
import { scoreEndedTrade, tradeEndScore, uncountedGift, withTradeEnd, type OutclassedKind } from "./trade-score.ts";
import { agreeTrade, creditTrade, failTrade, markGave, settleTrade } from "./trade.ts";
import type { ItemCount, Trade, TradeSettings } from "./types.ts";

const settings: TradeSettings = { payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32 };
const MIN = 60_000;
const t0 = 1_000_000;
const logs: ItemCount[] = [{ item: "oak_log", count: 5 }];
const iron: ItemCount[] = [{ item: "iron_ingot", count: 3 }];
const bread: ItemCount[] = [{ item: "bread", count: 3 }];
const scoring = testScoring();
const deal = (over: Partial<{ give: ItemCount[]; get: ItemCount[]; first: "me" | "them" }> = {}) =>
  agreeTrade(null, { self: "Ayla", partner: "Theo", give: logs, get: iron, first: "me", now: t0, ...over });
const brokenByThem = (get = iron): Trade => settleTrade(markGave(deal({ get }), t0), t0 + 10 * MIN, settings).trade;

test("done is trade_done", () => {
  const done = creditTrade(markGave(deal(), t0), iron, t0 + MIN).trade;
  assert.deepEqual(tradeEndScore(undefined, done), { kind: "trade_done", why: "paid 3 iron_ingot for your 5 oak_log" });
});

test("gift to me is gift_received; my gift scores nothing", () => {
  const stack: ItemCount[] = [{ item: "iron_ingot", count: 64 }];
  const gift = creditTrade(deal({ give: [], first: "them", get: stack }), stack, t0).trade;
  assert.deepEqual(tradeEndScore(undefined, gift), { kind: "gift_received", why: "gave you 64 iron_ingot" });
  assert.equal(tradeEndScore(undefined, markGave(deal({ get: [] }), t0)), null);
});

test("broken by them is promise_broken, naming what is missing", () => {
  const broken = brokenByThem(bread);
  assert.equal(broken.brokenBy, "them");
  assert.deepEqual(tradeEndScore(undefined, broken), { kind: "promise_broken", why: "did not pay 3 of 3 bread", tradeId: broken.id });
  const part = settleTrade(creditTrade(markGave(deal({ get: bread }), t0), [{ item: "bread", count: 1 }], t0 + MIN).trade, t0 + 12 * MIN, settings).trade;
  assert.equal(tradeEndScore(undefined, part)?.why, "did not pay 2 of 3 bread");
});

test("broken by me and cancelled score nothing", () => {
  assert.equal(tradeEndScore(undefined, failTrade(deal(), t0 + MIN, "items gone")), null);
  assert.equal(tradeEndScore(undefined, settleTrade(deal({ first: "them" }), t0 + 10 * MIN, settings).trade), null);
});

test("late payment is kept_late with the trade id", () => {
  const broken = brokenByThem();
  const late = creditTrade(broken, iron, t0 + 20 * MIN).trade;
  assert.equal(late.late, true);
  assert.deepEqual(tradeEndScore(broken, late), { kind: "kept_late", why: "paid 3 iron_ingot for your 5 oak_log, late", tradeId: late.id });
});

test("withTradeEnd stores the end, counts the facts and scores in one change", () => {
  const fresh = newRelation("Theo", t0, 0);
  const done = creditTrade(markGave(deal(), t0), iron, t0 + MIN).trade;
  const r = withTradeEnd(withTrade(fresh, deal()), done, t0 + MIN, scoring);
  assert.deepEqual([r.facts.tradesDone, r.score, r.ledger.map((e) => e.kind)], [1, 8, ["trade_done"]]);
  assert.deepEqual(withTradeEnd(r, done, t0 + MIN, scoring), r, "a replay changes nothing");
});

test("replayed end scores once even when two writes are started together", async () => {
  const saved: unknown[] = [];
  const book = new RelationBook({ save: async (m) => { saved.push(m); }, remove: async () => {}, now: () => t0, log: () => {}, scoring });
  const broken = brokenByThem();
  const rows = await Promise.all([scoreEndedTrade(book, broken, t0 + 10 * MIN), scoreEndedTrade(book, broken, t0 + 10 * MIN)]);
  assert.deepEqual(rows.map((written) => written.map((row) => row.kind === "relation" && row.event === "scored" ? row.scoreKind : null)), [["promise_broken"], []]);
  assert.deepEqual(book.get("Theo")?.ledger.map((e) => e.kind), ["promise_broken"]);
  assert.equal(book.get("Theo")?.facts.promisesBroken, 1);
});

// Plan 2026-12-23-relation-score-range-a3 Task 11: a gift scores only when one kind of it counts (spec section 8).
const none = (): number => 0;
const dirt = (count: number): ItemCount[] => [{ item: "dirt", count }];
const giftOf = (get: ItemCount[]): Trade => creditTrade(deal({ give: [], first: "them", get }), get, t0).trade;

test("a gift of a full stack counts; one short of it does not, and the text says why", () => {
  assert.equal(uncountedGift(giftOf(dirt(64)), [], none), null);
  assert.equal(uncountedGift(giftOf(dirt(63)), [], none), "not scored: 63 dirt is not a full stack of 64");
  assert.deepEqual(tradeEndScore(undefined, giftOf(dirt(64))), { kind: "gift_received", why: "gave you 64 dirt" });
});

test("what the same partner gave that no trade took counts toward a stack", () => {
  const kept = (item: string): number => (item === "dirt" ? 54 : 0);
  assert.equal(uncountedGift(giftOf(dirt(10)), [], kept), null);
  assert.equal(tradeEndScore(undefined, giftOf(dirt(10)), [], kept)?.kind, "gift_received");
});

test("a stack size other than 64 counts from its own size: 16 ender pearls yes, 15 no", () => {
  assert.equal(uncountedGift(giftOf([{ item: "ender_pearl", count: 16 }]), [], none), null);
  assert.equal(uncountedGift(giftOf([{ item: "ender_pearl", count: 15 }]), [], none), "not scored: 15 ender_pearl is not a full stack of 16");
});

test("one empty bucket does not count (it stacks to 16); a water bucket and a bed count", () => {
  assert.equal(uncountedGift(giftOf([{ item: "bucket", count: 1 }]), [], none), "not scored: 1 bucket is not a full stack of 16");
  assert.equal(uncountedGift(giftOf([{ item: "water_bucket", count: 1 }]), [], none), null);
  assert.equal(uncountedGift(giftOf([{ item: "white_bed", count: 1 }]), [], none), null);
});

// The status's kinds: `asGood` counts the pieces as good as the kind, the gift's own included (`null`: an older runtime gave names only).
const kindOf = (item: string, betterHeld: boolean, asGood: number | null): OutclassedKind => ({ item, betterHeld, asGood });

test("a weapon counts unless a better one of its family is held; a held one outclassed says no use", () => {
  const sword = giftOf([{ item: "wooden_sword", count: 1 }]);
  assert.equal(uncountedGift(sword, [], none), null);
  assert.equal(uncountedGift(sword, [kindOf("wooden_sword", true, 1)], none), "not scored: no use for one more wooden_sword");
  assert.equal(uncountedGift(sword, [kindOf("wooden_sword", false, null)], none), "not scored: no use for one more wooden_sword", "an older runtime's name alone refuses, as before");
});

// Plan 2026-12-23-relation-score-range-a6 Task 25 (review slice3 S2): the three swords of a gift count when the bot held none before it.
test("a gift of swords counts while fewer than two as good are held before it: 3 to none, 2 to one; 1 more to two does not", () => {
  const swords = (count: number) => giftOf([{ item: "iron_sword", count }]);
  const held = (asGood: number) => [kindOf("iron_sword", false, asGood)];
  assert.equal(uncountedGift(swords(3), held(3), none), null, "3 swords to none: 3 as good now, 0 before");
  assert.equal(uncountedGift(swords(2), held(3), none), null, "2 to one: 3 now, 1 before");
  assert.equal(uncountedGift(swords(1), held(3), none), "not scored: no use for one more iron_sword", "1 to two: 3 now, 2 before");
});

test("a gift counts when one of its kinds does; the kinds that do not count are all named", () => {
  assert.equal(uncountedGift(giftOf([{ item: "dirt", count: 3 }, { item: "white_bed", count: 1 }]), [], none), null);
  assert.equal(
    uncountedGift(giftOf([{ item: "dirt", count: 3 }, { item: "wooden_sword", count: 1 }]), [kindOf("wooden_sword", true, 1)], none),
    "not scored: 3 dirt is not a full stack of 64, no use for one more wooden_sword",
  );
});

test("a paid trade is not a gift: it scores trade_done whatever the outclassed list says", () => {
  const paid = creditTrade(markGave(deal(), t0), iron, t0 + MIN).trade;
  assert.equal(uncountedGift(paid, [kindOf("iron_ingot", true, 1)], none), null);
});

test("an uncounted gift is stored as received and scores nothing", () => {
  const fresh = newRelation("Theo", t0, 0);
  const gift = giftOf(dirt(63));
  const open = deal({ give: [], first: "them", get: dirt(63) });
  const r = withTradeEnd(withTrade(fresh, open), gift, t0 + MIN, scoring, [], none);
  assert.deepEqual([r.facts.giftsReceived, r.score, r.ledger.map((e) => e.kind)], [1, 0, []]);
});
