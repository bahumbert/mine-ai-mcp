// A player's asking to live on the village's land, from the line heard to what is said and kept: the chat call shows it, a
// reply with "join" is that answer and nothing else, and a bot's line or an order goes on as before.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent, type AgentOptions } from "../agent.ts";
import { INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { PlayerMessage } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { homeAt, plotRow } from "../village/village-fixtures.test.ts";
import { clockUntil, heardOnce, onClock, others, steveAt, talkOptions } from "./agent-fixtures.test.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const ASK_LINE = /"Steve" is a player, no member\. If their message asks to live on your land, in any words, answer in "join": "yes" or "no"; else null\./u;

/** Ayla, not running, with a signed home and its village note read; Steve is a player in the game and Theo another bot. */
async function hostAgent(clock: FakeClock, options: Partial<AgentOptions> = {}) {
  // Theo is a bot of another village: no member, so only its being a bot keeps the line from it.
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Theo", position: { x: 4, y: 64, z: 0 } }] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  const events: BrainEvent[] = [];
  const tiers = scriptedMind();
  // A roll that always turns down: an order of Steve's is taken only when the line is weighed by no roll.
  const agent = new Agent({ persona: testPersona(), runtime, mind: tiers.mind, otherAgents: others("Theo"), log: () => undefined, journal: (event) => events.push(event), typing: INSTANT_TYPING, obeyRandom: () => 0, villageBoard: board, ...options });
  agent["memory"].setHome(homeAt(DOOR));
  agent["memory"].areas.push(...runtime.areas);
  agent["village"]!.load(null);
  await clock.settle(agent["village"]!.atStatus(await runtime.status()), 10_000);
  const handle = (message: PlayerMessage) => clock.settle(agent.handle(message), 10_000);
  const word = () => agent["village"]!.note().players?.find((kept) => kept.name === "Steve")?.answer;
  const said = () => runtime.submitted.filter((call) => call.tool === "send_message").map((call) => [call.input.to, call.input.message]);
  const prompt = (call = 0) => tiers.chat.requests[call]?.[1]?.content ?? "";
  return { agent, board, runtime, events, handle, word, said, prompt, stack: agent["stack"], ...tiers };
}

const steveSays = (message: string, channel: "chat" | "whisper" = "chat"): PlayerMessage => ({ username: "Steve", channel, message, addressed: true });
const reply = (fields: object) => ({ spoken_to: ["Ayla"], say: "Sure, come.", route: "talk", request: "", type: "question", ...fields });

test("a player who asks to live there is shown the line, and a yes keeps the word and is whispered to them", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  bot.chat.reply(reply({ join: "yes" }));
  await bot.handle(steveSays("Ayla, can I live near you?"));
  assert.match(bot.prompt(), ASK_LINE);
  assert.ok((bot.chat.requests[0]?.[0]?.content ?? "").includes(` "join": null, "say": "...",`), "the reply example lists the field before \"say\"");
  assert.equal(bot.word(), "yes");
  assert.deepEqual(bot.said(), [["Steve", "Sure, come."]]);
}));

test("a join reply that also takes an order on runs nothing: no order, no stop, its words only", onClock(async (clock) => {
  for (const route of ["act", "later", "stop"] as const) {
    const bot = await hostAgent(clock);
    bot.chat.reply(reply({ join: "yes", route, type: "request", request: "build a house for Steve", starts_now: true, place: "speaker" }));
    await bot.handle(steveSays("Ayla, can I live near you?"));
    assert.deepEqual(bot.stack.map((work) => work.objective.text), [], route);
    assert.deepEqual(bot.said(), [["Steve", "Sure, come."]], route);
    assert.equal(bot.word(), "yes", route);
  }
}));

test("a join with \"ignore\" is applied: the word is kept and nothing is said", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  bot.chat.reply(reply({ join: "no", route: "ignore", say: "" }));
  await bot.handle(steveSays("can I live near you?", "whisper"));
  assert.equal(bot.word(), "no");
  assert.deepEqual(bot.said(), []);
}));

test("a join read from a line said to another bot keeps nothing", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  bot.chat.reply(reply({ join: "yes", spoken_to: ["Theo"] }), reply({ join: "yes", spoken_to: ["Theo"] }), reply({ join: "yes", spoken_to: ["Theo"] }));
  await bot.handle({ ...steveSays("Theo, can I live near you?"), addressed: false });
  assert.equal(bot.word(), undefined);
  assert.deepEqual(bot.said(), []);
}));

for (const to of ["unclear", "Theo"]) {
  test(`a join of a public line left alone as not hers (${to}) keeps nothing and takes no line`, onClock(async (clock) => {
    const bot = await hostAgent(clock);
    bot.chat.reply(reply({ join: "yes", spoken_to: [to], asks: "may I live here" }));
    await bot.handle({ ...steveSays("can I live near you?"), addressed: false });
    assert.equal(bot.word(), undefined);
    assert.deepEqual(bot.said(), []);
    assert.equal(bot.board.takePlayerAnswer("Steve", "Theo"), true, "the line is free for another bot");
  }));
}

test("a join of a line naming her but read as not hers is sent back, and the corrected reply answers it", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  bot.chat.reply(reply({ join: "yes", spoken_to: ["Theo"] }), reply({ join: "yes" }));
  await bot.handle(steveSays("Ayla, can I live near you?"));
  assert.equal(bot.word(), "yes");
  assert.deepEqual(bot.said(), [["Steve", "Sure, come."]]);
}));

test("a null join with an order: the order is taken as before, and its line is said in public", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  bot.chat.reply(reply({ join: null, say: "On my way!", route: "act", type: "request", request: "come to Steve", starts_now: true }));
  await bot.handle(steveSays("Ayla, come here"));
  assert.deepEqual(bot.stack.map((work) => work.objective.text), ["come to Steve"]);
  assert.deepEqual(bot.said(), [[undefined, "On my way!"]]);
}));

test("a bot speaker is shown no join line and no join field, and a join it answers is not read", onClock(async (clock) => {
  // Conversations on, so a bot's line naming her is heard.
  const bot = await hostAgent(clock, talkOptions({ otherAgents: others("Theo") }));
  bot.chat.reply(reply({ join: "yes" }));
  await bot.handle({ username: "Theo", channel: "chat", message: "Ayla, can I live near you?", addressed: true });
  assert.ok(bot.chat.requests.length > 0, "the bot's line reaches the chat tier");
  const system = bot.chat.requests[0]?.[0]?.content ?? "";
  assert.doesNotMatch(`${system}\n${bot.prompt()}`, /"join"|is a player, no member/u);
  assert.equal(bot.agent["village"]!.note().players?.length, 0);
}));

test("a join of a reply dropped for a stop said since is still applied, though its words are not said", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  const line = steveSays("Ayla, can I live near you?");
  const release = bot.chat.hold();
  bot.chat.reply(reply({ join: "no", say: "Not now." }));
  const handling = bot.agent.handle(line, heardOnce(line));
  await clockUntil(clock, () => bot.chat.requests.length === 1);
  // What a stop word of theirs does to the inbox: the line being decided is dropped.
  bot.agent["inbox"].dropWaitingFrom("Steve");
  release();
  await clock.settle(handling, 10_000);
  assert.equal(bot.word(), "no");
  assert.ok(!bot.said().some(([, message]) => message === "Not now."));
}));

test("a row of theirs that touches the land is told in the line: their house already touches it", onClock(async (clock) => {
  const bot = await hostAgent(clock);
  const row = plotRow(60, "home", { x: 0, y: 64, z: 21 }, "Steve", { village: true });
  bot.agent["memory"].areas.push(row);
  bot.runtime.areas.push(row);
  bot.chat.reply(reply({ join: null, say: "Hello." }));
  await bot.handle(steveSays("Ayla, hello"));
  assert.match(bot.prompt(), /Their house already touches your land\./u);
}));
