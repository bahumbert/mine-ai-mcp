// Tests of a line whose speaker talks again before its reply is ready: it is answered, never lost (ticket 27, live t27n: 3 of 5 lines naming a bot got no answer).
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { FakeRuntime, until } from "../testing.ts";
import { journaledAgent, others, say, talkOptions, toAyla } from "./agent-fixtures.test.ts";

type Scope = Parameters<typeof journaledAgent>[0];
type Line = ReturnType<typeof say>;

const WOOD = { ...toAyla, say: "On it.", route: "act", request: "collect 4 oak_log" };
const taken = (events: readonly BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "taken" ? [event.text] : []));

/** Ayla, whose reply to `first` is held in the model until `then` was heard. */
async function spokenOver(t: Scope, first: Line, then: readonly Line[], replies: readonly Record<string, unknown>[], options: Parameters<typeof journaledAgent>[3] = { otherAgents: others("Theo") }) {
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const built = journaledAgent(t, runtime, {}, { ...options, log: (line) => logs.push(line) });
  const release = built.chat.hold();
  built.chat.reply(...replies);
  runtime.inbox.push(first);
  await until(() => built.chat.requests.length === 1);
  runtime.inbox.push(...then);
  await until(() => runtime.inbox.length === 0);
  release();
  return { ...built, runtime, logs };
}

test("an answer to a person is said though they went on, and the next line is answered too", async (t) => {
  const { runtime, events } = await spokenOver(t, say("Steve", "Ayla, how are you?"), [say("Steve", "and what do you carry?", false)], [{ ...toAyla, say: "Fine!" }, { ...toAyla, say: "Bread." }]);
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["Fine!", "Bread."]);
  assert.deepEqual(events.flatMap((event) => (event.kind === "chat" ? [event.superseded] : [])), [false, false]);
});

test("an order is taken though its speaker turned to someone else before the reply", async (t) => {
  const { runtime, events } = await spokenOver(t, say("Steve", "Ayla, get 4 wood"), [say("Steve", "Theo, get some stone", false)], [WOOD, { spoken_to: ["Theo"], say: "", route: "ignore", request: "" }]);
  await until(() => taken(events).length === 1);
  assert.deepEqual([taken(events), runtime.said[0]], [["collect 4 oak_log"], "On it."]);
});

test("an order that waited while its speaker gave another bot one is read without it, and taken", async (t) => {
  const { chat, events } = await spokenOver(t, say("Steve", "Ayla, hello"), [say("Steve", "Ayla, get 4 wood"), say("Steve", "Theo, get some stone", false), say("Steve", "please be quick", false)], [{ ...toAyla, say: "Hi." }, WOOD, { spoken_to: ["Theo"], say: "", route: "ignore", request: "" }]);
  await until(() => taken(events).length === 1);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /naming you from far away: "Ayla, get 4 wood"/u);
  await until(() => events.filter((event) => event.kind === "chat").length === 3);
  assert.equal(events.flatMap((event) => (event.kind === "chat" ? [event.text] : [])).at(-1), "Theo, get some stone please be quick");
});

test("an order whose speaker goes on is read again with the newer line, and taken once", async (t) => {
  const { runtime, chat, events } = await spokenOver(t, say("Steve", "Ayla, get 4 wood"), [say("Steve", "please be quick", false)], [WOOD, { ...WOOD, say: "Right away." }]);
  await until(() => taken(events).length === 1);
  assert.deepEqual([runtime.said[0], events.filter((event) => event.kind === "chat").length], ["Right away.", 2]);
  const second = chat.requests[1]?.[1]?.content ?? "";
  assert.match(second, /"Ayla, get 4 wood please be quick"/u);
  assert.equal(second.split("get 4 wood").length - 1, 1, "the line read again is not in the history as well");
});

test("a stop that carries a request, its speaker going on, stops at once and has its request read again", async (t) => {
  const { runtime, chat, events } = await spokenOver(t, say("Steve", "Ayla stop that, get 4 wood"), [say("Steve", "please be quick", false)], [{ ...WOOD, route: "stop", type: "request" }, { ...WOOD, say: "Right away." }]);
  await until(() => taken(events).length === 1);
  assert.equal(runtime.said[0], "Right away.");
  assert.match(chat.requests[1]?.[1]?.content ?? "", /"Ayla stop that, get 4 wood please be quick"/u);
});

test("a line read again counts once in the talk, and its speaker is no member for having said it", async (t) => {
  const { agent, events } = await spokenOver(t, say("Steve", "Ayla, get 4 wood"), [say("Steve", "please be quick", false)], [WOOD, { ...WOOD, say: "Right away." }], talkOptions({ otherAgents: others("Theo") }));
  await until(() => taken(events).length === 1);
  const { state } = agent as unknown as { state: { memberBeforeLine: Map<string, boolean> } };
  assert.equal(state.memberBeforeLine.get("steve"), false);
});

test("a line read again is not put off a second time: its order is taken while the speaker keeps talking", async (t) => {
  const { runtime, chat, events } = await spokenOver(t, say("Steve", "Ayla, get 4 wood"), [say("Steve", "please be quick", false)], [WOOD]);
  const release = chat.hold();
  chat.reply({ ...WOOD, say: "Right away." }, { ...toAyla, say: "Yes." });
  await until(() => chat.requests.length === 2);
  runtime.inbox.push(say("Steve", "it is getting late", false));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.includes("Yes."));
  assert.deepEqual([taken(events), runtime.said[0]], [["collect 4 oak_log"], "Right away."]);
});

test("an answer to one of her requests in a line that is read again counts once: her other request stays open", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 1, y: 64, z: 0 } }] };
  const logs: string[] = [];
  const { agent, chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Theo"), log: (line) => logs.push(line) });
  const { relations } = agent as unknown as { relations: AgentRelations };
  const open = () => relations.book.get("Steve")?.requests.map((request) => request.what) ?? [];
  await until(() => logs.some((line) => line.includes("remembers 0 relation(s)")));
  relations.asked(["Steve"], "2 iron_ingot", null, runtime.snapshot);
  relations.asked(["Steve"], "4 coal", null, runtime.snapshot);
  await until(() => open().length === 2);
  const release = chat.hold();
  const refusing = { ...WOOD, my_request: { n: 1, answer: "refused" } };
  chat.reply(refusing, { ...refusing, say: "Right away." });
  runtime.inbox.push(say("Steve", "Ayla, no iron from me; get 4 wood"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Steve", "please be quick", false));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => taken(events).length === 1);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /"Ayla, no iron from me; get 4 wood please be quick"/u);
  assert.equal(relations.book.get("Steve")?.ledger.filter((row) => row.kind === "request_refused").length, 1);
  assert.deepEqual(open(), ["4 coal"]);
});

test("an order followed by a stop word is not read again", async (t) => {
  const { runtime, chat, events } = await spokenOver(t, say("Steve", "Ayla, get 4 wood"), [say("Steve", "Ayla stop")], [WOOD, { ...toAyla, say: "Stopped.", route: "stop", request: "" }], { otherAgents: others("Theo"), stopWords: ["stop"] });
  await until(() => runtime.said.length === 1);
  assert.deepEqual([runtime.said, taken(events), chat.requests.length], [["Stopped."], [], 2]);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /naming you from far away: "Ayla stop"/u);
});

test("the model server away: a line whose speaker goes on is asked again with the newer one", async (t) => {
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime);
  const release = chat.hold();
  chat.unavailable(1).reply({ ...WOOD, say: "Right away." });
  runtime.inbox.push(say("Steve", "Ayla, get 4 wood"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Steve", "please be quick", false));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => taken(events).length === 1);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /"Ayla, get 4 wood please be quick"/u);
});

test("in a talk, another member's line drops no reply to a line that named her, but still drops one to a line for all", async (t) => {
  const group = async (first: Line) => {
    const runtime = new FakeRuntime();
    const { agent, chat } = journaledAgent(t, runtime, {}, talkOptions());
    chat.reply({ ...toAyla, say: "Hi." });
    await agent.handle(say("Steve", "Ayla, hello"));
    const release = chat.hold();
    chat.reply({ ...toAyla, say: "Bread." }, { ...toAyla, say: "Hello, Vex." });
    runtime.inbox.push(first);
    await until(() => chat.requests.length === 2);
    runtime.inbox.push(say("Vex", "Ayla, hello"));
    await until(() => runtime.inbox.length === 0);
    // Vex is in the talk before the reply is ready, as when it was named earlier.
    agent["talks"]?.heard("Vex", "Ayla, hello", ["Ayla"], "chat", true, () => false);
    release();
    await until(() => runtime.said.includes("Hello, Vex."));
    return runtime.said;
  };
  assert.deepEqual(await group(say("Steve", "Ayla, what do you carry?")), ["Hi.", "Bread.", "Hello, Vex."]);
  assert.deepEqual(await group(say("Steve", "what do you all carry?", false)), ["Hi.", "Hello, Vex."]);
});
