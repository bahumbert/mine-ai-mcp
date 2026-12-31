// A plain goodbye between two of our bots ends their talk without an answer (goodbye.ts). The note is written by the bot
// that said the goodbye (its own reply, `noteLineSaid`); the receiving side is set up by writing that note directly, the
// way the sender's reply writes it.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationController } from "../conversation/controller.ts";
import { ConversationBudget } from "../conversation/controller.ts";
import { TradeBoard } from "../relations/board.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import { agentFor, restingAgent, say, talkOptions, toAyla } from "./agent-fixtures.test.ts";
import type { ChatRoutingHost } from "./chat-routing.ts";
import { goodbyeText, noteLineSaid } from "./goodbye.ts";

const talksOf = (agent: unknown) => (agent as { talks: ConversationController }).talks;
const relationsOf = (agent: unknown) => (agent as { relations: { asked(names: string[], what: string, whisperTo: null, snapshot: unknown): void; book: { get(name: string): { requests: unknown[] } | null } } }).relations;

const TRADE_INTENT_FOR_TEST = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };

/**
 * A talk of Ayla with Vex, opened by an answered line of Vex's; the budget the tests hold, with the talk noted. `reach` puts
 * Vex 5 blocks off, `bread` gives Ayla that much bread, `extra` adds options (a trade board).
 */
async function talkWithVex(t: Parameters<typeof agentFor>[0], options: { reach?: boolean; bread?: number; extra?: Parameters<typeof talkOptions>[0] } = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    ...(options.reach === true && { players: [{ username: "Vex", position: { x: 5, y: 64, z: 0 } }] }),
    ...(options.bread !== undefined && { inventory: [{ name: "bread", count: options.bread }] }),
  };
  const budget = new ConversationBudget(2);
  const events: string[] = [];
  const settings = { ...testPersona().settings, chatBurstMs: 60_000 };
  const { agent, chat } = agentFor(t, runtime, { settings }, talkOptions({ conversations: { budget, modelFree: () => true }, log: (line: string) => events.push(line), ...options.extra }));
  chat.reply({ ...toAyla, say: "Hi, Vex." });
  await agent.handle(say("Vex", "Ayla, hi"));
  return { runtime, budget, agent, chat, events };
}

test("a goodbye from a bot in a two-member talk ends it unanswered, and the log says so", async (t) => {
  const { runtime, budget, agent, chat, events } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ gist: "Talk with Vex ended." });
  const before = chat.requests.length;
  const said = runtime.said.length;
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.equal(chat.requests.length, before + 1, "only the gist of the ended talk is asked: no reply");
  assert.equal(runtime.said.length, said, "no line said");
  assert.equal(agent.conversation, null);
  assert.ok(events.includes("conversation: Vex said goodbye: no answer"));
});

test("a goodbye with more words than the noted one is answered", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ ...toAyla, say: "Yes, bread?" });
  await agent.handle(say("Vex", "Bye, Ayla! Also, got bread?"));
  assert.deepEqual(runtime.said, ["Hi, Vex.", "Yes, bread?"]);
  assert.ok(agent.conversation !== null, "the talk goes on");
});

test("the place words of a goodbye are set aside before it is compared with the noted one", async (t) => {
  const { budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ gist: "Talk with Vex ended." });
  await agent.handle(say("Vex", "Bye, Ayla! (I am at 5 64 0)"));
  assert.equal(agent.conversation, null, "the goodbye with its place is the noted one: the talk ends unanswered");
});

test("a bot that opens the talk again clears the goodbye noted before: its line is answered", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  budget.noteOpening("Vex", ["Ayla"]);
  chat.reply({ ...toAyla, say: "Hello again, Vex." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.deepEqual(runtime.said, ["Hi, Vex.", "Hello again, Vex."], "the opening forgot the note: her line is answered");
  assert.ok(agent.conversation !== null, "the talk goes on");
});

test("a later reply of the same bot forgets the goodbye it noted: its goodbye is answered", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  // Vex's own later reply to Ayla forgets its note on its host (noteLineSaid, key Vex->Ayla); Ayla's replies do not touch it.
  budget.forgetGoodbye("Vex", "Ayla");
  chat.reply({ ...toAyla, say: "Bye then." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.deepEqual(runtime.said, ["Hi, Vex.", "Bye then."], "the later line of Vex forgot the note: its goodbye is answered");
  assert.ok(agent.conversation !== null, "the talk goes on");
});

// A bot's own later line to the same bot forgets the goodbye it noted (noteLineSaid's forgetGoodbye): the note Ayla->Vex
// that Vex's side reads must be gone, so Vex's same goodbye text is answered there.
test("a bot's later non-goodbye line to the same bot drops the goodbye it noted before", async (t) => {
  // Ayla's bare goodbye to Vex is noted (written directly: the talk it closes cannot take a second line of hers).
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Ayla", "Vex", goodbyeText("Bye, Vex!"));
  chat.reply({ ...toAyla, say: "Wait, one more." });
  await agent.handle(say("Vex", "Ayla, one more thing"));
  assert.equal(runtime.said.at(-1), "Wait, one more.", `said: ${runtime.said.join(" | ")}`);
  assert.equal(budget.takeGoodbye("Ayla", "Vex", goodbyeText("Bye, Vex!")), false, "Ayla's later line forgot the note her goodbye made");
});

test("a goodbye in a talk of three is answered", async (t) => {
  const runtime = new FakeRuntime();
  const budget = new ConversationBudget(2);
  const settings = { ...testPersona().settings, chatBurstMs: 60_000 };
  const { agent, chat } = agentFor(t, runtime, { settings }, talkOptions({ conversations: { budget, modelFree: () => true } }));
  chat.reply({ ...toAyla, say: "Hello you two." });
  await agent.handle(say("Vex", "Ayla and Bruno, hello"));
  assert.deepEqual(agent.conversation?.members, ["Ayla", "Vex", "Bruno"]);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ ...toAyla, say: "Bye, Vex." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.deepEqual(runtime.said, ["Hello you two.", "Bye, Vex."], "a third member is in the talk: the goodbye is answered");
});

test("a goodbye its sender noted nothing for is answered", async (t) => {
  const { runtime, agent, chat } = await talkWithVex(t);
  chat.reply({ ...toAyla, say: "Bye, Steve." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.deepEqual(runtime.said, ["Hi, Vex.", "Bye, Steve."]);
});

// What the bot's own reply notes for its addressee: only a bare close of a talk between the two of them.
const SENDER_REPLIES = [
  { name: "a bare close is noted", say: "Bye, Vex!", close: true, gist: "Said bye to Vex.", noted: true },
  { name: "a reply that does not close the talk is not noted", say: "Bye, Vex!", noted: false },
  { name: "a close that asks the other bot something is not noted", say: "Bye, Vex! Bring bread?", close: true, asks_of: ["Vex"], gist: "Said bye.", noted: false },
  { name: "a close that proposes a trade is not noted", say: "Bye, Vex! 10 bread for 3 iron?", close: true, trade: { action: "propose" as const, give: [{ item: "bread", count: 10 }], get: [{ item: "iron_ingot", count: 3 }], first: "me" as const }, gist: "Offered bread.", noted: false },
];
for (const row of SENDER_REPLIES) {
  test(`a sender's reply: ${row.name}`, async (t) => {
    const { runtime, budget, agent, chat } = await talkWithVex(t, { reach: true, bread: 10 });
    const { say: text, noted, gist, ...fields } = row;
    if (gist === undefined) chat.reply({ ...toAyla, ...fields, say: text });
    else chat.reply({ ...toAyla, ...fields, say: text }, { gist });
    await agent.handle(say("Vex", "Ayla, bye"));
    assert.ok(runtime.said.at(-1)?.startsWith(text), `said: ${runtime.said.at(-1)}`);
    assert.equal(budget.takeGoodbye("Ayla", "Vex", goodbyeText(text)), noted, "noted for its addressee");
  });
}

// A village move or a word on living on the land is something the other bot reads: its line is never skipped as a goodbye.
for (const carried of [{ village: { action: "propose" as const } }, { join: "yes" as const }, {}]) {
  const field = Object.keys(carried)[0] ?? "nothing else";
  test(`a close that carries ${field} is noted only when it carries nothing else`, async (t) => {
    const { budget, agent } = await talkWithVex(t);
    noteLineSaid(agent as unknown as ChatRoutingHost, { say: "Bye, Vex!", close: true, ...carried }, "Vex", talksOf(agent).current!.id);
    assert.equal(budget.takeGoodbye("Ayla", "Vex", goodbyeText("Bye, Vex!")), field === "nothing else");
  });
}

test("a goodbye while Ayla holds a trade ask to Vex keeps her goodbye from ending the talk unanswered", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  talksOf(agent).carryIntent("Vex", TRADE_INTENT_FOR_TEST);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ ...toAyla, say: "Still want the iron?" });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.equal(runtime.said.length, 2, "her line is answered");
  assert.match(runtime.said[1] ?? "", /^Still want the iron\?/u);
});

test("a goodbye after a trade ask that is over ends the talk unanswered", async (t) => {
  const { budget, agent, chat, events } = await talkWithVex(t);
  talksOf(agent).carryIntent("Vex", TRADE_INTENT_FOR_TEST);
  talksOf(agent).releaseIntent();
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ gist: "Talk with Vex ended." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.ok(events.includes("conversation: Vex said goodbye: no answer"));
  assert.equal(agent.conversation, null);
});

test("after a skipped goodbye, the bot's next opening is answered in a new talk", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ gist: "Talk with Vex ended." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  await until(() => agent.conversation === null);
  await talksOf(agent).finished();
  budget.noteOpening("Vex", ["Ayla"]);
  chat.reply({ ...toAyla, say: "Yes, Vex?" });
  await agent.handle(say("Vex", "Ayla, one more thing"));
  assert.equal(runtime.said.at(-1), "Yes, Vex?");
  assert.ok(agent.conversation !== null, "the new talk goes on");
});

// A board offer between the two of them holds the talk open: the goodbye is answered (either proposer).
for (const [proposer, partner] of [["Vex", "Ayla"], ["Ayla", "Vex"]] as const) {
  test(`a goodbye with an offer on the board from ${proposer} to ${partner} is answered`, async (t) => {
    const board = new TradeBoard();
    const { runtime, budget, agent, chat } = await talkWithVex(t, { extra: { tradeBoard: board } });
    board.post({ id: `${proposer}-${partner}-1`, proposer, partner, give: [{ item: "bread", count: 10 }], get: [{ item: "iron_ingot", count: 3 }], first: "me", postedAt: 1, place: { x: 5, y: 64, z: 0 } });
    budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
    chat.reply({ ...toAyla, say: "Still on the offer?" });
    await agent.handle(say("Vex", "Bye, Ayla!"));
    assert.equal(runtime.said.at(-1), "Still on the offer?");
  });
}

test("a goodbye while Ayla has a request open to Vex is answered", async (t) => {
  const { runtime, budget, agent, chat } = await talkWithVex(t, { reach: true });
  const relations = relationsOf(agent);
  relations.asked(["Vex"], "bread", null, runtime.snapshot);
  await until(() => (relations.book.get("Vex")?.requests.length ?? 0) > 0);
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ ...toAyla, say: "Still after the bread?" });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.equal(runtime.said.at(-1), "Still after the bread?");
});

test("a goodbye while Vex has an order on Ayla's stack is answered", async () => {
  const runtime = new FakeRuntime();
  const budget = new ConversationBudget(2);
  const { agent, chat } = restingAgent(runtime, 5, {}, talkOptions({ conversations: { budget, modelFree: () => true } }));
  chat.reply({ ...toAyla, say: "Hi, Vex." });
  await agent.handle(say("Vex", "Ayla, hi"));
  chat.reply({ ...toAyla, route: "act", request: "give Vex 1 bread", say: "On it." });
  await agent.handle(say("Vex", "Ayla, give me 1 bread"));
  budget.noteGoodbye("Vex", "Ayla", goodbyeText("Bye, Ayla!"));
  chat.reply({ ...toAyla, say: "Your bread is on its way." });
  await agent.handle(say("Vex", "Bye, Ayla!"));
  assert.equal(runtime.said.at(-1), "Your bread is on its way.");
});
