// The second look's outcome in the journal (spec 2026-12-27-fix-family-chat): a chat row says whether the answer was
// rewritten, held back or not checked; an answer the check passed has no such key. Through the agent, over the real
// chat tier with scripted models (the check's replies are queued like the answers').
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import { FakeRuntime, until } from "../testing.ts";
import { journaledAgent, say, steveAt } from "./agent-fixtures.test.ts";

const TALK = { spoken_to: ["Ayla"], asks: "", language: "English", say: "No, I do not.", route: "talk", request: "" };
const UNFIT = { ...TALK, say: "You are ugly." };
const FIT_CHECK = { job_unfit: false, say_unfit: false, why: "" };
const UNFIT_CHECK = { job_unfit: false, say_unfit: true, why: "an insult" };

/** The journal's one chat row for a line Steve says to Ayla, with the chat and check replies queued before it. */
async function chatRow(t: { after(fn: () => Promise<void>): void }, chatReplies: readonly object[], checkReplies: readonly (string | object)[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const { chat, events } = journaledAgent(t, runtime);
  chat.reply(...chatReplies);
  chat.checkReply(...checkReplies);
  runtime.inbox.push(say("Steve", "Ayla, dig a hole?"));
  await until(() => events.some((event) => event.kind === "chat"));
  const row = events.find((event): event is Extract<BrainEvent, { kind: "chat" }> => event.kind === "chat");
  assert.ok(row !== undefined);
  return row;
}

for (const [what, chatReplies, checkReplies, say, secondLook] of [
  ["a chat row whose answer the check passed has no second-look key", [TALK], [FIT_CHECK], "No, I do not.", undefined],
  ["a chat row whose answer was written again after the check found it unfit says rewritten", [UNFIT, TALK], [UNFIT_CHECK, FIT_CHECK], "No, I do not.", "rewritten"],
  ["a chat row whose answer stayed unfit is held back: nothing said, the key says held", [UNFIT, UNFIT], [UNFIT_CHECK, UNFIT_CHECK], "", "held"],
  ["a chat row whose check could not be read says unchecked, and the answer is sent", [TALK], ["not json", "not json", "not json"], "No, I do not.", "unchecked"],
] as const) {
  test(what, async (t) => {
    const row = await chatRow(t, chatReplies, checkReplies);
    assert.equal(row.say, say);
    if (secondLook === undefined) assert.equal(Object.hasOwn(row, "secondLook"), false);
    else assert.equal(row.secondLook, secondLook);
  });
}
