// What a player says to someone else gives no leave (plan 2026-12-23-collab-s2a-chests-a3 Task 35): which lines' "lent"
// is applied, by the names in the line. A "stop" only takes back, and "lend", "help" and "vote" are the bot's own answers.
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
  test(`${JSON.stringify(line)} names another and not her: no "lent" yes, no or count is taken, its stop and the bot's own answers are`, () => {
    for (const [fields, taken] of [
      [answered, { lend: "yes", help: "yes", vote: "yes" }],
      [{ lend: "no", lent: "no", help: "no", vote: "no" }, { lend: "no", help: "no", vote: "no" }],
      [{ lend: { bread: 2 }, lent: { bread: 2 } }, { lend: "yes", lendCounts: [{ item: "bread", count: 2 }] }],
    ] as const) {
      assert.deepEqual(counted(heard(line), fields), { ...taken, saidToAnother: true }, JSON.stringify(fields));
    }
    assert.deepEqual(counted(heard(line), { lend: "stop", lent: "stop" }), { lend: "stop", lent: "stop", saidToAnother: true });
  });
}

test("of a line said to another an unreadable \"lent\" count is not sent back, an unreadable \"lend\" count is", () => {
  assert.doesNotThrow(() => new LeaveCountHold().check(heard("Steve, take a few"), reply({ lent: { bread: "a few" } })));
  assert.throws(() => new LeaveCountHold().check(heard("Steve, take a few"), reply({ lend: { bread: "a few" } })), /"lend" gives no whole number of bread/u);
  assert.throws(() => new LeaveCountHold().check(heard("take a few"), reply({ lent: { bread: "a few" } })), /no whole number of bread/u);
});
