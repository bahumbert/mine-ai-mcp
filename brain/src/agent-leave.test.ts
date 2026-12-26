// A character leaving the brain (roster `remove`, plan 2026-12-23-launcher-one-brain Task 1): its conversation ends at
// once, with the budget given back and the talk saved, and the lines to everyone it leaves go to the next nearest bot.
import assert from "node:assert/strict";
import test from "node:test";
import { talkOptions, say, toAyla, agentFor, onClock } from "./agent/agent-fixtures.test.ts";
import { ConversationBudget } from "./conversation/controller.ts";
import { EveryoneLines } from "./everyone-lines.ts";
import { FakeRuntime } from "./testing.ts";

/** How many notes of a talk the runtime holds: a talk with a bot also saves that bot's relation (main's `talkedAt`). */
const talkNotes = (runtime: FakeRuntime): number => runtime.notes.filter((note) => note.context.startsWith("brain memory: conversation ")).length;

test("when the nearest bot leaves, the next nearest one may answer a line to everyone; a claimed line keeps its claim", () => {
  const lines = new EveryoneLines(() => 0);
  lines.heard("Finn", "sups boys ?", "Ayla", 3);
  lines.heard("Finn", "sups boys ?", "Brea", 8);
  assert.equal(lines.claim("Finn", "sups boys ?", "Brea"), false, "Ayla is nearer while she is in the game");
  lines.leave("Ayla");
  assert.equal(lines.claim("Finn", "sups boys ?", "Brea"), true, "the next nearest answers once the nearest is gone");

  lines.heard("Finn", "anyone home ?", "Ayla", 1);
  assert.equal(lines.claim("Finn", "anyone home ?", "Ayla"), true);
  lines.leave("Ayla");
  lines.heard("Finn", "anyone home ?", "Brea", 9);
  assert.equal(lines.claim("Finn", "anyone home ?", "Brea"), false, "a line already claimed stays claimed");
});

test("endTalk ends a talk at once: the budget is given back, no model call is made for its gist, and the talk's note is saved when it resolves", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const budget = new ConversationBudget(1);
  const { agent, chat } = agentFor(scope, runtime, {}, talkOptions({ conversations: { budget, modelFree: () => true } }));
  chat.reply({ ...toAyla, say: "Sure, what's up?" });
  await clock.settle(agent.handle(say("Vex", "Ayla, got a minute?")), 10_000);
  assert.notEqual(agent.conversation, null);
  const asked = chat.requests.length;
  const notesBefore = talkNotes(runtime);
  await clock.settle(agent.endTalk(), 10_000);
  assert.equal(agent.conversation, null);
  assert.equal(budget.active, 0, "the budget is given back");
  assert.equal(chat.requests.length, asked, "the gist is not asked of the model");
  assert.equal(talkNotes(runtime), notesBefore + 1, "the talk's note is saved before endTalk resolves");
}));

test("a talk with a bot that endTalk ends is noted as talked with them: the relation's note is saved beside the talk's (the join of main's acquaintance rule and the leave)", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(scope, runtime, {}, talkOptions({ conversations: { budget: new ConversationBudget(1), modelFree: () => true } }));
  chat.reply({ ...toAyla, say: "Sure, what's up?" });
  await clock.settle(agent.handle(say("Vex", "Ayla, got a minute?")), 10_000);
  assert.equal(runtime.notes.length, 0);
  await clock.settle(agent.endTalk(), 10_000);
  assert.deepEqual(runtime.notes.map((note) => note.context.split(" ").slice(0, 3).join(" ")), ["brain memory: conversation", "brain memory: relation:Vex"]);
  assert.match(runtime.notes[1]!.context, /"talkedAt":\d+/u);
}));

test("endTalk waits while the talk's note is being saved", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Registered before the agent, so the release runs before the agent stops and a failed assert never hangs its stop.
  scope.after(async () => release());
  let started!: () => void;
  const saveStarted = new Promise<void>((resolve) => { started = resolve; });
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "note_save") { started(); await held; }
    return submit(tool, input);
  };
  const { agent, chat } = agentFor(scope, runtime, {}, talkOptions({ conversations: { budget: new ConversationBudget(1), modelFree: () => true } }));
  chat.reply({ ...toAyla, say: "Sure, what's up?" });
  await clock.settle(agent.handle(say("Vex", "Ayla, got a minute?")), 10_000);
  const notesBefore = talkNotes(runtime);
  let done = false;
  const ending = agent.endTalk().then(() => { done = true; });
  await clock.settle(saveStarted, 10_000);
  assert.equal(done, false, "endTalk does not resolve while the note is still being saved");
  assert.equal(talkNotes(runtime), notesBefore, "the note is not stored before its save is released");
  release();
  await clock.settle(ending, 10_000);
  assert.equal(talkNotes(runtime), notesBefore + 1, "the note is stored once endTalk resolves");
}));

test("endTalk with no conversation resolves at once and calls no model", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(scope, runtime, {}, talkOptions());
  await clock.settle(agent.endTalk(), 10_000);
  assert.equal(agent.conversation, null);
  assert.equal(chat.requests.length, 0);
}));
