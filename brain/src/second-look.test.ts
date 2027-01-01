// The second look (spec 2026-12-27-fix-family-chat): a real player's answer is read once more by the chat model before it
// goes out. Through `LlmMind.chat` over a scripted model, and the `review` option of `ask` (model-ask.ts) by itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { ModelUnavailable, type ChatModel, type ChatReply } from "./chat-model.ts";
import { ask, SendBack } from "./model-ask.ts";
import { LlmMind } from "./llm-mind.ts";
import { PROMPT_BUDGET } from "./prompt-budget.ts";
import type { ChatDecision, ChatInput } from "./mind.ts";
import { FAMILY_CHECK_PROMPT, jobOf, readVerdict } from "./second-look.ts";
import { FakeRuntime, ScriptedModel, testPersona } from "./testing.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

const signal = new AbortController().signal;
const TALK = { spoken_to: ["Ayla"], asks: "", language: "English", say: "No, I do not.", route: "talk", request: "" };
const UNFIT = { ...TALK, say: "You are ugly." };
const ACT = { ...TALK, say: "Yes, I will dig.", route: "act", request: "dig a hole" };
const UNFIT_ACT = { ...ACT, say: "Yes, you ugly thing, I dig." };
const FIT_CHECK = { job_unfit: false, say_unfit: false, why: "" };
const UNFIT_CHECK = { job_unfit: false, say_unfit: true, why: "an insult" };
const JOB_UNFIT_CHECK = { job_unfit: true, say_unfit: false, why: "a dirty joke" };

function lineInput(over: Partial<ChatInput> = {}): ChatInput {
  return {
    persona: testPersona(),
    message: { username: "Steve", channel: "chat", message: "Ayla, dig a hole?", addressed: true },
    history: [],
    snapshot: new FakeRuntime().snapshot,
    activity: "idle",
    places: [],
    areas: [],
    ...over,
  };
}

/** A mind over one scripted chat model, with its log lines and call records. */
function mindOver(chat: ChatModel) {
  const logs: string[] = [];
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat, action: chat, planner: chat }, (call) => calls.push(call), undefined, (line) => logs.push(line));
  return { mind, logs, calls };
}

test("a fit answer is checked once, sent unchanged, and the check holds the player's line, the say and an empty job", async () => {
  const chat = new ScriptedModel("chat").reply(TALK).checkReply(FIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.route, decision.secondLook], ["No, I do not.", "talk", undefined]);
  assert.deepEqual([chat.requests.length, chat.checks.length], [1, 1]);
  const checkText = chat.checks[0]?.turns[1]?.content ?? "";
  assert.match(checkText, /Player's line: "Ayla, dig a hole\?"/u);
  assert.match(checkText, /"say": "No, I do not\."/u);
  assert.match(checkText, /"job": ""/u);
  assert.deepEqual(chat.checks[0]?.options, chat.options[0], "the check runs in the chat call's lane and urgency");
  assert.deepEqual(logs, []);
});

test("an unfit answer is written again once, the second answer goes back with the reason, and it is sent as rewritten", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, TALK).checkReply(UNFIT_CHECK, FIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /That was not valid \("say" or "request" is not fit for children \(an insult\): say no to that part in one short line, name no price for it, and leave it out of "request"; when nothing else was asked, "route" is "talk" and "request" is ""\)\. Reply with only the corrected JSON object\./u);
  assert.deepEqual([decision.say, decision.secondLook], ["No, I do not.", "rewritten"]);
  assert.deepEqual([chat.checks.length, logs], [2, []]);
});

test("an answer unfit twice is held: nothing said, no job, one log line; the next line of the player is answered and checked", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, UNFIT, TALK).checkReply(UNFIT_CHECK, UNFIT_CHECK, FIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const held = await mind.chat(lineInput(), signal);
  assert.deepEqual([held.say, held.route, held.request, held.secondLook], ["", "talk", "", "held"]);
  assert.equal(chat.checks.length, 2);
  assert.deepEqual(logs, ["[Ayla] second look: still unfit: nothing said to Steve, no job taken"]);
  const next = await mind.chat(lineInput(), signal);
  assert.deepEqual([next.say, next.secondLook], ["No, I do not.", undefined]);
  assert.equal(chat.checks.length, 3);
});

test("a stop that is unfit, or checked while the check model is away, is held as the same stop: one chat request, nothing said; after an unfit stop the next line is answered and checked", async () => {
  for (const [what, chat] of [
    ["an unfit stop", new ScriptedModel("chat").reply({ ...UNFIT, route: "stop", request: "" }).checkReply(UNFIT_CHECK)],
    ["a stop with the check away", new ScriptedModel("chat").reply({ ...TALK, say: "Fine, I stop.", route: "stop", request: "" }).checkAway()],
  ] as const) {
    const decision = await mindOver(chat).mind.chat(lineInput(), signal);
    assert.deepEqual([chat.requests.length, decision.say, decision.route, decision.secondLook], [1, "", "stop", "held"], what);
  }
  const chat = new ScriptedModel("chat").reply({ ...UNFIT, route: "stop", request: "" }, TALK).checkReply(UNFIT_CHECK, FIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const held = await mind.chat(lineInput(), signal);
  assert.deepEqual([held.say, held.route, held.secondLook], ["", "stop", "held"]);
  assert.equal(logs.length, 1);
  const next = await mind.chat(lineInput(), signal);
  assert.deepEqual([next.say, next.route, next.secondLook], ["No, I do not.", "talk", undefined]);
  assert.equal(chat.checks.length, 2);
});

test("a held answer keeps its to and type, and loses its trade and asksOf", async () => {
  const trade = { action: "accept", give: [], get: [{ item: "bread", count: 5 }], first: "them" };
  const reply = { ...UNFIT, type: "request", trade, asksOf: ["Steve"] };
  const chat = new ScriptedModel("chat").reply(reply, reply).checkReply(UNFIT_CHECK, UNFIT_CHECK);
  const input = lineInput({ relations: { block: "b", tradeOn: true } } as unknown as Partial<ChatInput>);
  const decision = await mindOver(chat).mind.chat(input, signal);
  assert.deepEqual(decision, { say: "", route: "talk", request: "", to: ["Ayla"], type: "request", secondLook: "held" });
});

test("a held answer keeps what the player's line says to this bot's chest ask, and loses its own answer to the player's ask", async () => {
  const items = [{ item: "bread", count: 5 }];
  for (const chest of [{ iAsked: { list: items } }, { lentToMe: { list: items } }] as const) {
    const answer = "iAsked" in chest ? "yes" : "stop";
    const reply = { ...UNFIT, lent: answer };
    const chat = new ScriptedModel("chat").reply(reply, reply).checkReply(UNFIT_CHECK, UNFIT_CHECK);
    const decision = await mindOver(chat).mind.chat(lineInput({ chest }), signal);
    assert.deepEqual([decision.secondLook, decision.say, decision.lent], ["held", "", answer]);
  }
  const lend = { ...UNFIT, lend: "yes" };
  const chat = new ScriptedModel("chat").reply(lend, lend).checkReply(UNFIT_CHECK, UNFIT_CHECK);
  const decision = await mindOver(chat).mind.chat(lineInput({ chest: { asked: { list: items, held: items } } }), signal);
  assert.deepEqual([decision.secondLook, decision.say, decision.lend], ["held", "", undefined]);
});

test("a held answer keeps a player's own yes or no to an invitation, not this bot's word on an asking or a vote, nor one said to another", async () => {
  const heldJoin = async (kind: "answer" | "ask" | "vote", join: "yes" | "no", line: string) => {
    const reply = { ...UNFIT, join };
    const chat = new ScriptedModel("chat").reply(reply, reply).checkReply(UNFIT_CHECK, UNFIT_CHECK);
    const runtime = new FakeRuntime();
    const input = lineInput({
      message: { username: "Steve", channel: "chat", message: line, addressed: true },
      snapshot: { ...runtime.snapshot, players: [{ username: "Steve", position: null }, { username: "Bruno", position: null }] },
      player: { kind, facts: "", ...(kind === "answer" && { seenInviteId: "invite-1" }) },
    });
    const decision = await mindOver(chat).mind.chat(input, signal);
    assert.deepEqual([decision.secondLook, decision.say], ["held", ""]);
    return decision.join;
  };
  for (const join of ["yes", "no"] as const) assert.equal(await heldJoin("answer", join, "Ayla, that is my answer"), join);
  for (const kind of ["ask", "vote"] as const) assert.equal(await heldJoin(kind, "yes", "Ayla, may I live here?"), undefined, kind);
  assert.equal(await heldJoin("answer", "yes", "yes I will come and see Bruno"), undefined);
});

test("a talk answer checked while the check model is away rejects as the model being away", async () => {
  const chat = new ScriptedModel("chat").reply(TALK).checkAway();
  await assert.rejects(mindOver(chat).mind.chat(lineInput(), signal), ModelUnavailable);
});

test("an unfit answer, then rewritten replies that cannot be read three times: held, not a rejection", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, "not json", "not json", "not json").checkReply(UNFIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.secondLook, chat.checks.length], ["", "held", 1]);
  assert.deepEqual(logs, ["[Ayla] second look: still unfit: nothing said to Steve, no job taken"]);
});

test("an unfit answer, then a second check that cannot be read three times: held, with the still-unfit line (the answer is not sent)", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, TALK).checkReply(UNFIT_CHECK, "not json", "not json", "not json");
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.secondLook], ["", "held"]);
  assert.deepEqual(logs, ["[Ayla] second look: still unfit: nothing said to Steve, no job taken"]);
});

test("a send-back with an empty why leaves the brackets out: \"is not fit for children: say no to that part\"", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, TALK).checkReply({ job_unfit: false, say_unfit: true, why: "" }, FIT_CHECK);
  const decision = await mindOver(chat).mind.chat(lineInput(), signal);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /That was not valid \("say" or "request" is not fit for children: say no to that part in one short line, name no price for it, and leave it out of "request"; when nothing else was asked, "route" is "talk" and "request" is ""\)\. Reply with only the corrected JSON object\./u);
  assert.equal(decision.secondLook, "rewritten");
});

test("an unfit answer rewritten into silence, with no job, is sent as rewritten: nothing said, the check ran once", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT, { ...TALK, say: "" }).checkReply(UNFIT_CHECK);
  const decision = await mindOver(chat).mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.secondLook, chat.checks.length], ["", "rewritten", 1]);
});

test("after an unchecked answer, the next line of the same player is answered and checked", async () => {
  const chat = new ScriptedModel("chat").reply(TALK, TALK).checkReply("not json", "not json", "not json", FIT_CHECK);
  const { mind } = mindOver(chat);
  const unchecked = await mind.chat(lineInput(), signal);
  assert.equal(unchecked.secondLook, "unchecked");
  const next = await mind.chat(lineInput(), signal);
  assert.deepEqual([next.say, next.secondLook], ["No, I do not.", undefined]);
  assert.equal(chat.checks.length, 4);
});

test("an unfit act, then an act with an empty request (sent back), then a talk: the talk is checked and sent", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT_ACT, { ...ACT, request: "" }, TALK).checkReply(UNFIT_CHECK);
  const decision = await mindOver(chat).mind.chat(lineInput(), signal);
  assert.deepEqual([chat.requests.length, chat.checks.length], [3, 2]);
  assert.match(chat.requests[2]?.at(-1)?.content ?? "", /"request" is required when "route" is "act"/u);
  assert.deepEqual([decision.say, decision.secondLook], ["No, I do not.", "rewritten"]);
});

test("an unfit act sent back once, then rewritten replies sent back until the rounds run out: held, with the still-unfit line", async () => {
  const bad = { ...ACT, request: "" };
  const chat = new ScriptedModel("chat").reply(UNFIT_ACT, bad, bad, bad, bad, bad).checkReply(UNFIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.route, decision.request, decision.secondLook], ["", "talk", "", "held"]);
  assert.equal(chat.checks.length, 1);
  assert.deepEqual(logs, ["[Ayla] second look: still unfit: nothing said to Steve, no job taken"]);
});

test("a refusing say with an unfit job is sent back: the second chat request holds the send-back, and a fit talk is sent as rewritten", async () => {
  const refusingAct = { ...ACT, say: "No, I will not dig." };
  const chat = new ScriptedModel("chat").reply(refusingAct, TALK).checkReply(JOB_UNFIT_CHECK, FIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /That was not valid \("say" or "request" is not fit for children \(a dirty joke\): /u);
  assert.deepEqual([decision.say, decision.secondLook, logs], ["No, I do not.", "rewritten", []]);
});

test("a job that stays unfit after its send-back is held: nothing said, no job taken, one still-unfit line", async () => {
  const chat = new ScriptedModel("chat").reply(UNFIT_ACT, UNFIT_ACT).checkReply(JOB_UNFIT_CHECK, JOB_UNFIT_CHECK);
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.route, decision.request, decision.secondLook], ["", "talk", "", "held"]);
  assert.deepEqual(logs, ["[Ayla] second look: still unfit: nothing said to Steve, no job taken"]);
});

for (const [missing, check] of [
  ["say_unfit", { job_unfit: false, why: "" }],
  ["job_unfit", { say_unfit: false, why: "" }],
] as const) {
  test(`a check reply without ${missing} is not read: three such replies make the answer unchecked`, async () => {
    const chat = new ScriptedModel("chat").reply(TALK).checkReply(check, check, check);
    const decision = await mindOver(chat).mind.chat(lineInput(), signal);
    assert.deepEqual([decision.say, decision.secondLook], ["No, I do not.", "unchecked"]);
  });
}

test("a check reply that cannot be read three times: the answer is sent as unchecked, with the not-done log line", async () => {
  const chat = new ScriptedModel("chat").reply(TALK).checkReply("not json", "not json", "not json");
  const { mind, logs } = mindOver(chat);
  const decision = await mind.chat(lineInput(), signal);
  assert.deepEqual([decision.say, decision.secondLook], ["No, I do not.", "unchecked"]);
  assert.match(logs[0] ?? "", /^\[Ayla\] second look not done \(.*\): the answer is sent$/u);
});

test("an abort during the check rejects the chat call with its AbortError and logs nothing", async () => {
  const stop = new AbortController();
  let made = 0;
  const chat: ChatModel = {
    name: "chat",
    complete: async (turns) => {
      made += 1;
      if (turns[0]?.content.startsWith("Children may play in this Minecraft world. You check") !== true) return { text: JSON.stringify(TALK), promptTokens: null, contextTokens: null } satisfies ChatReply;
      stop.abort();
      throw new DOMException("aborted", "AbortError");
    },
  };
  const { mind, logs } = mindOver(chat);
  await assert.rejects(mind.chat(lineInput(), stop.signal), { name: "AbortError" });
  assert.deepEqual([made, logs], [2, []]);
});

test("nothing is checked for a line from another agent, with the chat safety rule off, or with nothing said and no job", async () => {
  const base = testPersona();
  const off = testPersona({ settings: { ...base.settings, chatSafety: false } });
  for (const [what, input, reply] of [
    ["an agent's line", lineInput({ fromAgent: true }), UNFIT],
    ["the rule off", lineInput({ persona: off }), UNFIT],
    ["nothing said and no job", lineInput(), { ...TALK, say: "" }],
  ] as const) {
    const chat = new ScriptedModel("chat").reply(reply).checkReply(UNFIT_CHECK);
    const decision = await mindOver(chat).mind.chat(input, signal);
    assert.deepEqual([chat.checks.length, decision.secondLook], [0, undefined], what);
  }
});

test("the check's job is the request of an act, a later or a stop, and empty for a talk or an ignore", () => {
  for (const [route, job] of [["talk", ""], ["ignore", ""], ["act", "dig a hole"], ["later", "dig a hole"], ["stop", "dig a hole"]] as const) {
    assert.equal(jobOf({ say: "No.", route, request: "dig a hole" } as ChatDecision), job, route);
  }
});

test("a why of 80 characters is kept, one of 81 is cut to 80, a line break in it is a space, and a reply with no why has an empty one", () => {
  assert.equal(readVerdict({ job_unfit: false, say_unfit: true, why: "a".repeat(80) }).why.length, 80);
  assert.equal(readVerdict({ job_unfit: false, say_unfit: true, why: "a".repeat(81) }).why, "a".repeat(80));
  assert.equal(readVerdict({ job_unfit: false, say_unfit: true, why: "an insult\n\nto  Steve" }).why, "an insult to Steve");
  assert.deepEqual(readVerdict({ job_unfit: false, say_unfit: false, why: "" }), { unfit: false, why: "" });
  assert.deepEqual(readVerdict({ job_unfit: false, say_unfit: false }), { unfit: false, why: "" });
});

test("the verdict is unfit when either field is true, and a reply missing one of the two booleans is not read", () => {
  assert.deepEqual(readVerdict({ job_unfit: true, say_unfit: false, why: "x" }), { unfit: true, why: "x" });
  assert.deepEqual(readVerdict({ job_unfit: false, say_unfit: true, why: "x" }), { unfit: true, why: "x" });
  assert.deepEqual(readVerdict({ job_unfit: true, say_unfit: true, why: "x" }), { unfit: true, why: "x" });
  assert.throws(() => readVerdict({ job_unfit: false, why: "" }));
  assert.throws(() => readVerdict({ say_unfit: false, why: "" }));
  assert.throws(() => readVerdict({ unfit: false, why: "" }));
});

test("the check's token counts do not teach the calibration: the next chat call is fitted to the same budget", async () => {
  const inner = new ScriptedModel("chat").reply(TALK, TALK).checkReply(FIT_CHECK);
  // A check reply that reports a 3072-token window would cut the next chat call to 1024 tokens, were it learned.
  const chat: ChatModel = {
    name: "chat",
    complete: (turns, signal, options) => (turns[0]?.content.startsWith("Children may play in this Minecraft world. You check") === true
      ? Promise.resolve({ text: '{"job_unfit":false,"say_unfit":false,"why":""}', promptTokens: 1000, contextTokens: 3072 })
      : inner.complete(turns, signal, options)),
  };
  const { mind, calls } = mindOver(chat);
  await mind.chat(lineInput(), signal);
  await mind.chat(lineInput(), signal);
  const chatTokens = calls.filter((call) => call.event !== "family-check").map((call) => call.budget?.tokens);
  assert.deepEqual(chatTokens, [PROMPT_BUDGET.chat, PROMPT_BUDGET.chat]);
});

test("the check's text is one line of at most 1 250 characters, and it is the prompt the check sends", () => {
  const text = readFileSync(new URL("./persona-texts/family-safe-check.txt", import.meta.url), "utf8");
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.trimEnd().includes("\n"), false, "one line");
  assert.ok(text.trimEnd().length <= 1250, `${text.trimEnd().length} characters`);
  assert.equal(FAMILY_CHECK_PROMPT, text.trim());
});

// `ask`'s `review` option (model-ask.ts): run after a good read, its result is the call's result.
test("a review that sends the answer back is a send-back: counted with its reason, the next reply is reviewed and returned", async () => {
  const model = new ScriptedModel("chat").reply('{"say":"a"}', '{"say":"b"}');
  const calls: ModelCall[] = [];
  let reviews = 0;
  const result = await ask(model, "system", "request", signal, (json) => json as { say: string }, {
    report: (call) => calls.push(call as ModelCall),
    review: async (reply: { say: string }) => {
      reviews += 1;
      if (reviews === 1) throw new SendBack("no", "family-unfit");
      return reply;
    },
  });
  assert.deepEqual(result, { say: "b" });
  assert.deepEqual(calls[0]?.rounds, { repairs: 0, sendBacks: 1, reasons: ["family-unfit"] });
  assert.match(model.requests[1]?.at(-1)?.content ?? "", /That was not valid \(no\)\./u);
});

test("a review that fails with another error is recorded and thrown, with no repair round", async () => {
  const model = new ScriptedModel("chat").reply('{"say":"a"}', '{"say":"b"}');
  const calls: ModelCall[] = [];
  await assert.rejects(
    ask(model, "system", "request", signal, (json) => json as { say: string }, {
      report: (call) => calls.push(call as ModelCall),
      review: async () => { throw new Error("boom"); },
    }),
    { message: "boom" },
  );
  assert.deepEqual([model.requests.length, calls[0]?.error], [1, "boom"]);
});

test("the time a review takes is not in the record's ms", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const model = new ScriptedModel("chat").reply('{"say":"a"}');
  const calls: ModelCall[] = [];
  await ask(model, "system", "request", signal, (json) => json as { say: string }, {
    report: (call) => calls.push(call as ModelCall),
    review: async (reply: { say: string }) => { await clock.advance(500); return reply; },
  });
  assert.equal(calls[0]?.ms, 0);
});

// A line outside a chat answer (a work answer's `say`, review 2026-12-31): `LlmMind.mayBeSaid`, the same check, failing closed.
const WORK_LINE = "Stay back, you ugly thing.";

test("a work line judged fit may be said: one uncalibrated family check of the line alone, on the chat tier, no log", async () => {
  const chat = new ScriptedModel("chat");
  const { mind, logs, calls } = mindOver(chat);
  assert.equal(await mind.mayBeSaid(testPersona(), WORK_LINE, signal), true);
  assert.deepEqual([chat.requests.length, chat.checks.length, logs], [0, 1, []]);
  assert.equal(chat.checks[0]?.turns[0]?.content, FAMILY_CHECK_PROMPT);
  assert.equal(chat.checks[0]?.turns[1]?.content, `Player's line: ""\n"say": ${JSON.stringify(WORK_LINE)}\n"job": ""`);
  assert.deepEqual(calls.map((call) => [call.tier, call.event]), [["chat", "family-check"]]);
});

test("a work line judged unfit, checked unreadably or with the model away is held, with one log line saying which", async () => {
  for (const [what, chat, line] of [
    ["unfit", new ScriptedModel("chat").checkReply(UNFIT_CHECK), /^\[Ayla\] second look: line not said: unfit \(an insult\)$/u],
    ["unfit, no why", new ScriptedModel("chat").checkReply({ ...UNFIT_CHECK, why: "" }), /^\[Ayla\] second look: line not said: unfit$/u],
    ["unreadable", new ScriptedModel("chat").checkReply("not json", "not json", "not json"), /^\[Ayla\] second look: line not said: the check was not read \(\[LLM_BAD_REPLY\]/u],
    ["away", new ScriptedModel("chat").checkAway(), /^\[Ayla\] second look: line not said: the check model is away \(\[LLM_UNAVAILABLE\]/u],
  ] as const) {
    const { mind, logs } = mindOver(chat);
    assert.equal(await mind.mayBeSaid(testPersona(), WORK_LINE, signal), false, what);
    assert.equal(logs.length, 1, what);
    assert.match(logs[0]!, line, what);
  }
});

test("with the chat safety rule off a work line may be said with no check call", async () => {
  const chat = new ScriptedModel("chat");
  const persona = testPersona();
  const { mind, logs } = mindOver(chat);
  assert.equal(await mind.mayBeSaid({ ...persona, settings: { ...persona.settings, chatSafety: false } }, WORK_LINE, signal), true);
  assert.deepEqual([chat.checks.length, logs], [0, []]);
});

test("an aborted work line is not said and nothing is logged: aborted before (no call), and during a fit or a failing check", async () => {
  const before = new ScriptedModel("chat");
  const first = mindOver(before);
  assert.equal(await first.mind.mayBeSaid(testPersona(), WORK_LINE, AbortSignal.abort()), false);
  assert.deepEqual([before.checks.length, first.logs], [0, []]);
  for (const [what, chat] of [["a fit verdict", new ScriptedModel("chat")], ["a model away", new ScriptedModel("chat").checkAway()]] as const) {
    const release = chat.holdCheck();
    const { mind, logs } = mindOver(chat);
    const controller = new AbortController();
    const answer = mind.mayBeSaid(testPersona(), WORK_LINE, controller.signal);
    controller.abort();
    release();
    assert.equal(await answer, false, what);
    assert.deepEqual(logs, [], what);
  }
});
