// The village board's own part: moves, cards, the care book, the warehouse job, members' positions, wall columns and what
// it does with votes. Its needs are tested in need-board.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { LandCard } from "./card.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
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

test("positionOf gives a member's own position, and null for a name not on the board", () => {
  const { b } = board();
  b.join("Ayla", { position: () => ({ x: 3, y: 64, z: -7 }) });
  assert.deepEqual(b.positionOf("AYLA"), { x: 3, y: 64, z: -7 });
  assert.equal(b.positionOf("Theo"), null);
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
