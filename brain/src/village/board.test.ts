import assert from "node:assert/strict";
import test from "node:test";
import type { LandCard } from "./card.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";

const t0 = 1_000_000;
const minute = 60_000;
const facts: VillageFacts = { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" };
const card: LandCard = { owner: "Finn", dimension: "minecraft:overworld", door: { x: 1, y: 64, z: 2 }, temporary: false, houses: [], plots: [] };

/** The board on a manual fake clock: `clock.advance` moves its time. */
function board() {
  const clock = createFakeClock({ mode: "manual", startMs: t0 });
  const b = new VillageBoard({ startMinutes: 3, now: () => clock.now(), log: () => {} });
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

test("an offer posted by one bot is found from either side", () => {
  const { b, offer } = board();
  b.join("Finn", peer());
  b.join("Ayla", peer());
  const posted = offer("Finn", "Ayla");
  assert.equal(b.propose(posted), "posted");
  assert.deepEqual(b.offerBetween("Finn", "Ayla"), posted);
  assert.deepEqual(b.offerBetween("Ayla", "Finn"), posted);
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
