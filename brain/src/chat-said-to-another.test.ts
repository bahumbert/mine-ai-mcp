// What a player says to someone else gives no leave and no answer (plan 2026-12-23-collab-s2a-chests-a3 Task 35): which
// lines' "lend", "lent", "help" and "vote" are read, by the names in the line. A "stop" only takes back.
import assert from "node:assert/strict";
import test from "node:test";
import { answerFields, chatReplySchema, countedAnswers } from "./chat-reply.ts";
import { LeaveCountHold } from "./chat-reply-checks.ts";
import type { ChatInput } from "./mind.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

const persona = testPersona();
const self = persona.username;
const bread = [{ item: "bread", count: 3 }];
const need = { from: "Theo", list: bread, work: "mining" as const, theirs: "neutral" as const, mine: "neutral" as const, held: 0 };
const vote = { id: 1, kind: "join" as const, asker: "Theo", candidate: "Steve", size: 3 };

/** `message` from Theo with every answer field's question shown: both chest asks, an open leave of each side, a need and a vote. */
function heard(message: string, channel: "chat" | "whisper" = "chat"): ChatInput {
  const runtime = new FakeRuntime();
  return {
    persona,
    message: { username: "Theo", channel, message, addressed: false },
    snapshot: { ...runtime.snapshot, players: [{ username: "Theo", position: null }, { username: "Steve", position: null }] },
    history: [],
    chest: { asked: { list: bread, held: bread }, lentOpen: { list: bread }, iAsked: { list: bread }, lentToMe: { list: bread } },
    need,
    vote,
  } as unknown as ChatInput;
}

const reply = (fields: object) => chatReplySchema.parse({ route: "talk", ...fields });
const answered = { lend: "yes", lent: "yes", help: "yes", vote: "yes" };
/** What is applied of a reply's answers to `input`'s line. */
const counted = (input: ChatInput, fields: object) => countedAnswers(answerFields(input, reply(fields)));

const TAKEN = [
  { line: "yes", why: "names nobody" },
  { line: "just two", why: "names nobody" },
  { line: `yes ${self}, take it`, why: "names her" },
  { line: `two for you ${self}, none for Steve`, why: "names her and another" },
  { line: "yes, Theo says so", why: "names only its speaker" },
  { line: "Steve showed me your house, take it", why: "a whisper is to her", channel: "whisper" as const },
];

for (const { line, why, channel } of TAKEN) {
  test(`${JSON.stringify(line)} ${why}: its answers are taken`, () => {
    assert.deepEqual(counted(heard(line, channel), answered), answered);
  });
}

for (const line of ["Steve, I'll give you two", `yes Steve, that is for you, not for ${self}ina`]) {
  test(`${JSON.stringify(line)} names another and not her: no yes, no, count or vote is taken, a stop is`, () => {
    for (const fields of [answered, { lend: "no", lent: "no", help: "no", vote: "no" }, { lend: { bread: 2 }, lent: { bread: 2 } }]) {
      assert.deepEqual(counted(heard(line), fields), { saidToAnother: true }, JSON.stringify(fields));
    }
    assert.deepEqual(counted(heard(line), { lend: "stop", lent: "stop" }), { lend: "stop", lent: "stop", saidToAnother: true });
  });
}

test("an unreadable count of a line said to another is not sent back: nothing of it is read", () => {
  assert.doesNotThrow(() => new LeaveCountHold().check(heard("Steve, take a few"), reply({ lent: { bread: "a few" } })));
  assert.doesNotThrow(() => new LeaveCountHold().check(heard("Steve, take a few"), reply({ lend: { bread: "a few" } })));
  assert.throws(() => new LeaveCountHold().check(heard("take a few"), reply({ lent: { bread: "a few" } })), /no whole number of bread/u);
});
