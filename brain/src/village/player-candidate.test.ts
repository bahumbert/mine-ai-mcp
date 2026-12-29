// Tests of a player as the one a bot could invite to its land: when they are a candidate, how they rank against bot
// friends, what keeps them out and for how long, and the hint the goal tier is shown of them.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position } from "../runtime-client.ts";
import { testPersona } from "../testing.ts";
import { AYLA_DOOR, homeAt, MINUTE, openVoteOf, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

const TESTER = "Tester";
const BO_DOOR: Position = { x: 21, y: 64, z: 0 };
const INVITE = { invitePlayer: { partner: TESTER } };

/** `players` are in the game at `bot`'s next status, beside the other bots of `world`. */
function lists(world: World, bot: Villager, ...players: readonly string[]): void {
  const names = [...world.names.filter((name) => name !== bot.name), ...players];
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: names.map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
}

const status = (bot: Villager): Promise<void> => bot.controller.atStatus(bot.snapshot());

/** Reads the bot's note (none yet) and its first status, with Tester in the game. */
async function ready(world: World, bot: Villager, ...players: readonly string[]): Promise<Villager> {
  bot.controller.load(null);
  lists(world, bot, ...(players.length === 0 ? [TESTER] : players));
  await status(bot);
  return bot;
}

/** Ayla alone with a signed home, rating Tester `score`, Tester in the game. */
async function alone(score = 70) {
  const world = new World(["Ayla"]);
  const ayla = await ready(world, villager(world, "Ayla", { door: AYLA_DOOR, rates: { Tester: score } }));
  return { world, ayla };
}

/** Ayla and Bo, each with a signed home and in no village together, Tester in the game. */
async function twoBots(rates: Readonly<Record<string, number>>, boRates: Readonly<Record<string, number>> = {}) {
  const world = new World(["Ayla", "Bo"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates });
  const bo = villager(world, "Bo", { door: BO_DOOR, rates: boRates });
  await ready(world, ayla);
  await ready(world, bo);
  ayla.controller.told(["Bo"]);
  bo.controller.told(["Ayla"]);
  return { world, ayla, bo };
}

const offered = (bot: Villager) => bot.controller.opportunityFacts(bot.snapshot());

/** A village of Ayla's vote on Tester that its members answer no. */
function voteTesterDown(world: World, bot: Villager): void {
  const opened = world.board.votes.openVote({ kind: "invite", asker: bot.name, candidate: TESTER, host: bot.name, door: null }, world.time);
  assert.ok("vote" in opened);
  world.board.votes.answerVote(opened.vote.id, bot.name, false, world.time);
}

test("a player at the friend band is offered to a bot with a signed home, and no village fact is told of it without one", async () => {
  const { ayla } = await alone();
  assert.deepEqual(offered(ayla), INVITE);
  assert.equal(ayla.controller.bestFriend(), TESTER);
  const world = new World(["Ayla"]);
  const homeless = await ready(world, villager(world, "Ayla", { rates: { Tester: 70 } }));
  assert.equal(offered(homeless), undefined);
  const home = homeAt(AYLA_DOOR);
  const unsigned = await ready(world, villager(world, "Ayla", { home: { ...home, house: { ...home.house, claim: { ...home.house.claim!, placed: false } } }, rates: { Tester: 70 } }));
  assert.equal(offered(unsigned), undefined, "no claim sign at its home yet");
});

test("the friend band's edge: its first score offers the player, one under does not", async () => {
  const { friend } = testPersona().settings.relations.score.bands;
  assert.deepEqual(offered((await alone(friend)).ayla), INVITE);
  assert.equal(offered((await alone(friend - 1)).ayla), undefined);
});

test("a bot friend ranks before the player by a higher score or, at the same score, by its known home; a lower one after", async () => {
  const higher = await twoBots({ Bo: 80, Tester: 70 });
  assert.equal(higher.ayla.controller.bestFriend(), "Bo");
  assert.deepEqual(offered(higher.ayla), { offered: { partner: "Bo" } });
  const level = await twoBots({ Bo: 70, Tester: 70 });
  assert.equal(level.ayla.controller.bestFriend(), "Bo");
  const lower = await twoBots({ Bo: 70, Tester: 71 });
  assert.deepEqual(offered(lower.ayla), INVITE);
  assert.equal(lower.ayla.controller.factsFor("Bo").partnerIsBest, false, "a bot is not the best friend while the player is");
});

test("a word on the player, of any answer, keeps them out for offersForgetMinutes: the bot friend is best at once", async () => {
  for (const answer of ["declined", "unanswered", "no"] as const) {
    const { world, ayla } = await twoBots({ Bo: 70, Tester: 80 });
    ayla.controller.load({ pending: null, refusedBy: null, seenPlayers: [TESTER], players: [{ name: "tester", answer, at: new Date(world.wall).toISOString() }] });
    assert.equal(ayla.controller.bestFriend(), "Bo", answer);
    assert.equal(ayla.controller.factsFor("Bo").partnerIsBest, true, answer);
    world.wall += 60 * MINUTE;
    assert.equal(ayla.controller.bestFriend(), "Bo", `${answer}: at the bound`);
    world.wall += 1;
    assert.equal(ayla.controller.bestFriend(), TESTER, `${answer}: past it`);
  }
});

test("an invitation voted down keeps the player out for offersForgetMinutes", async () => {
  const { world, ayla } = await twoBots({ Bo: 70, Tester: 80 });
  voteTesterDown(world, ayla);
  assert.equal(ayla.controller.bestFriend(), "Bo");
  world.time += 60 * MINUTE;
  assert.equal(ayla.controller.bestFriend(), "Bo");
  world.time += 1;
  assert.equal(ayla.controller.bestFriend(), TESTER);
});

test("while its invitation of the player is voted on, the bot offers nothing to anyone, and another bot is offered its bot friend", async () => {
  const { world, ayla, bo } = await twoBots({ Bo: 70, Tester: 80 }, { Ayla: 70, Tester: 80 });
  assert.deepEqual(offered(bo), INVITE, "before the vote");
  const opened = world.board.votes.openVote({ kind: "invite", asker: "Ayla", candidate: TESTER, host: "Ayla", door: null }, world.time);
  assert.ok("vote" in opened);
  openVoteOf(world, "Ayla");
  assert.equal(offered(ayla), undefined);
  assert.equal(ayla.controller.talk.chatInput("Bo", ayla.snapshot()), undefined, "nor a proposal to a bot in a chat");
  assert.deepEqual(offered(bo), { offered: { partner: "Ayla" } });
});

test("a member of the village is no candidate, a neighbour and a player who never spoke are", async () => {
  const { ayla } = await alone();
  const south = { x: 0, y: 64, z: 21 };
  ayla.memory.areas.push(plotRow(60, "home", south, TESTER, { village: true }));
  ayla.runtime.areas.push(plotRow(60, "home", south, TESTER, { village: true }));
  await status(ayla);
  assert.equal(ayla.memory.areas.find((area) => area.owner === TESTER)?.neighbour, true);
  assert.deepEqual(offered(ayla), INVITE, "a neighbour");
  ayla.controller.load({ pending: null, refusedBy: null, seenPlayers: [TESTER], players: [{ name: TESTER, answer: "yes", at: new Date().toISOString(), built: true }] });
  await status(ayla);
  assert.equal(offered(ayla), undefined, "a member player");
});

test("a player not in the game, a removed bot and a bot of another brain are no player candidates, and a pending move takes none", async () => {
  const { world, ayla } = await alone();
  lists(world, ayla);
  await status(ayla);
  assert.equal(offered(ayla), undefined, "not listed");
  const two = new World(["Ayla", "Bo", "Remote"]);
  const host = await ready(two, villager(two, "Ayla", { door: AYLA_DOOR, rates: { Bo: 90, Remote: 90 } }), "Nyx");
  villager(two, "Bo", { door: BO_DOOR });
  two.remove("Bo");
  lists(two, host, "Bo"); // back in the game as a plain name
  await status(host);
  assert.equal(host.controller.bestFriend(), null);
  const moving = await alone();
  moving.ayla.controller.load({ pending: { role: "host", partner: "Bo", door: null, at: new Date().toISOString() }, refusedBy: null, seenPlayers: [TESTER], players: [] });
  assert.equal(moving.ayla.controller.bestFriend(), null);
});

test("a member that knows no free house invites a player friend, and only as its best friend; it offers no bot", async () => {
  const world = new World(["Ayla", "Bo", "Cy"]);
  const rates = { Bo: 60, Cy: 70, Tester: 80 };
  villager(world, "Bo", { door: BO_DOOR });
  villager(world, "Cy", { door: { x: -21, y: 64, z: 0 } });
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates });
  ayla.memory.areas.push(plotRow(50, "home", BO_DOOR, "Bo", { village: true }));
  ayla.runtime.areas.push(plotRow(50, "home", BO_DOOR, "Bo", { village: true }));
  await ready(world, ayla);
  assert.deepEqual(offered(ayla), INVITE);
  const liking = villager(world, "Ayla", { door: AYLA_DOOR, rates: { ...rates, Cy: 90 } });
  liking.memory.areas.push(plotRow(50, "home", BO_DOOR, "Bo", { village: true }));
  liking.runtime.areas.push(plotRow(50, "home", BO_DOOR, "Bo", { village: true }));
  await ready(world, liking);
  assert.equal(offered(liking), undefined, "a bot is liked more: the player is not its best friend, and no house is free for the bot");
});
