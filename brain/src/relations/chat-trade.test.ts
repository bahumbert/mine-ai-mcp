import assert from "node:assert/strict";
import test from "node:test";
import type { ChatDecision, ChatInput, TradeDecision } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { LlmMind } from "../llm-mind.ts";
import { FakeRuntime, ScriptedModel, testPersona, testScoring } from "../testing.ts";
import { RelationBook } from "./book.ts";
import { describeLacks, describeShort, itemsYieldedBy, resendRefusedTrade, type RefusedTrade } from "./chat-trade.ts";
import { TradeController } from "./controller.ts";
import { withTrade } from "./record.ts";
import { agreeTrade, proposeTrade } from "./trade.ts";
import type { Trade } from "./types.ts";

test("lacks are the wanted items none of which is carried", () => {
  assert.deepEqual(describeLacks(new Set(["iron_ingot", "oak_log"]), [{ name: "oak_log", count: 3 }]), ["iron_ingot"]);
  assert.deepEqual(describeLacks([], [{ name: "oak_log", count: 3 }]), []);
});

test("short is below the wanted count, not at it", () => {
  const wanted = new Map([["iron_ingot", 3]]);
  assert.deepEqual(describeShort(wanted, [{ name: "iron_ingot", count: 2 }]), ["iron_ingot"]);
  assert.deepEqual(describeShort(wanted, [{ name: "iron_ingot", count: 3 }]), []);
});

test("a running step yields the items it is out to get, and the block it mines", () => {
  assert.deepEqual([...itemsYieldedBy({ skill: "collect_block", block: "oak_log", count: 3 })], ["oak_log"]);
  assert.deepEqual([...itemsYieldedBy({ skill: "get_items", items: [{ item: "stick", count: 2 }] })], ["stick"]);
  assert.deepEqual([...itemsYieldedBy({ skill: "go_to_player", player: "Theo" })], []);
});

// A1: the checks read the world as it is when the reply comes.
const ok = (inventory: BotSnapshot["inventory"], theo: { x: number; y: number; z: number } | null = { x: 2, y: 64, z: 0 }): BotSnapshot => ({
  ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, inventory, players: theo === null ? [] : [{ username: "Theo", position: theo }],
});
const give = (n: number): ChatDecision => ({ say: "ok", route: "talk", request: "", trade: { action: "propose", give: [{ item: "bread", count: n }], get: [{ item: "iron_ingot", count: 1 }], first: "me" } });
const plain: ChatDecision = { say: "fine", route: "talk", request: "" };

/** `trades`: kept in the book before the run; `speaker`: whose line the reply answers (Theo by default); `judge`: how the swap is judged (not at all by default). */
function refusal(first: ChatDecision, o: { chat: BotSnapshot; fresh: () => Promise<BotSnapshot>; second?: ChatDecision; signal?: AbortSignal; trades?: readonly Trade[]; speaker?: string; heardAt?: number; judge?: RefusedTrade["judge"]; mind?: RefusedTrade["mind"]; input?: ChatInput }) {
  const logs: string[] = [];
  const asked: ChatInput[] = [];
  const book = new RelationBook({ save: async () => {}, remove: async () => {}, now: () => 0, log: () => {}, scoring: testScoring() });
  const trades = new TradeController({ self: "Ayla", persona: testPersona(), book, settings: testPersona().settings.relations, now: () => 0, wallNow: () => 0, takeHandoff: () => {}, journal: () => {}, log: () => {} });
  const mind = o.mind ?? { chat: async (input: ChatInput) => { asked.push(input); return o.second ?? plain; } };
  const input = o.input ?? ({ relations: { block: "b", tradeOn: true } } as unknown as ChatInput);
  const run = async () => {
    for (const trade of o.trades ?? []) await book.update(trade.partner, (r) => withTrade(r, trade));
    return resendRefusedTrade({ mind, input, first, trades, speaker: o.speaker ?? "Theo", ...(o.heardAt !== undefined && { heardAt: o.heardAt }), snapshot: o.chat, fresh: o.fresh, ...(o.judge !== undefined && { judge: o.judge }), signal: o.signal ?? new AbortController().signal, log: (line) => logs.push(line) });
  };
  return { run, logs, asked };
}

test("A1: the first reply's trade is checked on a snapshot read after the reply, not the one read before the model call", async () => {
  const r = refusal(give(5), { chat: ok([{ name: "bread", count: 0 }]), fresh: async () => ok([{ name: "bread", count: 10 }]) });
  const { decision } = await r.run();
  assert.equal(decision.trade?.action, "propose", "the bread arrived during the call: accepted where the chat snapshot refuses");
  assert.equal(r.asked.length, 0);
});

// Plan a7 Task 41 step 4: the line was right, only the trade came from the gift question.
test("a gift from the gift question that the checks refuse is dropped from the reply, and nothing is sent back", async () => {
  const asked = (item: string): ChatDecision => ({ say: "Thanks!", route: "talk", request: "", tradeFromGiftQuestion: true, trade: { action: "accept", give: [], get: [{ item, count: 3 }], first: "them" } });
  const refused = refusal(asked("no_such_item"), { chat: ok([]), fresh: async () => ok([]) });
  const { decision } = await refused.run();
  assert.deepEqual([decision.say, decision.trade, decision.tradeDropped], ["Thanks!", undefined, undefined]);
  assert.equal(refused.asked.length, 0);
  assert.match(refused.logs.join("\n"), /gift.*"no_such_item" is not a Minecraft item id/u);
  const fine = refusal(asked("bread"), { chat: ok([]), fresh: async () => ok([]) });
  assert.equal((await fine.run()).decision.trade?.get[0]?.item, "bread", "one the checks accept stays");
});

// Task review: "here is the bread for your dirt" with no dirt to give. The goods offered are that swap's payment, never a gift.
for (const [what, give, get, asks] of [
  ["a refused swap answered again draws no gift question: what was offered is its payment", [{ item: "dirt", count: 64 }], "bread", 0],
  ["a refused gift answered again may still be asked about", [], "no_such_item", 1],
] as const) {
  test(what, async () => {
    const persona = testPersona();
    const talk = { spoken_to: [persona.username], route: "talk", request: "" };
    const chat = new ScriptedModel("chat").reply(
      { ...talk, say: "Deal!", trade: { action: "accept", give, get: [{ item: get, count: 3 }], first: "them" } },
      { ...talk, say: "Sorry, I have none." }).giftReply({ gift: [{ item: "bread", count: 3 }] });
    const mind = new LlmMind({ chat, action: chat, planner: chat });
    const signal = new AbortController().signal;
    const snapshot = ok([]);
    const input: ChatInput = { persona, message: { username: "Theo", channel: "chat", message: `${persona.username}, here is the bread`, addressed: true }, history: [], snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true } };
    const book = new RelationBook({ save: async () => {}, remove: async () => {}, now: () => 0, log: () => {}, scoring: testScoring() });
    const trades = new TradeController({ self: persona.username, persona, book, settings: persona.settings.relations, now: () => 0, wallNow: () => 0, takeHandoff: () => {}, journal: () => {}, log: () => {} });
    const first = await mind.chat(input, signal);
    const { decision } = await resendRefusedTrade({ mind, input, first, trades, speaker: "Theo", snapshot, fresh: async () => snapshot, signal, log: () => {} });
    assert.deepEqual([chat.requests.length, chat.giftAsks.length, decision.trade?.get], [2, asks, asks === 0 ? undefined : [{ item: "bread", count: 3 }]]);
  });
}

test("A1: the item given away during the call is refused on what is carried now", async () => {
  const r = refusal(give(5), { chat: ok([{ name: "bread", count: 10 }]), fresh: async () => ok([{ name: "bread", count: 0 }]), second: plain });
  const { decision } = await r.run();
  assert.equal(decision.trade, undefined);
  assert.match(r.logs.join("\n"), /you carry 0 bread/u);
  assert.equal(r.asked.length, 1, "sent back once");
});

test("A1: a refused-then-fixed reply reads two fresh snapshots and returns the last one; a reply with no trade reads none", async () => {
  let reads = 0;
  const fresh = async (): Promise<BotSnapshot> => { reads += 1; return ok([{ name: "bread", count: reads === 1 ? 0 : 10 }]); };
  const fixed = refusal(give(5), { chat: ok([{ name: "bread", count: 10 }]), fresh, second: give(5) });
  const out = await fixed.run();
  assert.equal(reads, 2);
  assert.equal(out.decision.trade?.action, "propose");
  assert.equal(out.snapshot.inventory[0]?.count, 10, "the snapshot of the last check");
  reads = 0;
  await refusal(plain, { chat: ok([]), fresh }).run();
  assert.equal(reads, 0);
});

test("A1: a fresh read that fails leaves the chat snapshot to decide with one line logged, unless the run is aborted", async () => {
  const failing = async (): Promise<BotSnapshot> => { throw new Error("status down"); };
  const r = refusal(give(5), { chat: ok([{ name: "bread", count: 10 }]), fresh: failing });
  const { decision, snapshot } = await r.run();
  assert.equal(decision.trade?.action, "propose");
  assert.equal(snapshot.inventory[0]?.count, 10);
  assert.deepEqual(r.logs, ["  trade check on the chat snapshot: Error: status down"]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(refusal(give(5), { chat: ok([]), fresh: failing, signal: controller.signal }).run(), /status down/u);
});

// Ticket #27: the bots took 6 diamonds for 2 dirt; a yes to a swap is judged by the character before it counts.
const BAG = ok([{ name: "diamond", count: 6 }]);
const SWAP = { give: [{ item: "diamond", count: 6 }], get: [{ item: "dirt", count: 2 }], first: "me" as const };
const yes = (over: Partial<TradeDecision> = {}): ChatDecision => ({ say: "Deal.", route: "act", request: "", trade: { action: "accept", ...SWAP, ...over } });
/** A swap run whose judge answers `verdict` and keeps the terms it was asked about. */
function judging(first: ChatDecision, verdict: "good" | "fair" | "bad" | Error, o: { second?: ChatDecision; trades?: readonly Trade[]; signal?: AbortSignal } = {}) {
  const judged: Pick<TradeDecision, "give" | "get">[] = [];
  const judge: RefusedTrade["judge"] = async ({ give: given, get }) => {
    judged.push({ give: given, get });
    if (verdict instanceof Error) throw verdict;
    return { handOver: "very hard to find", receive: "lies everywhere", verdict };
  };
  return { ...refusal(first, { chat: BAG, fresh: async () => BAG, judge, ...o }), judged };
}

test("a yes to a swap the character judges bad goes back once with its own judgement, and its no stands", async () => {
  const no: ChatDecision = { say: "No way.", route: "talk", request: "", trade: { action: "decline", ...SWAP } };
  const r = judging(yes(), "bad", { second: no });
  const { decision } = await r.run();
  assert.deepEqual(r.judged, [{ give: SWAP.give, get: SWAP.get }]);
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0]?.relations?.block ?? "", /6 diamond \("very hard to find"\).*2 dirt \("lies everywhere"\).*bad/su);
  assert.equal(decision.say, "No way.");
  assert.equal(decision.trade?.action, "decline");
});

test("a swap judged good or fair is taken with no second reply", async () => {
  for (const verdict of ["good", "fair"] as const) {
    const r = judging(yes(), verdict);
    assert.equal((await r.run()).decision.trade?.action, "accept");
    assert.equal(r.judged.length, 1);
    assert.equal(r.asked.length, 0);
  }
});

test("a swap judged bad that the character still wants stands: the choice is its own", async () => {
  const r = judging(yes(), "bad", { second: yes() });
  assert.equal((await r.run()).decision.trade?.action, "accept");
  assert.equal(r.judged.length, 1, "judged once");
});

test("a second reply's own new terms are judged too: bad ones are no offer, the line stands", async () => {
  const counter = yes({ action: "propose", get: [{ item: "bread", count: 1 }] });
  const bad = judging(yes(), "bad", { second: { ...counter, say: "Bread instead?" } });
  const { decision } = await bad.run();
  assert.deepEqual(bad.judged.map(({ get }) => get[0]?.item), ["dirt", "bread"]);
  assert.equal(bad.asked.length, 1, "never sent back twice");
  assert.deepEqual([decision.say, decision.trade, decision.tradeDropped], ["Bread instead?", undefined, true]);
  // A trade the checks refused first was never judged: the second reply's is.
  const refused = judging(yes({ give: [{ item: "diamond", count: 9 }] }), "bad", { second: yes() });
  assert.equal((await refused.run()).decision.trade, undefined);
  assert.equal(refused.judged.length, 1);
});

test("an answer that only leaves the bad swap out is no plain order to hand the items over", async () => {
  const { decision } = await judging(yes(), "bad", { second: { say: "Hm, no.", route: "act", request: "give 6 diamond" } }).run();
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, true);
});

test("a gift, a decline and a trade already made with the speaker are not judged", async () => {
  const agreed = agreeTrade(null, { self: "Ayla", partner: "Theo", ...SWAP, now: 1 });
  const proposed = proposeTrade({ self: "Ayla", partner: "Theo", ...SWAP, now: 1 });
  for (const [first, trades] of [[yes({ get: [] }), []], [yes({ give: [] }), []], [yes({ action: "decline" }), []], [yes(), [agreed]], [yes(), [proposed]]] as const) {
    const r = judging(first, "bad", { trades });
    await r.run();
    assert.equal(r.judged.length, 0, JSON.stringify([first.trade, trades.map((t) => t.state)]));
  }
});

test("a judgement that fails leaves the trade as it is with one line logged, unless the run is aborted", async () => {
  const r = judging(yes(), new Error("model down"));
  assert.equal((await r.run()).decision.trade?.action, "accept");
  assert.match(r.logs.join("\n"), /could not judge the swap: Error: model down/u);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(judging(yes(), new Error("aborted"), { signal: controller.signal }).run(), /aborted/u);
});

// Spec 2026-11-08-trading-p2-fixes D7b (plan Task 4.1): a reply that restates a trade of the book is neither sent back nor dropped.
const COBBLESTONE_FOR_BREAD = { give: [{ item: "cobblestone", count: 8 }], get: [{ item: "bread", count: 4 }], first: "them" as const };
const agreedWith = (partner: string): Trade => agreeTrade(null, { self: "Ayla", partner, ...COBBLESTONE_FOR_BREAD, now: 1 });
const accepting = (over: Partial<TradeDecision> = {}): ChatDecision => ({ say: "Deal.", route: "act", request: "build a shelter", work: "building", trade: { action: "accept", ...COBBLESTONE_FOR_BREAD, ...over } });
/** Ayla near Theo and Lena, carrying `cobblestone`. */
const nearBoth = (cobblestone: number): BotSnapshot => ({
  ...ok([{ name: "cobblestone", count: cobblestone }]), players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }, { username: "Lena", position: { x: 3, y: 64, z: 0 } }],
});

test("a reply re-stating the agreed trade is not sent back and drops no trade (s3s seq 31)", async () => {
  const agreed = agreedWith("Theo");
  const world = nearBoth(8);
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [agreed] });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 0, "no second model call");
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, undefined, "a restatement is no refused trade: the mark below tells the order it came with");
  assert.deepEqual(decision.tradeRestated, { id: agreed.id, partner: "Theo", state: "agreed" });
  assert.equal(decision.route, "act");
  assert.equal(decision.request, "build a shelter");
  assert.equal(decision.work, "building");
  assert.ok(r.logs.some((line) => line.includes(`restates ${agreed.id} (agreed) with Theo`)), r.logs.join("\n"));
});

test("a reply re-stating another partner's trade is not sent back when nothing is open with the speaker (s3s seq 17)", async () => {
  const world = nearBoth(8);
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [agreedWith("Tester")], speaker: "Lena" });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 0);
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, undefined);
  assert.equal(decision.tradeRestated?.partner, "Tester");
});

test("another partner's terms the checks accept are a new trade", async () => {
  const world = nearBoth(16);
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [agreedWith("Tester")], speaker: "Lena" });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 0);
  assert.equal(decision.trade?.action, "accept");
});

test("another partner's terms with an offer or trade open with the speaker are resent as today", async () => {
  const world = nearBoth(8);
  const proposedToLena = proposeTrade({ self: "Ayla", partner: "Lena", ...COBBLESTONE_FOR_BREAD, give: [{ item: "cobblestone", count: 1 }], now: 2 });
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [agreedWith("Tester"), proposedToLena], speaker: "Lena" });
  await r.run();
  assert.equal(r.asked.length, 1);
});

test("a trade answered again whose answer is unfit twice says nothing and makes no trade (the second look holds it)", async () => {
  const world = nearBoth(8);
  const different = accepting({ get: [{ item: "bread", count: 5 }] });
  const unfit = { spoken_to: ["Theo"], asks: "", language: "English", say: "You are ugly, Theo.", route: "talk", request: "", trade: { action: "accept", ...COBBLESTONE_FOR_BREAD } };
  const chat = new ScriptedModel("chat").reply(unfit, unfit).checkReply({ job_unfit: false, say_unfit: true, why: "an insult" }, { job_unfit: false, say_unfit: true, why: "an insult" });
  const mind = new LlmMind({ chat, action: chat, planner: chat }, undefined, undefined, () => {});
  const message = { username: "Theo", channel: "chat", message: "Ayla, 5 bread for 8 cobblestone?", addressed: true };
  const input = { persona: testPersona(), message, history: [], snapshot: world, activity: "idle", places: [], areas: [], relations: { block: "b", tradeOn: true } } as unknown as ChatInput;
  const r = refusal(different, { chat: world, fresh: async () => world, trades: [agreedWith("Theo")], mind, input });
  const { decision } = await r.run();
  assert.deepEqual([chat.requests.length, chat.checks.length], [2, 2]);
  assert.deepEqual([decision.say, decision.trade], ["", undefined]);
});

test("a different count is resent and dropped as today", async () => {
  const world = nearBoth(8);
  const different = accepting({ get: [{ item: "bread", count: 5 }] });
  const r = refusal(different, { chat: world, fresh: async () => world, trades: [agreedWith("Theo")], second: different });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, true);
});

test("a real refused trade whose re-answer re-states keeps the mark", async () => {
  const world = nearBoth(8);
  const unaffordable: ChatDecision = { ...accepting(), trade: { action: "propose", give: [{ item: "cobblestone", count: 50 }], get: [{ item: "bread", count: 4 }], first: "me" } };
  const r = refusal(unaffordable, { chat: world, fresh: async () => world, trades: [agreedWith("Theo")], second: accepting() });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 1, "the first reply was a real refused trade: sent back once");
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, true, "the first reply's trade came to nothing");
  assert.ok(r.logs.some((line) => line.includes("restates")), r.logs.join("\n"));
});

// Spec D7a/D7b (plan Task 4.2): a repeat of a trade done just before is a restatement after a refusal too: the giver no longer holds the items, so the checks refuse it.
const doneAt = (partner: string, endedAt: number): Trade => ({ ...agreedWith(partner), state: "done", endedAt });

test("a reply repeating a trade done while the model answered is not sent back, though its items are gone", async () => {
  const world = nearBoth(0);
  const done = doneAt("Theo", 0);
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [done], heardAt: -1_000 });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 0, "no second model call");
  assert.equal(decision.trade, undefined);
  assert.equal(decision.tradeDropped, undefined, "no trade came to nothing");
  assert.deepEqual(decision.tradeRestated, { id: done.id, partner: "Theo", state: "done" }, "the order verdict reads that the line restates this done trade");
  assert.ok(r.logs.some((line) => line.includes(`restates ${done.id} (done) with Theo`)), r.logs.join("\n"));
});

test("a re-answer that repeats a done trade keeps both marks: the refused first trade and the done one", async () => {
  const world = nearBoth(0);
  const done = doneAt("Theo", 0);
  const unaffordable: ChatDecision = { ...accepting(), trade: { action: "propose", give: [{ item: "cobblestone", count: 50 }], get: [{ item: "bread", count: 4 }], first: "me" } };
  const r = refusal(unaffordable, { chat: world, fresh: async () => world, trades: [done], second: accepting(), heardAt: -1_000 });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(decision.tradeDropped, true);
  assert.equal(decision.tradeRestated?.id, done.id);
});

test("a done trade is no restatement of an accept answering my own open proposal with the same terms", async () => {
  const world = nearBoth(0);
  const mine = proposeTrade({ self: "Ayla", partner: "Theo", ...COBBLESTONE_FOR_BREAD, now: 2 });
  const r = refusal(accepting(), { chat: world, fresh: async () => world, trades: [doneAt("Theo", 0), mine], second: accepting(), heardAt: -1_000 });
  const { decision } = await r.run();
  assert.equal(r.asked.length, 1, "the spoken yes to my proposal is refused for its items and resent, as `onDecision` ignores a repeat only with nothing open");
  assert.equal(decision.tradeDropped, true);
});

test("a done trade is no restatement for other terms or for a line heard after it ended: refused and resent as today", async () => {
  const world = nearBoth(0);
  const other = accepting({ get: [{ item: "bread", count: 5 }] });
  const differentTerms = refusal(other, { chat: world, fresh: async () => world, trades: [doneAt("Theo", 0)], second: other, heardAt: -1_000 });
  assert.equal((await differentTerms.run()).decision.tradeDropped, true);
  assert.equal(differentTerms.asked.length, 1);
  const heardLater = refusal(accepting(), { chat: world, fresh: async () => world, trades: [doneAt("Theo", 0)], second: accepting(), heardAt: 1_000 });
  assert.equal((await heardLater.run()).decision.tradeDropped, true, "a new ask (spec 2026-11-07-gift-asked-for D5)");
  assert.equal(heardLater.asked.length, 1);
});
