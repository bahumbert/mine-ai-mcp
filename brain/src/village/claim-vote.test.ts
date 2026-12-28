// A claim goes to the vote (collaboration S4, spec D1-D6): from three members on, the members decide before a free
// house is taken. The scene is claim-fixtures.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { answers, MINUTE, openVoteOf, plotRow } from "./village-fixtures.test.ts";
import { assertHome, at, changes, claimNotes, CUTS, detailOf, dirkRow, FREE_DOOR, freeHouse, HOST_DOOR, scene, SECOND_DOOR, SELF, type ClaimScene } from "./claim-fixtures.test.ts";

const SAY = "May I take the free house?";
/** A village of three: Dirk, Finn and Mo are bots on the board, and the claimant is not counted. */
const VOTING = { voters: ["Finn", "Mo"] } as const;
/** The claim_house step at the free door, with these words to the members; null: none sent. */
const ask = (s: ClaimScene, words: string | null = SAY) => s.run(FREE_DOOR, {}, words ?? undefined);
const open = (s: ClaimScene) => s.world.board.votes.openVoteOf(SELF);
const say = (s: ClaimScene) => s.runtime.submitted.flatMap((call) => call.tool === "send_message" ? [call.input] : []);
/** Each named voter's answer to the claim vote now open. */
const vote = (s: ClaimScene, said: Readonly<Record<string, boolean>>) => answers(s.world, openVoteOf(s.world, SELF).id, said);
const late = (s: ClaimScene) => { s.world.time += 3 * MINUTE + 1; };
const goalHint = (s: ClaimScene) => s.ayla.controller.opportunityFacts(s.ayla.snapshot())?.claim;

test("a claim in a village of three asks the members: the say is whispered to each, no house is walked to, the answer says to go on", async () => {
  const s = await scene(VOTING);
  const result = await ask(s);
  assert.deepEqual(result, { status: "done", detail: "asked the 3 members: no answer yet. Go on with something else.", told: true });
  assert.deepEqual(say(s), ["Dirk", "Finn", "Mo"].map((to) => ({ message: SAY, to })));
  assert.deepEqual([open(s)?.kind, open(s)?.door, open(s)?.size], ["claim", FREE_DOOR, 3]);
  assert.deepEqual([changes(s), claimNotes(s), s.runtime.submitted.filter((call) => call.tool === "navigate")], [[], [], []]);
  assert.deepEqual(s.ayla.votes.map((line) => line.event), ["vote_opened"]);
  assert.deepEqual(await s.offered(), [FREE_DOOR], "the step stays listed while the vote is open");
  assert.equal(goalHint(s), undefined, "the claim hint is hidden while the vote is open");
});

test("the claim hint offers no other free house while a claim vote of this bot is open", async () => {
  const s = await scene(VOTING);
  s.memory.villageFree = { houses: [freeHouse(), freeHouse({ door: SECOND_DOOR })], ended: [] };
  await ask(s);
  assert.equal(goalHint(s), undefined);
});

test("sent again while its vote is open, with or without a say, it answers to do something else and asks nobody twice", async () => {
  const s = await scene(VOTING);
  await ask(s);
  for (const again of [await ask(s), await ask(s, null)]) {
    assert.deepEqual(again, { status: "done", detail: "the members have not all answered yet: do something else.", told: true });
  }
  assert.equal(say(s).length, 3);
});

test("a claim that needs a vote and has no say is refused, naming it, as a step to mend: nobody is asked", async () => {
  const s = await scene(VOTING);
  const result = await ask(s, null);
  assert.deepEqual(result, { status: "failed", detail: `the members of your village vote on this claim: send claim_house again with "say", your words to them.`, mend: true });
  assert.deepEqual([open(s), say(s)], [undefined, []]);
});

test("a claim stopped while its voters are whispered keeps the vote's result to tell", async () => {
  const s = await scene(VOTING);
  const stop = new AbortController();
  const whisper = s.runtime.say.bind(s.runtime);
  s.runtime.say = async (message, to) => {
    const sent = await whisper(message, to);
    if (open(s) !== undefined) vote(s, { Dirk: false, Finn: false });
    stop.abort();
    return sent;
  };
  assert.deepEqual(await s.run(FREE_DOOR, { signal: stop.signal }, SAY), { status: "stopped" });
  assert.equal(s.ayla.controller.claimVotes.news(), "the members said no (0 yes, 2 no) to your claim of the house at 100 64 21.");
});

test("a vote that closes while its voters are whispered answers the step with its result, told once", async () => {
  const s = await scene(VOTING);
  const whisper = s.runtime.say.bind(s.runtime);
  s.runtime.say = async (message, to) => {
    const sent = await whisper(message, to);
    if (open(s) !== undefined) vote(s, { Dirk: false, Finn: false });
    return sent;
  };
  assert.deepEqual(await ask(s), { status: "done", detail: "the members said no (0 yes, 2 no) to your claim of the house at 100 64 21.", told: true });
  assert.equal(s.ayla.controller.claimVotes.news(), undefined);
});

test("a passed vote lets the next claim_house run; the door is held until the claim is told done", async () => {
  const s = await scene(VOTING);
  await ask(s);
  vote(s, { Dirk: true, Finn: true });
  assert.equal(s.ayla.controller.claimVotes.news(), "the members said yes: claim_house for the house at 100 64 21.");
  assert.equal(goalHint(s)?.x, FREE_DOOR.x, "the claim hint shows again once passed");
  assert.equal(s.world.board.votes.doorHeld(FREE_DOOR, "Finn", s.world.time), true);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assertHome(s);
  assert.equal(s.world.board.votes.doorHeld(FREE_DOOR, "Finn", s.world.time), false, "told done: the hold ends");
  assert.equal(s.ayla.controller.claimVotes.news(), undefined, "a house claimed has no result left to tell");
});

test("a refused vote refuses the claim: the result waits to be told once, the step is gone and a second say is answered with the numbers", async () => {
  const s = await scene(VOTING);
  await ask(s);
  vote(s, { Dirk: false, Finn: false });
  const news = s.ayla.controller.claimVotes.news();
  assert.equal(news, "the members said no (0 yes, 2 no) to your claim of the house at 100 64 21.");
  assert.equal(s.ayla.controller.claimVotes.news(), news, "it stays until told");
  s.ayla.controller.claimVotes.told(news!);
  assert.equal(s.ayla.controller.claimVotes.news(), undefined);
  assert.deepEqual(await s.offered(), []);
  assert.equal(goalHint(s), undefined);
  assert.deepEqual(await ask(s), { status: "done", detail: "the members said no (0 yes, 2 no).", told: true }, "an answer, no failed step (spec S4 D5)");
  assert.deepEqual(changes(s), []);
  assert.equal(say(s).length, 3, "nobody is asked again");
});

test("a silent vote keeps nothing: the claim may be asked again", async () => {
  const s = await scene(VOTING);
  await ask(s);
  late(s);
  assert.equal(open(s), undefined);
  assert.equal(s.ayla.controller.claimVotes.news(), undefined);
  await ask(s);
  assert.equal(say(s).length, 6);
});

test("with no member in the game to ask, the claim says to try later and opens no vote", async () => {
  const s = await scene(VOTING);
  s.ayla.controller.saw({ ...s.ayla.snapshot(), players: [] });
  s.runtime.snapshot = { ...s.runtime.snapshot, players: [] };
  assert.deepEqual(await ask(s), { status: "done", detail: "no other member is in the game to ask: try later.", told: true });
  assert.deepEqual([open(s), say(s)], [undefined, []]);
});

test("a village of two claims as before: no vote, the house is claimed at once", async () => {
  const s = await scene({ voters: ["Finn"] });
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assertHome(s);
});

test("a restart after the pass and before the note loses the vote: it is asked again; after the note the claim runs", async () => {
  const s = await scene(VOTING);
  await ask(s);
  vote(s, { Dirk: true, Finn: true });
  assert.deepEqual(claimNotes(s), [], "a pass writes no note, and a restart has only the note to go on");
  // The brain restarts: a new board, the same memory with no claim begun.
  const restarted = await scene(VOTING);
  assert.equal(detailOf(await ask(restarted)), "asked the 3 members: no answer yet. Go on with something else.");
  const begun = await scene(VOTING);
  begun.memory.villageClaim = freeHouse();
  assert.equal((await begun.run()).status, "done", "a claim begun needs no second vote");
});

test("a claim cut between its note and its sign keeps the door held, and finishes it", async () => {
  const s = await scene(VOTING);
  await ask(s);
  vote(s, { Dirk: true, Finn: true });
  const stop = new AbortController();
  CUTS.sign!(s, stop);
  assert.deepEqual(await s.run(FREE_DOOR, { signal: stop.signal }), { status: "stopped" });
  assert.equal(s.world.board.votes.doorHeld(FREE_DOOR, "Finn", s.world.time), true);
  s.runtime.succeedEffects = { place_sign: s.write };
  assert.equal((await s.run()).status, "done");
  assert.equal(s.world.board.votes.doorHeld(FREE_DOOR, "Finn", s.world.time), false);
});

test("another claimant of a door under vote or passed is told it is being decided, a pending mover too", async () => {
  for (const passed of [false, true]) {
    const s = await scene({ ...VOTING, mover: true });
    const finn = s.members.get("Finn")!;
    finn.memory.areas.push(dirkRow(90, HOST_DOOR), plotRow(91, "home", at(0, 0), SELF, { village: true }), plotRow(92, "home", at(100, -21), "Mo", { village: true }));
    finn.controller.saw(finn.snapshot());
    const asked = s.world.board.votes.openVote({ kind: "claim", asker: "Finn", candidate: "Finn", host: null, door: FREE_DOOR }, s.world.time);
    assert.ok("vote" in asked, "Finn's vote opens");
    if (passed) answers(s.world, asked.vote.id, Object.fromEntries(asked.vote.asked.map((name) => [name, true])));
    assert.deepEqual(await s.run(), { status: "failed", detail: "another claim of that house is being decided." });
    assert.deepEqual(changes(s), []);
  }
});

test("a claim while a vote about this bot is open elsewhere is told to wait for it", async () => {
  const s = await scene(VOTING);
  const other = s.world.board.votes.openVote({ kind: "join", asker: SELF, candidate: SELF, host: "Dirk", door: null }, s.world.time);
  assert.ok("vote" in other);
  assert.deepEqual(await ask(s), { status: "done", detail: "a vote you asked for is already open: wait for it.", told: true });
});
