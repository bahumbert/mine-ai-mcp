// The player a bot could invite to its land, from its agent: a socialising objective goes to them when in view, though
// they said nothing lately; a line that proposes is followed by the place; a vote on them holds no other line.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent } from "../agent.ts";
import { INSTANT_TYPING } from "../body.ts";
import { memoryNote } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { newRelation } from "../relations/record.ts";
import type { PlayerMessage } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { homeAt, plotRow, villager, World } from "../village/village-fixtures.test.ts";
import { clockUntil, journaledAgent, noChanceTalkSettings, onClock, others, talkOptions, type Scope } from "./agent-fixtures.test.ts";

const DOOR = { x: 0, y: 64, z: 0 };

/** Ayla with a signed home, running; Vex stands near, Steve farther off and silent. Its first goal is to talk with Steve. */
async function host(clock: FakeClock, scope: Scope, steve: { readonly score: number; readonly inView?: boolean; readonly alone?: boolean }) {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [
    ...(steve.alone === true ? [] : [{ username: "Vex", position: { x: 2, y: 64, z: 0 } }]),
    { username: "Steve", position: steve.inView === false ? null : { x: 6, y: 64, z: 0 } },
  ] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Steve", Date.now(), steve.score) }));
  const logs: string[] = [];
  const bot = journaledAgent(scope, runtime, { goal: "Make a good life here.", settings: noChanceTalkSettings() }, {
    ...talkOptions({ otherAgents: steve.alone === true ? others() : others("Vex") }), villageBoard: board, log: (line) => logs.push(line),
  });
  bot.planner.reply({ objective: "go and talk with Steve about living beside me", for: "socialising" }, { objective: "rest a while" });
  bot.chat.reply({ open: false, to: [], topic: "", length: "short", say: "" });
  await clockUntil(clock, () => bot.chat.requests.length > 0);
  const opening = bot.chat.requests[0]?.[1]?.content ?? "";
  return { ...bot, logs, opening };
}

test("a silent friend player named by the objective is talked to though a bot stands nearer", onClock(async (clock, scope) => {
  const { opening, logs } = await host(clock, scope, { score: 70 });
  assert.match(opening, /Steve/u, logs.join("\n"));
  assert.doesNotMatch(opening, /Vex/u, "the opening is to Steve alone");
}));

for (const [name, steve] of [["a player who is no friend", { score: 0 }], ["a friend player out of view", { score: 70, inView: false }]] as const) {
  test(`${name}, silent, is not added: the bot in view is talked to`, onClock(async (clock, scope) => {
    const { opening, logs } = await host(clock, scope, steve);
    assert.match(opening, /Vex/u, logs.join("\n"));
  }));
}

// With no bot around and the player silent, only the player in view makes chatting something to take on.
test("a silent friend player alone in view is who it chats with", onClock(async (clock, scope) => {
  const { opening, logs } = await host(clock, scope, { score: 70, alone: true });
  assert.match(opening, /Steve/u, logs.join("\n"));
}));

test("a silent player alone who is no friend leaves nobody to chat with", onClock(async (clock, scope) => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 6, y: 64, z: 0 } }] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Steve", Date.now(), 0) }));
  const logs: string[] = [];
  const bot = journaledAgent(scope, runtime, { goal: "Make a good life here.", settings: noChanceTalkSettings() }, { ...talkOptions({ otherAgents: others() }), villageBoard: board, log: (line) => logs.push(line) });
  bot.planner.reply({ objective: "go and talk with Steve", for: "socialising" }, { objective: "rest a while" });
  await clockUntil(clock, () => logs.some((line) => line.startsWith("own objective: ")));
  assert.match(logs.find((line) => line.startsWith("own objective: "))!, /\(no kind of work named for it\)$/u);
}));

const PLACE_LINE =`Our land is at x 0, z -21: build touching it, and put a sign beside your door with "Steve" on the first line.`;
const INVITE = "Steve, come and live beside us!";
const reply = (fields: object) => ({ spoken_to: ["Ayla"], say: "Sure.", route: "talk", request: "", type: "question", ...fields });
const steveSays = (message: string): PlayerMessage => ({ username: "Steve", channel: "chat", message, addressed: true });

/** The lines a runtime sent, each with whom it was whispered to. */
const said = (runtime: FakeRuntime) => runtime.submitted.flatMap((call) => call.tool === "send_message" ? [[call.input.to, call.input.message]] : []);

/** Ayla, not running, with a signed home, friend of Steve, in a village with `members` (bots of the board, each with a home). */
async function inviter(clock: FakeClock, members: readonly string[] = []) {
  const world = new World(["Ayla", ...members], { now: monotonicNow }); // the agent's own clock
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 3, y: 64, z: 0 } }, ...members.map((username) => ({ username, position: { x: 4, y: 64, z: 0 } }))] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  const bots = members.map((name, index) => {
    const bot = villager(world, name, { door: { x: index === 0 ? 21 : -21, y: 64, z: 0 } });
    runtime.areas.push(plotRow(50 + index, "home", { x: index === 0 ? 21 : -21, y: 64, z: 0 }, name, { village: true }));
    return bot;
  });
  const tiers = scriptedMind();
  const logs: string[] = [];
  const agent = new Agent({ persona: testPersona(), runtime, mind: tiers.mind, otherAgents: others(...members), log: (line) => logs.push(line), typing: INSTANT_TYPING, obeyRandom: () => 0, villageBoard: world.board });
  agent["memory"].setHome(homeAt(DOOR));
  agent["memory"].areas.push(...runtime.areas);
  agent["relations"]!.load({ relations: [newRelation("Steve", Date.now(), 70)], skipped: 0 });
  agent["village"]!.load(null);
  await clock.settle(agent["village"]!.atStatus(await runtime.status()), 10_000);
  const handle = (message: PlayerMessage) => clock.settle(agent.handle(message), 10_000);
  const prompt = (call: number) => tiers.chat.requests[call]?.[1]?.content ?? "";
  return { agent, world, runtime, bots, handle, prompt, logs, stack: agent["stack"], ...tiers };
}

test("a chat reply that proposes to the player friend is whispered, and the place follows it", onClock(async (clock) => {
  const bot = await inviter(clock);
  bot.chat.reply(reply({ say: INVITE, village: { action: "propose" } }));
  await bot.handle(steveSays("Ayla, lovely day."));
  await clockUntil(clock, () => said(bot.runtime).length === 2);
  assert.deepEqual(said(bot.runtime), [["Steve", INVITE], ["Steve", PLACE_LINE]]);
}));

test("an opening that proposes to the player friend is whispered, and the place follows it", onClock(async (clock, scope) => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const runtime = new FakeRuntime();
  // Within follow distance: the fake's walk moves nobody, so following anyone farther would never pause.
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 2, y: 64, z: 0 } }] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Steve", Date.now(), 70) }));
  const bot = journaledAgent(scope, runtime, { goal: "Make a good life here.", settings: noChanceTalkSettings() }, { ...talkOptions({ otherAgents: others() }), villageBoard: board });
  bot.planner.reply({ objective: "go and talk with Steve about living beside me", for: "socialising" }, { objective: "rest a while" });
  bot.chat.reply({ open: true, to: ["Steve"], topic: "living together", length: "short", say: INVITE, village: { action: "propose" } });
  await clockUntil(clock, () => said(runtime).length === 2);
  assert.deepEqual(said(runtime), [["Steve", INVITE], ["Steve", PLACE_LINE]]);
  assert.match(bot.chat.requests[0]?.[1]?.content ?? "", /"Steve" is a player and your best friend/u);
}));

test("while their invitation waits, the player's order is taken as any order", onClock(async (clock) => {
  const bot = await inviter(clock);
  bot.chat.reply(reply({ say: INVITE, village: { action: "propose" } }), reply({ say: "On my way!", route: "act", type: "request", request: "come to Steve", starts_now: true, join: null }));
  await bot.handle(steveSays("Ayla, lovely day."));
  await clockUntil(clock, () => said(bot.runtime).length === 2);
  await bot.handle(steveSays("Ayla, come here."));
  assert.match(bot.prompt(1), /You invited "Steve"/u);
  assert.deepEqual(bot.stack.map((work) => work.objective.text), ["come to Steve"]);
}));

test("while the members vote on inviting them, the player's greeting and order are answered as any line", onClock(async (clock) => {
  const bot = await inviter(clock, ["Bo", "Cy"]);
  bot.chat.reply(reply({ say: INVITE, village: { action: "propose" } }), reply({ say: "Morning, Steve!" }), reply({ say: "On my way!", route: "act", type: "request", request: "come to Steve", starts_now: true }));
  await bot.handle(steveSays("Ayla, lovely day."));
  assert.deepEqual(said(bot.runtime).map(([to]) => to), ["Bo", "Cy"], `the words go to the members alone\n${bot.logs.join("\n")}\n${bot.prompt(0)}`);
  await bot.handle(steveSays("Ayla, good morning."));
  await bot.handle(steveSays("Ayla, come here."));
  assert.deepEqual(said(bot.runtime).slice(2), [[undefined, "Morning, Steve!"], [undefined, "On my way!"]]);
  assert.deepEqual(bot.stack.map((work) => work.objective.text), ["come to Steve"]);
  assert.match(bot.prompt(2), /Your village is still deciding on "Steve": promise nothing\./u);
  assert.doesNotMatch(bot.prompt(2), /"join"/u);
}));

test("the friend band used here is the persona's", () => {
  assert.ok(testPersona().settings.relations.score.bands.friend <= 70);
});
