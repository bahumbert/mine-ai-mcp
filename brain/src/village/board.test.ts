import assert from "node:assert/strict";
import test from "node:test";
import type { LandCard } from "./card.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
import type { Need, NeedDraft, NeedEnd } from "./need.ts";
import { describeVillageNote, type NeedJournalEvent } from "./notes.ts";
import type { Position } from "../runtime-client.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { joinAyla, joinBoard, voteBoard, voteOf, votePeer } from "./vote-fixtures.test.ts";

const t0 = 1_000_000;
const minute = 60_000;
const facts: VillageFacts = { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" };
const card: LandCard = { owner: "Finn", dimension: "minecraft:overworld", door: { x: 1, y: 64, z: 2 }, temporary: false, houses: [], plots: [] };

/** The board on a manual fake clock: `clock.advance` moves its time. */
function board() {
  const clock = createFakeClock({ mode: "manual", startMs: t0 });
  const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, payBackMinutes: 10, now: () => clock.now(), log: () => {} });
  const offer = (proposer: string, partner: string, mover: "proposer" | "partner" = "proposer"): VillageOffer =>
    ({ id: `${proposer}>${partner}`, proposer, partner, mover, postedAt: clock.now(), proposerFacts: facts });
  return { b, clock, offer };
}

/** A fake peer: `best` is what its own bestFriend() answers; `closed` records each offer it is told about. */
function peer(best: string | null = null) {
  const closed: { id: string; outcome: string }[] = [];
  const fake: VillagePeer & { closed: typeof closed; best: string | null } = {
    closed,
    best,
    bestFriend: () => fake.best,
    offerClosed: (offer, outcome) => { closed.push({ id: offer.id, outcome }); },
  };
  return fake;
}

test("the board's care book holds a member's family for payBackMinutes and hides a care given for offersForgetMinutes", async () => {
  const { b, clock } = board();
  assert.equal(b.care.hold("Theo", "sword", "Ayla"), true);
  assert.equal(b.care.hold("Theo", "sword", "Bram"), false);
  await clock.advance(10 * minute);
  assert.equal(b.care.hold("Theo", "sword", "Bram"), true, "the hold is free once payBackMinutes have passed");
  b.care.given("Bram", "Theo", "sword");
  await clock.advance(60 * minute - 1);
  assert.equal(b.care.offeredTo("Bram", "Theo", "sword"), false);
  await clock.advance(1);
  assert.equal(b.care.offeredTo("Bram", "Theo", "sword"), true, "the care is forgotten at offersForgetMinutes");
});

/** A peer of a bot whose land holds `land`, itself included. */
const holding = (...land: string[]): VillagePeer => ({ members: () => land });

test("a village's warehouse job is one member's at a time, the holder's own again in any case, and freed when it ends or leaves", () => {
  const { b } = board();
  b.join("Bram", holding("Bram", "Finn"));
  b.join("Finn", holding("Finn", "Bram"));
  assert.equal(b.takeWarehouseJob("Bram"), true);
  b.join("Ayla", holding("Ayla", "Theo"));
  b.join("Theo", holding("Theo", "Ayla"));
  assert.equal(b.warehouseJobOf("Theo"), null);
  assert.equal(b.takeWarehouseJob("Ayla"), true);
  assert.equal(b.takeWarehouseJob("Theo"), false, "a second builder is refused");
  assert.equal(b.takeWarehouseJob("ayla"), true, "the holder's own again");
  assert.equal(b.warehouseJobOf("Theo"), "Ayla");
  b.endWarehouseJob("Theo");
  assert.equal(b.warehouseJobOf("Theo"), "Ayla", "only the holder ends it");
  b.endWarehouseJob("AYLA");
  assert.equal(b.warehouseJobOf("Theo"), null);
  assert.equal(b.takeWarehouseJob("Theo"), true);
  b.leave("Theo");
  assert.equal(b.takeWarehouseJob("Ayla"), true, "a builder that left frees the job");
  assert.equal(b.warehouseJobOf("Finn"), "Bram", "another village has its own job all along");
  // Only one side counts the other a member: the job is still one.
  b.join("Theo", holding("Theo"));
  assert.equal(b.takeWarehouseJob("Theo"), false, "Ayla's land holds Theo");
  b.endWarehouseJob("Ayla");
  assert.equal(b.takeWarehouseJob("Theo"), true);
  assert.equal(b.warehouseJobOf("Ayla"), "Theo", "the other way round too");
});

test("members linked only through others share one warehouse job", () => {
  const { b } = board();
  // Ayla - Bram - Finn - Theo: each holds its neighbour only.
  b.join("Ayla", holding("Ayla", "Bram"));
  b.join("Bram", holding("Bram", "Ayla", "Finn"));
  b.join("Finn", holding("Finn", "Bram", "Theo"));
  b.join("Theo", holding("Theo", "Finn"));
  assert.equal(b.takeWarehouseJob("Ayla"), true);
  assert.equal(b.takeWarehouseJob("Theo"), false, "a second builder three lands away is refused");
  assert.equal(b.warehouseJobOf("Finn"), "Ayla");
  b.endWarehouseJob("Ayla");
  // Two that both hold Una, who holds neither and is not playing.
  b.join("Mo", holding("Mo", "Una"));
  b.join("Kit", holding("Kit", "una"));
  assert.equal(b.takeWarehouseJob("Mo"), true);
  assert.equal(b.takeWarehouseJob("Kit"), false);
  assert.equal(b.takeWarehouseJob("Theo"), true, "another village keeps its own job");
});

test("an offer posted by one bot is found from either side", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  const posted = offer("Finn", "Ayla");
  assert.equal(b.propose(posted), "posted");
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), posted);
  assert.deepEqual(b.offerBetween("Ayla", "Finn"), posted);
});

test("each bot on the board is told of a newcomer once it is on it, never of itself, and one that throws stops no other", () => {
  const lines: string[] = [];
  const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: (line) => lines.push(line) });
  const greeted: string[] = [];
  const greeter = (name: string): VillagePeer => ({ greet: (newcomer) => { greeted.push(`${name} greets ${newcomer}, on the board: ${b.isLocal(newcomer)}`); } });
  b.join("Finn", { greet: () => { throw new Error("no card"); } });
  b.join("Ayla", greeter("Ayla"));
  b.join("Theo", greeter("Theo"));
  b.join("THEO", greeter("Theo"));
  assert.deepEqual(greeted, ["Ayla greets Theo, on the board: true", "Ayla greets THEO, on the board: true"]);
  assert.deepEqual(lines.map((line) => /newcomer (\w+) .*no card/u.exec(line)?.[1]), ["Ayla", "Theo", "THEO"], "each failed greeting is logged with its newcomer and its error");
});

test("a second proposal between the same two bots, either way, is answered, not posted", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  const first = offer("Finn", "Ayla");
  assert.equal(b.propose(first), "posted");
  assert.equal(b.propose(offer("Ayla", "Finn")), "answer_theirs");
  assert.equal(b.propose(offer("Finn", "Ayla")), "answer_theirs");
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), first, "the first offer stays");
});

test("accepting an offer removes it and tells both bots", () => {
  const { b, offer } = board();
  const finn = peer();
  const ayla = peer();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  const posted = offer("Finn", "Ayla");
  b.propose(posted);
  assert.deepEqual(b.accept(posted.id, "Ayla"), posted);
  assert.equal(b.offerBetween("Finn", "Ayla"), null);
  assert.deepEqual(finn.closed, [{ id: posted.id, outcome: "accepted" }]);
  assert.deepEqual(ayla.closed, [{ id: posted.id, outcome: "accepted" }]);
});

test("ending an offer tells only the other bot", () => {
  const { b, offer } = board();
  const finn = peer();
  const ayla = peer();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  const posted = offer("Finn", "Ayla");
  b.propose(posted);
  b.end(posted.id, "Ayla", "refused");
  assert.equal(b.offerBetween("Finn", "Ayla"), null);
  assert.deepEqual(finn.closed, [{ id: posted.id, outcome: "refused" }]);
  assert.deepEqual(ayla.closed, [], "the bot that ended it is not told again");
});

test("an offer open for startMinutes stays; one older than that lapses and both bots are told", async () => {
  const { b, clock, offer } = board();
  const finn = peer();
  const ayla = peer();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  const posted = offer("Finn", "Ayla");
  b.propose(posted);
  await clock.advance(3 * minute);
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), posted, "exactly startMinutes old is still open");
  await clock.advance(1);
  assert.equal(b.offerBetween("Finn", "Ayla"), null, "one millisecond past startMinutes it has lapsed");
  assert.deepEqual(finn.closed, [{ id: posted.id, outcome: "lapsed" }]);
  assert.deepEqual(ayla.closed, [{ id: posted.id, outcome: "lapsed" }]);
});

test("a card reaches only the bot it was told to", () => {
  const { b } = board();
  b.tell("Finn", "Ayla", card);
  assert.deepEqual(b.cardOf("Ayla", "Finn"), card);
  assert.equal(b.cardOf("Theo", "Finn"), null, "another bot was not told");
  assert.equal(b.cardOf("Finn", "Ayla"), null, "the owner does not read its own card back through the board");
});

test("a proposal whose mover has no best friend that is the proposer is not posted", () => {
  for (const best of ["Theo", null]) {
    const { b, offer } = board();
    b.join("Finn", peer());
    b.join("Ayla", peer(best));
    assert.equal(b.propose(offer("Finn", "Ayla", "partner")), "not_best_friend", `its best friend is ${best ?? "none"}`);
    assert.equal(b.offerBetween("Finn", "Ayla"), null);
  }
});

test("a proposal whose mover's best friend is the proposer is posted", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer("Finn"));
  assert.equal(b.propose(offer("Finn", "Ayla", "partner")), "posted");
});

test("a proposal whose host prefers another bot is posted", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer("Theo"));
  assert.equal(b.propose(offer("Finn", "Ayla", "proposer")), "posted");
});

test("the board matches bot names without case, as the trade board does", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer("finn"));
  assert.equal(b.propose(offer("Finn", "ayla", "partner")), "posted");
  assert.notEqual(b.offerBetween("finn", "Ayla"), null);
});

test("only the two bots of a move close it, and the proposer's end tells the partner; the next move is posted", () => {
  const { b, offer } = board();
  const finn = peer();
  const ayla = peer();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  const posted = offer("Finn", "Ayla");
  b.propose(posted);
  assert.equal(b.accept(posted.id, "Finn"), null, "the proposer cannot accept its own move");
  b.end(posted.id, "Theo", "cancelled");
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), posted, "a third bot cannot end it");
  b.end(posted.id, "Finn", "cancelled");
  assert.deepEqual(ayla.closed, [{ id: posted.id, outcome: "cancelled" }]);
  assert.deepEqual(finn.closed, []);
  assert.equal(b.propose(offer("Finn", "Ayla")), "posted", "the next move can be posted");
});

test("a lapsed move cannot be accepted, and the next one is posted and lapses in turn", async () => {
  const { b, clock, offer } = board();
  const finn = peer();
  b.join("Finn", finn);
  b.join("Ayla", peer());
  const first = offer("Finn", "Ayla");
  b.propose(first);
  await clock.advance(3 * minute + 1);
  assert.equal(b.accept(first.id, "Ayla"), null);
  const second = offer("Finn", "Ayla");
  assert.equal(b.propose(second), "posted");
  await clock.advance(3 * minute + 1);
  b.end(second.id, "Ayla", "refused");
  assert.deepEqual(finn.closed.map((closed) => closed.outcome), ["lapsed", "lapsed"]);
});

test("a bot that leaves ends its open move, as proposer or partner and in any case of its name: the other bot is told, the leaver is not", () => {
  // Rows: the name that leaves. Finn proposes to Ayla in each row.
  for (const leaver of ["Finn", "Ayla", "AYLA"]) {
    const { b, offer } = board();
    const finn = peer();
    const ayla = peer();
    b.join("Finn", finn);
    b.join("Ayla", ayla);
    const posted = offer("Finn", "Ayla");
    b.propose(posted);
    b.leave(leaver);
    const [leaverPeer, otherPeer] = leaver.toLowerCase() === "finn" ? [finn, ayla] : [ayla, finn];
    assert.equal(b.offerBetween("Finn", "Ayla"), null, `${leaver} leaves: the move is gone`);
    assert.deepEqual(otherPeer.closed, [{ id: posted.id, outcome: "cancelled" }], `${leaver} leaves: the other bot is told`);
    assert.deepEqual(leaverPeer.closed, [], `${leaver} leaves: it is not told of its own move`);
  }
});

test("a bot that leaves is forgotten: a later join puts it back on the board, and names match in any case", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  b.leave("FINN");
  assert.equal(b.isLocal("finn"), false, "the name matches in any case");
  b.join("Finn", peer());
  assert.equal(b.isLocal("Finn"), true, "a bot added again joins again");
  assert.equal(b.propose(offer("Finn", "Ayla")), "posted", "the bot can post a move again");
});

test("a name nobody has on the board ends nothing", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  const posted = offer("Finn", "Ayla");
  b.propose(posted);
  b.leave("Theo");
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), posted);
});

// Needs (spec D4 bounds table): a need is posted, whispered, taken and ended by its bounds on the injected clock.
const bounds = { answerMs: 2 * minute, startMs: 10 * minute, quietMs: 15 * minute };
const needDraft = (overrides: Partial<NeedDraft> = {}): NeedDraft => ({
  id: "need-1", poster: "Finn", items: [{ item: "spruce_log", count: 64 }], activity: "woodcutting", to: ["Ayla", "Theo"], bounds, ...overrides,
});

/** A board of needs on a manual fake clock, with the journal it writes. */
function needBoard() {
  const clock = createFakeClock({ mode: "manual", startMs: t0 });
  const journal: NeedJournalEvent[] = [];
  const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {}, journal: (event) => journal.push(event) });
  return { b, clock, journal };
}

/** A member on the board: it records the needs it is told to expect, the ends it hears of and the need lines of its journal, and stands at `at`. */
function member(at: Position | null = null) {
  const ended: { id: string; why: NeedEnd }[] = [];
  const expected: string[] = [];
  const lines: NeedJournalEvent[] = [];
  const fake: VillagePeer & { ended: typeof ended; expected: string[]; lines: NeedJournalEvent[] } = {
    ended,
    expected,
    lines,
    needEnded: (need: Need, why: NeedEnd) => { ended.push({ id: need.id, why }); },
    expect: (need: Need) => { expected.push(need.id); },
    needJournal: (event: NeedJournalEvent) => { lines.push(event); },
    position: () => at,
  };
  return fake;
}

test("a posted need is open for its poster and activity; a second need of that activity is refused", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  assert.equal(b.postNeed(needDraft()), true);
  assert.equal(b.openNeed("finn", "woodcutting")?.id, "need-1", "the poster's name matches in any case");
  assert.equal(b.postNeed(needDraft({ id: "need-2" })), false, "a second need of the same activity is refused");
  assert.equal(b.postNeed(needDraft({ id: "need-3", activity: "mining" })), true, "another activity is posted");
});

test("a need nobody is whispered to does not lapse, however long it waits", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.postNeed(needDraft());
  await clock.advance(60 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "nothing starts its answer clock but a whisper");
  assert.deepEqual(finn.ended, []);
});

test("whispering starts the answer clock: open at requestAnswerMinutes, lapsed a millisecond later, and the poster is told", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(2 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly requestAnswerMinutes after the whisper: still open");
  await clock.advance(1);
  b.lapse(clock.now());
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }], "lapse() alone ends it and tells, before any read");
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later: lapsed");
});

test("a whisper refused for one member leaves the others, and only the members whispered are told to expect the need", () => {
  const { b } = needBoard();
  const finn = member();
  const ayla = member();
  const theo = member();
  b.join("Finn", finn);
  b.join("Ayla", ayla);
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Theo"]);
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.to, ["Theo"]);
  assert.deepEqual(theo.expected, ["need-1"]);
  assert.deepEqual(ayla.expected, [], "Ayla's whisper was refused: it is not told to expect the need");
});

test("a whisper refused for every member ends the need failed, and the poster is told once", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ id: "need-2", activity: "mining" }));
  b.whispered("need-2", []);
  assert.equal(b.openNeed("Finn", "mining"), null);
  assert.deepEqual(finn.ended, [{ id: "need-2", why: "failed" }]);
});

test("takeNeed is true once for a member in `to`: false for a second taker and for a name not in `to`", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  assert.equal(b.takeNeed("need-1", "Theo"), true);
  assert.equal(b.takeNeed("need-1", "Ayla"), false, "a second taker");
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  assert.equal(b.takeNeed("need-2", "Theo"), false, "a name not in `to`");
  assert.equal(b.takeNeed("need-2", "AYLA"), true, "names match in any case");
});

test("a taken need with no first step within startMs lapses; exactly startMs after the yes it is still open", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(minute);
  b.takeNeed("need-1", "Theo");
  await clock.advance(10 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly startMs after the yes: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later, with no first step: lapsed");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }]);
});

test("after the first step, 15 quiet minutes lapse the need; exactly 15 minutes it is still open", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  await clock.advance(5 * minute);
  b.progressNeed("need-1", 0, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly 15 quiet minutes after the first step, 20 after the yes: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "one millisecond later: lapsed");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }]);
});

test("a carried count equal to or below the last high does not restart the quiet clock", async () => {
  for (const again of [4, 3]) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    b.whispered("need-1", ["Ayla", "Theo"]);
    b.takeNeed("need-1", "Theo");
    b.progressNeed("need-1", 4, false);
    await clock.advance(10 * minute);
    b.progressNeed("need-1", again, false);
    await clock.advance(5 * minute + 1);
    assert.equal(b.openNeed("Finn", "woodcutting"), null, `a count of ${again} after a high of 4: 15 minutes and a millisecond after the last new high, lapsed`);
  }
});

test("a new high of the carried count restarts the quiet clock: 15 minutes after it the need is still open", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 4, false);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 5, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "15 minutes after the new high: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("while holding (all carried, or a give running) the clock does not end the need, and the holding time does not count toward its 15 minutes", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, false);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 1, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 1, true);
  await clock.advance(20 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "holding: the clock does not end it");
  assert.equal(b.heldBy("THEO"), 1, "the taker holds one need");
  assert.equal(b.heldBy("Ayla"), 0, "another member holds none");
  b.progressNeed("need-1", 1, false);
  await clock.advance(5 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "10 quiet minutes before the hold and 5 after it: 15, still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed (the hold restarted nothing)");
});

test("a new high reached while holding gets no held time added: 15 quiet minutes from the release", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 2, true);
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 2, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "exactly 15 minutes after the release: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("the poster's receipt of what the taker gave is no new high: the two sides are not summed", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "taker", "spruce_log", 10);
  await clock.advance(10 * minute);
  b.givenNeed("need-1", "poster", "spruce_log", 10);
  await clock.advance(5 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "15 minutes and a millisecond after the give: lapsed");
});

test("a poster's receipt counts as the taker's progress: 14 minutes after the first step, 10 received restarts the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 1, false);
  await clock.advance(14 * minute);
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 10), "open");
  await clock.advance(2 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "16 minutes after the first step, but 2 after the receipt: still open");
});

test("the two sides' counts of an item are not added: a poster's 1 and a taker's 1 of 2 stone leave it short", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "poster", "stone", 1), "open");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 1), "open", "the higher of 1 and 1 stands: 1 of 2");
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 1), "open", "a side's count is its running total: 1 reported twice is 1, not 2");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 2), "done");
});

test("a count above the need's count is capped, so the clock counts the capped count and a higher one restarts it", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 4 }, { item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 9), "open", "9 given of 4 needed: capped at 4");
  await clock.advance(10 * minute);
  b.progressNeed("need-1", 5, false);
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "5 is a new high above the capped 4: 15 minutes after it, still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("a taker's given count that is a new high restarts the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 2), "open");
  await clock.advance(10 * minute);
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 3), "open");
  await clock.advance(15 * minute);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "15 minutes after the new high of 3: still open");
  await clock.advance(1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "a millisecond later: lapsed");
});

test("only a raised count is a step: a report of 0 or a poster's receipt before the first step leaves the start bound", async () => {
  for (const [side, count] of [["taker", 0], ["poster", 0], ["poster", 10]] as const) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    await clock.advance(minute);
    assert.equal(b.givenNeed("need-1", side, "spruce_log", count), "open");
    await clock.advance(9 * minute + 1);
    assert.equal(b.openNeed("Finn", "woodcutting"), null, `a ${side} report of ${count}: no step, so startMs after the yes it has lapsed`);
  }
});

test("after the first step, a report that raises no count does not restart the quiet clock", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "poster", "spruce_log", 10);
  b.progressNeed("need-1", 1, false);
  await clock.advance(10 * minute);
  b.givenNeed("need-1", "taker", "spruce_log", 0);
  await clock.advance(5 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting"), null, "15 minutes and a millisecond after the first step: lapsed");
});

test("the taker's first give is the first step, also when the poster reported the receipt first: the quiet clock replaces the start bound", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.givenNeed("need-1", "poster", "spruce_log", 2);
  b.givenNeed("need-1", "taker", "spruce_log", 2);
  await clock.advance(10 * minute + 1);
  assert.equal(b.openNeed("Finn", "woodcutting")?.id, "need-1", "past startMs after the yes: still open");
});

test("a taker that leaves ends its need at once: the poster gets one need_over lapsed, the taker is told nothing, and rejoining does not restore it", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  const theo = member();
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.leave("Theo");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }], "over at once, before any later read");
  assert.deepEqual(finn.lines.filter((event) => event.event === "need_over").map((event) => event.why), ["lapsed"]);
  assert.deepEqual(theo.ended, [], "the leaver is not told its need ended");
  b.join("Theo", member());
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.equal(b.heldBy("Theo"), 0);
});

test("when every member in `to` declines, the need ends declined and the poster is told", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.declineNeed("need-1", "Ayla");
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.to, ["Theo"]);
  b.declineNeed("need-1", "Theo");
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "declined" }]);
});

test("givenNeed takes the higher side per item, never past the count: open until every item is covered, then delivered", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 4 }, { item: "stone", count: 2 }] }));
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  assert.equal(b.givenNeed("need-1", "taker", "spruce_log", 4), "open");
  assert.equal(b.givenNeed("need-1", "poster", "stone", 1), "open", "stone is one of two");
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 9), "open", "the poster's 9 is capped at the 4 needed: stone is still short");
  assert.equal(b.givenNeed("need-1", "taker", "stone", 2), "done", "the taker's 2 covers the stone");
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "delivered" }]);
});

test("a late no after the take changes nothing: the need stays Theo's, and nothing is journalled", () => {
  const { b, journal } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  const before = journal.length;
  b.declineNeed("need-1", "Ayla");
  assert.equal(b.openNeed("Finn", "woodcutting")?.taker, "Theo");
  assert.equal(journal.length, before);
});

test("after any end, the poster can post a need of the same activity again", async () => {
  const ends: [string, (b: VillageBoard, clock: { advance(ms: number): Promise<void> }) => Promise<void>][] = [
    ["delivered", async (b) => { b.takeNeed("need-1", "Theo"); b.givenNeed("need-1", "taker", "spruce_log", 64); }],
    ["lapsed", async (b, clock) => { b.whispered("need-1", ["Ayla", "Theo"]); await clock.advance(2 * minute + 1); }],
    ["declined", async (b) => { b.declineNeed("need-1", "Ayla"); b.declineNeed("need-1", "Theo"); }],
    ["failed", async (b) => { b.whispered("need-1", []); }],
    ["cancelled", async (b) => { b.endNeed("need-1", "cancelled"); }],
  ];
  for (const [why, end] of ends) {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    if (why !== "lapsed") b.whispered("need-1", why === "failed" ? [] : ["Ayla", "Theo"]);
    await end(b, clock);
    assert.equal(b.postNeed(needDraft({ id: "need-2" })), true, `after ${why}: a new need is posted`);
  }
});

test("a need ends once: cancelling it tells the poster and the taker, and a second end tells nobody", () => {
  const { b } = needBoard();
  const finn = member();
  const theo = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.endNeed("need-1", "cancelled");
  b.endNeed("need-1", "cancelled");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "cancelled" }]);
  assert.deepEqual(theo.ended, [{ id: "need-1", why: "cancelled" }]);
  assert.equal(b.heldBy("Theo"), 0, "an ended need is no longer held");
});

test("endedLately is true for every end but a delivery, and for a lapse with no part given", async () => {
  const ends: [string, (b: VillageBoard) => void][] = [
    ["cancelled", (b) => b.endNeed("need-1", "cancelled")],
    // Failed after a whisper: with none sent it asked nobody (the case at the end of the file).
    ["failed", (b) => { b.whispered("need-1", ["Ayla"]); b.endNeed("need-1", "failed"); }],
    ["declined", (b) => { b.declineNeed("need-1", "Ayla"); b.declineNeed("need-1", "Theo"); }],
  ];
  for (const [why, end] of ends) {
    const { b } = needBoard();
    b.join("Finn", member());
    b.join("Ayla", member());
    b.join("Theo", member());
    b.postNeed(needDraft());
    end(b);
    assert.equal(b.endedLately("Finn", "woodcutting", 10 * minute), true, why);
  }
  const { b, clock } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  await clock.advance(2 * minute + 1);
  b.lapse(clock.now());
  assert.equal(b.endedLately("Finn", "woodcutting", 10 * minute), true, "lapsed, nothing given");
});

test("endedLately is false for a delivery, for a lapse after a part, and for an end outside the window", async () => {
  const delivered = needBoard();
  delivered.b.join("Finn", member());
  delivered.b.join("Ayla", member());
  delivered.b.join("Theo", member());
  delivered.b.postNeed(needDraft({ items: [{ item: "spruce_log", count: 2 }] }));
  delivered.b.takeNeed("need-1", "Theo");
  delivered.b.givenNeed("need-1", "taker", "spruce_log", 2);
  assert.equal(delivered.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a delivery");

  const part = needBoard();
  part.b.join("Finn", member());
  part.b.join("Ayla", member());
  part.b.join("Theo", member());
  part.b.postNeed(needDraft());
  part.b.whispered("need-1", ["Ayla", "Theo"]);
  part.b.takeNeed("need-1", "Theo");
  part.b.givenNeed("need-1", "taker", "spruce_log", 10);
  await part.clock.advance(15 * minute + 1);
  part.b.lapse();
  assert.equal(part.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a lapse after 10 of 64 were given");

  const window = needBoard();
  window.b.join("Finn", member());
  window.b.join("Ayla", member());
  window.b.postNeed(needDraft());
  window.b.endNeed("need-1", "cancelled");
  await window.clock.advance(10 * minute);
  assert.equal(window.b.endedLately("Finn", "woodcutting", 10 * minute), true, "exactly the window after the end: still lately");
  await window.clock.advance(1);
  assert.equal(window.b.endedLately("Finn", "woodcutting", 10 * minute), false, "a millisecond past the window: not lately");
});

test("the help note's sentence names each covered activity, and says so when none is covered yet", () => {
  assert.equal(describeVillageNote({ kind: "help", covered: {} }), "No help covered my work yet.");
  assert.equal(describeVillageNote({ kind: "help", covered: { woodcutting: "Ayla" } }), "Help covered my work: woodcutting by Ayla.");
});

test("positionOf gives a member's own position, and null for a name not on the board", () => {
  const { b } = needBoard();
  b.join("Ayla", member({ x: 3, y: 64, z: -7 }));
  assert.deepEqual(b.positionOf("AYLA"), { x: 3, y: 64, z: -7 });
  assert.equal(b.positionOf("Theo"), null);
});

test("needFor gives a member the open need it was asked to take, and nothing once a member took it", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-1");
  assert.equal(b.needFor("Mira", "Finn"), null, "a member not asked");
  b.takeNeed("need-1", "Theo");
  assert.equal(b.needFor("Ayla", "Finn"), null, "taken by Theo");
});

test("a need's post, take, decline and end are each journalled once, with the need's id", () => {
  const { b, journal } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.join("Theo", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.endNeed("need-1", "cancelled");
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  b.declineNeed("need-2", "Ayla");
  assert.deepEqual(journal[0], { kind: "village", event: "need", id: "need-1", poster: "Finn", activity: "woodcutting", items: [{ item: "spruce_log", count: 64 }], to: ["Ayla", "Theo"] });
  assert.deepEqual(journal[1], { kind: "village", event: "need_taken", id: "need-1", poster: "Finn", activity: "woodcutting", by: "Theo" });
  assert.deepEqual(journal[2], { kind: "village", event: "need_over", id: "need-1", poster: "Finn", activity: "woodcutting", why: "cancelled" });
  assert.deepEqual(journal[4], { kind: "village", event: "need_declined", id: "need-2", poster: "Finn", activity: "mining", by: "Ayla" });
  assert.deepEqual(journal.map((event) => event.event), ["need", "need_taken", "need_over", "need", "need_declined", "need_over"]);
  assert.deepEqual(journal.filter((event) => event.event === "need_over").map((event) => event.why), ["cancelled", "declined"]);
  assert.deepEqual(journal.map((event) => event.id), ["need-1", "need-1", "need-1", "need-2", "need-2", "need-2"]);
});

test("a poster's report before any yes is no report: the need stays open and records nothing", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla"]);
  assert.equal(b.givenNeed("need-1", "poster", "spruce_log", 64), "open");
  assert.deepEqual(b.openNeed("Finn", "woodcutting")?.received, [], "64 given before any yes is not recorded");
});

test("needFor gives a member the newest untaken need asked of it, and the older one once the newest is taken", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Ayla", member());
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla"]);
  b.postNeed(needDraft({ id: "need-2", activity: "mining", to: ["Ayla"] }));
  b.whispered("need-2", ["Ayla"]);
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-2", "the newest, the one just whispered");
  b.takeNeed("need-2", "Ayla");
  assert.equal(b.needFor("Ayla", "Finn")?.id, "need-1");
});

const overworld = "minecraft:overworld";

test("an overlapping claim by another bot is refused with the holder, and records none of its columns", () => {
  const { b } = board();
  b.claimColumns(overworld, [{ x: 1, z: 2 }], "Finn");
  assert.deepEqual(b.claimColumns(overworld, [{ x: 5, z: 5 }, { x: 1, z: 2 }], "Ayla"), { holder: "Finn" });
  assert.deepEqual(b.heldColumns(overworld), [{ x: 1, z: 2, by: "Finn" }], "the refused claim holds nothing, not even (5,5)");
});

test("disjoint claims by two bots are both held", () => {
  const { b } = board();
  assert.deepEqual(b.claimColumns(overworld, [{ x: 1, z: 2 }], "Finn"), { ok: true });
  assert.deepEqual(b.claimColumns(overworld, [{ x: 3, z: 4 }], "Ayla"), { ok: true });
  assert.deepEqual(b.heldColumns(overworld), [{ x: 1, z: 2, by: "Finn" }, { x: 3, z: 4, by: "Ayla" }]);
});

test("the holder's own repeat claim is ok, and each column is held once", () => {
  const { b } = board();
  b.claimColumns(overworld, [{ x: 1, z: 2 }, { x: 1, z: 3 }], "Finn");
  assert.deepEqual(b.claimColumns(overworld, [{ x: 1, z: 2 }, { x: 4, z: 4 }], "finn"), { ok: true }, "the holder's name is compared without case");
  assert.deepEqual(b.heldColumns(overworld), [{ x: 1, z: 2, by: "Finn" }, { x: 1, z: 3, by: "Finn" }, { x: 4, z: 4, by: "Finn" }]);
  assert.deepEqual(b.heldColumns(overworld).map(({ x, z }) => [x, z]), [[1, 2], [1, 3], [4, 4]], "each column is held once, in claim order");
});

test("a release by a bot that holds nothing frees no column; the holder's release frees its own", () => {
  const { b } = board();
  b.claimColumns(overworld, [{ x: 1, z: 2 }], "Finn");
  b.releaseColumns("Ayla");
  assert.deepEqual(b.heldColumns(overworld), [{ x: 1, z: 2, by: "Finn" }], "Ayla cannot release Finn's column");
  assert.deepEqual(b.claimColumns(overworld, [{ x: 1, z: 2 }], "Ayla"), { holder: "Finn" });
  b.releaseColumns("FINN");
  assert.deepEqual(b.heldColumns(overworld), []);
  assert.deepEqual(b.claimColumns(overworld, [{ x: 1, z: 2 }], "Ayla"), { ok: true }, "a released column can be claimed");
});

test("a bot that leaves the board loses its claims", () => {
  const { b } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  b.claimColumns(overworld, [{ x: 1, z: 2 }], "Finn");
  b.leave("Finn");
  assert.deepEqual(b.heldColumns(overworld), []);
  assert.deepEqual(b.claimColumns(overworld, [{ x: 1, z: 2 }], "Ayla"), { ok: true });
});

test("the same column in another dimension is not held, and the dimension's prefix does not matter", () => {
  const { b } = board();
  b.claimColumns(overworld, [{ x: 1, z: 2 }], "Finn");
  assert.deepEqual(b.claimColumns("minecraft:the_nether", [{ x: 1, z: 2 }], "Ayla"), { ok: true });
  assert.deepEqual(b.heldColumns(overworld), [{ x: 1, z: 2, by: "Finn" }]);
  assert.deepEqual(b.heldColumns("minecraft:the_nether"), [{ x: 1, z: 2, by: "Ayla" }]);
  assert.deepEqual(b.heldColumns("overworld"), [{ x: 1, z: 2, by: "Finn" }], "the prefix is not part of the dimension");
  assert.deepEqual(b.claimColumns("overworld", [{ x: 1, z: 2 }], "Theo"), { holder: "Finn" }, "overworld and minecraft:overworld are one dimension");
});

// --- Votes (collaboration S4): what the board itself does with them; the votes' own tests are vote-board.test.ts. ---

test("two votes past their deadline each close once, though the first host reads the board from voteClosed", async () => {
  const rik = votePeer(["Rik", "Mo"]);
  const { b, clock, hana } = joinBoard((closed) => {
    if (closed.kind === "join") b.offerBetween("Hana", "Ayla");
  });
  b.join("Rik", rik.fake);
  voteOf(b.votes.openVote(joinAyla, clock.now()));
  voteOf(b.votes.openVote({ kind: "claim", asker: "Rik", candidate: "Rik", host: null, door: { x: 1, y: 64, z: 2 } }, clock.now()));
  await clock.advance(3 * minute + 1);
  b.heldBy("nobody");
  assert.deepEqual(hana.calls, ["closed silent"]);
  assert.deepEqual(rik.calls.filter((call) => call.startsWith("closed")), ["closed silent"], "the claim closed once, not again from the stale copy");
});

test("an offer between a join's asker and its host is not lapsed while the join vote is open", async () => {
  const { b, clock } = joinBoard();
  assert.equal(b.propose({ id: "Ayla>Hana", proposer: "Ayla", partner: "Hana", mover: "proposer", postedAt: clock.now(), proposerFacts: facts }), "posted");
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(minute);
  b.votes.whisperedVote(vote.id, ["Hana", "Finn", "Mo"], clock.now());
  await clock.advance(2 * minute + 1);
  assert.notEqual(b.offerBetween("Ayla", "Hana"), null, "the vote's deadline is later than the offer's: the offer waits for it");
});

test("the host accepts the offer from inside voteClosed when the join passed: the offer is not lapsed while it closes", async () => {
  const seen: { accepted: VillageOffer | null } = { accepted: null };
  const { b, clock } = joinBoard((closed) => {
    if (closed.result === "passed") seen.accepted = b.accept("Ayla>Hana", "Hana");
  });
  assert.equal(b.propose({ id: "Ayla>Hana", proposer: "Ayla", partner: "Hana", mover: "proposer", postedAt: clock.now(), proposerFacts: facts }), "posted");
  await clock.advance(minute);
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(2 * minute + 1);
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  b.votes.answerVote(vote.id, "Finn", true, clock.now());
  assert.notEqual(seen.accepted, null, "the offer was still there when the host accepted it");
});

test("two passed joins closed by one lapse both keep their offer for their host", async () => {
  const { b, clock } = voteBoard();
  const accepted: string[] = [];
  const host = (name: string, member: string, offerId: string) => votePeer([name, member], () => {
    if (b.accept(offerId, name) !== null) accepted.push(name);
  });
  b.join("Hana", host("Hana", "Finn", "Ayla>Hana").fake);
  b.join("Rik", host("Rik", "Mo", "Ivo>Rik").fake);
  for (const name of ["Finn", "Mo", "Ayla", "Ivo"]) b.join(name, {});
  for (const [proposer, partner] of [["Ayla", "Hana"], ["Ivo", "Rik"]] as const) {
    b.propose({ id: `${proposer}>${partner}`, proposer, partner, mover: "proposer", postedAt: clock.now(), proposerFacts: facts });
  }
  await clock.advance(minute);
  const first = voteOf(b.votes.openVote(joinAyla, clock.now()));
  const second = voteOf(b.votes.openVote({ kind: "join", asker: "Ivo", candidate: "Ivo", host: "Rik", door: null }, clock.now()));
  b.votes.answerVote(first.id, "Hana", true, clock.now());
  b.votes.answerVote(second.id, "Rik", true, clock.now());
  await clock.advance(3 * minute + 1);
  // Hana accepts from inside her `voteClosed`, and that reads the board: Rik's vote closes while hers is still being told.
  b.lapse(clock.now());
  assert.deepEqual(accepted.sort(), ["Hana", "Rik"]);
});

test("a join's offer still waits while the asker's voteLogged reads the board", async () => {
  const { b, clock, ayla } = joinBoard();
  const seen: (VillageOffer | null)[] = [];
  ayla.fake.voteLogged = () => { seen.push(b.offerBetween("Ayla", "Hana")); };
  b.propose({ id: "Ayla>Hana", proposer: "Ayla", partner: "Hana", mover: "proposer", postedAt: clock.now(), proposerFacts: facts });
  await clock.advance(minute);
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(2 * minute + 1);
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  b.votes.answerVote(vote.id, "Finn", true, clock.now());
  assert.deepEqual(seen.map((offer) => offer?.id ?? null), ["Ayla>Hana"]);
});

// What a poster's own bag tells the board (spec D5 "Delivery"), and what ends a need that the board keeps for it.

const gained = (item: string, count: number) => [{ item, count }];

/** The takers near the poster, as its tick names them. */
const NEAR = new Set(["theo"]);

/** Finn's need of 4 spruce_log and 2 stone, whispered to Theo and taken by it. */
function takenByTheo() {
  const made = needBoard();
  made.b.join("Finn", member());
  made.b.join("Theo", member());
  made.b.postNeed(needDraft({ to: ["Theo"], items: [...gained("spruce_log", 4), ...gained("stone", 2)] }));
  made.b.whispered("need-1", ["Theo"]);
  made.b.takeNeed("need-1", "Theo");
  return made;
}

test("a poster awaits nothing before a yes, then its taken needs and the items still to come", () => {
  const { b } = needBoard();
  b.join("Finn", member());
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
  b.takeNeed("need-1", "Theo");
  assert.deepEqual(b.awaitedBy("finn"), { ids: new Set(["need-1"]), items: new Set(["spruce_log"]) });
  assert.deepEqual(b.awaitedBy("Theo"), { ids: new Set(), items: new Set() }, "the taker awaits nothing");
});

test("a receipt takes at most what is still to come, adds to what was received, and reports it", () => {
  const { b } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 2), watched, new Set(["ayla"])), [], "the taker is not near");
  assert.deepEqual(b.receive("Finn", [...gained("spruce_log", 1), ...gained("dirt", 9)], watched, NEAR), gained("spruce_log", 1));
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 9), watched, NEAR), gained("spruce_log", 3), "4 needed, 1 came: 3 of the 9");
  assert.deepEqual(b.needOf("need-1")?.received, gained("spruce_log", 4));
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 5), watched, NEAR), [], "all the spruce came: the rest is not the need's");
  assert.deepEqual(b.awaitedBy("Finn").items, new Set(["stone"]));
});

test("the item an errand hands over is taken though a trade has the taker owe it; another item of the need it owes too is not", () => {
  const { b } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.progressNeed("need-1", 4, true, "spruce_log");
  assert.deepEqual(b.receive("Finn", [...gained("spruce_log", 4), ...gained("stone", 2)], watched, NEAR, () => true), gained("spruce_log", 4));
});

test("a need not watched at the previous look takes nothing: what was gained before the yes is no delivery", () => {
  const { b } = takenByTheo();
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 20), new Set(), NEAR), []);
  assert.deepEqual(b.needOf("need-1")?.received, []);
});

test("the receipt that covers the need ends it delivered, and the ended need told to the peers has the final counts", () => {
  const { b } = needBoard();
  const ends: Need[] = [];
  b.join("Finn", { needEnded: (need) => ends.push(need) });
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"], items: gained("spruce_log", 4) }));
  b.takeNeed("need-1", "Theo");
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 4), b.awaitedBy("Finn").ids, NEAR), gained("spruce_log", 4));
  assert.equal(b.needOf("need-1"), null);
  assert.deepEqual(ends.map((need) => need.received), [gained("spruce_log", 4)]);
});

test("a taken need ends lapsed once the poster no longer counts its taker a partner, and not while it does", () => {
  for (const partner of [true, false]) {
    const { b } = needBoard();
    const ends: string[] = [];
    b.join("Finn", { stillPartner: () => partner, needEnded: (_need, why) => ends.push(why) });
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.lapse();
    assert.deepEqual(ends, partner ? [] : ["lapsed"], String(partner));
  }
});

test("what the taker saw the poster take of an ended need is still the need's for a minute, once", async () => {
  const { b, clock } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.givenNeed("need-1", "taker", "spruce_log", 3);
  b.endNeed("need-1", "cancelled");
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(["need-1"]), items: new Set(["spruce_log"]) });
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 2), watched, NEAR), gained("spruce_log", 2));
  await clock.advance(minute);
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 5), watched, NEAR), gained("spruce_log", 1), "a minute after the end: the last of the 3");
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
});

test("an ended need's unseen items are forgotten after a minute", async () => {
  const { b, clock } = takenByTheo();
  const watched = b.awaitedBy("Finn").ids;
  b.givenNeed("need-1", "taker", "spruce_log", 3);
  b.endNeed("need-1", "failed");
  await clock.advance(minute + 1);
  b.lapse();
  assert.deepEqual(b.awaitedBy("Finn"), { ids: new Set(), items: new Set() });
  assert.deepEqual(b.receive("Finn", gained("spruce_log", 3), watched, NEAR), []);
});

/** Finn's need of 4 spruce_log and 2 stone, taken by Theo, who carries it all; `here`: whether Finn's status lists Theo. */
function heldByTheo(here: { listed: boolean }) {
  const made = needBoard();
  made.b.join("Finn", { ...member(), sees: () => here.listed });
  made.b.join("Theo", member());
  made.b.postNeed(needDraft({ to: ["Theo"], items: [...gained("spruce_log", 4), ...gained("stone", 2)] }));
  made.b.whispered("need-1", ["Theo"]);
  made.b.takeNeed("need-1", "Theo");
  made.b.progressNeed("need-1", 6, true);
  return made;
}

test("a helper that holds the goods keeps the need past its quiet clock while it is in the game, and two minutes after it left", async () => {
  const here = { listed: true };
  const { b, clock } = heldByTheo(here);
  await clock.advance(20 * minute);
  assert.notEqual(b.needOf("need-1"), null);
  here.listed = false;
  b.lapse();
  await clock.advance(2 * minute);
  assert.notEqual(b.needOf("need-1"), null, "two minutes: it may still be reconnecting");
  await clock.advance(1);
  assert.equal(b.needOf("need-1"), null);
});

test("a helper that holds the goods ends the need stalled 30 minutes after its last errand step, not before", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 64, true);
  await clock.advance(20 * minute);
  b.progressNeed("need-1", 64, true); // the bound is counted from this step
  await clock.advance(30 * minute);
  assert.notEqual(b.needOf("need-1"), null, "exactly 30 minutes: still open");
  await clock.advance(1);
  assert.equal(b.needOf("need-1"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "stalled" }]);
});

for (const { given, undone } of [{ given: 0, undone: true }, { given: 1, undone: false }]) {
  test(`a need ended stalled with ${given} of 4 given ${undone ? "holds back" : "does not hold back"} the next offer`, async () => {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"], items: gained("spruce_log", 4) }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.progressNeed("need-1", 4, true);
    if (given > 0) b.givenNeed("need-1", "taker", "spruce_log", given);
    await clock.advance(30 * minute + 1);
    assert.equal(b.needOf("need-1"), null);
    assert.equal(b.endedLately("Finn", "woodcutting", minute), undone);
  });
}

test("a helper back within two minutes keeps the need, and a later absence is counted from its own start", async () => {
  const here = { listed: false };
  const { b, clock } = heldByTheo(here);
  b.lapse();
  await clock.advance(minute);
  here.listed = true;
  b.lapse();
  await clock.advance(10 * minute);
  here.listed = false;
  b.lapse();
  await clock.advance(2 * minute);
  assert.notEqual(b.needOf("need-1"), null);
});

test("what a helper that left had put at the asker's feet is still awaited", async () => {
  const here = { listed: true };
  const { b, clock } = heldByTheo(here);
  b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" } });
  here.listed = false;
  b.lapse();
  await clock.advance(3 * minute);
  assert.notEqual(b.needOf("need-1"), null);
});

for (const { read, finn, theo } of [
  { read: "the taker's status alone", finn: undefined, theo: 7_000 },
  { read: "the newer age, the taker's", finn: 1_000, theo: 7_000 },
  { read: "the newer age, the poster's", finn: 7_000, theo: 1_000 },
]) {
  test(`the life of what lies at the feet is counted on ${read}`, () => {
    const { b } = needBoard();
    b.join("Finn", { ...member(), worldAge: () => finn });
    b.join("Theo", { ...member(), worldAge: () => theo });
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" }, age: 1_000 });
    assert.equal(b.needOf("need-1")!.atFeetSince, undefined);
  });
}

const at = (dimension: string): Position & { dimension: string } => ({ x: 0, y: 64, z: 0, dimension });

// Goods in the overworld, left at age 1000: an age of 7000 read in the nether says nothing of them.
for (const { read, finn, theo, gone } of [
  { read: "not the poster's from the nether", finn: [at("minecraft:the_nether"), 7_000], theo: [at("overworld"), 1_000], gone: false },
  { read: "not the taker's from the nether", finn: [at("overworld"), 1_000], theo: [at("the_nether"), 7_000], gone: false },
  { read: "the one in the goods' dimension, however spelled", finn: [at("overworld"), 7_000], theo: [at("minecraft:the_nether"), 1_000], gone: true },
] as const) {
  test(`the life of what lies at the feet is counted on ${read}`, () => {
    const { b } = needBoard();
    b.join("Finn", { ...member(finn[0]), worldAge: () => finn[1] });
    b.join("Theo", { ...member(theo[0]), worldAge: () => theo[1] });
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: at("minecraft:overworld"), age: 1_000 });
    assert.equal(b.needOf("need-1")!.atFeetSince === undefined, gone);
  });
}

test("an item wholly in the poster's chest is awaited in its bag no more, another of the need still is", () => {
  const { b } = takenByTheo();
  b.storedNeed(b.needOf("need-1")!, { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" }, "spruce_log", 4);
  assert.deepEqual([...b.awaitedBy("Finn").items], ["stone"]);
});

test("with a world age that no status moves on, what lies at the feet is given up after 20 real minutes", async () => {
  const { b, clock } = needBoard();
  b.join("Finn", { ...member(), worldAge: () => 1_000 });
  b.join("Theo", member());
  // A quiet bound past the backstop, so that no other clock ends the need first.
  b.postNeed(needDraft({ to: ["Theo"], bounds: { ...bounds, quietMs: 60 * minute } }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" }, age: 1_000 });
  await clock.advance(20 * minute);
  assert.equal(b.needOf("need-1")!.atFeetSince !== undefined, true);
  await clock.advance(1);
  assert.equal(b.needOf("need-1")!.atFeetSince, undefined);
});

test("a need that ends with no whisper sent asked nobody: it is not lately ended, and an end after one whisper is", () => {
  const unsent = needBoard();
  unsent.b.join("Finn", member());
  unsent.b.join("Theo", member());
  unsent.b.postNeed(needDraft({ to: ["Theo"] }));
  unsent.b.whispered("need-1", []);
  assert.equal(unsent.b.needOf("need-1"), null, "ended failed");
  assert.equal(unsent.b.endedLately("Finn", "woodcutting", 10 * minute), false);

  const sent = needBoard();
  sent.b.join("Finn", member());
  sent.b.join("Theo", member());
  sent.b.join("Ayla", member());
  sent.b.postNeed(needDraft());
  sent.b.whispered("need-1", ["Theo"]);
  sent.b.endNeed("need-1", "cancelled");
  assert.equal(sent.b.endedLately("Finn", "woodcutting", 10 * minute), true);
});
