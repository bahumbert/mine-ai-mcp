import assert from "node:assert/strict";
import test from "node:test";
import { VillageBoard } from "./board.ts";
import { joinAyla, joinBoard, voteBoard, voteOf, votePeer } from "./vote-fixtures.test.ts";
import { actingBot, type VoteSpec } from "./vote.ts";

const minute = 60_000;

test("a vote opens by asking the land's bots, leaving out the candidate and the players, and records no answer", () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.deepEqual(vote.asked, ["Hana", "Finn", "Mo"], "Ayla is the candidate, Sam is on no board: neither is asked");
  assert.equal(vote.size, 4, "the players count in the size: Hana, Finn, Mo and Sam");
  assert.equal(vote.answers.size, 0);
  assert.equal(vote.result, null);
});

test("a vote id is not used again by a brain started later: the journal and the monitor keep both", () => {
  const ids = [Date.parse("2026-12-27T20:00:00Z"), Date.parse("2026-12-28T09:00:00Z")].map((startedAt) => {
    const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => 0, wallNow: () => startedAt, log: () => {} });
    b.join("Hana", votePeer(["Hana", "Ayla"]).fake);
    b.join("Ayla", votePeer().fake);
    const first = voteOf(b.votes.openVote(joinAyla, 0));
    b.votes.cancelVote(first.id);
    return [first.id, voteOf(b.votes.openVote(joinAyla, 0)).id];
  }).flat();
  assert.equal(new Set(ids).size, 4, ids.join(" "));
});

test("a vote on a player who asks to live there asks every bot of the host's land, the asking host included; a member player counts in the size", () => {
  for (const [said, result, refusedLately] of [[true, "passed", false], [false, "refused", true]] as const) {
    const { b, clock } = voteBoard();
    b.join("A", votePeer(["A", "B", "C", "Pia"]).fake);
    b.join("B", votePeer().fake);
    b.join("C", votePeer().fake);
    const vote = voteOf(b.votes.openVote({ kind: "ask", asker: "A", candidate: "Tester", host: "A", door: null }, clock.now()));
    assert.deepEqual([vote.asked, vote.size, actingBot(vote)], [["A", "B", "C"], 4, "A"]);
    b.votes.answerVote(vote.id, "A", said, clock.now());
    b.votes.answerVote(vote.id, "B", said, clock.now());
    if (said) b.votes.answerVote(vote.id, "C", said, clock.now());
    assert.equal(b.votes.openVoteOf("A"), undefined, `${result}: closed`);
    assert.equal(b.votes.refusedLately("Tester", "A", clock.now()), refusedLately, result);
  }
});

test("a land that no bot of this brain holds opens no vote", () => {
  const { b, clock } = voteBoard();
  b.join("Finn", votePeer(["Hana", "Sam"]).fake);
  assert.deepEqual(b.votes.openVote(joinAyla, clock.now()), { nobody: true });
});

test("a second vote for the same asker, candidate or host is answered with the open vote and names the clash", () => {
  const { b, clock } = joinBoard();
  const open = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.deepEqual(b.votes.openVote({ ...joinAyla, candidate: "Sam" }, clock.now()), { open, why: "asker" });
  assert.deepEqual(b.votes.openVote({ ...joinAyla, asker: "Finn", host: "Mo" }, clock.now()), { open, why: "candidate" });
  assert.deepEqual(b.votes.openVote({ ...joinAyla, asker: "Finn", candidate: "Lio" }, clock.now()), { open, why: "host" });
});

test("a claim of a house whose door a vote is already deciding is answered with that vote and names the door", () => {
  const door = { x: 1, y: 64, z: 2 };
  const { b, clock, vote } = claimOf(door);
  assert.deepEqual(b.votes.openVote({ kind: "claim", asker: "Lio", candidate: "Lio", host: null, door: { ...door } }, clock.now()), { open: vote, why: "door" });
});

test("the asker's own open vote is the clash named, whatever the order the votes were opened in", () => {
  const claim: VoteSpec = { kind: "claim", asker: "Rik", candidate: "Rik", host: null, door: { x: 1, y: 64, z: 2 } };
  for (const order of [[joinAyla, claim], [claim, joinAyla]]) {
    const { b, clock } = joinBoard();
    b.join("Rik", votePeer(["Rik", "Mo"]).fake);
    const opened = order.map((spec) => voteOf(b.votes.openVote(spec, clock.now())));
    const own = opened.find((vote) => vote.asker === "Rik");
    // Rik asks to join Hana: Ayla's join holds that host, and Rik's own claim is open.
    assert.deepEqual(b.votes.openVote({ kind: "join", asker: "rik", candidate: "rik", host: "Hana", door: null }, clock.now()), { open: own, why: "asker" });
  }
});

test("a voter is shown the vote of the speaker that asks it until it answered, and never one that does not ask it", () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.deepEqual(b.votes.voteAsking("finn", "AYLA"), vote, "names are compared without case");
  assert.equal(b.votes.voteAsking("Sam", "Ayla"), undefined, "a player is not asked");
  assert.equal(b.votes.voteAsking("Finn", "Ivo"), undefined, "Ivo asks nothing");
  b.votes.answerVote(vote.id, "Finn", true, clock.now());
  assert.equal(b.votes.voteAsking("Finn", "Ayla"), undefined, "Finn answered");
  assert.equal(b.votes.voteAsking("Mo", "Ayla")?.id, vote.id, "Mo still has to");
});

test("the asker's open vote is found by the asker only, not by its candidate", () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote({ kind: "invite", asker: "Ivo", candidate: "Sam", host: "Hana", door: null }, clock.now()));
  assert.deepEqual(b.votes.openVoteOf("ivo"), vote);
  assert.equal(b.votes.openVoteOf("Sam"), undefined, "the candidate asked nothing");
});

test("a vote past its deadline is shown to no voter and is no longer the asker's open vote", async () => {
  const { b, clock, hana } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(3 * minute);
  assert.equal(b.votes.voteAsking("Finn", "Ayla")?.id, vote.id, "exactly on the deadline");
  assert.equal(b.votes.openVoteOf("Ayla")?.id, vote.id);
  await clock.advance(1);
  assert.equal(b.votes.voteAsking("Finn", "Ayla"), undefined);
  assert.equal(b.votes.openVoteOf("Ayla"), undefined);
  assert.deepEqual(hana.calls, ["closed silent"], "the read closed it, once");
});

test("a cancelled vote tells the asker's journal only, keeps nothing and takes no later answer", () => {
  const { b, clock, hana, ayla } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  b.votes.answerVote(vote.id, "Hana", false, clock.now());
  b.votes.cancelVote(vote.id);
  b.votes.cancelVote(vote.id);
  assert.deepEqual(ayla.calls, ["answered Hana no", "logged cancelled"], "told once, whatever is cancelled again");
  assert.deepEqual(hana.calls, [], "nobody acts on a cancelled vote");
  assert.equal(b.votes.answerVote(vote.id, "Finn", false, clock.now()), "closed");
  assert.equal(b.votes.refusedLately("Ayla", "Hana", clock.now()), false, "one no was no refusal");
  assert.equal(b.votes.openVoteOf("Ayla"), undefined);
  assert.ok("vote" in b.votes.openVote(joinAyla, clock.now()), "a new vote can open");
});

test("a cancel after the deadline is too late: the vote closes by its answers", async () => {
  const { b, clock, hana, ayla } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  await clock.advance(3 * minute + 1);
  b.votes.cancelVote(vote.id);
  assert.deepEqual(hana.calls, ["closed passed"]);
  assert.deepEqual(ayla.calls, ["answered Hana yes", "logged passed"]);
});

test("an asker that cancels from inside voteAnswered ends the vote: nobody acts on the answers", () => {
  const { b, clock, hana, ayla } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  ayla.fake.voteAnswered = (answered, by) => { if (by === "Finn") b.votes.cancelVote(answered.id); };
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken", "two yes of three would have passed it");
  assert.deepEqual(ayla.calls, ["logged cancelled"]);
  assert.deepEqual(hana.calls, []);
});

test("a lapse past offersForgetMinutes drops a refusal and a door hold, so neither is kept for the life of the process", async () => {
  const door = { x: 1, y: 64, z: 2 };
  const { b, clock, vote } = claimOf(door);
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  b.votes.answerVote(vote.id, "Mo", true, clock.now());
  const other = voteOf(b.votes.openVote({ kind: "claim", asker: "Ren", candidate: "Ren", host: null, door: { x: 9, y: 64, z: 2 } }, clock.now()));
  b.votes.answerVote(other.id, "Hana", false, clock.now());
  const then = clock.now();
  // Asked as of the close (`then`), an entry answers true exactly while the board still holds it.
  await clock.advance(60 * minute);
  b.lapse(clock.now());
  assert.equal(b.votes.doorHeld(door, "Lio", then), true, "exactly offersForgetMinutes after: kept");
  assert.equal(b.votes.refusedLately("Ren", "Hana", then, { x: 9, y: 64, z: 2 }), true);
  await clock.advance(1);
  b.lapse(clock.now());
  assert.equal(b.votes.doorHeld(door, "Lio", then), false, "one millisecond later: dropped");
  assert.equal(b.votes.refusedLately("Ren", "Hana", then, { x: 9, y: 64, z: 2 }), false);
});

test("the whisper drops the voters that refused it and starts the deadline from that whisper", async () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(2 * minute);
  const whispered = b.votes.whisperedVote(vote.id, ["Finn", "Mo"], clock.now());
  assert.deepEqual(whispered?.asked, ["Finn", "Mo"]);
  assert.equal(whispered?.deadline, clock.now() + 3 * minute, "startMinutes from the whisper, not from the opening");
});

test("a whisper that reached nobody closes the vote silently and tells the host once", () => {
  const { b, clock, hana } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.whisperedVote(vote.id, [], clock.now())?.result, "silent");
  assert.deepEqual(hana.calls, ["closed silent"]);
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "closed");
});

test("an answer is taken once; a second answer, one from a bot not asked, or one for a closed vote is not taken", () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "Finn", false, clock.now()), "not_asked", "a second answer from Finn");
  assert.equal(b.votes.answerVote(vote.id, "Ayla", true, clock.now()), "not_asked", "the candidate is never asked");
  assert.equal(b.votes.answerVote(vote.id, "Sam", true, clock.now()), "not_asked", "a player is never asked");
  assert.equal(b.votes.answerVote("vote-missing", "Finn", true, clock.now()), "closed", "an id that is no open vote");
});

test("a second answer made from inside voteClosed is closed, and the host is told once", () => {
  let inside: string | undefined;
  const { b, clock, hana } = joinBoard((closed) => {
    inside = b.votes.answerVote(closed.id, "Mo", false, clock.now());
  });
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken");
  assert.equal(inside, "closed");
  assert.deepEqual(hana.calls, ["closed passed"]);
});

test("a passed join closes at once: the host alone acts on it, the asker hears each answer and the result once", () => {
  const { b, clock, hana, finn, mo, ayla, ivo } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  assert.deepEqual(hana.calls, [], "one yes of three does not decide it");
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken");
  assert.deepEqual(hana.calls, ["closed passed"]);
  assert.deepEqual(finn.calls, []);
  assert.deepEqual(mo.calls, []);
  assert.deepEqual(ayla.calls, ["answered Hana yes", "answered Finn yes", "logged passed"], "the asker is the candidate");
  assert.deepEqual(ivo.calls, [], "Ivo asked for nothing here");
});

test("a refused join is remembered for offersForgetMinutes: the candidate is not offered to the host or the members asked", () => {
  const { b, clock } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", false, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "Finn", false, clock.now()), "taken", "two no of three refuse it");
  assert.equal(b.votes.refusedLately("Ayla", "Hana", clock.now()), true, "the host");
  assert.equal(b.votes.refusedLately("Ayla", "Mo", clock.now()), true, "an asked member that did not answer");
  assert.equal(b.votes.refusedLately("Ayla", "Sam", clock.now()), false, "a player was not asked");
  assert.equal(b.votes.refusedLately("Ayla", "Hana", clock.now() + 60 * minute), true, "exactly offersForgetMinutes later: still remembered");
  assert.equal(b.votes.refusedLately("Ayla", "Hana", clock.now() + 60 * minute + 1), false, "one millisecond later: forgotten");
});

test("a vote silent at its deadline remembers no refusal, tells the host silent, and may be opened again", async () => {
  const { b, clock, hana } = joinBoard();
  voteOf(b.votes.openVote(joinAyla, clock.now()));
  await clock.advance(3 * minute + 1);
  b.lapse(clock.now());
  assert.deepEqual(hana.calls, ["closed silent"]);
  assert.equal(b.votes.refusedLately("Ayla", "Hana", clock.now()), false);
  assert.ok("vote" in b.votes.openVote(joinAyla, clock.now()), "a silent vote does not block the next one");
});

test("an open vote is open at its deadline and closes with its result one millisecond later", async () => {
  const { b, clock, hana } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  await clock.advance(3 * minute);
  b.lapse(clock.now());
  assert.deepEqual(hana.calls, [], "exactly on the deadline the vote is still open");
  await clock.advance(1);
  b.lapse(clock.now());
  assert.deepEqual(hana.calls, ["closed passed"], "one yes at the deadline: passed (yes > no)");
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "closed");
});

test("a voter that leaves the game keeps the answer it gave", () => {
  const { b, clock, hana } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken");
  b.leave("Finn");
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  assert.deepEqual(hana.calls, ["closed passed"], "Finn's yes still counts: two of three");
});

test("the size counts the members and each newcomer agreed with one of them once, until it is forgotten", () => {
  const { b } = voteBoard();
  const members = ["Hana", "Finn", "Mo"];
  assert.equal(b.votes.voteSize(members), 3);
  b.votes.agreeNewcomer("Ayla", "Finn");
  b.votes.agreeNewcomer("Ayla", "Mo");
  assert.equal(b.votes.voteSize(members), 4, "one newcomer, counted once");
  b.votes.agreeNewcomer("Mo", "Hana");
  assert.equal(b.votes.voteSize(members), 4, "a member is not a newcomer");
  b.votes.agreeNewcomer("Lio", "Sam");
  assert.equal(b.votes.voteSize(members), 4, "agreed with a player: not one of these members");
  b.votes.forgetNewcomer("Ayla");
  assert.equal(b.votes.voteSize(members), 3);
});

/** Ren asks to take the free house at `door`; Ren's land is Ren, Hana and Mo, so Hana and Mo are asked. */
function claimOf(door: { x: number; y: number; z: number }) {
  const { b, clock } = voteBoard();
  const ren = votePeer(["Ren", "Hana", "Mo"]);
  const lio = votePeer();
  b.join("Ren", ren.fake);
  b.join("Hana", votePeer().fake);
  b.join("Mo", votePeer().fake);
  b.join("Lio", lio.fake);
  const vote = voteOf(b.votes.openVote({ kind: "claim", asker: "Ren", candidate: "Ren", host: null, door }, clock.now()));
  return { b, clock, ren, lio, vote };
}

test("a passed claim holds its door against the other bots until it is ended, and the claimant is told once", () => {
  const door = { x: 1, y: 64, z: 2 };
  const { b, clock, ren, lio, vote } = claimOf(door);
  assert.deepEqual(vote.asked, ["Hana", "Mo"]);
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "Mo", true, clock.now()), "taken");
  assert.deepEqual(ren.calls, ["answered Hana yes", "answered Mo yes", "logged passed", "closed passed"]);
  assert.equal(b.votes.passedClaim("Ren", door, clock.now()), true, "the claimant holds it");
  assert.equal(b.votes.passedClaim("Lio", door, clock.now()), false);
  assert.equal(b.votes.doorHeld(door, "Lio", clock.now()), true, "held against another bot");
  assert.equal(b.votes.doorHeld(door, "Ren", clock.now()), false, "not against the claimant");
  b.votes.endPassedClaim(door);
  assert.equal(b.votes.doorHeld(door, "Lio", clock.now()), false, "ended by endPassedClaim");
  assert.equal(b.votes.passedClaim("Ren", door, clock.now()), false);
  assert.deepEqual(lio.calls, []);
});

test("a passed claim's door is held for offersForgetMinutes after it passed, the boundary included", async () => {
  const door = { x: 1, y: 64, z: 2 };
  const { b, clock, vote } = claimOf(door);
  b.votes.answerVote(vote.id, "Hana", true, clock.now());
  b.votes.answerVote(vote.id, "Mo", true, clock.now());
  await clock.advance(60 * minute);
  assert.equal(b.votes.doorHeld(door, "Lio", clock.now()), true, "exactly offersForgetMinutes after: still held");
  await clock.advance(1);
  assert.equal(b.votes.doorHeld(door, "Lio", clock.now()), false, "one millisecond later: released");
  assert.equal(b.votes.passedClaim("Ren", door, clock.now()), false);
});

test("an answer given from inside voteAnswered closes the vote once", () => {
  const { b, clock, hana, ayla } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  ayla.fake.voteAnswered = (answered, by, yes) => {
    ayla.calls.push(`answered ${by} ${yes ? "yes" : "no"}`);
    if (by === "Finn") b.votes.answerVote(answered.id, "Mo", true, clock.now());
  };
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "Finn", true, clock.now()), "taken");
  assert.deepEqual(hana.calls, ["closed passed"]);
  assert.deepEqual(ayla.calls, ["answered Hana yes", "answered Finn yes", "answered Mo yes", "logged passed"]);
});

test("a whisper to some voters keeps the one who already answered among the asked", () => {
  const { b, clock, hana } = joinBoard();
  const vote = voteOf(b.votes.openVote(joinAyla, clock.now()));
  assert.equal(b.votes.answerVote(vote.id, "Hana", true, clock.now()), "taken");
  const whispered = b.votes.whisperedVote(vote.id, ["Finn"], clock.now());
  assert.deepEqual(whispered?.asked, ["Hana", "Finn"]);
  assert.deepEqual(hana.calls, []);
});

test("an invitation refused by the host and a member is remembered for each asked member and the host, by name in any case", () => {
  const { b, clock, hana, ivo } = joinBoard();
  const vote = voteOf(b.votes.openVote({ kind: "invite", asker: "Ivo", candidate: "Sam", host: "Hana", door: null }, clock.now()));
  assert.deepEqual(vote.asked, ["Hana", "Finn", "Mo", "Ayla"]);
  assert.equal(b.votes.answerVote(vote.id, "hana", false, clock.now()), "taken");
  assert.equal(b.votes.answerVote(vote.id, "FINN", false, clock.now()), "taken");
  assert.deepEqual(ivo.calls, ["answered Hana no", "answered Finn no", "logged refused", "closed refused"]);
  assert.deepEqual(hana.calls, []);
  assert.equal(b.votes.refusedLately("SAM", "hana", clock.now()), true);
  assert.equal(b.votes.refusedLately("Sam", "Finn", clock.now()), true);
  assert.equal(b.votes.refusedLately("Sam", "Mo", clock.now()), true, "a member who did not answer is remembered too");
});

test("the open claim vote of a house is found by its door: none once it closed, none past its deadline", async () => {
  const door = { x: 1, y: 64, z: 2 };
  const closed = claimOf(door);
  assert.equal(closed.b.votes.openVoteOfDoor({ ...door })?.id, closed.vote.id);
  assert.equal(closed.b.votes.openVoteOfDoor({ x: 9, y: 64, z: 2 }), undefined, "another door");
  closed.b.votes.answerVote(closed.vote.id, "Hana", false, closed.clock.now());
  assert.equal(closed.b.votes.openVoteOfDoor(door), undefined, "closed");
  const overdue = claimOf(door);
  await overdue.clock.advance(3 * 60_000);
  assert.equal(overdue.b.votes.openVoteOfDoor(door)?.id, overdue.vote.id, "at its deadline it still waits");
  await overdue.clock.advance(1);
  assert.equal(overdue.b.votes.openVoteOfDoor(door), undefined, "past it");
});

test("a claim refused is remembered for its door only, and the memory ends offersForgetMinutes after the refusal", async () => {
  const door = { x: 1, y: 64, z: 2 };
  const { b, clock, vote } = claimOf(door);
  assert.equal(b.votes.answerVote(vote.id, "Hana", false, clock.now()), "taken");
  assert.equal(b.votes.refusedLately("Ren", "Hana", clock.now(), door), true, "one no of two asked refuses it at once");
  assert.equal(b.votes.refusedLately("Ren", "Hana", clock.now(), { x: 9, y: 64, z: 2 }), false, "another door is not refused");
  assert.equal(b.votes.refusedLately("Ren", "Hana", clock.now()), false, "without a door it is not this claim");
  await clock.advance(60 * 60_000);
  assert.equal(b.votes.refusedLately("Ren", "Hana", clock.now(), door), true, "exactly offersForgetMinutes after: still remembered");
  await clock.advance(1);
  assert.equal(b.votes.refusedLately("Ren", "Hana", clock.now(), door), false, "one millisecond later: forgotten");
});
