// Tests of a bot that invites a player friend to its land: what its chat call is shown, what a proposal does in a village
// that votes or not, the place whispered after its line, the player's answer, and how an invitation ends.
import assert from "node:assert/strict";
import test from "node:test";
import { flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Position } from "../runtime-client.ts";
import { answers, journaled, lists, MINUTE, openVoteOf, plotRow, talk, villager, whispers, World, type Villager } from "./village-fixtures.test.ts";

const TESTER = "Tester";
const DOORS: readonly Position[] = [{ x: 0, y: 64, z: 0 }, { x: 21, y: 64, z: 0 }, { x: -21, y: 64, z: 0 }];
const SOUTH: Position = { x: 0, y: 64, z: 21 };
const SPOT = "around x 0, z -21";
const WORDS = "Tester, come and live beside us!";

const INVITE_FACTS = `"Tester" is a player and your best friend: they would build a house touching your land, ${SPOT}. No invitation is open: your line can invite them, with "village" "propose".`;
const HELD_FACTS = `"Tester" is a player and your best friend: their house already touches your land. No invitation is open: your line can invite them, with "village" "propose".`;
const ANSWER_FACTS = `You invited "Tester" to live on your village's land, ${SPOT}. If their message accepts or declines that, say in "join": "yes" or "no"; else null.`;
const SIGN = `put a sign beside your door with "Tester" on the first line.`;
const PLACE_LINE = `Our land is at x 0, z -21: build touching it, and ${SIGN}`;
const HELD_LINE = "Your house already touches our land: it counts once you say yes.";
const AGREED_HELD_LINE = "Your house already touches our land.";

const status = (bot: Villager): Promise<void> => bot.controller.atStatus(bot.snapshot());

/** `bot` holds the home of `owner` as a village row, in its memory and its store. */
function holds(bot: Villager, regionId: number, door: Position, owner: string): void {
  const row = plotRow(regionId, "home", door, owner, { village: true });
  bot.runtime.areas.push(row);
  bot.memory.areas.push(row);
}

/**
 * A village of `names`, each with the others' homes, its note read and Tester in the game; `rates`: how each rates the
 * others, changed by a test as it goes. By default every bot rates Tester 70.
 */
async function village(names: readonly string[], rates: Record<string, Record<string, number>> = {}) {
  const world = new World(names);
  const bots = names.map((name, index) => villager(world, name, { door: DOORS[index]!, rates: (rates[name] ??= { Tester: 70 }) }));
  for (const bot of bots) {
    for (const [index, other] of names.entries()) if (other !== bot.name) holds(bot, 50 + index, DOORS[index]!, other);
    bot.controller.load(null);
    lists(world, bot, TESTER);
    await status(bot);
  }
  return { world, bots, rates, ayla: bots[0]!, bo: bots[1]!, cy: bots[2]! };
}

const toTester = (bot: Villager): string[] => whispers(bot).filter((sent) => sent.to === TESTER).map((sent) => String(sent.message));
const word = (bot: Villager): string | undefined => bot.controller.note().players?.find((kept) => kept.name.toLowerCase() === "tester")?.answer;
const moveShown = (bot: Villager) => bot.controller.talk.chatInput(TESTER, bot.snapshot());
const playerShown = (bot: Villager) => bot.controller.players.chatInput(TESTER, bot.snapshot());

/** The bot's line proposing to Tester, as a chat or an opening sends it. */
const propose = (bot: Villager, mover?: "me" | "them", say = WORDS) =>
  bot.controller.talk.speaking(talk({ action: "propose", ...(mover !== undefined && { mover }) }, say), TESTER, undefined, bot.snapshot());

/** The server refuses each whisper of `bot`'s to Tester: the send settles, as failed. */
function mutes(bot: Villager): void {
  const say = bot.runtime.say.bind(bot.runtime);
  bot.runtime.say = async (message, to, shout) =>
    to === TESTER ? { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>> : say(message, to, shout);
}

/** The bot proposes and its line goes out. */
async function invites(bot: Villager): Promise<void> {
  const line = propose(bot);
  line.said?.(Promise.resolve());
  await line.asking;
  await flush();
}

/** The model reads `join` in a line of Tester's answering what the bot's chat call shows now. */
async function answer(bot: Villager, join: "yes" | "no", say = "Glad to hear it.") {
  const call = playerShown(bot);
  assert.ok(call, `${bot.name} is shown Tester`);
  const reply = await bot.controller.players.apply(TESTER, join, say, call);
  await flush();
  return reply;
}

test("the chat call of a player who is the best friend says where they would build and that a line can invite them", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  const shown = moveShown(ayla);
  assert.deepEqual([shown?.facts, shown?.proposable, shown?.offered], [INVITE_FACTS, true, false]);
  const { ayla: cold } = await village(["Ayla", "Bo"], { Ayla: { Tester: 0 } });
  assert.equal(moveShown(cold), undefined);
  holds(ayla, 60, SOUTH, TESTER);
  await status(ayla);
  assert.equal(moveShown(ayla)?.facts, HELD_FACTS);
});

test("two members: the line goes by whisper, the place is whispered once it is sent, and the call then asks for their answer", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  const line = propose(ayla);
  assert.deepEqual([line.say, line.whisper], [WORDS, true]);
  await flush();
  assert.deepEqual(toTester(ayla), [], "nothing before the line is out");
  let sent!: () => void;
  line.said?.(new Promise<void>((resolve) => { sent = resolve; }));
  await flush();
  assert.deepEqual(toTester(ayla), []);
  sent();
  await flush();
  assert.deepEqual(toTester(ayla), [PLACE_LINE]);
  assert.deepEqual(journaled(ayla), ["player_invited"]);
  assert.deepEqual(playerShown(ayla), { kind: "answer", facts: ANSWER_FACTS, seenInviteId: playerShown(ayla)!.seenInviteId! });
  assert.equal(typeof playerShown(ayla)!.seenInviteId, "string");
  assert.equal(moveShown(ayla), undefined, "one invitation: nothing more is proposed");
});

test("a player whose house touches the land already is told it counts once they say yes, and a yes makes them a member", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  holds(ayla, 60, SOUTH, TESTER);
  await status(ayla);
  await invites(ayla);
  assert.deepEqual(toTester(ayla), [HELD_LINE]);
  await answer(ayla, "yes");
  assert.equal(word(ayla), "yes");
  assert.equal(ayla.memory.areas.find((area) => area.owner === TESTER)?.neighbour, undefined);
  assert.deepEqual(toTester(ayla), [HELD_LINE], "no second place line");
});

test("a line that could not be sent leaves no invitation and tells no place", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  propose(ayla).said?.(Promise.reject(new Error("no body")));
  await flush();
  assert.deepEqual(toTester(ayla), []);
  assert.equal(playerShown(ayla)?.kind, "ask");
  assert.equal(word(ayla), undefined);
});

test("their yes is kept as the village's word and their no as declined, which stops a new invitation for offersForgetMinutes only", async () => {
  const yes = await village(["Ayla", "Bo"]);
  await invites(yes.ayla);
  assert.deepEqual(await answer(yes.ayla, "yes"), { say: "Glad to hear it." });
  assert.equal(word(yes.ayla), "yes");
  assert.deepEqual(journaled(yes.ayla), ["player_invited", "player_yes"]);
  assert.equal(playerShown(yes.ayla)?.kind, "agreed");
  const no = await village(["Ayla", "Bo"]);
  await invites(no.ayla);
  await answer(no.ayla, "no", "A pity.");
  assert.equal(word(no.ayla), "declined");
  assert.deepEqual(journaled(no.ayla), ["player_invited", "player_no"]);
  assert.equal(moveShown(no.ayla), undefined);
  assert.equal(playerShown(no.ayla)?.kind, "ask", "they may still ask");
  no.world.wall += 60 * MINUTE + 1;
  assert.equal(moveShown(no.ayla)?.proposable, true);
});

test("an answer to an invitation that is over is not read", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  const reply = await ayla.controller.players.apply(TESTER, "yes", "Good.", { kind: "answer", facts: "", seenInviteId: "another" });
  assert.deepEqual(reply, { say: "Good." });
  assert.equal(word(ayla), undefined);
});

test("open for startMinutes exactly, lapsed just past it: kept as unanswered and the next line is read as an asking", async () => {
  const { world, ayla } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  world.time += 3 * MINUTE;
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "answer");
  world.time += 1;
  await status(ayla);
  assert.equal(word(ayla), "unanswered");
  assert.deepEqual(journaled(ayla), ["player_invited", "player_lapsed"]);
  assert.equal(playerShown(ayla)?.kind, "ask");
  await answer(ayla, "yes");
  assert.equal(word(ayla), "yes", "a yes after the deadline is taken");
});

test("the deadline counts from the line sent, not from the line decided", async () => {
  const { world, ayla } = await village(["Ayla", "Bo"]);
  const line = propose(ayla);
  world.time += 2 * MINUTE; // typed and queued behind other words
  line.said?.(Promise.resolve());
  await flush();
  world.time += 3 * MINUTE;
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "answer");
});

test("a player gone past the deadline keeps nothing, and may be invited again at once", async () => {
  const { world, ayla } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  lists(world, ayla);
  world.time += 3 * MINUTE + 1;
  await status(ayla);
  assert.equal(word(ayla), undefined);
  lists(world, ayla, TESTER);
  await status(ayla);
  assert.equal(moveShown(ayla)?.proposable, true);
});

test("past an unanswered invitation the bot is free: it is offered its bot friend", async () => {
  const world = new World(["Ayla", "Bo"]);
  const ayla = villager(world, "Ayla", { door: DOORS[0]!, rates: { Tester: 80, Bo: 70 } });
  villager(world, "Bo", { door: DOORS[1]!, rates: { Ayla: 70 } });
  ayla.controller.load(null);
  lists(world, ayla, TESTER);
  await status(ayla);
  await invites(ayla);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot()), undefined);
  world.time += 3 * MINUTE + 1;
  await status(ayla);
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Bo" } });
});

test("a band fallen under friend drops the invitation and keeps no word", async () => {
  const { ayla, rates } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  const call = playerShown(ayla)!;
  rates["Ayla"]!["Tester"] = 0;
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "ask");
  assert.deepEqual(await ayla.controller.players.apply(TESTER, "yes", "Good.", call), { say: "Good." });
  assert.equal(word(ayla), undefined);
});

test("a yes read from a call made in time is taken though the time ran out while the model thought", async () => {
  const { world, ayla } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  const call = playerShown(ayla)!;
  world.time += 3 * MINUTE + 1;
  await status(ayla);
  await ayla.controller.players.apply(TESTER, "yes", "Welcome!", call);
  await flush();
  assert.equal(word(ayla), "yes");
  assert.equal(toTester(ayla).at(-1), PLACE_LINE);
});

for (const next of ["its next status", "their answer"] as const) {
  test(`a bot that agrees to move away drops its invitation at ${next}, and keeps no yes of theirs`, async () => {
    const world = new World(["Ayla", "Bo"]);
    const ayla = villager(world, "Ayla", { door: DOORS[0]!, rates: { Tester: 80, Bo: 70 } });
    const bo = villager(world, "Bo", { door: { x: 100, y: 64, z: 0 }, rates: { Ayla: 70 } });
    for (const bot of [ayla, bo]) {
      bot.controller.load(null);
      lists(world, bot, TESTER);
      await status(bot);
    }
    ayla.controller.told(["Bo"]);
    bo.controller.told(["Ayla"]);
    await invites(ayla);
    const call = playerShown(ayla)!;
    bo.controller.talk.speaking(talk({ action: "propose", mover: "them" }, "Move beside me!"), "Ayla", undefined, bo.snapshot());
    const offer = ayla.controller.talk.chatInput("Bo", ayla.snapshot());
    await ayla.controller.talk.answer(talk({ action: "accept" }), "Bo", offer?.seenOfferId, ayla.snapshot());
    assert.equal(ayla.controller.note().pending?.role, "mover");
    if (next === "its next status") {
      await status(ayla);
      assert.equal(world.board.playerInvites.of(TESTER), undefined);
    }
    await ayla.controller.players.apply(TESTER, "yes", "Great!", call);
    await flush();
    assert.equal(world.board.playerInvites.of(TESTER), undefined);
    assert.equal(word(ayla), undefined);
  });
}

test("an invitation the server refuses to whisper is dropped, and the bot is told", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  mutes(ayla);
  await invites(ayla);
  assert.equal(playerShown(ayla)?.kind, "ask");
  assert.deepEqual(journaled(ayla), ["player_invited", "player_lapsed"]);
  assert.match(ayla.told.at(-1)!, /could not be told of the invitation/u);
});

test("one open invitation per player: a second bot's line is a plain one and it cannot invite, until the first leaves", async () => {
  const { world, ayla, bo } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  assert.equal(moveShown(bo), undefined);
  const second = propose(bo);
  assert.deepEqual([second.say, second.whisper, second.said], [WORDS, false, undefined]);
  assert.equal(playerShown(bo)?.kind, "ask");
  world.remove("Ayla");
  assert.equal(moveShown(bo)?.proposable, true);
});

test("a proposal that would move the bot is not sent, and an accept or a refuse reads nothing", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  assert.deepEqual(propose(ayla, "me"), { say: "", whisper: false });
  assert.match(ayla.told.at(-1)!, /"Tester" is a player/u);
  assert.equal(playerShown(ayla)?.kind, "ask", "nothing was opened");
  for (const action of ["accept", "refuse"] as const) {
    assert.deepEqual(ayla.controller.talk.speaking(talk({ action }, "Fine."), TESTER, undefined, ayla.snapshot()), { say: "Fine.", whisper: false });
  }
});

test("a yes said elsewhere closes the invitation and is not overwritten by a later no to it", async () => {
  const { ayla, bo } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  const seen = playerShown(ayla)!;
  await answer(bo, "yes"); // Bo is shown an asking: its card carries the yes
  await status(ayla); // the card is read
  assert.equal(word(ayla), "yes");
  assert.deepEqual(await ayla.controller.players.apply(TESTER, "no", "A pity.", seen), { say: "A pity." });
  assert.equal(word(ayla), "yes");
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "agreed");
  assert.deepEqual(journaled(ayla).filter((event) => event === "player_no"), []);
});

test("an invitation declined, then a yes said elsewhere: the yes stands", async () => {
  const { world, ayla, bo } = await village(["Ayla", "Bo"]);
  await invites(ayla);
  await answer(ayla, "no");
  world.time += 3 * MINUTE + 1; // past the take of that line
  await answer(bo, "yes");
  await status(ayla);
  assert.equal(word(ayla), "yes");
});

test("three members: nothing reaches the player before the vote passes, then the words and the place, and their yes takes no second vote", async () => {
  const { world, ayla } = await village(["Ayla", "Bo", "Cy"]);
  const line = propose(ayla);
  assert.deepEqual([line.say, line.whisper, line.said], ["", false, undefined]);
  await line.asking;
  assert.deepEqual(whispers(ayla).map((sent) => sent.to), ["Bo", "Cy"]);
  assert.equal(moveShown(ayla), undefined, "under vote");
  assert.equal(playerShown(ayla)?.kind, "deciding");
  assert.equal(ayla.controller.talk.underVote([TESTER]), undefined, "a player is told other lines meanwhile");
  assert.equal(ayla.controller.talk.silentByVote(TESTER), null, "their silence is their own");
  assert.deepEqual(ayla.controller.talk.speaking(talk(undefined, "Lovely day."), TESTER, undefined, ayla.snapshot()), { say: "Lovely day.", whisper: false });
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(ayla), [WORDS, PLACE_LINE]);
  assert.deepEqual(journaled(ayla), ["player_invited"]);
  assert.equal(playerShown(ayla)?.kind, "answer");
  await answer(ayla, "yes");
  assert.equal(word(ayla), "yes");
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("three members: the deadline of a passed invitation counts from its whisper", async () => {
  const { world, ayla } = await village(["Ayla", "Bo", "Cy"]);
  await invites(ayla);
  world.time += 2 * MINUTE;
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  world.time += 3 * MINUTE;
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "answer");
});

test("three members: voted down, the player hears nothing and is not invited again for offersForgetMinutes", async () => {
  const { world, ayla } = await village(["Ayla", "Bo", "Cy"]);
  await invites(ayla);
  answers(world, openVoteOf(world, "Ayla").id, { Bo: false, Cy: false });
  await flush();
  assert.deepEqual(toTester(ayla), []);
  assert.deepEqual(journaled(ayla), ["refused"]);
  assert.match(ayla.told.at(-1)!, /voted no on inviting "Tester"/u);
  assert.deepEqual(propose(ayla), { say: "", whisper: false });
  assert.match(ayla.told.at(-1)!, /Your village voted against "Tester"/u);
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
  assert.equal(moveShown(ayla), undefined);
});

test("three members: a passed invitation lapses when the player left or said their word meanwhile, or cannot be whispered", async () => {
  const gone = await village(["Ayla", "Bo", "Cy"]);
  await invites(gone.ayla);
  lists(gone.world, gone.ayla);
  await status(gone.ayla);
  answers(gone.world, openVoteOf(gone.world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(gone.ayla), []);
  assert.deepEqual(journaled(gone.ayla), ["lapsed"]);
  assert.match(gone.ayla.told.at(-1)!, /lapses: Tester is not in the game/u);

  const known = await village(["Ayla", "Bo", "Cy"]);
  await invites(known.ayla);
  known.ayla.controller.load({ ...known.ayla.note(), players: [{ name: TESTER, answer: "no", at: new Date(known.world.wall).toISOString() }] });
  answers(known.world, openVoteOf(known.world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(known.ayla), []);
  assert.deepEqual(journaled(known.ayla), ["lapsed"]);

  const mute = await village(["Ayla", "Bo", "Cy"]);
  mutes(mute.ayla);
  await invites(mute.ayla);
  answers(mute.world, openVoteOf(mute.world, "Ayla").id, { Bo: true });
  await flush();
  assert.equal(playerShown(mute.ayla)?.kind, "vote", "no invitation is left open");
  assert.deepEqual(journaled(mute.ayla), ["player_invited", "player_lapsed"]);
  assert.match(mute.ayla.told.at(-1)!, /could not be told of the invitation/u);
});

test("a village grown to three by the yes: the members vote on it with the inviter's yes, and nothing is kept before the count", async () => {
  const { world, ayla } = await village(["Ayla", "Bo", "Cy"]);
  // At the invitation Ayla's village is two: Cy's home is not held yet.
  const cyRow = ayla.memory.areas.findIndex((area) => area.owner === "Cy");
  const [held] = ayla.memory.areas.splice(cyRow, 1);
  await invites(ayla);
  ayla.memory.areas.push(held!);
  await answer(ayla, "yes", "Glad! I ask the others.");
  assert.equal(word(ayla), undefined);
  const vote = openVoteOf(world, "Ayla");
  assert.deepEqual([vote.kind, vote.candidate], ["ask", TESTER]);
  assert.equal(playerShown(ayla)?.kind, "deciding");
  answers(world, vote.id, { Bo: true });
  await flush();
  assert.equal(word(ayla), "yes");
  assert.match(toTester(ayla).at(-1)!, /^Yes: the members agree \(2 yes, 0 no\)\./u);
});

test("a yes without a vote is followed by the place and the sign words once the reply is sent; a no is followed by nothing", async () => {
  const { ayla } = await village(["Ayla", "Bo"]);
  const call = playerShown(ayla)!;
  let sent!: () => void;
  assert.deepEqual(await ayla.controller.players.apply(TESTER, "yes", "Sure.", call, new Promise<void>((resolve) => { sent = resolve; })), { say: "Sure." });
  await flush();
  assert.deepEqual(toTester(ayla), []);
  sent();
  await flush();
  assert.deepEqual(toTester(ayla), [PLACE_LINE]);
  assert.equal(playerShown(ayla)?.facts, `Your village already said yes to "Tester": they may build a house touching your land, ${SPOT}, and put a sign beside its door with "Tester" on the first line.`);
  const held = await village(["Ayla", "Bo"]);
  holds(held.ayla, 60, SOUTH, TESTER);
  await status(held.ayla);
  await answer(held.ayla, "yes");
  assert.deepEqual(toTester(held.ayla), [AGREED_HELD_LINE]);
  assert.equal(playerShown(held.ayla), undefined, "a member");
  const refused = await village(["Ayla", "Bo"]);
  await answer(refused.ayla, "no");
  assert.deepEqual(toTester(refused.ayla), []);
});

test("a village of one bot and member players holds no vote: the bot's answer is the word", async () => {
  const { world, ayla } = await village(["Ayla"]);
  holds(ayla, 60, { x: 21, y: 64, z: 0 }, "Nia");
  holds(ayla, 61, { x: -21, y: 64, z: 0 }, "Ulf");
  ayla.controller.load({ pending: null, refusedBy: null, seenPlayers: ["Nia", "Ulf"], players: ["Nia", "Ulf"].map((name) => ({ name, answer: "yes" as const, at: new Date(world.wall).toISOString(), built: true as const })) });
  await status(ayla);
  assert.equal(playerShown(ayla)?.kind, "ask");
  await answer(ayla, "yes");
  assert.equal(word(ayla), "yes");
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
});

test("a vote on a player cancelled by its asker leaving drops its words, and another member serves their asking", async () => {
  const { world, ayla, bo } = await village(["Ayla", "Bo", "Cy"]);
  await answer(ayla, "yes", "I will ask the others.");
  const { id } = openVoteOf(world, "Ayla");
  assert.equal(ayla.controller.players.wordsOf(id), "I will ask the others.");
  world.remove("Ayla");
  await flush();
  assert.equal(ayla.controller.players.wordsOf(id), undefined);
  lists(world, bo, TESTER);
  await status(bo);
  assert.equal(playerShown(bo)?.kind, "vote", "Bo's land still holds Ayla's house: three, asked anew");
  assert.deepEqual(await answer(bo, "yes", "I ask them."), { say: "I ask them." });
  assert.equal(openVoteOf(world, "Bo").candidate, TESTER);
});
