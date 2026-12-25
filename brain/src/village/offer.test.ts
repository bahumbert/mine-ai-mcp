import assert from "node:assert/strict";
import test from "node:test";
import { acceptRefusal, defaultMover, offerFor, proposalRefusal, type Candidate, type VillageFacts, type VillageOffer } from "./offer.ts";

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
