import assert from "node:assert/strict";
import test from "node:test";
import { acceptRefusal, claimNeedsVote, claimOffered, claimRule, claimUsage, defaultMover, invitationRefusal, offerFor, proposalRefusal, type Candidate, type ClaimFacts, type ClaimRuleFacts, type ClaimVotes, type DoorVote, type VillageFacts, type VillageOffer } from "./offer.ts";

const friend = (name: string, over: Partial<Candidate> = {}): Candidate => ({
  name, band: "friend", score: 80, homeDistance: 10, reachable: true, refusedLately: false, knowsHome: true, ...over,
});
const me = { member: false, pending: false, hasHome: true };
const facts = (over: Partial<VillageFacts> = {}): VillageFacts => ({
  signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real", ...over,
});
const offer = (over: Partial<VillageOffer> = {}): VillageOffer => ({
  id: "Finn>Ayla", proposer: "Finn", partner: "Ayla", mover: "proposer", postedAt: 1_000_000, proposerFacts: facts(), ...over,
});

test("a friend who is the best liked is offered", () => {
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Ayla")] }), { partner: "Ayla" });
});

test("a bot at the like band is not offered", () => {
  assert.ok("no" in offerFor({ ...me, candidates: [friend("Ayla", { band: "like", score: 50 })] }));
});

test("a higher second friend is the one offered, and the lower one is not", () => {
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Theo", { score: 72 }), friend("Ayla", { score: 78 })] }), { partner: "Ayla" });
  assert.ok("no" in offerFor({ ...me, candidates: [friend("Theo", { score: 72 }), friend("Ayla", { score: 78, refusedLately: true })] }), "the best one refused lately: no offer to the lower one");
});

test("a tie on score goes to the nearer known home, then to board order", () => {
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Theo", { homeDistance: 40 }), friend("Ayla", { homeDistance: 10 })] }), { partner: "Ayla" });
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Theo", { homeDistance: 10 }), friend("Ayla", { homeDistance: 10 })] }), { partner: "Theo" }, "board order");
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Theo", { homeDistance: null }), friend("Ayla", { homeDistance: 40 })] }), { partner: "Ayla" }, "an unknown home is last");
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Ayla", { homeDistance: 40 }), friend("Theo", { homeDistance: null })] }), { partner: "Ayla" }, "a known home listed first stays first");
});

test("a member or a pending agreement, in either role, is not offered", () => {
  assert.ok("no" in offerFor({ ...me, member: true, candidates: [friend("Ayla")] }));
  assert.ok("no" in offerFor({ ...me, pending: true, candidates: [friend("Ayla")] }));
});

test("a partner that refused lately is not offered", () => {
  assert.ok("no" in offerFor({ ...me, candidates: [friend("Ayla", { refusedLately: true })] }));
});

test("a partner not on the board or offline is not offered", () => {
  assert.ok("no" in offerFor({ ...me, candidates: [friend("Ayla", { reachable: false })] }));
});

test("with neither side's home known, no offer is made; one known home is enough", () => {
  assert.ok("no" in offerFor({ ...me, hasHome: false, candidates: [friend("Ayla", { knowsHome: false })] }));
  assert.deepEqual(offerFor({ ...me, hasHome: false, candidates: [friend("Ayla", { knowsHome: true })] }), { partner: "Ayla" });
  assert.deepEqual(offerFor({ ...me, candidates: [friend("Ayla", { knowsHome: false })] }), { partner: "Ayla" });
});

test("a host with no signed home refuses", () => {
  assert.notEqual(acceptRefusal(offer(), facts({ signedHome: false })), null);
});

test("when the partner moves, the proposer is judged as the host", () => {
  const asHost = (over: Partial<VillageFacts> = {}) => offer({ mover: "partner", proposerFacts: facts(over) });
  assert.equal(acceptRefusal(asHost(), facts()), null);
  assert.equal(acceptRefusal(asHost({ signedHome: false }), facts()), "the host has no signed home: it needs a sign first");
  assert.equal(acceptRefusal(asHost({ members: 3 }), facts()), "the members of that village decide it by a vote");
  assert.notEqual(acceptRefusal(asHost(), facts({ partnerIsBest: false })), null, "the mover is the accepter and does not count the host");
});

test("a mover that is a member or already waiting is refused", () => {
  for (const over of [{ member: true }, { pending: true }]) assert.notEqual(acceptRefusal(offer({ proposerFacts: facts(over) }), facts()), null);
});

test("a mover whose best friend is not the host refuses", () => {
  assert.notEqual(acceptRefusal(offer({ proposerFacts: facts({ partnerIsBest: false }) }), facts()), null);
});

test("a host whose best friend is another bot still accepts", () => {
  assert.equal(acceptRefusal(offer(), facts({ partnerIsBest: false })), null);
});

test("an accepter pending as host refuses", () => {
  assert.notEqual(acceptRefusal(offer(), facts({ pending: true })), null);
});

test("a village of 3 or more takes a newcomer only through an offer a vote passed, however many it has", () => {
  for (const members of [3, 6]) {
    assert.equal(acceptRefusal(offer({ mover: "proposer" }), facts({ members })), "the members of that village decide it by a vote");
    assert.equal(acceptRefusal(offer({ mover: "proposer", voteId: "vote-1" }), facts({ members })), null);
  }
});

test("a passed vote waives no other check", () => {
  assert.notEqual(acceptRefusal(offer({ voteId: "vote-1" }), facts({ members: 3, signedHome: false })), null);
  assert.notEqual(acceptRefusal(offer({ voteId: "vote-1", proposerFacts: facts({ partnerIsBest: false }) }), facts({ members: 3 })), null);
});

test("what a proposer is answered before a vote opens: the host's facts, then the mover's, never the size", () => {
  assert.equal(proposalRefusal(offer(), facts({ members: 5 })), null);
  assert.equal(proposalRefusal(offer(), facts({ pending: true })), "it is waiting on another move");
  assert.equal(proposalRefusal(offer(), facts({ signedHome: false })), "the host has no signed home: it needs a sign first");
  assert.equal(proposalRefusal(offer({ proposerFacts: facts({ partnerIsBest: false }) }), facts()), "the mover does not count the host as its closest friend: nothing to do now");
});

test("a member never moves, whoever has the home and the plots", () => {
  assert.equal(defaultMover({ home: "real", plots: 5 }, { home: "none", plots: 0, member: true }), "me");
  assert.equal(defaultMover({ home: "none", plots: 0, member: true }, { home: "real", plots: 5 }), "them");
});

test("a village of 2 accepts", () => {
  assert.equal(acceptRefusal(offer({ mover: "proposer" }), facts({ members: 2 })), null);
});

test("the mover is the one without a home when only one has a home", () => {
  assert.equal(defaultMover({ home: "none", plots: 0 }, { home: "temporary", plots: 0 }), "me");
  assert.equal(defaultMover({ home: "real", plots: 0 }, { home: "none", plots: 0 }), "them");
});

test("the side with fewer plots moves", () => {
  assert.equal(defaultMover({ home: "real", plots: 1 }, { home: "real", plots: 2 }), "me");
  assert.equal(defaultMover({ home: "real", plots: 2 }, { home: "real", plots: 1 }), "them");
});

test("with equal plots, the temporary house moves before the real one", () => {
  assert.equal(defaultMover({ home: "temporary", plots: 1 }, { home: "real", plots: 1 }), "me");
  assert.equal(defaultMover({ home: "real", plots: 1 }, { home: "temporary", plots: 1 }), "them");
});

test("with all equal, the proposer moves", () => {
  assert.equal(defaultMover({ home: "real", plots: 1 }, { home: "real", plots: 1 }), "me");
  assert.equal(defaultMover({ home: "none", plots: 0 }, { home: "none", plots: 0 }), "me");
});

test("three bots at 70: after one agreement neither its mover nor its host is offered again, before or after the sign", () => {
  for (const [pending, member] of [[true, false], [false, true]] as const) {
    assert.ok("no" in offerFor({ member, pending, hasHome: true, candidates: [friend("Third", { score: 70 })] }), "the mover or the host");
  }
});

const FREE = { x: 40, y: 64, z: 9 };
const BEGUN = { x: 3, y: 64, z: 9 };
const NAMED = { x: -12, y: 70, z: 5 };

/** A member with no house on the village land that knows one free house, with the facts given changed. */
const claim = (over: Partial<ClaimFacts> = {}): ClaimFacts => ({
  pendingMover: false, member: true, freeDoors: [FREE], realHouseOnLand: false, claimDoor: null, namedDoors: [], ...over,
});

/** The facts of a member of a village of three that can ask its members about one door, with the facts given changed. */
const atDoor = (over: Partial<ClaimRuleFacts> = {}): ClaimRuleFacts => ({
  begun: false, held: false, pendingMover: false, named: false, member: true, size: 3, askable: true, passed: false, ...over,
});
const NOT_A_MEMBER = "you are no member of a village and agreed no move: a free house is for its newcomer; do something else";

for (const [when, over, rule] of [
  ["a claim begun, whatever holds", { begun: true, held: true, member: false, refused: { yes: 0, no: 2 } }, "allowed"],
  ["a door another bot passed or has open, a pending mover included", { held: true, pendingMover: true, named: true }, { no: "another claim of that house is being decided." }],
  ["a pending mover, refused or not", { pendingMover: true, member: false, refused: { yes: 0, no: 2 } }, "allowed"],
  ["a sign naming the bot at that door", { named: true, member: false }, "allowed"],
  ["a bot neither member nor mover", { member: false, size: 0 }, { no: NOT_A_MEMBER }],
  ["a village of two", { size: 2 }, "allowed"],
  ["no other member is a bot of this brain", { askable: false }, "allowed"],
  ["a claim its village passed", { passed: true, refused: { yes: 0, no: 2 } }, "allowed"],
  ["a claim refused lately", { refused: { yes: 1, no: 2 } }, { no: "the members said no (1 yes, 2 no).", voted: true }],
  ["a village of three with members to ask", {}, "vote"],
] as const) {
  test(`claimRule: ${when}`, () => {
    assert.deepEqual(claimRule(atDoor(over)), rule);
  });
}

/** What the village says of each door: `doors` keyed "x,y,z", the rest open and askable in a village of three. */
const votes = (doors: Readonly<Record<string, DoorVote>> = {}): ClaimVotes => ({ size: 3, askable: true, of: (door) => doors[`${door.x},${door.y},${door.z}`] ?? { held: false, passed: false } });

test("claimOffered keeps a door its vote may still give, and drops one held or refused; a village of two is offered as before", () => {
  const both = claim({ namedDoors: [NAMED] });
  assert.deepEqual(claimOffered({ ...both, votes: votes() }), [NAMED, FREE], "a door a vote decides stays listed");
  assert.deepEqual(claimOffered({ ...both, votes: votes({ "40,64,9": { held: true, passed: false } }) }), [NAMED]);
  assert.deepEqual(claimOffered({ ...both, votes: votes({ "40,64,9": { held: false, passed: false, refused: { yes: 0, no: 2 } } }) }), [NAMED]);
  assert.deepEqual(claimOffered({ ...both, votes: votes({ "40,64,9": { held: false, passed: true } }) }), [NAMED, FREE]);
});

test("a claim needs a vote for a door only when the rule says so", () => {
  assert.equal(claimNeedsVote({ ...claim(), votes: votes() }, [FREE]), true);
  assert.equal(claimNeedsVote({ ...claim({ pendingMover: true }), votes: votes() }, [FREE]), false);
  assert.equal(claimNeedsVote(claim(), [FREE]), false, "no village board: no vote");
  assert.equal(claimNeedsVote({ ...claim({ namedDoors: [NAMED] }), votes: votes() }, [NAMED]), false, "a sign already names it");
  // The line shows the first door: it asks for words only when that door's claim goes to the vote.
  assert.equal(claimNeedsVote({ ...claim({ namedDoors: [NAMED] }), votes: votes() }, [NAMED, FREE]), false);
});

test("a free house is offered to a member or a pending mover with no real house on the village land", () => {
  assert.deepEqual(claimOffered(claim()), [FREE]);
  assert.deepEqual(claimOffered(claim({ member: false, pendingMover: true })), [FREE]);
  assert.deepEqual(claimOffered(claim({ realHouseOnLand: true })), [], "it has a real house there");
  assert.deepEqual(claimOffered(claim({ member: false })), [], "neither a member nor a mover");
  assert.deepEqual(claimOffered(claim({ freeDoors: [] })), [], "no free house known");
});

test("a claim begun is offered whatever else holds, and alone: it is finished first", () => {
  assert.deepEqual(claimOffered(claim({ member: false, realHouseOnLand: true, freeDoors: [], claimDoor: BEGUN })), [BEGUN]);
  assert.deepEqual(claimOffered(claim({ claimDoor: BEGUN, namedDoors: [NAMED] })), [BEGUN]);
});

test("a sign naming the bot is offered whatever else holds, before the free houses it may claim, each door once", () => {
  assert.deepEqual(claimOffered(claim({ member: false, realHouseOnLand: true, namedDoors: [NAMED] })), [NAMED]);
  assert.deepEqual(claimOffered(claim({ namedDoors: [NAMED] })), [NAMED, FREE]);
  assert.deepEqual(claimOffered(claim({ namedDoors: [{ ...FREE }] })), [FREE]);
});

const SIGNED = { x: 0, y: 64, z: 42 };

test("a free house a sign offers is one more free house: offered to one that may claim and has no real house, each door once", () => {
  const freeSigns = [{ door: SIGNED, words: ["come in"] }];
  assert.deepEqual(claimOffered(claim({ freeSigns })), [FREE, SIGNED]);
  assert.deepEqual(claimOffered(claim({ freeDoors: [], freeSigns })), [SIGNED]);
  assert.deepEqual(claimOffered(claim({ realHouseOnLand: true, freeSigns })), []);
  assert.deepEqual(claimOffered(claim({ member: false, freeSigns })), []);
  assert.deepEqual(claimOffered(claim({ claimDoor: BEGUN, freeSigns })), [BEGUN]);
});

test("a member that knows a free house is offered to invite a friend, whatever its village's size", () => {
  const member = { member: true, pending: false, hasHome: true };
  assert.deepEqual(offerFor({ ...member, invites: true, candidates: [friend("Tom")] }), { partner: "Tom" });
  assert.ok("no" in offerFor({ ...member, candidates: [friend("Tom")] }), "a member that knows no free house");
  assert.ok("no" in offerFor({ ...member, pending: true, invites: true, candidates: [friend("Tom")] }), "waiting on a move");
  assert.ok("no" in offerFor({ ...member, invites: true, candidates: [friend("Tom", { band: "like", score: 50 })] }), "no friend at the friend band");
  assert.ok("no" in offerFor({ ...member, invites: true, candidates: [friend("Tom", { refusedLately: true })] }));
  assert.ok("no" in offerFor({ ...member, invites: true, candidates: [friend("Tom", { reachable: false })] }));
});

test("an invitation is refused for the inviter's own pending move and unsigned home, and for the friend's village, move and closest friend", () => {
  const invitation = (inviter: Partial<VillageFacts> = {}) => offer({ proposer: "Hana", partner: "Tom", mover: "partner", proposerFacts: facts({ member: true, members: 3, ...inviter }) });
  assert.equal(invitationRefusal(invitation(), facts()), null);
  assert.equal(invitationRefusal(invitation({ pending: true }), facts()), "you are waiting on another move");
  assert.equal(invitationRefusal(invitation({ signedHome: false }), facts()), "your home has no sign yet");
  assert.equal(invitationRefusal(invitation(), facts({ member: true })), "it is a member of a village");
  assert.equal(invitationRefusal(invitation(), facts({ pending: true })), "it is waiting on another move");
  assert.equal(invitationRefusal(invitation(), facts({ partnerIsBest: false })), "it does not count you as its closest friend");
});

test("the claim_house line names the first door to send and the other doors beside it, asks for the say when the members vote first, and says that the step walks there itself", () => {
  assert.equal(claimUsage([FREE, NAMED]), '{"skill":"claim_house","x":40,"y":64,"z":9}  make the house with that door your home: it walks there itself (other such doors: x=-12 y=70 z=5)');
  assert.equal(claimUsage([FREE], true), '{"skill":"claim_house","x":40,"y":64,"z":9,"say":"<ask the members>"}  make the house with that door your home; the members vote first; it walks there itself');
});
