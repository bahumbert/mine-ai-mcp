import assert from "node:assert/strict";
import test from "node:test";
import type { TradeDecision } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime, testPersona, testScoring } from "../testing.ts";
import { type BoardOffer, type BoardPeer, TradeBoard } from "./board.ts";
import { RelationBook } from "./book.ts";
import { TradeController } from "./controller.ts";
import type { Handoff } from "./handoff.ts";
import { openRequest } from "./requests.ts";
import type { ItemCount, RelationEvent, TradeSettings } from "./types.ts";

const t0 = 1_000_000;
const settings: TradeSettings = { payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32 };
const bread = (count: number): ItemCount[] => [{ item: "bread", count }];
const logs = (count: number): ItemCount[] => [{ item: "oak_log", count }];
const state = { now: t0 };

function bot(self: string, board: TradeBoard | undefined) {
  const handoffs: Handoff[] = [];
  const lines: string[] = [];
  const notes: string[] = [];
  const scored: RelationEvent[] = [];
  const book = new RelationBook({ save: async () => {}, remove: async () => {}, now: () => state.now, log: (l) => lines.push(l), scoring: testScoring() });
  const c = new TradeController({
    self, persona: testPersona(), book, settings, now: () => state.now, wallNow: () => state.now, takeHandoff: (h) => { if (h.kind === "give") handoffs.push(h); },
    journal: (e) => { if ("note" in e) notes.push(e.note); else scored.push(e); }, log: (l) => lines.push(l), ...(board !== undefined && { board }),
  });
  const snapshot = (inventory: BotSnapshot["inventory"] = [{ name: "bread", count: 10 }, { name: "oak_log", count: 10 }]): BotSnapshot => ({ ...new FakeRuntime().snapshot, inventory, players: ["Finn", "Ayla", "Theo", "Lena"].map((username) => ({ username, position: { x: 2, y: 64, z: 0 } })) });
  const latest = (partner: string) => book.get(partner)?.trades.at(-1);
  return { c, book, handoffs, lines, notes, scored, snapshot, latest };
}

const propose = (give: ItemCount[], get: ItemCount[], first: "me" | "them" = "me"): TradeDecision => ({ action: "propose", give, get, first });
const accept = (give: ItemCount[], get: ItemCount[], first: "me" | "them" = "me"): TradeDecision => ({ action: "accept", give, get, first });

function pair() {
  const board = new TradeBoard();
  return { board, finn: bot("Finn", board), ayla: bot("Ayla", board) };
}

test("an accept with other terms takes the proposer's terms, mirrored, under the proposer's id", async () => {
  const { finn, ayla } = pair();
  const id = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  assert.equal(await ayla.c.onDecision(accept(logs(1), bread(1)), "Finn", ayla.snapshot()), id, "the proposer's id");
  await finn.c.settled();
  for (const trade of [finn.latest("Ayla")!, ayla.latest("Finn")!]) assert.equal(trade.state, "agreed");
  assert.equal(finn.latest("Ayla")!.id, ayla.latest("Finn")!.id);
  assert.deepEqual(ayla.latest("Finn")!.give, logs(8));
  assert.deepEqual(ayla.latest("Finn")!.get, bread(8));
  assert.deepEqual(finn.latest("Ayla")!.give, bread(8));
  assert.ok(ayla.lines.some((line) => /terms taken from Finn's offer/u.test(line)));
  assert.equal(finn.handoffs.length, 1, "Finn goes first: his give starts");
  assert.deepEqual(finn.handoffs[0]?.kind === "give" ? finn.handoffs[0].items : null, bread(8));
});

test("an accept with the proposer's own terms logs no change", async () => {
  const { finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot());
  assert.ok(!ayla.lines.some((line) => /terms taken/u.test(line)));
});

test("an accept the accepter cannot pay is refused with the proposer's terms and the proposal stays open", async () => {
  const { board, finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  const poor = ayla.snapshot([{ name: "bread", count: 10 }, { name: "oak_log", count: 3 }]);
  assert.match(ayla.c.checkDecision(accept(logs(1), bread(1)), "Finn", poor) ?? "", /carry 3 oak_log, not 8/u);
  assert.equal(ayla.c.checkDecision(accept(logs(1), bread(1)), "Finn", ayla.snapshot()), null, "carrying enough for his terms passes, whatever the model wrote");
  assert.notEqual(board.offerFrom("Finn", "Ayla"), undefined);
  assert.equal(finn.latest("Ayla")!.state, "proposed");
});

test("my accept with no proposal to me becomes a counter-offer; the partner's accept closes it on both sides", async () => {
  const { board, finn, ayla } = pair();
  // Lena offered in words only: Theo's accept is all there is.
  const theo = bot("Theo", board);
  const lena = bot("Lena", board);
  const id = await theo.c.onDecision(accept(logs(2), bread(2)), "Lena", theo.snapshot());
  assert.equal(theo.latest("Lena")!.state, "proposed");
  assert.equal(lena.latest("Theo"), undefined, "Lena has nothing yet");
  assert.equal(board.offerFrom("Theo", "Lena")?.id, id);
  assert.equal(await lena.c.onDecision(accept(bread(2), logs(2)), "Theo", lena.snapshot()), id);
  await theo.c.settled();
  assert.equal(theo.latest("Lena")!.state, "agreed");
  assert.equal(lena.latest("Theo")!.state, "agreed");
  assert.equal(lena.latest("Theo")!.id, id);
  assert.equal(board.offerFrom("Theo", "Lena"), undefined);
  assert.equal(finn.latest("Ayla"), undefined);
  void ayla;
});

test("two proposals that cross: the older stands, the newer is dropped with a log line", async () => {
  const { board, finn, ayla } = pair();
  const kept = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  assert.equal(await ayla.c.onDecision(propose(logs(3), bread(3)), "Finn", ayla.snapshot()), null);
  assert.equal(ayla.latest("Finn"), undefined, "nothing recorded");
  assert.ok(ayla.lines.some((line) => /proposal to Finn dropped.*older/u.test(line)));
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, kept);
  assert.equal(board.offerFrom("Ayla", "Finn"), undefined);
});

test("a decline cancels the proposer's record and clears the board", async () => {
  const { board, finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await ayla.c.onDecision({ action: "decline", give: [], get: [], first: "me" }, "Finn", ayla.snapshot());
  await finn.c.settled();
  assert.equal(finn.latest("Ayla")!.state, "cancelled");
  assert.match(finn.latest("Ayla")!.note, /Ayla declined/u);
  assert.equal(board.offerFrom("Finn", "Ayla"), undefined);
});

test("a proposer who cancels clears the board: a later accept is a counter-offer, not an agreement on a dead trade", async () => {
  const { board, finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await finn.c.onDecision({ action: "cancel", give: [], get: [], first: "me" }, "Ayla", finn.snapshot());
  assert.equal(board.offerFrom("Finn", "Ayla"), undefined);
  await ayla.c.onDecision(accept(logs(1), bread(1)), "Finn", ayla.snapshot());
  assert.equal(ayla.latest("Finn")!.state, "proposed");
  assert.equal(finn.latest("Ayla")!.state, "cancelled");
});

test("a proposal that ran out of time leaves the board", async () => {
  const { board, finn } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  state.now += 4 * 60_000;
  await finn.c.tick(finn.snapshot(), new Set(), new AbortController().signal);
  assert.equal(finn.latest("Ayla")!.state, "cancelled");
  assert.equal(board.offerFrom("Finn", "Ayla"), undefined);
  state.now = t0;
});

test("a partner who is not a bot of this brain: no board entry, the accept is the agreement as before", async () => {
  const { board, ayla } = pair();
  await ayla.c.onDecision(propose(bread(2), logs(2)), "Steve", ayla.snapshot());
  assert.equal(board.offerFrom("Ayla", "Steve"), undefined);
  await ayla.c.onDecision(accept(bread(2), logs(2)), "Steve", ayla.snapshot());
  assert.equal(ayla.latest("Steve")!.state, "agreed");
  const other = bot("Zed", board);
  await other.c.onDecision(accept(bread(1), logs(1)), "Steve", other.snapshot());
  assert.equal(other.latest("Steve")!.state, "agreed");
});

test("after a restart the board is empty and the books keep their records: an accept is a counter-offer", async () => {
  const { finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  const fresh = new TradeBoard();
  bot("Finn", fresh);
  const restarted = bot("Ayla", fresh);
  await restarted.c.onDecision(accept(logs(1), bread(1)), "Finn", restarted.snapshot());
  assert.equal(restarted.latest("Finn")!.state, "proposed");
  assert.equal(finn.latest("Ayla")!.state, "proposed", "Finn's record is untouched");
  void ayla;
});

const signal = new AbortController().signal;
const withGains = (s: BotSnapshot, name: string, count: number): BotSnapshot => ({ ...s, inventory: [...s.inventory, { name, count }], players: [{ username: "Finn", position: s.position }] });

/** Finn proposed 8 bread for 8 logs, going first, and Ayla accepted: Ayla's record runs to `done`. */
async function ayla8LogsDone(finn: ReturnType<typeof bot>, ayla: ReturnType<typeof bot>): Promise<string> {
  const id = (await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot()))!;
  const before = ayla.snapshot();
  await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", before);
  await ayla.c.tick(before, new Set(), signal);
  state.now += 1_000;
  await ayla.c.tick(withGains(before, "bread", 8), new Set(), signal);
  await ayla.c.handoffEnded(id, "done", "gave");
  assert.equal(ayla.latest("Finn")!.state, "done");
  return id;
}

test("F9: Ayla's late accept of the swap that was just done is no counter-offer: no record, nothing on the board", async () => {
  state.now = t0;
  const { board, finn, ayla } = pair();
  await ayla8LogsDone(finn, ayla);
  state.now += 3_500;
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot()), null);
  assert.equal(ayla.book.get("Finn")!.trades.length, 1);
  assert.equal(board.offerFrom("Ayla", "Finn"), undefined);
  assert.ok(ayla.lines.some((l) => /a accept of Finn ignored, it repeats/u.test(l)));
  state.now = t0;
});

// Live t27a-t27f (2026-12-22): "I'm handing over the bread now!", said by the partner bot after the trade was done, was answered with an accept:
// all 16 counter-offers within 2 min of a done trade, 4 of them with the amounts wrong ("3 bread" for the 1 bread agreed).
for (const [name, terms] of [["the same terms", accept(logs(8), bread(8), "them")], ["other amounts of the same items", accept(logs(7), bread(3), "them")]] as const) {
  test(`an accept of a line a bot said after the trade was done, with no offer of it on the board, is no counter-offer: ${name}`, async () => {
    state.now = t0;
    const { board, finn, ayla } = pair();
    const id = await ayla8LogsDone(finn, ayla);
    state.now += 10_000;
    const late = { heardAt: state.now - 3_000 };
    assert.equal(ayla.c.restatement(terms, "Finn", { afterRefusal: false, ...late })?.id, id, "the reply loses its trade, and its order is no new one");
    assert.equal(await ayla.c.onDecision(terms, "Finn", ayla.snapshot(), late), null);
    assert.equal(ayla.book.get("Finn")!.trades.length, 1);
    assert.equal(board.offerFrom("Ayla", "Finn"), undefined);
    state.now = t0;
  });
}

test("after a done trade a new swap still opens: another item, the items the other way round, my own proposal, or an offer of the partner on the board", async () => {
  const coal: ItemCount[] = [{ item: "coal", count: 1 }];
  for (const [name, decision, offered] of [["another item", accept(logs(8), [...bread(8), ...coal], "them"), false], ["the other way round", accept(bread(8), logs(8), "them"), false], ["my proposal, other amounts", propose(logs(7), bread(8), "them"), false], ["my proposal", propose(logs(8), bread(8), "them"), false], ["their offer", accept(logs(8), bread(8), "them"), true]] as const) {
    state.now = t0;
    const { board, finn, ayla } = pair();
    await ayla8LogsDone(finn, ayla);
    state.now += 10_000;
    if (offered) board.post({ id: "Finn-Ayla-new", proposer: "Finn", partner: "Ayla", give: bread(8), get: logs(8), first: "me", postedAt: state.now });
    const late = { heardAt: state.now - 3_000, ...(offered && { seenOfferId: "Finn-Ayla-new" }) };
    assert.equal(ayla.c.restatement(decision, "Finn", { afterRefusal: false, ...late }), undefined, name);
    assert.notEqual(await ayla.c.onDecision(decision, "Finn", ayla.snapshot(), late), null, name);
  }
  state.now = t0;
});

test("a player who asks for the same swap again after it was done is agreed with: a player has no board to offer on", async () => {
  state.now = t0;
  const board = new TradeBoard();
  const ayla = bot("Ayla", board);
  const id = (await ayla.c.onDecision(accept(logs(8), bread(8)), "Theo", ayla.snapshot(), { heardAt: t0 }))!;
  await ayla.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "done" as const, endedAt: t0 + 1_000 })) }));
  state.now += 10_000;
  const again = await ayla.c.onDecision(accept(logs(8), bread(8)), "Theo", ayla.snapshot(), { heardAt: state.now - 3_000 });
  assert.notEqual(again, null);
  assert.equal(ayla.latest("Theo")!.state, "agreed");
  assert.notEqual(ayla.book.get("Theo")!.trades.length, 1, `${id} and the new one`);
  state.now = t0;
});

test("F9: the same terms after 2 min 1 s are a counter-offer again", async () => {
  state.now = t0;
  const { board, finn, ayla } = pair();
  await ayla8LogsDone(finn, ayla);
  state.now += 2 * 60_000 + 1_000;
  const id = await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot());
  assert.notEqual(id, null);
  assert.equal(board.offerFrom("Ayla", "Finn")?.id, id);
  state.now = t0;
});

test("F9: a repeat ignored leaves no trace: a real new proposal from that partner right after is agreed and reaches done", async () => {
  state.now = t0;
  const { board, finn, ayla } = pair();
  await ayla8LogsDone(finn, ayla);
  state.now += 3_500;
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot()), null);
  // The partner's own, new proposal (posted straight on the board: Finn's controller would block a repeat of his own).
  board.post({ id: "Finn-Ayla-new", proposer: "Finn", partner: "Ayla", give: bread(8), get: logs(8), first: "me", postedAt: state.now });
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot()), "Finn-Ayla-new");
  assert.equal(ayla.latest("Finn")!.state, "agreed");
  const before = ayla.snapshot();
  await ayla.c.tick(before, new Set(), signal);
  state.now += 1_000;
  await ayla.c.tick(withGains(before, "bread", 8), new Set(), signal);
  await ayla.c.handoffEnded("Finn-Ayla-new", "done", "gave");
  assert.equal(ayla.latest("Finn")!.state, "done");
  assert.equal(ayla.book.get("Finn")!.trades.length, 2);
  state.now = t0;
});

const seenOf = (heardAt: number, seenOfferId?: string) => ({ heardAt, ...(seenOfferId !== undefined && { seenOfferId }) });

test("T3.1 a new proposal replaces my own open one to the same partner: the old one is cancelled 'replaced' and leaves the board", async () => {
  const { board, finn } = pair();
  const ids: (string | null)[] = [];
  for (const n of [8, 5, 2]) {
    ids.push(await finn.c.onDecision(propose(bread(n), logs(n)), "Ayla", finn.snapshot()));
    state.now += 1_000;
  }
  state.now = t0;
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(finn.book.get("Ayla")!.trades.map((t) => t.state), ["cancelled", "cancelled", "proposed"], "one open trade at the end");
  assert.equal(finn.notes.filter((n) => n === "replaced").length, 2);
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, ids[2]);
});

test("T3.1 race: the partner's accept lands before my replace step runs: the replace is refused and my agreed record follows", async () => {
  const { board, finn } = pair();
  const id = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  const replacing = finn.c.onDecision(propose(bread(2), logs(2)), "Ayla", finn.snapshot());
  board.accept(id!, "Ayla");
  assert.equal(await replacing, null);
  await finn.c.settled();
  assert.equal(finn.latest("Ayla")!.id, id);
  assert.equal(finn.latest("Ayla")!.state, "agreed");
  assert.equal(finn.book.get("Ayla")!.trades.length, 1, "no second proposal");
  assert.equal(board.offerFrom("Finn", "Ayla"), undefined);
  assert.ok(finn.lines.some((line) => line.includes(`already answered ${id}`)));
});

test("T3.1 a partner who is not a bot of this brain: the replace goes by the book alone", async () => {
  const { ayla } = pair();
  await ayla.c.onDecision(propose(bread(2), logs(2)), "Steve", ayla.snapshot());
  state.now += 1_000;
  await ayla.c.onDecision(propose(bread(3), logs(3)), "Steve", ayla.snapshot());
  state.now = t0;
  assert.deepEqual(ayla.book.get("Steve")!.trades.map((t) => [t.state, t.give[0]!.count]), [["cancelled", 2], ["proposed", 3]]);
  assert.equal(ayla.notes.filter((n) => n === "replaced").length, 1);
});

test("T3.1b an accept decided on an offer that was replaced since is refused; the new offer stays", async () => {
  const { board, finn, ayla } = pair();
  const old = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  state.now += 1_000;
  const fresh = await finn.c.onDecision(propose(bread(4), logs(4)), "Ayla", finn.snapshot());
  state.now = t0;
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot(), seenOf(t0, old!)), null);
  assert.equal(ayla.latest("Finn"), undefined);
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, fresh);
  assert.ok(ayla.lines.some((line) => line.includes(`Finn's offer changed since I read it (${old} -> ${fresh})`)));
});

test("T3.1b an accept of the offer the model read is agreed as before; an offer withdrawn since is refused too", async () => {
  const { board, finn, ayla } = pair();
  const id = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot(), seenOf(t0, id!)), id);
  const theo = bot("Theo", board);
  const gone = await finn.c.onDecision(propose(bread(1), logs(1)), "Theo", finn.snapshot());
  board.withdraw(gone!);
  assert.equal(await theo.c.onDecision(accept(logs(1), bread(1), "them"), "Finn", theo.snapshot(), seenOf(t0, gone!)), null);
  assert.ok(theo.lines.some((line) => /offer changed since I read it/u.test(line)));
});

test("T3.1b no offer seen and none now: the accept is the counter-offer it was", async () => {
  const { board } = pair();
  const theo = bot("Theo", board);
  bot("Lena", board);
  const id = await theo.c.onDecision(accept(logs(2), bread(2)), "Lena", theo.snapshot(), seenOf(t0));
  assert.equal(theo.latest("Lena")!.id, id);
  assert.equal(theo.latest("Lena")!.state, "proposed");
});

test("T3.2 s3h: an accept the partner cannot cover is told to propose what it carries, and that proposal counters the offer", async () => {
  const { board, finn, ayla } = pair();
  const offer = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  const poor = ayla.snapshot([{ name: "oak_log", count: 5 }]);
  assert.match(ayla.c.checkDecision(accept(logs(1), bread(1)), "Finn", poor) ?? "", /you carry 5 oak_log, not 8: you may propose 5 instead$/u);
  const countered = await ayla.c.onDecision(propose(logs(5), bread(5), "them"), "Finn", poor, seenOf(t0, offer!));
  await finn.c.settled();
  assert.notEqual(countered, null);
  assert.equal(board.offerFrom("Finn", "Ayla"), undefined, "their offer is declined");
  assert.equal(board.offerFrom("Ayla", "Finn")?.id, countered);
  assert.equal(finn.latest("Ayla")!.state, "cancelled");
  assert.match(finn.latest("Ayla")!.note, /countered/u);
  assert.ok(ayla.lines.some((line) => /counter-offer to Finn.*declined/u.test(line)));
});

test("a proposal that says the same swap as their open offer agrees it on both sides, whether I read the offer or they crossed", async () => {
  for (const read of [true, false]) {
    const { board, finn, ayla } = pair();
    const offer = await finn.c.onDecision(propose([...bread(8), { item: "stick", count: 2 }], logs(8)), "Ayla", finn.snapshot([{ name: "bread", count: 10 }, { name: "stick", count: 2 }]));
    const mine = propose(logs(8), [{ item: "stick", count: 2 }, ...bread(8)], "them");
    assert.equal(await ayla.c.onDecision(mine, "Finn", ayla.snapshot(), read ? seenOf(t0, offer!) : seenOf(t0 - 1)), offer, "the offer's id");
    await finn.c.settled();
    assert.deepEqual([finn.latest("Ayla")!.state, ayla.latest("Finn")!.state], ["agreed", "agreed"]);
    assert.equal(ayla.latest("Finn")!.id, offer);
    assert.equal(ayla.book.get("Finn")!.trades.length, 1);
    assert.equal(board.offerFrom("Finn", "Ayla") ?? board.offerFrom("Ayla", "Finn"), undefined);
  }
});

test("the same swap with both going first is agreed on the offer's terms; with me asking them to go first instead it stays a counter-offer", async () => {
  const both = pair();
  const id = await both.finn.c.onDecision(propose(bread(8), logs(8), "me"), "Ayla", both.finn.snapshot());
  assert.equal(await both.ayla.c.onDecision(propose(logs(8), bread(8), "me"), "Finn", both.ayla.snapshot(), seenOf(t0, id!)), id);
  assert.equal(both.ayla.latest("Finn")!.first, "them", "Finn offered to go first");

  const asked = pair();
  const offer = await asked.finn.c.onDecision(propose(bread(8), logs(8), "them"), "Ayla", asked.finn.snapshot());
  const counter = await asked.ayla.c.onDecision(propose(logs(8), bread(8), "them"), "Finn", asked.ayla.snapshot(), seenOf(t0, offer!));
  await asked.finn.c.settled();
  assert.equal(asked.ayla.latest("Finn")!.state, "proposed");
  assert.equal(asked.board.offerFrom("Ayla", "Finn")?.id, counter);
  assert.equal(asked.finn.latest("Ayla")!.state, "cancelled");
});

test("a proposal with one count changed is still a counter-offer", async () => {
  const { finn, ayla } = pair();
  const offer = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await ayla.c.onDecision(propose(logs(7), bread(8), "them"), "Finn", ayla.snapshot(), seenOf(t0, offer!));
  assert.equal(ayla.latest("Finn")!.state, "proposed");
});

test("T3.2 a crossing (their offer posted after the line I answered was heard) keeps the drop", async () => {
  const { board, finn, ayla } = pair();
  state.now = t0 + 5_000;
  const kept = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  assert.equal(await ayla.c.onDecision(propose(logs(3), bread(3)), "Finn", ayla.snapshot(), seenOf(t0)), null);
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, kept);
  assert.ok(ayla.lines.some((line) => /proposal to Finn dropped.*older/u.test(line)));
  state.now = t0;
});

test("T3.2 both sides counter at once: one offer is left on the board", async () => {
  const { board, finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await ayla.c.onDecision(propose(logs(5), bread(5)), "Finn", ayla.snapshot(), seenOf(t0));
  await finn.c.settled();
  const third = await finn.c.onDecision(propose(bread(4), logs(4)), "Ayla", finn.snapshot(), seenOf(t0));
  await ayla.c.settled();
  assert.notEqual(third, null);
  assert.equal(board.offerFrom("Ayla", "Finn"), undefined, "Ayla's counter was countered");
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, third);
  assert.equal(finn.book.get("Ayla")!.trades.filter((t) => t.state === "proposed").length, 1);
  assert.equal(ayla.book.get("Finn")!.trades.filter((t) => t.state === "proposed").length, 0);
});

test("T3.1 the same proposal restated keeps the open one and its id: the partner's accept on that id still lands", async () => {
  const { finn, ayla } = pair();
  const id = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  state.now += 5_000;
  assert.equal(await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot()), id);
  assert.equal(finn.book.get("Ayla")!.trades.length, 1, "nothing replaced");
  assert.equal(await ayla.c.onDecision(accept(logs(8), bread(8), "them"), "Finn", ayla.snapshot(), seenOf(t0, id!)), id);
  state.now = t0;
});

test("T3.1 a replace keeps what the partner already took outside the hand-off, once", async () => {
  const { finn } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  await finn.c.gaveOutside("Ayla", "bread", 5);
  state.now += 5_000;
  const fresh = await finn.c.onDecision(propose(bread(8), logs(4)), "Ayla", finn.snapshot());
  state.now = t0;
  assert.deepEqual(finn.c.leftToGive(fresh!), bread(3));
});

test("T3.2 a counter while my own proposal to them is open: mine is replaced first, their offer declined, one proposal left", async () => {
  const { board, finn, ayla } = pair();
  await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  board.post({ id: "Ayla-Finn-x", proposer: "Ayla", partner: "Finn", give: logs(5), get: bread(5), first: "me", postedAt: t0 });
  state.now += 5_000;
  const counter = await finn.c.onDecision(propose(bread(4), logs(4)), "Ayla", finn.snapshot(), seenOf(t0));
  state.now = t0;
  assert.notEqual(counter, null);
  assert.equal(board.offerFrom("Ayla", "Finn"), undefined, "their offer is declined");
  assert.equal(board.offerFrom("Finn", "Ayla")?.id, counter);
  assert.deepEqual(finn.book.get("Ayla")!.trades.map((t) => t.state), ["cancelled", "proposed"]);
  assert.equal(ayla.latest("Finn"), undefined);
});

test("T3.2 an offer the model read counters even when it was stamped after the line was heard", async () => {
  const { board, finn, ayla } = pair();
  state.now = t0 + 5_000;
  const offer = await finn.c.onDecision(propose(bread(8), logs(8)), "Ayla", finn.snapshot());
  const countered = await ayla.c.onDecision(propose(logs(3), bread(3)), "Finn", ayla.snapshot(), seenOf(t0, offer!));
  assert.notEqual(countered, null);
  assert.equal(board.offerFrom("Ayla", "Finn")?.id, countered);
  state.now = t0;
});

// B2: the end of an agreed trade reaches the partner bot (plan 2026-11-02 trade-payment-and-owed-items).
const cancelDecision: TradeDecision = { action: "cancel", give: [], get: [], first: "me" };
const noSignal = new AbortController().signal;
const heldLineOf = (b: ReturnType<typeof bot>, partner: string): string => b.book.summaries([partner])[0] ?? "";

/** Finn proposes (he gives 8 bread, Ayla gives 8 oak_log), Ayla accepts; `firstFinn` says who gives first. */
async function agreed(board: TradeBoard, firstFinn: boolean) {
  const finn = bot("Finn", board);
  const ayla = bot("Ayla", board);
  const id = (await finn.c.onDecision(propose(bread(8), logs(8), firstFinn ? "me" : "them"), "Ayla", finn.snapshot()))!;
  await ayla.c.onDecision(accept(logs(8), bread(8), firstFinn ? "them" : "me"), "Finn", ayla.snapshot());
  await finn.c.settled();
  return { finn, ayla, id };
}

/** Finn gave first and Ayla saw the payment: her trade is `they_gave`, her give is taken. */
async function finnPaidAylaSawIt(board: TradeBoard) {
  const t = await agreed(board, true);
  await t.finn.c.handoffEnded(t.id, "done", "gave 8 bread");
  await t.ayla.c.tick(t.ayla.snapshot(), new Set(), noSignal);
  state.now += 1_000;
  await t.ayla.c.tick(t.ayla.snapshot([{ name: "bread", count: 18 }, { name: "oak_log", count: 10 }]), new Set(), noSignal);
  return t;
}

test("B2 s3l: Finn paid, Ayla saw it, Finn cancels: Ayla's trade is cancelled, no give is taken after, her block says she holds the payment", async () => {
  const board = new TradeBoard();
  const { finn, ayla, id } = await finnPaidAylaSawIt(board);
  assert.equal(ayla.latest("Finn")!.state, "they_gave");
  assert.equal(ayla.handoffs.length, 1);
  await finn.c.onDecision(cancelDecision, "Ayla", finn.snapshot());
  await ayla.c.settled();
  assert.deepEqual([ayla.latest("Finn")!.state, ayla.latest("Finn")!.note], ["cancelled", "Finn cancelled"]);
  assert.match(heldLineOf(ayla, "Finn"), /Finn handed over 8 bread for a trade that ended 0 min ago \(cancelled: Finn cancelled\); you handed over none of your 8 oak_log/u);
  state.now += 60_000;
  await ayla.c.tick(ayla.snapshot(), new Set(), noSignal);
  assert.equal(ayla.handoffs.length, 1, "no give is taken for the ended trade");
  assert.equal(ayla.c.checkDecision(propose(logs(2), bread(2)), "Finn", ayla.snapshot()), null, "a new proposal to the partner is allowed");
  assert.equal(finn.latest("Ayla")!.id, id);
});

test("B2: Finn paid first and Ayla gave nothing yet: Finn cancels, Ayla's i_gave trade is broken by him, and a late payment closes it done late", async () => {
  const board = new TradeBoard();
  const { finn, ayla, id } = await agreed(board, false);
  await ayla.c.handoffEnded(id, "done", "gave 8 oak_log");
  assert.equal(ayla.latest("Finn")!.state, "i_gave");
  await finn.c.onDecision(cancelDecision, "Ayla", finn.snapshot());
  await ayla.c.settled();
  const broken = ayla.latest("Finn")!;
  assert.deepEqual([broken.state, broken.brokenBy, broken.note], ["broken", "them", "Finn cancelled; they paid 0 of 8 bread"]);
  assert.equal(ayla.book.get("Finn")!.facts.promisesBroken, 1);
  await ayla.c.tick(ayla.snapshot(), new Set(), noSignal);
  state.now += 1_000;
  await ayla.c.tick(ayla.snapshot([{ name: "bread", count: 18 }, { name: "oak_log", count: 10 }]), new Set(), noSignal);
  assert.deepEqual([ayla.latest("Finn")!.state, ayla.latest("Finn")!.late], ["done", true]);
  assert.deepEqual([ayla.book.get("Finn")!.facts.promisesBroken, ayla.book.get("Finn")!.facts.keptLate], [0, 1]);
});

test("B2: both sides cancel at once: both stay cancelled by their own word and neither tells the other back", async () => {
  const told: string[] = [];
  const board = new (class extends TradeBoard { override tradeEnded(...args: Parameters<TradeBoard["tradeEnded"]>): void { told.push(`${args[1]}>${args[2]}`); super.tradeEnded(...args); } })();
  const { finn, ayla } = await agreed(board, true);
  await Promise.all([finn.c.onDecision(cancelDecision, "Ayla", finn.snapshot()), ayla.c.onDecision(cancelDecision, "Finn", ayla.snapshot())]);
  await Promise.all([finn.c.settled(), ayla.c.settled()]);
  assert.deepEqual([finn.latest("Ayla")!.note, ayla.latest("Finn")!.note], ["I cancelled", "I cancelled"]);
  assert.deepEqual(told.sort(), ["Ayla>Finn", "Finn>Ayla"], "one tell each, none back");
});

test("B2: a toss taken after the partner cancelled sets gaveAt on the ended trade: no held-payment line", async () => {
  const board = new TradeBoard();
  const { finn, ayla, id } = await finnPaidAylaSawIt(board);
  await finn.c.onDecision(cancelDecision, "Ayla", finn.snapshot());
  await ayla.c.settled();
  await ayla.c.handoffEnded(id, "done", "gave 8 oak_log to Finn");
  const ended = ayla.latest("Finn")!;
  assert.deepEqual([ended.state, ended.gaveAt, ended.gaveSome], ["cancelled", state.now, logs(8)]);
  assert.doesNotMatch(heldLineOf(ayla, "Finn"), /handed over 8 bread/u);
});

test("B2: a book write that throws in the receiver is logged by the board, and the trade stays as it was", async () => {
  const boardLines: string[] = [];
  const board = new TradeBoard((l) => boardLines.push(l));
  const { finn, ayla } = await finnPaidAylaSawIt(board);
  ayla.book.update = () => Promise.reject(new Error("disk full"));
  await finn.c.onDecision(cancelDecision, "Ayla", finn.snapshot());
  await ayla.c.settled().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(boardLines.some((l) => /could not tell Ayla.*disk full/u.test(l)), boardLines.join("\n"));
  assert.equal(ayla.latest("Finn")!.state, "they_gave");
});

test("B2: a tell for another id, from a stranger, or to a player outside the brain changes nothing and says why", async () => {
  const board = new TradeBoard();
  const { ayla, id } = await agreed(board, true);
  board.tradeEnded("Finn-Ayla-0", "Finn", "Ayla", "cancelled");
  board.tradeEnded(id, "Theo", "Ayla", "cancelled");
  board.tradeEnded(id, "Finn", "Zed", "cancelled");
  await ayla.c.settled();
  assert.equal(ayla.latest("Finn")!.state, "agreed");
  assert.ok(ayla.lines.some((l) => l.includes("Finn-Ayla-0") && /no trade/u.test(l)), ayla.lines.join("\n"));
  assert.ok(ayla.lines.some((l) => /Theo/u.test(l) && /not my partner/u.test(l)), ayla.lines.join("\n"));
});

test("B2: Ayla's give breaks after its tries: Finn's i_gave trade is broken by her at once, with her word as the note", async () => {
  const board = new TradeBoard();
  const { finn, ayla, id } = await finnPaidAylaSawIt(board);
  await finn.c.settled();
  assert.equal(finn.latest("Ayla")!.state, "i_gave");
  await ayla.c.handoffEnded(id, "not_taken", "Finn did not take 8 oak_log");
  await ayla.c.handoffEnded(id, "not_taken", "Finn did not take 8 oak_log");
  await finn.c.settled();
  const broken = finn.latest("Ayla")!;
  assert.deepEqual([broken.state, broken.brokenBy, broken.note], ["broken", "them", "Ayla broke it; they paid 0 of 8 oak_log"]);
  assert.equal(finn.book.get("Ayla")!.facts.promisesBroken, 1);
});

test("B2: re-agreed after a tell, the new payment credits the new trade; the old one stays broken by them", async () => {
  const board = new TradeBoard();
  const { finn, ayla, id } = await finnPaidAylaSawIt(board);
  await ayla.c.handoffEnded(id, "items_gone", "I no longer carry 8 oak_log");
  await finn.c.settled();
  assert.equal(finn.latest("Ayla")!.state, "broken");
  const again = (await finn.c.onDecision(propose(bread(8), logs(8), "them"), "Ayla", finn.snapshot()))!;
  await ayla.c.onDecision(accept(logs(8), bread(8), "me"), "Finn", ayla.snapshot());
  await finn.c.settled();
  await finn.c.tick(finn.snapshot(), new Set(), noSignal);
  state.now += 1_000;
  await finn.c.tick(finn.snapshot([{ name: "bread", count: 10 }, { name: "oak_log", count: 18 }]), new Set(), noSignal);
  const trades = finn.book.get("Ayla")!.trades;
  assert.deepEqual(trades.find((t) => t.id === again)!.received, logs(8), "the new trade took the payment");
  assert.deepEqual(trades.find((t) => t.id === id)!.received, [], "the broken one did not");
});

test("B2 review: a tell for a real trade of mine with another partner ends nothing", async () => {
  const board = new TradeBoard();
  const { ayla } = await agreed(board, true);
  const theo = bot("Theo", board);
  const other = (await theo.c.onDecision(propose(bread(1), logs(1)), "Ayla", theo.snapshot()))!;
  await ayla.c.onDecision(accept(logs(1), bread(1), "them"), "Theo", ayla.snapshot());
  board.tradeEnded(other, "Finn", "Ayla", "cancelled");
  await ayla.c.settled();
  assert.equal(ayla.latest("Theo")!.state, "agreed");
  assert.ok(ayla.lines.some((l) => /Finn says .* not my partner/u.test(l)), ayla.lines.join("\n"));
});

test("A6: a gift asked by a bot of this brain stays a board proposal for its accept", async () => {
  const { board, finn, ayla } = pair();
  const id = await ayla.c.onDecision(propose(bread(1), []), "Finn", ayla.snapshot(), { heardAt: 1, asked: true });
  assert.equal(ayla.latest("Finn")!.state, "proposed", "not agreed on her side alone");
  assert.equal(board.offerFrom("Ayla", "Finn")?.id, id);
  assert.deepEqual(ayla.handoffs, []);
  assert.equal(await finn.c.onDecision(accept([], bread(1)), "Ayla", finn.snapshot()), id);
  await ayla.c.settled();
  for (const trade of [ayla.latest("Finn")!, finn.latest("Ayla")!]) assert.equal(trade.state, "agreed");
  assert.equal(ayla.handoffs.length, 1, "her give starts on the board accept");
});

test("a gift to a bot of this brain whose give is not taken twice ends cancelled on both sides, no failure to pay (spec D3)", async () => {
  const { finn, ayla } = pair();
  const id = (await ayla.c.onDecision(propose(bread(1), []), "Finn", ayla.snapshot(), { heardAt: 1, asked: true }))!;
  await finn.c.onDecision(accept([], bread(1)), "Ayla", finn.snapshot());
  await ayla.c.settled();
  await ayla.c.handoffEnded(id, "not_taken", "Finn did not take 1 bread");
  await ayla.c.handoffEnded(id, "not_taken", "Finn did not take 1 bread");
  await finn.c.settled();
  for (const trade of [ayla.latest("Finn")!, finn.latest("Ayla")!]) assert.equal(trade.state, "cancelled");
  assert.equal(ayla.book.get("Finn")!.facts.iFailedToPay, 0);
});

/** A board peer that writes down what it is told; its trade records are not needed here. */
function recordingPeer(): { peer: BoardPeer; told: string[][] } {
  const told: string[][] = [];
  const peer: BoardPeer = {
    offerAccepted: async (id, by) => { told.push(["accepted", id, by]); },
    offerDeclined: async (id, by, why) => { told.push(["declined", id, by, why]); },
    partnerEnded: async () => undefined,
    receivedFor: () => null,
    cannotReach: async () => undefined,
    waitsAt: async () => undefined,
    onItsWay: async () => undefined,
    askAnswered: async () => undefined,
    ownChest: async () => null,
    leftInChest: async () => undefined,
  };
  return { peer, told };
}

const offer = (id: string, proposer: string, partner: string): BoardOffer => ({ id, proposer, partner, give: bread(8), get: logs(8), first: "me", postedAt: t0 });

test("leave keeps the leaver's open ask on the board, and its end signal unaborted (the join of main's ask to all and the collaboration track's leave)", () => {
  const board = new TradeBoard();
  board.join("Ayla", recordingPeer().peer);
  board.join("Brea", recordingPeer().peer);
  const ask = { from: "Brea", want: ["bread"], offer: logs(8), place: { x: 0, y: 64, z: 0 } };
  board.postAsk(ask);
  const end = board.askEndSignal(ask);
  board.leave("Brea");
  assert.equal(board.isLocal("Brea"), false);
  assert.equal(board.askFrom("Brea"), ask);
  assert.deepEqual(board.openAsks(), [ask]);
  assert.equal(end.aborted, false);
});

test("leave declines the proposals a leaver was asked, drops its own, and takes it off the board", () => {
  const board = new TradeBoard();
  const ayla = recordingPeer();
  const brea = recordingPeer();
  board.join("Ayla", ayla.peer);
  board.join("Brea", brea.peer);
  board.post(offer("Ayla-Brea-1", "Ayla", "Brea"));
  board.post(offer("Brea-Ayla-1", "Brea", "Ayla"));
  board.leave("Brea");
  assert.equal(board.isLocal("Brea"), false);
  assert.equal(board.offerFrom("Brea", "Ayla"), undefined, "its own proposal is gone");
  assert.equal(board.offerFrom("Ayla", "Brea"), undefined, "a proposal to it is declined");
  assert.deepEqual(ayla.told, [["declined", "Ayla-Brea-1", "Brea", "left the game"]]);
  assert.deepEqual(brea.told, [], "the leaver is not told of its own proposals");
  board.join("Brea", recordingPeer().peer);
  assert.equal(board.isLocal("Brea"), true, "a character that left can join again");
  board.post(offer("Ayla-Brea-2", "Ayla", "Brea"));
  assert.notEqual(board.offerFrom("Ayla", "Brea"), undefined);
});

test("leave matches the name without case, and an unknown name leaves the board as it is", () => {
  const board = new TradeBoard();
  const ayla = recordingPeer();
  const brea = recordingPeer();
  board.join("Ayla", ayla.peer);
  board.join("Brea", brea.peer);
  board.post(offer("Ayla-Brea-1", "Ayla", "Brea"));
  board.post(offer("Brea-Ayla-2", "Brea", "Ayla"));
  board.leave("Ghost");
  assert.equal(board.isLocal("Ayla"), true);
  assert.notEqual(board.offerFrom("Ayla", "Brea"), undefined, "an unknown name answers nothing");
  board.leave("brea");
  assert.equal(board.isLocal("Brea"), false);
  assert.equal(board.offerFrom("Brea", "Ayla"), undefined, "the leaver's own proposal is dropped, its name in any case");
  assert.deepEqual(ayla.told, [["declined", "Ayla-Brea-1", "Brea", "left the game"]]);
});

test("a second leave of a name no longer on the board still ends the offers posted under it; a name with no offer changes nothing", () => {
  const board = new TradeBoard();
  const ayla = recordingPeer();
  board.join("Ayla", ayla.peer);
  // Brea's remove already took it off the board; a chat line of Brea's posts a proposal under its name afterwards.
  board.post(offer("Brea-Ayla-3", "Brea", "Ayla"));
  board.post(offer("Ayla-Brea-3", "Ayla", "Brea"));
  board.leave("Brea");
  assert.equal(board.offerFrom("Brea", "Ayla"), undefined, "the offer posted under the removed name is ended");
  assert.deepEqual(ayla.told, [["declined", "Ayla-Brea-3", "Brea", "left the game"]], "a proposal to the removed name is declined, its proposer told");
  board.leave("Ghost");
  assert.equal(board.isLocal("Ayla"), true, "a name with no offer and not on the board changes nothing");
  assert.equal(board.offerFrom("Ayla", "Ghost"), undefined);
});

// A trade of mine becomes agreed: my other offers that can no longer be paid (review 2026-12-24 level6-fixes s4 B1, plan review G3, G4).

/** Finn with 10 bread, and Ayla and Theo on the board with him; Lena is a player (no board). */
function trio() {
  const board = new TradeBoard();
  return { board, finn: bot("Finn", board), ayla: bot("Ayla", board), theo: bot("Theo", board) };
}

type Bot = ReturnType<typeof bot>;

const settledAll = async (...bots: readonly Bot[]): Promise<void> => {
  for (let pass = 0; pass < 2; pass += 1) for (const b of bots) await b.c.settled();
};

const iron: ItemCount[] = [{ item: "iron_ingot", count: 3 }];

/** Finn offers `count` bread for 3 iron to `partner`. */
const offers = async (finn: Bot, partner: string, count: number): Promise<string> => (await finn.c.onDecision(propose(bread(count), iron), partner, finn.snapshot()))!;
/** `b` accepts Finn's offer of `count` bread. */
const takes = (b: Bot, count: number) => b.c.onDecision(accept(iron, bread(count), "them"), "Finn", b.snapshot([{ name: "iron_ingot", count: 5 }]));

test("B1: a partner's accept takes back my other offer the bag no longer pays, off the board and with no score; one it still pays stays", async () => {
  // Of 10 bread, 6 go to Theo: an offer of the 4 left stays, one of 5 is taken back.
  for (const [other, kept] of [[4, "proposed"], [5, "cancelled"]] as const) {
    const { board, finn, ayla, theo } = trio();
    await offers(finn, "Ayla", other);
    const toTheo = await offers(finn, "Theo", 6);
    await takes(theo, 6);
    await settledAll(finn, ayla, theo);
    assert.deepEqual([finn.latest("Theo")!.id, finn.latest("Theo")!.state], [toTheo, "agreed"]);
    assert.equal(finn.latest("Ayla")!.state, kept, `${other} of the 4 left`);
    if (kept === "proposed") continue;
    assert.equal(board.offerFrom("Finn", "Ayla"), undefined);
    assert.match(finn.latest("Ayla")!.note, /promised in other trades/u);
    assert.deepEqual([finn.book.get("Ayla")!.ledger, finn.book.get("Ayla")!.facts.iFailedToPay], [[], 0]);
  }
});

test("B1: my own accept takes back my other offer the bag no longer pays", async () => {
  const { board, finn, theo } = trio();
  await offers(finn, "Ayla", 8);
  board.post({ id: "Theo-Finn-1", proposer: "Theo", partner: "Finn", give: iron, get: bread(8), first: "me", postedAt: 1 });
  await finn.c.onDecision(accept(bread(8), iron, "them"), "Theo", finn.snapshot(), { heardAt: 2, seenOfferId: "Theo-Finn-1" });
  await settledAll(finn, theo);
  assert.deepEqual([finn.latest("Theo")!.state, finn.latest("Ayla")!.state, board.offerFrom("Finn", "Ayla")], ["agreed", "cancelled", undefined]);
});

test("B1: a player's payment that agrees my proposal takes back my offer to a bot", async () => {
  const { board, finn } = trio();
  await offers(finn, "Lena", 8);
  await offers(finn, "Ayla", 8);
  finn.c.heardLine("Lena", state.now, 2);
  await finn.c.tick(finn.snapshot(), new Set(), noSignal);
  state.now += 1_000;
  await finn.c.tick(finn.snapshot([{ name: "bread", count: 10 }, { name: "oak_log", count: 10 }, { name: "iron_ingot", count: 3 }]), new Set(), noSignal);
  assert.equal(finn.latest("Lena")!.state, "they_gave", "Lena paid");
  assert.deepEqual([finn.latest("Ayla")!.state, board.offerFrom("Finn", "Ayla")], ["cancelled", undefined]);
});

test("G4: an offer to a player stays, and a bot's accept that needs the same items is refused and told before it pays", async () => {
  const { board, finn, theo } = trio();
  await offers(finn, "Lena", 8);
  await offers(finn, "Theo", 8);
  await takes(theo, 8);
  await settledAll(finn, theo);
  assert.deepEqual([finn.latest("Lena")!.state, finn.latest("Theo")!.state, theo.latest("Finn")!.state], ["proposed", "cancelled", "cancelled"]);
  assert.match(finn.latest("Theo")!.note, /offered to Lena and not answered yet/u);
  assert.deepEqual([finn.handoffs, theo.handoffs, theo.book.get("Finn")!.ledger, board.offerFrom("Finn", "Theo")], [[], [], [], undefined]);
});

test("G4: with an offer to a player open, my accept of a bot's offer for the same items is refused and turned down", async () => {
  const { board, finn } = trio();
  await offers(finn, "Lena", 8);
  board.post({ id: "Theo-Finn-1", proposer: "Theo", partner: "Finn", give: iron, get: bread(8), first: "me", postedAt: 1 });
  const deal = accept(bread(8), iron, "them");
  assert.match(finn.c.checkDecision(deal, "Theo", finn.snapshot()) ?? "", /you carry 10 bread, 8 of them offered to Lena and not answered yet, not 8/u);
  assert.equal(await finn.c.onDecision(deal, "Theo", finn.snapshot(), { heardAt: 2, seenOfferId: "Theo-Finn-1" }), null);
  await finn.c.settled();
  assert.deepEqual([finn.latest("Theo"), finn.latest("Lena")!.state, board.offerFrom("Theo", "Finn")], [undefined, "proposed", undefined]);
});

test("G4: of two players offered the same bread, the first payment agrees and the second is refused", async () => {
  const finn = bot("Finn", new TradeBoard());
  await offers(finn, "Lena", 8);
  await offers(finn, "Theo", 8); // no bot joined the board as Theo: a player here
  const near = (name: string, iron: number): BotSnapshot => ({ ...finn.snapshot([{ name: "bread", count: 10 }, { name: "iron_ingot", count: iron }]), players: [{ username: name, position: { x: 2, y: 64, z: 0 } }] });
  finn.c.heardLine("Lena", state.now, 2);
  await finn.c.tick(near("Lena", 0), new Set(), noSignal);
  state.now += 1_000;
  await finn.c.tick(near("Lena", 3), new Set(), noSignal);
  assert.deepEqual([finn.latest("Lena")!.state, finn.latest("Theo")!.state], ["they_gave", "proposed"]);
  state.now += 60_000;
  finn.c.heardLine("Theo", state.now, 2);
  await finn.c.tick(near("Theo", 3), new Set(), noSignal);
  state.now += 1_000;
  await finn.c.tick(near("Theo", 6), new Set(), noSignal);
  assert.equal(finn.latest("Theo")!.state, "cancelled", "refused: the bread is Lena's");
  assert.ok(finn.lines.some((l) => /Theo.*not agreed/u.test(l)), finn.lines.join("\n"));
});

test("G3: a bag that shrank since the offer: the accept is cancelled and told before anybody gives", async () => {
  const { finn, ayla } = trio();
  await offers(finn, "Ayla", 8);
  await finn.c.tick(finn.snapshot([{ name: "bread", count: 2 }]), new Set(), noSignal);
  await takes(ayla, 8);
  await settledAll(finn, ayla);
  assert.deepEqual([finn.latest("Ayla")!.state, ayla.latest("Finn")!.state], ["cancelled", "cancelled"]);
  assert.match(finn.latest("Ayla")!.note, /you carry 2 bread, not 8/u);
  assert.deepEqual([finn.handoffs, ayla.book.get("Finn")!.ledger], [[], []]);
});

test("G3: with no bag known an accept agrees, and the next tick checks: short, it is cancelled and told; enough, it starts", async () => {
  for (const [carried, expected] of [[2, "cancelled"], [8, "agreed"]] as const) {
    const { finn, ayla } = trio();
    await offers(finn, "Ayla", 8);
    finn.c.forgetSeen();
    await takes(ayla, 8);
    await settledAll(finn, ayla);
    assert.equal(finn.latest("Ayla")!.state, "agreed", "agreed before any bag is read");
    await finn.c.tick(finn.snapshot([{ name: "bread", count: carried }]), new Set(), noSignal);
    await settledAll(finn, ayla);
    assert.deepEqual([finn.latest("Ayla")!.state, ayla.latest("Finn")!.state], [expected, expected], `${carried} bread`);
  }
});

test("G3: an accept that crosses my take-back is told the end, so the partner pays nothing", async () => {
  const { finn, ayla, theo } = trio();
  await offers(finn, "Ayla", 8);
  await offers(finn, "Theo", 8);
  // Both accepts leave the board before Finn's controller reads either.
  await Promise.all([takes(theo, 8), takes(ayla, 8)]);
  await settledAll(finn, ayla, theo);
  assert.deepEqual([finn.latest("Theo")!.state, finn.latest("Ayla")!.state], ["agreed", "cancelled"]);
  assert.deepEqual([theo.latest("Finn")!.state, ayla.latest("Finn")!.state], ["agreed", "cancelled"]);
  assert.deepEqual([ayla.handoffs, ayla.book.get("Finn")!.ledger], [[], []]);
});

/** Lena says deal to Finn's offer of 8 bread; then Theo, a player offered 8 too, pays his 3 iron. Finn carries `left` bread then. */
async function lenaDealsTheoPays(left: number) {
  const finn = bot("Finn", new TradeBoard());
  await offers(finn, "Lena", 8);
  await offers(finn, "Theo", 8);
  await finn.c.onDecision(accept(bread(8), iron, "them"), "Lena", finn.snapshot());
  const near = (paid: number): BotSnapshot => ({ ...finn.snapshot([{ name: "bread", count: left }, { name: "iron_ingot", count: paid }]), players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] });
  finn.c.heardLine("Theo", state.now, 2);
  await finn.c.tick(near(0), new Set(), noSignal);
  state.now += 1_000;
  await finn.c.tick(near(3), new Set(), noSignal);
  return { finn, near };
}

test("G4: a player who pays for items Lena's deal took keeps the payment held for them, with no score", async () => {
  // With 10 bread the second 8 are not there; with 7 not even Lena's are, and hers still stands alone.
  for (const left of [10, 7]) {
    const { finn, near } = await lenaDealsTheoPays(left);
    state.now += 3 * 60_000;
    await finn.c.tick(near(3), new Set(), noSignal);
    assert.equal(finn.latest("Theo")!.state, "cancelled", `${left} bread`);
    assert.deepEqual(finn.c.owed().filter((o) => o.partner === "Theo").map((o) => [o.item, o.count]), [["iron_ingot", 3]], `${left} bread`);
    assert.deepEqual([finn.book.get("Theo")!.ledger, finn.book.get("Theo")!.facts.iFailedToPay], [[], 0]);
  }
});

test("G3: two accepts with no bag known and bread for one: the older stands, the newer is told", async () => {
  const { finn, ayla, theo } = trio();
  await offers(finn, "Ayla", 8);
  await offers(finn, "Theo", 8);
  finn.c.forgetSeen();
  await takes(theo, 8);
  await settledAll(finn, theo);
  await takes(ayla, 8);
  await settledAll(finn, ayla);
  await finn.c.tick(finn.snapshot(), new Set(), noSignal);
  await settledAll(finn, ayla, theo);
  assert.deepEqual([finn.latest("Theo")!.state, finn.latest("Ayla")!.state, ayla.latest("Finn")!.state], ["agreed", "cancelled", "cancelled"]);
});

test("B1: a bag forgotten while an agreement is written takes no offer back", async () => {
  const { finn, ayla, theo } = trio();
  await finn.c.tick(finn.snapshot(), new Set(), noSignal);
  await offers(finn, "Ayla", 2);
  await offers(finn, "Theo", 8);
  // A status read that fails meanwhile forgets the bag.
  const { ledgers } = finn.c as unknown as { ledgers: { claimEarlier: (...args: unknown[]) => Promise<unknown> } };
  const claim = ledgers.claimEarlier.bind(ledgers);
  ledgers.claimEarlier = async (...args) => {
    const claimed = await claim(...args);
    finn.c.forgetSeen();
    return claimed;
  };
  await takes(theo, 8);
  await settledAll(finn, ayla, theo);
  assert.deepEqual([finn.latest("Theo")!.state, finn.latest("Ayla")!.state], ["agreed", "proposed"]);
});

const LOG_ASK = "Ayla, 5 oak_log please";

test("askAnswered 'refused' scores -3 on the asker's record, journals the row, and closes the request for the next 2 minutes only", async () => {
  state.now = t0;
  const { board, finn } = pair();
  await finn.book.update("Ayla", (r) => openRequest(r, "5 oak_log", t0, true, { line: LOG_ASK }));
  await board.askAnswered("Finn", "Ayla", LOG_ASK, "refused");
  assert.deepEqual(finn.book.get("Ayla")!.requests, []);
  assert.deepEqual(finn.book.get("Ayla")!.ledger.map((e) => [e.kind, e.delta]), [["request_refused", -3]]);
  assert.deepEqual(finn.scored.map((e) => [e.scoreKind, e.delta]), [["request_refused", -3]]);
  assert.equal(finn.c.codeClosedSince("Ayla", t0), true, "closed at the answer's wall time");
  assert.equal(finn.c.codeClosedSince("AYLA", t0), true, "the partner's name is matched without case");
  assert.equal(finn.c.codeClosedSince("Ayla", t0 + 1), false, "a closure before the window start is not counted");
});

test("askAnswered 'done' that applies 0 points (a repeat at a full score) still closes the request and is noted for the model", async () => {
  state.now = t0;
  const { board, finn } = pair();
  await finn.book.update("Ayla", (r) => ({ ...openRequest(r, "5 oak_log", t0, true, { line: LOG_ASK }), score: 100, repeats: { ...r.repeats, request_helped: [t0 - 1_000] } }));
  await board.askAnswered("Finn", "Ayla", LOG_ASK, "done");
  assert.deepEqual(finn.book.get("Ayla")!.requests, [], "the request asked for is closed");
  assert.deepEqual(finn.book.get("Ayla")!.ledger, [], "a repeat at a full score keeps no ledger line");
  assert.equal(finn.c.codeClosedSince("Ayla", t0), true, "the closure is noted even with no row");
});

test("askAnswered from a character that is not of this brain, or about a partner with no record, changes no record", async () => {
  const { board, finn } = pair();
  await board.askAnswered("Zed", "Ayla", LOG_ASK, "refused");
  await board.askAnswered("Finn", "Zed", LOG_ASK, "refused");
  assert.equal(finn.book.get("Zed"), null, "no record of a stranger is made");
  assert.equal(finn.book.get("Ayla"), null);
});

test("the board reads from a character whether it can take goods, in any letter case; a name not on the board reads null", () => {
  const { board, ayla } = pair();
  assert.equal(board.cannotTake("Ayla"), null);
  ayla.c.cannotTakeNow("is sheltering until day");
  assert.equal(board.cannotTake("ayla"), "is sheltering until day");
  assert.equal(board.cannotTake("Steve"), null, "a player");
  ayla.c.cannotTakeNow(null);
  assert.equal(board.cannotTake("Ayla"), null);
});
