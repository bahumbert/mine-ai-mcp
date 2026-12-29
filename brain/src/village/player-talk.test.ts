// Tests of a player who asks to live on the village's land: what each bot's chat call is shown of them, the word one answer
// keeps, the vote of a village of three or more, and the result whispered to the player.
import assert from "node:assert/strict";
import test from "node:test";
import { flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Position } from "../runtime-client.ts";
import { villageMembers } from "./land.ts";
import { joinOnly } from "./player-talk.ts";
import { acceptHint } from "./prompts.ts";
import { shownVote } from "./voter.ts";
import { answers, journaled, MINUTE, openVoteOf, plotRow, villager, whispers, World, type Villager } from "./village-fixtures.test.ts";

const TESTER = "Tester";
/** The door of each bot of a village, in the order of its names: the first in the middle, the others on its two sides. */
const DOORS: readonly Position[] = [{ x: 0, y: 64, z: 0 }, { x: 21, y: 64, z: 0 }, { x: -21, y: 64, z: 0 }];
const SOUTH: Position = { x: 0, y: 64, z: 21 };
/** Where a house would touch the land of the bot at the origin, the nearest first: north of it. */
const NORTH_SPOT = "around x 0, z -21";

const ASK_FACTS = `"Tester" is a player, no member. If their message asks to live on your land, in any words, answer in "join": "yes" or "no"; else null. This is not one of their requests to follow. A house of theirs would touch your land ${NORTH_SPOT}.`;
const VOTE_FACTS = `"Tester" is a player, no member. Your village (3 members) votes on who joins. If their message asks to live there, in any words, say in "join" your own vote, "yes" or "no", else null; "say" goes to them and to the members: promise nothing. This is not one of their requests to follow.`;
const AGREED_FACTS = `Your village already said yes to "Tester": they may build a house touching your land, ${NORTH_SPOT}.`;
const REFUSED_FACTS = `Your village said no to "Tester" lately.`;
const DECIDING_FACTS = `Your village is still deciding on "Tester": promise nothing.`;
const BUSY_TEXT = "The village is voting on something else: ask me again in a few minutes.";
const yesResult = (yes: number, no: number): string =>
  `Yes: the members agree (${yes} yes, ${no} no). Build your house touching our land, ${NORTH_SPOT}, and put a sign beside its door with "Tester" on the first line.`;

/** `bot` holds `row` from now on, in its memory and in its store. */
function holds(bot: Villager, ...rows: ReturnType<typeof plotRow>[]): void {
  bot.runtime.areas.push(...rows);
  bot.memory.areas.push(...rows);
}

/** `players` are in the game at `bot`'s next status, beside the other bots of `world`. */
function lists(world: World, bot: Villager, ...players: readonly string[]): void {
  const names = [...world.names.filter((name) => name !== bot.name), ...players];
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: names.map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
}

const status = (bot: Villager): Promise<void> => bot.controller.atStatus(bot.snapshot());

/** A village of the bots named, each holding the others' homes and its note read, with Tester in the game. */
async function village(...names: string[]) {
  const world = new World(names);
  const bots = names.map((name, index) => villager(world, name, { door: DOORS[index]! }));
  for (const bot of bots) {
    holds(bot, ...names.flatMap((other, index) => other === bot.name ? [] : [plotRow(50 + index, "home", DOORS[index]!, other, { village: true })]));
    bot.controller.load(null);
    lists(world, bot, TESTER);
    await status(bot);
  }
  return { world, bots, ayla: bots[0]!, bo: bots[1]!, cy: bots[2]! };
}

const shown = (bot: Villager, speaker = TESTER) => bot.controller.players.chatInput(speaker, bot.snapshot());

/** The model's answer to what the bot's chat call shows now. */
function answer(bot: Villager, join: "yes" | "no", say = "Let me see.", speaker = TESTER) {
  const call = shown(bot, speaker);
  assert.ok(call, `${bot.name} is shown ${speaker}`);
  return bot.controller.players.apply(speaker, join, say, call);
}

const toTester = (bot: Villager): string[] => whispers(bot).filter((sent) => sent.to === TESTER).map((sent) => String(sent.message));
const word = (bot: Villager): string | undefined => bot.controller.note().players?.find((kept) => kept.name.toLowerCase() === "tester")?.answer;

test("a bot alone: its yes is the word, no vote is held, and the player is then shown as agreed, with the place", async () => {
  const { world, ayla } = await village("Ayla");
  assert.deepEqual(shown(ayla), { kind: "ask", facts: ASK_FACTS });
  assert.deepEqual(await answer(ayla, "yes", "Sure, come."), { say: "Sure, come." });
  assert.deepEqual(ayla.note().players, [{ name: TESTER, answer: "yes", at: new Date(world.wall).toISOString() }]);
  assert.deepEqual(journaled(ayla), ["player_yes"]);
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
  assert.deepEqual(shown(ayla), { kind: "agreed", facts: AGREED_FACTS });
});

test("a bot alone: its no keeps the player refused for offersForgetMinutes and not a millisecond longer", async () => {
  const { world, ayla } = await village("Ayla");
  await answer(ayla, "no", "Not now.");
  assert.deepEqual(journaled(ayla), ["player_no"]);
  world.wall += 60 * MINUTE;
  assert.deepEqual(shown(ayla), { kind: "refused", facts: REFUSED_FACTS });
  world.wall += 1;
  assert.equal(shown(ayla)?.kind, "ask");
});

test("two members: the asked bot's answer is the word, and the other member is told it on its card", async () => {
  const { world, ayla } = await village("Ayla", "Bo");
  assert.equal(shown(ayla)?.kind, "ask");
  await answer(ayla, "yes");
  assert.deepEqual(world.board.cardOf("Bo", "Ayla")?.players?.map((kept) => [kept.name, kept.answer]), [[TESTER, "yes"]]);
});

test("a player's invitation left unanswered or declined does not stop their asking", async () => {
  for (const kept of ["declined", "unanswered"] as const) {
    const { world, ayla } = await village("Ayla");
    ayla.controller.load({ pending: null, refusedBy: null, seenPlayers: [TESTER], players: [{ name: TESTER, answer: kept, at: new Date(world.wall).toISOString() }] });
    assert.equal(shown(ayla)?.kind, "ask", kept);
  }
});

test("the feeling of the bot's band is stated under the ask and the vote lines, and no band answers for the model", async () => {
  const { ayla } = await village("Ayla");
  const world = new World(["Ayla"]);
  const liking = villager(world, "Ayla", { door: DOORS[0]!, rates: { Tester: 70 } });
  liking.controller.load(null);
  lists(world, liking, TESTER);
  await status(liking);
  assert.equal(shown(liking)?.hint, acceptHint("friend", TESTER));
  assert.equal(shown(ayla)?.hint, undefined);
  assert.equal(word(liking), undefined);
});

test("no join is shown of a bot, of a bot the launcher names, of a removed one, of itself, or of a player not in the game", async () => {
  // Ayla holds no row of the others, so none is left out as a member. "Remote" is a bot of another brain: named by the
  // launcher, never on this board.
  const world = new World(["Ayla", "Bo", "Remote"]);
  const ayla = villager(world, "Ayla", { door: DOORS[0]! });
  villager(world, "Bo", { door: DOORS[1]! });
  ayla.controller.load(null);
  lists(world, ayla);
  await status(ayla);
  assert.equal(shown(ayla, "Bo"), undefined);
  assert.equal(shown(ayla, "Remote"), undefined);
  assert.equal(shown(ayla, "Ayla"), undefined);
  assert.equal(shown(ayla, "Nyx"), undefined);
  world.remove("Bo");
  lists(world, ayla, "Bo"); // back in the game as a plain name
  await status(ayla);
  assert.equal(shown(ayla, "Bo"), undefined, "removed, and still an agent");
});

test("a bot with no signed home, or with a move under way, takes nobody in", async () => {
  const world = new World(["Ayla"]);
  const homeless = villager(world, "Ayla");
  homeless.controller.load(null);
  lists(world, homeless, TESTER);
  await status(homeless);
  assert.equal(shown(homeless), undefined);
  const { ayla } = await village("Ayla");
  ayla.controller.load({ pending: { role: "host", partner: "Bo", door: null, at: new Date().toISOString() }, refusedBy: null, players: [] });
  assert.equal(shown(ayla), undefined);
});

test("until the note keeps players, no join is shown: a word would not be kept", async () => {
  const world = new World(["Ayla"]);
  const ayla = villager(world, "Ayla", { door: DOORS[0]! });
  lists(world, ayla, TESTER);
  await status(ayla); // never recalled
  assert.equal(shown(ayla), undefined);
});

test("a village of three votes: the words go to the members, two yes pass it, and the player is whispered the result with the place and the sign words", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  assert.deepEqual(shown(ayla), { kind: "vote", facts: VOTE_FACTS });
  assert.deepEqual(await answer(ayla, "yes", "I will ask the others."), { say: "I will ask the others." });
  assert.deepEqual(whispers(ayla).map((sent) => [sent.to, sent.message]), [["Bo", "I will ask the others."], ["Cy", "I will ask the others."]]);
  const vote = openVoteOf(world, "Ayla");
  assert.deepEqual([vote.kind, vote.candidate, vote.host], ["ask", TESTER, "Ayla"]);
  assert.deepEqual(shownVote({ board: world.board, self: "Bo", bandOf: () => "dislike" }, { rating: () => -30 }, "Ayla"),
    { id: vote.id, kind: "ask", asker: "Ayla", candidate: TESTER, size: 3, feeling: "dislike (-30)", hint: acceptHint("dislike", TESTER)! });
  answers(world, vote.id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(ayla), [yesResult(2, 0)]);
  assert.equal(word(ayla), "yes");
  assert.deepEqual(journaled(ayla), ["player_yes"]);
  assert.deepEqual(ayla.votes.map((line) => line.event), ["vote_opened", "vote_answered", "vote_answered", "vote_closed"]);
  assert.deepEqual(world.board.cardOf("Cy", "Ayla")?.players?.map((kept) => kept.answer), ["yes"]);
});

test("a village of three: two no refuse, the word is no, and the player is told so", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "no");
  answers(world, openVoteOf(world, "Ayla").id, { Bo: false });
  await flush();
  assert.deepEqual(toTester(ayla), ["No: the members do not agree (0 yes, 2 no)."]);
  assert.equal(word(ayla), "no");
  assert.equal(shown(ayla)?.kind, "refused");
  assert.equal(world.board.votes.refusedLately(TESTER, "Ayla", world.time), true);
});

test("the members silent past startMinutes: the asked bot's own yes passes the vote, which is shown as under way until then", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "yes");
  assert.deepEqual(shown(ayla), { kind: "deciding", facts: DECIDING_FACTS });
  world.time += 3 * MINUTE + 1;
  world.board.lapse();
  await flush();
  assert.deepEqual(toTester(ayla), [yesResult(1, 0)]);
});

test("a player out of the game at the count is told the result once, when listed again", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "yes");
  lists(world, ayla);
  await status(ayla);
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  await status(ayla);
  assert.deepEqual(toTester(ayla), []);
  lists(world, ayla, TESTER);
  await status(ayla);
  await status(ayla);
  assert.deepEqual(toTester(ayla), [yesResult(2, 0)]);
});

test("a result whose whisper is refused is whispered again at the next status, until it goes", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  const say = ayla.runtime.say.bind(ayla.runtime);
  let refuses = true;
  ayla.runtime.say = async (message, to, shout) =>
    to === TESTER && refuses ? { status: "failed", error: "message refused" } as unknown as Awaited<ReturnType<typeof say>> : say(message, to, shout);
  await answer(ayla, "yes");
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(ayla), []);
  refuses = false;
  await status(ayla);
  await status(ayla);
  assert.deepEqual(toTester(ayla), [yesResult(2, 0)]);
});

test("a result never sent is dropped once its word no longer holds", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "no");
  lists(world, ayla);
  await status(ayla);
  answers(world, openVoteOf(world, "Ayla").id, { Bo: false });
  await flush();
  world.wall += 61 * MINUTE;
  lists(world, ayla, TESTER);
  await status(ayla);
  assert.deepEqual(toTester(ayla), []);
});

test("a player whose house already touches the land is told it is one of the village's now, and is a member", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  holds(ayla, plotRow(60, "home", SOUTH, TESTER, { village: true }));
  await status(ayla);
  assert.deepEqual(villageMembers(ayla.memory.areas, "Ayla"), ["Bo", "Cy"], "a neighbour until the yes");
  await answer(ayla, "yes");
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(ayla), [`Yes: the members agree (2 yes, 0 no). Your house here is one of the village's now.`]);
  assert.deepEqual(villageMembers(ayla.memory.areas, "Ayla"), ["Bo", "Cy", TESTER]);
  assert.equal(shown(ayla), undefined, "a member");
});

test("the ask of a neighbour says their house already touches the land", async () => {
  const { ayla } = await village("Ayla");
  holds(ayla, plotRow(60, "home", SOUTH, TESTER, { village: true }));
  await status(ayla);
  assert.match(shown(ayla)!.facts, /This is not one of their requests to follow\. Their house already touches your land\.$/u);
});

test("the place is the nearest free spot in the home's dimension: a row over it moves it, one of another dimension does not", async () => {
  const north = { x: 0, y: 64, z: -21 };
  const { ayla } = await village("Ayla");
  holds(ayla, { ...plotRow(70, "home", north, "Nyx"), dimension: "minecraft:the_nether" });
  assert.equal(shown(ayla)?.facts, ASK_FACTS);
  holds(ayla, plotRow(71, "home", north, "Nyx"));
  // East, south and west are then as near; the first clockwise is named.
  assert.match(shown(ayla)!.facts, /would touch your land around x 21, z 0\.$/u);
});

test("an empty line opens no vote, and another member may still take the player's line", async () => {
  const { world, ayla, bo } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "yes", " ");
  assert.equal(world.board.votes.openVoteOf("Ayla"), undefined);
  await answer(bo, "yes", "I ask them.");
  assert.equal(openVoteOf(world, "Bo").candidate, TESTER);
});

test("two bots of one village read the same line: one takes it, the other says nothing and keeps nothing, until startMinutes passed", async () => {
  const { world, ayla, bo } = await village("Ayla", "Bo");
  await answer(ayla, "yes", "Sure.");
  const late = bo.controller.players.apply(TESTER, "no", "No way.", { kind: "ask", facts: ASK_FACTS });
  assert.deepEqual(await late, { say: "" });
  assert.equal(word(bo), undefined);
  world.time += 3 * MINUTE;
  assert.deepEqual(await bo.controller.players.apply(TESTER, "no", "No way.", { kind: "ask", facts: ASK_FACTS }), { say: "" }, "at startMinutes it is still taken");
  world.time += 1;
  assert.deepEqual(await bo.controller.players.apply(TESTER, "no", "No way.", { kind: "ask", facts: ASK_FACTS }), { say: "No way." });
});

test("a village row of theirs away from the land is not told as their house here", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  holds(ayla, { ...plotRow(60, "home", { x: 300, y: 64, z: 0 }, TESTER, { village: true }), landId: 9 });
  await status(ayla);
  await answer(ayla, "yes");
  answers(world, openVoteOf(world, "Ayla").id, { Bo: true });
  await flush();
  assert.deepEqual(toTester(ayla), [yesResult(2, 0)]);
});

test("a reply that answers an asking takes on no trade and no village move", () => {
  const trade = { action: "propose" as const, give: [], get: [{ item: "bread", count: 1 }], first: "them" as const };
  const kept = joinOnly({ say: "ok", route: "talk", request: "", join: "yes", trade, village: { action: "propose", mover: "them" } }, TESTER, () => undefined);
  assert.deepEqual(kept, { say: "ok", route: "talk", request: "", join: "yes" });
});

test("a player's name in another case is the same player", async () => {
  const { ayla, bo } = await village("Ayla", "Bo");
  await answer(ayla, "yes");
  assert.deepEqual(await bo.controller.players.apply("tester", "no", "No.", { kind: "ask", facts: ASK_FACTS }), { say: "" });
  assert.equal(shown(ayla, "tester")?.kind, "agreed", "the yes said of Tester, read under another spelling");
});

test("the taker leaving the game frees the player's line for another bot", async () => {
  const { world, ayla, bo } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "yes");
  world.remove("Ayla");
  assert.deepEqual(await answer(bo, "yes", "I ask them."), { say: "I ask them." });
});

test("a vote on another newcomer open: the player is whispered to ask again, and nothing else is said", async () => {
  const { world, ayla } = await village("Ayla", "Bo", "Cy");
  lists(world, ayla, TESTER, "Nia");
  await status(ayla);
  await answer(ayla, "yes", "I ask them about Nia.", "Nia");
  assert.equal(shown(ayla)?.kind, "vote");
  assert.deepEqual(await answer(ayla, "yes", "I ask them."), { say: "" });
  assert.deepEqual(toTester(ayla), [BUSY_TEXT]);
  assert.equal(openVoteOf(world, "Ayla").candidate, "Nia");
});

test("a restart during a vote keeps nothing of it: the player may ask again", async () => {
  const { ayla } = await village("Ayla", "Bo", "Cy");
  await answer(ayla, "yes");
  const { ayla: restarted } = await village("Ayla", "Bo", "Cy");
  restarted.controller.load(ayla.note());
  assert.equal(shown(restarted)?.kind, "vote");
});

test("a change of the marks drops the surveys held: a new neighbour, a yes, a lapse, and nothing else", async () => {
  const { world, ayla } = await village("Ayla");
  let dropped = 0;
  Object.assign(ayla.memory, { areaRefresh: { changed: () => { dropped += 1; } } });
  holds(ayla, plotRow(60, "home", SOUTH, TESTER, { village: true }));
  await status(ayla);
  await status(ayla);
  assert.equal(dropped, 1, "the new neighbour");
  await answer(ayla, "yes");
  assert.equal(dropped, 2, "the yes");
  world.wall += 1441 * MINUTE; // no status saw the house as a member's, so the yes is not built
  await status(ayla);
  assert.equal(dropped, 3, "the lapse");
});
