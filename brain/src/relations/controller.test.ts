import assert from "node:assert/strict";
import test from "node:test";
import type { Memory } from "../memory.ts";
import type { TradeDecision } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, testPersona, testScoring } from "../testing.ts";
import { RelationBook } from "./book.ts";
import { type BoardPeer, TradeBoard } from "./board.ts";
import { TradeController } from "./controller.ts";
import { needReceipts } from "./controller-deps.ts";
import { VillageBoard } from "../village/board.ts";
import { errandStep } from "../village/errand.ts";
import type { HelpHost } from "../village/help.ts";
import type { SkillContext } from "../skills.ts";
import { newWork } from "../agent/work.ts";
import type { Handoff } from "./handoff.ts";
import { HandoffRunner } from "./handoff-run.ts";
import { newRelation, parseRelationNote, relationNote, withTrade } from "./record.ts";
import { agreeTrade, cancelTrade, newestTrade, proposeTrade, sameDealTerms, stillOwesMe } from "./trade.ts";
import { Body } from "../body.ts";
import { AgentRelations } from "./agent-relations.ts";
import { openRequest } from "./requests.ts";
import type { ItemCount, RelationEvent, Trade, TradeEvent, TradeSettings } from "./types.ts";

const MIN = 60_000;
const t0 = 1_000_000;
const settings: TradeSettings = { payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32 };
const signal = new AbortController().signal;
const bread = (count: number): ItemCount[] => [{ item: "bread", count }];
const ingots = (count: number): ItemCount[] => [{ item: "iron_ingot", count }];

interface Harness {
  readonly c: TradeController;
  readonly book: RelationBook;
  readonly handoffs: Handoff[];
  /** The wait-for-their-side hand-offs, kept apart from the gives and collects. */
  readonly awaits: Handoff[];
  readonly events: (TradeEvent | RelationEvent)[];
  readonly logs: string[];
  readonly chat: ReturnType<typeof scriptedMind>["chat"];
  /** `now` is the monotonic reading (the controller's windows); the wall time is `now + wallOffset` (what is written in the book): a test steps the wall clock by moving `wallOffset`. */
  readonly state: { now: number; wallOffset: number };
}

function harness(over: { settings?: Partial<TradeSettings>; village?: VillageBoard; board?: TradeBoard; anyDistance?: (name: string) => boolean; told?: (name: string) => Position | null } = {}): Harness {
  const state = { now: t0, wallOffset: 0 };
  const handoffs: Handoff[] = [];
  const awaits: Handoff[] = [];
  const events: (TradeEvent | RelationEvent)[] = [];
  const logs: string[] = [];
  const saved: Memory[] = [];
  const book = new RelationBook({ save: async (m) => { saved.push(m); }, remove: async () => {}, now: () => state.now + state.wallOffset, log: (l) => logs.push(l), scoring: testScoring() });
  const { chat } = scriptedMind();
  const c = new TradeController({
    self: "Ayla", persona: testPersona(), book, settings: { ...settings, ...over.settings }, now: () => state.now, wallNow: () => state.now + state.wallOffset,
    takeHandoff: (h) => (h.kind === "await" ? awaits : handoffs).push(h),
    journal: (e) => events.push(e), log: (l) => logs.push(l), ...(over.village !== undefined && { needs: needReceipts(over.village, "Ayla") }),
    ...(over.board !== undefined && { board: over.board }), ...(over.anyDistance !== undefined && { anyDistance: over.anyDistance }), ...(over.told !== undefined && { told: over.told }),
  });
  return { c, book, handoffs, awaits, events, logs, chat, state };
}

const snapshot = (over: { inventory?: BotSnapshot["inventory"]; theo?: Position | null | "absent"; position?: Position; dropped?: BotSnapshot["droppedItems"] } = {}): BotSnapshot => ({
  ...new FakeRuntime().snapshot,
  position: over.position ?? { x: 0, y: 64, z: 0 },
  inventory: over.inventory ?? [{ name: "bread", count: 10 }, { name: "oak_log", count: 10 }],
  // The other speakers of the tests stand next to the bot, so the reach check passes.
  players: over.theo === "absent" ? [] : [{ username: "Theo", position: over.theo === undefined ? { x: 2, y: 64, z: 0 } : over.theo }, ...["Bruno", "Ayla2", "Zed"].map((username) => ({ username, position: { x: 2, y: 64, z: 0 } }))],
  ...(over.dropped !== undefined && { droppedItems: over.dropped }),
});

const decision = (over: Partial<TradeDecision> = {}): TradeDecision => ({ action: "accept", give: bread(5), get: ingots(5), first: "me", ...over });
const kinds = (h: Harness): string[] => h.handoffs.map((x) => x.kind);
const theirTrade = (h: Harness) => h.book.get("Theo")!.trades.at(-1)!;

test("checks: each refusal gives its reason and a good decision passes", () => {
  const h = harness();
  const s = snapshot();
  assert.match(h.c.checkDecision(decision({ give: [{ item: "unobtainium_ingot", count: 1 }] }), "Theo", s) ?? "", /unobtainium_ingot/u);
  assert.match(h.c.checkDecision(decision({ get: [{ item: "not_an_item_at_all", count: 1 }] }), "Theo", s) ?? "", /not_an_item_at_all/u);
  assert.match(h.c.checkDecision(decision({ give: bread(11) }), "Theo", s) ?? "", /carry 10 bread/u);
  const five = ["stick", "dirt", "stone", "sand", "gravel"].map((item) => ({ item, count: 1 }));
  assert.match(h.c.checkDecision(decision({ get: five }), "Theo", s) ?? "", /at most 4/u);
  const full = snapshot({ inventory: Array.from({ length: 36 }, (_, i) => ({ name: i === 0 ? "bread" : `stack_${i}`, count: 64 })) });
  assert.match(h.c.checkDecision(decision({ give: bread(5), get: ingots(5) }), "Theo", full) ?? "", /room/u);
  assert.equal(h.c.checkDecision(decision(), "Theo", s), null);
  assert.equal(h.c.checkDecision(decision({ action: "decline", give: [], get: [] }), "Theo", s), null);
});

test("checks: a second open trade with one partner, and a fourth in all", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  assert.equal(h.c.checkDecision(decision({ action: "propose" }), "Theo", s), null, "a new proposal replaces the open one");
  assert.equal(h.c.checkDecision(decision({ action: "accept" }), "Theo", s), null, "accepting that proposal is fine");
  await h.c.onDecision(decision({ action: "propose", give: bread(1) }), "Bruno", s);
  await h.c.onDecision(decision({ action: "propose", give: bread(1) }), "Ayla2", s);
  assert.match(h.c.checkDecision(decision({ action: "propose", give: bread(1) }), "Zed", s) ?? "", /3 trades/u);
});

test("first me gives at once", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.handoffs, [{ kind: "give", tradeId: theirTrade(h).id, partner: "Theo", items: bread(5) }]);
  assert.equal(h.events.at(-1)?.kind, "trade");
});

test("first them waits until they paid in full, then gives", async () => {
  const h = harness();
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  assert.deepEqual(h.handoffs, []);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 3 }] }), new Set(), signal);
  assert.deepEqual(h.handoffs, [], "a part payment does not make me give");
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(kinds(h), ["give"]);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
  assert.equal(h.book.get("Theo")!.facts.tradesDone, 1);
});

test("partial payment: broken at the deadline naming what came, no second give", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave 5 bread");
  assert.equal(theirTrade(h).state, "i_gave");
  h.state.now += MIN;
  await h.c.tick(s, new Set(), signal);
  h.state.now += MIN;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 3 }] }), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 3 }] }), new Set(), signal);
  const trade = theirTrade(h);
  assert.equal(trade.state, "broken");
  assert.match(trade.note, /3 of 5 iron_ingot/u);
  assert.equal(h.book.get("Theo")!.facts.promisesBroken, 1);
  assert.equal(h.handoffs.length, 1, "only the first give");
});

test("a late payment closes a broken trade as kept late", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  await h.c.tick(s, new Set(), signal);
  h.state.now += 11 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(h).state, "broken");
  h.state.now += MIN;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "done");
  const facts = h.book.get("Theo")!.facts;
  assert.deepEqual([facts.promisesBroken, facts.keptLate, facts.tradesDone], [0, 1, 1]);
});

test("late payment nets keptLate", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  await h.c.tick(s, new Set(), signal);
  h.state.now += 11 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(Math.round(h.book.get("Theo")!.score), -20, "the broken promise cost its amount");
  h.state.now += MIN;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  const r = h.book.get("Theo")!;
  assert.equal(Math.round(r.score), 3);
  assert.deepEqual(r.ledger.map((e) => [e.kind, e.delta]), [["promise_broken", -20], ["kept_late", 23]]);
  assert.deepEqual(h.events.filter((e) => e.kind === "relation").map((e) => e.kind === "relation" ? [e.scoreKind, e.delta, e.score] : null), [["promise_broken", -20, -20], ["kept_late", 23, 3]]);
});

test("a trade ended without a score (cancelled) leaves the ledger empty", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", s);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.deepEqual([h.book.get("Theo")!.ledger.length, h.events.filter((e) => e.kind === "relation").length], [0, 0]);
});

test("my own step yielding the item is not credited, a collect hand-off is", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ give: [], get: ingots(5), first: "them", action: "accept" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(["iron_ingot"]), signal);
  assert.equal(theirTrade(h).state, "agreed", "my own mining of iron is not their payment");
});

/** A gift of theirs to me: nothing from my side. */
const giftOf = (get: ItemCount[]): TradeDecision => decision({ give: [], get, first: "them" });
const theirTrades = (h: Harness) => h.book.get("Theo")!.trades;

test("a player's gifts past the most open trades replace the oldest, and none of them holds back another player's trade", async () => {
  const h = harness();
  for (let count = 1; count <= settings.maxOpenTrades + 1; count++) {
    await h.c.onDecision(giftOf(ingots(count)), "Theo", snapshot());
    h.state.now += 1_000;
  }
  assert.deepEqual(theirTrades(h).map((t) => [t.get[0]!.count, t.state]), [[1, "cancelled"], [2, "agreed"], [3, "agreed"], [4, "agreed"]]);
  assert.equal(h.c.checkDecision(decision(), "Bruno", snapshot()), null);
});

for (const first of ["me", "them"] as const) {
  test(`what arrives pays the swap agreed while a gift of the same item is still to come (${first} first)`, async () => {
    const h = harness();
    const s = snapshot();
    await h.c.onDecision(giftOf(ingots(5)), "Theo", s);
    h.state.now += 1_000;
    await h.c.onDecision(decision({ first }), "Theo", s);
    await h.c.tick(s, new Set(), signal);
    h.state.now += 1_000;
    await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
    assert.deepEqual(theirTrades(h).map((t) => t.received), [[], ingots(5)]);
  });
}

test("only a cancel calls a gift off, and the one whose item it names", async () => {
  const h = harness();
  await h.c.onDecision(giftOf(ingots(5)), "Theo", snapshot());
  h.state.now += 1_000;
  await h.c.onDecision(giftOf(bread(3)), "Theo", snapshot());
  const states = () => theirTrades(h).map((t) => t.state);
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", snapshot());
  assert.deepEqual(states(), ["agreed", "agreed"], "declining an offer of theirs ends no gift");
  h.state.now += 1_000;
  await h.c.onDecision(decision(), "Theo", snapshot());
  await h.c.onDecision(decision({ action: "cancel", give: [], get: bread(3) }), "Theo", snapshot());
  assert.deepEqual(states(), ["agreed", "cancelled", "agreed"], "the gift named, not the swap");
  await h.c.onDecision(decision({ action: "cancel" }), "Theo", snapshot());
  assert.deepEqual(states(), ["agreed", "cancelled", "cancelled"], "the swap's own sides cancel the swap, though a gift owes the same item");
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Theo", snapshot());
  assert.deepEqual(states(), ["cancelled", "cancelled", "cancelled"], "a cancel that names no item takes a gift back");
});

test("collect fallback once: a partner line, no gain in 5 s, one collect", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 4_000;
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.handoffs, []);
  h.state.now += 1_000;
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(kinds(h), ["collect"]);
  assert.deepEqual(h.handoffs[0], { kind: "collect", tradeId: theirTrade(h).id, items: ingots(5) });
  await h.c.handoffEnded(theirTrade(h).id, "done", "picked up");
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "no second collect");
});

test("collect fallback waits for the partner to be near", async () => {
  const h = harness();
  const far = snapshot({ theo: { x: 40, y: 64, z: 0 } });
  await h.c.onDecision(decision({ first: "them" }), "Theo", far);
  await h.c.tick(far, new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(far, new Set(), signal);
  assert.deepEqual(h.handoffs, []);
});

test("items gone: my give failed because I no longer carry them", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.handoffEnded(theirTrade(h).id, "items_gone", "no bread left");
  assert.equal(theirTrade(h).state, "broken");
  assert.equal(theirTrade(h).brokenBy, "me");
  assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 1);
});

test("a failed give is retried once when the partner is near, then it is a failure to pay", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "failed", "cannot reach Theo");
  assert.equal(theirTrade(h).state, "agreed");
  await h.c.tick(snapshot({ theo: { x: 100, y: 64, z: 0 } }), new Set(), signal);
  assert.equal(h.handoffs.length, 1, "not while they are far");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2);
  await h.c.handoffEnded(theirTrade(h).id, "failed", "cannot reach Theo");
  assert.equal(theirTrade(h).state, "broken");
  assert.match(theirTrade(h).note, /cannot reach Theo/u);
  assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 1);
});

test("a dropped hand-off leaves the trade due and it is taken again later", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  h.c.handoffDropped(theirTrade(h).id);
  assert.equal(theirTrade(h).state, "agreed");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "not at once");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2);
});

test("a give stopped after an earlier failure is retaken only once the partner is near, not 30 s later wherever they are (owner, 2026-10-25)", async () => {
  const h = harness();
  const s = snapshot();
  const far = snapshot({ theo: { x: 100, y: 64, z: 0 } });
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "failed", "cannot reach Theo");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "the retake with the partner near");
  h.c.handoffDropped(theirTrade(h).id);
  h.state.now += 31_000;
  await h.c.tick(far, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "a stop does not lift the partner-near condition of a failed give");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 3);
  assert.equal(theirTrade(h).state, "agreed", "the stop is no failure: the trade stays due");
});

test("S1: after part of a hand-off was taken the trade line says what was given and what is left", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.tookInHandoff(theirTrade(h).id, bread(3));
  assert.ok(h.c.block(["Theo"], []).includes("you gave 3 bread of your 5 bread, 2 bread still to give"), h.c.block(["Theo"], []));
});

test("S4: a give that failed with the partner away says it is tried again when they are near", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  await h.c.tick(snapshot(), new Set(), signal);
  await h.c.tick(snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  await h.c.handoffEnded(theirTrade(h).id, "failed", "cannot reach Theo");
  await h.c.tick(snapshot({ theo: { x: 20, y: 64, z: 0 } }), new Set(), signal);
  assert.ok(h.c.block(["Theo"], []).includes("tried again when Theo is within"), h.c.block(["Theo"], []));
});

test("S4: a refused give with the partner away says it waits for the partner within 30 s, a dropped one with no failure says interrupted", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  await h.c.tick(snapshot(), new Set(), signal);
  await h.c.tick(snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "not_taken", "left at the feet");
  await h.c.tick(snapshot({ theo: { x: 20, y: 64, z: 0 } }), new Set(), signal);
  assert.ok(h.c.block(["Theo"], []).includes("tried again when Theo is within"), h.c.block(["Theo"], []));
  const other = harness();
  await other.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  await other.c.tick(snapshot(), new Set(), signal);
  await other.c.tick(snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  other.c.handoffDropped(theirTrade(other).id);
  assert.ok(other.c.block(["Theo"], []).includes("the hand-over was interrupted"), other.c.block(["Theo"], []));
});

test("S9: while the retry give runs the line says it is handed over, not that it waits for the partner", async () => {
  const h = harness();
  const near = snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] });
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  await h.c.tick(snapshot(), new Set(), signal);
  await h.c.tick(near, new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "failed", "cannot reach Theo");
  await h.c.tick(near, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "the retry give is taken with the partner near");
  await h.c.tick({ ...near, players: [{ username: "Theo", position: { x: 20, y: 64, z: 0 } }] }, new Set(), signal);
  assert.ok(h.c.block(["Theo"], []).includes("(it is handed over for you)"), h.c.block(["Theo"], []));
  assert.ok(!h.c.block(["Theo"], []).includes("tried again when"));
  h.c.handoffDropped(theirTrade(h).id);
  assert.ok(h.c.block(["Theo"], []).includes("tried again when Theo is within"), "the give no longer runs: it waits for the partner again");
});

test("a trade ended outside a conversation makes no model call", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  await h.c.tick(s, new Set(), signal);
  h.state.now += 11 * MIN;
  await h.c.tick(s, new Set(), signal);
  await h.c.settled();
  assert.equal(h.chat.requests.length, 0);
});

test("gist nudge scores the partner", async () => {
  const h = harness();
  await h.c.onConversationEnded([{ name: "Theo", nudge: { value: -6, why: "he was rude" }, has: ["iron_ingot"], needs: ["bread"] }]);
  const r = h.book.get("Theo")!;
  assert.equal(r.score, -6);
  assert.deepEqual(r.ledger.map((e) => [e.kind, e.delta, e.why]), [["nudge", -6, "he was rude"]]);
  assert.deepEqual(r.saidHas.map((x) => x.item), ["iron_ingot"]);
  assert.deepEqual(h.events, [{ kind: "relation", event: "scored", partner: "Theo", scoreKind: "nudge", delta: -6, score: -6, why: "he was rude" }]);
});

test("bad nudge keeps the gist and moves nothing", async () => {
  const h = harness();
  await h.c.onConversationEnded([{ name: "Theo", nudge: null, has: ["iron_ingot"], needs: [] }, { name: "Bruno", nudge: null, has: [], needs: [] }]);
  const r = h.book.get("Theo")!;
  assert.deepEqual([r.score, r.ledger.length], [0, 0]);
  assert.deepEqual(r.saidHas.map((x) => x.item), ["iron_ingot"]);
  assert.equal(h.book.get("Bruno"), null, "nothing said, nothing scored: no record");
  assert.deepEqual(h.events, []);
});

test("owing does not block work: nothing is handed off before the agreement says so, and the tick is quick", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose", first: "me" }), "Theo", s);
  await h.c.onDecision(decision({ action: "propose", first: "them", give: bread(1) }), "Bruno", s);
  await h.c.onDecision(decision({ action: "accept", first: "them", give: bread(1), get: ingots(1) }), "Bruno", s);
  await clock.settle(h.c.tick(s, new Set(), signal), 100); // a tick that waits 100 ms of clock for anything is not quick
  assert.deepEqual(h.handoffs, []);
});

test("propose, decline and cancel move a trade through its states", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  assert.equal(theirTrade(h).state, "proposed");
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", s);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(h.book.get("Theo")!.facts.promisesBroken, 0);
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Bruno", s);
  assert.equal(h.book.get("Bruno"), null, "cancelling nothing records nothing");
});

test("block carries the records, nobody-gave and what the objective lacks", async () => {
  const h = harness();
  const s = snapshot();
  h.book.load([newRelation("Theo", t0, 0)]);
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  h.state.now += 3 * MIN;
  await h.c.tick(s, new Set(), signal);
  const block = h.c.block(["Theo", "Zed"], ["iron_ingot x3"]);
  assert.match(block, /You and Theo/u);
  assert.match(block, /not dealt with Zed/u);
  assert.match(block, /Nobody has given yet.*Theo/u);
  assert.match(block, /lacks: iron_ingot x3/u);
});

test("onDecision answers the trade id it recorded, and null when it recorded none", async () => {
  const h = harness();
  const s = snapshot();
  const proposed = await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  assert.equal(proposed, theirTrade(h).id);
  const agreed = await h.c.onDecision(decision({ action: "accept" }), "Theo", s);
  assert.equal(agreed, proposed, "the accepted proposal keeps its id");
  assert.equal(await h.c.onDecision(decision({ action: "propose" }), "Theo", s), null, "a proposal while an agreed trade is open is ignored");
  assert.equal(await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", s), null);
  assert.equal(await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Zed", s), null, "nothing open to cancel");
});

test("give outside a hand-off marks gave", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(theirTrade(h).state, "i_gave");
  assert.equal(theirTrade(h).gaveAt, h.state.now);
  const gave = h.events.filter((e) => e.kind === "trade" && e.event === "gave");
  assert.equal(gave.length, 1);
  assert.match(String((gave[0] as TradeEvent).note), /gave 5 bread to Theo, outside the hand-off/u);
});

test("outside give on they_gave ends done", async () => {
  const h = harness();
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(theirTrade(h).state, "done");
  assert.equal(h.events.at(-1)?.kind === "trade" && h.events.at(-1)?.event, "done");
});

test("partial outside give, the hand-off gives the rest", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  const id = theirTrade(h).id;
  await h.c.gaveOutside("Theo", "bread", 2);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.c.leftToGive(id), bread(3));
  await h.c.gaveOutside("Theo", "bread", 3);
  assert.equal(theirTrade(h).state, "i_gave");
  assert.equal(h.c.leftToGive(id), null, "my side was given");
});

test("S3: gives credited to a proposal that is declined go back to the ledger for the next one", async () => {
  const h = harness();
  const s = snapshot();
  const propose = (count: number) => h.c.onDecision(decision({ action: "propose", give: bread(count) }), "Theo", s);
  await h.c.gaveOutside("Theo", "bread", 4);
  await propose(4);
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), [], "the earlier give covered the first proposal");
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", s);
  assert.equal(theirTrade(h).state, "cancelled");
  h.state.now += 1_000;
  await propose(4);
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), [], "and the second one: the 4 bread went back");
});

test("S3: a proposal that expires 'no answer' gives the ledger's gives back too", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.gaveOutside("Theo", "bread", 4);
  await h.c.onDecision(decision({ action: "propose", give: bread(4) }), "Theo", s);
  h.state.now += 3 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.match(theirTrade(h).note, /no answer/u);
  await h.c.onDecision(decision({ action: "propose", give: bread(4) }), "Theo", s);
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), []);
});

test("S3: an agreed trade cancelled keeps nothing in the ledger", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.gaveOutside("Theo", "bread", 2);
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Theo", s);
  assert.equal(theirTrade(h).state, "cancelled");
  h.state.now += 1_000;
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), bread(5), "nothing went back");
});

test("outside give to another partner is not counted", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Zed", "bread", 5);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), bread(5));
});

test("outside give of another item is not counted", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "oak_log", 5);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), bread(5));
  assert.ok(h.logs.some((l) => /outside/u.test(l)), "one log line says it was not counted");
});

test("outside give before agreement is not counted", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(theirTrade(h).state, "proposed");
  assert.equal(theirTrade(h).gaveAt, null);
});

test("outside give after gave is not counted", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  const gaveAt = theirTrade(h).gaveAt;
  const rows = h.events.length;
  h.state.now += 1_000;
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(theirTrade(h).gaveAt, gaveAt);
  assert.equal(h.events.length, rows, "no second gave row");
});

test("outside give capped at the side", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "bread", 9);
  assert.equal(theirTrade(h).state, "i_gave");
  assert.equal(h.c.leftToGive(theirTrade(h).id), null);
  assert.deepEqual(theirTrade(h).give, bread(5), "the deal is not changed");
});

test("handoffSkipped forgets the pending hand-off so the trade is not given twice", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  const id = theirTrade(h).id;
  await h.c.gaveOutside("Theo", "bread", 5);
  h.c.handoffSkipped(id);
  await h.c.tick(snapshot(), new Set(), signal);
  assert.equal(h.handoffs.length, 1, "no second give hand-off");
});

test("the trade of an ask: that partner's since a time, done before a later cancelled one, agreed before a later proposal, else the newest", async () => {
  const h = harness();
  const at = (partner: string, state: Trade["state"], createdAt: number, agreedAt: number | null) =>
    ({ ...proposeTrade({ self: "Ayla", partner, give: bread(createdAt), get: ingots(1), first: "me", now: createdAt }), state, agreedAt });
  h.book.load([
    { ...newRelation("Theo", 0, 0), trades: [at("Theo", "done", 1, 1), at("Theo", "cancelled", 2, null)] },
    { ...newRelation("Bruno", 0, 0), trades: [at("Bruno", "broken", 3, 3), at("Bruno", "proposed", 4, null)] },
    { ...newRelation("Zed", 0, 0), trades: [at("Zed", "agreed", 5, 5), at("Zed", "cancelled", 6, 6), at("Zed", "done", 7, 7)] },
    { ...newRelation("Cleo", 0, 0), trades: [at("Cleo", "proposed", 8, null), at("Cleo", "proposed", 9, null)] },
  ]);
  assert.deepEqual([h.c.tradeOfAskWith("THEO", 0)?.state, h.c.tradeOfAskWith("bruno", 0)?.state, h.c.tradeOfAskWith("Zed", 0)?.createdAt], ["done", "broken", 7]);
  assert.equal(h.c.tradeOfAskWith("Theo", 2)?.state, "cancelled", "a done one from before the ask is none of it");
  assert.deepEqual([h.c.tradeOfAskWith("Cleo", 0)?.createdAt, h.c.tradeOfAskWith("Cleo", 10), h.c.tradeOfAskWith("Vex", 0)], [9, null, null], "none agreed: the newest");
  assert.equal(h.book.trades().length, 9, "a read writes nothing");
});

const withIron = (s: BotSnapshot, count: number): BotSnapshot => ({ ...s, inventory: [...s.inventory, { name: "iron_ingot", count }] });

async function agreedThemFirst(h: Harness, near: BotSnapshot): Promise<void> {
  await h.c.onDecision(decision({ give: [], get: ingots(5), first: "them" }), "Theo", near);
  await h.c.tick(near, new Set(), signal);
}

test("a payment picked up 12 s after the partner was near, out of sight since, is credited (stage 1c)", async () => {
  const h = harness();
  const near = snapshot({ theo: { x: 3, y: 64, z: 0 } });
  await agreedThemFirst(h, near);
  h.state.now += 2_000;
  await h.c.tick(near, new Set(), signal);
  h.state.now += 1_000;
  const gone = snapshot({ theo: "absent" });
  await h.c.tick(gone, new Set(), signal);
  h.state.now += 9_000;
  await h.c.tick(withIron(gone, 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "done");
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("a payment picked up 31 s after the partner was last near is not credited", async () => {
  const h = harness();
  const near = snapshot({ theo: { x: 3, y: 64, z: 0 } });
  await agreedThemFirst(h, near);
  // The gift's first collect, taken at agreement, found nothing: a running one would take the partner for near wherever they are.
  await h.c.handoffEnded(theirTrade(h).id, "failed", "nothing lay there");
  h.state.now += 1_000;
  const gone = snapshot({ theo: "absent" });
  await h.c.tick(gone, new Set(), signal);
  h.state.now += 31_000;
  await h.c.tick(withIron(gone, 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(theirTrade(h).received, []);
});

test("a recently near partner's payment is not credited while my own step yields the item", async () => {
  const h = harness();
  const near = snapshot({ theo: { x: 3, y: 64, z: 0 } });
  await agreedThemFirst(h, near);
  h.state.now += 1_000;
  const gone = snapshot({ theo: "absent" });
  await h.c.tick(gone, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(gone, 5), new Set(["iron_ingot"]), signal);
  assert.equal(theirTrade(h).state, "agreed");
});

test("a player who was never within hand-off distance is never remembered as near", async () => {
  const h = harness();
  const far = snapshot({ theo: { x: 50, y: 64, z: 0 } });
  await agreedThemFirst(h, far);
  h.state.now += 1_000;
  const gone = snapshot({ theo: "absent" });
  await h.c.tick(gone, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(gone, 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "agreed");
});

test("agreed with them first: one await hand-off is taken, a second tick takes none", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  assert.deepEqual(h.awaits, [], "not at the decision: the next tick");
  await h.c.tick(s, new Set(), signal);
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.awaits, [{ kind: "await", tradeId: theirTrade(h).id, partner: "Theo" }]);
  assert.deepEqual(h.handoffs, [], "the wait is not a give or a collect");
  assert.equal(h.c.awaits(theirTrade(h).id), true);
});

test("agreed with me first: no await, the give is due at once", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.awaits, []);
  assert.deepEqual(kinds(h), ["give"]);
});

test("a gift I accept is given and not awaited (first set to me; it was never due before, A7)", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ give: bread(5), get: [], first: "them" }), "Theo", s);
  assert.equal(theirTrade(h).first, "me");
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.awaits, []);
  assert.deepEqual(kinds(h), ["give"]);
});

test("the payment credited while waiting ends the wait, then the give comes due and is taken", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  const id = theirTrade(h).id;
  h.state.now += 1_000;
  await h.c.tick(withIron(s, 3), new Set(), signal);
  assert.equal(h.c.awaits(id), false, "a part payment ends the wait: the trade is no longer unpaid");
  h.state.now += 1_000;
  await h.c.tick(withIron(s, 5), new Set(), signal);
  assert.equal(h.c.awaits(id), false);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(kinds(h), ["give"], "the give goes on top of the wait");
  assert.equal(h.awaits.length, 1);
});

test("awaits is false for a trade that is gone, cancelled or unknown", async () => {
  const h = harness();
  const s = snapshot();
  assert.equal(h.c.awaits("nope"), false);
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  assert.equal(h.c.awaits(theirTrade(h).id), true);
  await h.c.onDecision(decision({ action: "cancel" }), "Theo", s);
  assert.equal(h.c.awaits(theirTrade(h).id), false);
});

test("a collect watch firing during the wait goes on top of it", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 1);
  assert.deepEqual(kinds(h), ["collect"]);
  assert.equal(h.c.awaits(theirTrade(h).id), true, "still waiting once the collect is over");
});

test("a stopped wait is dropped: the trade stays open and the await is taken again after 30 s, not at once", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  const id = theirTrade(h).id;
  h.c.reconcileHandoffs(new Set());
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 1, "not at once after a stop");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 2);
  assert.equal(theirTrade(h).id, id);
  assert.equal(theirTrade(h).state, "agreed");
});

test("a wait that is still on the stack is not dropped by the reconcile; one dropped through its own end is", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  const id = theirTrade(h).id;
  h.c.reconcileHandoffs(new Set([`await:${id}`]));
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 1);
  h.c.awaitEnded(id, "dropped");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 2);
});

test("a wait that ended failed on its bound is not taken again; the trade is cancelled at the pay-back deadline", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  const id = theirTrade(h).id;
  h.c.awaitEnded(id, "failed");
  h.state.now += 4 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 1, "no second wait");
  assert.equal(h.c.awaits(id), true, "the trade still owes");
  h.state.now += 7 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(h.c.awaits(id), false);
  assert.deepEqual(kinds(h), [], "no give either");
});

const empty = (): BotSnapshot => snapshot({ inventory: [] });

test("a hand-off's taken part counts toward my side: the rest stays due (F6)", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  const id = theirTrade(h).id;
  await h.c.tookInHandoff(id, bread(2));
  assert.deepEqual(h.c.leftToGive(id), bread(3));
  assert.equal(theirTrade(h).gaveAt, null, "not given until the hand-off ends done");
});

test("a give the partner took before my proposal, inside the window, is credited: agreed means gave at once, with no hand-off (s1d, bug B)", async () => {
  const h = harness();
  await h.c.gaveOutside("Theo", "bread", 5);
  h.state.now += 5 * MIN;
  await h.c.onDecision(decision({ action: "propose", first: "me" }), "Theo", empty());
  assert.equal(theirTrade(h).state, "proposed");
  await h.c.onDecision(decision({ first: "me" }), "Theo", empty());
  assert.equal(theirTrade(h).state, "i_gave");
  assert.deepEqual(h.handoffs, [], "nothing left to hand over");
});

test("a give 11 minutes before the proposal is a gift: not credited", async () => {
  const h = harness();
  await h.c.gaveOutside("Theo", "bread", 5);
  h.state.now += 11 * MIN;
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), bread(5));
  assert.deepEqual(kinds(h), ["give"]);
});

test("an earlier give of more than the side is credited up to the side", async () => {
  const h = harness();
  await h.c.gaveOutside("Theo", "bread", 9);
  await h.c.onDecision(decision({ first: "me" }), "Theo", empty());
  assert.equal(theirTrade(h).state, "i_gave");
  assert.deepEqual(theirTrade(h).give, bread(5));
});

test("an earlier give is consumed by the first trade: a second trade with the partner is not credited by it", async () => {
  const h = harness();
  await h.c.gaveOutside("Theo", "bread", 5);
  await h.c.onDecision(decision({ first: "me" }), "Theo", empty());
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Theo", empty());
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  assert.equal(theirTrade(h).state, "agreed", "the same items are not credited twice");
});

test("a give while my trade is proposed is credited and the trade stays proposed; accepting it is gave at once (s1d, bug B)", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose", first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(theirTrade(h).state, "proposed");
  assert.equal(h.c.checkDecision(decision({ first: "me" }), "Theo", empty()), null, "the carry check counts the credited give as carried");
  await h.c.onDecision(decision({ first: "me" }), "Theo", empty());
  assert.equal(theirTrade(h).state, "i_gave");
  assert.deepEqual(h.handoffs, []);
});

test("a proposed trade that is declined drops its credit: the items were a gift for a later trade", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose", first: "me" }), "Theo", snapshot());
  await h.c.gaveOutside("Theo", "bread", 5);
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", snapshot());
  assert.match(h.c.checkDecision(decision({ first: "me" }), "Theo", empty()) ?? "", /carry 0 bread/u, "no credit left to count as carried");
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(h.c.leftToGive(theirTrade(h).id), bread(5));
});

test("two open trades with one partner: the oldest is credited first", async () => {
  const h = harness();
  const mk = (id: string, createdAt: number): Trade => ({ ...proposeTrade({ self: "Ayla", partner: "Theo", give: bread(5), get: ingots(5), first: "me", now: createdAt }), id });
  await h.book.update("Theo", (r) => withTrade(withTrade(r, mk("t-new", t0 + 10)), mk("t-old", t0)));
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.deepEqual(h.c.leftToGive("t-old"), [], "the oldest took it");
  assert.deepEqual(h.c.leftToGive("t-new"), bread(5));
});

test("an agreed trade whose side was given before is gave at once and done when their side arrives", async () => {
  const h = harness();
  await h.c.gaveOutside("Theo", "bread", 5);
  const before = empty();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  assert.equal(theirTrade(h).state, "i_gave");
  assert.deepEqual(h.handoffs, []);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(before, 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "done");
});

/** A trade with Theo run to `done`: they pay first, I give. Leaves the clock at its end. */
async function runToDone(h: Harness): Promise<Trade> {
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
  return theirTrade(h);
}
const tradesWithTheo = (h: Harness): number => h.book.get("Theo")!.trades.length;

test("sameDealTerms: the same items and counts in any order, the first-to-give ignored", () => {
  const two = [{ item: "bread", count: 2 }, { item: "oak_log", count: 1 }];
  const swapped = [{ item: "oak_log", count: 1 }, { item: "bread", count: 2 }];
  assert.equal(sameDealTerms({ give: two, get: ingots(1) }, { give: swapped, get: ingots(1) }), true);
  assert.equal(sameDealTerms({ give: two, get: ingots(1) }, { give: two, get: ingots(2) }), false);
  assert.equal(sameDealTerms({ give: bread(1), get: ingots(1) }, { give: ingots(1), get: bread(1) }), false, "the sides are not exchangeable");
});

test("F9: an accept of a partner outside the brain, 3 s after the same trade was done, makes no trade and gives nothing", async () => {
  const h = harness();
  await runToDone(h);
  const handoffsBefore = h.handoffs.length;
  h.state.now += 3_000;
  assert.equal(await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot()), null);
  assert.equal(tradesWithTheo(h), 1);
  assert.equal(h.handoffs.length, handoffsBefore, "no give taken");
  assert.ok(h.logs.some((l) => /a accept of Theo ignored, it repeats Ayla-Theo-\d+, done 3 s ago/u.test(l)), h.logs.join("\n"));
});

test("F9: a propose with the same terms just after done is ignored too", async () => {
  const h = harness();
  await runToDone(h);
  h.state.now += 1_000;
  assert.equal(await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot()), null);
  assert.equal(tradesWithTheo(h), 1);
  assert.ok(h.logs.some((l) => /a propose of Theo ignored, it repeats/u.test(l)));
});

test("F9: the same terms 2 min 1 s after done are a new trade", async () => {
  const h = harness();
  await runToDone(h);
  h.state.now += 2 * MIN + 1_000;
  assert.notEqual(await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot()), null);
  assert.equal(tradesWithTheo(h), 2);
});

test("F9: the same terms 2 min after done are still a repeat", async () => {
  const h = harness();
  await runToDone(h);
  h.state.now += 2 * MIN;
  assert.equal(await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot()), null);
});

test("F9: other terms just after done are a new deal said in words: agreed as before", async () => {
  const h = harness();
  await runToDone(h);
  h.state.now += 1_000;
  assert.notEqual(await h.c.onDecision(decision({ give: bread(3), first: "them" }), "Theo", snapshot()), null);
  assert.equal(tradesWithTheo(h), 2);
});

test("F9: a trade cancelled or broken with the same terms just before is no repeat", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot());
  await h.c.onDecision(decision({ action: "decline", give: [], get: [] }), "Theo", snapshot());
  assert.equal(theirTrade(h).state, "cancelled");
  h.state.now += 1_000;
  assert.notEqual(await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot()), null);
  assert.equal(tradesWithTheo(h), 2);
});

test("F9: a proposal while a trade is still open answers the old 'still open' line, not the repeat line", async () => {
  const h = harness();
  await runToDone(h);
  h.state.now += 1_000;
  await h.c.onDecision(decision({ give: bread(2), first: "them" }), "Theo", snapshot());
  h.logs.length = 0;
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot());
  assert.ok(h.logs.some((l) => /still open/u.test(l)));
  assert.ok(!h.logs.some((l) => /it repeats/u.test(l)));
});

test("F10: an accept from a partner who walked out of reach is refused; my proposal stays proposed and is cancelled 'no answer' by the timer", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot());
  const away = snapshot({ theo: { x: 100, y: 64, z: 0 } });
  assert.match(h.c.checkDecision(decision({ action: "accept" }), "Theo", away) ?? "", /Theo is too far away to trade with \(100 blocks away\)/u);
  assert.equal(theirTrade(h).state, "proposed");
  h.state.now += 3 * MIN;
  await h.c.tick(away, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.match(theirTrade(h).note, /no answer/u);
});

test("F10: the reach comes from the settings: a partner 50 blocks away passes with tradeReach 64, a decline passes at any distance", () => {
  const h = harness({ settings: { tradeReach: 64 } });
  const far = snapshot({ theo: { x: 50, y: 64, z: 0 } });
  assert.equal(h.c.checkDecision(decision({ action: "propose" }), "Theo", far), null);
  assert.match(harness().c.checkDecision(decision({ action: "propose" }), "Theo", far) ?? "", /too far away/u);
  assert.equal(harness().c.checkDecision(decision({ action: "decline", give: [], get: [] }), "Theo", far), null);
});

test("D1: a give the partner does not take twice ends broken by me, naming the items; the retake waits 30 s and the partner near", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "not_taken", "Theo did not take 5 bread");
  assert.equal(theirTrade(h).state, "agreed", "one try is not the end");
  h.state.now += 31_000;
  await h.c.tick(snapshot({ theo: { x: 100, y: 64, z: 0 } }), new Set(), signal);
  assert.equal(h.handoffs.length, 1, "30 s passed but the partner is far");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "30 s passed and the partner is near");
  await h.c.handoffEnded(id, "not_taken", "Theo did not take 5 bread");
  assert.equal(theirTrade(h).state, "broken");
  assert.equal(theirTrade(h).brokenBy, "me");
  assert.equal(theirTrade(h).note, "Theo did not take 5 bread (2 tries); I kept them");
  assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 1);
  h.state.now += 10 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "an ended trade is never retaken");
});

test("D1: after the first not_taken the retake waits 30 s even with the partner near", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "not_taken", "Theo did not take 5 bread");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "not at once");
});

test("D1: a dropped give (a stop) does not count toward the attempts", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  for (let i = 0; i < 3; i += 1) {
    h.c.handoffDropped(theirTrade(h).id);
    h.state.now += 31_000;
    await h.c.tick(s, new Set(), signal);
  }
  assert.equal(theirTrade(h).state, "agreed");
  assert.equal(h.handoffs.length, 4);
});

test("a payment tossed before the agreement is received at agreement and my give comes due (stage 3e)", async () => {
  const h = harness();
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 5_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  await h.c.onDecision(decision({ first: "them" }), "Theo", withIron(snapshot(), 5));
  assert.deepEqual(h.events.filter((e) => e.kind === "trade").map((e) => e.event), ["agreed", "received"]);
  assert.equal(theirTrade(h).state, "they_gave");
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(kinds(h), ["give"], "the give is handed over from the new end state");
});

test("stage 3e: a payment carried 80 s before the agreement with the partner 3 blocks away is received at agreement", async () => {
  const h = harness();
  const near = { theo: { x: 3, y: 64, z: 0 } } as const;
  h.c.heardLine("Theo", h.state.now, 3);
  await h.c.tick(snapshot(near), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(near), 5), new Set(), signal);
  for (let i = 0; i < 16; i += 1) {
    h.state.now += 5_000;
    await h.c.tick(withIron(snapshot(near), 5), new Set(), signal);
  }
  await h.c.onDecision(decision({ first: "them" }), "Theo", withIron(snapshot(near), 5));
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(theirTrade(h).received, ingots(5));
  await h.c.tick(withIron(snapshot(near), 5), new Set(), signal);
  assert.deepEqual(kinds(h), ["give"], "my give comes due and the payment is not credited twice");
});

const away = (inventory: BotSnapshot["inventory"] = snapshot().inventory) => snapshot({ theo: "absent", inventory });
const bagWith = (iron: number) => withIron(snapshot(), iron).inventory;

/** An agreed trade where Theo pays first, a collect started for it (he spoke, stands near, 5 s passed), and the ticks around it. */
async function collecting(h: Harness, get: ItemCount[] = ingots(5), inventory = snapshot().inventory): Promise<void> {
  await h.c.onDecision(decision({ first: "them", get }), "Theo", away(inventory));
  await h.c.tick(away(inventory), new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(snapshot({ inventory }), new Set(), signal);
  assert.deepEqual(kinds(h), ["collect"]);
}

const cobble = (count: number): ItemCount[] => [{ item: "cobblestone", count }];
const cobbleBag = (count: number): BotSnapshot["inventory"] => [...snapshot().inventory, ...(count > 0 ? [{ name: "cobblestone", count }] : [])];
/** An agreed trade where Theo pays 5 cobblestone first, seen by one tick with the partner near and `carried` in the bag. */
async function owedCobble(h: Harness, carried = 0): Promise<void> {
  await h.c.onDecision(decision({ first: "them", get: cobble(5) }), "Theo", snapshot({ inventory: cobbleBag(carried) }));
  await h.c.tick(snapshot({ inventory: cobbleBag(carried) }), new Set(), signal);
}

/** Ayla's open requests to Theo, in order. */
const askedOfTheo = (h: Harness): string[] => h.book.get("Theo")?.requests.map((q) => q.what) ?? [];
const askTheo = async (h: Harness, ...whats: string[]): Promise<void> => {
  await h.book.update("Theo", (r) => whats.reduce((kept, what) => openRequest(kept, what, t0, true), r));
};

test("a trade's payment, part of it, closes my request for those goods and no other (run 19: a later no cost the partner for goods handed over)", async () => {
  const h = harness();
  await owedCobble(h);
  await askTheo(h, "6 cobblestone", "help with my wall");
  await h.c.tick(snapshot({ inventory: cobbleBag(2) }), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, cobble(2));
  assert.deepEqual(askedOfTheo(h), ["help with my wall"]);
  assert.deepEqual(h.book.get("Theo")!.ledger.filter((entry) => entry.kind.startsWith("request")), []);
});

test("a later part of a trade pays what it brought, not again what an earlier part did", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them", get: [...cobble(2), { item: "apple", count: 1 }] }), "Theo", snapshot({ inventory: cobbleBag(0) }));
  await h.c.tick(snapshot({ inventory: cobbleBag(0) }), new Set(), signal);
  await h.c.tick(snapshot({ inventory: cobbleBag(2) }), new Set(), signal);
  await askTheo(h, "more cobblestone");
  await h.c.tick(snapshot({ inventory: [...cobbleBag(2), { name: "apple", count: 1 }] }), new Set(), signal);
  assert.equal(theirTrade(h).received.length, 2, h.logs.join("\n"));
  assert.deepEqual(askedOfTheo(h), ["more cobblestone"]);
});

test("goods picked up while a partner talked to me, with no trade, close my request for them", async () => {
  const h = harness();
  // Their line first: with nobody talking and nothing open, a tick keeps no bag to compare with.
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(onlyTheo(), new Set(), signal);
  await askTheo(h, "some cobblestone");
  await h.c.tick(onlyTheo([...snapshot().inventory, { name: "cobblestone", count: 2 }]), new Set(), signal);
  assert.ok(h.logs.some((line) => line.includes("kept for")), h.logs.join("\n"));
  assert.deepEqual(askedOfTheo(h), []);
});

test("my own doorway blocks dug and picked up are no payment; the partner's after them is", async () => {
  const h = harness();
  await owedCobble(h);
  h.c.dugBack(cobble(2), cobbleBag(0));
  await h.c.tick(snapshot({ inventory: cobbleBag(2) }), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, [], "the 2 in the bag are my doorway's");
  await h.c.tick(snapshot({ inventory: cobbleBag(5) }), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, cobble(3));
});

test("doorway drops never picked up take nothing from the partner's payment once the game has taken them away", async () => {
  const h = harness();
  await collecting(h, cobble(5));
  h.c.dugBack(cobble(2), cobbleBag(0));
  await h.c.handoffEnded(theirTrade(h).id, "failed", "[NO_ITEMS] nothing to pick up");
  h.state.now += 6 * 60_000;
  await h.c.tick(away(cobbleBag(0)), new Set(), signal);
  await h.c.tick(away(cobbleBag(5)), new Set(), signal);
  h.state.now += 5 * 60_000; // past the pay-back minutes: the bag is read
  await h.c.tick(away(cobbleBag(5)), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, cobble(5));
});

test("doorway blocks found back in the bag are no payment, those I put there after the agreement being already counted in it; the partner's unseen ones are paid", async () => {
  // Carried at the agreement, and in the bag when the collect has ended; the doorway holds 2 of mine.
  for (const [agreed, found, paid] of [[0, 2, []], [0, 5, cobble(3)], [2, 5, cobble(3)]] as const) {
    const h = harness();
    await collecting(h, cobble(5), cobbleBag(agreed));
    h.state.now += 31_000;
    await h.c.tick(away(cobbleBag(0)), new Set(), signal);
    h.c.dugBack(cobble(2), cobbleBag(0));
    await h.c.handoffEnded(theirTrade(h).id, "failed", "[NO_ITEMS] nothing to pick up");
    h.state.now += 1_000;
    await h.c.tick(away(cobbleBag(found)), new Set(), signal);
    assert.deepEqual(theirTrade(h).received, paid, `${agreed} carried at the agreement, ${found} at the end`);
  }
});

test("a drop is no payment while it can still lie, for a trade agreed after the dig too; one the bag held at the agreement, or older than the game keeps it, takes nothing", async () => {
  for (const [atAgreement, paid] of [[0, []], [2, cobble(2)]] as const) {
    const h = harness();
    h.c.dugBack(cobble(2), cobbleBag(0));
    await owedCobble(h, atAgreement);
    await h.c.tick(snapshot({ inventory: cobbleBag(atAgreement + 2) }), new Set(), signal);
    assert.deepEqual(theirTrade(h).received, paid, `${atAgreement} carried at the agreement`);
  }
  for (const [age, paid] of [[5 * 60_000 - 1, []], [5 * 60_000, cobble(2)]] as const) {
    const h = harness();
    await owedCobble(h);
    h.c.dugBack(cobble(2), cobbleBag(0));
    h.state.now += age;
    await h.c.tick(snapshot({ inventory: cobbleBag(2) }), new Set(), signal);
    assert.deepEqual(theirTrade(h).received, paid, `${age} ms after the dig`);
  }
});

/** The partner has walked off, the collect ends, and the next tick finds `iron` ingots in the bag. */
async function collectEndsWithBag(h: Harness, iron: number, yields: ReadonlySet<string> = new Set()): Promise<void> {
  h.state.now += 31_000; // the partner is no longer near, nor lately near
  await h.c.tick(away(), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "failed", "[NO_ITEMS] nothing to pick up");
  h.state.now += 1_000;
  await h.c.tick(away(bagWith(iron)), yields, signal);
}

test("a partner's line starts no collect while none of their goods lie within reach; once they lie, one collect takes them and no second runs", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them", get: ingots(5) }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(snapshot({ dropped: [] }), new Set(), signal);
  assert.deepEqual(kinds(h), [], "5 s after the line, nothing lies: no collect");
  h.state.now += 1_000;
  await h.c.tick(snapshot({ dropped: [{ name: "iron_ingot", count: 5, distance: 2 }] }), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ dropped: [{ name: "iron_ingot", count: 5, distance: 2 }] }), new Set(), signal);
  assert.deepEqual(kinds(h), ["collect"], "the goods lie: one collect, and none while it runs");
});

test("a collect queued for goods the partner paid since is ended done with nothing picked up: no pick-up is asked", async () => {
  const h = harness();
  await collecting(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5), "the 5 iron came in by the walk-over");
  const runtime = new FakeRuntime();
  const runner = new HandoffRunner({ trades: h.c, persona: testPersona(), log: () => {}, stockGiven: () => {} });
  const ended = await runner.run(h.handoffs[0]!, { runtime, body: new Body(runtime, () => undefined), signal });
  assert.deepEqual(ended, { outcome: "done", detail: "already received" });
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "pick_up_items"), []);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(kinds(h), ["collect", "give"], "the skipped collect frees the trade: my give is queued");
});

test("a collect queued for iron and bread, with the bread paid since, asks to pick up the iron only", async () => {
  const h = harness();
  await collecting(h, [...ingots(5), ...bread(1)]);
  await h.c.tick(snapshot({ inventory: [{ name: "bread", count: 11 }, { name: "oak_log", count: 10 }] }), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, bread(1), "the bread came in by the walk-over");
  const runtime = new FakeRuntime();
  const runner = new HandoffRunner({ trades: h.c, persona: testPersona(), log: () => {}, stockGiven: () => {} });
  await runner.run(h.handoffs[0]!, { runtime, body: new Body(runtime, () => undefined), signal });
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "pick_up_items").map((call) => call.input), [{ item: "iron_ingot", radius: 6 }]);
});

test("items walked over after the agreement are received when the collect finds nothing; my give is queued", async () => {
  const h = harness();
  await collecting(h);
  await collectEndsWithBag(h, 5);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  assert.deepEqual(kinds(h), ["collect", "give"], "the give runs from the new end state");
});

test("a tick credited part, then the collect ends with nothing more in the bag: no second credit", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them", get: ingots(16) }), "Theo", snapshot());
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 8), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(8));
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(withIron(snapshot(), 8), new Set(), signal);
  assert.deepEqual(kinds(h).filter((k) => k === "collect"), ["collect"]);
  await collectEndsWithBag(h, 8);
  assert.deepEqual(theirTrade(h).received, ingots(8), "the 8 in the bag were credited by the tick");
});

test("a tick credited 8 of 16, then 8 more walked over before the collect ended: paid once, 16 in all", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them", get: ingots(16) }), "Theo", snapshot());
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 8), new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(withIron(snapshot(), 8), new Set(), signal);
  await collectEndsWithBag(h, 16);
  assert.deepEqual(theirTrade(h).received, ingots(16));
});

test("a partner who tossed and walked off, no collect started: credited before the 'nobody gave' cancel", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("nothing arrived: the 'nobody gave' cancel still happens", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(away(), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
});

test("a collect before which the items already arrived is not started", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 30_000;
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 30_000; // the partner is no longer near, nor lately near
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  h.state.now += 6_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  assert.equal(kinds(h).includes("collect"), false);
});

test("the same item from my own step is not credited by the collect's end", async () => {
  const h = harness();
  await collecting(h);
  await collectEndsWithBag(h, 5, new Set(["iron_ingot"]));
  assert.deepEqual(theirTrade(h).received, []);
});

test("two trades owing the same item: the older is credited first, each only up to its own count", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  h.state.now += 1_000;
  await h.c.onDecision(decision({ first: "them" }), "Bruno", away());
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(away(bagWith(7)), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  const bruno = h.book.get("Bruno")!.trades.at(-1)!;
  assert.deepEqual(bruno.received, ingots(2));
});

test("first me: my give ran, their side arrives by walking over: received and done", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 6_000;
  await h.c.tick(snapshot(), new Set(), signal);
  await collectEndsWithBag(h, 5);
  assert.equal(theirTrade(h).state, "done");
});

test("a restart loses the baseline: a collect that ends credits nothing from an absent baseline", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away(bagWith(5)));
  const trade = theirTrade(h);
  // A fresh controller over the same book: the baseline map is memory only.
  const fresh = new TradeController({ self: "Ayla", persona: testPersona(), book: h.book, settings: { ...settings }, now: () => h.state.now, wallNow: () => h.state.now + h.state.wallOffset, takeHandoff: () => {}, journal: () => {}, log: () => {} });
  await fresh.tick(away(), new Set(), signal);
  await fresh.handoffEnded(trade.id, "failed", "nothing");
  await fresh.tick(away(bagWith(5)), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, []);
});

/** Only Bruno stands near, so a payment is his alone (the other players of `snapshot` stand at one distance, which keeps it for nobody). */
const onlyBruno = (inventory: BotSnapshot["inventory"] = snapshot().inventory): BotSnapshot => ({ ...snapshot({ inventory }), players: [{ username: "Bruno", position: { x: 2, y: 64, z: 0 } }] });
const onlyTheo = (inventory: BotSnapshot["inventory"] = snapshot().inventory): BotSnapshot => ({ ...snapshot({ inventory }), players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] });
const receivedIron = (h: Harness, who: string): number => h.book.get(who)!.trades.at(-1)!.received.reduce((n, r) => n + r.count, 0);
/** `onlyTheo` as `snapshot` is called. */
const onlyTheoWith = (over: { inventory?: BotSnapshot["inventory"] } = {}): BotSnapshot => onlyTheo(over.inventory);

test("a payment kept for another player is not also credited to my open trade", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", onlyBruno());
  await h.c.tick(onlyBruno(), new Set(), signal);
  h.c.heardLine("Bruno", h.state.now, 2);
  h.state.now += 1_000;
  await h.c.tick(onlyBruno(bagWith(5)), new Set(), signal);
  assert.ok(h.logs.some((l) => /kept for bruno/u.test(l)));
  h.state.now += 10 * MIN - 1_000;
  await h.c.tick(onlyBruno(bagWith(5)), new Set(), signal);
  await h.c.onDecision(decision({ first: "them" }), "Bruno", onlyBruno(bagWith(5)));
  assert.equal(receivedIron(h, "Theo") + receivedIron(h, "Bruno"), 5, "5 iron in the bag are paid once");
});

test("a payment kept for another player and claimed after my baseline does not hide my own unseen payment", async () => {
  const h = harness();
  h.c.heardLine("Bruno", h.state.now, 2);
  await h.c.tick(onlyBruno(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(onlyBruno(bagWith(5)), new Set(), signal);
  await h.c.onDecision(decision({ first: "them" }), "Theo", onlyBruno(bagWith(5)));
  await h.c.onDecision(decision({ first: "them" }), "Bruno", onlyBruno(bagWith(5)));
  assert.equal(receivedIron(h, "Bruno"), 5);
  for (const iron of [5, 10]) {
    h.state.now += 31_000; // Bruno is no longer lately near
    await h.c.tick(away(bagWith(iron)), new Set(), signal);
  }
  h.state.now += 10 * MIN;
  await h.c.tick(away(bagWith(10)), new Set(), signal);
  assert.equal(receivedIron(h, "Theo"), 5);
});

test("part of the payment found in the bag: the collect still starts for what is left", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 3_000;
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(away(bagWith(3)), new Set(), signal);
  h.state.now += 6_000;
  await h.c.tick(snapshot({ inventory: bagWith(3) }), new Set(), signal);
  assert.equal(receivedIron(h, "Theo"), 3);
  assert.deepEqual(kinds(h), ["collect"], "the 2 still owed are collected");
});

test("gains of a tick that had no baseline (after forgetSeen) are not a payment", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  h.c.forgetSeen();
  h.state.now += 1_000;
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
});

test("with no player talking the tick does not run", async () => {
  const h = harness();
  assert.equal(h.c.busy(), false);
  h.c.heardLine("Theo", h.state.now, 2);
  assert.equal(h.c.busy(), true);
  h.state.now += 10 * MIN + 1;
  assert.equal(h.c.busy(), false);
});

test("an open trade owed the item is credited first, the ledger gets only the rest", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 8), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
  await h.c.onDecision(decision({ first: "them", get: ingots(4) }), "Theo", withIron(snapshot(), 8));
  assert.deepEqual(theirTrade(h).received, ingots(3), "only the 3 left over are credited to the next trade");
});

test("S2: a payment tossed 8 min after the player's line is still claimed by a proposal accepted at 11 min", async () => {
  const h = harness();
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 8 * MIN;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 2 * MIN + 30_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 30_000;
  const proposal = proposeTrade({ self: "Ayla", partner: "Theo", give: bread(5), get: ingots(5), first: "them", now: h.state.now });
  await h.book.update("Theo", (r) => withTrade(r, proposal));
  await h.c.offerAccepted(proposal.id, "Theo");
  assert.deepEqual(theirTrade(h).received, ingots(5));
  assert.ok(h.events.some((e) => e.kind === "trade" && e.event === "received"));
});

test("a gain my own step yields is not recorded for a talking player", async () => {
  const h = harness();
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(["iron_ingot"]), signal);
  await h.c.onDecision(decision({ first: "them" }), "Theo", withIron(snapshot(), 5));
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(theirTrade(h).received, []);
});

test("a line from a speaker beyond opening distance, or at no known distance, opens no window", () => {
  const h = harness();
  h.c.heardLine("Theo", h.state.now, 17);
  assert.equal(h.c.busy(), false);
  h.c.heardLine("Theo", h.state.now, null);
  assert.equal(h.c.busy(), false);
  h.c.heardLine("Theo", h.state.now, 16);
  assert.equal(h.c.busy(), true);
});

test("onlyWatching: a window alone is true; an open trade makes it false", async () => {
  const h = harness();
  assert.equal(h.c.onlyWatching(), false);
  h.c.heardLine("Theo", h.state.now, 2);
  assert.equal(h.c.onlyWatching(), true);
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  assert.equal(h.c.busy(), true);
  assert.equal(h.c.onlyWatching(), false);
});

test("journal order: a full trade is proposed, agreed, gave, received, done", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose", first: "me" }), "Theo", s);
  await h.c.onDecision(decision({ action: "accept", first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave 5 bread");
  h.state.now += 1_000;
  await h.c.tick(s, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.deepEqual(h.events.filter((e) => e.kind === "trade").map((e) => e.event), ["proposed", "agreed", "gave", "received", "done"]);
});

test("newestTrade: on equal creation times the later trade in the book wins", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "accept", give: bread(2), first: "them" }), "Theo", s);
  await h.c.onDecision(decision({ action: "accept", give: bread(3), first: "them" }), "Bruno", s);
  const [first, second] = h.book.trades();
  assert.equal(first!.createdAt, second!.createdAt, "created in the same millisecond");
  assert.deepEqual(newestTrade(h.book.trades(), () => true)?.give, bread(3));
});

test("a give handed over keeps the note the trade already holds", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  const agreed = theirTrade(h);
  await h.book.update("Theo", (r) => withTrade(r, { ...agreed, note: "x" }));
  await h.c.handoffEnded(agreed.id, "done", "d");
  assert.equal(theirTrade(h).note, "x");
});

const withFinn = (position: Position): BotSnapshot => ({ ...snapshot(), players: [{ username: "Finn", position }] });

test("a partner named in another case than the world lists them: the retry give still comes due when they are near", async () => {
  const h = harness();
  const s = withFinn({ x: 2, y: 64, z: 0 });
  await h.c.onDecision(decision({ first: "me" }), "finn", s);
  await h.c.handoffEnded(h.book.get("finn")!.trades.at(-1)!.id, "failed", "cannot reach finn");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "the retake with the partner near");
});

test("a partner named in another case than the world lists them: the collect fallback still starts when they are near", async () => {
  const h = harness();
  const s = withFinn({ x: 2, y: 64, z: 0 });
  await h.c.onDecision(decision({ first: "them" }), "finn", s);
  await h.c.tick(s, new Set(), signal);
  h.c.heardLine("finn", h.state.now, 2);
  h.state.now += 5_000;
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(kinds(h), ["collect"]);
});

// W7 (rel-r2): a partner who pays my whole proposal has accepted it.
const propose = (h: Harness, over: Partial<TradeDecision> = {}, s: BotSnapshot = snapshot()) => h.c.onDecision(decision({ action: "propose", first: "them", ...over }), "Theo", s);
const baseline = async (h: Harness): Promise<void> => { h.c.heardLine("Theo", h.state.now, 2); await h.c.tick(snapshot(), new Set(), signal); h.state.now += 5_000; };

test("a partner who drops my whole get side agrees my proposal and I give (rel-r2)", async () => {
  const h = harness();
  await propose(h);
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(theirTrade(h).received, ingots(5));
  assert.deepEqual(h.events.filter((e) => e.kind === "trade").map((e) => e.event), ["proposed", "agreed", "received"]);
  assert.match(h.logs.join("\n"), /Theo paid my proposal .*: agreed/u);
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(kinds(h), ["give"], "my give is handed over from the new end state");
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
});

test("a partial payment keeps the proposal open; the rest completes it", async () => {
  const h = harness();
  await propose(h);
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 2), new Set(), signal);
  assert.equal(theirTrade(h).state, "proposed");
  h.state.now += 5_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("a payment after the proposal was cancelled agrees nothing", async () => {
  const h = harness();
  await propose(h);
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Theo", snapshot());
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.deepEqual(kinds(h), []);
});

test("gains from someone else do not agree the proposal", async () => {
  const h = harness();
  await propose(h);
  const bruno = (s: BotSnapshot): BotSnapshot => ({ ...s, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }, { username: "Bruno", position: { x: 2, y: 64, z: 0 } }] });
  h.c.heardLine("Bruno", h.state.now, 2);
  await h.c.tick(bruno(snapshot()), new Set(), signal);
  h.state.now += 5_000;
  await h.c.tick(bruno(withIron(snapshot(), 5)), new Set(), signal);
  assert.equal(theirTrade(h).state, "proposed");
  assert.match(h.logs.join("\n"), /kept for bruno/u, "the kept line names the player");
});

test("my own step's yield does not agree the proposal", async () => {
  const h = harness();
  await propose(h);
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(["iron_ingot"]), signal);
  assert.equal(theirTrade(h).state, "proposed");
});

test("a gift proposal (nothing asked back) is never paid", async () => {
  const h = harness();
  await propose(h, { get: [] });
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "proposed");
});

test("paid before my proposal was recorded: the proposal is agreed as it is posted", async () => {
  const h = harness();
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 20_000;
  await propose(h, {}, snapshot()); // the chat snapshot was taken before the drop; the last tick saw it
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("the payment is credited once however many ticks run after it (4 of 4, not 8)", async () => {
  const h = harness();
  await propose(h, { give: bread(5), get: [{ item: "iron_ingot", count: 4 }] });
  await baseline(h);
  for (let i = 0; i < 3; i += 1) {
    await h.c.tick(withIron(snapshot(), 4), new Set(), signal);
    h.state.now += 1_000;
  }
  assert.deepEqual(theirTrade(h).received, [{ item: "iron_ingot", count: 4 }]);
  assert.equal(h.events.filter((e) => e.kind === "trade" && e.event === "received").length, 1);
  assert.equal(h.book.get("Theo")!.trades.length, 1);
});

test("a proposal nobody paid is still cancelled as no answer", async () => {
  const h = harness();
  await propose(h);
  await baseline(h);
  h.state.now += 4 * MIN;
  await h.c.tick(snapshot(), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
});

/** The payment kept in the earlier ledger: the partner talked, a tick saw nothing, the next saw 5 iron (kept for Theo), 15 s pass while the model decides. */
const keptPaymentThenSlowDecision = async (h: Harness): Promise<BotSnapshot> => {
  const chatSnapshot = snapshot(); // taken when the line was read, before the drop
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 15_000;
  return chatSnapshot;
};

test("a spoken accept after a payment dropped while the model thought credits the kept payment (review 2026-10-29 S1)", async () => {
  const h = harness();
  const chatSnapshot = await keptPaymentThenSlowDecision(h);
  await h.c.onDecision(decision({ first: "them" }), "Theo", chatSnapshot);
  assert.deepEqual(theirTrade(h).received, ingots(5), "the 5 iron I carry now are claimed, not the 0 of the stale chat snapshot");
  assert.equal(theirTrade(h).state, "they_gave");
  for (let i = 0; i < 3; i += 1) { h.state.now += 2_000; await h.c.tick(withIron(snapshot(), 5), new Set(), signal); }
  assert.deepEqual(theirTrade(h).received, ingots(5), "credited once, not again by the ticks after");
  assert.deepEqual(kinds(h), ["give"], "my give is handed over from the new end state");
});

test("with no tick watching, a spoken accept claims against the chat snapshot", async () => {
  const h = harness();
  await keptPaymentThenSlowDecision(h);
  h.c.forgetSeen();
  await h.c.onDecision(decision({ first: "them" }), "Theo", withIron(snapshot(), 5));
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("a payment spent before the accept is not credited beyond what I carry now", async () => {
  const h = harness();
  const chatSnapshot = await keptPaymentThenSlowDecision(h);
  await h.c.tick(withIron(snapshot(), 2), new Set(), signal); // 3 of the 5 iron were spent since
  await h.c.onDecision(decision({ first: "them" }), "Theo", chatSnapshot);
  assert.deepEqual(theirTrade(h).received, ingots(2));
});

test("a board accept claims against the latest tick's inventory, not nothing", async () => {
  const h = harness();
  await keptPaymentThenSlowDecision(h);
  const proposal = proposeTrade({ self: "Ayla", partner: "Theo", give: bread(5), get: ingots(5), first: "them", now: h.state.now });
  await h.book.update("Theo", (r) => withTrade(r, proposal));
  await h.c.offerAccepted(proposal.id, "Theo");
  assert.deepEqual(theirTrade(h).received, ingots(5));
});

test("a tick that failed before it started, then a spoken accept: the payment is credited once and the ledger keeps nothing for Theo", async () => {
  const h = harness();
  const chatSnapshot = await keptPaymentThenSlowDecision(h);
  h.c.forgetSeen(); // the tick failed before it started: no baseline
  await h.c.onDecision(decision({ first: "them" }), "Theo", chatSnapshot);
  assert.deepEqual(theirTrade(h).received, [], "the stale chat snapshot had no iron to claim");
  h.state.now += 2_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5), "the next tick credits the payment as a gain");
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
  h.state.now += 3 * MIN;
  await propose(h, { give: bread(4) }, withIron(snapshot(), 5));
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "proposed", "the payment already credited to the first trade does not pay the next proposal");
});

const scoredRows = (h: Harness) => h.events.filter((e) => e.kind === "relation" && e.event === "scored");
const nudgeOf = (value: number, why: string) => [{ name: "Theo", nudge: { value, why }, has: [], needs: [] }];

test("a gist journals one score row per nudge that scored, and none for has/needs only or a nudge that scores nothing, though the record holds an older row", async () => {
  const h = harness();
  await h.c.onConversationEnded(nudgeOf(-6, "he was rude"));
  assert.deepEqual(scoredRows(h).map((e) => e.kind === "relation" && e.event === "scored" ? [e.scoreKind, e.delta, e.why] : null), [["nudge", -6, "he was rude"]]);
  await h.c.onConversationEnded([{ name: "Theo", nudge: null, has: ["iron_ingot"], needs: ["bread"] }]);
  assert.equal(scoredRows(h).length, 1, "has/needs only: no new row");
  assert.deepEqual(h.book.get("Theo")!.saidHas.map((x) => x.item), ["iron_ingot"]);
  const before = h.book.get("Theo")!.ledger;
  await h.c.onConversationEnded(nudgeOf(Number.NaN, "not a number"));
  assert.equal(scoredRows(h).length, 1, "a nudge that scores nothing: the older row is not journaled again");
  assert.deepEqual(h.book.get("Theo")!.ledger, before);
  await h.c.onConversationEnded(nudgeOf(4, "he helped"));
  assert.equal(scoredRows(h).length, 2, "the next nudge adds exactly one");
});

test("a proposal whose spoken line gives another number than the terms logs the difference, and is posted as proposed", async () => {
  const h = harness();
  const id = await h.c.onDecision(decision({ action: "propose", give: bread(1), get: ingots(18) }), "Theo", snapshot(), { heardAt: t0, say: "Theo, 16 bread for 18 iron ingots?" });
  assert.notEqual(id, null);
  assert.ok(h.logs.includes("trade: terms differ from the words: bread 1 in terms, 16 in the line"), h.logs.join("\n"));
  h.logs.length = 0;
  await h.c.onDecision(decision({ action: "propose", give: bread(2), get: ingots(18) }), "Theo", snapshot(), { heardAt: t0, say: "Theo, 2 bread for 18 iron ingots?" });
  assert.ok(!h.logs.some((line) => line.includes("differ from the words")));
});

test("owed lists my side not yet given of agreed trades only, and what a partial give left", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  assert.deepEqual(h.c.owed(), [], "a proposal holds nothing back");
  await h.c.onDecision(decision({ action: "accept" }), "Theo", s);
  const id = theirTrade(h).id;
  assert.deepEqual(h.c.owed(), [{ item: "bread", count: 5, partner: "Theo", tradeId: id }]);
  await h.c.tookInHandoff(id, [{ item: "bread", count: 2 }]);
  assert.deepEqual(h.c.owed(), [{ item: "bread", count: 3, partner: "Theo", tradeId: id }]);
  await h.c.handoffEnded(id, "items_gone", "I no longer carry 3 bread; getting it back failed: nothing found");
  assert.deepEqual(h.c.owed(), [], "a broken trade owes nothing");
});

test("payBackLeftMs counts down the trade's pay-back clock, never below zero, and is zero for a trade that is not open", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "me" }), "Theo", snapshot());
  const id = theirTrade(h).id;
  assert.equal(h.c.payBackLeftMs(id), 10 * MIN);
  h.state.now += 4 * MIN;
  assert.equal(h.c.payBackLeftMs(id), 6 * MIN);
  h.state.now += 20 * MIN;
  assert.equal(h.c.payBackLeftMs(id), 0);
  assert.equal(h.c.payBackLeftMs("nope"), 0);
});

test("payBackLeftMs of a trade they paid counts from when my give was taken, a retake included", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  const id = theirTrade(h).id;
  h.state.now += 4 * MIN;
  await h.c.tick(snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(kinds(h), ["give"], "their payment came: my give is taken");
  h.state.now += 3 * MIN;
  assert.equal(h.c.payBackLeftMs(id), 7 * MIN, "from the give's take, not from the agreement");
});

/** Task 3: a bot that paid first waits for the partner's side. */
async function gaveFirst(h: Harness, s: BotSnapshot): Promise<string> {
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "done", "gave");
  return id;
}

test("T3: after my give is done the next tick takes one wait for their side, and their payment ends the trade done", async () => {
  const h = harness();
  const s = snapshot();
  const id = await gaveFirst(h, s);
  assert.equal(theirTrade(h).state, "i_gave");
  await h.c.tick(s, new Set(), signal);
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.awaits, [{ kind: "await", tradeId: id, partner: "Theo" }], "one wait, taken once");
  assert.equal(h.c.awaits(id), true);
  h.state.now += 1_000;
  await h.c.tick(withIron(s, 5), new Set(), signal);
  assert.equal(theirTrade(h).state, "done");
  assert.equal(h.c.awaits(id), false);
});

test("T3: a wait that ended failed on its bound is not taken again, and the trade breaks at the pay-back time", async () => {
  const h = harness();
  const s = snapshot();
  const id = await gaveFirst(h, s);
  await h.c.tick(s, new Set(), signal);
  h.c.awaitEnded(id, "failed");
  h.state.now += 11 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 1, "no second wait");
  assert.deepEqual([theirTrade(h).state, theirTrade(h).brokenBy], ["broken", "them"]);
  assert.equal(h.c.awaits(id), false);
});

test("T3: a dropped wait of a giver-first trade is taken again after 30 s", async () => {
  const h = harness();
  const s = snapshot();
  const id = await gaveFirst(h, s);
  await h.c.tick(s, new Set(), signal);
  h.c.reconcileHandoffs(new Set());
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.awaits.length, 2);
  assert.equal(h.c.awaits(id), true);
});

test("T3: the pay-back time left of a giver-first trade runs from my give, not from the agreement", async () => {
  const h = harness();
  const s = snapshot();
  h.state.now += 0;
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  h.state.now += 4 * MIN;
  await h.c.handoffEnded(id, "done", "gave");
  h.state.now += 1 * MIN;
  assert.equal(h.c.payBackLeftMs(id), 10 * MIN - 1 * MIN);
});

test("T3: both sides waiting: the bag read at the end of my wait credits what I carry unseen, then my give comes due", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", away());
  await h.c.tick(away(), new Set(), signal);
  const id = theirTrade(h).id;
  h.state.now += 31_000; // Theo is no longer near, nor lately near: his toss landed unseen
  await h.c.tick(away(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  assert.equal(theirTrade(h).state, "agreed", "not credited by the gains");
  h.c.awaitEnded(id, "failed");
  h.state.now += 1_000;
  await h.c.tick(away(bagWith(5)), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave", "the wait's end reads the bag");
  assert.deepEqual(kinds(h), ["give"]);
});

/** Task 4: the bot's own gains are not a partner's payment. */
test("T4: gains made while a step or hand-off runs near a talking player are not kept for them", async () => {
  const h = harness();
  h.c.heardLine("Bruno", h.state.now, 2);
  await h.c.tick(onlyBruno(), new Set(), signal);
  h.state.now += 1_000;
  const dug = onlyBruno([...snapshot().inventory, { name: "cobblestone", count: 8 }, { name: "dirt", count: 3 }]);
  await h.c.tick(dug, new Set(), signal, true);
  assert.ok(!h.logs.some((l) => /kept for/u.test(l)), h.logs.join("\n"));
});

test("T4: an item my agreed trade is owed is still credited to the partner while my own work runs", async () => {
  const h = harness();
  await h.c.onDecision(decision({ first: "them" }), "Theo", onlyTheo());
  await h.c.tick(onlyTheo(), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(onlyTheo(bagWith(5)), new Set(), signal, true);
  assert.equal(receivedIron(h, "Theo"), 5);
});

test("T4: an item my open proposal asks for is still kept for the partner while my own work runs", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose", first: "them" }), "Theo", onlyTheo());
  await h.c.tick(onlyTheo(), new Set(), signal, true);
  h.c.heardLine("Theo", h.state.now, 2);
  h.state.now += 1_000;
  await h.c.tick(onlyTheo(bagWith(5)), new Set(), signal, true);
  assert.ok(h.logs.some((l) => /kept for theo|paid my proposal/u.test(l)), h.logs.join("\n"));
});

test("T4: a late payment of a trade broken by them is credited while my own work runs", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  await h.c.tick(s, new Set(), signal);
  h.state.now += 11 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(h).state, "broken");
  h.state.now += MIN;
  await h.c.tick(withIron(s, 5), new Set(), signal, true);
  assert.equal(theirTrade(h).state, "done");
});

test("T3: a partner who paid part before my give is still waited for, for the rest", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  await h.c.tick(withIron(s, 3), new Set(), signal);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "done", "gave");
  assert.equal(theirTrade(h).state, "i_gave");
  await h.c.tick(withIron(s, 3), new Set(), signal);
  assert.equal(h.awaits.length, 1);
  assert.equal(h.c.awaits(id), true, "2 of 5 are still owed");
});

// Task 3b (plan 2026-12-24-wild-trade): a bot of the other-agents list in view is traded with at any distance; a player and an
// unseen agent keep the reach. The one switch is `anyDistance` (the relations' rule: an agent, unless the chat is localized).
const boardPeer: BoardPeer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, askAnswered: async () => {}, ownChest: async () => null, leftInChest: async () => {} };
const at = (x: number): Position => ({ x, y: 64, z: 0 });

/** Theo as a bot of this brain on the board, with his offer to me: his iron for my bread; `first` is the order of his offer. */
function theoOnBoard(first: "me" | "them" = "them"): TradeBoard {
  const board = new TradeBoard();
  board.join("Theo", boardPeer);
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: ingots(5), get: bread(5), first, postedAt: 1 });
  return board;
}

/** Theo is a bot of the other-agents list: reached at any distance while he is in view. */
const theoHarness = (first: "me" | "them" = "them"): Harness => harness({ board: theoOnBoard(first), anyDistance: (name) => name === "Theo" });

test("3b an agent of the other-agents list unseen is refused as out of sight; a player seen at 100 is refused with the distance", () => {
  assert.match(theoHarness().c.checkDecision(decision({ action: "accept" }), "Theo", snapshot({ theo: "absent" })) ?? "", /too far away to trade with \(out of sight\)/u);
  assert.match(harness().c.checkDecision(decision({ action: "accept" }), "Theo", snapshot({ theo: at(100) })) ?? "", /too far away to trade with \(100 blocks away\)/u);
});

test("3b next action: an agreed trade whose partner left view fails its give once, and is retried only with the partner near", async () => {
  const h = theoHarness();
  const seen = snapshot({ theo: at(100) });
  const gone = snapshot({ theo: "absent" });
  assert.equal(h.c.checkDecision(decision(), "Theo", seen), null, "the agreement is reachable: the check passes at 100 blocks");
  assert.notEqual(await h.c.onDecision(decision(), "Theo", seen), null, h.logs.join("\n"));
  await h.c.tick(gone, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "my give goes out at once: I go first, with Theo out of view");
  await h.c.handoffEnded(h.handoffs[0]!.tradeId, "failed", "Theo is out of reach");
  await h.c.tick(gone, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "not retried while Theo is away");
  await h.c.tick(snapshot({ theo: at(2) }), new Set(), signal);
  assert.equal(h.handoffs.length, 2, "retried once Theo is near");
  assert.equal(h.handoffs[1]?.kind, "give");
});

test("3b next action: an agreed trade whose give failed and whose partner stayed away is closed at pay-back, with no hand-off left", async () => {
  const h = theoHarness();
  const seen = snapshot({ theo: at(100) });
  const gone = snapshot({ theo: "absent" });
  assert.equal(h.c.checkDecision(decision(), "Theo", seen), null, "the agreement is reachable: the check passes at 100 blocks");
  await h.c.onDecision(decision(), "Theo", seen);
  await h.c.tick(gone, new Set(), signal);
  const tradeId = h.handoffs[0]!.tradeId;
  await h.c.handoffEnded(tradeId, "failed", "Theo is out of reach");
  h.state.now += 11 * MIN;
  h.state.wallOffset += 11 * MIN;
  await h.c.tick(gone, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  const [gives, waits] = [h.handoffs.length, h.awaits.length];
  await h.c.tick(snapshot({ theo: at(2) }), new Set(), signal);
  assert.equal(h.handoffs.length, gives, "no give for a closed trade");
  assert.equal(h.awaits.length, waits, "no wait for a closed trade");
  assert.equal(h.c.awaits(tradeId), false);
});

test("3b next action: the side that waits for a partner who left view closes the deal at pay-back and ends its wait", async () => {
  const h = theoHarness("me");
  const seen = snapshot({ theo: at(100) });
  const gone = snapshot({ theo: "absent" });
  assert.equal(h.c.checkDecision(decision(), "Theo", seen), null, "the agreement is reachable: the check passes at 100 blocks");
  await h.c.onDecision(decision(), "Theo", seen);
  await h.c.tick(gone, new Set(), signal);
  assert.equal(h.awaits.length, 1, "I go second: I wait for Theo's payment");
  const tradeId = h.awaits[0]!.tradeId;
  assert.equal(h.c.awaits(tradeId), true);
  h.state.now += 11 * MIN;
  h.state.wallOffset += 11 * MIN;
  await h.c.tick(gone, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(h.c.awaits(tradeId), false);
  assert.notEqual(h.c.awaitOver(tradeId), null);
});

// Task 9 (plan 2026-12-24-wild-trade): what the controller keeps of a walk to the waiting partner.

/** An agreed trade with Theo of the board, I give second (`them`) or first (`me`); Theo's end messages are kept in `told`. */
async function agreedWithTheo(first: "me" | "them") {
  const board = new TradeBoard();
  const told: string[] = [];
  board.join("Theo", { ...boardPeer, partnerEnded: async (_id, _by, why) => void told.push(why) });
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: ingots(5), get: bread(5), first: first === "me" ? "them" : "me", postedAt: 1 });
  const h = harness({ board, anyDistance: () => true });
  await h.c.onDecision(decision({ first }), "Theo", snapshot({ theo: null }));
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  return { h, board, told, id: theirTrade(h).id };
}
/** The wall time is `now` plus an offset, so moving `now` moves both clocks together. */
const pass = (h: Harness, ms: number): void => { h.state.now += ms; };
const idleLine = (h: Harness): boolean => /Nobody has given yet/u.test(h.c.block(["Theo"], []));

test("T9: a waiter told the giver is on its way has the pay-back time and no 'nobody has given yet' line", async () => {
  const { h, board, id } = await agreedWithTheo("them");
  assert.equal(h.c.comingLeftMs(id), null);
  pass(h, 4 * MIN);
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(idleLine(h), true, "nobody on the way: the line is there");
  board.onMyWay(id, "Theo", "Ayla");
  await h.c.settled();
  assert.equal(idleLine(h), false);
  assert.equal(h.c.comingLeftMs(id), 6 * MIN);
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(idleLine(h), false, "a later tick does not bring it back");
});

test("T9: a wait that ended is taken again when the giver says it comes; one on the stack is not taken twice", async () => {
  const { h, board, id } = await agreedWithTheo("them");
  assert.equal(h.awaits.length, 1);
  board.onMyWay(id, "Theo", "Ayla");
  await h.c.settled();
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(h.awaits.length, 1, "still on the stack");
  h.c.awaitEnded(id, "failed");
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(h.awaits.length, 1, "a wait that ended is not taken again by itself");
  board.onMyWay(id, "Theo", "Ayla");
  await h.c.settled();
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(h.awaits.length, 2);
});

test("T9: the spot a partner told is where the walk goes; another bot's word and a trade not mine are ignored", async () => {
  const { h, board, id } = await agreedWithTheo("me");
  assert.equal(h.c.waitSpot(id), null);
  await h.c.waitsAt(id, "Bruno", at(99));
  await h.c.onItsWay(id, "Bruno");
  assert.equal(h.c.waitSpot(id), null);
  assert.equal(h.c.comingLeftMs(id), null);
  await h.c.waitsAt("no-such-trade", "Theo", at(99));
  board.waitsAt(id, "Theo", "Ayla", at(150));
  await h.c.settled();
  assert.deepEqual(h.c.waitSpot(id), at(150));
  assert.equal(h.c.waitSpot("no-such-trade"), null);
});

test("T9: nobody there after I was paid: the trade stays, no try is counted, and the give waits to see them again", async () => {
  const { h, told, id } = await agreedWithTheo("them");
  await h.c.tick(snapshot({ theo: at(2) }), new Set(), signal);
  await h.c.tick(snapshot({ theo: at(2), inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "they_gave");
  assert.equal(h.handoffs.length, 1);
  const paid = [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }];
  await h.c.waitsAt(id, "Theo", at(300));
  await h.c.handoffEnded(id, "failed", "could not walk to where Theo said they are (300 0)");
  for (let turn = 0; turn < 3; turn += 1) await h.c.handoffEnded(id, "not_there", "Theo is not where they said (300 0)");
  assert.equal(theirTrade(h).state, "they_gave", "not cancelled, not broken after three times");
  pass(h, MIN);
  await h.c.tick(snapshot({ theo: null, inventory: paid }), new Set(), signal);
  assert.equal(h.handoffs.length, 1, "no walk to the place found empty, though an earlier walk there had failed");
  assert.match(h.c.block(["Theo"], []), /it is tried again once you see Theo\)/u, "no distance is promised: a walking give is tried as soon as they are seen");
  await h.c.tick(snapshot({ theo: at(40), inventory: paid }), new Set(), signal);
  assert.equal(h.handoffs.length, 2, "taken again once seen, farther than the opening distance");
  assert.deepEqual(told, []);
});

test("T9 B3: a spot told after the miss in another block makes the give due again after the retake wait; the same block does not", async () => {
  for (const outcome of ["not_there", "busy"] as const) {
    const { h, id } = await agreedWithTheo("them");
    const paid = [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }];
    await h.c.tick(snapshot({ theo: at(2) }), new Set(), signal);
    await h.c.tick(snapshot({ theo: at(2), inventory: paid }), new Set(), signal);
    await h.c.waitsAt(id, "Theo", at(300));
    await h.c.handoffEnded(id, outcome, "Theo is not where they said (300 0)");
    const tick = () => h.c.tick(snapshot({ theo: null, inventory: paid }), new Set(), signal);
    await h.c.waitsAt(id, "Theo", { x: 300.5, y: 64, z: 0 });
    pass(h, MIN);
    await tick();
    assert.equal(h.handoffs.length, 1, `${outcome}: the same block found empty is not walked to again`);
    await h.c.handoffEnded(id, outcome, "Theo is not where they said (300 0)");
    await h.c.waitsAt(id, "Theo", at(350));
    pass(h, 29_000);
    await tick();
    assert.equal(h.handoffs.length, 1, `${outcome}: not before the retake wait`);
    pass(h, 1_000);
    await tick();
    assert.equal(h.handoffs.length, 2, `${outcome}: walked to the new spot`);
  }
});

test("T9: nobody there after part of my side was taken: the trade stays", async () => {
  const { h, told, id } = await agreedWithTheo("me");
  await h.c.tookInHandoff(id, [{ item: "bread", count: 2 }]);
  await h.c.handoffEnded(id, "not_there", "Theo is not where they said (300 0)");
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(told, []);
});

test("T9 next action: at the pay-back time no hand-off is left on a waiter whose giver never arrived, and its walk signal is aborted", async () => {
  const { h, board, id } = await agreedWithTheo("them");
  board.onMyWay(id, "Theo", "Ayla");
  await h.c.settled();
  const closed = h.c.closing(id);
  assert.equal(closed.aborted, false);
  pass(h, 11 * MIN);
  await h.c.tick(snapshot({ theo: null }), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(closed.aborted, true);
  assert.equal(h.c.closing(id).aborted, true, "asked after the end too");
  assert.equal(h.c.awaits(id), false);
  assert.equal(h.c.comingLeftMs(id), null);
  const gives = h.handoffs.length;
  await h.c.tick(snapshot({ theo: at(2) }), new Set(), signal);
  assert.equal(h.handoffs.length, gives);
});

// B1 (plan 2026-11-01-trading-tickets-2-6): a board accept with no baseline is claimed at the next tick.
const boardProposal = async (h: Harness, partner = "Theo", first: "me" | "them" = "them"): Promise<Trade> => {
  const proposal = proposeTrade({ self: "Ayla", partner, give: bread(5), get: ingots(5), first, now: h.state.now });
  await h.book.update(partner, (r) => withTrade(r, proposal));
  return proposal;
};

/** The re-review's proof: a payment kept for Theo, a tick that failed (no baseline), then the board accept. */
async function boardAcceptAfterFailedTick(h: Harness): Promise<Trade> {
  await baseline(h);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 15_000;
  h.c.forgetSeen();
  const proposal = await boardProposal(h);
  await h.c.offerAccepted(proposal.id, "Theo");
  return proposal;
}

test("B1: a board accept with no baseline waits for the next tick, which credits the kept payment and hands my give over", async () => {
  const h = harness();
  await boardAcceptAfterFailedTick(h);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(theirTrade(h).received, [], "nothing to claim against yet");
  assert.deepEqual(h.handoffs, []);
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5));
  assert.equal(theirTrade(h).state, "they_gave");
  assert.deepEqual(kinds(h), ["give"], "my give is handed over from the new end state");
  for (let i = 0; i < 3; i += 1) { h.state.now += 2_000; await h.c.tick(withIron(snapshot(), 5), new Set(), signal); }
  assert.deepEqual(theirTrade(h).received, ingots(5), "credited once, not again by the ticks after");
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).state, "done");
});

test("B1: a trade cancelled before the tick is not started", async () => {
  const h = harness();
  const proposal = await boardAcceptAfterFailedTick(h);
  await h.book.update("Theo", (r) => withTrade(r, cancelTrade(theirTrade(h), h.state.now, "changed my mind")));
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.equal(h.book.get("Theo")!.trades.find((t) => t.id === proposal.id)!.state, "cancelled");
  assert.deepEqual(h.handoffs, []);
  assert.deepEqual(theirTrade(h).received, []);
});

test("B1: two board accepts before one tick are both started, the oldest agreement first", async () => {
  const h = harness();
  const theo = await boardProposal(h, "Theo", "me");
  h.state.now += 1_000;
  const bruno = await boardProposal(h, "Bruno", "me");
  await h.c.offerAccepted(theo.id, "Theo");
  h.state.now += 1_000;
  await h.c.offerAccepted(bruno.id, "Bruno");
  assert.equal(h.handoffs.length, 0, "no baseline: both wait for the tick");
  await h.c.tick(snapshot(), new Set(), signal);
  assert.deepEqual(h.handoffs.map((x) => (x.kind === "give" ? x.partner : "")), ["Theo", "Bruno"]);
});

test("B1: a board accept while a tick has been watching starts at once, from that tick's bag", async () => {
  const h = harness();
  const proposal = await boardProposal(h, "Theo", "me"); // an open trade keeps the baseline of the tick
  await h.c.tick(snapshot(), new Set(), signal);
  await h.c.offerAccepted(proposal.id, "Theo");
  assert.deepEqual(kinds(h), ["give"], "no wait for the next tick: the controller's live baseline was read");
});

test("B1: a deferred start that throws keeps the accept: the next tick credits the payment", async () => {
  const h = harness();
  await boardAcceptAfterFailedTick(h);
  const update = h.book.update.bind(h.book);
  let failures = 1;
  h.book.update = async (...args: Parameters<typeof update>) => {
    if (failures > 0) { failures -= 1; throw new Error("book write failed"); }
    return update(...args);
  };
  await assert.rejects(h.c.tick(withIron(snapshot(), 5), new Set(), signal), /book write failed/u);
  assert.deepEqual(theirTrade(h).received, [], "the failed write credited nothing");
  h.state.now += 1_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  assert.deepEqual(theirTrade(h).received, ingots(5), "the retry runs against a fresh bag and finds the kept payment");
  assert.deepEqual(kinds(h), ["give"]);
});

test("B1: countedTicks is not raised by the tick after forgetSeen, raised by the one after", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot());
  assert.equal(h.c.countedTicks(), 0);
  await h.c.tick(snapshot(), new Set(), signal);
  assert.equal(h.c.countedTicks(), 1, "the decision's snapshot was the baseline");
  h.c.forgetSeen();
  await h.c.tick(snapshot(), new Set(), signal);
  assert.equal(h.c.countedTicks(), 1, "a tick with no baseline counts nothing");
  await h.c.tick(snapshot(), new Set(), signal);
  assert.equal(h.c.countedTicks(), 2);
});

test("D1b: a busy give counts no failure; it is retaken after 30 s, only with the partner near", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "busy", "[DROP_RECIPIENT_MOVING] Theo did not stand still");
  assert.equal(theirTrade(h).state, "agreed");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 1, "not at once");
  h.state.now += 31_000;
  await h.c.tick(snapshot({ theo: { x: 100, y: 64, z: 0 } }), new Set(), signal);
  assert.equal(h.handoffs.length, 1, "30 s passed but the partner is far: the giver keeps its own work");
  await h.c.tick(s, new Set(), signal);
  assert.equal(h.handoffs.length, 2, "30 s passed and the partner is near");
});

test("D1b: busy twice does not break the trade", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  for (let i = 0; i < 3; i += 1) {
    await h.c.handoffEnded(id, "busy", "[DROP_RECIPIENT_MOVING] Theo did not stand still");
    h.state.now += 31_000;
    await h.c.tick(s, new Set(), signal);
  }
  assert.equal(theirTrade(h).state, "agreed");
  assert.equal(h.handoffs.length, 4);
});

test("D1b: a busy give after one not_taken leaves the count at 1: the next not_taken still breaks", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "not_taken", "Theo did not take 5 bread");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  await h.c.handoffEnded(id, "busy", "[DROP_RECIPIENT_MOVING] Theo did not stand still");
  assert.equal(theirTrade(h).state, "agreed");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  await h.c.handoffEnded(id, "not_taken", "Theo did not take 5 bread");
  assert.equal(theirTrade(h).state, "broken", "1 not_taken + busy + 1 not_taken = 2 failures");
});

test("D1b: busy until the pay-back time ends: the trade settles as for a give never made", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "busy", "[DROP_RECIPIENT_MOVING] Theo did not stand still");
  h.state.now += 10 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled", "the pay-back clock ended it");
  assert.match(theirTrade(h).note, /nobody gave/u);
});

test("D1b: a give that is busy says it waits for the partner when they are far, and says nothing once it is given", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "me" }), "Theo", s);
  const id = theirTrade(h).id;
  const far = snapshot({ theo: { x: 100, y: 64, z: 0 } });
  await h.c.handoffEnded(id, "busy", "[DROP_RECIPIENT_MOVING] Theo did not stand still");
  h.state.now += 31_000;
  await h.c.tick(far, new Set(), signal);
  assert.equal(h.c.giveProgress(id)?.waits, "partner_away");
  await h.c.handoffEnded(id, "done", "gave 5 bread");
  assert.equal(h.c.giveProgress(id)?.waits, null, "the busy mark does not outlive the give");
});

/** Theo paid in full (first them), then my give broke: the trade ended with their payment in my bag. Returns its id. */
async function brokenWithPayment(h: Harness, over: Partial<TradeDecision> = {}, paid = 5): Promise<string> {
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them", ...over }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: paid }] }), new Set(), signal);
  const id = theirTrade(h).id;
  await h.c.handoffEnded(id, "items_gone", "I no longer carry 5 bread; getting it back failed: nothing found");
  return id;
}
const lineOf = (h: Harness): string => h.book.summaries(["Theo"])[0] ?? "";
const heldLine = /Theo handed over (\d+) iron_ingot for a trade that ended/u;
const tradeById = (h: Harness, id: string): Trade => h.book.trades().find((t) => t.id === id)!;

test("B1: a give that broke after their payment is told to the model as a payment held", async () => {
  const h = harness();
  await brokenWithPayment(h);
  assert.equal(theirTrade(h).state, "broken");
  assert.match(lineOf(h), /Theo handed over 5 iron_ingot for a trade that ended 0 min ago \(your give failed: I no longer carry 5 bread.*\); you handed over none of your 5 bread, and you have not given their 5 iron_ingot back\./u);
  assert.equal(h.c.block(["Theo"], []).includes("handed over 5 iron_ingot"), true, "the chat block carries it");
  assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 1, "facts and score are as before: display only");
});

test("B1: a part payment that ended 'they gave only' is shown as held; a trade I paid first and they did not is not", async () => {
  const h = harness();
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 3 }] }), new Set(), signal);
  h.state.now += 10 * MIN;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 3 }] }), new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.match(lineOf(h), /Theo handed over 3 iron_ingot for a trade that ended 0 min ago \(cancelled: they gave only 3 of 5 iron_ingot\)/u);
  const g = harness();
  const s = snapshot();
  await g.c.onDecision(decision({ first: "me" }), "Theo", s);
  await g.c.handoffEnded(theirTrade(g).id, "done", "gave 5 bread");
  g.state.now += 11 * MIN;
  await g.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(g).state, "broken");
  assert.doesNotMatch(lineOf(g), heldLine);
});

test("B1: my own cancel of a trade they paid on holds it", async () => {
  const h = harness();
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 2 }] }), new Set(), signal);
  await h.c.onDecision(decision({ action: "cancel", give: [], get: [] }), "Theo", before);
  assert.match(lineOf(h), /Theo handed over 2 iron_ingot .*\(cancelled: I cancelled\)/u);
});

test("B1: giving back less than held leaves the rest shown; more sends the extra to the earlier ledger", async () => {
  const h = harness();
  const id = await brokenWithPayment(h);
  await h.c.gaveOutside("Theo", "iron_ingot", 2);
  assert.deepEqual(tradeById(h, id).handedBack, [{ item: "iron_ingot", count: 2 }]);
  assert.match(lineOf(h), /Theo handed over 3 iron_ingot .*you have not given their 3 iron_ingot back\./u);
  assert.ok(h.logs.some((l) => l.includes(`2 iron_ingot given back to Theo for ${id}`)), h.logs.join("\n"));
  await h.c.gaveOutside("Theo", "iron_ingot", 5);
  assert.deepEqual(tradeById(h, id).handedBack, [{ item: "iron_ingot", count: 5 }]);
  assert.doesNotMatch(lineOf(h), heldLine);
  assert.ok(h.logs.some((l) => l.includes("2 iron_ingot given to Theo outside a hand-off matches no open trade")), "the extra 2 go to the ledger");
});

test("B1: two held trades with one partner are given back oldest first", async () => {
  const h = harness();
  const first = await brokenWithPayment(h);
  h.state.now += MIN;
  const second = await brokenWithPayment(h, {}, 4);
  await h.c.gaveOutside("Theo", "iron_ingot", 7);
  assert.deepEqual(tradeById(h, first).handedBack, [{ item: "iron_ingot", count: 5 }]);
  assert.deepEqual(tradeById(h, second).handedBack, [{ item: "iron_ingot", count: 2 }]);
  assert.match(lineOf(h), /Theo handed over 2 iron_ingot/u);
});

test("B1: a give stopped after part of it was taken says how much was handed over", async () => {
  const h = harness();
  const before = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", before);
  await h.c.tick(before, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...before.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  const id = theirTrade(h).id;
  await h.c.tookInHandoff(id, [{ item: "bread", count: 2 }]);
  await h.c.handoffEnded(id, "items_gone", "I no longer carry 3 bread");
  assert.deepEqual(tradeById(h, id).gaveSome, [{ item: "bread", count: 2 }]);
  assert.match(lineOf(h), /you handed over 2 bread of your 5 bread, and you have not given their 5 iron_ingot back/u);
});

test("B1: a toss taken after the trade ended counts as handed over, and a whole side closes the line", async () => {
  const h = harness();
  const id = await brokenWithPayment(h);
  await h.c.tookInHandoff(id, [{ item: "bread", count: 2 }]);
  assert.deepEqual(tradeById(h, id).gaveSome, [{ item: "bread", count: 2 }]);
  assert.equal(tradeById(h, id).gaveAt, null);
  await h.c.tookInHandoff(id, [{ item: "bread", count: 3 }]);
  assert.equal(tradeById(h, id).gaveAt, h.state.now, "the whole side is out: given, late");
  assert.doesNotMatch(lineOf(h), heldLine);
  assert.equal(tradeById(h, id).state, "broken", "the state does not change");
});

test("B1: a later give_item of my own side closes the line (paying late)", async () => {
  const h = harness();
  const id = await brokenWithPayment(h);
  await h.c.gaveOutside("Theo", "bread", 5);
  assert.equal(tradeById(h, id).gaveAt, h.state.now);
  assert.deepEqual(tradeById(h, id).gaveSome, [{ item: "bread", count: 5 }]);
  assert.doesNotMatch(lineOf(h), heldLine);
  assert.ok(h.logs.some((l) => l.includes(`5 bread given late to Theo for ${id}`)), h.logs.join("\n"));
});

test("B1: a held payment is in owed() for 60 min, then not; the held trade does not make the controller busy", async () => {
  const h = harness();
  const id = await brokenWithPayment(h);
  assert.deepEqual(h.c.owed(), [{ item: "iron_ingot", count: 5, partner: "Theo", tradeId: id, held: true }], "a held payment carries the flag: the words say held, not owed");
  assert.equal(h.c.busy(), false);
  h.state.now += 59 * MIN;
  assert.equal(h.c.owed().length, 1);
  h.state.now += 2 * MIN;
  assert.deepEqual(h.c.owed(), []);
  assert.doesNotMatch(lineOf(h), heldLine);
});

test("B1 next action: after the held payment is given back a new proposal to the partner passes the checks", async () => {
  const h = harness();
  await brokenWithPayment(h);
  const s = snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 5 }] });
  await h.c.gaveOutside("Theo", "iron_ingot", 5);
  assert.deepEqual(h.c.owed(), []);
  assert.equal(h.c.busy(), false);
  assert.equal(h.c.checkDecision(decision({ action: "propose" }), "Theo", s), null);
});

test("B1: a restart reads the held trade from its note and shows the same line", async () => {
  const h = harness();
  const id = await brokenWithPayment(h);
  await h.c.gaveOutside("Theo", "iron_ingot", 2);
  const note = relationNote(h.book.get("Theo")!).note;
  const again = harness();
  again.book.load([parseRelationNote(note)!]);
  assert.deepEqual(again.book.get("Theo")!.trades.find((t) => t.id === id)!.handedBack, [{ item: "iron_ingot", count: 2 }]);
  assert.match(again.book.summaries(["Theo"])[0] ?? "", /Theo handed over 3 iron_ingot/u);
});

test("B3: awaitOver says how a trade ended, gone, or null while it is open or paid", async () => {
  const h = harness();
  assert.equal(h.c.awaitOver("nope"), "gone");
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  const id = theirTrade(h).id;
  assert.equal(h.c.awaitOver(id), null, "open");
  await h.c.onDecision(decision({ action: "cancel" }), "Theo", s);
  assert.equal(h.c.awaitOver(id), "cancelled: I cancelled");
  const g = harness();
  await brokenWithPayment(g);
  assert.match(g.c.awaitOver(theirTrade(g).id) ?? "", /^broken: I no longer carry 5 bread/u);
  const d = harness();
  await d.c.onDecision(decision({ first: "me" }), "Theo", s);
  await d.c.gaveOutside("Theo", "bread", 5);
  await d.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(d.c.awaitOver(theirTrade(d).id), null, "done: they gave");
});

test("B1 review: a payment held for an ended trade is not promised to another partner, but may go back to the one it came from", async () => {
  const h = harness();
  await brokenWithPayment(h);
  const s = snapshot({ inventory: [{ name: "iron_ingot", count: 5 }, { name: "bread", count: 10 }] });
  const refused = h.c.checkDecision(decision({ action: "propose", give: ingots(5), get: bread(1) }), "Bruno", s) ?? "";
  assert.match(refused, /5 of them Theo handed over for a trade that ended, not given back/u);
  assert.doesNotMatch(refused, /promised/u, "a held payment is worded as held, not as a promise");
  assert.equal(h.c.checkDecision(decision({ action: "propose", give: ingots(5), get: bread(1) }), "Theo", s), null);
});

// The two clocks (monotonic-clock.ts header): `now` times the ledgers' windows, `wallNow` is what is written in the book.
const WALL = 1_700_000_000_000;

test("a trade's times are wall times: the agreement, the payment and the give are written on the wall clock, not the monotonic reading", async () => {
  const h = harness();
  h.state.wallOffset = WALL;
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  assert.equal(theirTrade(h).agreedAt, t0 + WALL);
  assert.equal(theirTrade(h).receivedAt, t0 + 1_000 + WALL, "credited at the wall time of the tick");
  h.state.now += 1_000;
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(theirTrade(h).gaveAt, t0 + 2_000 + WALL);
  assert.ok(new Date(theirTrade(h).endedAt ?? 0).getFullYear() >= 2023, "the end is a date of today, not of 1970");
});

test("a payment credited from the earlier ledger at agreement carries the wall time of the agreement", async () => {
  const h = harness();
  h.state.wallOffset = WALL;
  h.c.heardLine("Theo", h.state.now + WALL, 2);
  await h.c.tick(snapshot(), new Set(), signal);
  h.state.now += 5_000;
  await h.c.tick(withIron(snapshot(), 5), new Set(), signal);
  h.state.now += 1_000;
  await h.c.onDecision(decision({ first: "them" }), "Theo", withIron(snapshot(), 5));
  assert.equal(theirTrade(h).state, "they_gave");
  assert.equal(theirTrade(h).receivedAt, t0 + 6_000 + WALL);
});

test("the collect watch starts at the partner's line and fires 5 s of monotonic time later, whatever the wall clock did meanwhile", async () => {
  const h = harness();
  h.state.wallOffset = WALL;
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  await h.c.tick(s, new Set(), signal);
  h.state.now += 3_000;
  h.state.wallOffset -= 2_000; // the wall clock steps back after the agreement; the line is still after it on the wall clock
  h.c.heardLine("Theo", h.state.now + h.state.wallOffset, 2);
  h.state.now += 4_000;
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.handoffs, [], "4 s after the line");
  h.state.wallOffset -= 2_000;
  h.state.now += 1_000;
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(kinds(h), ["collect"], "5 s after the line on the monotonic clock");
});

test("the pay-back time left reads the stored wall times", async () => {
  const h = harness();
  h.state.wallOffset = WALL;
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot());
  h.state.now += 60_000;
  h.state.wallOffset -= 2_000;
  assert.equal(h.c.payBackLeftMs(theirTrade(h).id), 10 * MIN - 58_000, "58 s of wall time since the agreement");
});

// Plan 2026-11-07-gift-asked-for Task A: a gift the recipient asked for is agreed at once; a one-sided trade's `first` is its giver.
const gift = (over: Partial<TradeDecision> = {}): TradeDecision => decision({ action: "propose", give: bread(1), get: [], first: "me", ...over });
const asked = { heardAt: t0, asked: true };

test("A1: a gift asked for (the line taken as a request) is agreed at once and handed over", async () => {
  const h = harness();
  const id = await h.c.onDecision(gift(), "Theo", snapshot(), asked);
  assert.equal(id, theirTrade(h).id);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(kinds(h), ["give"]);
  const handoff = h.handoffs[0];
  assert.deepEqual(handoff?.kind === "give" ? handoff.items : null, bread(1));
  const events = h.events.filter((e): e is TradeEvent => e.kind === "trade" && e.tradeId === id).map((e) => e.event);
  assert.deepEqual(events, ["proposed", "agreed"]);
  assert.ok(h.logs.includes("trade: Theo asked for the gift: agreed"));
  await h.c.handoffEnded(id!, "done", "gave 1 bread");
  assert.equal(theirTrade(h).state, "done");
  assert.equal(h.book.get("Theo")!.facts.giftsGiven, 1);
  assert.deepEqual(scoredRows(h), [], "my own gift moves no score");
});

test("A3: a gift offered unasked stays a proposal; the recipient's next request repeating it agrees the same trade", async () => {
  const h = harness();
  const s = snapshot();
  const first = await h.c.onDecision(gift(), "Theo", s, { heardAt: t0 });
  assert.equal(theirTrade(h).state, "proposed");
  assert.deepEqual(h.handoffs, []);
  const second = await h.c.onDecision(gift(), "Theo", s, asked);
  assert.equal(second, first);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(kinds(h), ["give"]);
  assert.ok(h.logs.some((l) => l.includes("my proposal to Theo repeats")));
});

test("A4: a non-gift proposal on a line taken as a request stays a proposal", async () => {
  const h = harness();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", snapshot(), asked);
  assert.equal(theirTrade(h).state, "proposed");
  assert.deepEqual(h.handoffs, []);
});

test("A5: a gift asked with first: them is agreed with first: me and given", async () => {
  const h = harness();
  await h.c.onDecision(gift({ first: "them" }), "Theo", snapshot(), asked);
  assert.equal(theirTrade(h).first, "me");
  assert.deepEqual(kinds(h), ["give"]);
  assert.ok(h.logs.includes("trade: a gift has one giver: first set to me"));
});

test("A7b: an accept of a received gift with first: me has them give, and their goods are collected with no wait", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ give: [], get: bread(2), first: "me" }), "Theo", s);
  assert.equal(theirTrade(h).state, "agreed");
  assert.equal(theirTrade(h).first, "them");
  assert.deepEqual(h.handoffs, []);
  await h.c.tick(s, new Set(), signal);
  assert.deepEqual(h.awaits, []);
  assert.deepEqual(h.handoffs, [{ kind: "collect", tradeId: theirTrade(h).id, items: bread(2) }]);
});

test("A9: an asked gift replaces my open non-gift proposal and is agreed", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ action: "propose" }), "Theo", s);
  const [replaced] = h.book.get("Theo")!.trades;
  h.state.now += 1_000;
  await h.c.onDecision(gift(), "Theo", s, { heardAt: h.state.now, asked: true });
  const trades = h.book.get("Theo")!.trades;
  assert.equal(trades.find((t) => t.id === replaced!.id)?.state, "cancelled");
  assert.equal(trades.find((t) => t.id === replaced!.id)?.note, "replaced");
  assert.equal(theirTrade(h).state, "agreed");
  assert.notEqual(theirTrade(h).id, replaced!.id);
});

test("A10: an asked gift while an agreed trade with the speaker is open is dropped, the agreed trade stays", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision(), "Theo", s);
  const id = theirTrade(h).id;
  assert.equal(await h.c.onDecision(gift(), "Theo", s, asked), null);
  assert.ok(h.logs.some((l) => l.includes("a proposal to Theo ignored")));
  assert.equal(tradesWithTheo(h), 1);
  assert.equal(theirTrade(h).id, id);
});

test("A12: a gift asked again after the first was done is agreed again (the line was heard after the end)", async () => {
  const h = harness();
  const s = snapshot();
  const first = await h.c.onDecision(gift(), "Theo", s, asked);
  await h.c.handoffEnded(first!, "done", "gave 1 bread");
  h.state.now += 60_000;
  const second = await h.c.onDecision(gift(), "Theo", s, { heardAt: h.state.now, asked: true });
  assert.notEqual(second, null);
  assert.notEqual(second, first);
  assert.equal(theirTrade(h).state, "agreed");
  assert.deepEqual(kinds(h), ["give", "give"]);
  assert.ok(!h.logs.some((l) => l.includes("ignored, it repeats")));
});

test("A13: a reply to a line heard before the done trade ended is still ignored as a late repeat", async () => {
  const h = harness();
  const s = snapshot();
  const first = await h.c.onDecision(gift(), "Theo", s, asked);
  await h.c.handoffEnded(first!, "done", "gave 1 bread");
  const endedAt = theirTrade(h).endedAt!;
  assert.equal(await h.c.onDecision(gift(), "Theo", s, { heardAt: endedAt - 1_000, asked: true }), null);
  assert.ok(h.logs.some((l) => l.includes("ignored, it repeats")));
  h.logs.length = 0;
  assert.equal(await h.c.onDecision(gift(), "Theo", s), null, "no line time: ignored as before");
  assert.ok(h.logs.some((l) => l.includes("ignored, it repeats")));
  assert.equal(tradesWithTheo(h), 1);
});

test("A14: a gift whose give never ran (held below another order) is cancelled 'nobody gave' at payBackMinutes", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(gift(), "Theo", s, asked);
  assert.deepEqual(kinds(h), ["give"], "the agent took the give and holds it; it never ends");
  h.state.now += 10 * MIN;
  await h.c.tick(s, new Set(), signal);
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(theirTrade(h).note, "nobody gave");
});

// Task B (spec D3): a gift the recipient does not take, or walks away from, is no failure of mine.
type GiveEnd = "not_taken" | "failed";
const endGive = (h: Harness, id: string, outcome: GiveEnd) => h.c.handoffEnded(id, outcome, outcome === "not_taken" ? "Theo did not take 1 bread" : "Theo is out of reach");

/** An asked gift whose give ended `first`, then (30 s later, Theo near) `second`. */
async function giftGiveEnds(h: Harness, first: GiveEnd, second: GiveEnd, over: Partial<TradeDecision> = {}): Promise<string> {
  const s = snapshot();
  const id = (await h.c.onDecision(gift(over), "Theo", s, asked))!;
  await endGive(h, id, first);
  assert.equal(theirTrade(h).state, "agreed", "one try is not the end");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  await endGive(h, id, second);
  return id;
}

test("B1: a gift the partner does not take twice ends cancelled, not broken: no iFailedToPay, no score", async () => {
  const h = harness();
  await giftGiveEnds(h, "not_taken", "not_taken");
  assert.equal(theirTrade(h).state, "cancelled");
  assert.equal(theirTrade(h).note, "Theo did not take 1 bread (2 tries); I kept them");
  const facts = h.book.get("Theo")!.facts;
  assert.deepEqual([facts.iFailedToPay, facts.giftsGiven], [0, 0]);
  assert.ok(!h.events.some((e) => e.kind === "trade" && e.event === "broken"));
  assert.deepEqual(scoredRows(h), []);
  assert.equal(h.c.openWith("Theo"), undefined, "no open trade is left: the speaker's next order is taken (B3)");
});

test("B2: a gift whose items are gone still ends broken by me", async () => {
  const h = harness();
  const id = (await h.c.onDecision(gift(), "Theo", snapshot(), asked))!;
  await h.c.handoffEnded(id, "items_gone", "no bread");
  assert.equal(theirTrade(h).state, "broken");
  assert.equal(theirTrade(h).brokenBy, "me");
  assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 1);
});

test("B4/B5: a gift whose recipient walked off, or failed in either order with not taken, ends cancelled with no failure to pay", async () => {
  for (const [first, second] of [["failed", "failed"], ["not_taken", "failed"], ["failed", "not_taken"]] as const) {
    const h = harness();
    await giftGiveEnds(h, first, second);
    assert.equal(theirTrade(h).state, "cancelled", `${first} then ${second}`);
    assert.equal(h.book.get("Theo")!.facts.iFailedToPay, 0);
    if (second === "failed") assert.equal(theirTrade(h).note, "Theo is out of reach");
  }
});

/** A village board with a need of `count` iron_ingot that Ayla posted and Theo took (collaboration S2b, spec D5). */
function neededIron(count: number, taken = true): VillageBoard {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  board.join("Ayla", {});
  board.join("Theo", {});
  board.postNeed({ id: "n1", poster: "Ayla", items: ingots(count), activity: "mining", to: ["Theo"], bounds: { answerMs: MIN, startMs: MIN, quietMs: MIN } });
  board.whispered("n1", ["Theo"]);
  if (taken) board.takeNeed("n1", "Theo");
  return board;
}

/** One tick a second after the last, with the iron carried. */
async function ticked(h: Harness, iron: number, yields: ReadonlySet<string> = new Set(), ownWork = false, at = snapshot): Promise<void> {
  h.state.now += 1_000;
  await h.c.tick(at({ inventory: bagWith(iron) }), yields, signal, ownWork);
}

test("what reaches the poster's bag is a delivery only with the taker near now or a moment ago", async () => {
  const alone = (over: { inventory?: BotSnapshot["inventory"] } = {}) => snapshot({ ...over, theo: "absent" });
  const village = neededIron(3);
  const h = harness({ village });
  await ticked(h, 0, new Set(), false, alone);
  await ticked(h, 3, new Set(), true, alone); // a step with no declared yields picks iron up, the taker nowhere near
  assert.deepEqual(village.needOf("n1")?.received, []);
  await ticked(h, 3);
  await ticked(h, 6, new Set(), false, alone); // a toss picked up after the taker turned away
  assert.equal(village.needOf("n1"), null, "delivered");
});

test("a taken need keeps the poster's look busy, and what reaches its bag for it pays no trade: the rest above it does", async () => {
  const village = neededIron(3);
  const h = harness({ village });
  assert.equal(h.c.busy(), true, "a taken need is watched though no trade is open");
  assert.equal(h.c.onlyWatching(), false, "it is not the slow watch of a talk");
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot({ inventory: bagWith(0) }));
  await ticked(h, 0);
  // Theo owes iron for the trade too, so the need takes what comes only while its errand hands it over.
  village.progressNeed("n1", 3, true, "iron_ingot");
  await ticked(h, 5);
  assert.equal(village.needOf("n1"), null, "3 of 3 came: delivered");
  assert.equal(receivedIron(h, "Theo"), 2, "the 2 above the need are the trade's payment");
  assert.equal(h.c.busy(), true, "the trade is still open");
});

test("an untaken need is not watched: the whole gain is the trade's payment", async () => {
  const h = harness({ village: neededIron(3, false) });
  assert.equal(h.c.busy(), false);
  await h.c.onDecision(decision({ first: "them" }), "Theo", snapshot({ inventory: bagWith(0) }));
  await ticked(h, 0);
  await ticked(h, 4);
  assert.equal(receivedIron(h, "Theo"), 4);
});

test("a trade agreed just after the delivery is not paid by it", async () => {
  const village = neededIron(5);
  const h = harness({ village });
  h.c.heardLine("Theo", h.state.now, 2);
  await ticked(h, 0, new Set(), false, onlyTheoWith);
  await ticked(h, 5, new Set(), false, onlyTheoWith);
  await h.c.onDecision(decision({ first: "them" }), "Theo", onlyTheo(bagWith(5)));
  assert.equal(receivedIron(h, "Theo"), 0);
  assert.ok(!h.logs.some((line) => /kept for/u.test(line)), h.logs.join("\n"));
});

test("what the bot's own steps yield is no delivery, and a gain during its other work still is", async () => {
  const village = neededIron(5);
  const h = harness({ village });
  await ticked(h, 0);
  await ticked(h, 2, new Set(["iron_ingot"]), true);
  assert.deepEqual(village.needOf("n1")?.received, [], "its own step yields iron");
  await ticked(h, 3, new Set(["oak_log"]), true);
  assert.deepEqual(village.needOf("n1")?.received, ingots(1), "iron that came while it dug for logs");
});

// What the code does now, no spec decides it: the goods an own taking gives back go through the same crediting as a tick's gains, the need's receipts first.
test("iron that came while an own taking ran is no delivery while it runs; once the taking answers that it brought none, the next tick counts it for the posted need (the join of main's own takings and the collaboration track's need receipts)", async () => {
  const village = neededIron(5);
  const h = harness({ village });
  await ticked(h, 0);
  const answered = h.c.takingOut([{ item: "iron_ingot", count: Infinity }], bagWith(0));
  await ticked(h, 3, new Set(), true);
  assert.deepEqual(village.needOf("n1")?.received, [], "read as the taking's own while it runs");
  answered([], bagWith(3));
  await ticked(h, 3, new Set(), true);
  assert.deepEqual(village.needOf("n1")?.received, ingots(3));
});

/** Ayla needs 2 iron of Theo, and Theo agreed to pay her 21 iron first for 5 bread. */
async function neededAndTraded() {
  const village = neededIron(2);
  const h = harness({ village });
  await h.c.onDecision(decision({ first: "them", give: bread(5), get: ingots(21) }), "Theo", snapshot({ inventory: bagWith(0) }));
  await ticked(h, 0);
  return { village, h };
}

test("while a trade with the taker still owes the poster the item, what comes pays the trade, not the need", async () => {
  const { village, h } = await neededAndTraded();

  await ticked(h, 21);

  assert.deepEqual(theirTrade(h).received, ingots(21));
  assert.deepEqual(village.needOf("n1")?.received, []);
});

/** Theo's errand gives Ayla `count` iron for her need, and its step ends: the board holds what Theo reported. `during` runs before the give answers. */
async function errandGave(village: VillageBoard, count: number, during: () => Promise<void> = async () => {}): Promise<void> {
  const runtime = new FakeRuntime();
  runtime.snapshot = snapshot({ inventory: bagWith(count) });
  const help = { board: village, self: "Theo" } as unknown as HelpHost;
  const work = newWork({ text: "mine for Ayla", requester: null, purpose: "mining", needErrand: { needId: "n1", poster: "Ayla", items: ingots(2) } });
  const step = { skill: "give_item", player: "Ayla", item: "iron_ingot", count } as const;
  // A give that goes through reads nothing of the step's context.
  await errandStep({ help, options: { runtime }, relations: null }, work, step, {} as SkillContext, async () => {
    await during();
    return { status: "done", detail: "gave", taken: count };
  });
}

test("a look while the errand's give runs counts for the need what it hands over, not for the trade", async () => {
  const { village, h } = await neededAndTraded();

  await errandGave(village, 1, () => ticked(h, 1));

  assert.deepEqual([village.needOf("n1")?.received, theirTrade(h).received], [ingots(1), []]);
});

test("what the errand reported as taken stays the need's when the poster looks after the step ended, and the rest pays the trade", async () => {
  const { village, h } = await neededAndTraded();

  await errandGave(village, 1);
  await ticked(h, 1);
  assert.deepEqual([village.needOf("n1")?.received, theirTrade(h).received], [ingots(1), []]);
  await errandGave(village, 1);
  await ticked(h, 2);
  assert.deepEqual([village.needOf("n1"), theirTrade(h).received], [null, []], "both counted for the need, which is done");
  await ticked(h, 23);
  assert.deepEqual(theirTrade(h).received, ingots(21), "what Theo then pays is the trade's, and its side is whole");
});

test("only an open, agreed trade has a partner still owe an item: a proposal and an ended one do not", async () => {
  const { h } = await neededAndTraded();
  const agreed = theirTrade(h);
  const cases = [["agreed", agreed, true], ["proposed", { ...agreed, state: "proposed" as const }, false], ["cancelled", cancelTrade(agreed, h.state.now, "over"), false]] as const;
  for (const [what, trade, owes] of cases) assert.equal(stillOwesMe([trade], "theo", "iron_ingot"), owes, what);
});

test("the poster's count starts at the yes: 20 gained before it and 1 after is 1", async () => {
  const village = neededIron(64, false);
  const h = harness({ village });
  await h.c.onDecision(decision({ first: "them", give: bread(5), get: [{ item: "emerald", count: 1 }] }), "Theo", snapshot({ inventory: bagWith(0) }));
  await ticked(h, 0);
  await ticked(h, 20);
  village.takeNeed("n1", "Theo");
  await ticked(h, 20);
  await ticked(h, 21);
  assert.deepEqual(village.needOf("n1")?.received, ingots(1));
});

test("B6: a gift of two items, one taken, then not taken twice, ends cancelled with the taken part on the record", async () => {
  const h = harness();
  const s = snapshot({ inventory: [{ name: "bread", count: 10 }, { name: "apple", count: 3 }] });
  const id = (await h.c.onDecision(gift({ give: [...bread(1), { item: "apple", count: 1 }] }), "Theo", s, asked))!;
  await h.c.tookInHandoff(id, bread(1));
  await endGive(h, id, "not_taken");
  h.state.now += 31_000;
  await h.c.tick(s, new Set(), signal);
  await endGive(h, id, "not_taken");
  assert.equal(theirTrade(h).state, "cancelled");
  assert.deepEqual(theirTrade(h).gaveSome, bread(1));
});

// Plan 2026-12-25-vg1-talk T3: the goodbye line asks this, and the book keeps trades in the order they were made.
test("endedSince reads this partner's trade that ended last, not the one the book holds first", async () => {
  const h = harness();
  const done = (id: string, endedAt: number): Trade => ({
    ...agreeTrade(null, { self: "Ayla", partner: "Theo", give: bread(5), get: ingots(5), first: "me", now: endedAt - MIN }), id, state: "done", endedAt,
  });
  for (const trade of [done("Ayla-Theo-1", t0 - 20 * MIN), done("Ayla-Theo-2", t0 - MIN)]) await h.book.update("Theo", (r) => withTrade(r, trade));
  assert.equal(h.c.endedSince("Theo", t0 - 5 * MIN), true, "the newer end counts");
  assert.equal(h.c.endedSince("Zed", t0 - 5 * MIN), false, "Theo's trade is not Zed's");
});

/** Ayla's relations on `board`, Theo a bot of her brain that told it is at `told`. */
const aylaRelations = (board: TradeBoard, told: Position | null = null): AgentRelations => new AgentRelations({
  persona: testPersona({ username: "Ayla" }), mind: scriptedMind().mind, runtime: new FakeRuntime(), body: {} as Body, takeHandoff: () => {},
  isAgent: () => true, lacks: () => [], shortOfObjective: () => [], journal: () => {}, log: () => {}, board, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, told: () => told,
});

test("the offer line gives the players list's distance for a partner seen", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const board = new TradeBoard();
  board.post({ id: "offer-1", proposer: "Theo", partner: "Ayla", give: ingots(5), get: bread(5), first: "me", postedAt: Date.now() });
  const { block } = aylaRelations(board, at(300)).chatBlock("Theo", [], snapshot({ theo: { x: 7, y: 64, z: 10 } }));
  assert.match(block, /has offered you a trade .* Theo is 12 blocks away \(at 7 64 10\)\./u);
});

// Plan 2026-12-25-vg1-talk T16: the sentence about an ended trade missed its bar in the trial and went out again.
test("with no trade open, the chat block is the record alone: a trade just done adds nothing", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const relations = aylaRelations(new TradeBoard());
  const done: Trade = { ...agreeTrade(null, { self: "Ayla", partner: "Theo", give: bread(5), get: ingots(5), first: "me", now: Date.now() }), state: "done", gaveAt: Date.now(), received: ingots(5), endedAt: Date.now() };
  relations.load({ relations: [withTrade(newRelation("Theo", Date.now(), 0), done)], skipped: 0 });
  // The expected text is what this call gives on the branch before the sentence, letter for letter.
  assert.equal(relations.chatBlock("Theo", [], snapshot()).block, "Your relations:\nHow you feel about someone shows in how you talk to them and in what you do for them; how much is yours, from your traits.\nYou and Theo: 0, you have no strong feeling about Theo. 0 trades done, 0 kept late, 0 broken.");
});

// Plan 2026-12-25-vg1-talk T5: one place (where the partner is seen) and one printed measure (straight, as the players list).
/** Ayla agreed a trade with Theo, who told it is at `told`; the block over a snapshot that sees it at `seen`, `waited` later. */
async function agreedBlock(seen: Position | null, told: Position | null = at(300), o: { readonly first?: "me" | "them"; readonly waited?: number } = {}): Promise<string> {
  const h = harness({ told: () => told });
  await h.c.onDecision(decision({ first: o.first ?? "me" }), "Theo", snapshot({ theo: seen }));
  h.state.now += o.waited ?? 0;
  const now = snapshot({ theo: seen });
  await h.c.tick(now, new Set(), signal);
  return h.c.block(["Theo"], [], now);
}
const awayOf = (block: string): string[] => block.match(/Theo is \d+ blocks away \(at [^)]*\)/gu) ?? [];

test("an open trade gives the partner's seen place, not the place it told before", async () => {
  const block = await agreedBlock(at(40));
  assert.match(block, /^You and Theo.* Theo is 40 blocks away \(at 40 64 0\)\. You give first, so you would walk there: about 9 seconds each way\.$/mu);
  assert.deepEqual(awayOf(block), ["Theo is 40 blocks away (at 40 64 0)"]);
});

test("the distance is straight, from the told place only when unseen; none without a told place or within the hand-over distance", async () => {
  const rows: readonly (readonly [seen: Position | null, told: Position | null, said: string[]])[] = [
    [null, at(300), ["Theo is 300 blocks away (at 300 64 0)"]],
    [at(40), null, []],
    [null, null, []],
    [{ x: 7, y: 64, z: 10 }, at(300), ["Theo is 12 blocks away (at 7 64 10)"]],
    [at(4), at(300), []],
    [at(5), at(300), ["Theo is 5 blocks away (at 5 64 0)"]],
  ];
  for (const [seen, told, said] of rows) assert.deepEqual(awayOf(await agreedBlock(seen, told)), said, JSON.stringify({ seen, told }));
});

test("the line of a trade nobody started places the partner the same way, once", async () => {
  // Past `startMinutes` with nothing handed over.
  const block = await agreedBlock(at(40), at(300), { first: "them", waited: 3 * MIN });
  assert.match(block, /^Nobody has given yet.* Theo is 40 blocks away \(at 40 64 0\)\. They give first/mu);
  assert.deepEqual(awayOf(block), ["Theo is 40 blocks away (at 40 64 0)"]);
});

// Plan 2026-12-23-relation-score-range-a3 Task 11: a gift from Theo taken over ticks scores only when a kind of it counts (spec section 8).
type HeldDetail = { item: string; betterHeld: boolean; asGood: number };
const arrived = (inventory: BotSnapshot["inventory"], outclassed?: string[], held?: HeldDetail[]): BotSnapshot => ({ ...snapshot({ inventory }), ...(outclassed === undefined ? {} : { gearOutclassed: outclassed }), ...(held === undefined ? {} : { gearOutclassedHeld: held }) });
const doneNote = (h: Harness): string | undefined => h.events.find((e): e is TradeEvent => e.kind === "trade" && e.event === "done")?.note;
const scoreKinds = (h: Harness): unknown[] => scoredRows(h).map((e) => (e.kind === "relation" && e.event === "scored" ? e.scoreKind : null));
// Theo speaks to me near me when he offers it, so what he gives beyond the terms is kept for this gift (the earlier ledger needs a recent word).
async function giftTaken(h: Harness, get: ItemCount[], inventory: BotSnapshot["inventory"], outclassed?: string[], held?: HeldDetail[], before: BotSnapshot["inventory"] = []): Promise<void> {
  h.c.heardLine("Theo", h.state.now + h.state.wallOffset, 1);
  await h.c.onDecision(decision({ action: "accept", give: [], get, first: "them" }), "Theo", arrived(before), { heardAt: h.state.now });
  await h.c.tick(arrived(before), new Set(), signal);
  h.state.now += 1_000;
  await h.c.tick(arrived(inventory, outclassed, held), new Set(), signal);
}

test("10 bread taken in ticks ends done, scores nothing, and the done row says why", async () => {
  const h = harness();
  await giftTaken(h, bread(10), [{ name: "bread", count: 10 }]);
  assert.equal(theirTrade(h).state, "done");
  assert.deepEqual(scoredRows(h), []);
  assert.match(doneNote(h) ?? "", /not scored: 10 bread is not a full stack of 64/u);
});

test("a gift of 10 with 64 arriving in one tick scores: the surplus counts toward the stack", async () => {
  const h = harness();
  await giftTaken(h, bread(10), [{ name: "bread", count: 64 }]);
  assert.equal(theirTrade(h).state, "done");
  assert.deepEqual(scoreKinds(h), ["gift_received"]);
});

// A counted gift uses up the kept surplus of its kinds, even when its score applies 0 (the sixth gift of the window writes no row).
// Each gift is of another item: the same terms again after a done trade are the same trade.
test("a counted gift whose score applies 0 still uses up the surplus it counted", async () => {
  const h = harness();
  const kinds = ["dirt", "iron_ingot", "cobblestone", "oak_log", "sand"];
  for (const item of kinds) await giftTaken(h, [{ item, count: 10 }], [{ name: item, count: 64 }]);
  assert.equal(scoredRows(h).length, 5, "five full-stack gifts in the window score");
  await giftTaken(h, bread(10), [{ name: "bread", count: 64 }]);
  assert.equal(scoredRows(h).length, 5, "the sixth applies 0: no row");
  h.state.now += 1_000;
  await h.c.onDecision(decision({ action: "propose", give: [{ item: "oak_log", count: 1 }], get: bread(20), first: "me" }), "Theo", arrived([{ name: "bread", count: 64 }, { name: "oak_log", count: 1 }]), { heardAt: h.state.now });
  assert.equal(theirTrade(h).state, "proposed", "the 54 bread the sixth gift counted are not kept for this trade");
});

// An uncounted gift keeps its surplus: 30 bread kept for Theo cover the 20 bread this trade owes (they_gave: his side is paid).
test("an uncounted gift keeps its surplus for the next trade with the same partner", async () => {
  const h = harness();
  await giftTaken(h, bread(10), [{ name: "bread", count: 40 }]);
  assert.equal(theirTrade(h).state, "done");
  assert.deepEqual(scoredRows(h), []);
  h.state.now += 1_000;
  await h.c.onDecision(decision({ action: "propose", give: [{ item: "oak_log", count: 1 }], get: bread(20), first: "me" }), "Theo", arrived([{ name: "bread", count: 40 }, { name: "oak_log", count: 1 }]), { heardAt: h.state.now });
  assert.equal(theirTrade(h).state, "they_gave");
});

test("a wooden_sword gift whose arriving snapshot lists it in gearOutclassed does not score; with none listed it does", async () => {
  const sword: ItemCount[] = [{ item: "wooden_sword", count: 1 }];
  const outclassed = harness();
  await giftTaken(outclassed, sword, [{ name: "wooden_sword", count: 1 }], ["wooden_sword"]);
  assert.equal(theirTrade(outclassed).state, "done");
  assert.deepEqual(scoredRows(outclassed), [], "a sword one better one of its family outclasses is no use");
  assert.match(doneNote(outclassed) ?? "", /no use for one more wooden_sword/u);
  const useful = harness();
  await giftTaken(useful, sword, [{ name: "wooden_sword", count: 1 }], []);
  assert.deepEqual(scoreKinds(useful), ["gift_received"]);
});

// Plan 2026-12-23-relation-score-range-a6 Task 25 step 2: the status gives, per listed kind, whether a better piece is held and how many as good (itself counted).
test("swords with no better one held: 3 given to a bot with none count; 1 more to a bot holding two as good does not", async () => {
  const none = harness();
  await giftTaken(none, [{ item: "iron_sword", count: 3 }], [{ name: "iron_sword", count: 3 }], ["iron_sword"], [{ item: "iron_sword", betterHeld: false, asGood: 3 }]);
  assert.deepEqual(scoreKinds(none), ["gift_received"], "3 as good held, 3 received: 0 left, the gift counts");
  const two = harness();
  await giftTaken(two, [{ item: "iron_sword", count: 1 }], [{ name: "iron_sword", count: 3 }], ["iron_sword"], [{ item: "iron_sword", betterHeld: false, asGood: 3 }], [{ name: "iron_sword", count: 2 }]);
  assert.deepEqual(scoredRows(two), [], "2 held before, 1 received, 3 as good now: 2 left, so no use for one more");
  assert.match(doneNote(two) ?? "", /no use for one more iron_sword/u);
});

test("swords: the surplus a giver handed over counts too, so 3 swords given for 1 owed to a bot with none count", async () => {
  const surplus = harness();
  await giftTaken(surplus, [{ item: "iron_sword", count: 1 }], [{ name: "iron_sword", count: 3 }], ["iron_sword"], [{ item: "iron_sword", betterHeld: false, asGood: 3 }]);
  assert.deepEqual(scoreKinds(surplus), ["gift_received"], "3 handed over, 3 as good now: 0 left, the gift counts");
});

test("owedTo counts what an agreed trade with something back still lacks: a gift, a proposal and a trade already given count none", async () => {
  const h = harness();
  const s = snapshot();
  // Theo pays first: the agreed trade owes 5 bread, nothing given yet.
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  assert.equal(h.c.owedTo("Theo", "bread"), 5);
  assert.equal(h.c.owedTo("Theo", "oak_log"), 0, "an item the trade does not ask for is owed nothing");
  // A gift and a proposal (not yet agreed) with Bruno and Ayla2: nothing is owed to them in exchange.
  await h.c.onDecision(decision({ action: "propose", give: bread(1), get: [] }), "Bruno", s);
  await h.c.onDecision(decision({ action: "propose", give: bread(2) }), "Ayla2", s);
  assert.equal(h.c.owedTo("Bruno", "bread"), 0);
  assert.equal(h.c.owedTo("Ayla2", "bread"), 0);
  // Their payment in full, my give taken: the trade owes nothing any more.
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "done", "gave");
  assert.equal(h.c.owedTo("Theo", "bread"), 0);
});

test("owedTo counts my late give on a trade they paid first and I broke: their held payment still asks for it", async () => {
  const h = harness();
  const s = snapshot();
  await h.c.onDecision(decision({ first: "them" }), "Theo", s);
  // Their iron arrives, then my bread give fails: the trade is broken with their payment held for it.
  await h.c.tick(snapshot({ inventory: [...s.inventory, { name: "iron_ingot", count: 5 }] }), new Set(), signal);
  await h.c.handoffEnded(theirTrade(h).id, "items_gone", "no bread left");
  assert.equal(theirTrade(h).state, "broken");
  assert.equal(h.c.owedTo("Theo", "bread"), 5, "a late give of my bread is what the held payment asks for");
  assert.equal(h.c.owedTo("Theo", "oak_log"), 0, "an item my side does not give is owed nothing");
});

// Plan 2026-12-26-l7-trade-count Task 6: a trade is credited no more than the runtime says the bot picked up, and goods of
// a gather go to those near at the gain that held them.
const planks = (count: number): ItemCount[] => [{ item: "oak_planks", count }];
/** A status of a runtime that counts pickups: `picked` is what the bot picked up from the ground on this connection. */
const counted = (s: BotSnapshot, picked: Readonly<Record<string, number>>): BotSnapshot => ({ ...s, pickedUp: { session: "s1", complete: true, items: picked } });
const holding = (s: BotSnapshot, name: string, count: number): BotSnapshot => ({ ...s, inventory: [...s.inventory, { name, count }] });
const receivedBy = (h: Harness, partner: string) => h.book.get(partner)!.trades.at(-1)!.received;

/** A trade agreed where `partner` pays first with `get`, and the tick that sees the bag before anything comes. */
async function owes(h: Harness, get: ItemCount[], before: BotSnapshot, partner = "Theo"): Promise<void> {
  await h.c.onDecision(decision({ first: "them", give: bread(1), get }), partner, before);
  await h.c.tick(before, new Set(), signal);
}

/** One tick a second later that sees `seen`. */
async function later(h: Harness, seen: BotSnapshot): Promise<void> {
  h.state.now += 1_000;
  await h.c.tick(seen, new Set(), signal);
}

test("a craft intermediate the partner is owed is not a payment", async () => {
  const h = harness();
  await owes(h, planks(4), counted(snapshot(), {}));
  await later(h, counted(holding(snapshot(), "oak_planks", 4), {}));
  assert.deepEqual(receivedBy(h, "Theo"), []);
  assert.equal(theirTrade(h).state, "agreed");
  await later(h, counted(holding(snapshot(), "oak_planks", 8), { oak_planks: 4 })); // then their toss, picked up
  assert.deepEqual(receivedBy(h, "Theo"), planks(4));
});

test("a payment in two ticks is credited both times", async () => {
  const h = harness();
  await owes(h, cobble(8), counted(snapshot(), {}));
  await later(h, counted(holding(snapshot(), "cobblestone", 4), { cobblestone: 4 }));
  await later(h, counted(holding(snapshot(), "cobblestone", 8), { cobblestone: 8 }));
  assert.deepEqual(receivedBy(h, "Theo"), cobble(8));
});

test("what one trade was credited is not credited again from goods made after it", async () => {
  const h = harness();
  await owes(h, cobble(8), counted(snapshot(), {}));
  await owes(h, cobble(8), counted(snapshot(), {}), "Bruno");
  await later(h, counted(holding(snapshot(), "cobblestone", 8), { cobblestone: 8 }));
  await later(h, counted(holding(snapshot(), "cobblestone", 16), { cobblestone: 8 }));
  assert.deepEqual([receivedBy(h, "Theo"), receivedBy(h, "Bruno")], [cobble(8), []]);
});

test("a toss before the trade is agreed is claimed from what was kept, and counts once", async () => {
  const h = harness();
  h.c.heardLine("Theo", h.state.now, 2);
  await h.c.tick(counted(snapshot(), {}), new Set(), signal);
  const carrying = counted(holding(snapshot(), "cobblestone", 8), { cobblestone: 8 });
  await later(h, carrying);
  await h.c.onDecision(giftOf(cobble(8)), "Theo", carrying);
  assert.deepEqual(receivedBy(h, "Theo"), cobble(8));
  await owes(h, cobble(8), carrying, "Bruno");
  await later(h, counted(holding(snapshot(), "cobblestone", 16), { cobblestone: 8 }));
  assert.deepEqual(receivedBy(h, "Bruno"), []);
});

test("goods that came with no pickup stay no payment after pickups of the item leave room", async () => {
  const h = harness();
  await owes(h, cobble(4), counted(snapshot(), {}));
  await later(h, counted(holding(snapshot(), "cobblestone", 4), {}));
  h.state.now += 10 * MIN; // the trade's time ends: the bag is read once more for what arrived unseen
  await h.c.tick(counted(holding(snapshot(), "cobblestone", 4), { cobblestone: 4 }), new Set(), signal);
  assert.deepEqual(receivedBy(h, "Theo"), []);
});

/** A bag of `count` cobblestone, `picked` of them ever picked up, with nobody near: only a read of the bag can credit it. */
const unseen = (count: number, picked = 0): BotSnapshot => counted({ ...holding(snapshot(), "cobblestone", count), players: [] }, picked === 0 ? {} : { cobblestone: picked });

/** The trade's time ends: the bag is read once more for what arrived unseen. */
async function atDeadline(h: Harness, seen: BotSnapshot): Promise<void> {
  h.state.now += 10 * MIN;
  await h.c.tick(seen, new Set(), signal);
}

/** The wait for their side ends: the next tick reads the bag for what arrived unseen. */
async function waitEnds(h: Harness, seen: BotSnapshot): Promise<void> {
  h.c.awaitEnded(theirTrade(h).id, "done");
  await later(h, seen);
}

test("goods found in the bag at a trade's end are capped by what was picked up, each trade after the other", async () => {
  const h = harness();
  await owes(h, cobble(4), unseen(0));
  await owes(h, cobble(4), unseen(0), "Bruno");
  await later(h, unseen(4, 4));
  await later(h, unseen(8, 4)); // nobody stood near either gain: none is credited yet
  await atDeadline(h, unseen(8, 4));
  assert.deepEqual([receivedBy(h, "Theo"), receivedBy(h, "Bruno")], [cobble(4), []]);
});

test("goods that came with no pickup, then left the bag, hide no later payment", async () => {
  for (const [name, had] of [["made and used", 0], ["mine, handed back", 8]] as const) {
    const h = harness();
    await owes(h, cobble(4), unseen(had));
    await later(h, unseen(had === 0 ? 4 : 0)); // made, or gone into the furnace
    await later(h, unseen(had === 0 ? 0 : 8)); // used, or handed back
    await later(h, unseen(had + 4, 4)); // their toss, walked over
    await atDeadline(h, unseen(had + 4, 4));
    assert.deepEqual(receivedBy(h, "Theo"), cobble(4), name);
  }
});

test("a tick with no baseline keeps which goods had no pickup", async () => {
  const h = harness();
  await owes(h, cobble(4), unseen(0));
  await later(h, unseen(4)); // made
  h.c.forgetSeen(); // a status read that failed
  await later(h, unseen(4));
  await later(h, unseen(0)); // used
  await later(h, unseen(4, 4)); // their toss
  await atDeadline(h, unseen(4, 4));
  assert.deepEqual(receivedBy(h, "Theo"), cobble(4));
});

test("goods an action says it did not bring, gone from the bag by then, hide no later payment", async () => {
  const h = harness();
  await owes(h, cobble(4), unseen(0));
  const gathered = h.c.takingOut([{ item: "cobblestone", count: Infinity }], unseen(0).inventory);
  await later(h, unseen(4));
  await later(h, unseen(0));
  gathered([], unseen(0).inventory);
  await later(h, unseen(0));
  await later(h, unseen(4, 4)); // their toss
  await atDeadline(h, unseen(4, 4));
  assert.deepEqual(receivedBy(h, "Theo"), cobble(4));
});

test("goods with no pickup in the same tick as an action's own are no payment later", async () => {
  const h = harness();
  await owes(h, cobble(4), unseen(0));
  const gathered = h.c.takingOut(cobble(4), unseen(0).inventory);
  await later(h, unseen(8)); // the action's 4, and 4 more from nowhere
  gathered(cobble(4), unseen(8).inventory);
  h.state.now += 1_000;
  await h.c.tick(unseen(12, 4), new Set(["cobblestone"]), signal); // mined
  await waitEnds(h, unseen(12, 4));
  assert.deepEqual(receivedBy(h, "Theo"), []);
});

test("what the cap holds back at a read of the bag is not credited by the next one", async () => {
  const h = harness();
  await owes(h, cobble(8), unseen(0));
  await later(h, unseen(4, 4)); // their toss
  await later(h, unseen(8, 4)); // made, while no trade has spent the pickups
  await waitEnds(h, unseen(8, 4));
  h.state.now += 1_000;
  await h.c.tick(unseen(12, 8), new Set(["cobblestone"]), signal); // mined
  await waitEnds(h, unseen(12, 8));
  assert.deepEqual(receivedBy(h, "Theo"), cobble(4));
});

test("a partner who came late in a gather is not credited with what came in before", async () => {
  const h = harness();
  const beside = (name: string, count: number): BotSnapshot => ({ ...holding(snapshot(), "cobblestone", count), players: [{ username: name, position: { x: 2, y: 64, z: 0 } }] });
  await owes(h, cobble(8), beside("Theo", 0), "Bruno"); // the older trade, which the goods went to when all who were near shared them
  await owes(h, cobble(8), beside("Theo", 0));
  const gathered = h.c.takingOut([{ item: "cobblestone", count: Infinity }], beside("Theo", 0).inventory);
  await later(h, beside("Theo", 8));
  h.state.now += 31_000; // Theo is no longer lately near
  await h.c.tick(beside("Bruno", 9), new Set(), signal);
  await later(h, beside("Bruno", 10));
  gathered(cobble(2), beside("Bruno", 10).inventory);
  await later(h, beside("Bruno", 10));
  assert.deepEqual([receivedBy(h, "Theo"), receivedBy(h, "Bruno")], [cobble(8), []]);
});

test("what the cap holds back at a collect's end hides no later payment once it left the bag", async () => {
  const h = harness();
  await owes(h, cobble(8), unseen(0));
  await later(h, unseen(4, 4)); // their toss, walked over
  await later(h, unseen(8, 4)); // made, while no trade has spent the pickups: the cap lets it through
  await waitEnds(h, unseen(8, 4)); // the bag is read, 4 credited of the 8
  assert.deepEqual(receivedBy(h, "Theo"), cobble(4));
  await later(h, unseen(4, 4)); // the made ones are used
  await later(h, unseen(8, 8)); // the rest of their toss, walked over
  await atDeadline(h, unseen(8, 8));
  assert.deepEqual(receivedBy(h, "Theo"), cobble(8));
});
