// A join put to the vote (collaboration S4, spec D1-D6): from three members on, a proposal to live on a land opens a vote
// of its bots; the proposer whispers them, the host's answer is one vote, and the passed vote runs S1's accept.
import assert from "node:assert/strict";
import test from "node:test";
import { monotonicNow } from "../monotonic-clock.ts";
import { testPersona } from "../testing.ts";
import { createVillage } from "./controller.ts";
import { agreed, answers, AYLA_DOOR, DIRK_DOOR, friends, journaled, MINUTE, openVoteOf as voteOf, plotRow, talk, villager, whispers, World, type Villager } from "./village-fixtures.test.ts";

const HANA_DOOR = DIRK_DOOR;
const SAID = "Let us do that.";

interface LandSpec {
  /** Bots that are members of Hana's land. */
  readonly members?: readonly string[];
  /** Members of the land on no board (players). */
  readonly players?: readonly string[];
  /** Bots that propose to Hana. */
  readonly newcomers?: readonly string[];
}

/** Hana's land with its member rows, its member bots and the newcomers, each of which counts Hana its best friend. */
function land({ members = ["Finn", "Mo"], players = [], newcomers = ["Ayla"] }: LandSpec = {}) {
  const world = new World(["Hana", ...members, ...newcomers]);
  const rates: Record<string, number> = Object.fromEntries(newcomers.map((name) => [name, 70]));
  const hana = villager(world, "Hana", { door: HANA_DOOR, rates });
  const door = (index: number) => ({ x: 121 + 21 * index, y: 64, z: 0 });
  hana.memory.areas.push(...[...members, ...players].map((name, index) => plotRow(900 + index, "home", door(index), name, { village: true })));
  const bots = new Map(members.map((name, index) => [name, villager(world, name, { door: door(index) })] as const));
  const came = new Map(newcomers.map((name, index) => {
    const mine: Record<string, number> = { Hana: 70 };
    return [name, { bot: villager(world, name, { door: { x: -21 * index, y: 64, z: 0 }, rates: mine }), rates: mine }] as const;
  }));
  hana.controller.told(newcomers);
  for (const bot of [hana, ...bots.values(), ...[...came.values()].map((one) => one.bot)]) bot.controller.saw(bot.snapshot());
  const ayla = came.get(newcomers[0]!)!;
  return { world, hana, bots, came, ayla: ayla.bot, aylaRates: ayla.rates };
}

/** The newcomer says it wants to live with `host`: its line is sent, and the voters it asks have their whisper. */
async function propose(newcomer: Villager, host = "Hana", mover?: "me" | "them") {
  const line = newcomer.controller.talk.speaking(talk({ action: "propose", ...(mover !== undefined && { mover }) }), host, undefined, newcomer.snapshot());
  await line.asking;
  newcomer.controller.told([host]);
  return line;
}

/** The host reads the newcomer's line and answers it. */
async function hostSays(host: Villager, newcomer: string, action: "accept" | "refuse") {
  const seen = host.controller.talk.chatInput(newcomer, host.snapshot());
  await host.controller.talk.answer(talk({ action }), newcomer, seen?.seenOfferId, host.snapshot());
  return seen;
}

const offerBetween = (world: World, a = "Ayla", b = "Hana") => world.board.offerBetween(a, b);
const voteEvents = (bot: Villager) => bot.votes.map((line) => line.event);
const closedLine = (bot: Villager) => bot.votes.find((line) => line.event === "vote_closed");

test("a proposal to a village of three opens the vote, whispers the members but not the host, and posts the offer", async () => {
  const { world, hana, ayla } = land();
  const line = await propose(ayla);
  assert.deepEqual({ say: line.say, whisper: line.whisper }, { say: SAID, whisper: true }, "the host gets the line with the proposal");
  assert.deepEqual(whispers(ayla), [{ message: SAID, to: "Finn" }, { message: SAID, to: "Mo" }]);
  const vote = voteOf(world, "Ayla");
  assert.deepEqual([vote.kind, vote.candidate, vote.host, vote.size, [...vote.asked]], ["join", "Ayla", "Hana", 3, ["Hana", "Finn", "Mo"]]);
  assert.equal(vote.answers.size, 0, "no answer is written by code");
  assert.equal(offerBetween(world)?.mover, "proposer", "a member is never the mover");
  assert.deepEqual(ayla.told, ["the members are voting"]);
  assert.deepEqual(ayla.votes, [{ kind: "village", event: "vote_opened", id: vote.id, voteKind: "join", candidate: "Ayla", voters: ["Hana", "Finn", "Mo"], size: 3 }]);
  assert.match(ayla.controller.talk.chatInput("Hana", ayla.snapshot())!.facts, /Their village has 3 members, who vote\. The members of "Hana"'s village are voting on your proposal\./u);
  const seen = hana.controller.talk.chatInput("Ayla", hana.snapshot());
  assert.equal(seen?.offered, true, "the host has not voted yet");
});

test("a voter is told the asker's card with the vote question; one whose whisper is refused is not", async () => {
  const { world, ayla } = land();
  const say = ayla.runtime.say.bind(ayla.runtime);
  ayla.runtime.say = async (message, to, shout) =>
    to === "Mo" ? { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>> : say(message, to, shout);
  assert.deepEqual([world.board.cardOf("Finn", "Ayla"), world.board.cardOf("Mo", "Ayla")], [null, null], "nothing told before the question");
  await propose(ayla);
  assert.equal(world.board.cardOf("Finn", "Ayla")?.owner, "Ayla");
  assert.equal(world.board.cardOf("Mo", "Ayla"), null);
});

test("while the village votes on a proposal its asker knows why the host is silent; the host and the members know of no such silence", async () => {
  const { world, hana, ayla, bots } = land();
  await propose(ayla);
  const finn = bots.get("Finn")!;
  const silences = () => [ayla.controller.talk.silentByVote("Hana"), ayla.controller.talk.silentByVote("Finn"), hana.controller.talk.silentByVote("Ayla"), finn.controller.talk.silentByVote("Ayla")];
  assert.deepEqual(silences(), ["put your proposal to Hana to a vote of its village", null, null, null]);
  answers(world, voteOf(world, "Ayla").id, { Hana: false, Finn: false });
  assert.deepEqual(silences(), [null, null, null, null], "the vote over, a silence is a silence");
});

test("a host's yes is its vote: no refusal is read into it while the vote is open", async () => {
  const { hana, ayla } = land();
  await propose(ayla);
  hana.controller.load({ pending: { partner: "Tom", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null });
  assert.equal(hana.controller.talk.chatInput("Ayla", hana.snapshot())?.acceptProblem?.(false), null);
});

test("a passed vote runs the accept: both note the move, and every line of the vote is in the asker's journal", async () => {
  const { world, hana, ayla, bots } = land();
  await propose(ayla);
  const { id } = voteOf(world, "Ayla");
  await hostSays(hana, "Ayla", "accept");
  assert.equal(hana.note().pending, null, "the host's accept is one vote of three");
  assert.equal(hana.controller.talk.chatInput("Ayla", hana.snapshot())?.offered, false, "it voted: the accept or refuse line is gone");
  assert.notEqual(offerBetween(world), null);
  answers(world, id, { Finn: true });
  assert.deepEqual([ayla.note().pending?.role, ayla.note().pending?.partner], ["mover", "Hana"]);
  assert.deepEqual([hana.note().pending?.role, hana.note().pending?.partner], ["host", "Ayla"]);
  assert.equal(offerBetween(world), null);
  assert.deepEqual([journaled(ayla), journaled(hana)], [["proposed", "accepted"], ["accepted"]]);
  assert.deepEqual(ayla.votes.slice(1), [
    { kind: "village", event: "vote_answered", id, voter: "Hana", answer: "yes" },
    { kind: "village", event: "vote_answered", id, voter: "Finn", answer: "yes" },
    { kind: "village", event: "vote_closed", id, result: "passed", yes: 2, no: 0, silent: 1 },
  ]);
  assert.deepEqual([voteEvents(hana), ...[...bots.values()].map(voteEvents)], [[], [], []], "no other journal holds them");
});

test("a refused vote refuses the offer: the asker keeps the two numbers, is told them and does not ask again for a while", async () => {
  const { world, hana, ayla } = land();
  await propose(ayla);
  answers(world, voteOf(world, "Ayla").id, { Finn: false, Mo: false });
  assert.equal(offerBetween(world), null);
  assert.deepEqual([ayla.note().pending, hana.note().pending], [null, null]);
  const refused = ayla.note().refusedBy;
  assert.deepEqual([refused?.partner, refused?.yes, refused?.no], ["Hana", 0, 2]);
  assert.deepEqual(journaled(ayla), ["proposed", "refused"]);
  assert.equal(ayla.controller.talk.chatInput("Hana", ayla.snapshot())?.facts, `"Hana"'s village refused you 0 minutes ago (0 yes, 2 no).`);
  world.wall += 61 * MINUTE;
  assert.doesNotMatch(ayla.controller.talk.chatInput("Hana", ayla.snapshot())!.facts, /refused you/u);
});

test("a silent vote ends the offer as a lapse: nothing is kept and the newcomer may ask again", async () => {
  const { world, ayla } = land();
  await propose(ayla);
  const { id } = voteOf(world, "Ayla");
  world.time += 3 * MINUTE + 1;
  assert.equal(offerBetween(world), null);
  assert.equal(ayla.note().refusedBy, null);
  assert.deepEqual(journaled(ayla), ["proposed", "lapsed"]);
  assert.deepEqual(closedLine(ayla), { kind: "village", event: "vote_closed", id, result: "silent", yes: 0, no: 0, silent: 3 });
  await propose(ayla);
  assert.notEqual(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("the host's refuse is one vote: the offer stands and two yes pass it", async () => {
  const { world, hana, ayla } = land();
  await propose(ayla);
  const { id } = voteOf(world, "Ayla");
  await hostSays(hana, "Ayla", "refuse");
  assert.notEqual(offerBetween(world), null);
  assert.deepEqual([...voteOf(world, "Ayla").answers], [["Hana", false]]);
  answers(world, id, { Finn: true, Mo: true });
  assert.deepEqual([ayla.note().pending?.role, hana.note().pending?.role], ["mover", "host"]);
});

test("a host that voted and proposes back is told its answer is counted", async () => {
  const { world, hana, ayla } = land();
  await propose(ayla);
  await hostSays(hana, "Ayla", "accept");
  hana.controller.talk.speaking(talk({ action: "propose" }), "Ayla", undefined, hana.snapshot());
  assert.equal(hana.told.at(-1), "Your answer on Ayla is counted: the members are still voting.");
  assert.notEqual(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("a second newcomer accepted while the village votes on the first: the host is told why, the offer stands", async () => {
  const { world, hana, came } = land({ members: ["Finn"], newcomers: ["Ayla", "Ivo"] });
  const [ayla, ivo] = [came.get("Ayla")!.bot, came.get("Ivo")!.bot];
  await propose(ayla);
  await propose(ivo);
  hana.memory.areas.push(plotRow(950, "home", { x: 200, y: 64, z: 0 }, "Mo", { village: true }));
  await hostSays(hana, "Ayla", "accept");
  const seen = hana.controller.talk.chatInput("Ivo", hana.snapshot());
  const yes = await hana.controller.talk.answer(talk({ action: "accept" }, "Yes, come."), "Ivo", seen?.seenOfferId, hana.snapshot());
  assert.equal(yes.say, "", "a yes the other vote postpones is not said");
  assert.equal(hana.told.at(-1), "Your village is voting on another newcomer: answer Ivo again when that vote is over, if the offer still stands.");
  assert.deepEqual([world.board.votes.openVoteOf("Ivo"), offerBetween(world, "Ivo") !== null], [undefined, true]);
});

test("a cancel after a vote opened late is journaled cancelled, never lapsed first", async () => {
  const { world, hana, ayla } = land({ members: ["Finn"] });
  await propose(ayla);
  world.time += 2 * MINUTE;
  hana.memory.areas.push(plotRow(950, "home", { x: 200, y: 64, z: 0 }, "Mo", { village: true }));
  await hostSays(hana, "Ayla", "accept");
  world.time += 2 * MINUTE;
  ayla.controller.talk.speaking(talk({ action: "cancel" }), "Hana", undefined, ayla.snapshot());
  assert.deepEqual([journaled(ayla), journaled(hana)], [["proposed", "cancelled"], ["cancelled"]]);
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("a cancel while the voters are whispered stops the whispers", async () => {
  const { world, ayla } = land();
  const say = ayla.runtime.say.bind(ayla.runtime);
  ayla.runtime.say = async (message, to, shout) => {
    const said = await say(message, to, shout);
    if (to === "Finn") ayla.controller.talk.speaking(talk({ action: "cancel" }), "Hana", undefined, ayla.snapshot());
    return said;
  };
  await propose(ayla);
  assert.deepEqual(whispers(ayla), [{ message: SAID, to: "Finn" }]);
  assert.deepEqual(voteEvents(ayla), ["vote_opened", "vote_closed"]);
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("each whisper to a voter enters the newcomer's history as its own line, as the agent wires it", async () => {
  const { world, ayla } = land();
  const recorded: { text: string; to: string }[] = [];
  // The wired controller takes no clock: the test board reads the same monotonic time, so no deadline passes at once.
  world.time = monotonicNow();
  const wired = createVillage(
    { villageBoard: world.board, persona: testPersona({ username: "Ayla" }), runtime: ayla.runtime, otherAgents: { names: () => ["Hana", "Finn", "Mo"] }, log: () => {} },
    ayla.memory,
    { rating: (name) => name === "Hana" ? 70 : 0, recordOwnWhisper: (text, to) => recorded.push({ text, to }), helped: async () => {}, gifted: async () => {}, paid: async () => {} },
  )!;
  wired.saw(ayla.snapshot());
  await wired.talk.speaking(talk({ action: "propose" }), "Hana", undefined, ayla.snapshot()).asking;
  assert.deepEqual(recorded, [{ text: SAID, to: "Finn" }, { text: SAID, to: "Mo" }]);
});

test("a voted agreement whose mover no longer holds it: the host is offered cancel and can cancel it", () => {
  const { hana } = land();
  hana.controller.load({ pending: { partner: "Ayla", role: "host", door: null, at: "2026-12-24T12:00:00.000Z", voted: true }, refusedBy: null });
  assert.match(hana.controller.talk.chatInput("Ayla", hana.snapshot())!.facts, /"village" "cancel" ends it\./u);
  hana.controller.talk.speaking(talk({ action: "cancel" }), "Ayla", undefined, hana.snapshot());
  assert.equal(hana.note().pending, null);
});

test("a member that dislikes the candidate is asked and whispered as any other, and no answer of its is recorded", async () => {
  const world = new World(["Hana", "Finn", "Ayla"]);
  const hana = villager(world, "Hana", { door: HANA_DOOR });
  hana.memory.areas.push(plotRow(900, "home", { x: 121, y: 64, z: 0 }, "Finn", { village: true }), plotRow(901, "home", { x: 142, y: 64, z: 0 }, "Pat", { village: true }));
  villager(world, "Finn", { rates: { Ayla: -40 } });
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Hana: 70 } });
  hana.controller.told(["Ayla"]);
  await propose(ayla);
  const vote = voteOf(world, "Ayla");
  assert.deepEqual([[...vote.asked], vote.answers.size], [["Hana", "Finn"], 0]);
  assert.deepEqual(whispers(ayla), [{ message: SAID, to: "Finn" }]);
});

test("one bot and two players: the bot alone decides, and a vote closed at once has its opened and closed lines", async () => {
  const { world, hana, ayla } = land({ members: [], players: ["Sam", "Pat"] });
  await propose(ayla);
  assert.deepEqual(whispers(ayla), [], "the host alone is asked, with the proposal");
  await hostSays(hana, "Ayla", "accept");
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
  assert.deepEqual(voteEvents(ayla), ["vote_opened", "vote_answered", "vote_closed"]);
  assert.equal(ayla.note().pending?.role, "mover");
});

test("a village of two is as before: no vote, and the host's accept agrees", async () => {
  const { world, hana, ayla } = land({ members: ["Finn"] });
  const line = await propose(ayla);
  assert.equal(line.whisper, true);
  assert.deepEqual([whispers(ayla), world.board.votes.openVoteOf("Ayla"), ayla.told], [[], undefined, []]);
  assert.doesNotMatch(ayla.controller.talk.chatInput("Hana", ayla.snapshot())!.facts, /who vote|voting/u);
  await hostSays(hana, "Ayla", "accept");
  assert.deepEqual([ayla.note().pending?.role, hana.note().pending?.role], ["mover", "host"]);
  assert.deepEqual(voteEvents(ayla), []);
});

test("two members at the proposal and three at the accept: the host's accept opens the vote with its yes", async () => {
  const { world, hana, ayla } = land({ members: ["Finn"] });
  await propose(ayla);
  const mo = villager(world, "Mo");
  hana.memory.areas.push(plotRow(950, "home", { x: 200, y: 64, z: 0 }, "Mo", { village: true }));
  ayla.controller.saw({ ...ayla.snapshot(), players: [...ayla.snapshot().players, { username: "Mo", position: { x: 3, y: 64, z: 3 } }] });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, players: [...ayla.runtime.snapshot.players, { username: "Mo", position: { x: 3, y: 64, z: 3 } }] };
  await hostSays(hana, "Ayla", "accept");
  assert.equal(hana.note().pending, null, "no agreement without the vote");
  const vote = voteOf(world, "Ayla");
  assert.deepEqual([[...vote.asked], [...vote.answers]], [["Hana", "Finn", "Mo"], [["Hana", true]]]);
  assert.deepEqual(whispers(ayla), [{ message: SAID, to: "Finn" }, { message: SAID, to: "Mo" }]);
  assert.deepEqual(voteEvents(ayla), ["vote_opened", "vote_answered"]);
  assert.equal(hana.controller.talk.chatInput("Ayla", hana.snapshot())?.offered, false);
  answers(world, vote.id, { Finn: true });
  assert.deepEqual([ayla.note().pending?.role, hana.note().pending?.role], ["mover", "host"]);
  assert.equal(mo.events.length, 0);
});

test("a host's refusal of an offer made when the village had two is still a refusal", async () => {
  const { world, hana, ayla } = land({ members: ["Finn"] });
  await propose(ayla);
  hana.memory.areas.push(plotRow(950, "home", { x: 200, y: 64, z: 0 }, "Pat", { village: true }));
  await hostSays(hana, "Ayla", "refuse");
  assert.equal(offerBetween(world), null);
  assert.equal(ayla.note().refusedBy?.partner, "Hana");
});

test("the same host and two newcomers: the second is told, no vote and no offer", async () => {
  const { world, came } = land({ newcomers: ["Ayla", "Ivo"] });
  const ivo = came.get("Ivo")!.bot;
  await propose(came.get("Ayla")!.bot);
  const line = await propose(ivo);
  assert.deepEqual({ say: line.say, whisper: line.whisper }, { say: "", whisper: false });
  assert.deepEqual(ivo.told, [`"Hana"'s village is voting on another newcomer: try again later.`]);
  assert.deepEqual([offerBetween(world, "Ivo"), world.board.votes.openVoteOf("Ivo"), whispers(ivo)], [null, undefined, []]);
});

test("a second proposal while the newcomer's own vote is open posts nothing more", async () => {
  const { world, ayla } = land();
  await propose(ayla);
  const first = voteOf(world, "Ayla").id;
  const line = await propose(ayla);
  assert.equal(line.say, "");
  assert.equal(ayla.told.at(-1), "a vote you asked for is already open: wait for it.");
  assert.equal(voteOf(world, "Ayla").id, first);
  assert.deepEqual(voteEvents(ayla), ["vote_opened"]);
});

test("two newcomers to two hosts of one land: both votes run and both pass", async () => {
  const { world, hana, came, bots } = land({ newcomers: ["Ayla", "Ivo"] });
  const finn = bots.get("Finn")!;
  finn.memory.areas.push(plotRow(960, "home", HANA_DOOR, "Hana", { village: true }), plotRow(961, "home", { x: 142, y: 64, z: 0 }, "Mo", { village: true }));
  const ivo = came.get("Ivo")!;
  delete ivo.rates.Hana;
  ivo.rates.Finn = 70;
  finn.controller.told(["Ivo"]);
  await propose(came.get("Ayla")!.bot);
  await propose(ivo.bot, "Finn");
  answers(world, voteOf(world, "Ayla").id, { Hana: true, Finn: true });
  answers(world, voteOf(world, "Ivo").id, { Hana: true, Finn: true });
  assert.deepEqual([came.get("Ayla")!.bot.note().pending?.partner, ivo.bot.note().pending?.partner], ["Hana", "Finn"]);
  assert.equal(hana.note().pending?.partner, "Ayla");
});

test("an agreed newcomer not yet signed counts in the size, until its agreement ends", async () => {
  const { world, came, bots } = land({ members: ["Finn"], newcomers: ["Ayla", "Ivo"] });
  const finn = bots.get("Finn")!;
  finn.memory.areas.push(plotRow(960, "home", HANA_DOOR, "Hana", { village: true }));
  const ayla = came.get("Ayla")!;
  delete ayla.rates.Hana;
  ayla.rates.Finn = 70;
  finn.controller.told(["Ayla"]);
  finn.controller.talk.chatInput("Ayla", finn.snapshot());
  await propose(ayla.bot, "Finn");
  await hostSays(finn, "Ayla", "accept");
  assert.equal(ayla.bot.note().pending?.partner, "Finn");
  const ivo = came.get("Ivo")!.bot;
  await propose(ivo);
  assert.equal(voteOf(world, "Ivo").size, 3, "Hana, Finn and Ayla");
  world.board.votes.cancelVote(voteOf(world, "Ivo").id);
  ayla.bot.controller.talk.speaking(talk({ action: "cancel" }), "Finn", undefined, ayla.bot.snapshot());
  assert.equal(world.board.votes.voteSize(["Hana", "Finn"]), 2);
});

test("an agreement ends its count once the newcomer signed", async () => {
  const { world, hana, ayla } = land({ members: ["Finn"] });
  await propose(ayla);
  await hostSays(hana, "Ayla", "accept");
  assert.equal(world.board.votes.voteSize(["Hana", "Finn"]), 3);
  ayla.controller.moveDone({ x: 120, y: 64, z: 0 });
  assert.equal(world.board.votes.voteSize(["Hana", "Finn"]), 2);
});

test("a named mover that is the member is refused: nothing is posted", async () => {
  const { world, ayla } = land();
  const line = await propose(ayla, "Hana", "them");
  assert.equal(line.say, "");
  assert.deepEqual(ayla.told, ["Hana is a member of a village and does not move: propose that you move beside its land."]);
  assert.deepEqual([offerBetween(world), world.board.votes.openVoteOf("Ayla")], [null, undefined]);
});

test("a newcomer with more plots than the member still moves", async () => {
  const { world, ayla } = land();
  ayla.memory.areas.push(plotRow(970, "farm", { x: 0, y: 64, z: 17 }, "Ayla"), plotRow(971, "farm", { x: 0, y: 64, z: 34 }, "Ayla"));
  assert.match(ayla.controller.talk.chatInput("Hana", ayla.snapshot())!.facts, /By default you would move to Hana's land\./u);
  await propose(ayla);
  assert.equal(offerBetween(world)?.mover, "proposer");
});

test("a member out of the game is not asked", async () => {
  const { world, ayla } = land();
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, players: ayla.runtime.snapshot.players.filter((player) => player.username !== "Mo") };
  await propose(ayla);
  assert.deepEqual([...voteOf(world, "Ayla").asked], ["Hana", "Finn"]);
  assert.deepEqual(whispers(ayla), [{ message: SAID, to: "Finn" }]);
  assert.deepEqual(ayla.votes[0]?.event === "vote_opened" && ayla.votes[0].voters, ["Hana", "Finn"]);
});

for (const how of ["refused", "thrown"] as const) {
  test(`a whisper ${how} drops that voter from the asked`, async () => {
    const { world, ayla } = land();
    const say = ayla.runtime.say.bind(ayla.runtime);
    ayla.runtime.say = async (message, to, shout) => {
      if (to !== "Mo") return say(message, to, shout);
      if (how === "thrown") throw new Error("Mo cannot be reached");
      return { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>>;
    };
    await propose(ayla);
    assert.deepEqual([...voteOf(world, "Ayla").asked], ["Hana", "Finn"]);
    assert.ok(ayla.logs.some((line) => line.includes("Mo")), "the drop is logged");
  });
}

/** The bot's next status no longer lists `name`. */
const loses = (bot: Villager, name: string) => bot.controller.saw({ ...bot.snapshot(), players: bot.snapshot().players.filter((player) => player.username !== name) });

for (const [when, change] of [
  ["a newcomer that counts another closer", (at: ReturnType<typeof land>) => { at.aylaRates.Finn = 90; }],
  ["a newcomer out of the host's game", (at: ReturnType<typeof land>) => { loses(at.hana, "Ayla"); }],
  ["a host out of the newcomer's game", (at: ReturnType<typeof land>) => { loses(at.ayla, "Hana"); }],
] as const) {
  test(`${when} by the pass: the offer lapses, nothing is noted`, async () => {
    const at = land();
    const { world, hana, ayla } = at;
    await propose(ayla);
    change(at);
    answers(world, voteOf(world, "Ayla").id, { Finn: true, Mo: true });
    assert.deepEqual([ayla.note().pending, hana.note().pending, offerBetween(world)], [null, null, null]);
    assert.deepEqual([journaled(ayla), journaled(hana)], [["proposed", "lapsed"], ["lapsed"]]);
    assert.equal(ayla.note().refusedBy, null, "a lapse is no refusal");
  });
}

for (const gone of ["Hana", "Ayla"]) {
  test(`${gone === "Hana" ? "the host" : "the newcomer"} leaving the board mid-vote ends the offer and the vote: no agreement, nothing left open`, async () => {
    const { world, hana, ayla } = land();
    await propose(ayla);
    const { id } = voteOf(world, "Ayla");
    world.board.leave(gone);
    assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
    assert.equal(world.board.votes.answerVote(id, "Finn", true, world.time), "closed");
    assert.deepEqual([ayla.note().pending, hana.note().pending, offerBetween(world)], [null, null, null]);
  });
}

test("a refusal by vote holds for the forget time, then the newcomer is put to a vote again", async () => {
  const { world, ayla } = land();
  await propose(ayla);
  answers(world, voteOf(world, "Ayla").id, { Finn: false, Mo: false });
  const later = async (minutes: number) => {
    world.time += minutes * MINUTE;
    world.wall += minutes * MINUTE;
    await propose(ayla);
    return world.board.votes.openVoteOf("Ayla") !== undefined;
  };
  assert.deepEqual([await later(59), await later(2)], [false, true]);
});

test("refused through one host, a proposal to another member of that village is refused without a vote", async () => {
  const { world, ayla, aylaRates, bots } = land();
  const finn = bots.get("Finn")!;
  finn.memory.areas.push(plotRow(960, "home", HANA_DOOR, "Hana", { village: true }), plotRow(961, "home", { x: 142, y: 64, z: 0 }, "Mo", { village: true }));
  await propose(ayla);
  answers(world, voteOf(world, "Ayla").id, { Finn: false, Mo: false });
  aylaRates.Finn = 90;
  finn.controller.told(["Ayla"]);
  const line = await propose(ayla, "Finn");
  assert.equal(line.say, "");
  assert.equal(ayla.told.at(-1), "Finn's village refused you lately: you cannot ask them again yet.");
  assert.deepEqual([offerBetween(world, "Ayla", "Finn"), world.board.votes.openVoteOf("Ayla")], [null, undefined]);
});

for (const [host, arrange, why] of [
  ["waiting for another mover", (hana: Villager) => hana.controller.load({ pending: { partner: "Tom", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null }), "it is waiting on another move"],
  ["with no signed home", (hana: Villager) => { hana.memory.home = null; }, "the host has no signed home: it needs a sign first"],
] as const) {
  test(`a host ${host} answers the proposer at once: nobody is asked`, async () => {
    const { world, hana, ayla } = land();
    arrange(hana);
    const line = await propose(ayla);
    assert.equal(line.say, "");
    assert.deepEqual(ayla.told, [`Hana cannot take you now: ${why}.`]);
    assert.deepEqual([offerBetween(world), world.board.votes.openVoteOf("Ayla"), whispers(ayla)], [null, undefined, []]);
  });
}

test("a restart keeps no vote: the newcomer may ask again", async () => {
  const before = land();
  await propose(before.ayla);
  const after = land();
  after.ayla.controller.load(before.ayla.note());
  assert.equal(after.world.board.votes.openVoteOf("Ayla"), undefined);
  await propose(after.ayla);
  assert.notEqual(after.world.board.votes.openVoteOf("Ayla"), undefined);
});

test("the proposer's cancel ends the vote: it is journaled cancelled and nobody acts", async () => {
  const { world, ayla } = land();
  await propose(ayla);
  const { id } = voteOf(world, "Ayla");
  ayla.controller.talk.speaking(talk({ action: "cancel" }), "Hana", undefined, ayla.snapshot());
  assert.deepEqual([offerBetween(world), world.board.votes.openVoteOf("Ayla")], [null, undefined]);
  assert.deepEqual(closedLine(ayla), { kind: "village", event: "vote_closed", id, result: "cancelled", yes: 0, no: 0, silent: 3 });
  assert.deepEqual(journaled(ayla), ["proposed", "cancelled"]);
  assert.equal(world.board.votes.answerVote(id, "Finn", true, world.time), "closed");
});

for (const [who, leaver] of [["newcomer", "Ayla"], ["host", "Hana"]] as const) {
  test(`an overdue join vote does not pass for a ${who} that leaves: nothing is agreed and the vote is cancelled`, async () => {
    const { world, hana, ayla } = land();
    await propose(ayla);
    const { id } = voteOf(world, "Ayla");
    answers(world, id, { Finn: true }); // one yes of three: it would pass at the deadline
    world.time += 3 * MINUTE + 1;
    world.board.leave(leaver);
    assert.deepEqual([ayla.note().pending, hana.note().pending, offerBetween(world)], [null, null, null]);
    assert.deepEqual(closedLine(ayla), { kind: "village", event: "vote_closed", id, result: "cancelled", yes: 1, no: 0, silent: 2 });
  });
}

test("the host cannot cancel the offer while its village votes on it", async () => {
  const { world, hana, ayla } = land();
  await propose(ayla);
  hana.controller.talk.speaking(talk({ action: "cancel" }), "Ayla", undefined, hana.snapshot());
  assert.notEqual(offerBetween(world), null);
  assert.notEqual(world.board.votes.openVoteOf("Ayla"), undefined);
  assert.equal(hana.told.at(-1), "Ayla's proposal is being voted on: you cannot cancel it, your accept or refuse is your vote.");
});

test("an agreement the members voted: the host is not offered cancel and cannot cancel it, the mover can", async () => {
  const { world, hana, ayla } = land();
  await propose(ayla);
  answers(world, voteOf(world, "Ayla").id, { Finn: true, Mo: true });
  const facts = hana.controller.talk.chatInput("Ayla", hana.snapshot())!.facts;
  assert.match(facts, /they move beside your land\. The members voted it\./u);
  assert.doesNotMatch(facts, /cancel/u);
  hana.controller.talk.speaking(talk({ action: "cancel" }), "Ayla", undefined, hana.snapshot());
  assert.deepEqual([hana.note().pending?.partner, ayla.note().pending?.partner], ["Ayla", "Hana"]);
  assert.match(ayla.controller.talk.chatInput("Hana", ayla.snapshot())!.facts, /"village" "cancel" ends it\./u);
  ayla.controller.talk.speaking(talk({ action: "cancel" }), "Hana", undefined, ayla.snapshot());
  assert.deepEqual([hana.note().pending, ayla.note().pending], [null, null]);
});

test("an agreement of two with no vote: either side cancels it", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  assert.match(ayla.controller.talk.chatInput("Dirk", ayla.snapshot())!.facts, /"village" "cancel" ends it\./u);
  ayla.controller.talk.speaking(talk({ action: "cancel" }), "Dirk", undefined, ayla.snapshot());
  assert.deepEqual([ayla.note().pending, dirk.note().pending], [null, null]);
});
