// An invitation put to the vote (collaboration S4, spec D1-D6): a member of a village of three or more that proposes to a
// friend asks its members first, its own yes counted. The friend hears nothing until the vote passes; the passed vote
// posts the offer and whispers it the line.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { answers, DIM, DIRK_DOOR, journaled, MINUTE, openVoteOf, plotRow, talk, villager, whispers, World, type Villager } from "./village-fixtures.test.ts";

const HANA_DOOR = DIRK_DOOR;
const SAID = "Come and live beside us?";
const VOTES_FIRST = `Your village votes first: your words go to the members, not to "Tom".`;
const FREE_DOOR = { x: 100, y: 64, z: 21 };
const FREE_HOUSE = { builder: "Hana", door: FREE_DOOR, facing: "south" as const, ...plotBox("home", FREE_DOOR), template: "medieval-small", materials: {} };

interface VillageSpec {
  /** Bots that are members of Hana's land. */
  readonly members?: readonly string[];
  /** Members of the land on no board (players). */
  readonly players?: readonly string[];
}

/** Hana's land with its members and a free house of hers; Tom, its best friend, counts Hana its own. */
function village({ members = ["Finn", "Mo"], players = [] }: VillageSpec = {}) {
  const world = new World(["Hana", ...members, "Tom", "Ayla"]);
  const hanaRates: Record<string, number> = { Tom: 70 };
  const hana = villager(world, "Hana", { door: HANA_DOOR, rates: hanaRates });
  const door = (index: number) => ({ x: 121 + 21 * index, y: 64, z: 0 });
  const rows = [...members, ...players].map((name, index) => plotRow(900 + index, "home", door(index), name, { village: true }));
  hana.memory.areas.push(...rows);
  hana.controller.freeHouses.built(FREE_HOUSE, DIM);
  const bots = new Map(members.map((name, index) => [name, villager(world, name, { door: door(index) })] as const));
  const tomRates: Record<string, number> = { Hana: 70 };
  const tom = villager(world, "Tom", { door: { x: 0, y: 64, z: 0 }, rates: tomRates });
  tom.controller.told(["Hana"]);
  for (const bot of [hana, ...bots.values(), tom]) bot.controller.saw(bot.snapshot());
  return { world, hana, hanaRates, bots, tom, tomRates, rows };
}

const says = (bot: Villager, action: "propose" | "cancel", to: string) => bot.controller.talk.speaking(talk({ action }, SAID), to, undefined, bot.snapshot());

/** Hana says it wants Tom beside its land; resolves once the voters it asks have their whisper. */
async function invite(hana: Villager) {
  const line = says(hana, "propose", "Tom");
  await line.asking;
  return { say: line.say, whisper: line.whisper };
}

const offerToTom = (world: World) => world.board.offerBetween("Hana", "Tom");
const toTom = (hana: Villager) => whispers(hana).filter((line) => line.to === "Tom");
/** The bot's next status no longer lists `name`. */
const loses = (bot: Villager, name: string) => bot.controller.saw({ ...bot.snapshot(), players: bot.snapshot().players.filter((player) => player.username !== name) });

test("a member of a village of three that proposes opens a vote with its own yes: the members are whispered, the friend is not, no offer is posted", async () => {
  const { world, hana, tom } = village();
  assert.deepEqual(await invite(hana), { say: "", whisper: false });
  assert.deepEqual(whispers(hana), [{ message: SAID, to: "Finn" }, { message: SAID, to: "Mo" }]);
  const vote = openVoteOf(world, "Hana");
  assert.deepEqual([vote.kind, vote.candidate, vote.host, vote.size, [...vote.asked], [...vote.answers]], ["invite", "Tom", "Hana", 3, ["Hana", "Finn", "Mo"], [["Hana", true]]]);
  assert.equal(offerToTom(world), null);
  assert.deepEqual(hana.votes.map((line) => line.event), ["vote_opened", "vote_answered"]);
  assert.deepEqual(journaled(hana), []);
  assert.deepEqual(hana.told, [VOTES_FIRST]);
  assert.equal(world.board.cardOf("Finn", "Hana")?.owner, "Hana");
  const atTom = tom.controller.talk.chatInput("Hana", tom.snapshot());
  assert.equal(atTom?.offered, false);
  assert.doesNotMatch(atTom!.facts, /voting/u);
});

for (const [members, voted] of [[["Finn", "Mo"], true], [["Finn"], false]] as const) {
  test(`a member of a village of ${members.length + 1} that may invite a friend is ${voted ? "" : "not "}told its village votes first`, () => {
    const { hana } = village({ members });
    const input = hana.controller.talk.chatInput("Tom", hana.snapshot());
    assert.equal(input?.proposable, true);
    assert.equal(input!.facts.includes(VOTES_FIRST), voted);
  });
}

test("while the vote is open the inviter is told its village votes first and is offered no second proposal", async () => {
  const { world, hana } = village();
  await invite(hana);
  const { id } = openVoteOf(world, "Hana");
  const input = hana.controller.talk.chatInput("Tom", hana.snapshot())!;
  assert.equal(input.proposable, false);
  assert.ok(input.facts.includes(VOTES_FIRST), input.facts);
  assert.doesNotMatch(input.facts, /No proposal between you is open/u);
  assert.equal(hana.controller.opportunityFacts(hana.snapshot())?.invite, undefined, "not hinted while asked about");
  // The free house is taken meanwhile: the vote runs on, and the inviter is still told so.
  hana.controller.freeHouses.gone(FREE_DOOR, "Hana");
  assert.ok(hana.controller.talk.chatInput("Tom", hana.snapshot())?.facts.includes(VOTES_FIRST));
  assert.deepEqual(await invite(hana), { say: "", whisper: false });
  assert.equal(hana.told.at(-1), "a vote you asked for is already open: wait for it.");
  assert.equal(openVoteOf(world, "Hana").id, id);
});

test("a restart keeps no vote: the inviter may propose again", async () => {
  const before = village();
  await invite(before.hana);
  const after = village();
  after.hana.controller.load(before.hana.note());
  await invite(after.hana);
  assert.equal(openVoteOf(after.world, "Hana").candidate, "Tom");
});

test("a passed vote posts the offer and whispers the friend the line: its accept is the move, and its clock starts at the pass", async () => {
  const { world, hana, tom } = village();
  await invite(hana);
  const { id } = openVoteOf(world, "Hana");
  world.time += 2 * MINUTE;
  assert.deepEqual(toTom(hana), [], "nothing reaches the friend before the pass");
  answers(world, id, { Finn: true });
  assert.deepEqual(toTom(hana), [{ message: SAID, to: "Tom" }]);
  world.time += 2 * MINUTE;
  const offer = offerToTom(world);
  assert.deepEqual([offer?.proposer, offer?.partner, offer?.mover, offer?.voteId], ["Hana", "Tom", "partner", id]);
  assert.deepEqual(journaled(hana), ["invited"]);
  const seen = tom.controller.talk.chatInput("Hana", tom.snapshot())!;
  assert.deepEqual([seen.offered, seen.mover, seen.proposer], [true, "me", "Hana"]);
  assert.match(seen.facts, /A free house of theirs stands there\./u);
  await tom.controller.talk.answer(talk({ action: "accept" }), "Hana", seen.seenOfferId, tom.snapshot());
  assert.deepEqual([tom.note().pending?.role, tom.note().pending?.partner, tom.note().pending?.voted], ["mover", "Hana", true]);
  assert.deepEqual([hana.note().pending?.role, hana.note().pending?.partner], ["host", "Tom"]);
  assert.match(hana.controller.talk.chatInput("Tom", hana.snapshot())!.facts, /The members voted it\./u);
});

test("one bot and two players: its own yes passes the invitation at once", async () => {
  const { world, hana } = village({ members: [], players: ["Sam", "Pat"] });
  assert.ok(!hana.controller.talk.chatInput("Tom", hana.snapshot())!.facts.includes(VOTES_FIRST), "no member to ask: its words go to the friend");
  await invite(hana);
  assert.deepEqual(hana.told, []);
  assert.equal(world.board.votes.openVoteOf("Hana"), undefined);
  assert.equal(offerToTom(world)?.mover, "partner");
  assert.deepEqual(whispers(hana), [{ message: SAID, to: "Tom" }]);
  assert.deepEqual(hana.votes.map((line) => line.event), ["vote_opened", "vote_answered", "vote_closed"]);
});

test("members that do not answer leave the inviter's yes to decide at the deadline", async () => {
  const { world, hana } = village();
  await invite(hana);
  world.time += 3 * MINUTE + 1;
  assert.notEqual(offerToTom(world), null);
  assert.deepEqual(toTom(hana), [{ message: SAID, to: "Tom" }]);
});

test("a refused vote sends the friend nothing: the inviter is told the numbers, and no member asked invites it for a while", async () => {
  const { world, hana, tom, bots, rows } = village();
  await invite(hana);
  answers(world, openVoteOf(world, "Hana").id, { Finn: false, Mo: false });
  assert.equal(offerToTom(world), null);
  assert.deepEqual([toTom(hana), journaled(tom), tom.told], [[], [], []]);
  assert.deepEqual(journaled(hana), ["refused"]);
  assert.equal(hana.told.at(-1), `Your village voted no on inviting "Tom" (1 yes, 2 no): you cannot invite them again yet.`);
  assert.equal(hana.controller.talk.chatInput("Tom", hana.snapshot()), undefined);
  assert.equal(hana.controller.opportunityFacts(hana.snapshot())?.invite, undefined);
  const finn = bots.get("Finn")!;
  finn.memory.areas.push(plotRow(960, "home", HANA_DOOR, "Hana", { village: true }), ...rows.filter((row) => row.owner !== "Finn"));
  for (const member of [hana, finn]) {
    assert.deepEqual(says(member, "propose", "Tom"), { say: "", whisper: false });
    assert.equal(member.told.at(-1), `Your village voted against "Tom" living with you lately: you cannot invite them again yet.`);
  }
  world.time += 61 * MINUTE;
  world.wall += 61 * MINUTE;
  assert.deepEqual(hana.controller.opportunityFacts(hana.snapshot())?.invite, { partner: "Tom" });
});

test("after a refused invitation the friend's proposal to the inviter or an asked member is not taken: no vote opens, no member is whispered, the answer is the neutral line, no move is offered; after offersForgetMinutes it goes to its own vote", async () => {
  const { world, hana, tom } = village();
  await invite(hana);
  answers(world, openVoteOf(world, "Hana").id, { Finn: false, Mo: false });
  // Spec S4 D4: the refusal holds for the whole village, the inviter and each member that was asked; the friend is told nothing of it.
  assert.deepEqual(says(tom, "propose", "Hana"), { say: "", whisper: false });
  assert.deepEqual(tom.told.at(-1), `"Hana" cannot answer that now: try again in a few minutes.`);
  assert.equal(world.board.votes.openVoteOf("Tom"), undefined, "no vote opens on the friend's proposal");
  assert.equal(world.board.offerBetween("Tom", "Hana"), null);
  assert.notEqual(tom.controller.talk.chatInput("Hana", tom.snapshot())?.proposable, true, "the chat tier offers no move to Hana");
  assert.equal(tom.controller.opportunityFacts(tom.snapshot())?.offered, undefined, "the goal tier offers no move to Hana");
  assert.deepEqual(says(tom, "propose", "Finn"), { say: "", whisper: false }, "an asked member's refusal holds too");
  assert.equal(tom.told.at(-1), `"Finn" cannot answer that now: try again in a few minutes.`);
  assert.deepEqual(whispers(tom), [], "no member is whispered");
  world.time += 61 * MINUTE;
  world.wall += 61 * MINUTE;
  const line = says(tom, "propose", "Hana");
  await line.asking;
  assert.deepEqual({ say: line.say, whisper: line.whisper }, { say: SAID, whisper: true }, "after offersForgetMinutes the proposal goes its normal way");
  assert.deepEqual(tom.told.at(-1), "the members are voting");
  const vote = openVoteOf(world, "Tom");
  assert.deepEqual([vote.kind, vote.host, [...vote.asked]], ["join", "Hana", ["Hana", "Finn", "Mo"]]);
  answers(world, vote.id, { Hana: true, Finn: true });
  assert.equal(tom.note().pending?.partner, "Hana", "the members' second vote decides");
});

test("while its village votes, the inviter's line to the friend is not sent: its facts say its words go to the members", async () => {
  const { world, hana } = village();
  await invite(hana);
  const answer = (to: string) => hana.controller.talk.speaking(talk(undefined, "Hello there."), to, undefined, hana.snapshot());
  assert.equal(hana.controller.talk.chatInput("Tom", hana.snapshot())!.facts.includes(VOTES_FIRST), true);
  assert.deepEqual(answer("Tom"), { say: "", whisper: false });
  assert.deepEqual(answer("Finn"), { say: "Hello there.", whisper: false }, "a voter is answered as before");
  assert.equal(hana.controller.talk.underVote(["Finn", "Tom"]), "Tom");
  assert.equal(hana.controller.talk.underVote(["Finn"]), undefined);
  answers(world, openVoteOf(world, "Hana").id, { Finn: false, Mo: false });
  assert.deepEqual(answer("Tom"), { say: "Hello there.", whisper: false }, "the vote over, it talks to the friend again");
  assert.equal(hana.controller.talk.underVote(["Tom"]), undefined);
});

test("while its village votes on an invitation, each side knows why the other is silent: the inviter that it was put to a vote, the friend only that it has had no answer; nobody else", async () => {
  const { world, hana, tom } = village();
  const silences = () => [hana.controller.talk.silentByVote("Tom"), tom.controller.talk.silentByVote("Hana"), hana.controller.talk.silentByVote("Finn"), tom.controller.talk.silentByVote("Finn")];
  assert.deepEqual(silences(), [null, null, null, null]);
  await invite(hana);
  assert.deepEqual(silences(), ["put inviting Tom to a vote of your village", "Hana has not answered yet", null, null]);
  answers(world, openVoteOf(world, "Hana").id, { Finn: false, Mo: false });
  assert.deepEqual(silences(), [null, null, null, null], "the vote over, a silence is a silence");
});

test("the inviter's cancel ends the vote: nothing is said to the friend and it may invite it again", async () => {
  const { world, hana } = village();
  await invite(hana);
  const { id } = openVoteOf(world, "Hana");
  assert.deepEqual(says(hana, "cancel", "Tom"), { say: "", whisper: false });
  assert.equal(world.board.votes.openVoteOf("Hana"), undefined);
  assert.deepEqual(hana.votes.at(-1), { kind: "village", event: "vote_closed", id, result: "cancelled", yes: 1, no: 0, silent: 2 });
  assert.deepEqual(journaled(hana), ["cancelled"]);
  assert.equal(world.board.votes.answerVote(id, "Finn", true, world.time), "closed");
  assert.deepEqual(toTom(hana), []);
  await invite(hana);
  assert.equal(openVoteOf(world, "Hana").candidate, "Tom");
});

test("a friend under the friend band before the close: the next status cancels the vote", async () => {
  const { world, hana, hanaRates } = village();
  await invite(hana);
  hanaRates.Tom = 40;
  await hana.controller.atStatus(hana.snapshot());
  assert.equal(world.board.votes.openVoteOf("Hana"), undefined);
  assert.deepEqual([journaled(hana), toTom(hana), offerToTom(world)], [["cancelled"], [], null]);
  assert.equal(hana.told.at(-1), `Your invitation of "Tom" is cancelled, and Tom was told nothing: you no longer count them a friend.`);
});

const LAPSED = /^Your village said yes to inviting "Tom", but the invitation lapses: .+ You may propose it again later\.$/u;
for (const [when, change, event, told] of [
  ["a friend under the friend band", (at: ReturnType<typeof village>) => { at.hanaRates.Tom = 40; }, "cancelled", /you no longer count them a friend\.$/u],
  ["a friend that counts another closer", (at: ReturnType<typeof village>) => { at.tomRates.Finn = 90; }, "lapsed", LAPSED],
  ["a friend that joined a village", (at: ReturnType<typeof village>) => { at.tom.memory.areas.push(plotRow(970, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true })); }, "lapsed", LAPSED],
  ["a friend that agreed another move", (at: ReturnType<typeof village>) => { at.tom.controller.load({ pending: { partner: "Dirk", role: "host", door: null, at: "2026-12-25T12:00:00.000Z" }, refusedBy: null }); }, "lapsed", LAPSED],
  ["a friend out of the inviter's game", (at: ReturnType<typeof village>) => { loses(at.hana, "Tom"); }, "lapsed", LAPSED],
  ["an inviter out of the friend's game", (at: ReturnType<typeof village>) => { loses(at.tom, "Hana"); }, "lapsed", LAPSED],
  ["a friend that left the board", (at: ReturnType<typeof village>) => { at.world.board.leave("Tom"); }, "lapsed", LAPSED],
] as const) {
  test(`${when} by the pass: the invitation is ${event} and nothing is sent`, async () => {
    const at = village();
    await invite(at.hana);
    change(at);
    answers(at.world, openVoteOf(at.world, "Hana").id, { Finn: true });
    assert.deepEqual([journaled(at.hana), toTom(at.hana), offerToTom(at.world)], [[event], [], null]);
    assert.match(at.hana.told.at(-1)!, told);
  });
}

test("a friend that cannot be whispered at the pass: the offer lapses and the inviter is told", async () => {
  const { world, hana } = village();
  const say = hana.runtime.say.bind(hana.runtime);
  hana.runtime.say = async (message, to, shout) =>
    to === "Tom" ? { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>> : say(message, to, shout);
  await invite(hana);
  answers(world, openVoteOf(world, "Hana").id, { Finn: true });
  await new Promise((resolve) => setImmediate(resolve)); // the failed say and what follows it are promises only: one turn drains them
  assert.equal(hana.told.at(-1), `"Tom" could not be told of the invitation: it lapses. You may propose it again later.`);
  assert.deepEqual([journaled(hana), offerToTom(world)], [["invited", "lapsed"], null]);
});

for (const [who, change, told, hinted] of [
  ["counts another closer", (at: ReturnType<typeof village>) => { at.tomRates.Finn = 90; }, "Tom does not count you as its closest friend, so it cannot move beside you.", false],
  ["waits on another move", (at: ReturnType<typeof village>) => { at.tom.controller.load({ pending: { partner: "Dirk", role: "host", door: null, at: "2026-12-25T12:00:00.000Z" }, refusedBy: null }); }, "Tom cannot move beside you now: it is waiting on another move.", true],
] as const) {
  test(`a friend that ${who} is not put to the vote: the inviter is told why`, async () => {
    const at = village();
    change(at);
    assert.deepEqual(await invite(at.hana), { say: "", whisper: false });
    assert.equal(at.hana.told.at(-1), told);
    assert.deepEqual([at.world.board.votes.openVoteOf("Hana"), whispers(at.hana)], [undefined, []]);
    assert.equal(at.hana.controller.opportunityFacts(at.hana.snapshot())?.invite !== undefined, hinted, "a friend that counts another closer is not hinted again for a while");
  });
}

test("a village voting on a newcomer's join invites nobody meanwhile", async () => {
  const { world, hana } = village();
  const ayla = villager(world, "Ayla", { door: { x: -21, y: 64, z: 0 }, rates: { Hana: 70 } });
  hana.controller.told(["Ayla"]);
  ayla.controller.saw(ayla.snapshot());
  await says(ayla, "propose", "Hana").asking;
  assert.deepEqual(await invite(hana), { say: "", whisper: false });
  assert.equal(hana.told.at(-1), "Your village is voting on another newcomer: try again later.");
  assert.deepEqual([world.board.votes.openVoteOf("Hana"), offerToTom(world), whispers(hana)], [undefined, null, []]);
});

test("the invited friend that proposes to a voter meanwhile gets an answer that tells nothing", async () => {
  const { world, hana, tom } = village();
  await invite(hana);
  assert.deepEqual(says(tom, "propose", "Hana"), { say: "", whisper: false });
  assert.equal(tom.told.at(-1), `"Hana" cannot answer that now: try again in a few minutes.`);
  assert.deepEqual([openVoteOf(world, "Hana").candidate, offerToTom(world)], ["Tom", null]);
});

test("an inviter leaving the board ends its vote: nobody is asked any more", async () => {
  const { world, hana } = village();
  await invite(hana);
  const { id } = openVoteOf(world, "Hana");
  world.board.leave("Hana");
  assert.equal(world.board.votes.voteAsking("Finn", "Hana"), undefined);
  assert.equal(world.board.votes.answerVote(id, "Finn", true, world.time), "closed");
});

test("an overdue vote does not pass for an inviter that leaves: no offer of its is left on the board", async () => {
  const { world, hana } = village();
  await invite(hana);
  const { id } = openVoteOf(world, "Hana");
  world.time += 3 * MINUTE + 1;
  world.board.leave("Hana");
  assert.deepEqual([offerToTom(world), toTom(hana)], [null, []]);
  assert.deepEqual(hana.votes.at(-1), { kind: "village", event: "vote_closed", id, result: "cancelled", yes: 1, no: 0, silent: 2 });
});

test("after its join was voted down, a member asking it to live together is told the village is against, not that it was invited", async () => {
  const { world, hana, tom } = village();
  await says(tom, "propose", "Hana").asking;
  answers(world, openVoteOf(world, "Tom").id, { Hana: false, Finn: false });
  assert.deepEqual(says(hana, "propose", "Tom"), { say: "", whisper: false });
  assert.equal(hana.told.at(-1), `Your village voted against "Tom" living with you lately: you cannot invite them again yet.`);
});
