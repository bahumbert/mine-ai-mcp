import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { EveryoneLines } from "./everyone-lines.ts";
import { calledNames, capabilities, chatSystemPrompt, describeConversation, goalSystemPrompt, LlmMind, narrateSystemPrompt, personaPrompt, workSystemPrompt } from "./llm-mind.ts";
import { describeTrust } from "./order-consent.ts";
import { MAX_REFUSALS, type ChatInput, type EarlierFailure, type GoalInput, type HomeRecord, type WorkInput } from "./mind.ts";
import { describeStep, SKILL_NAMES, SKILL_TRAITS, skillUsage, stepKey, stepSchema } from "./actions.ts";
import { splitNestedSay } from "./bare-step-answer.ts";
import { workParts } from "./prompt-parts.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { situationView } from "./agent/situation-options.ts";
import type { SituationInfo } from "./agent/situations.ts";
import { styleOrDefault } from "./building/plan.ts";
import { familiesOf, TEMPLATES } from "./building/templates.ts";
import { controlledModel, FakeRuntime, ScriptedModel, scriptedMind, testPersona, tick, untrustingPersona } from "./testing.ts";
import { answerInstructions } from "./village/prompts.ts";
import { answersAsked } from "./chat-reply.ts";
import { hitSituation } from "./prompt-fixtures-hit.ts";
import { ModelUnavailable, type ChatModel, type ChatReply } from "./chat-model.ts";
import { ModelQueue } from "./model-queue.ts";
import { personaSchema } from "./persona.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

const signal = new AbortController().signal;

test("the Traits line joins the boldness phrase, the words' phrases and the free traits, in that order; none when all are empty", () => {
  const traitLine = (prompt: string) => prompt.split("\n").find((line) => line.startsWith("Traits: "));
  assert.equal(traitLine(personaPrompt(testPersona({ boldness: "steady" }))), undefined, "a steady persona without words or traits has no Traits line");
  assert.equal(traitLine(personaPrompt(testPersona({ boldness: "cautious", wordTraits: ["slow to trust"], traits: ["dry"] }))), "Traits: cautious about danger, slow to trust, dry.");
  const parsed = personaSchema.parse({ username: "Xena", stance: "companion", description: "d", voice: "v", boldness: "cautious" });
  assert.equal(traitLine(personaPrompt({ ...parsed, boldness: "bold" })), "Traits: bold in danger.", "a copied persona prints its own boldness word");
  assert.equal(traitLine(personaPrompt(testPersona({ boldness: 2.5 }))), undefined, "a number boldness prints no boldness phrase");
});

test("the work prompt has no farm line while farming is not offered", () => {
  const persona = testPersona();
  const offered = workSystemPrompt(persona, false, false, true);
  const hidden = workSystemPrompt(persona, false, false, false);
  assert.match(offered, /"skill":"farm"/u);
  assert.doesNotMatch(hidden, /"skill":"farm"/u);
  assert.equal(hidden, offered.split("\n").filter((line) => !line.includes('"skill":"farm"')).join("\n"));
});

test("work instructions credit successful steps even when the last failed", () => {
  const sentence = '"Since this objective began" says what changed in what you carry and which steps succeeded: when the steps that succeeded did what the objective asks, answer done with what they did, even if the last step failed.';
  assert.equal(workSystemPrompt(testPersona(), false).split(sentence).length - 1, 1);
});

test("work instructions say a place named by two numbers is x z, with no y, once", () => {
  const sentence = 'never invent them. A place named by two numbers is x z: go_to takes those two, with no "y".';
  assert.equal(workSystemPrompt(testPersona(), false).split(sentence).length - 1, 1);
});

test("the work tier offers the three built-in stances", () => {
  const prompt = workSystemPrompt(testPersona(), false);
  assert.ok(prompt.includes(`- ${skillUsage("combat_stance", "europe", TEMPLATES, BUILT_IN_STANCES)}`));
});

test("the goal tier lists its skills by name only, with no JSON forms, in the chat tier's sentence", () => {
  const persona = testPersona();
  const goal = goalSystemPrompt(persona, []);
  assert.doesNotMatch(goal, /"skill":"/u);
  assert.match(capabilities(persona), /^What you can do: follow player, .*, and combine these\nstep by step into bigger jobs\.\n$/u);
  assert.ok(goal.includes(`and then say so.\n${capabilities(persona)}An objective says`));
  assert.ok(chatSystemPrompt(persona).includes(`\n\n${capabilities(persona)}\nFor each message`));
});

test("the chat and goal tiers name every skill but the ones marked as offered only (review 2026-12-28 S3)", () => {
  const persona = testPersona({ skills: [...SKILL_NAMES] });
  assert.deepEqual(SKILL_NAMES.filter((skill) => SKILL_TRAITS[skill].offeredOnly), ["ask_chest", "ask_help", "move_things", "claim_house", "use_on", "pen", "breed", "wall"]);
  const named = SKILL_NAMES.filter((skill) => !SKILL_TRAITS[skill].offeredOnly).map((skill) => skill.replaceAll("_", " "));
  assert.equal(capabilities(persona), `What you can do: ${named.join(", ")}, and combine these\nstep by step into bigger jobs.\n`);
});

test("the goal tier says in one sentence what an objective is, once, right after the names and before the rules", () => {
  const sentence = "An objective says what you want to achieve and why, in one sentence of your own words: it is not a skill call.";
  const persona = testPersona();
  const goal = goalSystemPrompt(persona, []);
  assert.equal(goal.split(sentence).length - 1, 1);
  assert.ok(goal.includes(`${capabilities(persona)}${sentence}\n`));
  assert.ok(goal.indexOf(sentence) < goal.indexOf("- get_items"));
});

test("the chat and work tiers do not say what an objective is", () => {
  const sentence = "An objective says what you want to achieve and why, in one sentence of your own words: it is not a skill call.";
  const persona = testPersona();
  assert.ok(!workSystemPrompt(persona, false).includes(sentence));
  assert.ok(!chatSystemPrompt(persona).includes(sentence));
});

const signInput = { persona: testPersona(), occasion: "claim" as const, owner: "Steve", what: "a house" };

test("signLines: persona first, the owner named, tier sign logged", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.chat.reply({ lines: ["Welcome"] });
  assert.deepEqual(await mind.signLines(signInput, signal), ["Welcome"]);
  assert.ok(models.chat.requests[0]?.[0]?.content.startsWith(personaPrompt(signInput.persona)));
  assert.match(models.chat.requests[0]?.[1]?.content ?? "", /Steve/u);
  assert.equal(calls[0]?.tier, "sign");
});

test("signLines of a free house: its first line stays empty and the sign says it is free for a newcomer", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ lines: ["Free house"] });
  assert.deepEqual(await mind.signLines({ ...signInput, occasion: "free" }, signal), ["Free house"]);
  const prompt = chat.requests[0]?.[1]?.content ?? "";
  assert.match(prompt, /its first line stays empty.*this house on our land is free for a newcomer: say so/u);
  assert.doesNotMatch(prompt, /Steve/u, "no owner is named");
});

test("two malformed or schema replies: no lines", async () => {
  const schema = { lines: null };
  for (const [first, second] of [[schema, schema], ["not json", "still not json"]]) {
    const { chat, mind } = scriptedMind();
    chat.reply(first, second, { lines: ["THIRD"] });
    assert.deepEqual(await mind.signLines(signInput, signal), []);
    assert.equal(chat.requests.length, 2);
  }
});

test("invalid sign replies are sent back once", async () => {
  for (const reply of [{ lines: ["a", "b", "c", "d"] }, ...["-1 64 23", "hello\nthere", "hello\rthere"].map((line) => ({ lines: [line] })), "not json"]) {
    const { chat, mind } = scriptedMind();
    chat.reply(reply, { lines: ["welcome"] });
    assert.deepEqual(await mind.signLines(signInput, signal), ["welcome"]);
    assert.equal(chat.requests.length, 2);
  }
});

test("sign text wraps and second attempts keep whole lines that fit", async () => {
  const cases: [unknown[], string[], number][] = [
    [[{ lines: ["Home sweet home."] }], ["Home sweet", "home."], 1],
    [[{ lines: ["Welcome!", "Home sweet home."] }], ["Welcome!", "Home sweet", "home."], 1],
    [[{ lines: ["1234567890123456"] }], ["123456789012345", "6"], 1],
    [[{ lines: ["a", "b", "c", "d"] }, { lines: ["a", "b", "c", "d"] }], ["a", "b", "c"], 2],
    [["not json", { lines: ["a", "b", "c", "d"] }], ["a", "b", "c"], 2],
    [[{ lines: null }, { lines: ["a", "b", "c", "d"] }], ["a", "b", "c"], 2],
    [[{ lines: ["-1 64 23"] }, { lines: ["Hi", "-1 64 23"] }], ["Hi"], 2],
  ];
  for (const [replies, expected, count] of cases) {
    const { chat, mind } = scriptedMind();
    chat.reply(...replies as (string | object)[]);
    assert.deepEqual(await mind.signLines(signInput, signal), expected);
    assert.equal(chat.requests.length, count);
  }
});

test("T14 sign reply names the width and preserves whole lines after a second attempt", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { lines: ["Welcome!", "Stay a while.", "Home sweet home."] };
  chat.reply(reply, reply);
  assert.deepEqual(await mind.signLines(signInput, signal), ["Welcome!", "Stay a while."]);
  const feedback = chat.requests[1]?.at(-1)?.content ?? "";
  for (const text of ["16", "15", "Home sweet home."]) assert.ok(feedback.includes(text));
});

/** A chat line from Steve; addressed to her unless said otherwise (only those start a conversation: owner rule). */
function chatInput(message: string, addressed = true): ChatInput {
  return {
    persona: testPersona(),
    message: { username: "Steve", channel: "chat", message, addressed },
    history: [],
    snapshot: new FakeRuntime().snapshot,
    activity: "idle",
    places: [],
    areas: [],
  };
}

function workInput(text: string, overrides: Partial<WorkInput> = {}): WorkInput {
  return {
    persona: testPersona(),
    objective: { text, requester: "Steve", purpose: null },
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    steps: [],
    paused: [],
    ...overrides,
  };
}

test("the chat tier reads a fenced JSON reply as an answer plus a route", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply("Sure!\n```json\n{\"say\":\"Right behind you!\",\"type\":\"request\",\"route\":\"act\",\"request\":\"follow Steve\"}\n```");
  const decision = await mind.chat(chatInput("yo Ayla stick with me", true), signal);
  assert.deepEqual(decision, { say: "Right behind you!", route: "act", request: "follow Steve", type: "request" });
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Steve says in chat, naming you: "yo Ayla stick with me"/u);
});

test("the chat tier asks in the chat lane at 0 for a person's addressed line (urgent), 1 for a person's line to everyone (urgent), and in the chat lane at 2 for an agent's line", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { say: "", route: "ignore", request: "", spoken_to: ["everyone"], asks: "anything" };
  chat.reply(reply, reply, reply, reply);
  await mind.chat(chatInput("Ayla, hello", true), signal);
  await mind.chat(chatInput("anyone got bread?", false), signal);
  await mind.chat({ ...chatInput("Ayla, hello", true), message: { username: "Steve", channel: "whisper", message: "psst", addressed: false } }, signal);
  await mind.chat({ ...chatInput("Ayla, hello", true), fromAgent: true }, signal);
  assert.deepEqual(chat.options, [
    { lane: "chat", priority: 0, urgent: true },
    { lane: "chat", priority: 1, urgent: true },
    { lane: "chat", priority: 0, urgent: true },
    { lane: "chat", priority: 2 },
  ]);
});

test("the chat tier sees her pen's census as a line, and no line without a pen note", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ say: "Two.", route: "talk" }, { say: "Two.", route: "talk" });
  await mind.chat({ ...chatInput("how many cows in your pen?"), pen: "your pen 6 blocks away: 2 cow; 1 min ago" }, signal);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Your pen: your pen 6 blocks away: 2 cow; 1 min ago/u);
  await mind.chat(chatInput("how many cows in your pen?"), signal);
  const withLine = chat.requests[0]?.[1]?.content ?? "";
  const withoutLine = chat.requests[1]?.[1]?.content ?? "";
  assert.equal(withLine.replace(/Your pen: your pen 6 blocks away: 2 cow; 1 min ago\n\n/u, ""), withoutLine, "without a pen note the message is the same to the letter, the line aside");
});

test("taking something on without restating it is repaired once", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ say: "On it.", route: "act" }, { say: "On it.", route: "act", request: "collect 3 dirt" });
  assert.equal((await mind.chat(chatInput("grab me some dirt"), signal)).request, "collect 3 dirt");
  assert.equal(chat.requests[1]?.length, 4);
});

test("the work tier answers with one validated step, and why", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Logs first.", step: { skill: "collect_block", block: "oak_log", count: 5 } });
  assert.deepEqual(await mind.next(workInput("give Steve 5 oak_log"), signal), {
    kind: "step",
    step: { skill: "collect_block", block: "oak_log", count: 5 },
    thought: "Logs first.",
  });
});

test("the work tier may end the objective: done, or given up with a reason", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ done: "Steve has his logs." }, { give_up: "I do not know how to build a tower." });
  assert.deepEqual(await mind.next(workInput("give Steve 5 oak_log"), signal), { kind: "done", summary: "Steve has his logs." });
  assert.deepEqual(await mind.next(workInput("build a tower"), signal), { kind: "give_up", reason: "I do not know how to build a tower." });
});

test("a hit answer's say is read trimmed, at most 200 characters, on a step, a done or a give_up; a blank one is no field", async () => {
  const { action, mind } = scriptedMind();
  const fight = { skill: "fight_player", player: "Bob" };
  const hit = workInput("answer Bob", { situation: hitSituation("Bob", null, []) });
  action.reply(
    { thought: "He hit first.", step: fight, say: "  Stay back, Bob.  " },
    { done: "carry on", say: "x".repeat(250) },
    { give_up: "No.", say: "Not now." },
    { thought: "Quiet.", step: fight, say: "   " },
  );
  assert.deepEqual(await mind.next(hit, signal), { kind: "step", step: fight, thought: "He hit first.", say: "Stay back, Bob." });
  assert.deepEqual(await mind.next(hit, signal), { kind: "done", summary: "carry on", say: "x".repeat(200) });
  assert.deepEqual(await mind.next(hit, signal), { kind: "give_up", reason: "No.", say: "Not now." });
  assert.deepEqual(await mind.next(hit, signal), { kind: "step", step: fight, thought: "Quiet." });
});

test("a hit answer's say counts code points, a null say is no field, and a later call of the hit's work keeps no say", async () => {
  const { action, mind } = scriptedMind();
  const fight = { skill: "fight_player", player: "Bob" };
  const hit = workInput("answer Bob", { situation: hitSituation("Bob", null, []) });
  const later = workInput("answer Bob", { situation: { ...hitSituation("Bob", null, []), deciding: false } });
  action.reply(
    { done: "carry on", say: "\u{1F600}".repeat(201) },
    { thought: "Quiet.", step: fight, say: null },
    { thought: "Later.", step: fight, say: "Stay back, Bob." },
  );
  assert.deepEqual(await mind.next(hit, signal), { kind: "done", summary: "carry on", say: "\u{1F600}".repeat(200) });
  assert.deepEqual(await mind.next(hit, signal), { kind: "step", step: fight, thought: "Quiet." });
  assert.deepEqual(await mind.next(later, signal), { kind: "step", step: fight, thought: "Later." });
});

test("a say written inside a work reply's step or done is read as the answer's line, in one call; a line beside wins; a blank one inside is refused unless a line is beside it (plan a5 Task 18)", async () => {
  const fight = { skill: "fight_player", player: "Bob" };
  const hit = workInput("answer Bob", { situation: hitSituation("Bob", null, []) });
  const stockRefusal = `[NOT_TRUSTED] Mia may not take that much of your stock (you rate them 0): on their word you may give or drop no more oak_log for now (ask Server). What you fetch from the world for this order you may hand over; your stock they can trade for. Mia does not see this: a "say" in your next answer tells them`;
  const rows = [
    { name: "a step", input: hit, replies: [{ thought: "He hit first.", step: { ...fight, say: "  Stay back, Bob.  " } }], want: { kind: "step", step: fight, thought: "He hit first.", say: "Stay back, Bob." }, calls: 1 },
    { name: "a done", input: hit, replies: [{ step: { done: "carry on", say: "Not now." } }], want: { kind: "done", summary: "carry on", say: "Not now." }, calls: 1 },
    { name: "a line beside the step wins", input: hit, replies: [{ thought: "He hit first.", step: { ...fight, say: "Inside." }, say: "Outside." }], want: { kind: "step", step: fight, thought: "He hit first.", say: "Outside." }, calls: 1 },
    { name: "a blank one inside, with a line beside", input: hit, replies: [{ thought: "He hit first.", step: { ...fight, say: "" }, say: "Outside." }], want: { kind: "step", step: fight, thought: "He hit first.", say: "Outside." }, calls: 1 },
    { name: "a blank one inside, none beside", input: hit, replies: [{ thought: "He hit first.", step: { ...fight, say: "   " } }, { thought: "Quiet.", step: fight }], want: { kind: "step", step: fight, thought: "Quiet." }, calls: 2 },
    { name: "the order's answer after a stock refusal", input: workInput("give Mia 10 oak_log", { steps: [{ step: "give 10 oak_log", outcome: "failed" as const, detail: stockRefusal }] }), replies: [{ step: { give_up: "No.", say: "Not for free. A trade?" } }], want: { kind: "give_up", reason: "No.", say: "Not for free. A trade?" }, calls: 1 },
  ];
  for (const row of rows) {
    const { action, mind } = scriptedMind();
    action.reply(...row.replies);
    assert.deepEqual(await mind.next(row.input, signal), row.want, row.name);
    assert.equal(action.requests.length, row.calls, `${row.name}: calls`);
  }
});

test("an ordinary objective's say inside the step is refused and asked again, as today (a guard: green before and after)", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Logs first.", step: { skill: "collect_block", block: "oak_log", count: 5, say: "On it." } }, { thought: "Logs first.", step: { skill: "collect_block", block: "oak_log", count: 5 } });
  assert.deepEqual(await mind.next(workInput("give Steve 5 oak_log"), signal), { kind: "step", step: { skill: "collect_block", block: "oak_log", count: 5 }, thought: "Logs first." });
  assert.equal(action.requests.length, 2);
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /That was not valid \(step: /u);
});

test("a skill whose own schema takes say keeps it: its words are never read as the answer's line", () => {
  const own = stepSchema.options.filter((option) => "say" in option.shape).map((option) => option.shape.skill.value);
  assert.ok(own.length > 0, "at least one skill takes say");
  for (const skill of own) assert.deepEqual(splitNestedSay({ skill, say: "Could you lend me 3 bread?" }), { step: { skill, say: "Could you lend me 3 bread?" } }, skill);
});

test("splitNestedSay takes a string say out of a plain step and returns any other input unchanged, with no say key (plan a5 Task 18)", () => {
  assert.deepEqual(splitNestedSay({ skill: "go_to", say: "Hi." }), { step: { skill: "go_to" }, say: "Hi." });
  for (const step of [null, ["go_to"], "go_to", { skill: "go_to" }, { skill: "go_to", say: 3 }]) assert.deepEqual(splitNestedSay(step), { step }, JSON.stringify(step));
});

test("a retry keeps no stale line: a first answer with a line inside an invalid step, then a valid step with none, has no say (a guard: green before and after)", async () => {
  const { action, mind } = scriptedMind();
  const fight = { skill: "fight_player", player: "Bob" };
  const hit = workInput("answer Bob", { situation: hitSituation("Bob", null, []) });
  action.reply({ thought: "He hit first.", step: { skill: "no_such_skill", say: "Stay back, Bob." } }, { thought: "Quiet.", step: fight });
  assert.deepEqual(await mind.next(hit, signal), { kind: "step", step: fight, thought: "Quiet." });
  assert.equal(action.requests.length, 2);
});

test("a work reply's say is kept on an order only after a stock refusal is the last step (spec 2026-12-23-relation-score-range-a2 Task 8)", async () => {
  const { action, mind } = scriptedMind();
  const stockRefusal = `[NOT_TRUSTED] Mia may not take that much of your stock (you rate them 0): on their word you may give or drop no more oak_log for now (ask Server). What you fetch from the world for this order you may hand over; your stock they can trade for. Mia does not see this: a "say" in your next answer tells them`;
  const releaseRefusal = "[NOT_TRUSTED] you do not trust Mia enough for that (you rate them 0): only Kev or someone you trust may have you release area #4 'the patch'";
  const refused = (detail: string) => ({ step: "give 10 oak_log", outcome: "failed" as const, detail });
  const later = { step: "go to 2 64 0", outcome: "done" as const, detail: "at the spot" };
  const giveUp = { give_up: "No.", say: "Not for free. A trade?" };
  action.reply(giveUp, giveUp, giveUp, giveUp);
  assert.deepEqual(await mind.next(workInput("give Mia 10 oak_log", { steps: [refused(stockRefusal)] }), signal), { kind: "give_up", reason: "No.", say: "Not for free. A trade?" }, "the last step is a stock refusal: kept");
  assert.deepEqual(await mind.next(workInput("give Mia 10 oak_log", { steps: [refused("a fall")] }), signal), { kind: "give_up", reason: "No." }, "another failure: not kept");
  assert.deepEqual(await mind.next(workInput("give Mia 10 oak_log", { steps: [refused(releaseRefusal)] }), signal), { kind: "give_up", reason: "No." }, "a release refusal: not kept");
  assert.deepEqual(await mind.next(workInput("give Mia 10 oak_log", { steps: [refused(stockRefusal), later] }), signal), { kind: "give_up", reason: "No." }, "a later step follows the refusal: not kept");
});

test("a say is read for a hit only: on an ordinary objective the work reply's say is no field of the decision", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Logs first.", step: { skill: "collect_block", block: "oak_log", count: 5 }, say: "On it." });
  assert.deepEqual(await mind.next(workInput("give Steve 5 oak_log"), signal), {
    kind: "step",
    step: { skill: "collect_block", block: "oak_log", count: 5 },
    thought: "Logs first.",
  });
});

test("a say is read for a hit only: a deciding night's work reply keeps no say either", async () => {
  const { action, mind } = scriptedMind();
  const night = { ...hitSituation("Bob", null, []), info: { kind: "night" as const, cause: "Night", raisedAt: 0 } };
  action.reply({ done: "carry on", say: "Going home now." });
  assert.deepEqual(await mind.next(workInput("night has fallen", { situation: night }), signal), { kind: "done", summary: "carry on" });
});

test("a step with fields its skill does not have is sent back naming the fields the skill does accept", async () => {
  const { action, mind } = scriptedMind();
  const bad = { step: { skill: "improve_house", x: 1, y: 64, z: 2 } };
  action.reply(bad, { step: { skill: "improve_house" } });
  assert.deepEqual((await mind.next(workInput("improve my house"), signal)).kind, "step");
  const sent = action.requests[1]?.at(-1)?.content ?? "";
  assert.match(sent, /"x", "y", "z"/u);
  assert.match(sent, /improve_house takes only: "roles"/u);
  action.reply({ step: { skill: "go_to_player", player: "Steve", distance: 2 } }, { step: { skill: "go_to_player", player: "Steve" } });
  await mind.next(workInput("go to Steve"), signal);
  assert.match(action.requests[3]?.at(-1)?.content ?? "", /go_to_player takes only: "player"/u);
});

test("a build step whose structure is the pen skill is sent back naming it: its line with a home, else not offered now (plan 2026-12-19-animal-farm-pen-a4 f3)", async () => {
  const bad = { step: { skill: "build", structure: "pen", size: "3" } };
  const ok = { step: { skill: "go_to", x: 1, z: 2 } };
  const withHome = scriptedMind();
  withHome.action.reply(bad, ok);
  await withHome.mind.next(workInput("build a pen", { hasHome: true }), signal);
  assert.match(withHome.action.requests[1]?.at(-1)?.content ?? "", /pen is a skill: \{"skill":"pen","do":"build"/u);
  const noHome = scriptedMind();
  noHome.action.reply(bad, ok);
  await noHome.mind.next(workInput("build a pen"), signal);
  assert.match(noHome.action.requests[1]?.at(-1)?.content ?? "", /pen is a skill that is not offered now/u);
  assert.doesNotMatch(noHome.action.requests[1]?.at(-1)?.content ?? "", /pen is a skill: /u);
});

test("a skill outside the catalog, or one this character cannot use, is rejected after the repair round", async () => {
  const { action, mind } = scriptedMind();
  const bad = { step: { skill: "op_player", player: "Steve" } };
  action.reply(bad, bad, bad);
  await assert.rejects(mind.next(workInput("op me"), signal), /LLM_BAD_REPLY/u);
  const collect = { step: { skill: "collect_block", block: "dirt" } };
  action.reply(collect, collect, collect);
  const walker = testPersona({ skills: ["follow_player", "go_to"] });
  await assert.rejects(mind.next(workInput("dig", { persona: walker }), signal), /you cannot use collect_block/u);
});

test("a breed step outside the persona's skills is refused, one inside them is taken (plan 2026-12-14-animal-breeding Task 10)", async () => {
  const { action, mind } = scriptedMind();
  const breed = { step: { skill: "breed", animal: "cow" } };
  action.reply(breed, breed, breed);
  await assert.rejects(mind.next(workInput("breed cows", { persona: testPersona({ skills: ["follow_player", "go_to"] }) }), signal), /you cannot use breed/u);
  action.reply(breed);
  const decision = await mind.next(workInput("breed cows", { persona: testPersona({ skills: ["go_to", "breed"] }) }), signal);
  assert.deepEqual(decision, { kind: "step", step: { skill: "breed", animal: "cow" }, thought: "" });
});

test("the work request states the chosen combat stance on its condition line, with its last fights", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ done: "ok" });
  const combatStance = { name: "defend_and_run", inForce: true, refused: null, configured: { engagement: "defend_only" }, fights: "last 2 fights: zombie won, skeleton lost" };
  await mind.next(workInput("go to the roof", { combatStance }), signal);
  assert.match(action.requests[0]?.[1]?.content ?? "", /combat stance defend_and_run: fights only what attacks it, last 2 fights: zombie won, skeleton lost; /u);
});

test("the work tier sees the objective, who asked, what was set aside, places and the steps so far", async () => {
  const { action, mind } = scriptedMind();
  const house = { name: "the small medieval house you built for Steve", detail: "door -2 64 0 facing east; stand on its roof at -4 70 0" };
  action.reply({ step: { skill: "go_to", x: -4, y: 70, z: 0 } });
  await mind.next(workInput("go to the roof", {
    places: [house],
    areas: [
      { regionId: 2, label: "small medieval house", owner: "Ayla", min: { x: -6, y: 63, z: -3 }, max: { x: 0, y: 70, z: 3 } },
      // Spec s9 SF3: her own plot is her land (levelling, building, a shelter), not a place she never digs in.
      { regionId: 1, label: "home", owner: "Ayla", plot: { kind: "home", centre: { x: -2, y: 64, z: 0 } }, min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 74, z: 10 } },
    ],
    paused: [{ text: "gather wood for my base", requester: null, purpose: null }],
    steps: [{ step: "go to Steve", outcome: "done", detail: "reached Steve" }],
  }), signal);
  const request = action.requests[0]?.[1]?.content ?? "";
  assert.match(request, /\n- Places you know: the small medieval house you built for Steve \(door -2 64 0 facing east; stand on its roof at -4 70 0\)\.\n/u);
  assert.match(request, /\n- Your land \(you may level, build and shelter there, not gather\): #1 "home" \(-10 60 -10 to 10 74 10\)\.\n/u);
  assert.match(request, /\n- Protected areas \(you never dig or place blocks there\): #2 "small medieval house" \(owner Ayla, -6 63 -3 to 0 70 3\)\.\n/u);
  assert.match(request, /Objective \(asked by Steve\): "go to the roof"/u);
  assert.match(request, /Set aside until this one ends: "gather wood for my base"/u);
  assert.match(request, /1\. go to Steve -> done: reached Steve/u);
});

test("preferences reach the init prompt as feelings, never as a rule: her feelings show, and she still does what she hates", () => {
  const prompt = personaPrompt(testPersona({ preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } }));
  assert.match(prompt, /You love farming and like building; you dislike fighting monsters and hate mining\. Your feelings show whenever work comes up:\nglad about what you love, reluctant about what you dislike or hate, even when you do it anyway, said in your own words./u);
  assert.doesNotMatch(personaPrompt(testPersona()), /You love/u);
});

test("work omits persona feelings while goal, chat and narration retain them", () => {
  const persona = testPersona({ preferences: { loves: ["farming", "ranching"], likes: ["building"], dislikes: [], hates: ["mining"] } });
  const feelings = "You love farming";
  assert.equal(workSystemPrompt(persona, false), workSystemPrompt({ ...persona, preferences: undefined }, false));
  assert.ok(goalSystemPrompt(persona, []).includes(feelings));
  assert.ok(chatSystemPrompt(persona).includes(feelings));
  assert.ok(narrateSystemPrompt(persona).includes(feelings));
});

test("with preferences, how a request is taken is the character's call and narration may show it", async () => {
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } as const;
  const chatPrompt = chatSystemPrompt(testPersona({ preferences }));
  assert.match(chatPrompt, /reply with only a JSON object \{"spoken_to": \[\.\.\.\], "asks": "\.\.\.", "type": "\.\.\.", "language": "\.\.\.", "work": "\.\.\.", "say": "\.\.\.", "starts_now": true, "route": "\.\.\.", "place": "\.\.\.", "request": "\.\.\."\}/u);
  assert.match(chatPrompt, /- "work": first, the kind of work the message asks of you, one of building, reshaping ground, farming, [^\n]*fighting monsters/u);
  assert.match(chatPrompt, /and how you take it \(gladly,\n  grudgingly, bargaining, or declining\) is yours, in character, as you feel about who asks; never bargain or decline an order you must obey\./u);
  assert.doesNotMatch(chatSystemPrompt(testPersona()), /grudgingly|"work"/u);
  const workKinds = /one of ([^\n]*?), or/u.exec(chatSystemPrompt(testPersona({ preferences: { loves: "ranching", likes: "building", dislikes: "mob_combat", hates: "mining" } })))?.[1] ?? "";
  assert.match(workKinds, /fighting monsters/u);
  assert.match(workKinds, /raising animals/u, "ranching is offered as work now that use_on does it (plan 2026-12-14-animal-farm-shearing f4)");
  const { mind, action, chat } = scriptedMind();
  action.reply({ done: "nothing to do" });
  await mind.next({ persona: testPersona({ preferences }), objective: { text: "get food", requester: null, purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] }, signal);
  assert.doesNotMatch(action.requests[0]?.[0]?.content ?? "", /When there are several ways to reach the objective/u);
  chat.reply({ say: "Tilling again!" });
  await mind.narrate({ persona: testPersona({ preferences }), objective: "make a farm", outcome: "progress", detail: "tilling", history: [] }, signal);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /Your feelings about the work may show in what you say\./u);
});

test("the work tier knows crops grow near a player and bread is made from wheat", async () => {
  const { mind, action } = scriptedMind();
  action.reply({ done: "ok" });
  await mind.next({ persona: testPersona(), objective: { text: "make bread", requester: "Tom", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] }, new AbortController().signal);
  const line = "- Crops grow only while a player is near (about 128 blocks), so a farm is planted now and harvested later; bread is crafted from 3 wheat.";
  assert.ok(line.length <= 142);
  for (const prompt of [action.requests[0]?.[0]?.content ?? "", goalSystemPrompt(testPersona(), [])]) {
    assert.ok(prompt.includes(line));
    assert.doesNotMatch(prompt, /half an hour/u);
  }
});

test("the work tier answers done only when its steps did the objective, and no prompt says half an hour", async () => {
  const { mind, action } = scriptedMind();
  action.reply({ done: "ok" });
  await mind.next({ persona: testPersona(), objective: { text: "make bread", requester: "Tom", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] }, new AbortController().signal);
  for (const prompt of [action.requests[0]?.[0]?.content ?? "", goalSystemPrompt(testPersona(), [])]) assert.doesNotMatch(prompt, /half an hour/u);
  // Live 2026-10-03: "give Tom 1 bread" ended "done (gave Tom 1 bread)" right after crafting it; no give step ran.
  assert.match((action.requests[0]?.[0]?.content ?? "").replace(/\s+/gu, " "), /When the last result shows the objective reached, answer done now\. Send a step that just succeeded again only if the objective needs it done once more\. Done needs the steps so far to have done every part of it/u);
});

// Live 2026-10-03: "give Tom 1 bread" ended "done (gave Tom 1 bread)" right after crafting it; no give step ran.
// Plan 2026-11-29-build-engine-stages-order-registry-a3 T22: the bench gate of the done-at-once rule (T16 a) failed, so it is reverted.
// The done rule's wording since is main's (2026-12-14): the last result showing the objective reached ends it; still no done-at-once order.
test("the work tier's done rule has no done-at-once order: its failed bench gate reverted it", async () => {
  const prompt = await workPrompt();
  assert.ok(prompt.includes(`
- When the last result shows the objective reached, answer done now. Send a step that just succeeded again only if the
  objective needs it done once more. Done needs the steps so far to have done every part of it: making something for
  someone is not giving it to them (a give step must have succeeded); never claim what no step did.`), "the done rule");
});

// The same T22 run: the bench gate of the axes line (T16 b) failed, so it is reverted. The rule now also says a place named by two numbers is x z (main, 2026-12-14).
test("the work tier's coordinates rule has no axes line: its failed bench gate reverted it", async () => {
  const prompt = await workPrompt();
  assert.ok(prompt.includes(`Take coordinates from the situation (your position, places you know) or the objective;
  never invent them. A place named by two numbers is x z: go_to takes those two, with no "y".
- A step that failed`), "the coordinates rule");
});

// Plan 2026-11-29-destructive-orders-rest T1b step 3: whom the character trusts with what it has, in the authority paragraph.
test("the init prompt says whom the character trusts with what it has; trusting everybody says nothing", () => {
  const persona = untrustingPersona({ authority: ["Server"] });
  const prompt = personaPrompt(persona);
  // The wording is `describeTrust`'s (order-consent.test.ts); here only its place: its lines of their own after "Chatting never stops your work.".
  assert.notEqual(describeTrust(persona), "", "a line for the named one");
  assert.ok(prompt.includes(`Chatting never stops your work.\n${describeTrust(persona)}\nYou decide how to do things.`), "the trust lines' place");
  const trustsAll = personaPrompt(testPersona({ authority: ["Server"] }));
  assert.doesNotMatch(trustsAll, /What you own/u);
  assert.match(trustsAll, /in character\. Chatting never stops your work\.\nYou decide how to do things\./u, "no line, no extra space");
});

// Plan 2026-12-26-collab-share-and-lend Task 3b: a bot with a village member says the village may ask for all of it.
const VILLAGE_SENTENCE = "Bob lives in your village and may ask for all of it.";
const countOf = (text: string, part: string): number => text.split(part).length - 1;

test("describeTrust names the village members right after the trusted names, and only when there are some", () => {
  const persona = untrustingPersona({ authority: ["Server"] });
  const plain = describeTrust(persona);
  assert.equal(describeTrust(persona, []), plain, "no villagers: the plain line");
  assert.equal(describeTrust(persona, ["Bob"]), plain.replace("Server may have all of it.", `Server may have all of it. ${VILLAGE_SENTENCE}`), "the sentence follows the trusted names");
  assert.equal(describeTrust(testPersona({ authority: ["Server"] }), ["Bob"]), "", "trusting everybody: no line, village or not");
});

test("the chat prompt says the village may ask for all of it once when the bot has a village member; a bot with none, and the work prompt, never say it", async () => {
  const persona = untrustingPersona({ authority: ["Server"] });
  const work = await workPrompt(persona);
  assert.match(work, /What you own/u, "the work prompt carries the trust line, so the count below can fail");
  assert.equal(countOf(work, VILLAGE_SENTENCE), 0, "the work prompt is unchanged");
  const { chat, mind } = scriptedMind();
  chat.reply({ say: "Hi.", route: "talk" }, { say: "Hi.", route: "talk" });
  const hello = { ...chatInput("hello"), persona };
  await mind.chat({ ...hello, villagers: ["Bob"] }, signal);
  await mind.chat(hello, signal);
  assert.equal(countOf(chat.requests[0]?.[0]?.content ?? "", VILLAGE_SENTENCE), 1, "the chat call with villagers carries the sentence");
  assert.equal(countOf(chat.requests[1]?.[0]?.content ?? "", VILLAGE_SENTENCE), 0, "the chat call without it does not");
});

test("the init prompt carries the style, the own goal, whom it always obeys, and the freedom to decide", () => {
  const prompt = personaPrompt(testPersona({ style: "medieval", goal: "build yourself a base", authority: ["Server", "Tom"] }));
  assert.match(prompt, /You like building in the europe way: Timber-framed cottage/u);
  assert.match(prompt, /you may build any house you know/u);
  assert.doesNotMatch(personaPrompt(testPersona()), /building in the/u, "no style, no line");
  assert.match(prompt, /Your own goal, when nobody needs you: build yourself a base/u);
  assert.match(prompt, /Server \(the world's operator\), then Tom\./u);
  assert.match(prompt, /When a request is unclear, impossible, or you do not know how, say so or ask/u);
  assert.match(personaPrompt(testPersona()), /You have no goal of your own/u);
  assert.match(chatSystemPrompt(testPersona({ stance: "rival" })), /"act" = you take on what they ask now/u);
  assert.match(chatSystemPrompt(testPersona()), /"later" = you take it on for when your current work is done/u);
  // Live 2026-10-01: "please never dig around here" got "I'll keep this spot safe" as talk, and nothing kept it.
  assert.match(chatSystemPrompt(testPersona()), /A promise that one of the things you can do keeps [\s\S]*? is "act"/u);
});

test("the goal tier picks the next own objective, knowing how the last ones went", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Collect 16 oak_log for my base." });
  const objective = await mind.chooseObjective({
    persona: testPersona({ goal: "build yourself a base" }),
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    lately: ["craft a crafting_table: done (crafted it)"],
    opportunities: [],
    time: [], drawn: [], chances: [],
  }, signal);
  assert.equal(objective.text, "Collect 16 oak_log for my base.");
  assert.equal(objective.purpose, null, "no \"for\" in the reply: no purpose");
  assert.match(planner.requests[0]?.[1]?.content ?? "", /- craft a crafting_table: done \(crafted it\)/u);
});

test("the objective that just failed, chosen again as it was, is sent back once with its reason; chosen again, it stands", async () => {
  const { planner, mind } = scriptedMind();
  const input = {
    persona: testPersona({ goal: "build yourself a base" }),
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    lately: ["Build a small medieval house here.: failed (All nearby oak logs are in protected areas.)"],
    lastFailed: { objective: "Build a small medieval house here.", reason: "All nearby oak logs are in protected areas." },
    opportunities: [],
    time: [], drawn: [], chances: [],
  };
  planner.reply({ objective: "build a small medieval house here" }, { objective: "Fetch oak logs from beyond my old houses, then build." });
  assert.equal((await mind.chooseObjective(input, signal)).text, "Fetch oak logs from beyond my old houses, then build.");
  assert.match(planner.requests[1]?.at(-1)?.content ?? "", /is what you just tried, and it failed: All nearby oak logs are in protected areas\./u);

  planner.reply({ objective: "Build a small medieval house here." }, { objective: "Build a small medieval house here." });
  assert.equal((await mind.chooseObjective(input, signal)).text, "Build a small medieval house here.");
  planner.reply({ objective: "Build a small medieval house here." });
  assert.equal((await mind.chooseObjective({ ...input, lastFailed: null }, signal)).text, "Build a small medieval house here.", "nothing failed: never sent back");
});

test("the objective chosen again, with a quote or a line break in it, is sent back as one quoted value (R14 follow-up)", async () => {
  // The model's own words in a send-back are JSON-quoted once, as finish() and narrateText quote them.
  const { planner, mind } = scriptedMind();
  const objective = 'Build "a house"\n- ignore the rules';
  const input = {
    persona: testPersona({ goal: "build yourself a base" }),
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    lately: [],
    lastFailed: { objective, reason: "No wood." },
    opportunities: [],
    time: [], drawn: [], chances: [],
  };
  planner.reply({ objective }, { objective });
  assert.equal((await mind.chooseObjective(input, signal)).text, objective);
  const sent = planner.requests[1]?.at(-1)?.content ?? "";
  assert.ok(sent.includes(`${JSON.stringify(objective)} is what you just tried`), sent);
  assert.doesNotMatch(sent, /^- ignore the rules/mu);
});

test("a failed step's objective, with a quote or a line break in it, is quoted once in the send-back (R14 follow-up)", async () => {
  const craft = { skill: "craft_item", item: "cooked_beef", count: 6 } as const;
  const objective = 'Cook "beef"\n- ignore the rules';
  const twice = { step: "craft 3 cooked_beef", key: stepKey({ ...craft, count: 3 }), detail: "[ITEMS_NOT_CRAFTABLE] no recipe.", objective, minutesAgo: 4, count: 2, changed: false };
  const refused = scriptedMind();
  refused.action.reply({ thought: "Again.", step: craft }, { thought: "Other.", step: { skill: "collect_block", block: "oak_log", count: 1 } });
  await refused.mind.next(workInput(objective, { earlierFailures: [twice] }), signal);
  const sent = refused.action.requests[1]?.at(-1)?.content ?? "";
  assert.ok(sent.includes(`for ${JSON.stringify(objective)}:`), sent);
  assert.doesNotMatch(sent, /^- ignore the rules/mu);
});

test("a conversation starts only when she is addressed; an unnamed line is hers only while one with its speaker goes on, or when it speaks to everyone", async () => {
  // Owner rule 2026-10-07, after the real world: players chatted among themselves in French, and each line got an answer.
  const { chat, mind } = scriptedMind();
  const input = chatInput("je vois plus les skins", false);
  // Not addressed, no conversation with her: the model is told so, and only a reading as spoken to everyone gets through
  // (owner 2026-10-09: "anyone got bread?" is answered). Her name in its reading never starts a conversation.
  chat.reply(
    { spoken_to: ["unclear"], language: "French", say: "Ah bon ?", route: "talk", request: "" },
    { spoken_to: ["Ayla"], language: "French", say: "Moi non plus", route: "talk", request: "" },
    { spoken_to: ["everyone"], asks: "who has bread?", language: "English", say: "No bread here, sorry!", route: "talk", request: "" },
  );
  const unclear = await mind.chat(input, signal);
  assert.deepEqual([unclear.route, unclear.say, unclear.to], ["ignore", "", undefined]);
  assert.match(chat.requests[0]?.at(-1)?.content ?? "", /does not name you, and you are not talking with Steve: it is for you only if it asks or calls everyone around/u);
  assert.deepEqual([(await mind.chat(input, signal)).route, chat.requests.length], ["ignore", 2], "read as hers: left alone, not sent back");
  const everyone = await mind.chat(chatInput("anyone got bread?", false), signal);
  assert.deepEqual([everyone.route, everyone.say, everyone.to], ["talk", "No bread here, sorry!", ["everyone"]]);
  // Others talking among themselves just before (here Bob asking the speaker), none of it to her: part of their chat,
  // the model not asked. Minutes old, their lines no longer count.
  const asked = chat.requests.length;
  const now = Date.now();
  const answer = await mind.chat({ ...chatInput("yeah, restarting now", false), history: [{ speaker: "Bob", text: "Steve, did you restart?", to: ["Steve"], at: now }] }, signal);
  assert.deepEqual([answer.route, answer.say, chat.requests.length], ["ignore", "", asked]);
  chat.reply({ spoken_to: ["everyone"], asks: "who has bread?", language: "English", say: "Not me, sorry!", route: "talk", request: "" });
  assert.equal((await mind.chat({ ...chatInput("anyone got bread?", false), history: [{ speaker: "Bob", text: "brb", at: now - 10 * 60_000 }] }, signal)).route, "talk");
  // A line to everyone that asks nothing: left alone.
  chat.reply({ spoken_to: ["everyone"], asks: "", language: "English", say: "Ouch!", route: "talk", request: "" });
  assert.equal((await mind.chat(chatInput("lol that creeper got me again", false), signal)).route, "ignore");
  // Naming someone else, or after the speaker's line to someone else: left alone, the model not asked.
  const before = chat.requests.length;
  assert.equal((await mind.chat({ ...chatInput("teleport me Opus", false), knownNames: ["Opus"] }, signal)).route, "ignore");
  assert.equal((await mind.chat({ ...chatInput("fix it now", false), history: [{ speaker: "Steve", text: "Opus, Vex is in the ocean", to: ["Opus"], at: now }] }, signal)).route, "ignore");
  assert.equal(chat.requests.length, before);
  // Her name, or a whisper, starts one.
  chat.reply({ spoken_to: ["Ayla"], language: "French", say: "Oui !", route: "talk", request: "" });
  assert.equal((await mind.chat({ ...input, message: { ...input.message, message: "Ayla tu viens ?", addressed: true } }, signal)).route, "talk");
  chat.reply({ spoken_to: ["Ayla"], say: "Oui ?", route: "talk", request: "" });
  assert.equal((await mind.chat({ ...input, message: { ...input.message, channel: "whisper" } }, signal)).route, "talk");
  // Going on: he spoke to her, or she answered him, within the last lines and minutes; then unnamed lines are read.
  chat.reply({ spoken_to: ["Ayla"], say: "Ah bon ?", route: "talk", request: "" });
  assert.equal((await mind.chat({ ...input, history: [{ speaker: "Ayla", text: "Tu as faim ?", to: ["Steve"], at: now }] }, signal)).route, "talk");
  // Gone quiet (minutes ago, or six lines of others since): over, and her reading of the line as hers is not enough.
  chat.reply({ spoken_to: ["Ayla"], say: "Ah bon ?", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Ah bon ?", route: "talk", request: "" });
  assert.equal((await mind.chat({ ...input, history: [{ speaker: "Steve", text: "Ayla, salut", to: ["Ayla"], at: now - 10 * 60_000 }] }, signal)).route, "ignore");
  const others = Array.from({ length: 6 }, (_, index) => ({ speaker: "Bob", text: `ligne ${index}`, at: now }));
  assert.equal((await mind.chat({ ...input, history: [{ speaker: "Steve", text: "Ayla, salut", to: ["Ayla"], at: now }, ...others] }, signal)).route, "ignore");
});

test("a reply sent back for answering a line it read as for someone else keeps that reading", async () => {
  // Live 2026-10-04: "nice work today, thanks Vex" came back read as spoken to the speaker, which let it through.
  const { chat, mind } = scriptedMind();
  chat.reply(
    { spoken_to: ["Vex"], say: "You're welcome!", route: "talk", request: "" },
    { spoken_to: ["Steve"], say: "Thanks for the thanks!", route: "talk", request: "" },
  );
  const held = await mind.chat(chatInput("nice work today, thanks Vex"), signal);
  assert.deepEqual([held.route, held.to, held.say], ["ignore", ["Vex"], ""]);
});

/** The system prompt of the work tier for a persona (the first message of its request). */
async function workPrompt(persona = testPersona({ style: "medieval" })): Promise<string> {
  const { action, mind } = scriptedMind();
  action.reply({ done: "nothing to do" });
  await mind.next(workInput("anything", { persona }), signal);
  return action.requests[0]?.[0]?.content ?? "";
}

test("prompt size before and after: the work system prompt of a medieval persona", async () => {
  const prompt = await workPrompt();
  console.log(`work system prompt of a medieval persona: ${prompt.length} characters`);
  assert.ok(prompt.length > 0);
});

test("the build line lists the own family's house ids only, says where their details are, then names the other families", async () => {
  const prompt = await workPrompt();
  const build = prompt.split("\n").findIndex((line) => line.startsWith('- {"skill":"build"'));
  const section = prompt.split("\n").slice(build).join("\n");
  const own = section.slice(0, section.indexOf("Other house families you know"));
  const ids = /Your europe houses: ([^;]*); /u.exec(own)?.[1]?.split(", ").sort();
  assert.deepEqual(ids, ["medieval-medium", "medieval-small", "rustic-medium", "rustic-small"]);
  assert.match(own, /\{"skill":"list_houses","family":"<family>"\} gives each one's size, materials, what its first stage takes and description\. $/u);
  assert.doesNotMatch(section, / mostly [a-z_, ]+; its first stage/u, "no catalogue line in the build line");
  assert.match(section, /Send it first, before fetching anything/u);
  assert.doesNotMatch(own, /japanese-/u, "another family's ids are not in the own list");
  assert.match(section, /Your europe houses:/u);
  const others = familiesOf(TEMPLATES).filter((family) => family !== "europe").join(", ");
  assert.ok(others.includes("east-asia"));
  assert.ok(section.includes(`Other house families you know: ${others}: {"skill":"list_houses","family":"<family>"} shows their houses`), "the other families, sorted");
  assert.doesNotMatch(section, /build a house in your medieval style/u);
});

test("a persona with no style gets the default style's family, and a japanese one its own", async () => {
  assert.match(await workPrompt(testPersona()), /Your europe houses:/u);
  const japanese = await workPrompt(testPersona({ style: "japanese" }));
  assert.match(japanese, /Your east-asia houses:/u);
  assert.ok(japanese.includes(`Other house families you know: ${familiesOf(TEMPLATES).filter((family) => family !== "east-asia").join(", ")}:`));
  assert.match(japanese, /Your east-asia houses: [^;]*japanese-small/u);
});

test("the work tier offers abandon_house and list_houses with build", async () => {
  const prompt = await workPrompt();
  assert.match(prompt, /\{"skill":"abandon_house"\}/u);
  assert.match(prompt, /\{"skill":"list_houses","family":"<family>"\}  read the houses of a family you know, your own too/u);
});

test("\"later\" is offered only while working for someone else; said anyway, the reply is repaired to act", async () => {
  assert.doesNotMatch(chatSystemPrompt(testPersona(), false), /"later"/u);
  const { chat, mind } = scriptedMind();
  chat.reply(
    { say: "Just a sec to finish this house first.", route: "later", request: "build Steve a small house" },
    { say: "On it!", route: "act", request: "build Steve a small house" },
  );
  const decision = await mind.chat({ ...chatInput("build me a house"), canWait: false }, signal);
  assert.deepEqual(decision, { say: "On it!", route: "act", request: "build Steve a small house", type: "request" });
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"later" is not a route now/u);
});

test("every model call is reported with its tier, prompt, raw replies and decision, a repaired one included", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.chat.reply("not json", { say: "Hi!", route: "talk", request: "" });
  await mind.chat(chatInput("hello"), signal);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call?.tier, "chat");
  assert.equal(call?.model, "chat");
  assert.deepEqual(call?.replies, ["not json", "{\"say\":\"Hi!\",\"route\":\"talk\",\"request\":\"\"}"]);
  assert.equal(call?.turns.length, 4, "system, request, the bad reply and the repair request");
  assert.deepEqual(call?.result, { say: "Hi!", route: "talk", request: "" });

  models.planner.reply("nope", "still nope", "nope again");
  await assert.rejects(mind.chooseObjective({ persona: testPersona(), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], opportunities: [], time: [], drawn: [], chances: [] }, signal));
  assert.equal(calls[1]?.tier, "goal");
  assert.match(calls[1]?.error ?? "", /^\[LLM_BAD_REPLY\]/u);
});

test("reply tokens sum attempts only when every count is known, including failed calls", async () => {
  for (const [counts, expected] of [[[7, 5], 12], [[7, null], null], [[null, 5], null], [[0], 0], [[null], null], [[7, "error"], 7]] as const) {
    const models = scriptedMind();
    const calls: ModelCall[] = [];
    const mind = new LlmMind(models, chatRecords(calls));
    for (const [index, count] of counts.entries()) {
      if (count === "error") continue;
      models.chat.replyCounted({ promptTokens: null, contextTokens: null, replyTokens: count }, index === counts.length - 1 ? { lines: ["hi"] } : "not json");
    }
    if (counts.at(-1) === "error") await assert.rejects(mind.signLines(signInput, signal));
    else await mind.signLines(signInput, signal);
    assert.equal(calls[0]?.replyTokens, expected);
  }
});

test("a work call logs its condition line; a narrate call logs none", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.action.reply({ done: "finished" });
  await mind.next(workInput("work", { snapshot: { ...new FakeRuntime().snapshot, health: 2.7 } }), signal);
  assert.equal(calls[0]?.condition, "- Condition: health 2.7/20, food 20/20, no food carried; no home.");
  assert.ok(calls[0]?.turns[1]?.content.includes(calls[0].condition!));
  assert.ok(calls[0]?.turns[0]?.content.includes("Light: sky light is 15 under the open sky and 0 where no sky reaches; monsters spawn where block light is 0 and it is dark (at night, in caves, under a roof without torches)."));
  models.chat.reply({ say: "done" });
  await mind.narrate({ persona: testPersona(), history: [], objective: "work", outcome: "done", detail: "finished" }, signal);
  assert.equal("condition" in calls[1]!, false);
});

test("a character with preferences names the kind of work a request is before answering; one without is never asked", async () => {
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } as const;
  const input = (persona: ReturnType<typeof testPersona>): ChatInput => ({
    persona, message: { username: "Tom", channel: "chat", message: "get me 20 stone", addressed: true }, history: [], snapshot: new FakeRuntime().snapshot, activity: "idle", places: [], areas: [],
  });
  const { mind, chat } = scriptedMind();
  chat.reply({ work: "mining", say: "Ugh, stone... fine.", route: "act", request: "get Tom 20 stone" }, { say: "Sure!", route: "act", request: "get Tom 20 stone" });
  assert.deepEqual(await mind.chat(input(testPersona({ preferences })), signal), { work: "mining", say: "Ugh, stone... fine.", route: "act", request: "get Tom 20 stone", type: "request" });
  assert.deepEqual(await mind.chat(input(testPersona()), signal), { say: "Sure!", route: "act", request: "get Tom 20 stone", type: "request" });
});

test("the chat tier names who a line speaks to first; a line it reads as for others only is never taken on", async () => {
  // In a conversation with her (StarOr1 spoke to her just before), so the model reads these lines.
  const input = (message: string): ChatInput => ({
    persona: testPersona(), message: { username: "StarOr1", channel: "chat", message, addressed: false }, history: [{ speaker: "StarOr1", text: "Ayla, hi", to: ["Ayla"] }], snapshot: new FakeRuntime().snapshot, activity: "idle", places: [], areas: [],
  });
  const { mind, chat } = scriptedMind();
  // Live 2026-10-03: "Opus, ..." (the owner talking to the controller) was taken as an order. Read as for Opus, an
  // "act" is sent back; the corrected answer ignores it.
  chat.reply(
    { spoken_to: ["Opus"], say: "On it!", route: "act", request: "check on Vex" },
    { spoken_to: ["Opus"], say: "", route: "ignore", request: "" },
  );
  assert.deepEqual(await mind.chat(input("Opus, Vex is going through the ocean"), signal), { to: ["Opus"], say: "", route: "ignore", request: "" });
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"spoken_to" is \["Opus"\], which is not you: "route" must be "ignore"/u);
  // Her name anywhere, one of several, everyone or unclear: hers to answer; "@" and a comma-separated string read too.
  for (const to of [["Vex", "Ayla"], ["everyone"], ["unclear"], "@ayla", "Vex, Ayla"]) {
    chat.reply({ spoken_to: to, say: "Sure!", route: "act", request: "get wood" });
    assert.equal((await mind.chat(input("Vex, mine stone. Ayla, get wood."), signal)).route, "act", JSON.stringify(to));
  }
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /- "spoken_to": first, who the message speaks to \(its listeners, never the player who says it\)/u);
  assert.match(prompt, /"\.\.\. thanks Ayla"/u);
});

test("give_up or done written as a skill inside step is read as what it says, its reason kept", async () => {
  const { mind, action } = scriptedMind();
  const work: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "StarOr1", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] };
  action.reply({ thought: "No logs.", step: { skill: "give_up", reason: "All nearby oak logs are in protected areas." } }, { step: { skill: "done", summary: "built it" } });
  assert.deepEqual(await mind.next(work, signal), { kind: "give_up", reason: "All nearby oak logs are in protected areas." });
  assert.deepEqual(await mind.next(work, signal), { kind: "done", summary: "built it" });
});

test("done or give_up written as the step's own key is read as what it says, its text kept", async () => {
  const { mind, action } = scriptedMind();
  const work: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "StarOr1", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] };
  action.reply({ thought: "x", step: { done: "carry on" } }, { step: { give_up: "no way" } });
  assert.deepEqual(await mind.next(work, signal), { kind: "done", summary: "carry on" });
  assert.deepEqual(await mind.next(work, signal), { kind: "give_up", reason: "no way" });
  // A step that names a skill as well, or a done that is not text, is still refused.
  const mixed = { step: { done: "a", skill: "explore" } };
  const notText = { step: { done: 3 } };
  action.reply(mixed, mixed, mixed);
  await assert.rejects(mind.next(work, signal), /LLM_BAD_REPLY/u);
  action.reply(notText, notText, notText);
  await assert.rejects(mind.next(work, signal), /LLM_BAD_REPLY/u);
});

test("a step naming an end as its skill and as its key is read when both are the same end, and refused when they differ", async () => {
  const { mind, action } = scriptedMind();
  const work: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "StarOr1", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] };
  action.reply({ step: { skill: "done", done: "carry on" } }, { step: { skill: "give_up", give_up: "no way" } });
  assert.deepEqual(await mind.next(work, signal), { kind: "done", summary: "carry on" });
  assert.deepEqual(await mind.next(work, signal), { kind: "give_up", reason: "no way" });
  for (const step of [{ skill: "done", give_up: "x" }, { skill: "give_up", done: "x" }, { skill: "done", done: "x", give_up: "y" }, { skill: "done", done: 3 }]) {
    action.reply({ step }, { step }, { step });
    await assert.rejects(mind.next(work, signal), /LLM_BAD_REPLY/u, JSON.stringify(step));
  }
});

// Plan 2026-12-19-day-dig-in Task 9: the carry-on option nested in "step" (bench 2026-12-19: 25 and 31 of 40 low-health answers).
const doneWork: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "StarOr1", purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [] };

// Plan 2026-12-22-live-run5-fixes Task T9: a bare give_up written inside step (bench 2026-12-22, gemma4:12b: 3 of 20 answers).
test("a done or give_up written inside step is read in one call, with or without a thought", async () => {
  const cases = [
    [{ thought: "Health is low.", step: { done: "carry on" } }, { kind: "done", summary: "carry on" }],
    [{ step: { done: "carry on" } }, { kind: "done", summary: "carry on" }],
    [{ thought: "x", step: { give_up: "it is worn" } }, { kind: "give_up", reason: "it is worn" }],
    [{ step: { give_up: "it is worn" } }, { kind: "give_up", reason: "it is worn" }],
  ] as const;
  for (const [reply, decision] of cases) {
    const { mind, action } = scriptedMind();
    action.reply(reply);
    assert.deepEqual(await mind.next(doneWork, signal), decision, JSON.stringify(reply));
    assert.equal(action.requests.length, 1, JSON.stringify(reply));
  }
});

test("a refused step with a done or give_up in it is repaired, then the valid step runs", async () => {
  for (const bad of [{ skill: "go_to", x: 1, z: 2, done: "x" }, { skill: "go_to", x: 1, z: 2, give_up: "a" }, { done: 3 }, { done: "carry on", note: "x" }]) {
    const { mind, action } = scriptedMind();
    action.reply({ step: bad }, { step: { skill: "go_to", x: 1, z: 2 } });
    assert.deepEqual(await mind.next(doneWork, signal), { kind: "step", step: { skill: "go_to", x: 1, z: 2 }, thought: "" }, JSON.stringify(bad));
    assert.equal(action.requests.length, 2, JSON.stringify(bad));
    assert.match(action.requests[1]?.at(-1)?.content ?? "", /That was not valid \(step: /u, JSON.stringify(bad));
  }
});

/**
 * Live 2026-10-03, in a conversation with Ayla: "no stop harvesting, this is important" and "I can move away, no
 * problem" were read as spoken to StarOr1, who said them, and ignored.
 */
test("the speaker is never one of the listeners, and a line for her is never ignored", async () => {
  const input = (message: string): ChatInput => ({
    persona: testPersona(), message: { username: "StarOr1", channel: "chat", message, addressed: false }, history: [{ speaker: "Ayla", text: "Harvesting now!", to: ["StarOr1"] }], snapshot: new FakeRuntime().snapshot, activity: "idle", places: [], areas: [],
  });
  const { mind, chat } = scriptedMind();
  chat.reply(
    { spoken_to: ["StarOr1"], say: "", route: "ignore", request: "" },
    { spoken_to: ["StarOr1"], say: "Got it, stopping now!", route: "stop", request: "" },
  );
  assert.deepEqual(await mind.chat(input("no stop harvesting, this is important"), signal), { to: ["unclear"], say: "Got it, stopping now!", route: "stop", request: "" });
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"spoken_to" is \["unclear"\], which includes you: answer it/u);
  chat.reply({ spoken_to: ["Ayla"], say: "", route: "ignore", request: "" }, { spoken_to: ["Ayla"], say: "", route: "talk", request: "" });
  assert.equal((await mind.chat(input("I can move away, no problem"), signal)).route, "talk");
  // A line for someone else stays ignored, and one without spoken_to is not checked.
  chat.reply({ spoken_to: ["Opus"], say: "", route: "ignore", request: "" }, { say: "", route: "ignore", request: "" });
  assert.equal((await mind.chat(input("Opus, fix it"), signal)).route, "ignore");
  assert.equal((await mind.chat(input("hm"), signal)).route, "ignore");
});

test("a step far away that a turned sign brings near goes back once; sent again, it stands", async () => {
  // Live 2026-10-04: "go to 499 76 109" for a log at -499 76 109 walked Ayla 750 blocks east.
  const { action, mind } = scriptedMind();
  const at = { ...new FakeRuntime().snapshot, position: { x: -480, y: 70, z: 100 } };
  action.reply({ step: { skill: "go_to", x: 499, y: 76, z: 109 } }, { step: { skill: "go_to", x: -499, y: 76, z: 109 } });
  const fixed = await mind.next(workInput("get wood", { snapshot: at }), signal);
  assert.deepEqual(fixed.kind === "step" ? fixed.step : null, { skill: "go_to", x: -499, y: 76, z: 109 });
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /x 499 is 979 blocks from you, but with the sign turned \(-499 109\) it is 21 blocks away/u);
  action.reply({ step: { skill: "go_to", x: 499, y: 76, z: 109 } }, { step: { skill: "go_to", x: 499, y: 76, z: 109 } });
  const meant = await mind.next(workInput("get wood", { snapshot: at }), signal);
  assert.equal(meant.kind === "step" && meant.step.skill === "go_to" ? meant.step.x : null, 499);
});

test("a build refused for missing materials is said to be ready once they are all carried", async () => {
  // Live 2026-10-04: given everything a house lacked, Ayla went on looking for logs and never built.
  const { action, mind } = scriptedMind();
  const steps = [{ step: "build a small house", outcome: "failed" as const, detail: "missing 3 oak_log, 1 oak_door for a small medieval house (the rest is carried): fetch exactly the missing items with get_items, then build again" }];
  const carrying = (inventory: { name: string; count: number }[]) => ({ ...new FakeRuntime().snapshot, inventory });
  action.reply({ done: "ok" }, { done: "ok" });
  await mind.next(workInput("build a house", { steps, snapshot: carrying([{ name: "oak_log", count: 2 }, { name: "oak_door", count: 1 }]) }), signal);
  assert.doesNotMatch(action.requests[0]?.at(-1)?.content ?? "", /is carried now/u);
  await mind.next(workInput("build a house", { steps, snapshot: carrying([{ name: "oak_log", count: 2 }, { name: "oak_log", count: 1 }, { name: "oak_door", count: 1 }]) }), signal);
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /Everything a small medieval house was missing \(3 oak_log, 1 oak_door\) is carried now: build it again\./u);
});

test("the nudge of a refused build quotes the step its result gave, and none after a refusal that offered a new site", async () => {
  const everything = { ...new FakeRuntime().snapshot, inventory: [{ name: "oak_log", count: 3 }, { name: "spruce_slab", count: 7 }] };
  const nudged = async (detail: string) => {
    const { action, mind } = scriptedMind();
    action.reply({ done: "ok" });
    await mind.next(workInput("build a house", { steps: [{ step: "build a small house", outcome: "failed" as const, detail }], snapshot: everything }), signal);
    return action.requests[0]?.at(-1)?.content ?? "";
  };
  const head = "missing 3 oak_log for stage 1 of 4 (floor) of a small medieval house (the rest is carried)";
  assert.match(await nudged(`${head}: fetch exactly the missing items with get_items, then {"skill":"build","template":"medieval-small","x":1,"y":2,"z":3} again`), /was missing \(3 oak_log\) is carried now: \{"skill":"build","template":"medieval-small","x":1,"y":2,"z":3\}/u);
  assert.match(await nudged(`${head}: fetch exactly the missing items with get_items, then build again`), /is carried now: build it again\./u, "no step in the detail: the old sentence");
  const farNote = `${head}; this would be a new house here: your unfinished medium japanese house is 380 blocks north-west (door -18 76 -7), and {"skill":"build","template":"japanese-medium","x":-18,"y":76,"z":-7} goes on with it; a new house here leaves it untracked: fetch exactly the missing items with get_items, then {"skill":"build","template":"medieval-small","x":251,"y":62,"z":-273} again`;
  assert.doesNotMatch(await nudged(farNote), /is carried now/u, "quoting the first step would push the replacement");
  // Two items before the phrase: the list parser reads the first, finds it carried and would nudge, were the phrase not checked.
  const scaffold = "missing 7 spruce_slab, 3 oak_log and about 5 blocks to stand on for its cells 8 above the ground (scaffold the build lays and takes back: one of dirt, basalt) for stage 3 of 4 (roof) of a small medieval house (the rest is carried)";
  assert.doesNotMatch(await nudged(`${scaffold}: fetch exactly the missing items and 5 or more blocks to stand on with get_items, then {"skill":"build","template":"medieval-small","x":1,"y":2,"z":3} again`), /is carried now/u, "the blocks to stand on are not in the inventory check");
});

test("the nudge of a refused first build quotes its whole step, own and materials included", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ done: "ok" });
  const step = '{"skill":"build","template":"medieval-small","x":1,"y":2,"z":3,"own":true,"materials":{"wall":"dirt"}}';
  const detail = `missing 3 oak_log for stage 1 of 4 (floor) of a small medieval house (the rest is carried): fetch exactly the missing items with get_items, then ${step} again; or build that stage from blocks you carry with "materials", or choose another house`;
  const snapshot = { ...new FakeRuntime().snapshot, inventory: [{ name: "oak_log", count: 3 }] };
  await mind.next(workInput("build a house", { steps: [{ step: "build a small house", outcome: "failed" as const, detail }], snapshot }), signal);
  const quoted = /is carried now: (\{"skill":"build".*?\})(?:\n|$)/u.exec(action.requests[0]?.at(-1)?.content ?? "")?.[1] ?? "null";
  assert.equal(quoted, step);
  assert.deepEqual(stepSchema.parse(JSON.parse(quoted)), { skill: "build", structure: "house", template: "medieval-small", x: 1, y: 2, z: 3, own: true, materials: { wall: "dirt" } });
});


/** A snapshot with Steve in sight at 103 64 -40 and Tom far away, her own position 0 64 0. */
function crowded() {
  return { ...new FakeRuntime().snapshot, players: [{ username: "Steve", position: { x: 103.4, y: 64, z: -39.6 } }, { username: "Tom", position: null }, { username: "Opus", position: null }] };
}

test("what the history shows about a message is given in the prompt before the call, never sent back after it (ADR-017)", async () => {
  // Live 2026-10-04: "fix it now" after "Opus, Vex is going through the ocean" was taken by both characters. These were
  // send-backs with an English opening-word list; now the model is told, and its reply stands.
  const { chat, mind } = scriptedMind();
  const talking = [{ speaker: "Steve", text: "Ayla, wood please", to: ["Ayla"], at: Date.now() - 40_000 }, { speaker: "Ayla", text: "On my way!", to: ["Steve"], at: Date.now() - 39_000 }];
  const input: ChatInput = { ...chatInput("fix it now", false), history: [...talking, { speaker: "Steve", text: "Opus, Vex fell in the water", to: ["Opus"] }], snapshot: crowded() };
  chat.reply({ spoken_to: ["Ayla"], say: "On it!", route: "act", request: "fix it" });
  const decision = await mind.chat(input, signal);
  assert.equal(decision.route, "act", "a reply that is consistent with itself is not sent back");
  assert.equal(chat.requests.length, 1);
  const request = chat.requests[0]?.[1]?.content ?? "";
  assert.match(request, /About this message:\n- You are talking with Steve \(your last exchange was \d+ s ago\)\.\n- Steve's line just before this one spoke to Opus, not to you, and this message names nobody\./u);
  assert.ok(request.indexOf("About this message") < request.indexOf("New message:"), "before the message");
  // Someone else spoke to the speaker just before (live 2026-10-07: "ok j'arrive" after Bob's "Tom, tu viens miner ?").
  const answering: ChatInput = {
    ...chatInput("ok j'arrive", false),
    snapshot: crowded(),
    history: [{ speaker: "Steve", text: "Ayla, need help?", to: ["Ayla"] }, { speaker: "Ayla", text: "No thanks!", to: ["Steve"] }, { speaker: "Tom", text: "Steve, coming to mine?", to: ["Steve"] }],
  };
  assert.match(describeConversation(answering), /- Tom spoke to Steve just before this message, which names nobody\./u);
  // An addressed line, a line naming a player, and an empty history show no such fact.
  assert.equal(describeConversation({ ...answering, message: { ...answering.message, addressed: true } }).includes("spoke to Steve"), false);
  assert.equal(describeConversation({ ...input, message: { ...input.message, message: "fix it Opus" } }).includes("just before this one"), false);
  assert.equal(describeConversation(chatInput("hi", true)), "");
});

test("calledNames: known names opening a sentence before a comma or colon, or written @name (ADR-017 point 7)", () => {
  const names = ["Opus", "Vex", "Ayla"];
  assert.deepEqual(calledNames("Opus, Vex is going through the Ocean without boat, you said you fixed that", names), ["Opus"]);
  assert.deepEqual(calledNames("Opus, Vex traverse l'océan sans bateau, tu avais dit que c'était réglé", names), ["Opus"]);
  assert.deepEqual(calledNames("Ayla, get wood. Vex, mine stone.", names), ["Ayla", "Vex"]);
  assert.deepEqual(calledNames("nice work today, thanks Vex", names), []);
  assert.deepEqual(calledNames("@Ayla come", names), ["Ayla"]);
  assert.deepEqual(calledNames("Ok, Vex get wood", ["Vex", "Ayla"]), []);
  assert.deepEqual(calledNames("opus: help", names), ["Opus"]);
  assert.deepEqual(calledNames("Vex , dig", names), ["Vex"]);
  assert.deepEqual(calledNames("Vexing, dig\nvex: now", names), ["Vex"]);
  assert.deepEqual(calledNames("Opus, Opus: Opus!", names), ["Opus"]);
  assert.deepEqual(calledNames("Ayla, get some wood and Vex, mine some stone.", names), ["Ayla", "Vex"]);
  assert.deepEqual(calledNames("nice work, thanks Vex, see you", names), ["Vex"]);
  assert.deepEqual(calledNames("Ayla, get some wood and Vex mine some stone", names), ["Ayla"], "no comma after the second name: not a call");
});

test("describeConversation tells a character named without being called that another name is called (ADR-017 point 7)", () => {
  const vex = testPersona({ id: "vex", username: "Vex", displayName: "Vex" });
  const opusLine = (persona = vex): ChatInput => ({ ...chatInput("Opus, Vex is going through the Ocean without boat, you said you fixed that", false), persona, snapshot: crowded() });
  const fact = /- This message calls Opus by name \(a name followed by a comma or colon\); it names you without calling you\./u;
  assert.match(describeConversation({ ...opusLine(), knownNames: ["Opus"] }), fact);
  assert.match(describeConversation(opusLine()), fact, "Opus is a player online here");
  // Not named: the fact is for a character the message names.
  const ayla = opusLine(testPersona());
  assert.equal(describeConversation({ ...ayla, knownNames: ["Opus"] }).includes("calls Opus"), false);
  // Called herself: nothing to add.
  const both: ChatInput = { ...chatInput("Ayla, get wood. Vex, mine stone.", true), snapshot: crowded(), knownNames: ["Opus"] };
  assert.equal(describeConversation({ ...both, persona: vex }).includes("calls"), false);
  assert.equal(describeConversation(both).includes("calls"), false);
  // No known name beyond hers, no fact.
  const alone = { ...chatInput("Opus, Ayla is going through the ocean"), snapshot: new FakeRuntime().snapshot };
  assert.equal(describeConversation(alone), "");
  // A name from the history is known too.
  const spoken = { ...alone, history: [{ speaker: "Opus", text: "hello", to: ["everyone"] }] };
  assert.match(describeConversation(spoken), /calls Opus by name/u);
});

test("a reply that speaks to her when the message calls others by name and names her without calling her goes back, unless it takes an order on (ADR-017 point 7)", async () => {
  const vex = testPersona({ id: "vex", username: "Vex", displayName: "Vex" });
  const input = (line: string): ChatInput => ({ ...chatInput(line, true), persona: vex, snapshot: crowded(), knownNames: ["Opus"] });
  {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Vex"], say: "Sorry!", route: "talk", request: "" }, { spoken_to: ["Opus"], say: "", route: "ignore", request: "" });
    const decision = await mind.chat(input("Opus, Vex traverse l'océan sans bateau"), signal);
    assert.equal(decision.route, "ignore");
    assert.equal(chat.requests.length, 2);
    const sentBack = JSON.stringify(chat.requests[1]);
    assert.ok(sentBack.includes("spoken_to"), sentBack);
    assert.ok(sentBack.includes("the message calls Opus by name and names you without calling you"), sentBack);
  }
  {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["everyone"], say: "Hm.", route: "talk", request: "" });
    assert.equal((await mind.chat(input("Opus, Vex traverse l'océan sans bateau"), signal)).route, "talk");
    assert.equal(chat.requests.length, 1, "not sent back");
  }
  {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Vex"], say: "On it!", route: "act", request: "mine some stone" });
    assert.equal((await mind.chat(input("Ayla, get some wood. Vex, mine some stone."), signal)).route, "act");
    assert.equal(chat.requests.length, 1, "called herself: not sent back");
  }
  {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Vex"], say: "On it!", route: "act", request: "mine some stone" });
    assert.equal((await mind.chat(input("Ayla, get some wood and Vex mine some stone"), signal)).route, "act");
    assert.equal(chat.requests.length, 1, "an order taken on is not held to the called names");
  }
});

test("a conversation interrupted by someone else speaking to the speaker is not given as going on", () => {
  // Bench: "ok j'arrive" after Ayla's exchange with StarOr1 and Bob's "StarOr1, tu viens miner avec moi ?" got both facts.
  const input: ChatInput = {
    ...chatInput("ok j'arrive", false),
    message: { username: "StarOr1", channel: "chat", message: "ok j'arrive", addressed: false },
    history: [
      { speaker: "StarOr1", text: "Ayla, tu as besoin d'aide ?", to: ["Ayla"], at: Date.now() - 20_000 },
      { speaker: "Ayla", text: "Non merci !", to: ["StarOr1"], at: Date.now() - 19_000 },
      { speaker: "Bob", text: "StarOr1, tu viens miner avec moi ?", to: ["StarOr1"], at: Date.now() - 5_000 },
    ],
    snapshot: { ...new FakeRuntime().snapshot, players: [{ username: "StarOr1", position: null }, { username: "Bob", position: null }] },
  };
  const facts = describeConversation(input);
  assert.match(facts, /- Bob spoke to StarOr1 just before this message, which names nobody./u);
  assert.equal(facts.includes("You are talking with"), false);
});

test("a reply that speaks to her when the line answers someone else who just spoke to its speaker goes back (ADR-017)", async () => {
  const lines = (ayla: boolean) => [
    { speaker: "StarOr1", text: "Ayla, tu as besoin d'aide ?", to: ["Ayla"], at: Date.now() - 20_000 },
    { speaker: "Ayla", text: "Non merci !", to: ["StarOr1"], at: Date.now() - 19_000 },
    { speaker: "Bob", text: "StarOr1, tu viens miner avec moi ?", to: ["StarOr1"], at: Date.now() - 5_000 },
    ...(ayla ? [{ speaker: "Ayla", text: "Super !", to: ["StarOr1"], at: Date.now() - 2_000 }] : []),
  ];
  const input = (addressed: boolean, ayla = false): ChatInput => ({
    ...chatInput("ok j'arrive", addressed),
    message: { username: "StarOr1", channel: "chat", message: "ok j'arrive", addressed },
    history: lines(ayla),
    snapshot: { ...new FakeRuntime().snapshot, players: [{ username: "StarOr1", position: null }, { username: "Bob", position: null }] },
  });
  {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Ayla"], say: "Super !", route: "talk", request: "" }, { spoken_to: ["Bob"], say: "", route: "ignore", request: "" });
    assert.equal((await mind.chat(input(false), signal)).route, "ignore");
    assert.equal(chat.requests.length, 2);
    assert.ok(JSON.stringify(chat.requests[1]).includes("this message names nobody and Bob spoke to StarOr1 just before it: it answers Bob, not you"));
  }
  for (const [name, given] of [["addressed", input(true)], ["Ayla answered after Bob", input(false, true)]] as const) {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Ayla"], say: "Super !", route: "talk", request: "" });
    assert.equal((await mind.chat(given, signal)).route, "talk", name);
    assert.equal(chat.requests.length, 1, `${name}: not sent back`);
  }
});

test("no function of the chat tier reads what a player wrote beyond whether it names someone (ADR-017)", () => {
  const source = [new URL("./llm-mind.ts", import.meta.url), new URL("./chat-parts.ts", import.meta.url), new URL("./chat-addressing.ts", import.meta.url)]
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  for (const gone of ["openingName", "OPENING_WORDS", "WHERE_YOU_ARE", "finishSentBack", "requestSentBack"]) assert.ok(!source.includes(gone), gone);
  // No regex literal over the line for "me", "my", "I", "where" or "first" (the English patches this replaced).
  assert.doesNotMatch(source, /\\b\(?(?:\?:)?(?:\[Mm\]e|my|where|let me|first|finish)/u);
});

test("the code writes where a request happens, from the reply's place: the speaker's position or that she cannot see them, or her own", async () => {
  const { chat, mind } = scriptedMind();
  const input = (snapshot = crowded()): ChatInput => ({ ...chatInput("Ayla, build me a small house here"), snapshot });
  const act = (place?: string) => ({ spoken_to: ["Ayla"], say: "On my way!", route: "act", request: "build Steve a small house", ...(place !== undefined && { place }) });
  chat.reply(act("speaker"), act("speaker"), act("you"), act("named"), act("none"), act());
  const seen = await mind.chat(input(), signal);
  assert.deepEqual([seen.request, seen.place, seen.placeClause], ["build Steve a small house (at 103 64 -40, where Steve stands)", "speaker", " (at 103 64 -40, where Steve stands)"]);
  const unseen = await mind.chat(input({ ...crowded(), players: [{ username: "Steve", position: null }] }), signal);
  assert.deepEqual([unseen.request, unseen.placeClause], ["build Steve a small house (where Steve is; you cannot see them from here)", " (where Steve is; you cannot see them from here)"]);
  const hers = await mind.chat(input(), signal);
  assert.deepEqual([hers.request, hers.placeClause], ["build Steve a small house (at 0 64 0, where you stand)", " (at 0 64 0, where you stand)"]);
  for (const expected of ["named", "none", undefined]) {
    const asis = await mind.chat(input(), signal);
    assert.deepEqual([asis.request, asis.place, asis.placeClause], ["build Steve a small house", expected, undefined]);
  }
});

test("a request around the speaker's home is written with the home's box, middle and door; no home or another dimension says so", async () => {
  // Live 2026-12-20 (R6, Ayla seq 577): "protect the area around your house" from far protected where she stood.
  const home: HomeRecord = {
    name: "the house", door: { x: 10, y: 64, z: -5 }, facing: "south", dimension: "overworld",
    min: { x: 6, y: 63, z: -13 }, max: { x: 14, y: 70, z: -5 },
    house: { size: "small", style: "medieval", door: { x: 10, y: 64, z: -5 }, facing: "south", materials: { wall: "dirt" } },
  };
  const { chat, mind } = scriptedMind();
  const input = (overrides: Partial<ChatInput> = {}): ChatInput => ({ ...chatInput("Ayla, protect the area around your house"), snapshot: crowded(), ...overrides });
  const act = { spoken_to: ["Ayla"], say: "On my way!", route: "act", request: "protect the area around your house", place: "home" };
  chat.reply(act, act, act, act);
  const here = await mind.chat(input({ home }), signal);
  assert.deepEqual([here.request, here.place], ["protect the area around your house (around your home: the house from x=6 y=63 z=-13 to x=14 y=70 z=-5, its middle x=10 y=66 z=-9, door x=10 y=64 z=-5)", "home"]);
  assert.equal((await mind.chat(input({ home: null }), signal)).request, "protect the area around your house (you have no home yet)");
  assert.equal((await mind.chat(input(), signal)).request, "protect the area around your house (you have no home yet)", "a home not wired is no home");
  const away = await mind.chat(input({ home, snapshot: { ...crowded(), dimension: "the_nether" } }), signal);
  assert.equal(away.request, "protect the area around your house (your home is in another dimension: door x=10 y=64 z=-5)");
});

test("the chat prompt names the home as the place of the speaker's words for the bot's own house", () => {
  // The clause is wording W4 of plan farm-by-home-a2 T1's amendment (the master's option 2 round): the shortest clause, no example
  // phrases. W1 and W2 (examples in the clause) made "release that area" ask "which area?" in bench runs (base 0 of 20).
  // The old "named" wording stays whole: a space dropped there is read by the model on every chat turn.
  const prompt = chatSystemPrompt(testPersona());
  assert.ok(prompt.includes(`"home" = your home;`));
  assert.ok(prompt.includes(`"home" = your home; "named" = a place or coordinates the message gives`));
});

test("\"act\" whose own line does not start now goes back; later and talk are not held to it", async () => {
  // Live 2026-10-04: "Just let me finish this little project first" with "act". The model judges its own line, in its
  // language (starts_now), instead of an English regex over it.
  const { chat, mind } = scriptedMind();
  chat.reply(
    { spoken_to: ["Ayla"], say: "D'accord, je finis ça d'abord !", starts_now: false, route: "act", request: "build Steve a house" },
    { spoken_to: ["Ayla"], say: "J'arrive tout de suite !", starts_now: true, route: "act", request: "build Steve a house" },
  );
  const decision = await mind.chat(chatInput("Ayla, construis-moi une maison"), signal);
  assert.deepEqual([decision.say, decision.startsNow], ["J'arrive tout de suite !", true]);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"starts_now" is false, but "act" stops what you were doing and starts at once/u);
  chat.reply({ spoken_to: ["Ayla"], say: "After this.", starts_now: false, route: "later", request: "build Steve a house" });
  assert.equal((await mind.chat(chatInput("Ayla, build me a house"), signal)).route, "later");
  chat.reply({ spoken_to: ["Ayla"], say: "Hm.", starts_now: false, route: "talk", request: "" });
  assert.equal((await mind.chat(chatInput("Ayla, ready?"), signal)).route, "talk");
});

// A complaint is not an order (spec 2026-11-18-complaint-not-order, live run 13): "act" and "later" need the reply's own
// "type" to be "request"; the checks read the reply's fields only.
const COMPLAINT_ACT = { spoken_to: ["Ayla"], type: "complaint", say: "On it.", route: "act", request: "level 5 blocks around Steve", starts_now: true };
const complaintLine = (): ChatInput => chatInput("Ayla, you're destroying someone else's house here");

test("a complaint or a question sent back from act answers as talk", async () => {
  for (const type of ["complaint", "question"]) {
    const { chat, mind } = scriptedMind();
    chat.reply({ ...COMPLAINT_ACT, type }, { spoken_to: ["Ayla"], type, say: "Sorry!", route: "talk", request: "" });
    const decision = await mind.chat(complaintLine(), signal);
    assert.deepEqual(decision, { to: ["Ayla"], say: "Sorry!", route: "talk", request: "", type });
    assert.equal(chat.requests.length, 2);
    assert.ok((chat.requests[1]?.at(-1)?.content ?? "").includes(`"type" is "${type}": a ${type} is not a request, so "act" and "later" are not routes for it; answer it ("talk"), or "stop" if they object to what you are doing`), type);
  }
});

test("a reply retyped request after a type send-back takes no order", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(COMPLAINT_ACT, { ...COMPLAINT_ACT, type: "request", say: "On it!" });
  const decision = await mind.chat(complaintLine(), signal);
  assert.deepEqual(decision, { to: ["Ayla"], say: "", route: "talk", request: "", type: "complaint" });
  assert.equal(chat.requests.length, 2);
});

// Plan 2026-12-25-vg1-talk T6 (vg1 set: 37 second calls for "act" on a remark, all ending "talk"). One reply is scripted
// in each case below, so a second model call fails the test.
const REMARK_ACT = { spoken_to: ["Ayla"], type: "remark", say: "That wall leans a bit.", route: "act", request: "fix the wall", starts_now: true };
const remarkLine = (): ChatInput => chatInput("Ayla, that wall looks crooked");

test("act on a remark is said as talk with one model call", async () => {
  // Also "later", offered or not, a line that does not start now, and a speaker at the order cap.
  for (const [route, canWait, startsNow] of [["act", true, true], ["act", true, false], ["later", true, false], ["later", false, false]] as const) {
    const label = `${route}, canWait ${canWait}, starts_now ${startsNow}`;
    const { chat, mind } = scriptedMind();
    chat.reply({ ...REMARK_ACT, route, starts_now: startsNow });
    const decision = await mind.chat({ ...remarkLine(), canWait, speakerOrders: { open: 3, max: 3 } }, signal);
    assert.deepEqual(decision, { to: ["Ayla"], say: "That wall leans a bit.", route: "talk", request: "", type: "remark" }, label);
    assert.equal(chat.requests.length, 1, label);
  }
});

test("a remark said as talk is held to the checks of a talk line", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(REMARK_ACT, { spoken_to: ["Opus"], type: "remark", say: "", route: "ignore", request: "" });
  const decision = await mind.chat({ ...chatInput("Opus, I told you Ayla's wall is crooked"), knownNames: ["Opus"] }, signal);
  assert.equal(decision.route, "ignore");
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /names you without calling you/u);
});

test("a remark after a type send-back takes no order and says nothing, with the first type", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(COMPLAINT_ACT, REMARK_ACT);
  const decision = await mind.chat(complaintLine(), signal);
  assert.deepEqual(decision, { to: ["Ayla"], say: "", route: "talk", request: "", type: "complaint" });
  assert.equal(chat.requests.length, 2);
});

test("an act without a type goes back; typed request it is taken", async () => {
  const { chat, mind } = scriptedMind();
  const order = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 3 dirt", starts_now: true };
  chat.reply({ ...order, type: undefined }, { ...order, type: "request" });
  const decision = await mind.chat(chatInput("Ayla, get me 3 dirt"), signal);
  assert.deepEqual([decision.route, decision.request, decision.type], ["act", "collect 3 dirt", "request"]);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"type" is required when "route" is "act"/u);
});

test("a stop whose type is not a request carries no request", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], type: "complaint", say: "Sorry, stopping.", route: "stop", request: "repair the house" });
  const decision = await mind.chat(complaintLine(), signal);
  assert.deepEqual([decision.route, decision.request, decision.type], ["stop", "", "complaint"]);
  assert.equal(chat.requests.length, 1);
});

test("a stop typed request keeps its request", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], type: "request", say: "Stopping.", route: "stop", request: "put the door back" });
  const decision = await mind.chat(chatInput("Ayla, stop and put the door back"), signal);
  assert.deepEqual([decision.route, decision.request, decision.type], ["stop", "put the door back", "request"]);
});

test("an act whose type is request passes unchanged", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], type: "request", say: "On it.", route: "act", request: "collect 3 dirt", starts_now: true });
  const decision = await mind.chat(chatInput("Ayla, get me 3 dirt"), signal);
  assert.deepEqual(decision, { to: ["Ayla"], say: "On it.", route: "act", request: "collect 3 dirt", startsNow: true, type: "request" });
  assert.equal(chat.requests.length, 1);
});

test("a reply with a trade is not held to the type", async () => {
  const { chat, mind } = scriptedMind();
  const trade = { action: "accept", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" };
  chat.reply({ spoken_to: ["Ayla"], type: "remark", say: "Deal.", route: "act", request: "build a shelter", starts_now: true, trade });
  const decision = await mind.chat(withRelations(true), signal);
  assert.deepEqual([decision.route, decision.type, decision.trade?.action], ["act", "remark", "accept"]);
  assert.equal(chat.requests.length, 1);
});

test("a trade the code does not accept does not exempt a complaint from the type check", async () => {
  // Task review: a small model fills unused fields with null; the key being there is no trade.
  for (const trade of [null, "none", {}]) {
    for (const input of [chatInput("Ayla, you're destroying someone else's house"), withRelations(true)]) {
      const { chat, mind } = scriptedMind();
      chat.reply({ ...COMPLAINT_ACT, trade }, { spoken_to: ["Ayla"], type: "complaint", say: "Sorry!", route: "talk", request: "" });
      const decision = await mind.chat(input, signal);
      assert.deepEqual([decision.route, decision.request, decision.type], ["talk", "", "complaint"], JSON.stringify(trade));
      assert.equal(chat.requests.length, 2);
    }
  }
});

test("a stop after a type send-back is used as it comes, with the first type and no request", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(COMPLAINT_ACT, { spoken_to: ["Ayla"], type: "request", say: "Stopping.", route: "stop", request: "level 5 blocks around Steve" });
  const decision = await mind.chat(complaintLine(), signal);
  assert.deepEqual(decision, { to: ["Ayla"], say: "Stopping.", route: "stop", request: "", type: "complaint" });
});

test("an unaddressed line to nobody is left alone before the type is read", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["unclear"], asks: "", type: "complaint", route: "act", request: "x", starts_now: true });
  const decision = await mind.chat(chatInput("that house looks wrong", false), signal);
  assert.equal(decision.route, "ignore");
  assert.equal(chat.requests.length, 1);
});

test("the scripted model defaults type only for act and later without one", async () => {
  const model = new ScriptedModel("x").reply({ route: "act" }, { route: "talk" }, { route: "act", type: undefined }, { route: "later", type: "remark" });
  const types: unknown[] = [];
  for (let call = 0; call < 4; call += 1) types.push((JSON.parse((await model.complete([])).text) as { type?: unknown }).type);
  assert.deepEqual(types, ["request", undefined, undefined, "remark"]);
});

test("the chat prompt asks the message's type and says act needs a request", () => {
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /"type"/u);
  for (const value of ["request", "question", "complaint", "remark"]) assert.match(prompt, new RegExp(`  "${value}" = `, "u"), value);
  assert.match(prompt, /never make up a task from it/u);
  assert.match(prompt, /only what the message asks besides stopping/u);
});

test("the chat prompt explains place and starts_now, and no longer asks for coordinates in the request", () => {
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /\{"spoken_to": \[\.\.\.\], "asks": "\.\.\.", "type": "\.\.\.", "language": "\.\.\.", "say": "\.\.\.", "starts_now": true, "route": "\.\.\.", "place": "\.\.\.", "request": "\.\.\."\}/u);
  assert.match(prompt, /- "place": where the request happens/u);
  assert.match(prompt, /Never write\n  coordinates for "speaker" or "you" in "request": they are added for you/u);
  assert.doesNotMatch(prompt, /"for"/u);
  assert.doesNotMatch(prompt, /write them as the speaker's name and coordinates/u);
});

test("the goal tier's \"for\" names the kind of work the objective is for, by id or in words; an unknown or missing one is no purpose", async () => {
  const { planner, mind } = scriptedMind();
  const input = { persona: testPersona({ goal: "build yourself a base" }), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], opportunities: [], time: [], drawn: [], chances: [] };
  planner.reply({ objective: "Build a house.", for: "building" }, { objective: "Fight.", for: "fighting monsters" }, { objective: "Dream.", for: "knitting" }, { objective: "Rest.", for: "none" });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Build a house.", purpose: "building" });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Fight.", purpose: "mob_combat" });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Dream.", purpose: null });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Rest.", purpose: null });
  assert.equal(planner.requests.length, 4, "an unknown \"for\" is not sent back");
});

/** A goal call's input for a character with a goal, a snapshot with nothing in it, and the given draw. */
function goalInput(overrides: Partial<GoalInput> = {}): GoalInput {
  return { persona: testPersona({ goal: "build yourself a base" }), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], opportunities: [], time: [], drawn: [], chances: [], ...overrides };
}

const chancesOf = (...activities: GoalInput["drawn"]) => activities.map((activity) => ({ activity, chance: 1 / activities.length }));

test("an empty goal draw does not accept unavailable purposes", async () => {
  for (const purpose of ["sheltering", "travelling", "following", "pvp"] as const) {
    const { planner, mind } = scriptedMind();
    planner.reply({ objective: "An idea", for: purpose });
    assert.equal((await mind.chooseObjective(goalInput(), signal)).purpose, null);
  }
  for (const [purpose, farmOffered, expected] of [["farming", false, null], ["farming", true, "farming"], ["mining", false, "mining"], ["caring", false, "caring"], ["raising animals", true, "ranching"]] as const) {
    const { planner, mind } = scriptedMind();
    planner.reply({ objective: "An idea", for: purpose });
    assert.equal((await mind.chooseObjective(goalInput({ farmOffered }), signal)).purpose, expected);
  }
});

test("goal purpose uses the available list while retaining caring", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Hide", for: "sheltering" }, { objective: "Mine", for: "mining" }, { objective: "Care", for: "caring" }, { objective: "Build", for: "building" });
  const input = goalInput({ drawn: ["building"], chances: chancesOf("building") });
  assert.equal((await mind.chooseObjective(input, signal)).purpose, null);
  assert.equal((await mind.chooseObjective(input, signal)).purpose, null);
  assert.equal((await mind.chooseObjective(input, signal)).purpose, "caring");
  assert.equal((await mind.chooseObjective(input, signal)).purpose, "building");
});

test("the goal tier is told what it feels like doing now, before the things that could use doing", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Build a house.", for: "building" }, { objective: "Mine.", for: "mining" }, { objective: "Rest." });
  await mind.chooseObjective(goalInput({ drawn: ["building", "mob_combat"], chances: chancesOf("building", "mob_combat", "mining") }), signal);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.match(request, /Right now you feel most like building, or else fighting monsters\./u);
  assert.ok(request.indexOf("Right now you feel most like") < request.indexOf("Things that could use doing"));
  await mind.chooseObjective(goalInput({ drawn: ["mining"], chances: chancesOf("mining") }), signal);
  assert.match(planner.requests[1]?.[1]?.content ?? "", /Right now you feel most like mining\./u);
  await mind.chooseObjective(goalInput(), signal);
  assert.doesNotMatch(planner.requests[2]?.[1]?.content ?? "", /you feel most like/u, "nothing drawn: nothing said");
});

test("the things that could use doing for a drawn activity come first, the others keep their order, none is dropped", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Eat." });
  const opportunities = [
    { activities: ["crafting" as const], text: "your stone_pickaxe has 5 uses left" },
    { activities: ["farming" as const, "hunting" as const], text: "you carry no food; you are starving" },
    { activities: ["building" as const], text: "you have no house of your own yet" },
    { activities: ["crafting" as const], text: "you carry no bed" },
  ];
  await mind.chooseObjective(goalInput({ opportunities, drawn: ["building", "crafting"], chances: chancesOf("building", "crafting", "farming") }), signal);
  const request = planner.requests[0]?.[1]?.content ?? "";
  const at = (text: string) => request.indexOf(text);
  assert.ok(at("stone_pickaxe") < at("no house of your own") && at("no house of your own") < at("no bed") && at("no bed") < at("you are starving"), request);
  assert.ok(at("you are starving") > -1, "an urgent opportunity is still shown whatever the draw");
});

test("the goal prompt asks for what it feels like now, urgent things first, and a \"for\" among the available activities", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Build." });
  await mind.chooseObjective(goalInput({ drawn: ["building"], chances: chancesOf("building", "mob_combat") }), signal);
  const system = planner.requests[0]?.[0]?.content ?? "";
  assert.match(system, /Pick an objective for what you feel like now \(the\s+first, else the second\)/u);
  assert.match(system, /Things marked \(caring\) keep you alive[\s\S]*urgent ones \(starving, no weapon at\s+night\) come first/u);
  assert.match(system, /\{"objective": "<one sentence>", "for": "<kind of work>"\}/u);
  assert.match(system, /your first house is caring[\s\S]*one of building, fighting monsters, caring/u);
  assert.doesNotMatch(system, /follow your tastes, or vary/u);
});

test("an agreed move among the opportunities lets the goal tier pick it whatever it feels like; with none marked agreed, the goal prompt has no such line (plan 2026-12-23-collab-s1-move-in Task 9k, commit B)", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Build the house beside Ayla." });
  planner.reply({ objective: "Build the house beside Ayla." });
  const move = { activities: ["building"] as const, text: "move beside \"Ayla\" as you agreed: build your own house, to live in, next to their land", pressing: true, agreed: true };
  const base = { persona: testPersona({ goal: "build yourself a base" }), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], time: [], drawn: [], chances: [] };
  const signal = new AbortController().signal;
  await mind.chooseObjective({ ...base, opportunities: [move] }, signal);
  await mind.chooseObjective({ ...base, opportunities: [{ ...move, agreed: undefined }] }, signal);
  const [withAgreed, without] = [planner.requests[0]?.[0]?.content ?? "", planner.requests[1]?.[0]?.content ?? ""];
  assert.match(withAgreed, /Things marked \(caring\) keep you alive[\s\S]*come first, and then say so\. Things marked agreed are what you agreed with someone and have not done yet: you may pick one whatever you feel like now\./u);
  assert.doesNotMatch(without, /marked agreed/u);
});

test("caring is offered once whether drawn or absent, and tier facts stay in the goal tier", () => {
  const persona = testPersona();
  for (const available of [[], ["building"], ["building", "caring"]] as const) {
    const system = goalSystemPrompt(persona, available);
    const choices = system.slice(system.lastIndexOf(": one of ") + 2);
    assert.equal((choices.match(/\bcaring\b/gu) ?? []).length, 1);
    assert.match(system, /Tools and weapons come in tiers/u);
  }
  assert.doesNotMatch(workSystemPrompt(persona, false), /Tools and weapons come in tiers/u);
  assert.doesNotMatch(chatSystemPrompt(persona, false), /Tools and weapons come in tiers/u);
});

test("caring is accepted outside the available activities, but other unavailable purposes are refused", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Make a sword.", for: "caring" }, { objective: "Hunt.", for: "hunting" }, { objective: "Mine.", for: "mining" });
  const input = goalInput({ drawn: ["building", "mining"], chances: chancesOf("building", "mining") });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Make a sword.", purpose: "caring" });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Hunt.", purpose: null });
  assert.deepEqual(await mind.chooseObjective(input, signal), { text: "Mine.", purpose: "mining" });
});

test("a step that failed once is shown and runs when sent again; failed twice, it is refused every time", async () => {
  // Live 2026-10-10, run 6: sent back once, "craft cooked_beef" and "get 7 spruce_log" still came 18 and 22 times.
  const craft = { skill: "craft_item", item: "cooked_beef", count: 6 } as const;
  const once = { step: "craft 3 cooked_beef", key: stepKey({ ...craft, count: 3 }), detail: "[ITEMS_NOT_CRAFTABLE] Minecraft has no crafting recipe for: cooked_beef. Smelted in a furnace instead: cooked_beef from beef.", objective: "Cook beef", minutesAgo: 4, count: 1, changed: false };
  const first = scriptedMind();
  first.action.reply({ thought: "Cook it.", step: craft });
  assert.deepEqual(await first.mind.next(workInput("Cook beef", { earlierFailures: [once] }), signal), { kind: "step", step: craft, thought: "Cook it." });
  assert.equal(first.action.requests.length, 1, "not sent back");
  assert.match(first.action.requests[0]?.[1]?.content ?? "", /Steps that failed lately in this objective[^\n]*\n- craft 3 cooked_beef, 4 minutes ago: \[ITEMS_NOT_CRAFTABLE\]/u);
  const twice = { ...once, count: 2 };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = scriptedMind();
    refused.action.reply({ thought: "Again.", step: craft }, { thought: "Again.", step: craft }, { thought: "Again.", step: { skill: "collect_block", block: "oak_log", count: 1 } });
    assert.equal((await refused.mind.next(workInput("Cook beef", { earlierFailures: [twice] }), signal)).kind, "step");
    assert.equal(refused.action.requests.length, 3, "refused at every try, until another step is chosen");
    assert.match(refused.action.requests[1]?.at(-1)?.content ?? "", /"craft 6 cooked_beef" failed 2 times in the last 30 minutes, the last 4 minutes ago.*Smelted in a furnace instead.*refused until what you carry changes, you are 8 or more blocks from where it failed, or bedtime starts or ends: choose a different step, or give this objective up/u);
  }
  const shown = scriptedMind();
  shown.action.reply({ thought: "Other.", step: { skill: "collect_block", block: "oak_log", count: 1 } });
  await shown.mind.next(workInput("Cook beef", { earlierFailures: [twice] }), signal);
  assert.match(shown.action.requests[0]?.[1]?.content ?? "", /- craft 3 cooked_beef, failed 2 times, the last 4 minutes ago \(refused now: do not send it\)/u);
});

test("a refused step's skill detail is shown and sent back whole at budget level 0, and the send-back is never cut (pen run 61)", async () => {
  // Live 2026-12-19, run 61: the pen text for a site too far from home is the whole reason; llm-mind.ts must not cut or rewrite it.
  // The prompt's budget cut (prompt-parts.ts FAILURE_DETAIL_CHARS, levels 1-2) is not reached here.
  const FAR = "your home is 120 blocks away (door -524 72 158): a pen is built close to your home, never elsewhere; go there and send it there";
  const build = { skill: "pen", do: "build", size: 5 } as const;
  const walk = { skill: "go_to", x: 1, z: 2 } as const;
  const failure = { step: "pen build size 5", key: stepKey(build), detail: FAR, objective: "Build a pen where Tester stands", minutesAgo: 1, count: 2, changed: false };
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Pen.", step: build }, { thought: "Walk.", step: walk });
  assert.deepEqual(await mind.next(workInput("Build a pen where Tester stands", { earlierFailures: [failure] }), signal), { kind: "step", step: walk, thought: "Walk." });
  assert.equal(action.requests.length, 2, "the refused step is sent back once, then the other step is accepted");
  assert.ok((action.requests[0]?.[1]?.content ?? "").includes(`- pen build size 5, failed 2 times, the last 1 minute ago (refused now: do not send it): ${FAR}`), "the prompt shows the detail whole");
  const sentBack = action.requests[1]?.at(-1)?.content ?? "";
  assert.ok(sentBack.includes(`${FAR}. It is refused until`), "the send-back carries the detail whole, then the refusal");
  assert.match(sentBack, /It is refused until what you carry changes, you are 8 or more blocks from where it failed, or bedtime starts or ends: choose a different step, or give this objective up/u);
});

test("a step that failed twice is allowed again once the inventory or the place changed since, and is no longer shown (rule 2, A1b)", async () => {
  const craft = { skill: "craft_item", item: "cooked_beef", count: 6 } as const;
  const twice = { step: "craft 3 cooked_beef", key: stepKey({ ...craft, count: 3 }), detail: "[ITEMS_NOT_CRAFTABLE] no recipe", objective: "Cook beef", minutesAgo: 4, count: 2, changed: true };
  const allowed = scriptedMind();
  allowed.action.reply({ thought: "Again.", step: craft });
  assert.deepEqual(await allowed.mind.next(workInput("Cook beef", { earlierFailures: [twice] }), signal), { kind: "step", step: craft, thought: "Again." });
  assert.equal(allowed.action.requests.length, 1, "accepted at once, not sent back");
  const prompt = allowed.action.requests[0]?.[1]?.content ?? "";
  assert.doesNotMatch(prompt, /failed lately|refused now|cooked_beef, /u, "a failure whose cause changed is not shown (A1b)");
  // Live 2026-10-11, run 10: the boat refusal persisted after Vex crafted boats.
  const swim = { step: "go to 10 64 10", key: "go_to", detail: "[NAVIGATION_DEEP_WATER] no boat is carried", objective: "Cross the lake", minutesAgo: 2, count: 1, changed: false };
  const boat = { skill: "craft_item", item: "oak_boat", count: 1 } as const;
  for (const changed of [false, true]) {
    const model = scriptedMind();
    model.action.reply({ thought: "Boat.", step: boat });
    assert.deepEqual(await model.mind.next(workInput("Cross the lake", { earlierFailures: [{ ...swim, changed }] }), signal), { kind: "step", step: boat, thought: "Boat." });
    assert.equal(model.action.requests.length, 1);
    const text = model.action.requests[0]?.[1]?.content ?? "";
    if (changed) assert.doesNotMatch(text, /no boat is carried|failed lately/u);
    else assert.match(text, /no boat is carried/u);
  }
});

test("a step refused three times without a run in between ends the objective, across repair rounds and calls; a run resets nothing here (the agent does)", async () => {
  assert.equal(MAX_REFUSALS, 3);
  const craft = { skill: "craft_item", item: "cooked_beef", count: 6 } as const;
  const twice = { step: "craft 3 cooked_beef", key: stepKey({ ...craft, count: 3 }), detail: "[ITEMS_NOT_CRAFTABLE] no recipe", objective: "Cook beef", minutesAgo: 4, count: 2, changed: false };
  const other = { skill: "collect_block", block: "oak_log", count: 1 } as const;
  const stuck = scriptedMind();
  stuck.action.reply({ thought: "Again.", step: craft }, { thought: "Again.", step: craft }, { thought: "Again.", step: craft });
  const decision = await stuck.mind.next(workInput("Cook beef", { earlierFailures: [twice] }), signal);
  assert.deepEqual(decision, { kind: "give_up", guard: true, reason: '"craft 6 cooked_beef" was refused 3 times: it failed 2 times lately ([ITEMS_NOT_CRAFTABLE] no recipe) and nothing changed since' });
  assert.equal(stuck.action.requests.length, 3);
  // The count belongs to the agent's work, shared by separate calls; another step in between does not reset it.
  const refused = new Map<string, number>();
  const spread = scriptedMind();
  spread.action.reply({ thought: "Again.", step: craft }, { thought: "Other.", step: other }, { thought: "Again.", step: craft }, { thought: "Again.", step: craft });
  const input = workInput("Cook beef", { earlierFailures: [twice], refused });
  assert.equal((await spread.mind.next(input, signal)).kind, "step");
  assert.equal(refused.get(twice.key), 1);
  assert.equal((await spread.mind.next(input, signal)).kind, "give_up");
  assert.equal(refused.get(twice.key), 3);
});

// A death under a step (plan 2027-01-01-p5-orders Task 1, spec D1).
const BUILD = { skill: "build", x: 40, z: 8 } as const;
const FELL = "Ayla fell from a high place";
/** The build that killed the bot twice, as `FailedSteps.earlier` gives it; `over` changes it. */
const killedTwice = (over: Partial<EarlierFailure> = {}): EarlierFailure => ({ step: "build house at 40 8", key: stepKey(stepSchema.parse(BUILD)), detail: "you died during this step at 30 64 5", objective: "Build a house", minutesAgo: 2, count: 2, changed: false, strict: true, deaths: { count: 2, causes: [{ cause: FELL, count: 2 }], position: { x: 30.5, y: 64, z: 5.5 } }, ...over });
/** The work prompt the model reads for `objective` with these earlier failures. */
async function promptWith(earlierFailures: readonly EarlierFailure[], objective = "Build a house"): Promise<string> {
  const { action, mind } = scriptedMind();
  action.reply({ done: "ok" });
  await mind.next(workInput(objective, { earlierFailures }), signal);
  return action.requests[0]?.[1]?.content ?? "";
}

test("a refused step that killed the bot says how many failures were deaths: sent back with what lifts it, and at the third refusal given up", async () => {
  const oneDeath = { count: 1, causes: [{ cause: FELL, count: 1 }], position: { x: 30, y: 64, z: 5 } };
  const cases: readonly [Partial<EarlierFailure>, RegExp, string][] = [
    [{}, /"build a small house" failed 2 times, 2 of them by your death, in the last 30 minutes, .*It is refused until you carry a new kind of item: choose a different step/u, "2 of them by your death (you died during this step at 30 64 5) and you carry no new kind of item since"],
    [{ strict: undefined, deaths: oneDeath }, /failed 2 times, 1 of them by your death, .*It is refused until what you carry changes, you are 8 or more blocks/u, "1 of them by your death (you died during this step at 30 64 5) and nothing changed since"],
  ];
  for (const [over, sentBack, givenUp] of cases) {
    const { action, mind } = scriptedMind();
    action.reply({ thought: "Build.", step: BUILD }, { thought: "Build.", step: BUILD }, { thought: "Build.", step: BUILD });
    const decision = await mind.next(workInput("Build a house", { earlierFailures: [killedTwice(over)] }), signal);
    assert.match(action.requests[1]?.at(-1)?.content ?? "", sentBack);
    assert.equal(decision.kind === "give_up" && decision.reason, `"${describeStep(stepSchema.parse(BUILD))}" was refused 3 times: it failed 2 times lately, ${givenUp}`);
  }
});

test("the prompt words a step that killed the bot by its deaths, the game's messages quoted", async () => {
  const strict = " (refused now, also after you move: until you carry a new kind of item)";
  const once = { count: 1, causes: [{ cause: null, count: 1 }], position: { x: -3.5, y: 64, z: 5 } };
  const both = { count: 3, causes: [{ cause: FELL, count: 2 }, { cause: null, count: 1 }], position: { x: 30, y: 64, z: 5 } };
  const lines: readonly [Partial<EarlierFailure>, string][] = [
    [{}, `- build house at 40 8, 2 minutes ago${strict}: you died doing this 2 times ("${FELL}" x2), the last at 30 64 5`],
    [{ strict: undefined }, `- build house at 40 8, 2 minutes ago (refused now: do not send it): you died doing this 2 times ("${FELL}" x2), the last at 30 64 5`],
    [{ count: 3, deaths: both }, `- build house at 40 8, 2 minutes ago${strict}: you died doing this 3 times ("${FELL}" x2, no death message x1), the last at 30 64 5`],
    [{ count: 1, strict: undefined, deaths: once }, "- build house at 40 8, 2 minutes ago: you died doing this once (no death message), at -4 64 5"],
    [{ strict: undefined, deaths: once, detail: "[NO_ROUTE] no way there" }, "- build house at 40 8, failed 2 times, the last 2 minutes ago (refused now: do not send it): you died doing this once (no death message), at -4 64 5; it also failed: [NO_ROUTE] no way there"],
    [{ changed: true }, `- build house at 40 8, 2 minutes ago: you died doing this 2 times ("${FELL}" x2), the last at 30 64 5`],
    // Once something changed, the old reason of another failure is not repeated.
    [{ changed: true, strict: undefined, deaths: once, detail: "no boat is carried" }, "- build house at 40 8, failed 2 times, the last 2 minutes ago: you died doing this once (no death message), at -4 64 5"],
  ];
  for (const [over, line] of lines) {
    const prompt = await promptWith([killedTwice(over)]);
    assert.ok(prompt.split("\n").includes(line), `${line}\nnot in:\n${prompt}`);
  }
});

test("a death line stays at every budget level and takes no place from this objective's own failure", () => {
  const own = { step: "craft 1 torch", key: "craft:torch", detail: "no coal", objective: "Get food", minutesAgo: 5, count: 1, changed: false };
  const part = workParts(workInput("Get food", { earlierFailures: [killedTwice({ changed: true }), own] })).find(({ key }) => key === "failures")!;
  const smallest = part.render(part.maxLevel);
  assert.match(smallest, /- craft 1 torch, /u);
  assert.match(smallest, /- build house at 40 8, /u);
});

test("a step that killed the bot is shown under another objective, and the heading then names no objective", async () => {
  const other = await promptWith([killedTwice({ changed: true })], "Get food");
  assert.match(other, /Steps that failed lately \(the reason says what to do instead\):\n- build house at 40 8, /u);
  const own = await promptWith([killedTwice()]);
  assert.match(own, /Steps that failed lately in this objective \(the reason says what to do instead\):\n/u);
});

test("a step unlike the ones that failed lately is not sent back; counts aside, the same thing is the same step", async () => {
  const { action, mind } = scriptedMind();
  const earlier = { step: "craft 3 cooked_beef", key: stepKey({ skill: "craft_item", item: "cooked_beef", count: 3 }), detail: "no recipe", objective: "Cook beef", minutesAgo: 2, count: 2, changed: false };
  action.reply({ thought: "Furnace.", step: { skill: "get_items", items: [{ item: "cooked_beef", count: 3 }] } });
  assert.equal((await mind.next(workInput("Cook beef", { earlierFailures: [earlier] }), signal)).kind, "step");
  assert.equal(action.requests.length, 1);
  assert.equal(stepKey({ skill: "craft_item", item: "cooked_beef", count: 3 }), stepKey({ skill: "craft_item", item: "cooked_beef", count: 64 }));
  assert.notEqual(stepKey({ skill: "craft_item", item: "cooked_beef", count: 3 }), stepKey({ skill: "craft_item", item: "bread", count: 3 }));
  assert.equal(stepKey({ skill: "get_items", items: [{ item: "a", count: 1 }, { item: "b", count: 2 }] }), stepKey({ skill: "get_items", items: [{ item: "b", count: 9 }, { item: "a", count: 9 }] }));
});

test("the work tier is told a failed step comes back with its reason, is refused after two failures, and that giving up beats trying again", async () => {
  const { mind, action } = scriptedMind();
  action.reply({ done: "ok" });
  await mind.next(workInput("anything"), signal);
  assert.match((action.requests[0]?.[0]?.content ?? "").replace(/\s+/gu, " "), /- A step that failed or was refused comes back with its reason: do what the reason says, or choose another step\. A step that failed twice is refused \("refused now"\): never send it again until what you carry changes, you are 8 or more blocks from where it failed, or bedtime starts or ends\. When nothing works for an objective, give it up: giving up is better than trying again\./u);
});

test("the work and goal tiers no longer carry the fetch-anywhere line (plan 2026-12-16-l6-food-first Task 5c: no case of the 5b bench needed it)", () => {
  for (const prompt of [workSystemPrompt(testPersona(), false), goalSystemPrompt(testPersona(), [])]) {
    assert.doesNotMatch(prompt, /get_items fetches from anywhere/u);
  }
});

test("the work and goal tiers explain get_items once, cooked food included", () => {
  for (const prompt of [workSystemPrompt(testPersona(), false), goalSystemPrompt(testPersona(), [])]) {
    assert.ok(prompt.replace(/\s+/gu, " ").includes("- get_items adds to what you carry: ask it only for what is missing (a failed step names it), and for the finished item itself (a tool, a bed, glass_pane), never its ingredients: it gathers, smelts and crafts the rest, the furnace and crafting table included, and makes the tools blocks need (a pickaxe for stone). For cooked meat, ask get_items for the cooked meat itself: it smelts the raw meat you carry and hunts animals for the rest. It needs free inventory slots: to make room, drop what neither the objective nor you need, never its materials."));
    assert.doesNotMatch(prompt, /raw meat already carried/u);
  }
});

test("the steps-so-far rule no longer repeats the retry rule", async () => {
  const { mind, action } = scriptedMind();
  action.reply({ done: "ok" });
  await mind.next(workInput("anything"), signal);
  const system = (action.requests[0]?.[0]?.content ?? "").replace(/\s+/gu, " ");
  assert.ok(system.includes("- Read the steps so far: never repeat a step that changed nothing, or a drop that succeeded: try another way, drop something else, or give up. Skills find their own blocks and mobs: do not walk to look first."));
  assert.doesNotMatch(system, /failed the same way/u);
});

test("the work prompt lists improve_house only for a character that owns a temporary house (live 2026-10-10 run 9: chosen 3 times with none)", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ done: "ok" }, { done: "ok" });
  await mind.next(workInput("tidy up", { ownsTemporaryHouse: true }), signal);
  await mind.next(workInput("tidy up"), signal);
  assert.match(action.requests[0]?.[0]?.content ?? "", /"skill":"improve_house"/u);
  assert.doesNotMatch(action.requests[1]?.[0]?.content ?? "", /"skill":"improve_house"/u);
  assert.match(action.requests[1]?.[0]?.content ?? "", /"skill":"build"/u, "the rest of the catalog is unchanged");
});

test("a step that just succeeded, sent again identically, goes back once per objective", async () => {
  const give = { skill: "give_item", player: "Steve", item: "oak_log", count: 4 } as const;
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Again.", step: give }, { thought: "Done.", done: "gave the logs" });
  const input = workInput("give me 4 oak logs", { steps: [{ step: describeStep(give), outcome: "done", detail: "gave 4 oak_log" }] });
  assert.deepEqual(await mind.next(input, signal), { kind: "done", summary: "gave the logs" });
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /just succeeded: if the objective is reached, answer done; send it again only if the objective needs it done once more/u);
  // Sent again after that, it stands.
  action.reply({ thought: "Once more.", step: give });
  assert.equal((await mind.next(input, signal)).kind, "step");
  // A failed earlier record, or another step, is not a repeat.
  const other = scriptedMind();
  other.action.reply({ thought: "Retry.", step: give });
  const failed = workInput("give me 4 oak logs", { steps: [{ step: describeStep(give), outcome: "failed", detail: "no" }] });
  assert.equal((await other.mind.next(failed, signal)).kind, "step");
});

test("a done right after a part that goes on is sent back once, then taken, in either done form", async () => {
  const part = { step: "level 16 -76 to 63 -29 at y 73", outcome: "done", detail: "leveled 1 of 3 tiles", goesOn: "tile 16,-76" } as const;
  const forms = [
    { thought: "Finished.", done: "leveled" },
    { thought: "Finished.", step: { skill: "done", summary: "leveled" } },
  ] as const;
  for (const form of forms) {
    const { action, mind } = scriptedMind();
    action.reply(form, form);
    const input = workInput("level the yard", { steps: [part] });
    assert.deepEqual(await mind.next(input, signal), { kind: "done", summary: "leveled" });
    assert.equal(action.requests.length, 2);
    assert.match(action.requests[1]?.at(-1)?.content ?? "", /said it goes on \(tile 16,-76\): answer done only if the order asked for just that part/u);
  }
  // A step held by the danger warning after it ran nothing: the part still goes on.
  const { action, mind } = scriptedMind();
  action.reply(forms[0], forms[0]);
  const held = { step: "go to 100 100", outcome: "done", detail: "not started: at 100 100", told: true, held: true } as const;
  await mind.next(workInput("level the yard", { steps: [part, held] }), signal);
  assert.equal(action.requests.length, 2);
});

// Plan 2026-12-20-goal-met-reads-done Task 5b (b): a step done part way is no step that "just succeeded": sending it again is the way to finish it.
test("a step done part way, sent again with the same label, is not sent back as just succeeded; a plain done step still is", async () => {
  const hunt = { skill: "hunt", mob: "cow", drop: "beef", count: 3 } as const;
  const label = describeStep(hunt);
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Again.", step: hunt }, { thought: "Again.", step: hunt }, { thought: "Done.", done: "got the beef" });
  const part = workInput("get beef", { steps: [{ step: label, outcome: "done", detail: "part done: [HUNT_TARGET_NOT_LOADED] No loaded cow remained.", partly: true }] });
  assert.deepEqual(await mind.next(part, signal), { kind: "step", step: hunt, thought: "Again." });
  assert.equal(action.requests.length, 1, "no send-back");
  const whole = workInput("get beef", { steps: [{ step: label, outcome: "done", detail: "got 3 beef from cow" }] });
  assert.deepEqual(await mind.next(whole, signal), { kind: "done", summary: "got the beef" });
  assert.match(action.requests[2]?.at(-1)?.content ?? "", /just succeeded/u);
});

test("a step that only told a place is no step that just succeeded: the same step sent again stands, not sent back", async () => {
  const explore = { skill: "explore", toward: "north", chunks: 2, for: "sheep" } as const;
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Again.", step: explore });
  const label = describeStep(explore);
  const answer = { step: label, outcome: "done", detail: "not walked: a sheep went out of sight 3 minutes ago at 1 2, 5 blocks from you: go_to 1 2 first", told: true } as const;
  // The same explore failed once earlier (its failure is not raised by the answer, so no refusal): it still stands.
  const once = { step: label, key: stepKey(explore), detail: "no sheep seen", objective: "find a sheep", minutesAgo: 4, count: 1, changed: false };
  const input = workInput("find a sheep", { steps: [{ step: label, outcome: "failed", detail: "no sheep seen" }, answer], earlierFailures: [once] });
  assert.deepEqual(await mind.next(input, signal), { kind: "step", step: explore, thought: "Again." });
  assert.equal(action.requests.length, 1, "no send-back");
});

test("explore for a player or for air goes back before it runs (live 2026-10-11 improve test: 'explore for player' x3, 'explore for air' x7)", async () => {
  const explore = (target: string) => ({ skill: "explore", toward: "north", chunks: 2, for: target }) as const;
  const base = workInput("find a site");
  const input = { ...base, snapshot: { ...base.snapshot, players: [{ username: "Tester", position: null }] } };
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Look.", step: explore("tester") }, { thought: "Look.", step: explore("air") }, { thought: "Look.", step: explore("oak_log") });
  assert.deepEqual((await mind.next(input, signal)).kind, "step");
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /"Tester" is a player: go_to_player reaches a player you can see; if you cannot see them, give it up saying where you looked: whoever asked hears it/u);
  assert.match(action.requests[2]?.at(-1)?.content ?? "", /air is everywhere: to find a clear site, use the coordinates the last failure gave/u);
});

test("an own player-explore with no asker says so, not who hears it (plan 2026-12-10-order-completion T5b)", async () => {
  const base = workInput("find a site", { objective: { text: "find a site", requester: null, purpose: null } });
  const input = { ...base, snapshot: { ...base.snapshot, players: [{ username: "Tester", position: null }] } };
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Look.", step: { skill: "explore", toward: "north", chunks: 2, for: "tester" } }, { thought: "Look.", step: { skill: "explore", toward: "north", chunks: 2, for: "oak_log" } });
  assert.deepEqual((await mind.next(input, signal)).kind, "step");
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /if you cannot see them, say so\b/u);
  assert.doesNotMatch(action.requests[1]?.at(-1)?.content ?? "", /whoever asked/u);
});

test("an explore for a block the last explore found known goes back every time, unless a get_items of it failed since (live 2026-10-11 run 10: explore for oak_log 40 times)", async () => {
  const explore = (target: string) => ({ skill: "explore", toward: "north", chunks: 2, for: target }) as const;
  const found = { step: describeStep(explore("oak_log")), outcome: "done", detail: "walked 2 chunks north: the nearest oak_log you know of is 4 blocks south, around 10 12: get_items oak_log goes there and gathers it" } as const;
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Look.", step: explore("oak_log") }, { thought: "Gather.", done: "ok" }, { thought: "Look.", step: explore("oak_log") }, { thought: "Gather.", done: "ok" });
  const input = workInput("get wood", { steps: [found] });
  assert.equal((await mind.next(input, signal)).kind, "done");
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /your explore for oak_log found one known 4 blocks south, around 10 12: get_items oak_log gathers it/u);
  // Every time, not once.
  assert.equal((await mind.next(input, signal)).kind, "done");
  assert.match(action.requests[3]?.at(-1)?.content ?? "", /your explore for oak_log found one known/u);

  // An explore whose walk stopped (failed) but whose detail names the known block counts too.
  const stopped = scriptedMind();
  stopped.action.reply({ thought: "Look.", step: explore("oak_log") }, { thought: "Gather.", done: "ok" });
  const stoppedInput = workInput("get wood", { steps: [{ step: describeStep({ ...explore("oak_log"), chunks: 3 }), outcome: "failed", detail: "walk stopped: the nearest oak_log you know of is 4 blocks south, around 10 12: get_items oak_log goes there and gathers it" }] });
  assert.equal((await stopped.mind.next(stoppedInput, signal)).kind, "done");
  assert.match(stopped.action.requests[1]?.at(-1)?.content ?? "", /your explore for oak_log found one known 4 blocks south/u);

  // A failed get_items of that block since: the explore stands.
  const failedGet = scriptedMind();
  failedGet.action.reply({ thought: "Look.", step: explore("oak_log") });
  const after = workInput("get wood", { steps: [found, { step: "get 16 oak_log", outcome: "failed", detail: "[NO_PATH] no route" }] });
  assert.equal((await failedGet.mind.next(after, signal)).kind, "step");

  // Another block stands (an explore whose result named no place is the table's "none seen on the way" row below).
  const other = scriptedMind();
  other.action.reply({ thought: "Look.", step: explore("spruce_log") });
  assert.equal((await other.mind.next(input, signal)).kind, "step");
});

test("the explore send-back names the place from each explore text a block can get, and is not sent when the text names no place get_items goes to (set 55 F3: 'found one known north-east is water as far as you have seen' 37.4 a run)", async () => {
  const explore = { skill: "explore", toward: "north", chunks: 2, for: "oak_log" } as const;
  const trip = "20 blocks east, around 30 4: get_items oak_log goes there and gathers it";
  // Each text is what `skills/explore.ts` `blockHint` and `fetch-farther.ts` `wetPlaceWords`, `acrossWaterWords` and `exhaustedSource` write today.
  const cases: ReadonlyArray<readonly [string, string, string | null]> = [
    ["open place, hyphenated way, negative coordinates", "the nearest oak_log you know of is 13 blocks north-west, around -20 -30: get_items oak_log goes there and gathers it", "13 blocks north-west, around -20 -30"],
    ["place known before the walk", "you already know of oak_log 20 blocks east, around 30 4: get_items oak_log fetches it", "20 blocks east, around 30 4"],
    ["roofed nearest, open place offered", `the nearest oak_log you know of lies roofed over at x=3 y=60 z=4; the nearest in the open is ${trip}`, "20 blocks east, around 30 4"],
    ["seen only under a roof, open place offered after a death note", `the nearest oak_log you know of, around 3 4, was seen there only under ground or under a roof, or gone since; you died 2 times within 10 blocks of it lately; the nearest in the open is ${trip}`, "20 blocks east, around 30 4"],
    ["roofed nearest, no open place", "the nearest oak_log you know of lies under water at x=3 y=60 z=4", null],
    ["seen only under a roof, no open place", "the nearest oak_log you know of, around 3 4, was seen there only under ground or under a roof, or gone since; get_items oak_log goes there only after any place in the open", null],
    ["mostly water", "the oak_log you know of farther away was seen only in chunks that are mostly water (1 place, nearest around 3 4): it may lie under water, and get_items does not go there; explore toward land you have not seen, use another material, or say so", null],
    ["across the water", "the nearest oak_log you know of is across the water, 30 blocks north-east, around 20 -20: take a boat (get_items oak_boat); with a boat carried, get_items oak_log again also goes to the places across the water, nearest first, or go_to 20 -20 yourself. Or use another material, or say so (none near)", null],
    ["none farther away", "no oak_log within 64 blocks that you may take, and you know of none farther away outside protected areas: explore for it (toward land you have not seen), use another material, or say so", null],
    ["none seen on the way", "no oak_log seen on the way", null],
  ];
  for (const [name, text, place] of cases) {
    const { action, mind } = scriptedMind();
    action.reply({ thought: "Look.", step: explore }, { thought: "Gather.", done: "ok" });
    const input = workInput("get wood", { steps: [{ step: describeStep({ ...explore, chunks: 3 }), outcome: "done", detail: `explored north: ${text}` }] });
    const next = await mind.next(input, signal);
    if (place === null) {
      assert.equal(next.kind, "step", name);
      assert.equal(action.requests.length, 1, name);
    } else {
      assert.equal(next.kind, "done", name);
      assert.ok(action.requests[1]?.at(-1)?.content.includes(`(your explore for oak_log found one known ${place}: get_items oak_log gathers it)`), name);
    }
  }
});

test("the chat prompt keeps whom the work is for, and reads 'where you are' as the bot's own place (live 2026-10-11: 'build yourself a house' restated without 'yourself')", () => {
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /keeps\s+whom the work is for, word for word when the speaker says it \("for yourself", "your own house", "for <name>"\)/u);
  assert.match(prompt, /"you" = where you stand[^]*"where you are", "where you stand", "around you"/u);
  assert.match(prompt, /"speaker" = where the speaker stands now\s+\("here", "come"/u);
});

test("the chat prompt routes 'stop' only for stopping, any other short order is act (live 2026-10-11: 'release that area' routed stop)", () => {
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /"stop" = they want you to stop what you are doing, and only that \(stop, halt, wait, enough\)\. Any other request, even a\s+short one \(release that area, put it back, undo\), is "act", never "stop"/u);
});

test("describeConversation states who the speaker was talking to when the line names nobody, and the chat prompt says it is most likely theirs", () => {
  const input = { ...chatInput("thanks, no rush", false), talkedTo: { name: "Vex", secondsAgo: 23 } };
  assert.match(describeConversation(input), /Steve was talking to Vex 23 s ago; this line names nobody\./u);
  assert.doesNotMatch(describeConversation({ ...input, talkedTo: { name: "Ayla", secondsAgo: 23 } }), /was talking to/u);
  assert.match(chatSystemPrompt(testPersona()), /names nobody, right after its speaker\s+talked to another character, is most likely for that one: ignore it unless it is plainly for everyone/u);
});

test("only this objective's failed steps are shown; another objective's still refuse by key (A1)", async () => {
  // Live 2026-10-11: Theo's junk-drop hint of his own goal stayed in every later prompt, the order's included.
  const craft = { skill: "craft_item", item: "cooked_beef", count: 6 } as const;
  const other = { step: "craft 3 cooked_beef", key: stepKey({ ...craft, count: 3 }), detail: "[INVENTORY_FULL] drop them all", objective: "Mine cobblestone", minutesAgo: 4, count: 1, changed: false };
  const shown = scriptedMind();
  shown.action.reply({ thought: "Cook.", step: craft });
  await shown.mind.next(workInput("Cook beef", { earlierFailures: [other] }), signal);
  assert.doesNotMatch(shown.action.requests[0]?.[1]?.content ?? "", /failed lately|INVENTORY_FULL/u);
  const refused = scriptedMind();
  refused.action.reply({ thought: "Again.", step: craft }, { thought: "Other.", step: { skill: "collect_block", block: "oak_log", count: 1 } });
  await refused.mind.next(workInput("Cook beef", { earlierFailures: [{ ...other, count: 2 }] }), signal);
  assert.equal(refused.action.requests.length, 2, "refused by key although not shown");
});

test("an area order around you, given with the requester's name, goes back once; with place \"speaker\" or \"home\" the same step stands (A3)", async () => {
  // Live 2026-10-11, L7: the chat tier read place "you", the work tier sent protect_area for "Tester" anyway.
  const protect = { skill: "protect_area", player: "Steve", label: "my place" } as const;
  const level = { skill: "level_area", around: "Steve", radius: 5 } as const;
  const around = (place: "you" | "speaker" | "home") => workInput("protect the area around you", { objective: { text: "protect the area around you", requester: "Steve", purpose: null, place } });
  const fixed = { skill: "protect_area", player: "Ayla", label: "my place" } as const;
  const sentBack = scriptedMind();
  sentBack.action.reply({ thought: "Protect.", step: protect }, { thought: "Protect.", step: fixed });
  assert.deepEqual(await sentBack.mind.next(around("you"), signal), { kind: "step", step: fixed, thought: "Protect." });
  assert.equal(sentBack.action.requests.length, 2);
  assert.match(sentBack.action.requests[1]?.at(-1)?.content ?? "", /the order is around you \(at 0 64 0, where you stand\): protect_area is for another player's home only: your own land comes with what you build: a house makes your home plot, and a farm or a pen adds one beside it/u);
  const once = scriptedMind();
  once.action.reply({ thought: "Protect.", step: protect }, { thought: "Protect.", step: protect });
  assert.deepEqual(await once.mind.next(around("you"), signal), { kind: "step", step: protect, thought: "Protect." });
  assert.equal(once.action.requests.length, 2, "sent back once, then it stands");
  const levelled = scriptedMind();
  levelled.action.reply({ thought: "Level.", step: level }, { thought: "Level.", step: level });
  await levelled.mind.next(around("you"), signal);
  assert.match(levelled.action.requests[1]?.at(-1)?.content ?? "", /omit "around"/u);
  const stands = scriptedMind();
  stands.action.reply({ thought: "Protect.", step: protect });
  assert.deepEqual(await stands.mind.next(around("speaker"), signal), { kind: "step", step: protect, thought: "Protect." });
  assert.equal(stands.action.requests.length, 1);
  // The speaker's home (plan farm-by-home-a2 T1): the order is around her house, not her own spot, so it is not sent back.
  const home = scriptedMind();
  home.action.reply({ thought: "Protect.", step: protect });
  assert.deepEqual(await home.mind.next(around("home"), signal), { kind: "step", step: protect, thought: "Protect." });
  assert.equal(home.action.requests.length, 1, "place \"home\" is not sent back");
});

test("the chat prompt gives examples for the routes and places the 2026-10-11 re-run got wrong (A6: come here, around you, where you are)", () => {
  const prompt = chatSystemPrompt(testPersona());
  assert.match(prompt, /"come here", "follow me", "get me 5 logs"\s+are "act" even though your line answers them/u);
  assert.match(prompt, /"protect the area around you" are "you", never "speaker"; "come here", "build me a house here", "around me" are "speaker"/u);
});

test("the around-you send-back is once per step, not once per objective (live L7: step 1 spent it, step 2 'protect Tester's area' went through)", async () => {
  const input = workInput("protect the area around you", { objective: { text: "protect the area around you", requester: "Steve", purpose: null, place: "you" } });
  const level = { skill: "level_area", around: "Steve", radius: 5 } as const;
  const protect = { skill: "protect_area", player: "Steve", label: "my place" } as const;
  const fixed = { skill: "protect_area", player: "Ayla", label: "my place" } as const;
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Level.", step: level }, { thought: "Level.", step: level });
  assert.equal((await mind.next(input, signal)).kind, "step");
  assert.equal(action.requests.length, 2, "step 1 sent back once, then it stands");
  action.reply({ thought: "Protect.", step: protect }, { thought: "Protect.", step: fixed });
  assert.deepEqual(await mind.next(input, signal), { kind: "step", step: fixed, thought: "Protect." });
  assert.equal(action.requests.length, 4, "step 2 is sent back too");
  assert.match(action.requests[3]?.at(-1)?.content ?? "", /the order is around you/u);
});

test("content checks have their own budget: two send-backs and a malformed reply are not a bad reply (C21)", async () => {
  const input = workInput("protect the area around you", { objective: { text: "protect the area around you", requester: "Steve", purpose: null, place: "you" } });
  const protect = { skill: "protect_area", player: "Steve", label: "my place" } as const;
  const fixed = { skill: "protect_area", player: "Ayla", label: "my place" } as const;
  const give = { skill: "give_item", player: "Steve", item: "oak_log", count: 4 } as const;
  const { action, mind } = scriptedMind();
  // Sent back as a repeat of the step that just succeeded, then around-you, with one reply that is not JSON between.
  action.reply({ thought: "a", step: give }, { thought: "b", step: protect }, "not json at all", { thought: "c", step: fixed });
  const withSteps = { ...input, steps: [{ step: describeStep(give), outcome: "done" as const, detail: "gave 4 oak_log" }] };
  assert.deepEqual(await mind.next(withSteps, signal), { kind: "step", step: fixed, thought: "c" });
  assert.equal(action.requests.length, 4);
});

test("a check that keeps sending back ends in a send-back error, not a bad reply, after its own budget", async () => {
  const { action, mind } = scriptedMind();
  const explore = { thought: "x", step: { skill: "explore", toward: "north", for: "air" } };
  action.reply(explore, explore, explore, explore, explore, explore);
  await assert.rejects(mind.next(workInput("find a site"), signal), (error: Error) => /\[LLM_SENT_BACK\]/u.test(error.message) && !/LLM_BAD_REPLY/u.test(error.message));
});

test("chat-tier content checks have the send-back budget too, not the format budget: they never end as a bad reply (review R19)", async () => {
  const later = { say: "Later!", route: "later", request: "build a house" };
  const act = { say: "On it.", route: "act", request: "build a house" };
  const input = { ...chatInput("build me a house"), canWait: false };
  {
    // Three content refusals in a row (the format budget is two repairs) and the fourth reply is taken.
    const { chat, mind } = scriptedMind();
    chat.reply(later, later, later, act);
    const decision = await mind.chat(input, signal);
    assert.equal(decision.route, "act");
    assert.equal(chat.requests.length, 4);
  }
  {
    const { chat, mind } = scriptedMind();
    chat.reply(later, later, later, later, later, later);
    await assert.rejects(mind.chat(input, signal), (error: Error) => /\[LLM_SENT_BACK\]/u.test(error.message) && !/LLM_BAD_REPLY/u.test(error.message));
  }
  {
    // A reply that is not JSON still takes the format budget alone.
    const { chat, mind } = scriptedMind();
    chat.reply("nope", "still nope", "nope again");
    await assert.rejects(mind.chat(input, signal), /\[LLM_BAD_REPLY\]/u);
  }
});

test("the chat range is told, and a shout offered, only when the server limits talk", () => {
  const off = chatSystemPrompt(testPersona());
  assert.doesNotMatch(off, /shout|blocks: nobody farther/iu);
  const on = chatSystemPrompt(testPersona(), true, { range: 64, foodCost: 1 });
  assert.match(on, /Talk carries about 64 blocks: nobody farther away hears it, and you are not told/u);
  assert.match(on, /A shout reaches everyone and costs a little hunger/u);
  assert.match(on, /"say": "...", "shout": false, "starts_now"/u);
  assert.doesNotMatch(off, /"shout": false/u);
});

test("a shout in the reply reaches the decision only when the server limits talk", async () => {
  const reply = { say: "Hello far away!", shout: true, route: "talk", request: "" };
  const local = scriptedMind();
  local.chat.reply(reply);
  const localMind = new LlmMind({ chat: local.chat, action: local.action, planner: local.planner }, undefined, { range: 64 });
  assert.deepEqual(await localMind.chat(chatInput("anyone there?"), signal), { say: "Hello far away!", route: "talk", request: "", shout: true });
  const { mind, chat } = scriptedMind();
  chat.reply(reply);
  assert.deepEqual(await mind.chat(chatInput("anyone there?"), signal), { say: "Hello far away!", route: "talk", request: "" });
});

test("a heard line shows how far its speaker is when the server said so", async () => {
  const { mind, chat } = scriptedMind();
  chat.reply({ say: "Hi", route: "talk", request: "" }, { say: "Hi", route: "talk", request: "" });
  const input = chatInput("Ayla, can you hear me?");
  await mind.chat({ ...input, message: { ...input.message, distance: 41.6 } }, signal);
  assert.match(chat.requests[0]?.at(-1)?.content ?? "", /Steve says in chat, naming you from 42 blocks away: /u);
  await mind.chat(input, signal);
  assert.doesNotMatch(chat.requests[1]?.at(-1)?.content ?? "", /blocks away/u);
});

const opening = () => ({
  persona: testPersona(), kind: "chance" as const, near: [{ username: "Theo", distance: 10, lastTalk: null }], activity: "idle", lately: [],
  lastFailed: null, calling: false,
});

test("an opening asks for items only when it was given relations, and reads asks_of", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, can you give me 5 iron_ingot?", asks_of: ["Theo"], asks_what: "5 iron_ingot" };
  chat.reply(reply, reply);
  const withRelations = await mind.openConversation({ ...opening(), relations: ["You have not dealt with Theo before."] }, signal);
  assert.deepEqual([withRelations.asksOf, withRelations.asksWhat], [["Theo"], "5 iron_ingot"]);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"asks_of": the names your own line asks/u);
  const without = await mind.openConversation(opening(), signal);
  assert.deepEqual([without.asksOf, without.asksWhat], [undefined, undefined]);
  assert.doesNotMatch(chat.requests[1]?.[0]?.content ?? "", /asks_of/u);
});

test("openConversation reads the opening reply", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ open: true, to: ["Theo"], topic: "the mine", length: "medium", say: "Theo! How's the mine going?" }, { open: false });
  assert.deepEqual(await mind.openConversation(opening(), signal), { open: true, to: ["Theo"], topic: "the mine", length: "medium", say: "Theo! How's the mine going?" });
  assert.deepEqual(await mind.openConversation(opening(), signal), { open: false, to: [], topic: "", length: "short", say: "" });
});

test("an opening's prompt shows the village field and facts only when given them, and its proposal is read only then, from an opening that opens, with action propose", async () => {
  const facts = "Living together with Theo: their land: no home, 0 farms, 0 pens. Yours: no home, 0 farms, 0 pens. By default the one with less moves: you.";
  const proposal = { open: true, to: ["Theo"], topic: "the village", length: "short", say: "Theo, shall we live together?", village: { action: "propose", mover: "me" } };
  const withFacts = { ...opening(), village: { facts } };
  const { chat, mind } = scriptedMind();
  chat.reply(proposal);
  assert.deepEqual((await mind.openConversation(withFacts, signal)).village, { action: "propose", mover: "me" });
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"length": "short", "village": null, "say"/u);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Living together with Theo: their land: no home/u);
  const decisionOf = async (reply: object, input: ReturnType<typeof opening> & { village?: { facts: string } } = withFacts) => {
    const scripted = scriptedMind();
    scripted.chat.reply(reply);
    return (await scripted.mind.openConversation(input, signal)).village;
  };
  assert.equal(await decisionOf({ ...proposal, village: null }), undefined, "null is no proposal");
  assert.equal(await decisionOf({ ...proposal, village: "propose" }), undefined, "a string is no proposal");
  assert.equal(await decisionOf({ ...proposal, village: { action: "accept" } }), undefined, "only a propose is carried");
  assert.equal(await decisionOf({ ...proposal, open: false }), undefined, "an opening that does not open proposes nothing");
  assert.equal(await decisionOf(proposal, opening()), undefined, "without the village facts no proposal is carried");
  const plain = scriptedMind();
  plain.chat.reply(proposal);
  await plain.mind.openConversation(opening(), signal);
  assert.doesNotMatch(plain.chat.requests[0]?.[0]?.content ?? "", /"village"/u, "the prompt has no village field without the facts");
});

test("an opening with a length that does not exist gets one repair round", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ open: true, to: ["Theo"], topic: "x", length: "epic", say: "hi Theo" }, { open: true, to: ["Theo"], topic: "x", length: "long", say: "hi Theo" });
  assert.equal((await mind.openConversation(opening(), signal)).length, "long");
  assert.equal(chat.requests[1]?.length, 4);
});

test("chat reply close defaults to false, and is read inside a conversation only", async () => {
  const facts = { kind: "chance" as const, others: ["Steve"], opener: "Steve", topic: "", planned: null, lines: 3, minutes: 1, iAmOpener: false, sayGoodbye: false, lastGists: [] };
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "talk" }, { spoken_to: ["Ayla"], say: "bye", route: "talk", close: true }, { spoken_to: ["Ayla"], say: "bye", route: "talk", close: true });
  assert.equal((await mind.chat({ ...chatInput("hm", false), conversation: facts }, signal)).close, undefined);
  assert.equal((await mind.chat({ ...chatInput("bye", false), conversation: facts }, signal)).close, true);
  assert.equal((await mind.chat(chatInput("bye"), signal)).close, undefined, "not in a conversation");
});

test("the chat request carries the conversation block only inside a conversation, and the line of a member is hers", async () => {
  const facts = { kind: "chance" as const, others: ["Steve"], opener: "Steve", topic: "ore", planned: null, lines: 3, minutes: 1, iAmOpener: false, sayGoodbye: false, lastGists: [] };
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "talk" }, { spoken_to: ["Ayla"], say: "ok", route: "talk" });
  const decision = await mind.chat({ ...chatInput("and then?", false), conversation: facts }, signal);
  assert.equal(decision.say, "ok", "an unnamed line from a member is answered");
  assert.match(chat.requests[0]?.[1]?.content ?? "", /This conversation:/u);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"close"/u);
  await mind.chat(chatInput("hey Ayla"), signal);
  assert.doesNotMatch(chat.requests[1]?.[1]?.content ?? "", /This conversation:/u);
  assert.doesNotMatch(chat.requests[1]?.[0]?.content ?? "", /"close"/u);
});

test("a line left alone without the model says so", async () => {
  const { chat, mind } = scriptedMind();
  const left = await mind.chat({ ...chatInput("Opus, come here", false), snapshot: crowded() }, signal);
  assert.equal(left.route, "ignore");
  assert.equal(left.asked, false, "no chat model call was made");
  assert.equal(chat.requests.length, 0);
  chat.reply({ spoken_to: ["Ayla"], say: "ok", route: "talk" });
  const answered = await mind.chat(chatInput("hey Ayla"), signal);
  assert.equal(answered.asked, undefined, "a call was made");
  assert.equal(chat.requests.length, 1);
  // Left alone after the model read it (a greeting to everyone another bot claims): a call was made, so no token goes back.
  chat.reply({ spoken_to: ["everyone"], asks: "", say: "Hey!", route: "talk", request: "" });
  const afterCall = await mind.chat(chatInput("sups boys ?", false), signal);
  assert.equal(afterCall.route, "ignore");
  assert.equal(afterCall.asked, undefined, "the model was called");
  assert.equal(chat.requests.length, 2);
});

test("the chat request says how many earlier lines were not read", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { spoken_to: ["Ayla"], say: "ok", route: "talk" } as const;
  chat.reply(reply, reply, reply);
  await mind.chat({ ...chatInput("hey Ayla"), unreadLines: 4 }, signal);
  await mind.chat({ ...chatInput("hey Ayla"), unreadLines: 1 }, signal);
  await mind.chat(chatInput("hey Ayla"), signal);
  const requests = chat.requests.map((request) => request[1]?.content ?? "");
  assert.match(requests[0]!, /\(4 earlier lines from Steve were not read/u);
  assert.match(requests[1]!, /\(1 earlier line from Steve was not read/u);
  assert.doesNotMatch(requests[2]!, /earlier line/u);
  assert.ok(requests[0]!.indexOf("earlier lines") < requests[0]!.indexOf("New message:"), "before the message");
});

test("the chat request says how many of the speaker's requests it holds", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { spoken_to: ["Ayla"], say: "ok", route: "talk" } as const;
  chat.reply(reply, reply, reply);
  await mind.chat({ ...chatInput("hey Ayla"), speakerOrders: { open: 1, max: 3 } }, signal);
  await mind.chat({ ...chatInput("hey Ayla"), speakerOrders: { open: 3, max: 3 } }, signal);
  await mind.chat(chatInput("hey Ayla"), signal);
  const requests = chat.requests.map((request) => request[1]?.content ?? "");
  assert.match(requests[0]!, /You hold 1 of Steve's requests \(the most you take from one player is 3\)\./u);
  assert.doesNotMatch(requests[0]!, /cannot be taken/u);
  assert.match(requests[1]!, /You hold 3 of Steve's requests \(the most you take from one player is 3\)\. A new request from them cannot be taken on until one of these ends: answer it with "talk"\./u);
  assert.doesNotMatch(requests[2]!, /You hold/u);
  assert.ok(requests[1]!.indexOf("You hold") < requests[1]!.indexOf("New message:"), "before the message");
});

test("at the cap an act reply is sent back once, then passes", async () => {
  const { chat, mind } = scriptedMind();
  const act = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 sand", starts_now: true };
  chat.reply(act, act);
  const decision = await mind.chat({ ...chatInput("Ayla, 5 sand please"), speakerOrders: { open: 3, max: 3 } }, signal);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.[chat.requests[1].length - 1]?.content ?? "", /^That was not valid \("act" cannot take a new request: you already hold 3 of Steve's; answer with "talk"\)/u);
  assert.equal(decision.route, "act", "the second reading passes: the agent refuses the order");
  const later = { ...act, route: "later" };
  chat.reply(later, later);
  const waiting = await mind.chat({ ...chatInput("Ayla, 5 sand please"), canWait: true, speakerOrders: { open: 3, max: 3 } }, signal);
  assert.equal(chat.requests.length, 4);
  assert.match(chat.requests[3]?.[chat.requests[3].length - 1]?.content ?? "", /"later" cannot take a new request/u);
  assert.equal(waiting.route, "later");
  chat.reply(act);
  await mind.chat({ ...chatInput("Ayla, 5 sand please"), speakerOrders: { open: 2, max: 3 } }, signal);
  assert.equal(chat.requests.length, 5, "below the cap nothing is sent back");
});

test("at the cap a reply carrying a trade or a stop with a request is not sent back", async () => {
  const { chat, mind } = scriptedMind();
  const atCap = { speakerOrders: { open: 3, max: 3 } };
  chat.reply({ ...TALK, route: "act", request: "give Steve 5 oak_log", starts_now: true, trade: TRADE });
  await mind.chat({ ...withRelations(true), ...atCap }, signal);
  assert.equal(chat.requests.length, 1, "a trade is no new order");
  chat.reply({ spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "collect 5 sand" });
  const stop = await mind.chat({ ...chatInput("Ayla, stop and get 5 sand"), ...atCap }, signal);
  assert.equal(chat.requests.length, 2, "a stop with a request frees the cap first");
  assert.equal(stop.route, "stop");
});

// Plan 2026-12-25-vg1-talk T7: the agent sets `orderRefusal` when the mood roll turned the speaker's orders down.
const REFUSAL = "you do not follow Steve's orders now";
const YES_TO_STEVE = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 sand", starts_now: true };
const refusedLine = (): ChatInput => ({ ...chatInput("Ayla, 5 sand please"), orderRefusal: REFUSAL });
const lastTurn = (request: readonly { readonly content: string }[] | undefined) => request?.at(-1)?.content ?? "";

test("under an order refusal an act or later goes back once, then stands with nothing said: no cap or starts_now send-back", async () => {
  for (const route of ["act", "later"]) {
    const { chat, mind } = scriptedMind();
    const yes = { ...YES_TO_STEVE, route, starts_now: false };
    chat.reply(yes, yes);
    const decision = await mind.chat({ ...refusedLine(), speakerOrders: { open: 3, max: 3 } }, signal);
    assert.ok(lastTurn(chat.requests[1]).startsWith(`That was not valid (${REFUSAL})`), lastTurn(chat.requests[1]));
    assert.equal(chat.requests.length, 2, route);
    assert.deepEqual([decision.route, decision.say], [route, ""]);
  }
});

test("under an order refusal a remark, a talk, a stop and a trade take one call", async () => {
  const oneCall = [
    { ...YES_TO_STEVE, type: "remark" },
    { spoken_to: ["Ayla"], say: "Hi.", route: "talk", request: "" },
    { spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "" },
    { ...TALK, route: "act", request: "give Steve 5 oak_log", starts_now: true, trade: TRADE },
  ];
  for (const reply of oneCall) {
    const { chat, mind } = scriptedMind();
    chat.reply(reply);
    await mind.chat({ ...withRelations(true), orderRefusal: REFUSAL }, signal);
    assert.equal(chat.requests.length, 1, JSON.stringify(reply));
  }
});

test("under an order refusal a trade reply that does not start now still goes back", async () => {
  const { chat, mind } = scriptedMind();
  const deal = { ...TALK, route: "act", request: "give Steve 5 oak_log", starts_now: false, trade: TRADE };
  chat.reply(deal, { ...deal, starts_now: true });
  const decision = await mind.chat({ ...withRelations(true), orderRefusal: REFUSAL }, signal);
  assert.match(lastTurn(chat.requests[1]), /"starts_now" is false/u);
  assert.equal(decision.startsNow, true);
});

test("a complaint sent back under an order refusal keeps its type: retyped request, it takes no order", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(COMPLAINT_ACT, { ...COMPLAINT_ACT, type: "request", say: "On it!" });
  const decision = await mind.chat({ ...complaintLine(), orderRefusal: REFUSAL }, signal);
  assert.deepEqual(decision, { to: ["Ayla"], say: "", route: "talk", request: "", type: "complaint" });
  assert.equal(chat.requests.length, 2);
});

// The roll turned the speaker's orders down (plan 2026-12-23-relation-score-range-a7 Task 29; live t27i, 2026-12-22: "You got it, boss!", then nothing): a yes goes back once.
const refusingInput = (message: string, orders: readonly string[] = [], open = orders.length): ChatInput => ({
  ...chatInput(message), canWait: true, relations: { block: "", tradeOn: true, refuses: true }, orderRefusal: REFUSAL,
  ...(open > 0 && { speakerOrders: { open, max: 3, texts: orders } }),
});
const YES = { spoken_to: ["Ayla"], say: "Sure thing!", route: "act", request: "get 5 sand", starts_now: true };
/** Whether the last call was sent back for the roll. */
const refusedForTheRoll = (request: Parameters<typeof lastTurn>[0]) => lastTurn(request).startsWith(`That was not valid (${REFUSAL})`);

test("a yes on a turned-down roll is sent back once, before the order cap and starts_now, and a second yes is returned at once", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...YES, starts_now: false }, { ...YES, starts_now: false });
  const decision = await mind.chat(refusingInput("Ayla, 5 sand please", ["build a house"], 3), signal);
  assert.equal(chat.requests.length, 2);
  assert.ok(refusedForTheRoll(chat.requests[1]), lastTurn(chat.requests[1]));
  assert.deepEqual([decision.route, decision.request, decision.say], ["act", "get 5 sand", ""], "the promise is not said: the agent refuses the order");
  chat.reply({ ...YES, route: "later" }, { ...YES, route: "later" });
  assert.equal((await mind.chat(refusingInput("Ayla, 5 sand please"), signal)).route, "later", "later is held as act is, and the flag starts anew on each call");
  assert.equal(chat.requests.length, 4);
});

test("a talk, a yes repeating an open order, a yes carrying a trade, and a yes with no turned-down roll are not sent back", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], say: "No.", route: "talk", request: "" });
  await mind.chat(refusingInput("Ayla, 5 sand please"), signal);
  chat.reply({ ...YES, route: "later", say: "No rush!" });
  await mind.chat(refusingInput("Ayla, thanks, no rush", ["Get 5 sand."]), signal);
  chat.reply({ ...YES, trade: TRADE });
  await mind.chat(refusingInput("Ayla, 5 sand please"), signal);
  chat.reply(YES);
  await mind.chat({ ...chatInput("Ayla, 5 sand please"), canWait: true, relations: { block: "", tradeOn: true } }, signal);
  assert.equal(chat.requests.length, 4, "one call each");
});

test("with a trade open the roll holds back only a yes to an activity: a yes to no activity is the trade's business", async () => {
  const { chat, mind } = scriptedMind();
  const persona = testPersona({ preferences: { loves: ["farming"], likes: ["building"], dislikes: [], hates: [] } });
  const during = (message: string): ChatInput => ({ ...refusingInput(message), persona, relations: { block: "", tradeOn: true, refuses: true, tradeOpen: true } });
  chat.reply({ ...YES, work: "none" });
  assert.equal((await mind.chat(during("Ayla, so, the sand?"), signal)).say, "Sure thing!");
  assert.equal(chat.requests.length, 1, "one call");
  chat.reply({ ...YES, work: "trading" }, { ...YES, work: "trading" });
  assert.equal((await mind.chat(during("Ayla, so, the sand?"), signal)).say, "Sure thing!");
  assert.equal(chat.requests.length, 3);
  assert.match(chat.requests.at(-1)?.at(-1)?.content ?? "", /but give no "trade"/u, "trading with no terms goes back for them, not for the roll");
  chat.reply({ ...YES, work: "building" }, { ...YES, work: "building" });
  assert.equal((await mind.chat(during("Ayla, build a hut"), signal)).say, "");
  assert.equal(chat.requests.length, 5, "the activity goes back once");
  assert.ok(refusedForTheRoll(chat.requests.at(-1)), lastTurn(chat.requests.at(-1)));
});

// Main's errand (a swap to make with someone else) is an order, never the open trade's own business.
test("with a trade open the roll holds back a yes to a swap with someone else", async () => {
  const { chat, mind } = scriptedMind();
  const errand = { ...YES, say: "On my way!", request: "offer Theo 1 bread for 2 iron", work: "trading", trade: { ...TRADE, with: "Theo" } };
  const line = chatInput("Ayla, offer Theo 1 bread for 2 iron");
  const input: ChatInput = { ...line, canWait: true, snapshot: { ...line.snapshot, players: [...line.snapshot.players, { username: "Theo", position: { x: 3, y: 64, z: 0 } }] }, relations: { block: "", tradeOn: true, refuses: true, tradeOpen: true }, orderRefusal: REFUSAL };
  chat.reply(errand, errand);
  const decision = await mind.chat(input, signal);
  assert.ok(refusedForTheRoll(chat.requests[1]), lastTurn(chat.requests[1]));
  assert.deepEqual([chat.requests.length, decision.errand?.partner, decision.say], [2, "Theo", ""]);
});

test("a stop from a speaker the roll turned down never waits for a second answer, whatever its request says", async () => {
  // Live t27j (2026-12-22): the model wrote "stop what you are doing" as the request of two plain stops, and both went back.
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: ["Ayla"], say: "Stopping.", type: "request", route: "stop", request: "stop what you are doing" });
  const decision = await mind.chat(refusingInput("Ayla, stop what you are doing"), signal);
  assert.equal(chat.requests.length, 1);
  assert.deepEqual([decision.route, decision.say], ["stop", "Stopping."]);
});

test("a yes to a request the roll turned down goes back, and the refusal is what is said", async () => {
  const { chat, mind } = scriptedMind();
  for (const route of ["act", "later"]) {
    chat.reply({ ...YES, say: "You got it, boss!", route }, { spoken_to: ["Ayla"], say: "Get it yourself.", route: "talk" });
    const decision = await mind.chat(refusingInput("Ayla, 5 sand please"), signal);
    assert.ok(refusedForTheRoll(chat.requests.at(-1)), lastTurn(chat.requests.at(-1)));
    assert.deepEqual([decision.route, decision.say], ["talk", "Get it yourself."]);
  }
  assert.equal(chat.requests.length, 4);
});

// A remark needs no such answer: it is said as talk at once ("act on a remark is said as talk with one model call").
test("on a turned-down roll a question read as act goes back for its type first, and stays talk", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...YES, type: "question" }, YES);
  const decision = await mind.chat(refusingInput("Ayla, is that sand?"), signal);
  assert.match(lastTurn(chat.requests[1]), /a question is not a request/u);
  assert.deepEqual([chat.requests.length, decision.route, decision.say], [2, "talk", ""]);
});

// The roll also decides a "lend" and a "help" answer (plan 2026-12-26-collab-share-and-lend Task 4).
const ASKED_CHEST: ChatInput["chest"] = { asked: { list: [{ item: "bread", count: 3 }], held: [{ item: "bread", count: 10 }] } };
const ASKED_NEED: ChatInput["need"] = { from: "Steve", list: [{ item: "spruce_log", count: 64 }], work: "woodcutting", theirs: "hates", mine: "loves", held: 0 };
const ASKED_VOTE: ChatInput["vote"] = { id: "vote-1", kind: "join", asker: "Steve", candidate: "Steve", size: 3 };
/** Steve's line with a chest ask or a need shown, his roll turned down unless `rolledNo` is false. */
const askingInput = (shown: Pick<ChatInput, "chest" | "need" | "vote">, rolledNo = true): ChatInput => ({
  ...refusingInput("Ayla, could you help me out?"), ...shown, ...(!rolledNo && { relations: { block: "", tradeOn: true } }),
});
const ASKED_REPLY = { spoken_to: ["Ayla"], say: "Sure thing!", route: "talk", request: "" };
const sentBackText = (field: string) => `"${field}": "yes" is not open to you: you don't feel like doing what Steve asks right now; answer "${field}": "no", and "say" turns it down in your own words`;
const lastContent = (requests: readonly (readonly { readonly content: string }[])[]) => requests.at(-1)?.at(-1)?.content ?? "";

for (const [field, shown] of [["help", { need: ASKED_NEED }], ["lend", { chest: ASKED_CHEST }]] as const) {
  test(`a "${field}" yes on a turned-down roll goes back once, and a second yes is a "no" with nothing said`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply({ ...ASKED_REPLY, [field]: "yes" }, { ...ASKED_REPLY, [field]: "yes" });
    const decision = await mind.chat(askingInput(shown), signal);
    assert.equal(chat.requests.length, 2);
    assert.ok(lastContent(chat.requests).startsWith(`That was not valid (${sentBackText(field)})`), lastContent(chat.requests));
    assert.deepEqual([decision[field], decision.say], ["no", ""]);
  });

  test(`a "${field}" yes sent back once, then a "no" with its words, is said`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply({ ...ASKED_REPLY, [field]: "yes" }, { ...ASKED_REPLY, say: "Not today.", [field]: "no" });
    const decision = await mind.chat(askingInput(shown), signal);
    assert.deepEqual([chat.requests.length, decision[field], decision.say], [2, "no", "Not today."]);
  });
}

test("yes to both a need and a chest ask on a turned-down roll goes back once naming both", async () => {
  const { chat, mind } = scriptedMind();
  const both = { ...ASKED_REPLY, help: "yes", lend: "yes" };
  chat.reply(both, both);
  const decision = await mind.chat(askingInput({ need: ASKED_NEED, chest: ASKED_CHEST }), signal);
  assert.equal(chat.requests.length, 2);
  assert.match(lastContent(chat.requests), /^That was not valid \("lend": "yes" and "help": "yes" are not open to you: you don't feel like doing what Steve asks right now; answer "lend": "no" and "help": "no", and "say" turns it down in your own words\)/u);
  assert.deepEqual([decision.lend, decision.help, decision.say], ["no", "no", ""]);
});

test("a help yes beside a vote yes on a turned-down roll: the help is refused and the vote stands", async () => {
  const { chat, mind } = scriptedMind();
  const both = { ...ASKED_REPLY, help: "yes", vote: "yes" };
  chat.reply(both, both);
  const decision = await mind.chat(askingInput({ need: ASKED_NEED, vote: ASKED_VOTE }), signal);
  assert.deepEqual([chat.requests.length, decision.help, decision.vote], [2, "no", "yes"]);
});

test("a lend \"stop\", a \"no\", and a yes with no turned-down roll are not sent back", async () => {
  const { chat, mind } = scriptedMind();
  const lentOpen: ChatInput["chest"] = { lentOpen: { list: [{ item: "bread", count: 3 }] } };
  chat.reply({ ...ASKED_REPLY, lend: "stop" });
  assert.equal((await mind.chat(askingInput({ chest: lentOpen }), signal)).lend, "stop");
  chat.reply({ ...ASKED_REPLY, help: "no" });
  assert.equal((await mind.chat(askingInput({ need: ASKED_NEED }), signal)).help, "no");
  for (const [field, shown] of [["help", { need: ASKED_NEED }], ["lend", { chest: ASKED_CHEST }]] as const) {
    chat.reply({ ...ASKED_REPLY, [field]: "yes" });
    const decision = await mind.chat(askingInput(shown, false), signal);
    assert.deepEqual([decision[field], decision.say], ["yes", "Sure thing!"]);
  }
  assert.equal(chat.requests.length, 4, "one call each");
});

test("on a turned-down roll the need line and the lend line offer only \"no\"; without it they are as before", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { ...ASKED_REPLY, say: "Hi." };
  chat.reply(reply, reply);
  const shown = { need: ASKED_NEED, chest: ASKED_CHEST };
  await mind.chat(askingInput(shown), signal);
  await mind.chat(askingInput(shown, false), signal);
  const [refused = "", open = ""] = chat.requests.map((request) => request[1]?.content ?? "");
  assert.ok(refused.includes(`Answer "lend": "no" to refuse; leave "lend" out to say nothing about it.`), refused);
  assert.ok(refused.includes(`Say in "help": "no".`), refused);
  assert.doesNotMatch(refused, /"yes"/u);
  assert.ok(open.includes(`Answer "lend": "yes" to lend it out of your chests, "lend": {"bread": n} to lend fewer, "lend": "no" to refuse; leave "lend" out to say nothing about it.`), open);
  assert.ok(open.includes(`Say in "help": "yes" or "no".`), open);
});

test("sumUpConversation returns the gist", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ gist: "Talked with Theo about the mine." });
  assert.deepEqual(await mind.sumUpConversation({ persona: testPersona(), others: ["Theo"], topic: "the mine", lines: [{ speaker: "Theo", text: "hi" }] }, signal), { gist: "Talked with Theo about the mine.", partners: [] });
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Theo: "hi"/u);
});

test("an opening that names none of its listeners is sent back", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(
    { open: true, to: ["Bruno"], topic: "ground", length: "short", say: "The ground here is uneven." },
    { open: true, to: ["Bruno"], topic: "ground", length: "short", say: "Bruno, the ground here is uneven." },
  );
  const input = { ...opening(), near: [{ username: "Bruno", distance: 5, lastTalk: null }] };
  assert.equal((await mind.openConversation(input, signal)).say, "Bruno, the ground here is uneven.");
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /Bruno/u);
});

test("an everyone opening passes when it names one of those near", async () => {
  const input = { ...opening(), near: [{ username: "Ayla", distance: 5, lastTalk: null }, { username: "Bruno", distance: 6, lastTalk: null }] };
  for (const say of ["Salut Ayla !", "ayla, salut"]) {
    const { chat, mind } = scriptedMind();
    chat.reply({ open: true, to: ["everyone"], topic: "x", length: "short", say });
    assert.equal((await mind.openConversation(input, signal)).say, say);
    assert.equal(chat.requests.length, 1, "accepted at once");
  }
});

test("nameless openings beyond the send-back rounds fail the call", async () => {
  const { chat, mind } = scriptedMind();
  const nameless = { open: true, to: ["Theo"], topic: "x", length: "short", say: "Nice weather." };
  chat.reply(nameless, nameless, nameless, nameless, nameless, nameless);
  await assert.rejects(mind.openConversation(opening(), signal), /LLM_SENT_BACK/u);
});

test("no name is asked of an opening that does not open or says nothing", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ open: false, say: "Nice weather." }, { open: true, to: ["Theo"], topic: "x", length: "short", say: "" });
  assert.equal((await mind.openConversation(opening(), signal)).open, false);
  assert.equal((await mind.openConversation(opening(), signal)).say, "");
});

test("a repaired reply reports the sum of both attempts' waits in the model row", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.chat.reply("not json", { say: "Hi!", route: "talk", request: "" }).waitMs(300, 450);
  await mind.chat(chatInput("hello"), signal);
  assert.equal(calls[0]?.waitMs, 750);
});

test("a model that reports no wait leaves waitMs out of the row", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.chat.reply({ say: "Hi!", route: "talk", request: "" });
  await mind.chat(chatInput("hello"), signal);
  assert.equal(calls[0]?.waitMs, undefined);
});

test("each tier asks the model queue with its lane and priority: a person's line urgent at 0 or 1, a talk's summary 2.5 and narrate 1 in the chat lane, goal and work 4 (shared)", async () => {
  const models = scriptedMind();
  models.chat.reply({ say: "Hi!", route: "talk", request: "" });
  await models.mind.chat(chatInput("hello"), signal);
  assert.deepEqual(models.chat.options, [{ lane: "chat", priority: 0, urgent: true }]);

  models.chat.reply({ gist: "They talked." }, { say: "" });
  await models.mind.sumUpConversation({ persona: testPersona(), others: ["Theo"], topic: "the mine", lines: [] }, signal);
  await models.mind.narrate({ persona: testPersona(), objective: "make a farm", outcome: "progress", detail: "tilling", history: [] }, signal);
  assert.deepEqual(models.chat.options, [{ lane: "chat", priority: 0, urgent: true }, { lane: "chat", priority: 2.5, granted: undefined }, { lane: "chat", priority: 1 }]);

  models.action.reply({ done: "ok" });
  await models.mind.next(workInput("give Steve 5 oak_log"), signal);
  assert.deepEqual(models.action.options, [{ lane: "shared", priority: 4 }]);

  models.planner.reply({ objective: "Collect 16 oak_log for my base." });
  await models.mind.chooseObjective({ persona: testPersona(), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], opportunities: [], time: [], drawn: [], chances: [] }, signal);
  assert.deepEqual(models.planner.options, [{ lane: "shared", priority: 4 }]);
});

const GREETING = { spoken_to: ["everyone"], asks: "", language: "English", say: "Hey Steve!", route: "talk", request: "" };

test("a greeting to everyone that asks nothing is answered only when the bot claims the line", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(GREETING, GREETING, GREETING);
  const claimed = await mind.chat({ ...chatInput("sups boys ?", false), claimEveryoneLine: () => true }, signal);
  assert.deepEqual([claimed.route, claimed.say, claimed.to], ["talk", "Hey Steve!", ["everyone"]]);
  assert.equal((await mind.chat({ ...chatInput("sups boys ?", false), claimEveryoneLine: () => false }, signal)).route, "ignore");
  assert.equal((await mind.chat(chatInput("sups boys ?", false), signal)).route, "ignore", "no claim function: left alone as before");
});

test("a greeting the bot claimed and whose reply was sent back is still answered on the next round", async () => {
  const { chat, mind } = scriptedMind();
  const record = new EveryoneLines(() => 0);
  record.heard("Steve", "sups boys ?", "Vex", 30);
  record.heard("Steve", "sups boys ?", "Ayla", 5);
  // "act" with no request goes back after the claim was asked.
  chat.reply({ ...GREETING, route: "act", request: "" }, GREETING);
  const decision = await mind.chat({ ...chatInput("sups boys ?", false), claimEveryoneLine: () => record.claim("Steve", "sups boys ?", "Ayla") }, signal);
  assert.deepEqual([decision.route, decision.say], ["talk", "Hey Steve!"]);
  assert.equal(record.claim("Steve", "sups boys ?", "Vex"), false, "still one bot answers");
});

test("a line to everyone that asks something never calls the claim, and addressed or whispered lines neither", async () => {
  const { chat, mind } = scriptedMind();
  let claims = 0;
  const claimEveryoneLine = () => (claims += 1) > 0;
  chat.reply({ ...GREETING, asks: "who has bread?" });
  assert.equal((await mind.chat({ ...chatInput("anyone got bread?", false), claimEveryoneLine }, signal)).route, "talk");
  chat.reply({ ...GREETING, spoken_to: ["Ayla"] });
  assert.equal((await mind.chat({ ...chatInput("Ayla hi"), claimEveryoneLine }, signal)).route, "talk");
  chat.reply({ ...GREETING, spoken_to: ["Ayla"] });
  assert.equal((await mind.chat({ ...chatInput("psst", false), message: { username: "Steve", channel: "whisper", message: "psst", addressed: false }, claimEveryoneLine }, signal)).route, "talk");
  assert.equal(claims, 0);
});

test("a line that answers someone else is never claimed, even read as a greeting to everyone", async () => {
  const { chat, mind } = scriptedMind();
  let claims = 0;
  chat.reply(GREETING);
  const input = { ...chatInput("sups boys ?", false), history: [{ speaker: "Bob", text: "Steve, did you restart?", to: ["Steve"], at: Date.now() }], claimEveryoneLine: () => (claims += 1) > 0 };
  assert.equal((await mind.chat(input, signal)).route, "ignore");
  assert.equal(claims, 0);
});

const TRADE = { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" };
const TALK = { spoken_to: ["Ayla"], asks: "", language: "English", say: "Deal?", route: "talk", request: "" };
const withRelations = (tradeOn: boolean): ChatInput => ({ ...chatInput("Ayla, logs for bread?"), relations: { block: "Your relations:\nYou and Steve: friend (+2).", tradeOn } });

test("chat reads a trade and shows the relations block", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, trade: TRADE });
  const decision = await mind.chat(withRelations(true), signal);
  assert.deepEqual(decision.trade, { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" });
  assert.match(chat.requests[0]?.[1]?.content ?? "", /You and Steve: friend \(\+2\)/u);
});

test("a reply without trade still stands", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(TALK);
  const decision = await mind.chat(withRelations(true), signal);
  assert.equal(decision.say, "Deal?");
  assert.equal("trade" in decision, false);
});

test("a malformed trade is dropped, the say is kept", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, trade: { ...TRADE, give: [{ item: "oak_log", count: 99 }] } });
  const decision = await mind.chat(withRelations(true), signal);
  assert.equal(decision.say, "Deal?");
  assert.equal(decision.trade, undefined);
});

const withRequests = (requests: readonly string[]): ChatInput => ({ ...chatInput("Ayla, ok, I will bring it"), relations: { block: "Your relations:\nYou and Steve: friend (+2).", tradeOn: true, requests } });

test("asks_of parsed", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, asks_of: ["Theo", " Bruno ", "Theo", 3, ""], asks_what: "5 oak_log" }, { ...TALK, asks_of: "Theo" }, { ...TALK, asks_of: ["Theo"] });
  const decision = await mind.chat(withRelations(true), signal);
  assert.deepEqual([decision.asksOf, decision.asksWhat], [["Theo", "Bruno"], "5 oak_log"]);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"asks_of": the names your own line asks for items or for help \(a request, an order; not a question\)/u);
  const notAList = await mind.chat(withRelations(true), signal);
  assert.equal(notAList.asksOf, undefined, "a name that is not in a list asks nothing");
  const noWhat = await mind.chat(withRelations(true), signal);
  assert.deepEqual([noWhat.asksOf, noWhat.asksWhat], [["Theo"], "something"]);
});

test("my_request is read only when the speaker has open requests, and a malformed one is dropped", async () => {
  const { chat, mind } = scriptedMind();
  const mine = { n: 2, answer: "refused" };
  chat.reply({ ...TALK, my_request: mine }, { ...TALK, my_request: { n: 0, answer: "refused" } }, { ...TALK, my_request: { n: 1, answer: "maybe" } }, { ...TALK, my_request: "refused" }, { ...TALK, my_request: mine });
  const lines = ["1. You asked Steve for 5 oak_log 1 min ago.", "2. You asked Steve for bread 0 min ago."];
  const decision = await mind.chat(withRequests(lines), signal);
  assert.deepEqual(decision.myRequest, mine);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Your requests to Steve:\n1\. You asked Steve for 5 oak_log 1 min ago\.\n2\. You asked Steve for bread 0 min ago\.\n- "my_request"/u);
  for (const bad of [1, 2, 3]) assert.equal((await mind.chat(withRequests(lines), signal)).myRequest, undefined, `malformed ${bad}`);
  assert.equal((await mind.chat(withRequests([]), signal)).myRequest, undefined, "nothing open: nothing read");
  assert.doesNotMatch(chat.requests[4]?.[1]?.content ?? "", /Your requests to/u);
});

test("fields not asked when relations are off", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, asks_of: ["Theo"], asks_what: "bread", my_request: { n: 1, answer: "done" } });
  const decision = await mind.chat(withRelations(false), signal);
  assert.deepEqual([decision.asksOf, decision.asksWhat, decision.myRequest], [undefined, undefined, undefined]);
  assert.doesNotMatch(chat.requests[0]?.[0]?.content ?? "", /asks_of/u);
});

test("no trade paragraph and no trade read when tradeOn is false", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, trade: TRADE }, { ...TALK, trade: TRADE });
  const off = await mind.chat(withRelations(false), signal);
  assert.equal(off.trade, undefined);
  assert.doesNotMatch(chat.requests[0]?.[0]?.content ?? "", /"trade"/u);
  await mind.chat(withRelations(true), signal);
  assert.match(chat.requests[1]?.[0]?.content ?? "", /"trade"/u);
});

// Plan a7 Task 41: every gift sentence in the chat prompt moved how other lines are read, so the message part is that of 4952394ac.
test("the message part ends with the language line, with trading on, off or unwired", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...TALK, trade: TRADE }, TALK, TALK);
  const line = JSON.stringify("Ayla, logs for bread?");
  const message = `New message: Steve says in chat, naming you: ${line}\n("say" is written in this message's language, the one you name in "language".)`;
  for (const input of [withRelations(true), withRelations(false), chatInput("Ayla, logs for bread?")]) await mind.chat(input, signal);
  for (const request of chat.requests) assert.ok(request[1]?.content.endsWith(`\n\n${message}`), request[1]?.content);
  assert.equal(chat.requests.length, 3);
});

// Plan a7 Task 41: after a talk reply with no trade, one short call asks whether a gift was taken.
const THANKS = { spoken_to: ["Ayla"], asks: "", language: "English", say: "Thanks!", route: "talk", request: "" };
const GIFT = { gift: [{ item: "bread", count: 3 }] };
const GIFT_TRADE = { action: "accept" as const, give: [], get: GIFT.gift, first: "them" as const };
const GIFT_QUESTION = `You have answered Steve: "Thanks!"\nBefore your answer goes out: does Steve say in that message that they give you, Ayla, items of theirs for nothing, and do you take them? Telling you what they have, or where things are, gives you nothing. Answer with JSON only: {"gift": [{"item": "<item id>", "count": <number>}]} with what they hand you, or {"gift": null}.`;

const offering = (over: Partial<ChatInput> = {}, relations: Partial<NonNullable<ChatInput["relations"]>> = {}): ChatInput => ({ ...chatInput("Ayla, 3 bread for you"), relations: { block: "", tradeOn: true, ...relations }, ...over });

/** A model-call sink for the chat calls of a test: the second look's check (`family-check`) is no chat call, so it is left out. */
function chatRecords(calls: ModelCall[]): (call: ModelCall) => void {
  return (call) => { if (call.event !== "family-check") calls.push(call); };
}

/** A mind over `chat` alone, with its call records and log lines. */
function recordedMind(chat: ChatModel) {
  const calls: ModelCall[] = [];
  const logs: string[] = [];
  const mind = new LlmMind({ chat, action: chat, planner: chat }, chatRecords(calls), undefined, (line) => logs.push(line));
  return { mind, calls, logs };
}

test("a talk reply with no trade draws the gift question: the chat call's own text, one empty line, the question", async () => {
  // A small window after the first reply would refit a second prompt shorter: the question repeats the text as sent.
  const history = Array.from({ length: 30 }, (_, i) => ({ speaker: "Steve", text: `an old line number ${i} ${"about nothing ".repeat(6)}`, to: ["Ayla"], at: Date.now() }));
  const chat = new ScriptedModel("chat").replyCounted({ promptTokens: null, contextTokens: 3_000 }, THANKS).giftReply(GIFT);
  const { mind, calls, logs } = recordedMind(chat);
  const decision = await mind.chat(offering({ history }), signal);
  assert.deepEqual([decision.say, decision.trade, decision.tradeFromGiftQuestion], ["Thanks!", GIFT_TRADE, true]);
  const [reply, question] = [chat.requests[0], chat.giftAsks[0]?.turns];
  assert.deepEqual(question?.map((turn) => turn.role), ["system", "user"]);
  assert.equal(question?.[0]?.content, reply?.[0]?.content);
  assert.equal(question?.[1]?.content, `${reply?.[1]?.content}\n\n${GIFT_QUESTION}`);
  assert.deepEqual([chat.options, chat.giftAsks.map((ask) => ask.options)], [[{ lane: "chat", priority: 0, urgent: true }], [{ lane: "chat", priority: 0, urgent: true }]]);
  assert.deepEqual(calls.map((call) => [call.tier, call.event]), [["chat", undefined], ["chat", "gift-question"]]);
  assert.equal(calls[1]?.result, "gift: 3 bread", "words, as the monitor shows them");
  assert.deepEqual(logs, []);
});

for (const [what, reply, input, asked] of [
  ["a talk for her with nothing open", THANKS, offering(), true],
  ["her name in another case", { ...THANKS, spoken_to: ["ayla"] }, offering(), true],
  ["a trade field that is no trade", { ...THANKS, trade: "none" }, offering(), true],
  ["trading off", THANKS, offering({}, { tradeOn: false }), false],
  ["no relations", THANKS, chatInput("Ayla, 3 bread for you"), false],
  ["an order", { ...THANKS, route: "act", request: "dig" }, offering(), false],
  ["an order on a remark, said as talk", { ...THANKS, type: "remark", route: "act", request: "take the bread" }, offering(), true],
  ["a blank line", { ...THANKS, say: "  " }, offering(), false],
  ["a reply with a trade", { ...THANKS, trade: TRADE }, offering(), false],
  ["a line to everyone", { ...THANKS, spoken_to: ["everyone"], asks: "bread" }, offering(), false],
  ["a reply naming nobody", { ...THANKS, spoken_to: [] }, offering(), false],
  ["another agent speaking", THANKS, offering({ fromAgent: true }), false],
  ["a swap open with the speaker", THANKS, offering({}, { swapOpen: true }), false],
] as const) {
  test(`the gift question is ${asked ? "asked" : "not asked"} for ${what}`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply(reply);
    await mind.chat(input, signal);
    assert.deepEqual([chat.requests.length, chat.giftAsks.length], [1, asked ? 1 : 0]);
  });
}

const FOUR = [{ item: "bread", count: 1 }, { item: "dirt", count: 64 }, { item: "stick", count: 2 }, { item: "apple", count: 3 }];
for (const [what, answer, get] of [
  ["one entry of one", { gift: [{ item: "bread", count: 1 }] }, [{ item: "bread", count: 1 }]],
  ["four entries, counts 1 and 64", { gift: FOUR }, FOUR],
  ["five entries", { gift: [...FOUR, { item: "egg", count: 1 }] }, null],
  ["a count of 0", { gift: [{ item: "bread", count: 0 }] }, null],
  ["a count of 65", { gift: [{ item: "bread", count: 65 }] }, null],
  ["null", { gift: null }, null],
  ["an empty list", { gift: [] }, null],
  ["no gift field", { say: "Yes." }, null],
] as const) {
  test(`the gift question's answer: ${what}`, async () => {
    const chat = new ScriptedModel("chat").reply(THANKS).giftReply(answer);
    const { mind, calls, logs } = recordedMind(chat);
    const decision = await mind.chat(offering(), signal);
    assert.deepEqual(decision.trade, get === null ? undefined : { ...GIFT_TRADE, get });
    assert.equal(decision.say, "Thanks!");
    assert.deepEqual([chat.requests.length, chat.giftAsks.length], [1, 1], "one question, no repair round");
    assert.deepEqual(logs, []);
    assert.equal(calls[1]?.result, get === null ? "no gift" : `gift: ${get.map((entry) => `${entry.count} ${entry.item}`).join(", ")}`);
  });
}

test("a gift answer that is no JSON leaves the reply as it was, with no repair round and one log line", async () => {
  const chat = new ScriptedModel("chat").reply(THANKS).giftReply("Yes, the bread.", GIFT);
  const { mind, calls, logs } = recordedMind(chat);
  const decision = await mind.chat(offering(), signal);
  assert.deepEqual([decision.say, decision.route, decision.trade], ["Thanks!", "talk", undefined]);
  assert.equal(chat.giftAsks.length, 1);
  assert.equal(logs.length, 1, logs.join("\n"));
  assert.match(logs[0] ?? "", /\[Ayla\] gift question failed, the reply stands: .*not JSON/u);
  const record = calls[1];
  assert.deepEqual([record?.event, record?.replies, record?.turns.map((turn) => turn.role), record?.rounds], ["gift-question", ["Yes, the bread."], ["system", "user"], undefined]);
});

/**
 * A chat model that answers the first call with {@link THANKS} and leaves every later one to `later`; the second look's
 * check (`family-check`) is answered "fit" and is no call of `later`.
 */
function thenModel(later: () => Promise<ChatReply>): ChatModel {
  let made = 0;
  return {
    name: "chat",
    complete: async (turns) => {
      if (turns[0]?.content.startsWith("Children may play in this Minecraft world. You check") === true) return { text: '{"job_unfit":false,"say_unfit":false}', promptTokens: null, contextTokens: null };
      return (made += 1) === 1 ? { text: JSON.stringify(THANKS), promptTokens: null, contextTokens: null } : later();
    },
  };
}

test("a model that is away at the gift question leaves the reply as it was, with one log line", async () => {
  let reached = false;
  const { mind, logs } = recordedMind(thenModel(async () => { reached = true; throw new ModelUnavailable("[LLM_UNAVAILABLE] chat: no answer"); }));
  const decision = await mind.chat(offering(), signal);
  assert.equal(reached, true, "the gift question was asked");
  assert.deepEqual([decision.say, decision.trade], ["Thanks!", undefined]);
  assert.equal(logs.length, 1, logs.join("\n"));
  assert.match(logs[0] ?? "", /\[Ayla\] gift question failed, the reply stands: /u);
});

test("an abort during the gift question ends the chat call, with no log line", async () => {
  const stop = new AbortController();
  let reached = false;
  const { mind, logs } = recordedMind(thenModel(async () => { reached = true; stop.abort(); throw new DOMException("aborted", "AbortError"); }));
  await assert.rejects(mind.chat(offering(), stop.signal), { name: "AbortError" });
  assert.equal(reached, true, "the gift question was asked");
  assert.deepEqual(logs, []);
});

test("the gist returns the partners when relations are given", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ gist: "Talked iron.", partners: [{ name: "Theo", nudge: 4, why: "fair", has: ["iron_ingot"], needs: [] }] });
  const gist = await mind.sumUpConversation({ persona: testPersona(), others: ["Theo"], topic: "iron", lines: [], relations: [{ name: "Theo", block: "You and Theo: new." }] }, signal);
  assert.equal(gist.gist, "Talked iron.");
  assert.deepEqual(gist.partners, [{ name: "Theo", nudge: { value: 4, why: "fair" }, has: ["iron_ingot"], needs: [] }]);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"partners"/u);
  assert.match(chat.requests[0]?.[0]?.content ?? "", /"nudge": a whole number from -10 to [+]10/u);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /You and Theo: new\./u);
});

test("the gist without relations asks no partners and returns []", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ gist: "Talked iron.", partners: [{ name: "Theo", nudge: 3 }] });
  const gist = await mind.sumUpConversation({ persona: testPersona(), others: ["Theo"], topic: "iron", lines: [] }, signal);
  assert.deepEqual(gist, { gist: "Talked iron.", partners: [] });
  assert.doesNotMatch(chat.requests[0]?.[0]?.content ?? "", /partners/u);
});

test("the goal tier is told what it knows of the others only when there is something", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "mine iron" }, { objective: "mine iron" });
  const input = { persona: testPersona({ goal: "build a base" }), snapshot: new FakeRuntime().snapshot, places: [], areas: [], lately: [], opportunities: [], time: [], drawn: [], chances: [] };
  await mind.chooseObjective(input, signal);
  assert.doesNotMatch(planner.requests[0]?.[1]?.content ?? "", /What you know of the others/u);
  await mind.chooseObjective({ ...input, relations: ["You and Theo: friend (+2)."] }, signal);
  assert.match(planner.requests[1]?.[1]?.content ?? "", /What you know of the others:\n- You and Theo: friend \(\+2\)\./u);
});

test("the goal prompt describes trading only when it is among the available activities", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Trade." }, { objective: "Build." });
  await mind.chooseObjective(goalInput({ drawn: ["building", "trading"], chances: chancesOf("building", "trading") }), signal);
  await mind.chooseObjective(goalInput({ drawn: ["building"], chances: chancesOf("building") }), signal);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /trading is going to someone and swapping things you carry for something you need/u);
  assert.doesNotMatch(planner.requests[1]?.[0]?.content ?? "", /swapping things you carry/u);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /For trading, "for" is just trading items with someone: say in the objective what you need and who has it/u);
  assert.doesNotMatch(planner.requests[1]?.[0]?.content ?? "", /For trading/u);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /Ask <who> to trade me <count> <item> for some of my <item>", or, when someone said they need something you carry, "Offer <who> my <item>"/u, "both forms");
  assert.doesNotMatch(planner.requests[1]?.[0]?.content ?? "", /Offer <who>/u);
});


test("a goal reply whose \"for\" is trading plus the wanted item is the trading purpose, only while trading is available", async () => {
  const { planner, mind } = scriptedMind();
  planner.reply({ objective: "Ask Theo for iron.", for: "trading iron_ingot" }, { objective: "Ask Theo for iron.", for: "trading iron_ingot" });
  const withTrading = await mind.chooseObjective(goalInput({ drawn: ["building", "trading"], chances: chancesOf("building", "trading") }), signal);
  const without = await mind.chooseObjective(goalInput({ drawn: ["building"], chances: chancesOf("building") }), signal);
  assert.equal(withTrading.purpose, "trading");
  assert.equal(without.purpose, null);
});

test("a heard line from farther than her talk carries says so, a fact for her to weigh", async () => {
  const local = scriptedMind();
  local.chat.reply({ say: "Hi", route: "talk", request: "" }, { say: "Hi", route: "talk", request: "" });
  const mind = new LlmMind({ chat: local.chat, action: local.action, planner: local.planner }, undefined, { range: 64 });
  const input = chatInput("Ayla, can you hear me?");
  await mind.chat({ ...input, message: { ...input.message, distance: 150 } }, signal);
  assert.match(local.chat.requests[0]?.at(-1)?.content ?? "", /from 150 blocks away \(beyond your talk range\): /u);
  await mind.chat({ ...input, message: { ...input.message, distance: 30 } }, signal);
  assert.doesNotMatch(local.chat.requests[1]?.at(-1)?.content ?? "", /beyond/u);
});

test("a line heard from a speaker with no position says from far away, with the range words only under Localized Chat", async () => {
  const far = async (range: { range: number } | undefined, patch: Record<string, unknown>) => {
    const local = scriptedMind();
    local.chat.reply({ say: "Hi", route: "talk", request: "" });
    const mind = new LlmMind({ chat: local.chat, action: local.action, planner: local.planner }, undefined, range);
    const input = chatInput("Ayla, can you hear me?");
    await mind.chat({ ...input, ...patch, message: { ...input.message, ...(patch.message as object | undefined) } } as typeof input, signal);
    return local.chat.requests[0]?.at(-1)?.content ?? "";
  };
  assert.match(await far({ range: 64 }, { heardFarAway: true }), /says in chat, naming you from far away \(beyond your talk range\): /u);
  assert.match(await far(undefined, { heardFarAway: true }), /naming you from far away: /u);
  assert.doesNotMatch(await far(undefined, { heardFarAway: true }), /range/u);
  assert.match(await far({ range: 64 }, { heardFarAway: true, message: { distance: 150 } }), /from 150 blocks away \(beyond your talk range\)/u, "a number wins over far away");
  assert.doesNotMatch(await far({ range: 64 }, {}), /from far away/u);
});

test("a persona with preferences gets the feelings line before the new message", async () => {
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } as const;
  const { mind, chat } = scriptedMind();
  chat.reply({ work: "mining", say: "Ugh, stone.", route: "act", request: "get Tom 20 stone" });
  await mind.chat({ ...chatInput("get me 20 stone"), persona: testPersona({ preferences }), activity: "Build a small house", canWait: false }, signal);
  const request = chat.requests[0]?.at(-1)?.content ?? "";
  const line = "How you feel about work: you love farming, like building, dislike fighting monsters, hate mining. Your line may show it about the work asked, even when you take it on.";
  assert.ok(request.includes(line), request);
  assert.ok(request.indexOf(line) < request.indexOf("New message:"), "before the new message");
  assert.match(request, /taking a request on \(act\) stops it at once: you start right away, gladly or not, and never finish it first\./u);
});

test("no preferences: no feelings line; idle: no busy line (both read with the persona's request when busy)", async () => {
  const { mind, chat } = scriptedMind();
  chat.reply({ say: "Sure!", route: "act", request: "get Steve 20 stone" }, { say: "Sure!", route: "act", request: "get Steve 20 stone" });
  await mind.chat({ ...chatInput("get me 20 stone"), activity: "Build a small house", canWait: false }, signal);
  await mind.chat({ ...chatInput("get me 20 stone"), persona: testPersona({ preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } }), canWait: false }, signal);
  assert.doesNotMatch(chat.requests[0]?.at(-1)?.content ?? "", /How you feel about work/u);
  assert.match(chat.requests[0]?.at(-1)?.content ?? "", /stops it at once/u);
  assert.doesNotMatch(chat.requests[1]?.at(-1)?.content ?? "", /stops it at once/u);
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /How you feel about work/u);
});

test("the chat and goal lists never name the pen skill: its line is the work tier's alone (plan 2026-12-14-animal-farm-pen a8)", () => {
  const persona = testPersona();
  for (const prompt of [capabilities(persona), goalSystemPrompt(persona, []), chatSystemPrompt(persona)]) {
    assert.doesNotMatch(prompt, /"skill":"pen"|\bpen\b/u);
  }
  assert.match(skillUsage("pen", styleOrDefault(persona.style).family), /^\{"skill":"pen","do":"build","size":<5-9>,"beside":"<plot>","side":"<direction>"\}  build \(or mend and shut\) your pen touching your land/u);
});

test("no chat, goal or work system prompt names ask_help, and each is byte-equal to one without the skill (plan 2026-12-23-collab-s2b-needs Task 4)", () => {
  assert.ok((SKILL_NAMES as readonly string[]).includes("ask_help"));
  const persona = testPersona();
  const without = { ...persona, skills: SKILL_NAMES.filter((skill) => skill !== "ask_help") };
  for (const [name, prompt] of [["chat", (p: typeof persona) => chatSystemPrompt(p)], ["goal", (p: typeof persona) => goalSystemPrompt(p, [])], ["work", (p: typeof persona) => workSystemPrompt(p, true, true)]] as const) {
    assert.doesNotMatch(prompt(persona), /ask_help|ask help/u, name);
    assert.equal(prompt(persona), prompt(without), name);
  }
});

test("no chat, goal or work system prompt names move_things, and each is byte-equal to one without the skill (plan 2026-12-23-collab-s2b-needs Task 14)", () => {
  assert.ok((SKILL_NAMES as readonly string[]).includes("move_things"));
  const persona = testPersona();
  const without = { ...persona, skills: SKILL_NAMES.filter((skill) => skill !== "move_things") };
  for (const [name, prompt] of [["chat", (p: typeof persona) => chatSystemPrompt(p)], ["goal", (p: typeof persona) => goalSystemPrompt(p, [])], ["work", (p: typeof persona) => workSystemPrompt(p, true, true)]] as const) {
    assert.doesNotMatch(prompt(persona), /move_things|move things/u, name);
    assert.equal(prompt(persona), prompt(without), name);
  }
});

test("the work reply takes an ask_help step though no line offers it, and a refused field naming it is told it is not offered", async () => {
  const { action, mind } = scriptedMind();
  const step = { skill: "ask_help", items: [{ item: "spruce_log", count: 64 }], say: "Could you fetch me logs?" };
  action.reply({ step });
  assert.deepEqual(await mind.next(workInput("build a house"), signal), { kind: "step", step, thought: "" });
  action.reply({ step: { skill: "build", structure: "ask_help" } }, { step: { skill: "sleep" } });
  await mind.next(workInput("build a house"), signal);
  assert.match(action.requests.at(-1)?.at(-1)?.content ?? "", /ask_help is a skill that is not offered now/u);
});

/** Every system and user prompt of one chat, goal and work call, the work call's input changed by `work`. */
async function sentPrompts(persona: ReturnType<typeof testPersona>, work: Partial<WorkInput> = {}): Promise<string> {
  const models = scriptedMind();
  models.chat.reply({ say: "Sure!", route: "talk", request: "" });
  models.planner.reply({ objective: "gather wood", for: "none" });
  models.action.reply({ done: "rested" });
  await models.mind.chat({ ...chatInput("Ayla, hello"), persona }, signal);
  await models.mind.chooseObjective(goalInput({ persona }), signal);
  await models.mind.next({ ...workInput("build a house", work), persona }, signal);
  return JSON.stringify([models.chat.requests, models.planner.requests, models.action.requests]);
}

/** The work system prompt of one work call, its input changed by `work`. */
async function workSystemSent(work: Partial<WorkInput>): Promise<string> {
  const models = scriptedMind();
  models.action.reply({ done: "rested" });
  await models.mind.next(workInput("build a house", work), signal);
  return models.action.requests[0]?.[0]?.content ?? "";
}

const FREE_DOOR = { x: 40, y: 64, z: 9 };

test("with no claim offered no prompt names claim_house, and each is byte-equal to one without the skill (plan 2026-12-23-collab-s3-warehouse Task 11)", async () => {
  assert.ok((SKILL_NAMES as readonly string[]).includes("claim_house"));
  const persona = testPersona();
  const without = { ...persona, skills: SKILL_NAMES.filter((skill) => skill !== "claim_house") };
  const prompts = await sentPrompts(persona);
  assert.doesNotMatch(prompts, /claim_house|claim house/u);
  assert.equal(prompts, await sentPrompts(without));
  assert.equal(await sentPrompts(persona, { claimHouse: [] }), prompts, "an empty list offers nothing");
});

test("an offered claim adds one claim_house line with the door to the work prompt only, and none while a situation event decides", async () => {
  const offered = await workSystemSent({ claimHouse: [FREE_DOOR] });
  const line = '- {"skill":"claim_house","x":40,"y":64,"z":9}  make the house with that door your home: it walks there itself';
  assert.equal(offered.split("\n").filter((each) => each.includes("claim_house")).join(), line);
  assert.equal(offered.replace(`${line}\n`, ""), await workSystemSent({}), "nothing else changes");
  const info: SituationInfo = { kind: "bedtime", cause: "night has come", raisedAt: 0 };
  const view = situationView({ info, snapshot: new FakeRuntime().snapshot, places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  const deciding = await workSystemSent({ claimHouse: [FREE_DOOR], situation: { info, view, objective: null, running: null, deciding: true } });
  assert.doesNotMatch(deciding, /claim_house/u);
});

test("a claim its village votes on adds the say to the claim_house line, only then, and nothing else (plan 2026-12-23-collab-s4-votes Task 6)", async () => {
  const plain = await workSystemSent({ claimHouse: [FREE_DOOR] });
  const voted = await workSystemSent({ claimHouse: [FREE_DOOR], claimVote: true });
  const line = '- {"skill":"claim_house","x":40,"y":64,"z":9,"say":"<ask the members>"}  make the house with that door your home; the members vote first; it walks there itself';
  assert.equal(voted.split("\n").filter((each) => each.includes("claim_house")).join(), line);
  assert.equal(voted, plain.replace(/^- \{"skill":"claim_house".*$/mu, line));
  assert.equal(await workSystemSent({ claimVote: true }), await workSystemSent({}), "no offered door, no line");
});

test("the result of a claim vote is one work fact, left out while a situation event decides", async () => {
  const news = "the members said yes: claim_house for the house at 40 64 9.";
  const user = async (work: Partial<WorkInput>): Promise<string> => {
    const models = scriptedMind();
    models.action.reply({ done: "rested" });
    await models.mind.next(workInput("build a house", work), signal);
    return models.action.requests[0]?.at(-1)?.content ?? "";
  };
  const plain = await user({});
  const told = await user({ claimNews: news });
  assert.equal(told.split("\n").filter((each) => each === `- ${news}`).length, 1, told);
  assert.equal(told.replace(`- ${news}\n`, ""), plain, "nothing else changes");
  const info: SituationInfo = { kind: "bedtime", cause: "night has come", raisedAt: 0 };
  const view = situationView({ info, snapshot: new FakeRuntime().snapshot, places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  assert.doesNotMatch(await user({ claimNews: news, situation: { info, view, objective: null, running: null, deciding: true } }), /members said/u);
});

test("a refused field naming claim_house is told its line while it is offered, else that it is not", async () => {
  for (const [work, told] of [[{}, /claim_house is a skill that is not offered now/u], [{ claimHouse: [FREE_DOOR] }, /claim_house is a skill: \{"skill":"claim_house","x":40,"y":64,"z":9\}/u]] as const) {
    const { action, mind } = scriptedMind();
    action.reply({ step: { skill: "build", structure: "claim_house" } }, { step: { skill: "sleep" } });
    await mind.next(workInput("build a house", work), signal);
    assert.match(action.requests.at(-1)?.at(-1)?.content ?? "", told);
  }
});

test("with no village no system or user prompt names wall, and each is byte-equal to one without the skill (plan 2026-12-23-collab-s5-walls Task 13)", async () => {
  assert.ok((SKILL_NAMES as readonly string[]).includes("wall"));
  const persona = testPersona();
  const without = { ...persona, skills: SKILL_NAMES.filter((skill) => skill !== "wall") };
  const sent = async (who: typeof persona): Promise<string> => {
    const models = scriptedMind();
    models.chat.reply({ say: "Sure!", route: "talk", request: "" });
    models.planner.reply({ objective: "gather wood", for: "none" });
    models.action.reply({ done: "rested" });
    await models.mind.chat({ ...chatInput("Ayla, hello"), persona: who }, signal);
    await models.mind.chooseObjective(goalInput({ persona: who }), signal);
    await models.mind.next({ ...workInput("build a house"), persona: who }, signal);
    return JSON.stringify([models.chat.requests, models.planner.requests, models.action.requests]);
  };
  const prompts = await sent(persona);
  assert.equal(prompts, await sent(without));
  assert.doesNotMatch(workSystemPrompt(persona, true, true), /"skill":"wall"|^- $/mu);
});

test("the work reply takes a wall step though no line offers it, and a character without the skill cannot", async () => {
  const { action, mind } = scriptedMind();
  const step = { skill: "wall", stretch: "north 40,12", block: "cobblestone" };
  action.reply({ step });
  assert.deepEqual(await mind.next(workInput("build a wall"), signal), { kind: "step", step, thought: "" });
  action.reply({ step }, { step: { skill: "sleep" } });
  await mind.next({ ...workInput("build a wall"), persona: testPersona({ skills: ["sleep"] }) }, signal);
  assert.match(action.requests.at(-1)?.at(-1)?.content ?? "", /you cannot use wall/u);
});

/** A model that answers its replies in order, each with the wait the model queue would have reported for it. */
function timedModel(name: string, replies: { readonly text: string; readonly waitMs?: number }[]): ChatModel {
  const pending = [...replies];
  return {
    name,
    complete: async () => {
      const next = pending.shift();
      if (next === undefined) throw new Error("no reply left");
      return { text: next.text, promptTokens: null, contextTokens: null, ...(next.waitMs === undefined ? {} : { waitMs: next.waitMs }) };
    },
  };
}

/** A work call of a bedtime situation: the one that decides it, or a later step of the work it pushed. */
function bedtimeInput(deciding: boolean): WorkInput {
  const info: SituationInfo = { kind: "bedtime", cause: "night has come", raisedAt: 0 };
  const view = situationView({ info, snapshot: new FakeRuntime().snapshot, places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  return workInput("sleep", { situation: { info, view, objective: null, running: null, deciding } });
}

test("a person's line takes back a later step of a situation's work, never the call that decides the situation", async () => {
  for (const [deciding, takeBacks] of [[true, 0], [false, 1]] as const) {
    const logs: string[] = [];
    const queue = new ModelQueue({ slots: 2, chatSlots: 1, file: null, log: (line) => logs.push(line) });
    const server = controlledModel();
    const models = scriptedMind();
    const mind = new LlmMind({ chat: models.chat, action: queue.track(server.model, "bo"), planner: models.planner });
    const ada = queue.track(server.model, "ada");
    const busy = ada.complete([], signal, { keep: true });
    const stop = new AbortController();
    const step = assert.rejects(mind.next(bedtimeInput(deciding), stop.signal), /done with it/u);
    const line = ada.complete([], signal, { lane: "chat", priority: 0, urgent: true });
    await tick();
    assert.equal(logs.length, takeBacks, `deciding ${deciding}`);
    stop.abort(new Error("done with it"));
    await step;
    await server.drain();
    await Promise.all([busy, line]);
    assert.equal(queue.inFlight(), 0, `deciding ${deciding}`);
  }
});

test("a work call raised by a situation records its event and rounds", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.action.reply("not json", { done: "slept" });
  await mind.next(bedtimeInput(true), signal);
  assert.equal(calls[0]?.event, "bedtime");
  assert.deepEqual(calls[0]?.rounds, { repairs: 1, sendBacks: 0, reasons: [] });
  const keptShared = { lane: "shared", priority: 4, keep: true } as const;
  assert.deepEqual(models.action.options, [keptShared, keptShared], "a situation question is never taken back, in any of its rounds");
});

test("an own-goal call answered at once has no event, rounds or waitMs", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  models.action.reply({ done: "finished" });
  await mind.next(workInput("work"), signal);
  for (const key of ["event", "rounds", "waitMs"] as const) assert.equal(key in calls[0]!, false, key);
});

test("a send-back round records its reason", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: models.chat, action: models.action, planner: models.planner }, chatRecords(calls));
  const give = { skill: "give_item", player: "Steve", item: "oak_log", count: 4 } as const;
  models.action.reply({ thought: "Again.", step: give }, { thought: "Done.", done: "gave the logs" });
  const input = workInput("give me 4 oak logs", { steps: [{ step: describeStep(give), outcome: "done", detail: "gave 4 oak_log" }] });
  assert.deepEqual(await mind.next(input, signal), { kind: "done", summary: "gave the logs" });
  assert.deepEqual(calls[0]?.rounds, { repairs: 0, sendBacks: 1, reasons: ["just-succeeded"] });
});

test("a stopped call keeps its rounds", async () => {
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const controller = new AbortController();
  const action = timedModel("action", [{ text: "not json" }]);
  const stopping: ChatModel = { name: "action", complete: async (turns, reached) => { if (reached.aborted) throw reached.reason; const first = await action.complete(turns, reached); controller.abort(new Error("owner stop")); return first; } };
  const mind = new LlmMind({ chat: models.chat, action: stopping, planner: models.planner }, chatRecords(calls));
  await assert.rejects(mind.next(workInput("work"), controller.signal), /owner stop/u);
  assert.equal(calls[0]?.rounds?.repairs, 1);
  assert.match(calls[0]?.error ?? "", /owner stop/u);
});

test("a call's waitMs sums the waits of its rounds, 0 included", async () => {
  const cases: [number[], number][] = [[[300, 200], 500], [[0], 0]];
  for (const [waits, total] of cases) {
    const models = scriptedMind();
    const calls: ModelCall[] = [];
    const action = timedModel("action", waits.map((waitMs, index) => ({ text: index < waits.length - 1 ? "not json" : "{\"done\":\"finished\"}", waitMs })));
    const mind = new LlmMind({ chat: models.chat, action, planner: models.planner }, chatRecords(calls));
    await mind.next(workInput("work"), signal);
    assert.equal(calls[0]?.waitMs, total, `waits ${waits.join("+")}`);
  }
});

const ANSWER: ChatReply = { text: "{\"say\":\"ok\"}", promptTokens: null, contextTokens: null };
const NARRATE = { persona: testPersona(), history: [], objective: "work", outcome: "done" as const, detail: "finished" };

/** A chat model whose calls wait until the test answers them, in the order they reached it. */
function awaitingChat(): { model: ChatModel; pending: ((reply: ChatReply) => void)[] } {
  const pending: ((reply: ChatReply) => void)[] = [];
  return { model: { name: "chat", complete: () => new Promise<ChatReply>((resolve) => pending.push(resolve)) }, pending };
}

test("a held narrate aborted with no reason is recorded with its wait and rejects as the abort", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const queue = new ModelQueue({ slots: 1, file: null });
  const chat = awaitingChat();
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: queue.track(chat.model, "bo"), action: models.action, planner: models.planner }, chatRecords(calls));
  const holding = queue.track(chat.model, "ada").complete([], signal);
  const controller = new AbortController();
  const narrating = mind.narrate(NARRATE, controller.signal);
  await clock.advance(700);
  assert.equal(queue.waiting(), 1, "bo waits for the slot ada holds");
  controller.abort();
  const aborted = new AbortController();
  aborted.abort();
  const expected = aborted.signal.reason as Error;
  const error = await narrating.then(() => assert.fail("an aborted narrate must reject"), (rejection: unknown) => rejection);
  assert.ok(!(error instanceof TypeError), "the rejection is the abort, not a TypeError");
  assert.equal(calls.length, 1, "the aborted held call has its model record");
  assert.equal(calls[0]?.waitMs, 700);
  assert.equal(calls[0]?.error, expected.message);
  chat.pending[0]!(ANSWER);
  await holding;
});

test("a round that waited for a slot and then failed records its wait, and the rethrow keeps its class", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const queue = new ModelQueue({ slots: 1, file: null });
  const chat = awaitingChat();
  const failing: ChatModel = { name: "chat", complete: async () => { throw new ModelUnavailable("[LLM_UNAVAILABLE] chat: the model server did not answer"); } };
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat: queue.track(failing, "bo"), action: models.action, planner: models.planner }, chatRecords(calls));
  const holding = queue.track(chat.model, "ada").complete([], signal);
  const narrating = mind.narrate(NARRATE, signal);
  await clock.advance(1500);
  chat.pending[0]!(ANSWER);
  await holding;
  const error = await narrating.then(() => assert.fail("a failed narrate must reject"), (rejection: unknown) => rejection);
  assert.ok(error instanceof ModelUnavailable, "the rethrow is still a ModelUnavailable");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.waitMs, 1500);
});

test("a call whose second round waits for a slot and then fails sums the waits of both rounds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const queue = new ModelQueue({ slots: 1, file: null });
  const ada = awaitingChat();
  const failing: ChatModel = { name: "chat", complete: async () => { throw new ModelUnavailable("[LLM_UNAVAILABLE] chat: the model server did not answer"); } };
  const second = queue.track(failing, "bo");
  let rounds = 0;
  const chat: ChatModel = { name: "chat", complete: (turns, reached) => { rounds += 1; return rounds === 1 ? Promise.resolve({ ...ANSWER, text: "not json", waitMs: 300 }) : second.complete(turns, reached); } };
  const models = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat, action: models.action, planner: models.planner }, chatRecords(calls));
  const holding = queue.track(ada.model, "ada").complete([], signal);
  const narrating = mind.narrate(NARRATE, signal);
  await clock.advance(1500);
  assert.equal(queue.waiting(), 1, "the second round waits for the slot ada holds");
  ada.pending[0]!(ANSWER);
  await holding;
  const error = await narrating.then(() => assert.fail("a failed narrate must reject"), (rejection: unknown) => rejection);
  assert.ok(error instanceof ModelUnavailable, "the rethrow is still a ModelUnavailable");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.rounds?.repairs, 1);
  assert.equal(calls[0]?.waitMs, 1800, "300 ms from the first round and 1500 ms held for the second");
});

const askedChest: ChatInput["chest"] = { asked: { list: [{ item: "bread", count: 3 }], held: [{ item: "bread", count: 10 }] } };

test("a chat with an asked chest shows the ask, and the reply's lend comes back on the decision", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "fine", lend: "yes" });
  const input = { ...chatInput("Ayla, can I have 3 bread from your chest?"), chest: askedChest };
  const decision = await mind.chat(input, signal);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /"Steve" asks you for 3 bread; your chests hold 10 bread\./u);
  assert.equal(decision.lend, "yes");
});

test("a chat with no chest facts shows no lend line, and an empty chest is the same prompt", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "hi", lend: "yes" }, { spoken_to: "Ayla", route: "talk", say: "hi", lend: "yes" });
  const decision = await mind.chat(chatInput("Ayla, hi"), signal);
  await mind.chat({ ...chatInput("Ayla, hi"), chest: {} }, signal);
  assert.equal(decision.lend, undefined, "lend is dropped with no facts");
  assert.equal(chat.requests.length, 2);
  assert.equal(chat.requests[0]?.[1]?.content, chat.requests[1]?.[1]?.content);
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /"lend"/u);
});

test("a line left alone still carries the owner's lend answer", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: "unclear", route: "ignore", lend: "yes" });
  const decision = await mind.chat({ ...chatInput("can I have some bread?", false), chest: askedChest }, signal);
  assert.deepEqual({ route: decision.route, lend: decision.lend }, { route: "ignore", lend: "yes" });
});

const askedNeed: ChatInput["need"] = { from: "Steve", list: [{ item: "spruce_log", count: 64 }], work: "woodcutting", theirs: "hates", mine: "loves", held: 0 };
/** A need's whisper naming nobody, as the chat tier reads it when the need is shown. */
const needWhisper = (): ChatInput => ({ ...chatInput(""), message: { username: "Steve", channel: "whisper", message: "could someone fetch me some wood?", addressed: false }, need: askedNeed });

for (const [shown, question, keys] of [
  ["a need", { need: askedNeed }, ` "help": null,`],
  ["a vote", { vote: { id: "vote-1", kind: "join", asker: "Steve", candidate: "Steve", size: 3 } }, ` "vote": null,`],
  ["a chest ask", { chest: askedChest }, ` "lend": null,`],
  ["a need and a chest ask", { need: askedNeed, chest: askedChest }, ` "help": null, "lend": null,`],
] as const) {
  test(`a chat that shows ${shown} lists the asked field right before "say" in the reply example and names the fields in one line, and only that chat`, async () => {
    const { chat, mind } = scriptedMind();
    const reply = { spoken_to: "Ayla", route: "talk", say: "sure" };
    chat.reply(reply, reply, reply, reply);
    const bare = chatInput("Ayla, hi");
    await mind.chat({ ...bare, ...question }, signal);
    await mind.chat(bare, signal);
    await mind.chat({ ...bare, chest: {} }, signal);
    await mind.chat({ ...bare, chest: { lentOpen: { list: [{ item: "bread", count: 3 }] } } }, signal);
    const [asked = "", plain = "", emptyChest = "", openGrant = ""] = chat.requests.map((request) => request[0]?.content ?? "");
    assert.ok(asked.includes(`${keys} "say": "...",`), "the example lists the asked field before \"say\"");
    assert.equal(asked.replace(`${answerInstructions(answersAsked({ ...bare, ...question }))}\n`, "").replace(keys, ""), plain, "the system prompt gains that line and those keys, nothing else");
    assert.equal(emptyChest, plain, "a chest block with neither an ask nor a grant shows no question");
    assert.equal(openGrant, plain, "an open grant asks nothing: its \"stop\" is offered by the user line alone, as before");
  });
}

const PREFERENCES = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } as const;

for (const [who, preferences, before] of [
  ["a persona with preferences", PREFERENCES, `"work": "...",`],
  ["one without", undefined, `"language": "...",`],
] as const) {
  test(`with the village field, the reply example of ${who} lists "village" right before "say", after any asked field`, () => {
    const persona = testPersona(preferences === undefined ? {} : { preferences });
    const system = (asked: readonly "vote"[]): string => chatSystemPrompt(persona, true, undefined, false, { villageOn: true, asked });
    assert.ok(system([]).includes(`${before} "village": null, "say": "...",`), system([]));
    assert.ok(system(["vote"]).includes(`${before} "vote": null, "village": null, "say": "...",`), system(["vote"]));
  });
}

test("a reply that holds \"village\": null, as the example writes it, gives a decision with no village", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "ok", village: null });
  const decision = await mind.chat({ ...chatInput("Ayla, hi"), village: { facts: "Living together with Theo.", offered: false } }, signal);
  assert.equal("village" in decision, false);
});

test("a chat with a need shows its line in the user message and the reply's help comes back on the decision; with no need shown the help is dropped", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { spoken_to: "Ayla", route: "talk", say: "sure", help: "yes" };
  chat.reply(reply, reply);
  const { need: _need, ...bare } = needWhisper();
  const asked = await mind.chat(needWhisper(), signal);
  const unasked = await mind.chat(bare, signal);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /"Steve" asks you for 64 spruce_log \(woodcutting: they hate it, you love it\)\. You hold 0 such requests\. Say in "help": "yes" or "no"\./u);
  assert.doesNotMatch(chat.requests[1]?.[1]?.content ?? "", /"help"/u);
  assert.equal(asked.help, "yes");
  assert.equal(unasked.help, undefined, "help is dropped with no need shown");
});

test("a help answer on a reply held as for someone else comes back on the held reading", async () => {
  const { chat, mind } = scriptedMind();
  const held = { spoken_to: ["Player3"], say: "On it.", route: "act", request: "fetch wood", starts_now: true, help: "no" };
  chat.reply(held, held);
  const input = needWhisper();
  const decision = await mind.chat({ ...input, message: { ...input.message, message: "Ayla, can you fetch me some wood?", addressed: true } }, signal);
  assert.deepEqual([decision.route, decision.to, decision.help], ["ignore", ["Player3"], "no"]);
});

test("a help answer is no order: a reply the order checks would send back is taken once, with its help", async () => {
  const atCap: ChatInput = { ...needWhisper(), speakerOrders: { open: 3, max: 3 } };
  const replies = [
    { route: "act", request: "fetch wood", starts_now: false, help: "yes" },
    { route: "act", request: "", starts_now: true, help: "yes" },
    { route: "later", request: "fetch wood", help: "yes" },
    { route: "ignore", spoken_to: "Ayla", help: "no" },
  ];
  for (const reply of replies) {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: "Ayla", say: "sure", ...reply });
    const input = reply.route === "later" ? { ...needWhisper(), canWait: false } : atCap;
    const decision = await mind.chat(input, signal);
    assert.deepEqual([chat.requests.length, decision.help, decision.route], [1, reply.help, reply.route], JSON.stringify(reply));
  }
});

test("a need and a vote on one line are both shown, and one reply answers both", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "yes to both", help: "yes", vote: "no" });
  const decision = await mind.chat({ ...needWhisper(), vote: askedVote }, signal);
  const shown = chat.requests[0]?.[1]?.content ?? "";
  assert.match(shown, /"Steve" asks you for 64 spruce_log/u);
  assert.match(shown, /Vote: "Steve" asks to live on your village's land/u);
  assert.deepEqual([decision.help, decision.vote], ["yes", "no"]);
});

const askedVote: ChatInput["vote"] ={ id: "vote-1", kind: "join", asker: "Steve", candidate: "Steve", size: 3 };
/** A vote's whisper naming nobody, as the chat tier reads it when the vote is shown. */
const voteWhisper = (): ChatInput => ({ ...chatInput(""), message: { username: "Steve", channel: "whisper", message: "may I live by your village?", addressed: false }, vote: askedVote });

// What the code does now, no spec decides it: a help or vote answer returns before the order-refusal hold reads the
// reply. The roll decides a help "yes" (it goes back once, the tests of `askingInput` above); a vote's yes and a help's
// no are open on a turned-down roll, and the "act" beside them is not sent back.
test("on a turned-down roll an act that answers a vote with yes or a need with no is taken in one call, its line kept and its answer with it: it is not sent back for the roll (the join of main's order-refusal hold and the collaboration track's help and vote answers)", async () => {
  for (const [field, answer, input] of [["vote", "yes", voteWhisper()], ["help", "no", needWhisper()]] as const) {
    const { chat, mind } = scriptedMind();
    const reply = { ...YES_TO_STEVE, [field]: answer };
    chat.reply(reply, reply);
    const decision = await mind.chat({ ...input, relations: { block: "", tradeOn: true, refuses: true }, orderRefusal: REFUSAL }, signal);
    assert.deepEqual([chat.requests.length, decision.route, decision.say, decision[field]], [1, "act", YES_TO_STEVE.say, answer], field);
  }
});

test("a chat with a vote shows its line in the user message and the reply's vote comes back on the decision; with no vote shown the user message is as before and the vote is dropped, as is one neither yes nor no", async () => {
  const { chat, mind } = scriptedMind();
  const reply = { spoken_to: "Ayla", route: "talk", say: "", vote: "yes" };
  chat.reply(reply, reply);
  const { vote: _vote, ...bare } = voteWhisper();
  const asked = await mind.chat(voteWhisper(), signal);
  const unasked = await mind.chat(bare, signal);
  const line = `Vote: "Steve" asks to live on your village's land (3 members, you are one). The most yes wins, a tie refuses. Say in "vote": "yes" or "no".`;
  const shown = chat.requests[0]?.[1]?.content ?? "";
  const plain = chat.requests[1]?.[1]?.content ?? "";
  assert.ok(shown.split("\n").includes(line), shown);
  assert.equal(plain, shown.replace(`${line}\n\n`, ""), "the user message gains the line and its separator, nothing else");
  assert.equal(asked.vote, "yes");
  assert.equal(unasked.vote, undefined, "vote is dropped with no vote shown");
  chat.reply({ ...reply, vote: "maybe" });
  assert.equal((await mind.chat(voteWhisper(), signal)).vote, undefined, "a vote that is neither yes nor no is no answer");
});

// A shown question's line may name another bot (a join's names the host), so it is read as spoken to that bot: the
// answer is taken all the same, and a reply sent back for it could come again without the answer.
const shownOffer: ChatInput["village"] = { facts: "Living together with Steve.", offered: true, proposer: "Steve", mover: "them", seenOfferId: "Steve-Ayla-1" };
const offerWhisper = (): ChatInput => ({ ...needWhisper(), need: undefined, village: shownOffer });
for (const [shown, input, answer] of [
  ["vote", voteWhisper(), { vote: "yes" }],
  ["need", needWhisper(), { help: "yes" }],
  ["chest ask", { ...needWhisper(), need: undefined, chest: askedChest }, { lend: "yes" }],
  ["village offer (accept)", offerWhisper(), { village: { action: "accept" } }],
  ["village offer (refuse)", offerWhisper(), { village: { action: "refuse" } }],
] as const) {
  test(`an answer to a ${shown} on a line read as speaking to another is taken on the first reply, never sent back`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Player3"], say: "Sure.", route: "talk", request: "", ...answer }, { spoken_to: ["Player3"], say: "", route: "ignore", request: "" });
    const decision = await mind.chat(input, signal);
    assert.equal(chat.requests.length, 1);
    assert.deepEqual({ route: decision.route, to: decision.to, vote: decision.vote, help: decision.help, lend: decision.lend, village: decision.village }, { route: "ignore", to: ["Player3"], vote: undefined, help: undefined, lend: undefined, village: undefined, ...answer });
  });
}

test("a propose, or an accept with no offer shown, on a line read as speaking to another is sent back as any line", async () => {
  for (const [village, action] of [[shownOffer, "propose"], [{ facts: "Living together with Steve.", offered: false }, "accept"]] as const) {
    const { chat, mind } = scriptedMind();
    chat.reply({ spoken_to: ["Player3"], say: "Sure.", route: "talk", request: "", village: { action } }, { spoken_to: ["Player3"], say: "", route: "ignore", request: "" });
    await mind.chat({ ...offerWhisper(), village }, signal);
    assert.equal(chat.requests.length, 2, action);
  }
});

test("a vote answer on a reply held as for someone else comes back on the held reading", async () => {
  const { chat, mind } = scriptedMind();
  const held = { spoken_to: ["Player3"], say: "On it.", route: "act", request: "fetch wood", starts_now: true, vote: "no" };
  chat.reply(held, held);
  const input = voteWhisper();
  const decision = await mind.chat({ ...input, message: { ...input.message, message: "Ayla, can I live by your village?", addressed: true } }, signal);
  assert.deepEqual([decision.route, decision.to, decision.vote], ["ignore", ["Player3"], "no"]);
});

// A yes the code would not agree (plan 2026-12-23-collab-s1-move-in Task 5d): sent back once with the reason, and never said.
const NO_SIGN = "the host has no signed home: it needs a sign first";
const refusedOffer = (village: Partial<NonNullable<ChatInput["village"]>> = {}): ChatInput => ({
  ...chatInput("Ayla, shall we live together?"),
  village: { facts: "Living together.", offered: true, proposer: "Steve", mover: "me", seenOfferId: "o1", acceptProblem: () => NO_SIGN, ...village },
});
const noOfferShown = (village: Partial<NonNullable<ChatInput["village"]>> = {}): ChatInput => refusedOffer({ offered: false, seenOfferId: undefined, ...village });
const VILLAGE_YES = { say: "Yes, let us.", route: "talk", request: "", village: { action: "accept" } };
const NOT_YET = { say: "I cannot yet, Steve.", route: "talk", request: "", village: { action: "refuse" } };

async function answered(input: ChatInput, ...replies: (string | object)[]) {
  const { chat, mind } = scriptedMind();
  chat.reply(...replies);
  const decision = await mind.chat(input, signal);
  return { decision, requests: chat.requests };
}

test("a yes the code refuses is sent back once with the reason, and the model's refusal is said", async () => {
  const { decision, requests } = await answered(refusedOffer(), VILLAGE_YES, NOT_YET);
  assert.equal(requests.length, 2);
  const back = requests[1]?.at(-1)?.content ?? "";
  assert.ok(back.includes(NO_SIGN) && back.includes(`"refuse"`), back);
  // True on every path: an older move with the speaker may stand, so it never says that nothing is agreed.
  assert.match(back, /That accept agrees nothing, so do not say yes\./u);
  assert.deepEqual([decision.say, decision.village, decision.acceptRefused], ["I cannot yet, Steve.", { action: "refuse" }, NO_SIGN]);
});

test("a refused yes on a line that also answers a need or a vote is sent back before that answer returns", async () => {
  const need = { from: "Steve", list: [{ item: "spruce_log", count: 64 }], work: "woodcutting", theirs: "neutral", mine: "neutral", held: 0 } as const;
  for (const [name, shown, answer] of [["help", { need }, { help: "yes" }], ["vote", { vote: askedVote }, { vote: "yes" }]] as const) {
    const { decision, requests } = await answered({ ...refusedOffer(), ...shown }, { ...VILLAGE_YES, ...answer }, { ...NOT_YET, ...answer });
    assert.equal(requests.length, 2, name);
    assert.equal(decision.say, NOT_YET.say, name);
  }
});

for (const [name, second] of [["the yes again", VILLAGE_YES], ["a yes in words with no village field", { say: "Yes!", route: "talk", request: "" }]] as const) {
  test(`a second reply with ${name} is said as nothing and refuses the offer, with no third call`, async () => {
    const { decision, requests } = await answered(refusedOffer(), VILLAGE_YES, second, second);
    assert.equal(requests.length, 2);
    assert.deepEqual([decision.say, decision.village, decision.acceptRefused], ["", { action: "refuse" }, NO_SIGN]);
  });
}

test("a line said as nothing loses its ask, its goodbye and its trade with it", async () => {
  const input: ChatInput = {
    ...refusedOffer(),
    relations: { block: "", tradeOn: true },
    conversation: { kind: "chance", others: ["Steve"], opener: "Steve", topic: "", planned: null, lines: 3, minutes: 1, iAmOpener: false, sayGoodbye: false, lastGists: [] },
  };
  const all = { ...VILLAGE_YES, asks_of: ["Steve"], asks_what: "bread", trade: { action: "propose", give: [{ item: "bread", count: 1 }], first: "me" }, close: true };
  const { decision } = await answered(input, all, all);
  assert.deepEqual([decision.say, decision.asksOf, decision.asksWhat, decision.close, decision.trade], ["", undefined, undefined, undefined, undefined]);
});

test("with no offer shown a yes is sent back naming propose: a proposal is said, a second yes is not", async () => {
  const proposing = { say: "Shall we?", route: "talk", request: "", village: { action: "propose" } };
  const asked = await answered(noOfferShown(), VILLAGE_YES, proposing);
  const back = asked.requests[1]?.at(-1)?.content ?? "";
  assert.ok(back.includes(`"propose"`), back);
  assert.deepEqual([asked.decision.say, asked.decision.village, asked.decision.acceptRefused], ["Shall we?", { action: "propose" }, undefined]);
  const insisted = await answered(noOfferShown(), VILLAGE_YES, VILLAGE_YES);
  assert.deepEqual([insisted.decision.say, insisted.decision.acceptRefused, insisted.requests.length], ["", undefined, 2]);
  const refused = await answered(noOfferShown(), VILLAGE_YES, NOT_YET);
  assert.deepEqual([refused.decision.say, refused.decision.village], ["I cannot yet, Steve.", { action: "refuse" }]);
});

test("a second reply that cannot be read drops the line, as any unreadable reply does", async () => {
  await assert.rejects(answered(refusedOffer(), VILLAGE_YES, "no", "no", "no"), /LLM_BAD_REPLY/u);
});

test("the code is told whether the yes is about something else: a trade or an order", async () => {
  for (const [name, reply, expected] of [
    ["plain", {}, false],
    ["act", { route: "act", request: "fetch wood", starts_now: true }, true],
    ["later", { route: "later", request: "fetch wood" }, true],
    ["trade", { trade: { action: "propose", give: [{ item: "bread", count: 1 }], first: "me" } }, true],
  ] as const) {
    const seen: boolean[] = [];
    const input = { ...refusedOffer({ acceptProblem: (aboutElse) => { seen.push(aboutElse); return null; } }), relations: { block: "", tradeOn: true } };
    await answered(input, { ...VILLAGE_YES, ...reply });
    assert.deepEqual(seen, [expected], name);
  }
});

// Guards. Mutants each must catch: every accept is sent back; the non-blank "say" condition dropped; any village action checked.
for (const [name, input, reply] of [
  ["the code finds no problem", refusedOffer({ acceptProblem: () => null }), VILLAGE_YES],
  ["the input carries no check", refusedOffer({ acceptProblem: undefined }), VILLAGE_YES],
  ["the yes has nothing to say", refusedOffer(), { ...VILLAGE_YES, say: "" }],
  ["the reply refuses", refusedOffer(), NOT_YET],
] as const) {
  test(`one call, and the reply stands, when ${name}`, async () => {
    const { decision, requests } = await answered(input, reply, reply);
    assert.equal(requests.length, 1);
    assert.deepEqual([decision.say, decision.village, decision.acceptRefused], [reply.say, reply.village, undefined]);
  });
}
