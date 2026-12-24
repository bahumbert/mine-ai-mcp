// Tests of the per-requester open-order cap and of the open orders told to the chat tier.
import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import { INSTANT_TYPING } from "../body.ts";
import type { Handoff } from "../relations/handoff.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import { agentFor, others, say, talk } from "./agent-fixtures.test.ts";

/** An agent that is not running (no work loop): the orders it takes stay on its stack, so a test counts them. */
function agentAtRest(runtime: FakeRuntime, openOrdersPerRequester = 2, obeyRandom: () => number = () => 0) {
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const tiers = scriptedMind();
  const base = testPersona().settings;
  // No trusted list (testPersona trusts everyone): a requester who is not the authority is charged for an order (its cost).
  const persona = testPersona({ settings: { ...base, chat: { ...base.chat, openOrdersPerRequester }, safety: { ...base.safety, trusted: [] } } });
  const agent = new Agent({ persona, runtime, mind: tiers.mind, otherAgents: others(), log: (line) => logs.push(line), typing: INSTANT_TYPING, pollMs: 5, obeyRandom, journal: (event) => events.push(event) });
  const inside = agent as unknown as { openOrdersOf(name: string): number; takeHandoff(h: Handoff): void };
  return { agent, events, logs, openOrdersOf: (name: string) => inside.openOrdersOf(name), takeHandoff: (h: Handoff) => inside.takeHandoff(h), ...tiers };
}

/** The agent holds two of Steve's requests (one taken, one queued behind it). */
async function holdingTwoOf(steve: ReturnType<typeof agentAtRest>) {
  steve.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" }, { say: "After that.", route: "later", request: "collect 5 sand" });
  await steve.agent.handle(say("Steve", "get me 16 logs"));
  await steve.agent.handle(say("Steve", "then 5 sand"));
}

test("a requester at the cap gets no new order, and the refusal is journaled", async () => {
  const runtime = new FakeRuntime();
  const bot = agentAtRest(runtime);
  await holdingTwoOf(bot);
  assert.equal(bot.openOrdersOf("Steve"), 2);
  // At the cap the first act reply is sent back; the model repeats it, so the agent refuses the order.
  const again = { say: "Sure!", route: "act", request: "collect 3 dirt", starts_now: true };
  bot.chat.reply(again, again);
  await bot.agent.handle(say("Steve", "and 3 dirt"));
  assert.equal(bot.chat.requests.length, 4, "two calls for the line: the act reply and its send-back");
  assert.equal(bot.openOrdersOf("Steve"), 2, "no third order");
  assert.deepEqual(bot.events.filter((event) => event.kind === "order_refused"), [{ kind: "order_refused", speaker: "Steve", text: "collect 3 dirt", reason: "open_orders", open: 2, max: 2 }]);
  assert.ok(bot.logs.includes("not taken: Steve already holds 2 requests (max 2)"), bot.logs.join("\n"));
  assert.equal(bot.chat.requests.at(-1)?.[1]?.content.includes("A new request from them cannot be taken on"), true, "the chat tier was told");
});

test("another player's order is taken while one requester is at the cap", async () => {
  const bot = agentAtRest(new FakeRuntime());
  await holdingTwoOf(bot);
  bot.chat.reply({ say: "Sure, Ann!", route: "act", request: "collect 3 dirt for Ann" });
  await bot.agent.handle(say("Ann", "3 dirt please"));
  assert.equal(bot.openOrdersOf("Ann"), 1);
  assert.equal(bot.openOrdersOf("Steve"), 2);
  assert.deepEqual(bot.events.filter((event) => event.kind === "order_refused"), []);
});

test("a stop with a request frees the cap first", async () => {
  const bot = agentAtRest(new FakeRuntime());
  await holdingTwoOf(bot);
  bot.chat.reply({ say: "Stopping, then dirt.", route: "stop", request: "collect 3 dirt" });
  await bot.agent.handle(say("Steve", "stop all that, 3 dirt instead"));
  assert.equal(bot.openOrdersOf("Steve"), 1, "the old orders ended, the new one is taken");
  assert.deepEqual(bot.events.filter((event) => event.kind === "order_refused"), []);
});

test("hand-offs never count toward a requester's cap", async () => {
  const bot = agentAtRest(new FakeRuntime(), 1);
  bot.takeHandoff({ kind: "give", tradeId: "t1", partner: "Steve", items: [{ item: "bread", count: 5 }] });
  assert.equal(bot.openOrdersOf("Steve"), 0, "a hand-off for Steve is no request of Steve's");
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs"));
  assert.equal(bot.openOrdersOf("Steve"), 1);
  assert.deepEqual(bot.events.filter((event) => event.kind === "order_refused"), []);
});

test("the chat tier is told the speaker's open orders", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" }, talk("Still on it."));
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await agent.handle(say("Steve", "get me 16 logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Steve", "Ayla, how is it going?"));
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /You hold/u, "no request held yet");
  assert.match(chat.requests[1]?.[1]?.content ?? "", /You hold 1 of Steve's requests \(the most you take from one player is 3\)\./u);
});

/** The score change of each order-follow cost journaled for `partner`, in order (a cost is a score row of its partner). */
function costsOf(bot: ReturnType<typeof agentAtRest>, partner: string): number[] {
  return bot.events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "order_followed" && event.partner === partner ? [event.delta] : []));
}

test("the same words again on the stack cost nothing", async () => {
  const bot = agentAtRest(new FakeRuntime());
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs"));
  await until(() => costsOf(bot, "Steve").length === 1);
  bot.chat.reply({ say: "Still on it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs again"));
  // Ann's order is handled after the repeat. The book keeps each partner's writes in order, not across partners: her
  // cost is a delay that makes a wrong charge of the repeat show as a -1 row, not a guarantee that Steve's write landed.
  bot.chat.reply({ say: "Sure, Ann!", route: "act", request: "collect 3 dirt for Ann" });
  await bot.agent.handle(say("Ann", "3 dirt please"));
  await until(() => costsOf(bot, "Ann").length === 1);
  assert.deepEqual(costsOf(bot, "Steve"), [-2], "the repeat of the words cost nothing");
});

test("an order refused at the cap costs nothing", async () => {
  // Cap 1: the one order held is the cap, so the next order of Steve's is refused.
  const bot = agentAtRest(new FakeRuntime(), 1);
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs"));
  await until(() => costsOf(bot, "Steve").length === 1);
  const again = { say: "Sure!", route: "act", request: "collect 3 dirt", starts_now: true };
  bot.chat.reply(again, again);
  await bot.agent.handle(say("Steve", "and 3 dirt"));
  assert.equal(bot.events.filter((event) => event.kind === "order_refused").length, 1, "the cap refused it");
  // Ann's order is handled after the refused one. Her cost is a delay, not a guarantee that Steve's write landed: a wrong charge of the refused order shows as a -1 row.
  bot.chat.reply({ say: "Sure, Ann!", route: "act", request: "collect 3 dirt for Ann" });
  await bot.agent.handle(say("Ann", "3 dirt please"));
  await until(() => costsOf(bot, "Ann").length === 1);
  assert.deepEqual(costsOf(bot, "Steve"), [-2], "Steve's refused order cost him nothing");
});

test("an order the character does not feel like following costs nothing", async () => {
  // The roll is above the chance to obey a stranger at the default opinion (0): the line says it does not feel like it.
  const bot = agentAtRest(new FakeRuntime(), 2, () => 0.999);
  bot.chat.reply({ say: "No, not now.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs"));
  assert.equal(bot.openOrdersOf("Steve"), 0, "no order taken");
  assert.deepEqual(costsOf(bot, "Steve"), [], "a refused order cost Steve nothing");
});

test("a trusted speaker's order costs nothing and writes no row", async () => {
  // "Server" is the character's authority (testPersona): its orders are never charged.
  const bot = agentAtRest(new FakeRuntime());
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Server", "get me 16 logs"));
  assert.equal(bot.openOrdersOf("Server"), 1, "the order is taken");
  bot.chat.reply({ say: "Sure, Ann!", route: "act", request: "collect 3 dirt for Ann" });
  await bot.agent.handle(say("Ann", "3 dirt please"));
  await until(() => costsOf(bot, "Ann").length === 1);
  assert.deepEqual(bot.events.filter((event) => event.kind === "relation" && event.partner === "Server"), []);
});

test("an order charged and then stopped is not undone: the requester's next order is taken and charged", async () => {
  const bot = agentAtRest(new FakeRuntime());
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Steve", "get me 16 logs"));
  await until(() => costsOf(bot, "Steve").length === 1);
  bot.chat.reply({ say: "Stopping.", route: "stop", request: "" });
  await bot.agent.handle(say("Steve", "stop"));
  assert.equal(bot.openOrdersOf("Steve"), 0, "the order ended");
  bot.chat.reply({ say: "Then sand.", route: "act", request: "collect 5 sand" });
  await bot.agent.handle(say("Steve", "5 sand now"));
  await until(() => costsOf(bot, "Steve").length === 2);
  assert.equal(bot.openOrdersOf("Steve"), 1, "the next order is taken");
  assert.deepEqual(costsOf(bot, "Steve"), [-2, -1], "the stop refunds nothing; the repeat within the window halves the next cost");
});
