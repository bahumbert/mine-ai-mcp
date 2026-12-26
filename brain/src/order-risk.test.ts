// Tests of the weighing of an order's risk before the character's yes counts (ticket #27).
import assert from "node:assert/strict";
import test from "node:test";
import { agentFor, say, talkOptions } from "./agent/agent-fixtures.test.ts";
import { heldTrade, takenObjectives } from "./agent/trade-fixtures.test.ts";
import type { BrainEvent } from "./brain-log.ts";
import { FakeRuntime, testPersona, until, type ScriptedModel } from "./testing.ts";

const WORDS = { spoken_to: ["Ayla"], asks: "", language: "English" };
const LINE = "Ayla, bring me 5 diamonds from the cave";
const YES = { ...WORDS, say: "On my way!", route: "act", request: "bring Steve 5 diamonds from the cave", starts_now: true };
const NO = { ...WORDS, say: "Not in the dark, not without armour!", route: "talk", request: "" };
const TOO_RISKY = { danger: "death by monsters", ready: "no armour", verdict: "too risky" };

/** How many of the recorded calls weighed a risk. */
const weighings = (chat: ScriptedModel): number => chat.requests.filter((turns) => turns[0]?.content.includes("Weigh the risk before you do")).length;

function ordered(t: Parameters<typeof agentFor>[0], extra: Parameters<typeof talkOptions>[0] = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 1, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const parts = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event), log: (line) => logs.push(line), random: () => 1, ...extra }));
  return { runtime, events, logs, ...parts };
}

test("an order judged too risky is answered again, told why: the refusal is said and nothing is taken on", async (t) => {
  const { agent, chat, events, runtime } = ordered(t);
  chat.reply(YES, TOO_RISKY, NO);
  await agent.handle(say("Steve", LINE));
  assert.deepEqual(takenObjectives(events), []);
  assert.deepEqual(runtime.said, [NO.say]);
  const asked = JSON.stringify(chat.requests[1]);
  assert.match(asked, /bring Steve 5 diamonds from the cave/u);
  assert.match(asked, /Condition: health/u);
  assert.match(asked, /You (and|have not dealt with) Steve/u);
  assert.match(JSON.stringify(chat.requests[2]), /judged it too risky: .*death by monsters.*; are you ready: .*no armour/u);
});

test("an order judged too risky is not taken when no second answer comes", async (t) => {
  const { agent, chat, events } = ordered(t);
  chat.reply(YES, TOO_RISKY, ...Array.from({ length: 8 }, () => ({ route: 1 })));
  await agent.handle(say("Steve", LINE));
  assert.deepEqual(takenObjectives(events), []);
});

test("an order of a name in the persona's authority is taken unweighed, whatever the case; another player's is weighed", async (t) => {
  const { agent, chat, events } = ordered(t, { persona: testPersona({ authority: ["steve"] }) });
  chat.reply({ ...YES, request: "bring Alex 5 diamonds from the cave" }, TOO_RISKY, NO);
  await agent.handle(say("Alex", LINE));
  assert.equal(weighings(chat), 1);
  assert.deepEqual(takenObjectives(events), []);
  chat.reply(YES, TOO_RISKY, NO);
  await agent.handle(say("Steve", LINE));
  assert.equal(weighings(chat), 1);
  assert.equal(takenObjectives(events).length, 1);
});

const STOP_AND_GO ={ ...YES, route: "stop", type: "request" };

test("a request that comes with a stop is weighed too; its refusal keeps the stop", async (t) => {
  const { agent, chat, events, runtime, logs } = ordered(t);
  chat.reply(STOP_AND_GO, TOO_RISKY, NO);
  await agent.handle(say("Steve", "Ayla, stop that and bring me 5 diamonds from the cave"));
  assert.equal(weighings(chat), 1);
  assert.deepEqual(takenObjectives(events), []);
  assert.deepEqual(runtime.said, [NO.say]);
  assert.ok(logs.some((line) => /-> stop, /u.test(line)), logs.join("\n"));
});

test("an order judged too risky that the character still takes on stands: the choice is its own", async (t) => {
  const { agent, chat, events, runtime } = ordered(t);
  chat.reply(YES, TOO_RISKY, { ...YES, say: "For you, I will risk it." });
  await agent.handle(say("Steve", LINE));
  assert.equal(takenObjectives(events).length, 1);
  assert.deepEqual(runtime.said, ["For you, I will risk it."]);
});

const TALK = { ...WORDS, say: "Then trade me for them.", route: "talk", request: "" };
const DIAMONDS_FOR_DIRT = { action: "accept", give: [{ item: "diamond", count: 6 }], get: [{ item: "dirt", count: 2 }], first: "me" };

test("a trade in the second answer is checked as a first reply's is: one she cannot pay goes back and is not made", async (t) => {
  const { agent, chat, logs } = ordered(t);
  chat.reply(YES, TOO_RISKY, { ...TALK, trade: DIAMONDS_FOR_DIRT }, NO);
  await agent.handle(say("Steve", LINE));
  assert.ok(logs.some((line) => /trade refused: .*diamond/u.test(line)), logs.join("\n"));
  assert.equal(heldTrade(agent), undefined);
});

test("a gift read in the second answer is checked too: one of no Minecraft item is not made", async (t) => {
  const { agent, chat, logs } = ordered(t);
  chat.reply(YES, TOO_RISKY, TALK).giftReply({ gift: [{ item: "shiny_sword", count: 1 }] });
  await agent.handle(say("Steve", LINE));
  assert.equal(chat.giftAsks.length, 1);
  assert.ok(logs.some((line) => line.includes("\"shiny_sword\" is not a Minecraft item id")), logs.join("\n"));
  assert.equal(heldTrade(agent), undefined);
});

test("a stop whose second answer carries a trade the checks send back stays a stop", async (t) => {
  const { agent, chat, events, logs } = ordered(t);
  chat.reply(STOP_AND_GO, TOO_RISKY, { ...TALK, trade: DIAMONDS_FOR_DIRT }, NO);
  await agent.handle(say("Steve", "Ayla, stop that and bring me 5 diamonds from the cave"));
  assert.ok(logs.some((line) => /-> stop, /u.test(line)), logs.join("\n"));
  assert.deepEqual([heldTrade(agent), takenObjectives(events)], [undefined, []]);
});

test("a stop whose second answer's trade cannot be checked, the model giving nothing usable, still stops the work under way", async (t) => {
  const { agent, chat, action, events, logs } = ordered(t);
  const { stack } = agent as unknown as { stack: unknown[] };
  const chooseStep = action.hold();
  chat.reply({ ...WORDS, say: "Sure.", route: "act", request: "get 4 wood", starts_now: true }, { danger: "none", ready: "yes", verdict: "safe" });
  await agent.handle(say("Steve", "Ayla, get 4 wood"));
  assert.equal(stack.length, 1, "the order runs");
  chat.reply(STOP_AND_GO, TOO_RISKY, { ...TALK, trade: DIAMONDS_FOR_DIRT }, ...Array.from({ length: 8 }, () => ({ route: 1 })));
  await agent.handle(say("Steve", "Ayla, stop that and bring me 5 diamonds from the cave"));
  chooseStep();
  assert.equal(stack.length, 0, logs.join("\n"));
  assert.deepEqual([heldTrade(agent), takenObjectives(events).length], [undefined, 1]);
});

test("a stop whose own trade cannot be checked, the model giving nothing usable, still stops the work under way", async (t) => {
  const { agent, chat, action, events, logs } = ordered(t);
  const { stack } = agent as unknown as { stack: unknown[] };
  const chooseStep = action.hold();
  chat.reply({ ...WORDS, say: "Sure.", route: "act", request: "get 4 wood", starts_now: true }, { danger: "none", ready: "yes", verdict: "safe" });
  await agent.handle(say("Steve", "Ayla, get 4 wood"));
  assert.equal(stack.length, 1, "the order runs");
  chat.reply({ ...TALK, route: "stop", type: "request", trade: DIAMONDS_FOR_DIRT }, ...Array.from({ length: 8 }, () => ({ route: 1 })));
  await agent.handle(say("Steve", "Ayla, stop that, 6 diamonds for 2 dirt?"));
  chooseStep();
  assert.equal(stack.length, 0, logs.join("\n"));
  assert.deepEqual([heldTrade(agent), takenObjectives(events).length], [undefined, 1]);
});

test("a line that repeats an order she already took is not weighed again", async (t) => {
  const { agent, chat, action, runtime, events } = ordered(t);
  const chooseStep = action.hold(); // the order stays open: its first step is not chosen yet
  // The gist is of the talk the order ended.
  chat.reply(YES, TOO_RISKY, YES, { gist: "Off to the cave." }, { ...YES, say: "No rush!", route: "later" }, TOO_RISKY, NO);
  await agent.handle(say("Steve", LINE));
  await agent.handle(say("Steve", "Ayla, thanks, no rush"));
  await until(() => runtime.said.length === 2).finally(chooseStep);
  assert.deepEqual([runtime.said.slice(0, 2), weighings(chat), takenObjectives(events).length], [["On my way!", "No rush!"], 1, 1]);
});

for (const verdict of ["safe", "risky"]) {
  test(`an order judged ${verdict} is taken with no second reply`, async (t) => {
    const { agent, chat, events } = ordered(t);
    chat.reply(YES, { ...TOO_RISKY, verdict });
    await agent.handle(say("Steve", LINE));
    assert.equal(weighings(chat), 1);
    assert.ok(!chat.requests.some((turns) => JSON.stringify(turns).includes("judged it too risky")));
    assert.equal(takenObjectives(events).length, 1);
  });
}

test("an order whose weighing fails is taken as the reply said", async (t) => {
  const { agent, chat, events, logs } = ordered(t);
  chat.reply(YES, { danger: 1 }, { danger: 2 }, { danger: 3 }, { danger: 4 });
  await agent.handle(say("Steve", LINE));
  assert.equal(takenObjectives(events).length, 1);
  assert.ok(logs.some((line) => line.includes("could not weigh the risk")), logs.join("\n"));
});

for (const reply of [NO, { ...NO, route: "stop", say: "Stopping." }]) {
  test(`a "${reply.route}" reply takes nothing on: no risk is weighed`, async (t) => {
    const { agent, chat } = ordered(t);
    chat.reply(reply, TOO_RISKY);
    await agent.handle(say("Steve", "Ayla, stop, how are you?"));
    assert.equal(weighings(chat), 0);
  });
}
