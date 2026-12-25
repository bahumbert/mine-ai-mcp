// Tests of what a chat says about a village move (collaboration S1, spec D3-D4): what each side is shown, the answers, the
// refusal and the answer-only rule.
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatDecision } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { answerOnly } from "./answer-line.ts";
import { agreed, AYLA_DOOR, DIM, DIRK_DOOR, friends, homeAt, journaled, MINUTE, plotRow, proposed, talk, villager, World, type Villager } from "./village-fixtures.test.ts";

test("chatInput offers the village to the best friend only: not the second friend, not a player outside the board", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70, Tom: 65 } });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  villager(world, "Tom");
  dirk.controller.told(["Ayla"]); // the line being answered was told with Dirk's card
  const offered = ayla.controller.talk.chatInput("Dirk", ayla.snapshot());
  assert.equal(offered?.offered, false);
  assert.match(offered!.facts, /^Living together with Dirk: their land: home, 0 farms, 0 pens, \d+ blocks away\. Yours: home, 0 farms, 0 pens\./u);
  assert.equal(ayla.controller.talk.chatInput("Tom", ayla.snapshot()), undefined);
  assert.equal(ayla.controller.talk.chatInput("Steve", ayla.snapshot()), undefined);
});

test("the facts line says it can be proposed only while no proposal is open: not to the proposer, the one asked, or a pair that agreed", async () => {
  const { world, ayla, dirk } = friends();
  dirk.controller.told(["Ayla"]);
  const open = `Members share farms; each keeps its own house. No proposal between you is open: your line can propose it, with "village" "propose".`;
  const before = ayla.controller.talk.chatInput("Dirk", ayla.snapshot())!.facts;
  assert.ok(before.endsWith(open), before);
  proposed(world, ayla, dirk);
  for (const seen of [ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), dirk.controller.talk.chatInput("Ayla", dirk.snapshot())]) {
    assert.match(seen!.facts, /^Living together with /u);
    assert.doesNotMatch(seen!.facts, /can propose it/u);
  }
  await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", dirk.controller.talk.chatInput("Ayla", dirk.snapshot())?.seenOfferId, dirk.snapshot());
  assert.doesNotMatch(ayla.controller.talk.chatInput("Dirk", ayla.snapshot())!.facts, /can propose it/u);
});

test("the facts line stays true for the bot that refused: it claims no open proposal, not that none was ever made", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  await dirk.controller.talk.answer(talk({ action: "refuse" }, "No."), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  const facts = dirk.controller.talk.chatInput("Ayla", dirk.snapshot())!.facts;
  assert.ok(facts.endsWith(`No proposal between you is open: your line can propose it, with "village" "propose".`), facts);
});

test("two friends at the same shown score are a tie, broken by the nearer home, not by the drift of their records", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70.2, Tom: 69.8 } });
  const dirk = villager(world, "Dirk", { door: { x: 200, y: 64, z: 0 } });
  const tom = villager(world, "Tom", { door: DIRK_DOOR });
  dirk.controller.told(["Ayla"]);
  tom.controller.told(["Ayla"]);
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Tom" } });
});

test("a proposal posts the offer with the proposer's facts and the partner sees it open, with the mover, the id and the feeling hint", () => {
  const { world, ayla, dirk } = friends();
  const { said, offer, seen } = proposed(world, ayla, dirk);
  assert.deepEqual(said, { say: "Let us do that.", whisper: true });
  assert.equal(offer?.mover, "partner");
  assert.deepEqual(offer?.proposerFacts, { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" });
  assert.equal(seen?.offered, true);
  assert.equal(seen?.proposer, "Ayla");
  assert.equal(seen?.mover, "me");
  assert.equal(seen?.seenOfferId, offer?.id);
  assert.equal(seen?.hint, "You feel like accepting: you count Ayla a friend.");
  assert.deepEqual(journaled(ayla), ["proposed"]);
  assert.equal(dirk.controller.talk.proposedToMe("Ayla"), true);
  assert.equal(ayla.controller.talk.proposedToMe("Dirk"), false);
});

for (const [rating, hint] of [[59.6, "You feel like accepting: you count Ayla a friend."], [-19.6, "You do not feel like accepting: you dislike Ayla."]] as const) {
  test(`the hint at ${rating} is read on the rounded score`, () => {
    const rates: Record<string, number> = { Ayla: 70 };
    const { world, ayla, dirk } = friends({ dirk: { door: DIRK_DOOR, rates } });
    proposed(world, ayla, dirk, "me");
    rates.Ayla = rating;
    assert.equal(dirk.controller.talk.chatInput("Ayla", dirk.snapshot())?.hint, hint);
  });
}

test("a proposal that names no mover moves the side with less, stated by the facts line", () => {
  const { world, ayla, dirk } = friends({ ayla: { plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 } }] } });
  const facts = ayla.controller.talk.chatInput("Dirk", ayla.snapshot())!.facts;
  assert.match(facts, /By default the one with less moves: Dirk\./u);
  ayla.controller.talk.speaking(talk({ action: "propose" }), "Dirk", undefined, ayla.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.mover, "partner");
  assert.equal(dirk.controller.talk.chatInput("Ayla", dirk.snapshot())?.mover, "me");
});

test("a held return posts no offer and leaves an open offer as it is", () => {
  const { world, ayla, dirk } = friends();
  assert.deepEqual(ayla.controller.talk.speaking(talk({ action: "propose" }, ""), "Dirk", undefined, ayla.snapshot()), { say: "", whisper: false });
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  proposed(world, ayla, dirk);
  assert.deepEqual(ayla.controller.talk.speaking(talk({ action: "cancel" }, "  "), "Dirk", undefined, ayla.snapshot()), { say: "  ", whisper: false });
  assert.notEqual(world.board.offerBetween("Ayla", "Dirk"), null);
});

test("a second proposal is answered: the second proposer is told to answer the first", () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  const said = dirk.controller.talk.speaking(talk({ action: "propose" }), "Ayla", undefined, dirk.snapshot());
  assert.deepEqual(said, { say: "Let us do that.", whisper: true });
  assert.deepEqual(dirk.told, ["Ayla already proposed living together: answer with \"village\" \"accept\" or \"refuse\"."]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.proposer, "Ayla");
});

test("a partner that counts another closer is never asked: the line is not sent, the proposer is told and keeps it as a refusal", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 65, Tom: 80 } });
  villager(world, "Tom");
  const said = ayla.controller.talk.speaking(talk({ action: "propose", mover: "them" }), "Dirk", undefined, ayla.snapshot());
  assert.equal(said.say, "");
  assert.deepEqual(ayla.told, ["Dirk does not count you as its closest friend, so it cannot move beside you."]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.equal(ayla.note().refusedBy?.partner, "Dirk");
  assert.equal(ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), undefined, "not offered again lately");
  world.wall += 61 * MINUTE;
  assert.notEqual(ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), undefined, "forgotten after offersForgetMinutes");
});

// The offer is Ayla's: `them` moves Dirk, who accepts it; `me` moves Ayla, whose rows are written at its next status.
for (const mover of ["them", "me"] as const) {
  test(`an accepted offer ("${mover}" moves) is pending on both sides: the mover writes the host's home and the host nothing from the card's home`, async () => {
    const temporary = (door: Position) => ({ home: homeAt(door, { wall: "dirt" }) });
    const { world, ayla, dirk } = friends({ ayla: temporary(AYLA_DOOR), dirk: temporary(DIRK_DOOR) });
    await agreed(world, ayla, dirk, mover);
    const [moving, host, door] = mover === "them" ? [dirk, ayla, AYLA_DOOR] : [ayla, dirk, DIRK_DOOR];
    assert.deepEqual([moving.note().pending?.role, moving.note().pending?.partner, moving.note().pending?.door], ["mover", host.name, door]);
    assert.deepEqual([host.note().pending?.role, host.note().pending?.partner], ["host", moving.name]);
    if (mover === "me") await moving.controller.atStatus(moving.snapshot());
    assert.deepEqual(moving.villageRows().map((area) => [area.owner, area.plot?.kind]), [[host.name, "home"]], "a temporary home is written for the move");
    await host.controller.atStatus(host.snapshot());
    assert.deepEqual(host.villageRows(), [], "the host writes no home from a card");
    assert.deepEqual(journaled(dirk), ["accepted"]);
    assert.deepEqual(journaled(ayla), ["proposed", "accepted"]);
    assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
    assert.equal(moving.notes.at(-1)?.kind, "village");
  });
}

test("an accept of another offer than the one shown is not applied, nor said", async () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  assert.equal((await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", "an-older-offer", dirk.snapshot())).say, "");
  assert.equal(dirk.note().pending, null);
  assert.equal(ayla.note().pending, null);
  assert.notEqual(world.board.offerBetween("Ayla", "Dirk"), null);
});

test("an accept the facts refuse leaves no note and is not said: the host has no signed home", async () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]); // Ayla has no home: it knows of Dirk's from the card Dirk told with a line
  proposed(world, ayla, dirk);
  const seen = dirk.controller.talk.chatInput("Ayla", dirk.snapshot());
  assert.equal((await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot())).say, "");
  assert.equal(dirk.note().pending, null);
  assert.equal(ayla.note().pending, null);
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.match(dirk.told.at(-1)!, /^I did not agree to live together with Ayla: the host has no signed home/u);
  assert.deepEqual(journaled(dirk), ["refused"]);
});

test("a refusal: the proposer keeps it and is not offered that partner for offersForgetMinutes", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  await dirk.controller.talk.answer(talk({ action: "refuse" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.equal(ayla.note().refusedBy?.partner, "Dirk");
  assert.deepEqual([ayla.controller.pendingMove(), dirk.controller.pendingMove()], [null, null]);
  assert.deepEqual(journaled(dirk), ["refused"]);
  assert.deepEqual(journaled(ayla), ["proposed", "refused"]);
  world.wall += 59 * MINUTE;
  assert.equal(ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), undefined);
  world.wall += 2 * MINUTE;
  assert.notEqual(ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), undefined);
});

test("an offer that nobody answers lapses after startMinutes, and both journal it", () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  world.time += 3 * MINUTE + 1;
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.deepEqual(journaled(ayla), ["proposed", "lapsed"]);
  assert.deepEqual(journaled(dirk), ["lapsed"]);
});

test("the proposer checks its own facts again when its offer is accepted: a member of a village by then lapses it", async () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk, "me");
  ayla.memory.areas.push(plotRow(900, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }));
  const seen = dirk.controller.talk.chatInput("Ayla", dirk.snapshot());
  assert.equal((await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot())).say, "", "a yes that lapses is not said");
  assert.equal(ayla.note().pending, null);
  assert.equal(dirk.note().pending, null, "the accepter's note is cleared");
  assert.deepEqual(journaled(ayla), ["proposed", "lapsed"]);
});

/** Ayla's own card to the accepter is not what decides: its facts are checked again when the offer is accepted. */
for (const [change, lapses, apply] of [
  ["two village homes", true, (ayla: Villager) => ayla.memory.areas.push(plotRow(920, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }), plotRow(921, "home", { x: -21, y: 64, z: 0 }, "Eve", { village: true }))],
  ["one village home", false, (ayla: Villager) => ayla.memory.areas.push(plotRow(920, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }))],
  ["no home any more", true, (ayla: Villager) => { ayla.memory.home = null; }],
  ["another pending move", true, (ayla: Villager) => ayla.controller.load({ pending: { partner: "Tom", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null })],
] as const) {
  test(`the host's own offer, accepted with ${change} by then, ${lapses ? "lapses" : "is agreed"}`, async () => {
    const { world, ayla, dirk } = friends();
    proposed(world, ayla, dirk, "them");
    apply(ayla);
    const seen = dirk.controller.talk.chatInput("Ayla", dirk.snapshot());
    await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
    assert.equal(dirk.note().pending !== null, !lapses);
    assert.equal(journaled(ayla).at(-1), lapses ? "lapsed" : "accepted");
  });
}

// A village of three or more votes on a newcomer (collaboration S4): a member is offered a move whatever its size.
test("a friend whose card lists 4 member houses is offered a move", () => {
  const { world, ayla } = friends();
  const list = Array.from({ length: 4 }, (_, index) => ({ owner: `Member${index}`, door: { x: 121 + 21 * index, y: 64, z: 0 } }));
  world.board.tell("Dirk", "Ayla", { owner: "Dirk", dimension: DIM, door: DIRK_DOOR, temporary: false, houses: list, plots: [] });
  assert.notEqual(ayla.controller.talk.chatInput("Dirk", ayla.snapshot()), undefined);
});

test("an open offer's facts name the same mover as the offer, from the proposer's side", () => {
  const { world, ayla, dirk } = friends();
  dirk.controller.told(["Ayla"]);
  ayla.controller.talk.speaking(talk({ action: "propose" }), "Dirk", undefined, ayla.snapshot());
  ayla.controller.told(["Dirk"]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.mover, "proposer");
  const seen = dirk.controller.talk.chatInput("Ayla", dirk.snapshot());
  assert.equal(seen?.mover, "them");
  assert.match(seen!.facts, /By default the one with less moves: Ayla\./u);
});

test("a proposer with no home is as far as it stands, and no distance is told when it is not known", () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]);
  proposed(world, ayla, dirk, "me");
  assert.match(dirk.controller.talk.chatInput("Ayla", dirk.snapshot())!.facts, /0 pens, 97 blocks away\. Yours:/u);
  assert.match(dirk.controller.talk.chatInput("Ayla", { ...dirk.snapshot(), players: [] })!.facts, /their land: no home, 0 farms, 0 pens\. Yours:/u);
});

test("the facts while a move is pending say what was agreed and how to end it", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  assert.equal(dirk.controller.talk.chatInput("Ayla", dirk.snapshot())?.facts, "You and Ayla agreed to live together: you move beside their land. \"village\" \"cancel\" ends it.");
  assert.equal(ayla.controller.talk.chatInput("Dirk", ayla.snapshot())?.facts, "You and Dirk agreed to live together: they move beside your land. \"village\" \"cancel\" ends it.");
});

test("the answer to an open offer is an answer: its act or later route, request and trade are dropped, its words kept", () => {
  const village = { facts: "", offered: true, seenOfferId: "Ayla-Dirk-1" };
  const give: ChatDecision = { say: "Deal.", route: "act", request: "give Ayla 5 bread", trade: { action: "accept", give: [], get: [], first: "me" }, village: { action: "accept" } };
  const lines: string[] = [];
  const answer = answerOnly(give, village, (line) => lines.push(line));
  assert.deepEqual([answer.say, answer.route, answer.request, answer.trade, answer.village], ["Deal.", "talk", "", undefined, { action: "accept" }]);
  assert.equal(lines.length, 1);
  assert.equal(answerOnly({ ...give, route: "later" }, village, () => {}).route, "talk");
  assert.equal(answerOnly({ ...give, route: "ignore", trade: undefined }, village, () => {}).route, "ignore");
  assert.equal(answerOnly({ ...give, route: "stop" }, village, () => {}).request, "");
  assert.deepEqual(answerOnly(give, { ...village, offered: false }, () => {}), give, "no offer shown: an ordinary line");
  assert.deepEqual(answerOnly({ ...give, village: { action: "propose" } }, village, () => {}).route, "act");
});

test("while a host's village votes on a newcomer, its accept or refuse is not said; once the vote is over its words are", () => {
  const world = new World(["Hana", "Finn", "Ayla"]);
  const hana = villager(world, "Hana", { door: DIRK_DOOR });
  hana.memory.areas.push(plotRow(900, "home", { x: 121, y: 64, z: 0 }, "Finn", { village: true }), plotRow(901, "home", { x: 142, y: 64, z: 0 }, "Pat", { village: true }));
  villager(world, "Finn");
  villager(world, "Ayla", { door: AYLA_DOOR, rates: { Hana: 70 } });
  const opened = world.board.votes.openVote({ kind: "join", asker: "Ayla", candidate: "Ayla", host: "Hana", door: null }, world.time);
  assert.ok("vote" in opened);
  const says = (action: "accept" | "refuse") => hana.controller.talk.speaking(talk({ action }, "No, sorry."), "Ayla", undefined, hana.snapshot());
  for (const action of ["accept", "refuse"] as const) assert.deepEqual(says(action), { say: "", whisper: false }, action);
  world.board.votes.cancelVote(opened.vote.id);
  assert.deepEqual(says("refuse"), { say: "No, sorry.", whisper: false });
});

// A yes the code refuses (plan 2026-12-23-collab-s1-move-in Task 5d): the chat call is given the code's reason, and the line
// of an accept that leaves no move is not said.
const NO_SIGN = "the host has no signed home: it needs a sign first";
const problem = (bot: Villager, speaker: string, aboutElse = false) => bot.controller.talk.chatInput(speaker, bot.snapshot())?.acceptProblem?.(aboutElse);
const yes = () => talk({ action: "accept" }, "Yes, let us.");
const answerShown = (bot: Villager, speaker: string, decision: ChatDecision, seenOfferId: string | undefined) => bot.controller.talk.answer(decision, speaker, seenOfferId, bot.snapshot());

/** Ayla and Dirk, friends; Dirk proposes to Ayla and moves, so Ayla answers. */
function dirkProposes() {
  const made = friends();
  made.dirk.controller.talk.speaking(talk({ action: "propose", mover: "me" }), "Ayla", undefined, made.dirk.snapshot());
  made.dirk.controller.told(["Ayla"]);
  return made;
}

/** The host Ayla holds an older agreement with Dirk, which a restart kept, while Dirk's new offer is open to it. */
function olderNote() {
  const made = dirkProposes();
  made.ayla.controller.load({ pending: { partner: "Dirk", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null });
  return made;
}

test("the check of a shown offer gives the reason its accept would be refused, and null for a sound one", () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]);
  proposed(world, ayla, dirk);
  assert.equal(problem(dirk, "Ayla"), NO_SIGN);
  assert.equal(problem(dirkProposes().ayla, "Dirk"), null);
});

test("a pending move with the speaker does not hide the refusal of the shown offer", () => {
  assert.equal(problem(olderNote().ayla, "Dirk"), "you are waiting on another move: answer or end it first");
});

test("an offer that ended since the check was read is told as no longer open", () => {
  const { world, ayla, dirk } = friends();
  const { offer } = proposed(world, ayla, dirk);
  const check = dirk.controller.talk.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  world.board.end(offer!.id, "Ayla", "cancelled");
  assert.equal(check(false), "Ayla's proposal is no longer open");
});

test("with no offer shown, a yes has none to accept unless the line is about something else", () => {
  const { dirk } = friends();
  dirk.controller.saw(dirk.snapshot());
  assert.equal(problem(dirk, "Ayla"), "Ayla has no proposal to live together open to you");
  assert.equal(problem(dirk, "Ayla", true), null);
});

test("no problem with the bot's own open offer, or once the two have agreed", async () => {
  const own = friends();
  proposed(own.world, own.ayla, own.dirk);
  assert.equal(problem(own.ayla, "Dirk"), null);
  const done = friends();
  await agreed(done.world, done.ayla, done.dirk);
  assert.deepEqual([problem(done.ayla, "Dirk"), problem(done.dirk, "Ayla")], [null, null]);
});

test("an offer gone because the move is agreed is no problem, and a yes of it is said", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const check = dirk.controller.talk.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId);
  assert.equal(check(false), null);
  assert.equal((await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId)).say, "Yes, let us.");
});

test("an offer gone while the speaker's house is already on the land is no problem", () => {
  const { world, ayla, dirk } = friends();
  const { offer } = proposed(world, ayla, dirk);
  const check = dirk.controller.talk.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  dirk.memory.areas.push(plotRow(900, "home", { x: 79, y: 64, z: 0 }, "Ayla", { village: true }));
  world.board.end(offer!.id, "Ayla", "cancelled");
  assert.equal(check(false), null);
});

test("an accept refused under an older move with the speaker is not said", async () => {
  const { ayla } = olderNote();
  const seen = ayla.controller.talk.chatInput("Dirk", ayla.snapshot());
  assert.equal((await answerShown(ayla, "Dirk", yes(), seen?.seenOfferId)).say, "");
});

test("a yes the read sent back refuses the offer with its reason, even if the facts now allow it, and the model's refusal is said", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const decision = await answerShown(dirk, "Ayla", { ...talk({ action: "refuse" }, "I cannot yet, Ayla."), acceptRefused: NO_SIGN }, seen?.seenOfferId);
  assert.equal(decision.say, "I cannot yet, Ayla.");
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.match(dirk.told.at(-1)!, /^I did not agree to live together with Ayla: the host has no signed home/u);
  assert.deepEqual(dirk.events.map((event) => [event.event, event.detail]), [["refused", NO_SIGN]]);
  assert.deepEqual([dirk.note().pending, ayla.note().pending], [null, null]);
});

// Guards. Mutants each must catch: every accept unsaid; the no-offer-shown accept unsaid; a refuse unsaid too.
for (const mover of ["me", "them"] as const) {
  test(`an accept that goes through is said as written ("${mover}" moves)`, async () => {
    const { world, ayla, dirk } = friends();
    const { seen } = proposed(world, ayla, dirk, mover);
    assert.equal((await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId)).say, "Yes, let us.");
    assert.notEqual(dirk.note().pending, null);
  });
}

test("with no offer shown the accept line is returned as it is, with no offer and with the bot's own open", async () => {
  const none = friends();
  assert.equal((await answerShown(none.dirk, "Ayla", yes(), undefined)).say, "Yes, let us.");
  const own = friends();
  proposed(own.world, own.ayla, own.dirk);
  assert.equal((await answerShown(own.ayla, "Dirk", yes(), undefined)).say, "Yes, let us.");
});

test("a refuse is said, applied or stale", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const no = talk({ action: "refuse" }, "No, thank you.");
  assert.equal((await answerShown(dirk, "Ayla", no, "an-older-offer")).say, "No, thank you.");
  assert.equal((await answerShown(dirk, "Ayla", no, seen?.seenOfferId)).say, "No, thank you.");
});
