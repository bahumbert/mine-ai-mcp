// Tests of the weighing of an order's risk before the character's yes counts (ticket #27).
import assert from "node:assert/strict";
import test from "node:test";
import { agentFor, say, talkOptions } from "./agent/agent-fixtures.test.ts";
import { takenObjectives } from "./agent/trade-fixtures.test.ts";
import type { BrainEvent } from "./brain-log.ts";
import { FakeRuntime, testPersona, type ScriptedModel } from "./testing.ts";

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
