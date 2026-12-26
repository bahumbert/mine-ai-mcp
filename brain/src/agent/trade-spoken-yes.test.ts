// Tests of a line that answers a waiting offer in words only (ticket #27, live t27w: Theo said "I am ready" 8 times and the offer ran out).
import assert from "node:assert/strict";
import test from "node:test";
import { TradeBoard } from "../relations/board.ts";
import { agentFor, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { heldTrade, tradingRuntime } from "./trade-fixtures.test.ts";

const OFFER_ID = "Theo-Ayla-1";
const FAIR = { hand_over: "easy to bake", receive: "useful", verdict: "fair" };
const READY = { say: "I am ready when you are, Theo.", route: "talk", request: "" };

/** Ayla (10 bread) with Theo, another bot, beside her; his offer of 2 iron for `count` bread waits on the board. */
function offered(t: Parameters<typeof agentFor>[0], count = 5) {
  const runtime = tradingRuntime();
  const logs: string[] = [];
  const answers: string[] = [];
  const board = new TradeBoard();
  board.join("Theo", { offerAccepted: async () => void answers.push("accepted"), offerDeclined: async () => void answers.push("declined"), partnerEnded: async () => undefined, cannotReach: async () => undefined, waitsAt: async () => undefined, onItsWay: async () => undefined, receivedFor: () => [], askAnswered: async () => undefined, ownChest: async () => null, leftInChest: async () => undefined });
  board.post({ id: OFFER_ID, proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 2 }], get: [{ item: "bread", count }], first: "me", postedAt: 1 });
  const built = agentFor(t, runtime, {}, talkOptions({ log: (line) => logs.push(line), otherAgents: others("Theo"), tradeBoard: board, random: () => 1 }));
  return { runtime, logs, board, answers, ...built };
}

test("a yes in words alone to a waiting offer is its accept, on the offer's terms", async (t) => {
  const { agent, chat, runtime, answers } = offered(t);
  chat.reply(READY, { answer: "yes" }, FAIR);
  await agent.handle(say("Theo", "Ayla, are you ready?"));
  const trade = heldTrade(agent);
  assert.deepEqual([trade?.id, trade?.state, trade?.give, trade?.get], [OFFER_ID, "agreed", [{ item: "bread", count: 5 }], [{ item: "iron_ingot", count: 2 }]]);
  assert.deepEqual(answers, ["accepted"]);
  assert.deepEqual(runtime.said, [`${READY.say} (I am at 0 64 0)`], "the line's words are not changed: a trade line to a bot ends with her place");
  const asked = JSON.stringify(chat.requests[1]);
  assert.match(asked, /you give 5 bread, you get 2 iron_ingot/u);
  assert.match(asked, /Theo said: .*Ayla, are you ready\?.*Your line: .*I am ready when you are, Theo\./u);
});

test("a no in words alone declines the offer", async (t) => {
  const { agent, chat, board, answers } = offered(t);
  chat.reply({ ...READY, say: "No, I keep my bread." }, { answer: "no" });
  await agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.equal(heldTrade(agent), undefined);
  assert.equal(board.offerFrom("Theo", "Ayla"), undefined);
  assert.deepEqual(answers, ["declined"]);
});

test("a line about something else, or that wants other terms, leaves the offer waiting", async (t) => {
  for (const answer of ["none", "other terms"]) {
    const { agent, chat, board, answers, runtime } = offered(t);
    chat.reply({ ...READY, say: "Nice weather." }, { answer });
    await agent.handle(say("Theo", "Ayla, are you ready?"));
    assert.equal(board.offerFrom("Theo", "Ayla")?.id, OFFER_ID);
    assert.deepEqual(answers, []);
    assert.deepEqual(runtime.said, ["Nice weather."]);
  }
});

test("a yes to a bad swap still goes back to the character, whose no stands", async (t) => {
  const { agent, chat, answers, runtime } = offered(t);
  chat.reply(READY, { answer: "yes" }, { ...FAIR, verdict: "bad" }, { say: "No, too much bread.", route: "talk", trade: { action: "decline" } });
  await agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.deepEqual(answers, ["declined"]);
  assert.deepEqual(runtime.said, ["No, too much bread."]);
});

test("a yes to a swap she cannot pay is no promise: it goes back with what she lacks", async (t) => {
  const { agent, chat, answers, runtime } = offered(t, 20);
  chat.reply(READY, { answer: "yes" }, { say: "I have only 10 bread.", route: "talk" });
  await agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.match(JSON.stringify(chat.requests[2]), /you carry 10 bread/u);
  assert.deepEqual(runtime.said, ["I have only 10 bread."]);
  assert.deepEqual(answers, []);
});

test("the line is not read again when it carries its answer, says nothing, or no offer waits", async (t) => {
  const withAnswer = offered(t);
  withAnswer.chat.reply({ ...READY, trade: { action: "decline" } });
  await withAnswer.agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.equal(withAnswer.chat.requests.length, 1);
  const silent = offered(t);
  silent.chat.reply({ ...READY, say: "" });
  await silent.agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.equal(silent.chat.requests.length, 1);
  const none = offered(t);
  none.board.decline(OFFER_ID, "Ayla", "declined");
  none.chat.reply(READY);
  await none.agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.equal(none.chat.requests.length, 1);
});

test("a reading that fails leaves the line said and the offer waiting", async (t) => {
  const { agent, chat, board, logs, runtime } = offered(t);
  chat.reply(READY, { answer: "maybe" }, { answer: "maybe" }, { answer: "maybe" });
  await agent.handle(say("Theo", "Ayla, are you ready?"));
  assert.deepEqual(runtime.said, [READY.say]);
  assert.equal(board.offerFrom("Theo", "Ayla")?.id, OFFER_ID);
  assert.ok(logs.some((line) => line.includes("could not read whether my line answers Theo's offer")), logs.join("\n"));
});
