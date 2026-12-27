// Tests of a trade offer made in the line after a partner's goodbye: it is read (review 2026-12-24 level6-fixes S3-1).
import assert from "node:assert/strict";
import test from "node:test";
import { ConversationBudget, type ConversationController } from "../conversation/controller.ts";
import { TradeBoard } from "../relations/board.ts";
import { FakeRuntime } from "../testing.ts";
import { agentFor, noChanceTalkSettings, others, say, talkOptions } from "./agent-fixtures.test.ts";

/** Two bots 5 blocks apart on one board and one conversation budget, neither opening by chance. */
function pair(t: Parameters<typeof agentFor>[0]) {
  const board = new TradeBoard();
  const budget = new ConversationBudget(4);
  const run = (username: string, other: string, inventory: { name: string; count: number }[]) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, inventory, players: [{ username: other, position: { x: 5, y: 64, z: 0 } }] };
    const built = agentFor(t, runtime, { id: username.toLowerCase(), username, settings: noChanceTalkSettings() }, talkOptions({ tradeBoard: board, conversations: { budget, modelFree: () => true }, otherAgents: others(other), random: () => 1 }));
    return { ...built, runtime, talks: (built.agent as unknown as { talks: ConversationController }).talks };
  };
  return { board, ayla: run("Ayla", "Vex", [{ name: "bread", count: 10 }]), vex: run("Vex", "Ayla", [{ name: "iron_ingot", count: 5 }]) };
}

test("Vex's goodbye closed its talk: Ayla's trade offer in her next line is still read by Vex", async (t) => {
  const { board, ayla, vex } = pair(t);
  ayla.chat.reply({ open: true, to: ["Vex"], topic: "iron", length: "short", say: "Vex, have you got iron?" });
  // The opening asks for iron: its trade intent is carried with Vex, as a live trade opening carries it (it holds Ayla in the talk).
  const intent = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "bread", count: 10 }] };
  ayla.talks.carryIntent("Vex", intent);
  const facts = { snapshot: ayla.runtime.snapshot, activity: "idle", lately: [], lastFailed: null, intent };
  assert.equal(await ayla.talks.openSocial("Vex", { x: 5, y: 64, z: 0 }, facts, new AbortController().signal), true);
  vex.chat.reply({ spoken_to: ["Vex"], route: "talk", say: "Ayla, I carry 5. See you!", close: true }, { gist: "Ayla wants iron." });
  await vex.agent.handle(say("Ayla", "Vex, have you got iron?"));
  await vex.talks.finished();
  assert.equal(vex.agent.conversation, null, "Vex's talk is closed");
  ayla.chat.reply({ spoken_to: ["Ayla"], route: "talk", say: "Vex, 10 bread for 3 iron?", trade: { action: "propose", give: [{ item: "bread", count: 10 }], get: [{ item: "iron_ingot", count: 3 }], first: "me" } });
  await ayla.agent.handle(say("Vex", "Ayla, I carry 5. See you!"));
  assert.notEqual(board.offerFrom("Ayla", "Vex"), undefined, "the offer is on the board");
  const before = vex.chat.requests.length;
  vex.chat.reply({ spoken_to: ["Vex"], route: "talk", say: "Deal.", trade: { action: "accept", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 10 }], first: "them" } });
  await vex.agent.handle(say("Ayla", "Vex, 10 bread for 3 iron? (I am at 0 64 0)"));
  assert.equal(vex.chat.requests.length, before + 1, "Vex's model is asked about the offer");
  assert.match(vex.chat.requests.at(-1)?.[1]?.content ?? "", /10 bread/u, "the offer is shown in that call");
  assert.equal(board.offerFrom("Ayla", "Vex"), undefined, "Vex accepted it");
});

test("a yes to an ask to anyone on the board lets no line through: the pick reads it, not a talk", async (t) => {
  const { board, vex } = pair(t);
  vex.chat.reply({ spoken_to: ["Vex"], route: "talk", say: "Ayla, I carry 5. See you!", close: true }, { gist: "Ayla wants iron." });
  await vex.agent.handle(say("Ayla", "Vex, have you got iron?"));
  await vex.talks.finished();
  board.post({ id: "Ayla-Vex-1", proposer: "Ayla", partner: "Vex", give: [{ item: "bread", count: 10 }], get: [{ item: "iron_ingot", count: 3 }], first: "me", postedAt: 1, place: { x: 5, y: 64, z: 0 } });
  const before = vex.chat.requests.length;
  await vex.agent.handle(say("Ayla", "Vex, bye then."));
  assert.equal(vex.chat.requests.length, before);
});
