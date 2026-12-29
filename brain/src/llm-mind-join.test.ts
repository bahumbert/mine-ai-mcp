// The chat call of a line whose speaker is a player: what the prompt gains by kind, when "join" is read, and the room it
// takes in the chat budget.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { answersAsked, countedAnswers } from "./chat-reply.ts";
import { LlmMind } from "./llm-mind.ts";
import type { ChatInput, PlayerJoinInput } from "./mind.ts";
import { PROMPT_BUDGET, reservedTokens } from "./prompt-budget.ts";
import { chatWorst } from "./prompt-fixtures.ts";
import { ScriptedModel, testPersona } from "./testing-model.ts";
import { acceptHint, answerInstructions, playerJoinText } from "./village/prompts.ts";

const signal = new AbortController().signal;
const PLAYER = "N".repeat(16);
const room = PROMPT_BUDGET.chat - reservedTokens("chat");

function mindOver() {
  const chat = new ScriptedModel("chat");
  const calls: ModelCall[] = [];
  return { chat, calls, mind: new LlmMind({ chat, action: new ScriptedModel("action"), planner: new ScriptedModel("planner") }, (call) => calls.push(call)) };
}

const input = (player?: PlayerJoinInput, message = "Ayla, can I live near you?"): ChatInput => ({
  persona: testPersona(), message: { username: "Steve", channel: "chat", message, addressed: true }, history: [],
  snapshot: chatWorst().snapshot, activity: "idle", places: [], areas: [], ...(player !== undefined && { player }),
});

const shownAs = (kind: PlayerJoinInput["kind"], hint?: string): PlayerJoinInput => ({ kind, facts: `FACTS of ${kind}.`, ...(hint !== undefined && { hint }) });
const reply = { spoken_to: ["Ayla"], say: "ok", route: "talk", request: "", type: "question", join: "yes" };

/** The system and user prompts of one call, and the decision the reply gave. */
async function call(chatInput: ChatInput) {
  const { chat, mind } = mindOver();
  chat.reply(reply);
  const decision = await mind.chat(chatInput, signal);
  return { decision, system: chat.requests[0]?.[0]?.content ?? "", user: chat.requests[0]?.[1]?.content ?? "" };
}

for (const kind of ["ask", "vote", "answer"] as const) {
  test(`a "${kind}" line adds its facts, its hint, the "join" key before "say" and the field's bullet, nothing else, and its answer is read`, async () => {
    const plain = await call(input());
    const shown = await call(input(shownAs(kind, "HINT.")));
    assert.ok(shown.user.includes(`\n\nFACTS of ${kind}.\nHINT.\n\nNew message:`), shown.user);
    assert.equal(shown.user.replace(`\n\nFACTS of ${kind}.\nHINT.`, ""), plain.user);
    assert.ok(shown.system.includes(` "join": null, "say": "...",`));
    assert.equal(shown.system.replace(`${answerInstructions(["join"])}\n`, "").replace(` "join": null,`, ""), plain.system);
    assert.deepEqual([shown.decision.join, plain.decision.join], ["yes", undefined]);
  });
}

for (const kind of ["agreed", "refused", "deciding"] as const) {
  test(`a "${kind}" line states its fact and offers no "join"`, async () => {
    const plain = await call(input());
    const shown = await call(input(shownAs(kind)));
    assert.equal(shown.user.replace(`\n\nFACTS of ${kind}.`, ""), plain.user);
    assert.equal(shown.system, plain.system);
    assert.equal(shown.decision.join, undefined);
  });
}

test("the bullet names \"join\" only when it is asked, and every other list of fields reads as before", () => {
  assert.deepEqual(answersAsked(input(shownAs("ask"))), ["join"]);
  assert.deepEqual(answersAsked(input()), []);
  assert.equal(answerInstructions(["vote"]), `- "help", "vote", "lend" (before "say"): your answer to the line of the message that names it, also when "route" is "ignore" or "say" is "": "help" and "vote" "yes" or "no", "lend" "yes", "no" or "stop"; null gives no answer.`);
  assert.equal(answerInstructions(["join"]), `- "join" (before "say"): your answer to the line of the message that names it, also when "route" is "ignore" or "say" is "": "yes" or "no"; null gives no answer.`);
  assert.equal(answerInstructions(["lend", "join"]), `- "help", "vote", "lend", "join" (before "say"): your answer to the line of the message that names it, also when "route" is "ignore" or "say" is "": "help", "vote" and "join" "yes" or "no", "lend" "yes", "no", "stop" or numbers; null gives no answer.`);
});

test("a join of a line said to another is not counted, and a stop of the same reply still is", () => {
  assert.deepEqual(countedAnswers({ join: "yes" as const, saidToAnother: true as const }), { saidToAnother: true });
  assert.deepEqual(countedAnswers({ join: "yes" as const, lent: "stop" as const, saidToAnother: true as const }), { lent: "stop", saidToAnother: true });
  assert.deepEqual(countedAnswers({ join: "yes" as const }), { join: "yes" });
});

test("the worst player line (16 character name, vote, feeling hint) adds at most 600 characters and fits the chat room", async () => {
  const facts = playerJoinText("vote", PLAYER, null, 99);
  const player: PlayerJoinInput = { kind: "vote", facts, hint: acceptHint("dislike", PLAYER)! };
  const worst: ChatInput = { ...chatWorst(), message: { username: PLAYER, channel: "chat", message: "Ayla, can I live near you?", addressed: true } };
  const [plain, shown] = [await call(worst), await call({ ...worst, player })];
  const added = shown.system.length + shown.user.length - plain.system.length - plain.user.length;
  const { calls, chat, mind } = mindOver();
  chat.reply(reply);
  await mind.chat({ ...worst, player }, signal);
  const budget = calls[0]?.budget;
  const without = mindOver();
  without.chat.reply(reply);
  await without.mind.chat(worst, signal);
  console.log(`player join worst: ${added} characters added, ${budget?.estimated}/${room} tokens (${without.calls[0]?.budget?.estimated} without the player)`);
  assert.equal(budget?.overBudget, false);
  assert.ok((budget?.estimated ?? Number.POSITIVE_INFINITY) <= room, `${budget?.estimated} tokens against ${room}`);
  assert.ok(added <= 600, `${added} characters added`);
});
