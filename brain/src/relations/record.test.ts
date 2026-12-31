import assert from "node:assert/strict";
import test from "node:test";
import { memoryNote } from "../memory.ts";
import { testScoring } from "../testing.ts";
import { openRequest } from "./requests.ts";
import { withHit, withScoreEvent } from "./score.ts";
import { acquaintance, describeRelation, forgetOldSaid, newRelation, parseRelationNote, relationNote, saidList, withEndedTrade, withSaid, withTrade } from "./record.ts";
import { agreeTrade, cancelTrade, creditTrade, failTrade, markGave, settleTrade } from "./trade.ts";
import { type GiveProgress, type ItemCount, type Relation, SCORE_KINDS, type Trade, type TradeSettings } from "./types.ts";

const settings: TradeSettings = { payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32 };
const MIN = 60_000;
const t0 = 1_000_000;
const bread: ItemCount[] = [{ item: "bread", count: 5 }];
const ingots: ItemCount[] = [{ item: "iron_ingot", count: 5 }];
const deal = (first: "me" | "them", over: Partial<{ give: ItemCount[]; get: ItemCount[]; now: number }> = {}) =>
  agreeTrade(null, { self: "Ayla", partner: "Theo", give: bread, get: ingots, first, now: t0, ...over });
const scoring = testScoring();
const fresh = () => newRelation("Theo", t0, 0);

test("a new relation is empty", () => {
  const r = fresh();
  assert.deepEqual([r.score, r.scoredAt, r.ledger.length, r.requests.length, r.lastHurt, r.trades.length, r.facts.tradesDone, r.lastDealt], [0, t0, 0, 0, null, 0, 0, t0]);
  assert.deepEqual([r.grudge, r.hitTimes, r.struckAt], [0, [], null]);
  assert.equal(newRelation("Theo", t0, 15).score, 15, "a new relation starts at the first impression");
});

test("an acquaintance is one she has talked with: a stranger, a hit, an ask and a trade make none", () => {
  assert.equal(fresh().talkedAt, null, "a new record has no talk");
  const others = { stranger: null, fresh: fresh(), hit: withHit(fresh(), { attacker: "Theo", direct: null, kind: "arrow", at: t0 }, t0, scoring).relation, asked: openRequest(fresh(), "bread", t0, true), traded: withTrade(fresh(), deal("me")) };
  for (const [name, record] of Object.entries(others)) assert.equal(acquaintance(record), false, name);
  assert.equal(acquaintance({ ...fresh(), talkedAt: t0 }), true);
});

test("a note keeps the time of the last talk; an old note, of either version, loads with none", () => {
  const talked = { ...fresh(), talkedAt: t0 + 9 };
  assert.deepEqual(parseRelationNote(relationNote(talked).note), talked);
  const { talkedAt: _talkedAt, ...old } = fresh();
  assert.equal(parseRelationNote(JSON.stringify({ v: 2, ...old }))?.talkedAt, null);
  assert.equal(parseRelationNote(v1Note())?.talkedAt, null);
});

test("the grudge, the hit times and when I struck survive a note round trip; a note without them parses with none", () => {
  const r: Relation = { ...fresh(), grudge: 28, hitTimes: [t0 + 1, t0 + 2], struckAt: t0 + 3, lastHurt: t0 + 2 };
  assert.deepEqual(parseRelationNote(relationNote(r).note), r);
  const { grudge: _grudge, hitTimes: _hitTimes, struckAt: _struckAt, ...old } = r;
  const parsed = parseRelationNote(JSON.stringify({ v: 2, ...old }));
  assert.deepEqual([parsed?.grudge, parsed?.hitTimes, parsed?.struckAt], [0, [], null]);
});

test("done after I went first counts a trade done and a promise kept", () => {
  const done = creditTrade(markGave(deal("me"), t0), ingots, t0 + MIN).trade;
  const r = withEndedTrade(fresh(), done);
  assert.equal(r.facts.tradesDone, 1);
  assert.equal(r.facts.promisesKept, 1);
  assert.equal(r.trades.length, 1);
  assert.equal(withEndedTrade(r, done).facts.tradesDone, 1, "the same ended trade is counted once");
});

test("done after they went first counts no promise kept", () => {
  const theyGave = creditTrade(deal("them"), ingots, t0 + MIN).trade;
  const r = withEndedTrade(fresh(), markGave(theyGave, t0 + 2 * MIN));
  assert.deepEqual([r.facts.tradesDone, r.facts.promisesKept], [1, 0]);
});

test("broken by them counts a broken promise, paid late takes it back", () => {
  const broken = settleTrade(markGave(deal("me"), t0), t0 + 10 * MIN, settings).trade;
  const r = withEndedTrade(fresh(), broken);
  assert.equal(r.facts.promisesBroken, 1);
  const late = creditTrade(broken, ingots, t0 + 20 * MIN).trade;
  const after = withEndedTrade(r, late);
  assert.deepEqual([after.facts.promisesBroken, after.facts.keptLate, after.facts.tradesDone, after.facts.promisesKept], [0, 1, 1, 0]);
});

test("broken by me counts a failure to pay", () => {
  const r = withEndedTrade(fresh(), failTrade(deal("me"), t0 + MIN, "items gone"));
  assert.deepEqual([r.facts.iFailedToPay, r.facts.promisesBroken], [1, 0]);
});

test("gifts are counted by direction", () => {
  const given = withEndedTrade(fresh(), markGave(deal("me", { get: [] }), t0));
  assert.deepEqual([given.facts.giftsGiven, given.facts.giftsReceived, given.facts.tradesDone], [1, 0, 0]);
  const received = withEndedTrade(fresh(), creditTrade(deal("them", { give: [] }), ingots, t0).trade);
  assert.deepEqual([received.facts.giftsReceived, received.facts.giftsGiven], [1, 0]);
});

test("a cancelled trade counts no fact", () => {
  const cancelled = settleTrade(deal("them"), t0 + 10 * MIN, settings).trade;
  const r = withEndedTrade(fresh(), cancelled);
  assert.deepEqual(r.facts, fresh().facts);
});

test("only open trades and the last 3 ended ones are kept", () => {
  let r = withTrade(fresh(), deal("me", { now: t0 }));
  for (let i = 1; i <= 4; i += 1) r = withEndedTrade(r, markGave(deal("me", { get: [], now: t0 + i * 1_000 }), t0 + i * 1_000));
  assert.equal(r.trades.length, 4);
  assert.equal(r.trades.filter((t) => t.state === "agreed").length, 1);
  assert.equal(r.trades.filter((t) => t.state === "done").length, 3);
  assert.equal(r.facts.giftsGiven, 4, "facts survive the trimmed history");
  const replaced = withTrade(r, { ...r.trades.find((t) => t.state === "agreed")!, state: "i_gave" });
  assert.equal(replaced.trades.length, 4);
});

test("what a partner said is kept as the newest eight a side, each item cut to 40 characters", () => {
  const items = Array.from({ length: 30 }, (_, i) => (i === 29 ? "y".repeat(300) : `item${i}`));
  const r = withSaid(fresh(), items, items, t0);
  const kept = [...items.slice(22, 29), "y".repeat(40)];
  assert.deepEqual(r.saidHas.map((s) => s.item), kept);
  assert.deepEqual(r.saidNeeds.map((s) => s.item), kept);
  const first = Array.from({ length: 8 }, (_, i) => `a${i}`);
  const later = withSaid(withSaid(fresh(), first, [], t0), ["b0", "b1"], [], t0 + MIN);
  assert.deepEqual(later.saidHas.map((s) => s.item), [...first.slice(2), "b0", "b1"], "the oldest go first, across talks");
  assert.equal(withSaid(fresh(), [{ item: "z".repeat(41), count: 1 }], [], t0).saidHas[0]!.item, "z".repeat(40), "a stored item is cut in the object form too");
});

test("the largest record the writers make fits a relation note: under 4,000 characters of note and 20,000 of context", () => {
  const ledger = Array.from({ length: 30 }, (_, i) => ({ kind: "nudge" as const, delta: 1, why: "w".repeat(200), at: t0 + i }));
  let r: Relation = { ...fresh(), ledger };
  for (let i = 0; i < 3; i += 1) r = openRequest(r, "q".repeat(200), t0, true, { line: "l".repeat(514) });
  const many = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(300, "h"));
  r = withSaid(r, many, many, t0);
  for (let i = 0; i < 4; i += 1) r = withTrade(r, deal("me", { now: t0 + i }));
  const note = memoryNote({ kind: "relation", relation: r }, scoring);
  assert.ok(note.note.length < 4000, `note is ${note.note.length} characters`);
  assert.ok(note.context.length < 20000, `context is ${note.context.length} characters`);
});

test("a record with a swap, three broken trades and three gifts, four long ids a side, still fits a relation note", () => {
  const items = ["waxed_weathered_cut_copper_stairs", "waxed_oxidized_cut_copper_stairs", "waxed_exposed_cut_copper_stairs", "polished_blackstone_brick_stairs"].map((item) => ({ item, count: 64 }));
  const partner = "Theo_the_long_nm";
  const trade = (i: number, give: ItemCount[]) => agreeTrade(null, { self: "Ayla", partner, give, get: items, first: "them", now: t0 + i });
  const ledger = Array.from({ length: 10 }, (_, i) => ({ kind: "nudge" as const, delta: 1, why: "w".repeat(200), at: t0 + i }));
  const said = Array.from({ length: 8 }, (_, i) => `${i}`.padEnd(40, "h"));
  let r: Relation = withSaid({ ...newRelation(partner, t0, 0), ledger }, said, said, t0);
  r = withTrade(r, trade(0, items));
  for (let i = 0; i < 3; i += 1) r = withEndedTrade(r, { ...trade(100 + i, items), state: "broken", brokenBy: "them", gaveAt: t0 + 100, endedAt: t0 + 200 + i, note: "did not pay within 10 minutes" });
  for (let i = 0; i < 3; i += 1) r = withTrade(r, trade(300 + i, []));
  const note = memoryNote({ kind: "relation", relation: r }, scoring);
  assert.ok(note.note.length <= 4000, `note is ${note.note.length} characters`);
});

test("withSaid merges by item, newest wins, and old entries are forgotten", () => {
  let r = withSaid(fresh(), [{ item: "iron_ingot", count: 20 }, "white_wool"], ["bread"], t0);
  r = withSaid(r, [{ item: "iron_ingot", count: 4 }], [], t0 + 5 * MIN);
  assert.deepEqual(r.saidHas.map((s) => [s.item, s.count, s.at]), [["white_wool", null, t0], ["iron_ingot", 4, t0 + 5 * MIN]]);
  assert.deepEqual(r.saidNeeds.map((s) => s.item), ["bread"]);
  const later = forgetOldSaid(r, t0 + 61 * MIN, 60);
  assert.deepEqual(later.saidHas.map((s) => s.item), ["iron_ingot"]);
  assert.deepEqual(later.saidNeeds, []);
});

test("describeRelation for a stranger", () => {
  assert.equal(describeRelation(null, "Theo", t0, scoring), "You have not dealt with Theo before; your first impression is that you have no strong feeling about Theo.");
});

test("describeRelation for a full record", () => {
  let r = fresh();
  r = { ...r, facts: { ...r.facts, tradesDone: 4, keptLate: 1 } };
  r = withTrade(r, markGave(deal("me", { now: t0 }), t0 + MIN));
  r = withSaid(r, ["iron_ingot"], ["white_wool"], t0);
  const text = describeRelation(r, "Theo", t0 + 20 * MIN, scoring);
  assert.match(text, /You and Theo: 0, you have no strong feeling about Theo\./u);
  assert.match(text, /4 trades done, 1 kept late, 0 broken/u);
  assert.match(text, /you gave 5 bread 19 min ago, Theo owes 5 iron_ingot/u);
  assert.match(text, /Theo said 20 min ago they have iron_ingot/u);
  assert.match(text, /they need white_wool/u);
});

test("S1/S4: the Open line is true for nothing given, part given, a failed give with the partner away and a dropped give", () => {
  const agreedFirstMe = deal("me");
  const theyGave = creditTrade(deal("them"), ingots, t0 + MIN).trade;
  const given3 = [{ item: "bread", count: 3 }];
  const progress = (over: Partial<GiveProgress>) => () => ({ given: [], waits: null, nearWithin: 6, ...over });
  const rows: { name: string; trade: Trade; progress?: () => GiveProgress; line: string }[] = [
    { name: "nothing given", trade: agreedFirstMe, progress: progress({}), line: "agreed 2 min ago: you give 5 bread, Theo gives 5 iron_ingot, you first; nothing handed over yet: you have not given your 5 bread and have not received their 5 iron_ingot" },
    { name: "no progress known", trade: agreedFirstMe, line: "agreed 2 min ago: you give 5 bread, Theo gives 5 iron_ingot, you first; nothing handed over yet: you have not given your 5 bread and have not received their 5 iron_ingot" },
    { name: "part given in a hand-off", trade: agreedFirstMe, progress: progress({ given: given3 }), line: "agreed 2 min ago: you give 5 bread, Theo gives 5 iron_ingot, you first; you gave 3 bread of your 5 bread, 2 bread still to give; you have not received their 5 iron_ingot" },
    { name: "part given by give_item, handed over for me", trade: theyGave, progress: progress({ given: given3 }), line: "Theo gave 5 iron_ingot; you gave 3 bread of your 5 bread, 2 bread still to give (it is handed over for you)" },
    { name: "give failed, partner away", trade: theyGave, progress: progress({ waits: "partner_away" }), line: "Theo gave 5 iron_ingot; you have not given your 5 bread yet (the hand-over failed; it is tried again when Theo is within 6 blocks)" },
    { name: "give dropped, waiting", trade: theyGave, progress: progress({ waits: "retake" }), line: "Theo gave 5 iron_ingot; you have not given your 5 bread yet (the hand-over was interrupted; it is tried again shortly)" },
  ];
  for (const row of rows) {
    const text = describeRelation(withTrade(fresh(), row.trade), "Theo", t0 + 2 * MIN, scoring, row.progress);
    assert.ok(text.endsWith(`Open: ${row.line}.`), `${row.name}: ${text}`);
  }
});

test("relation note round trip and a bad note", () => {
  let r = withScoreEvent(fresh(), { kind: "promise_broken", why: "did not pay" }, t0, scoring);
  r = withTrade(r, deal("me"));
  const { note, context } = relationNote(r);
  assert.equal(context, "relation:Theo");
  assert.equal(JSON.parse(note).v, 2);
  assert.deepEqual(parseRelationNote(note), r);
  assert.equal(parseRelationNote("{bad"), null);
  assert.equal(parseRelationNote('{"partner":"Theo"}'), null);
});

test("D2: an old relation note whose trades have no receivedAt parses, with receivedAt null", () => {
  const relation = { ...newRelation("Theo", 1, 0), trades: [{ id: "a", partner: "Theo", give: [], get: [], first: "me", state: "agreed", createdAt: 1, agreedAt: 1, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "" }] };
  const parsed = parseRelationNote(JSON.stringify({ v: 2, ...relation }));
  assert.equal(parsed?.trades[0]?.receivedAt, null);
});

const withOne = (t: ReturnType<typeof deal>) => withTrade(fresh(), t);

test("describeTrade agreed says nothing was handed over on either side", () => {
  const text = describeRelation(withOne(deal("them", { give: [{ item: "cobblestone", count: 60 }], get: [{ item: "cooked_beef", count: 16 }] })), "GlutenFoul", t0, scoring);
  assert.match(text, /agreed 0 min ago: you give 60 cobblestone, GlutenFoul gives 16 cooked_beef, GlutenFoul first; nothing handed over yet: you have not given your 60 cobblestone and have not received their 16 cooked_beef/u);
});

test("describeTrade they_gave says my side is not given yet", () => {
  const trade = creditTrade(deal("them", { give: [{ item: "cobblestone", count: 60 }], get: [{ item: "cooked_beef", count: 16 }] }), [{ item: "cooked_beef", count: 16 }], t0).trade;
  const text = describeRelation(withOne(trade), "GlutenFoul", t0, scoring);
  assert.match(text, /GlutenFoul gave 16 cooked_beef; you have not given your 60 cobblestone yet \(it is handed over for you\)/u);
});

test("describeTrade agreed with a partial payment says what arrived and what is owed", () => {
  const trade = creditTrade(deal("them", { give: [{ item: "cobblestone", count: 60 }], get: [{ item: "cooked_beef", count: 16 }] }), [{ item: "cooked_beef", count: 6 }], t0).trade;
  assert.equal(trade.state, "agreed");
  const text = describeRelation(withOne(trade), "GlutenFoul", t0, scoring);
  assert.match(text, /you have not given your 60 cobblestone yet; GlutenFoul handed over 6 cooked_beef and still owes 10 cooked_beef/u);
  assert.doesNotMatch(text, /nothing handed over yet/u);
});

const ledgerFixture = (): Relation => ({
  ...fresh(), score: 45, scoredAt: t0 + 60 * MIN,
  ledger: [
    { kind: "request_refused", delta: -3, why: "refused your request", at: t0 },
    { kind: "trade_done", delta: 5, why: "paid 3 iron_ingot for your 5 oak_log", at: t0 + 50 * MIN },
  ],
});

test("describe shows score band and reasons", () => {
  assert.equal(
    describeRelation(ledgerFixture(), "Theo", t0 + 60 * MIN, scoring),
    "You and Theo: 45, you like Theo. Lately: +5 paid 3 iron_ingot for your 5 oak_log (10 min ago); -3 refused your request (1 h ago). 0 trades done, 0 kept late, 0 broken.",
  );
});

test("describe drifts before showing", () => {
  const r: Relation = { ...fresh(), score: -40 };
  assert.match(describeRelation(r, "Theo", t0 + 4 * 3_600_000, scoring), /^You and Theo: -20, you dislike Theo\. /u);
});

test("stranger shows first impression", () => {
  const friendly = { ...scoring, temperament: { ...scoring.temperament, defaultOpinion: 25 } };
  assert.equal(describeRelation(null, "Theo", t0, friendly), "You have not dealt with Theo before; your first impression is that you like Theo.");
});

test("a model's score reason is quoted with its own quotes escaped; another reason stays bare, on one line", () => {
  const nudged: Relation = { ...fresh(), ledger: [{ kind: "nudge", delta: 1, why: 'x" \ny', at: t0 }] };
  assert.match(describeRelation(nudged, "Theo", t0 + MIN, scoring), /Lately: \+1 "x\\" y" \(1 min ago\)\./u);
  const traded: Relation = { ...fresh(), ledger: [{ kind: "trade_done", delta: 1, why: 'x" y', at: t0 }] };
  assert.match(describeRelation(traded, "Theo", t0 + MIN, scoring), /Lately: \+1 x" y \(1 min ago\)\./u);
  const refused: Relation = { ...fresh(), ledger: [{ kind: "request_refused", delta: -1, why: "refused your request for a\nb", at: t0 }] };
  assert.match(describeRelation(refused, "Theo", t0 + MIN, scoring), /Lately: -1 refused your request for a b \(1 min ago\)\./u);
  const earlier: Relation = { ...fresh(), ledger: [{ kind: "earlier", delta: 0, why: "wary: he cheated", at: t0 }] };
  assert.match(describeRelation(earlier, "Theo", t0 + MIN, scoring), /Lately: "wary: he cheated" \(1 min ago\)\./u);
});

test("a model's score reason is cut to 200 characters before it is quoted", () => {
  const long: Relation = { ...fresh(), ledger: [{ kind: "nudge", delta: 1, why: "a".repeat(201), at: t0 }] };
  const text = describeRelation(long, "Theo", t0 + MIN, scoring);
  assert.ok(text.includes(`+1 "${"a".repeat(200)}" (`), text);
  assert.ok(!text.includes("a".repeat(201)), "the 201st character is cut");
});

test("saidList: a known id bare (minecraft: dropped), else quoted and cut at 40; the newest eight show", () => {
  const said = (item: string, count: number | null = null) => ({ item, count, at: t0 });
  assert.equal(saidList([said("oak_log"), said("minecraft:bread", 3), said("deep-vein riches")]), 'oak_log, bread x3, "deep-vein riches"');
  assert.equal(saidList([said("j".repeat(60))]), `"${"j".repeat(40)}"`);
  const ten = Array.from({ length: 10 }, (_, i) => said(`z${i}`));
  assert.equal(saidList(ten), Array.from({ length: 8 }, (_, i) => `"z${i + 2}"`).join(", "));
});

const v1Note = (over: object = {}) => JSON.stringify({
  partner: "Theo", feeling: -2, word: "wary", why: "he cheated",
  facts: fresh().facts, trades: [], saidHas: [], saidNeeds: [], lastDealt: t0 + 5, ...over,
});

test("v1 note migrated", () => {
  const r = parseRelationNote(v1Note());
  assert.equal(r?.score, -60);
  assert.equal(r?.scoredAt, t0 + 5);
  assert.deepEqual(r?.ledger, [{ kind: "earlier", delta: 0, why: "wary: he cheated", at: t0 + 5 }]);
  assert.deepEqual([r?.requests, r?.lastHurt], [[], null]);
  assert.equal(parseRelationNote(v1Note({ feeling: 3 }))?.score, 90);
});

test("v1 note with empty word has no earlier event", () => {
  const r = parseRelationNote(v1Note({ feeling: 0, word: "", why: "" }));
  assert.deepEqual([r?.score, r?.ledger], [0, []]);
  assert.ok(!Object.is(r?.score, -0));
});

test("v2 round trip", () => {
  const r = { ...ledgerFixture(), requests: [{ what: "5 oak_log", at: t0, inRange: true, agreed: false, heard: false }], lastHurt: t0 + 7 };
  assert.deepEqual(parseRelationNote(relationNote(r).note), r);
});

test("a v2 note with a broken ledger reads null, not as a v1 note", () => {
  assert.equal(parseRelationNote(JSON.stringify({ v: 2, ...ledgerFixture(), ledger: "x" })), null);
});

test("a v2 note without heard loads as not heard", () => {
  const note = JSON.parse(relationNote({ ...ledgerFixture(), requests: [{ what: "coal", at: t0, inRange: true, agreed: false, heard: true }] }).note) as { requests: Record<string, unknown>[] };
  delete note.requests[0]!.heard;
  assert.equal(parseRelationNote(JSON.stringify(note))?.requests[0]?.heard, false);
});

test("heard round-trips", () => {
  const r = { ...ledgerFixture(), requests: [{ what: "coal", at: t0, inRange: true, agreed: true, heard: true }] };
  assert.deepEqual(parseRelationNote(relationNote(r).note), r);
});

test("repeat times survive a note round trip; a note without them parses with none", () => {
  const r: Relation = { ...fresh(), repeats: { trade_done: [t0 + 1], gift_received: [t0 + 2, t0 + 3], order_followed: [t0 + 4], stock_given: [], request_helped: [t0 + 5] } };
  assert.deepEqual(parseRelationNote(relationNote(r).note)?.repeats, r.repeats);
  const { repeats: _repeats, ...old } = r;
  assert.deepEqual(parseRelationNote(JSON.stringify({ v: 2, ...old }))?.repeats, { trade_done: [], gift_received: [], order_followed: [], stock_given: [], request_helped: [] });
  // A note written before this change holds only the two keys it had: the three new ones default to none.
  const stored = { trade_done: [t0 + 1], gift_received: [] };
  assert.deepEqual(parseRelationNote(JSON.stringify({ v: 2, ...old, repeats: stored }))?.repeats, { ...stored, order_followed: [], stock_given: [], request_helped: [] });
});

test("every score kind round-trips through relationSchema", () => {
  const ledger = SCORE_KINDS.map((kind, i) => ({ kind, delta: i, why: `why ${kind}`, at: t0 + i }));
  const r: Relation = { ...fresh(), ledger };
  assert.deepEqual(parseRelationNote(relationNote(r).note)?.ledger, ledger);
});

const heldFixture = (over: Partial<Trade> = {}): Trade => ({
  ...failTrade(creditTrade(deal("them"), ingots, t0 + MIN).trade, t0 + 2 * MIN, "could not hand over 5 bread within 10 min"), ...over,
});

test("B1: an old note without handedBack and gaveSome parses with both empty, and a note round trip keeps them", () => {
  const old = { id: "a", partner: "Theo", give: [], get: [], first: "me", state: "cancelled", createdAt: 1, agreedAt: 1, receivedAt: null, gaveAt: null, received: [{ item: "iron_ingot", count: 2 }], endedAt: 5, brokenBy: null, late: false, note: "x" };
  const parsed = parseRelationNote(JSON.stringify({ v: 2, ...newRelation("Theo", 1, 0), trades: [old] }));
  assert.deepEqual([parsed?.trades[0]?.handedBack, parsed?.trades[0]?.gaveSome], [[], []]);
  const kept = withTrade(fresh(), heldFixture({ handedBack: [{ item: "iron_ingot", count: 2 }], gaveSome: [{ item: "bread", count: 1 }] }));
  assert.deepEqual(parseRelationNote(relationNote(kept).note), kept);
});

test("B1: a trade that ended with their payment held says so, after Open, for 60 min and not after", () => {
  const r = withTrade(fresh(), heldFixture());
  const text = describeRelation(r, "Theo", t0 + 12 * MIN, scoring);
  assert.match(text, /Theo handed over 5 iron_ingot for a trade that ended 10 min ago \(your give failed: could not hand over 5 bread within 10 min\); you handed over none of your 5 bread, and you have not given their 5 iron_ingot back\./u);
  assert.doesNotMatch(describeRelation(r, "Theo", t0 + 2 * MIN + 60 * MIN, scoring), /handed over 5 iron_ingot/u, "the window is over");
  const part = withTrade(fresh(), heldFixture({ gaveSome: [{ item: "bread", count: 2 }], handedBack: [{ item: "iron_ingot", count: 2 }] }));
  assert.match(describeRelation(part, "Theo", t0 + 3 * MIN, scoring), /Theo handed over 3 iron_ingot .*you handed over 2 bread of your 5 bread, and you have not given their 3 iron_ingot back\./u);
  const cancelled = withTrade(fresh(), cancelTrade(creditTrade(deal("them"), [{ item: "iron_ingot", count: 3 }], t0 + MIN).trade, t0 + 2 * MIN, "Theo cancelled"));
  assert.match(describeRelation(cancelled, "Theo", t0 + 3 * MIN, scoring), /Theo handed over 3 iron_ingot for a trade that ended 1 min ago \(cancelled: Theo cancelled\); you handed over none of your 5 bread/u);
});

test("B1: a trade I gave on, one given back, and a done one show no held-payment line", () => {
  const gave = withTrade(fresh(), { ...heldFixture(), gaveAt: t0 + 3 * MIN });
  assert.doesNotMatch(describeRelation(gave, "Theo", t0 + 4 * MIN, scoring), /handed over 5 iron_ingot/u);
  const back = withTrade(fresh(), heldFixture({ handedBack: ingots }));
  assert.doesNotMatch(describeRelation(back, "Theo", t0 + 4 * MIN, scoring), /not given their/u);
});

test("B1: four newer ended trades do not prune a held one inside the window, and do after it", () => {
  const newer = (n: number): Trade => ({ ...cancelTrade(deal("me", { now: t0 + n * MIN }), t0 + (10 + n) * MIN, "no answer"), id: `n${n}` });
  const window = (now: number) => ({ now, ms: 60 * MIN });
  let r = withTrade(fresh(), heldFixture(), window(t0 + 2 * MIN));
  for (const n of [1, 2, 3, 4]) r = withTrade(r, newer(n), window(t0 + (10 + n) * MIN));
  assert.ok(r.trades.some((t) => t.state === "broken"), "the held trade is kept");
  assert.equal(r.trades.length, 4, "the held one and the last three ended ones");
  r = withTrade(r, newer(5), window(t0 + 2 * MIN + 61 * MIN));
  assert.ok(!r.trades.some((t) => t.state === "broken"), "pruned as any ended trade once the window is over");
});

test("B2 review: a trade the partner ended after I paid reads as ended with their note, not as a missed deadline", () => {
  const ended = withTrade(fresh(), { ...markGave(deal("me"), t0), state: "broken", brokenBy: "them", endedAt: t0 + MIN, note: "Theo cancelled; they paid 0 of 5 iron_ingot" });
  const text = describeRelation(ended, "Theo", t0 + 2 * MIN, scoring);
  assert.match(text, /the trade with Theo ended \(Theo cancelled; they paid 0 of 5 iron_ingot\); Theo still owes 5 iron_ingot/u);
  assert.doesNotMatch(text, /in time/u);
});
