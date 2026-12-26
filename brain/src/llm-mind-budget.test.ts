import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { capabilities, chatParts, chatSystemPrompt, goalSystemPrompt, LlmMind, narrateSystemPrompt, workSystemPrompt } from "./llm-mind.ts";
import { fitPrompt, PROMPT_BUDGET, reservedTokens } from "./prompt-budget.ts";

import { goalParts, hasAnimalUses, narrateParts, narrateText, offeredLines, SHRINK_ORDER, workParts } from "./prompt-parts.ts";
import { situationEventPart } from "./prompt-parts-event.ts";
import { askedAgainWorst, chatP50, chatWorst, filler, goalP50, goalWorst, hungryWorst, narrateWorst, preferencesWorst, situationWorst, stanceWorst, workP50, workWorst } from "./prompt-fixtures.ts";
import { workHitWorst } from "./prompt-fixtures-hit.ts";
import { askedAgainTriedWorst, situationTriedWorst } from "./prompt-fixtures-tried.ts";
import { penWorst, pensWorst } from "./prompt-fixtures-worst.ts";
import { ROOM_PLACES } from "./land/places.ts";
import { findOpportunities, stepTradeWords } from "./opportunities.ts";
import { testPersona } from "./testing-model.ts";
import { ScriptedModel } from "./testing.ts";
import { offerLine } from "./relations/prompts.ts";

const signal = new AbortController().signal;
const done = { done: "ok" };

/** A mind over scripted models; `calls` collects what `onCall` hears (none when `logged` is false, as the bench). */
function mindOver(logged = true) {
  const models = { chat: new ScriptedModel("chat"), action: new ScriptedModel("action"), planner: new ScriptedModel("planner") };
  const calls: ModelCall[] = [];
  return { ...models, calls, mind: new LlmMind(models, logged ? (call) => calls.push(call) : undefined) };
}

/** Characters of the median work prompt as the first call sends it: system and user message. */
function workP50Characters(): number {
  const input = workP50();
  return workSystemPrompt(input.persona, false).length + fitPrompt("", workParts(input), SHRINK_ORDER.work, Number.POSITIVE_INFINITY, 3.4).text.length;
}

test("a model with no token count fits with 3.4 characters per token", async () => {
  const { action, mind } = mindOver(false);
  action.reply(done);
  const input = workWorst();
  assert.deepEqual(await mind.next(input, signal), { kind: "done", summary: "ok" });
  const sent = action.requests[0]?.[1]?.content ?? "";
  const expected = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, PROMPT_BUDGET.work, 3.4);
  assert.equal(sent, expected.text);
  assert.ok(expected.shrunk.length > 0, "the worst case does shrink: the fit is not a no-op");
});

test("the work call carries the animals rule only when its animals line says what an animal gives", async () => {
  const { action, mind } = mindOver(false);
  action.reply(done).reply(done);
  const { persona, objective, snapshot } = workP50();
  const mobs = [{ name: "sheep", kind: "animal" as const, hostile: false, count: 3, distance: 14 }];
  const input = { ...workP50(), persona, objective, snapshot: { ...snapshot, mobs } };
  await mind.next({ ...input, animalUses: { sheep: "mutton: you carry no food" } }, signal);
  await mind.next({ ...input, animalUses: {} }, signal);
  const [ruled, plain] = action.requests.map((request) => ({ system: request[0]?.content ?? "", user: request[1]?.content ?? "" }));
  assert.ok(ruled?.system.includes("may be hunted first, even when the objective is another one"), "uses: the rule");
  assert.ok(ruled?.user.includes("3 sheep 14 blocks away (mutton: you carry no food)"), "uses: the line");
  assert.ok(!plain?.system.includes("may be hunted first"), "no uses: today's rules");
  assert.ok(plain?.user.includes("3 sheep 14 blocks away.") && !plain.user.includes("mutton"), "no uses: today's line");
});

const USE_ON_LINE = '{"skill":"use_on","animal":"<id>","item":"<id>"}';

/** The system and user text of each work call of `inputs`, in order. */
async function workTexts(...inputs: ReturnType<typeof workP50>[]): Promise<{ system: string; user: string }[]> {
  const { action, mind } = mindOver(false);
  for (const input of inputs) {
    action.reply(done);
    await mind.next(input, signal);
  }
  return action.requests.map((request) => ({ system: request[0]?.content ?? "", user: request[1]?.content ?? "" }));
}

test("the use_on line is in the work prompt only with an animal near and no situation event; a clause only beside it (plan 2026-12-14-animal-farm-shearing f4)", async () => {
  const base = workP50();
  const sheep = [{ name: "sheep", kind: "animal" as const, hostile: false, count: 3, distance: 14 }];
  const zombie = [{ name: "zombie", kind: "hostile" as const, hostile: true, count: 1, distance: 5 }];
  const learned = { animalLearned: { sheep: "shears gave white_wool" } };
  const near = { ...base, snapshot: { ...base.snapshot, mobs: sheep }, ...learned };
  const [withSheep, nothing, hostile, event, rest] = await workTexts(
    near,
    { ...base, snapshot: { ...base.snapshot, mobs: [] }, ...learned },
    { ...base, snapshot: { ...base.snapshot, mobs: zombie }, ...learned },
    { ...near, situation: workWorst().situation },
    { ...base, snapshot: { ...base.snapshot, mobs: sheep } },
  );
  assert.ok(withSheep?.system.includes(USE_ON_LINE), "an animal near: the line");
  assert.ok(withSheep?.user.includes("3 sheep 14 blocks away (shears gave white_wool)"), "an animal near: the clause");
  assert.ok(!nothing?.system.includes("use_on") && !nothing?.user.includes("shears gave"), "no animal: no line, no clause");
  assert.ok(!hostile?.system.includes("use_on"), "a hostile mob is no animal: no line");
  assert.ok(!event?.system.includes("use_on") && !event?.user.includes("shears gave"), "a situation event: no line, no clause");
  assert.ok(rest?.system.includes(USE_ON_LINE) && rest.user.includes("3 sheep 14 blocks away.") && !rest.user.includes("shears gave"), "no note learned: the line, no clause");
});

test("a persona's own skill list without use_on never sees the line, and the goal prompt's capabilities never list it", () => {
  const persona = testPersona({ skills: ["go_to", "use_on"] });
  assert.ok(workSystemPrompt(persona, false, false, true, false, { useOn: true }).includes(USE_ON_LINE));
  assert.ok(!workSystemPrompt(persona, false, false, true, false, { useOn: false }).includes(USE_ON_LINE), "no animal near: no line");
  assert.ok(!workSystemPrompt(testPersona({ skills: ["go_to"] }), false, false, true, false, { useOn: true }).includes(USE_ON_LINE));
  assert.ok(!capabilities(persona).includes("use on"), capabilities(persona));
  assert.ok(!goalSystemPrompt(persona, DRAWABLE_ACTIVITIES).includes("use on"));
});

const PEN_LINE = '{"skill":"pen","do":"build","size":<5-9>,"beside":"<plot>","side":"<direction>"}';

test("the pen line is in the work call only with a home and no situation event (plan 2026-12-14-animal-farm-pen a8; the reach clause goes in plan 2026-12-19-animal-farm-pen-a4 f4)", async () => {
  const base = workWorst();
  const noEvent = { ...base, situation: undefined };
  const [plain, event, noHome] = await workTexts(
    { ...noEvent, hasHome: true },
    { ...base, hasHome: true },
    { ...noEvent, hasHome: false },
  );
  assert.ok(plain?.system.includes(PEN_LINE), "home, no event: the line survives the fit");
  assert.ok(!event?.system.includes(PEN_LINE), "a situation event: no line, the respawn worst");
  assert.ok(!noHome?.system.includes(PEN_LINE), "no home: no line");
});

const BREED_LINE = '- {"skill":"breed","animal":"<id>"}  feed two grown ones of that kind their food: a baby comes; add "in":"pen" to feed the two inside your pen (two grown there), else the two near you';

test("breed listed only when breedable: the line is in the work call with canBreed and no situation event (plan 2026-12-14-animal-breeding Task 10)", async () => {
  const base = workWorst();
  const noEvent = { ...base, situation: undefined };
  const [plain, notBreedable, event, unset] = await workTexts(
    { ...noEvent, canBreed: true },
    { ...noEvent, canBreed: false },
    { ...base, canBreed: true },
    { ...noEvent, canBreed: undefined },
  );
  assert.ok(plain?.system.includes(BREED_LINE), "a breedable kind, no event: the line survives the fit");
  assert.equal(BREED_LINE.length, 183, "the breed line with its in:\"pen\" clause (plan 2026-12-19-l6-review-b-fixes Task 10): 183 characters");
  assert.ok(!notBreedable?.system.includes('"skill":"breed"'), "canBreed false: no line");
  assert.ok(!unset?.system.includes('"skill":"breed"'), "canBreed unset (an input that never says it): no line");
  assert.ok(!event?.system.includes('"skill":"breed"'), "no breed line in a situation prompt: the respawn worst sheds it");
});

test("a persona whose skills leave breed out never sees the line; the chat, goal and capabilities lists never name it", () => {
  const persona = testPersona({ skills: ["go_to", "breed"] });
  assert.ok(workSystemPrompt(persona, false, false, true, false, { breed: true }).includes(BREED_LINE));
  assert.ok(!workSystemPrompt(persona, false, false, true, false, { breed: false }).includes(BREED_LINE), "no breedable kind: no line");
  assert.ok(!workSystemPrompt(testPersona({ skills: ["go_to"] }), false, false, true, false, { breed: true }).includes(BREED_LINE));
  for (const prompt of [capabilities(persona), goalSystemPrompt(persona, DRAWABLE_ACTIVITIES), chatSystemPrompt(persona)]) assert.doesNotMatch(prompt, /"skill":"breed"|\bbreed\b/u);
});

test("the ordinary work worst with the longer pen line (bring and cull), the use_on line and the breed line fits the work room; the respawn worst has no pen or breed line (plans 2026-12-14-animal-farm-herd e5, animal-breeding Task 10)", () => {
  const ordinary = { ...workWorst(), situation: undefined };
  const respawn = workWorst();
  const system = (input: ReturnType<typeof workWorst>) => workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input));
  const fitted = fitPrompt(system(ordinary), workParts(ordinary), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(system(ordinary).includes(PEN_LINE) && system(ordinary).includes(USE_ON_LINE) && system(ordinary).includes(BREED_LINE), "the three animal lines are in the ordinary worst's system prompt (the fit shrinks the user parts, never the skill lines)");
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  assert.ok(fitted.text.includes("- Animals nearby:") && fitted.text.includes("- Places you know:"), "the fitted ordinary worst keeps the animals part and the places part (plan 2026-12-19-animal-farm-pen-a4 f2, review N4)");
  assert.ok(fitted.text.includes("- Pen:") && fitted.text.includes("- Breeding:"), "the fitted ordinary worst keeps the pen bill and a breed line (plan 2026-12-20-ranching-sooner Task 4)");
  assert.ok(!system(respawn).includes(PEN_LINE) && !system(respawn).includes('"skill":"breed"'), "the respawn worst has neither the pen line nor the breed line");
  console.log(`work worst with the one-form-per-do pen line and the breed line: ${fitted.estimated}/${room("work")}`);
});

test("the goal worst with the pen hint still fits the goal room (plan 2026-12-14-animal-farm-pen a8)", () => {
  const goal = goalWorst();
  const pen = findOpportunities({ now: 0, snapshot: goal.snapshot, farms: [], unfinished: null, ownHome: true, temporaryHouse: null, pen: { made: false, animalNear: true, home: true, fences: 0, gates: 0 } }, [], []).filter((hint) => hint.activities.includes("ranching"));
  assert.equal(pen.length, 1, "the hint is found");
  const input = { ...goal, opportunities: [...goal.opportunities, ...pen] };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
});

test("the goal worst with the longest pen line fits the goal room (plan 2026-12-14-animal-farm-herd e4)", () => {
  const worst = goalWorst();
  // The real finder caps the goal prompt at six hints (MAX_OPPORTUNITIES) and puts a drawn activity's hint before the others:
  // the caring hints, then the pen line (ranching drawn), then two farm hints.
  const goal = { ...worst, opportunities: [...worst.opportunities.slice(0, 3), ...penWorst(), ...worst.opportunities.slice(3, 5)] };
  assert.ok(goal.opportunities.length <= 6, `${goal.opportunities.length} hints`);
  const pen = goal.opportunities.filter((hint) => hint.activities.includes("ranching"));
  assert.equal(pen.length, 1, "the pen line is in the worst goal prompt");
  assert.match(pen[0]?.text ?? "", /^your pen \d{3} blocks away: .*; 3 min ago; 1 fewer .*; gate open; 2 gates missing; 3 fences gone$/u);
  const fitted = fitPrompt(goalSystemPrompt(goal.persona, DRAWABLE_ACTIVITIES), goalParts(goal), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  assert.match(fitted.text, /your pen \d{3} blocks away/u, "the fitted goal prompt keeps the pen line");
});

test("the goal prompt with the longest several-pens line fits the goal room and holds the whole line; under the worst caring hints the hint cap sheds the line whole, never cut (plan 2026-12-21-several-pens Task 2, row m)", () => {
  const [hint] = pensWorst();
  const line = hint?.text ?? "";
  assert.match(line, /^your 4 pens hold .*, 1 more kinds: .* \| .* \| .* \| 1 more pen$/u, "the head, three parts, the tail");
  assert.equal(line.split(" | ").length, 4, "three parts and the tail");
  const alone = { ...goalP50(), opportunities: pensWorst() };
  const fittedAlone = fitPrompt(goalSystemPrompt(alone.persona, DRAWABLE_ACTIVITIES), goalParts(alone), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fittedAlone.estimated <= room("goal"), `${fittedAlone.estimated} tokens against ${room("goal")}`);
  assert.ok(fittedAlone.text.includes(line), "the fitted goal prompt holds the whole line");
  // The worst goal's three pressing hints take 1 229 of the 1 600 characters of the hint cap (`HINTS`): a line of this length does not fit with them and the cap drops it whole.
  const worst = goalWorst();
  const crowded = { ...worst, opportunities: [...worst.opportunities.slice(0, 3), ...pensWorst(), ...worst.opportunities.slice(3, 5)] };
  const fitted = fitPrompt(goalSystemPrompt(crowded.persona, DRAWABLE_ACTIVITIES), goalParts(crowded), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  assert.equal(fitted.text.includes(line), false, "the cap drops the long line whole");
  assert.equal(fitted.text.includes("your 4 pens hold"), false, "no part of it is left");
});

const longItem = (index: number) => `waxed_weathered_cut_copper_${["stairs", "slab", "block", "door", "bulb", "trapdoor"][index]}`;
/** Three acquaintances with 16-character names, the longest opinion, three said items each (not the wanted ones: those are not known). */
const askedWorst = () => {
  const said = [3, 4, 5].map(longItem);
  return [1, 2, 3].map((n) => ({ name: `Bartholomew_123${n}`, opinion: `you have no strong feeling about Bartholomew_123${n}`, away: 1234, talkedMinutes: 1234, has: said.map((item) => `${item} x576`).join(", "), said }));
};

/** The longest trade hint line: three wants of long item ids, each with its own long reason; the longest acquaintances; five offer stacks. */
function tradeHintWorst() {
  const reasons = ["you have had your share of fighting monsters this hour", "you have had your share of exploring this hour", "you dislike fighting other players"];
  const tradeHint = {
    wants: reasons.map((reason, index) => ({ item: longItem(index), count: 576, reason })),
    ask: askedWorst(),
    offer: [0, 1, 2, 3, 4].map((index) => ({ item: longItem(index), count: 576 })),
    // Two of the three wants left to ask anyone for: the longest such words.
    askAnyone: [longItem(0), longItem(1)],
  };
  const found = findOpportunities({ now: 0, snapshot: goalP50().snapshot, farms: [], unfinished: null, ownHome: true, temporaryHouse: null, tradeHint });
  return found.filter((hint) => hint.activities.includes("trading"));
}

test("the goal worst with the longest trade hint fits the goal room and keeps the hint and the weapon and armour lines (plan 2026-12-24-wild-trade T10)", () => {
  const worst = goalWorst();
  const trade = tradeHintWorst();
  assert.equal(trade.length, 1, "one trade line");
  const goal = { ...worst, opportunities: [...worst.opportunities.slice(0, 3), ...trade, ...worst.opportunities.slice(3, 5)] };
  const fitted = fitPrompt(goalSystemPrompt(goal.persona, DRAWABLE_ACTIVITIES), goalParts(goal), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  for (const hint of [...trade, ...worst.opportunities.filter((hint) => hint.pressing)]) assert.ok(fitted.text.includes(hint.text), hint.text);
  console.log(`goal worst with the longest trade hint (${trade[0]!.text.length} characters): ${fitted.estimated}/${room("goal")}`);
});

test("the work worst with the longest step hint as its last result fits the work room and keeps the hint whole (plan 2026-12-24-wild-trade T14)", () => {
  // A failed get_items of 991 characters (the 90th percentile of the vg1 failure details), the hint named after it.
  const hint = stepTradeWords(longItem(0), "you have had your share of fighting monsters this hour", askedWorst());
  const detail = `${`get 64 ${longItem(0)} failed: `.padEnd(991, "far ")}; ${hint}`;
  const worst = workWorst();
  const failed = { step: `get 64 ${longItem(0)}`, outcome: "failed" as const, detail };
  const input = { ...worst, situation: undefined, steps: [...worst.steps.slice(0, -1), failed] };
  const fitted = fitPrompt(workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.text.includes(hint), "the hint is whole");
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  console.log(`work worst with the longest step hint (${detail.length} characters): ${fitted.estimated}/${room("work")}`);
});

/** The chat prompt's "starts_now" bullet before Task 4 of plan 2026-12-26-l7-talk-cost: what the place fact has to fit in. */
const STARTS_NOW_BEFORE = `- "starts_now": after "say": true when your line says you start right now, false when it says you finish something
  first, wait or do it after something else. With "act" it is true (a false one is sent back).`;

test("an unseen 16-letter speaker's place with 5-digit coordinates costs no more than the shorter starts_now bullet saves (plan 2026-12-26-l7-talk-cost Task 4)", () => {
  const speaker = "N".repeat(16);
  const base = chatP50();
  // The costliest case: the fact is the only line of "About this message", so it brings the heading with it.
  const conversation = { kind: "chance" as const, others: [speaker], opener: speaker, topic: "", planned: null, lines: 1, minutes: 0, iAmOpener: false, sayGoodbye: false, lastGists: [] };
  const input = { ...base, history: [], conversation, message: { username: speaker, channel: "chat" as const, message: "Ayla, come over", addressed: true }, snapshot: { ...base.snapshot, players: [{ username: speaker, position: null }] } };
  const user = (of: typeof input) => fitPrompt("", chatParts(of, true, undefined), SHRINK_ORDER.chat, Number.POSITIVE_INFINITY, 3.4).text;
  const placed = user({ ...input, heardPlace: { x: -12_345, y: -64, z: -12_345 } });
  assert.match(placed, new RegExp(`- Unseen ${speaker} last said they were at -12345 -64 -12345\\.`, "u"));
  const system = chatSystemPrompt(input.persona, true, undefined, true);
  const from = system.indexOf('- "starts_now"');
  const bullet = system.slice(from, system.indexOf("\n- ", from + 1));
  const before = STARTS_NOW_BEFORE.length + user(input).length;
  assert.ok(bullet.length + placed.length <= before, `${bullet.length + placed.length} characters against ${before}`);
});

/** The texts Task 5 of plan 2026-12-26-l7-talk-cost replaced, and what stands in their place: [now, before]. */
const BOT_FORM_REPLACED = {
  system: [`- "close": true when your line is your goodbye; "This conversation" says when.`, `- "close": optional, after "say": true when your line is your goodbye and ends the conversation for you; "This conversation" says when to. Otherwise false.`],
  goodbye: ["- Once it has run its course, say goodbye and set close true.", "- You may end it when it has run its course: give your goodbye in say and set close true."],
  form: [`\n- Leave out "language", "asks"; "work", "place", "request", "starts_now" only with act, later or stop.`, ""],
  language: ["this message's language.)", `this message's language, the one you name in "language".)`],
} as const;

test("a bot's line in a talk is no longer than before its shorter reply form, goodbye due or not (plan 2026-12-26-l7-talk-cost Task 5)", () => {
  const speaker = "N".repeat(16);
  const base = chatP50();
  const system = chatSystemPrompt(base.persona, true, undefined, true);
  for (const sayGoodbye of [false, true]) {
    const conversation = { kind: "chance" as const, others: [speaker], opener: speaker, topic: "", planned: null, lines: 1, minutes: 0, iAmOpener: false, sayGoodbye, lastGists: [] };
    const input = { ...base, history: [], conversation, fromAgent: true, heardPlace: { x: -12_345, y: -64, z: -12_345 }, message: { username: speaker, channel: "chat" as const, message: "Ayla, come over", addressed: true }, snapshot: { ...base.snapshot, players: [{ username: speaker, position: null }] } };
    const user = fitPrompt("", chatParts(input, true, undefined), SHRINK_ORDER.chat, Number.POSITIVE_INFINITY, 3.4).text;
    const sent = system + user;
    let before = sent;
    for (const [key, [now, was]] of Object.entries(BOT_FORM_REPLACED)) {
      if (key === "goodbye" && sayGoodbye) continue;
      assert.ok(before.includes(now), `${key}: ${now}`);
      before = before.replace(now, was);
    }
    assert.ok(sent.length <= before.length, `goodbye due ${sayGoodbye}: ${sent.length} characters against ${before.length}`);
    console.log(`bot talk line, goodbye due ${sayGoodbye}: ${sent.length} characters against ${before.length}`);
  }
});

test("the answer to an ask at its longest fits the chat room whole (plan 2026-12-24-wild-trade T15b)", async () => {
  const { chat, calls, mind } = mindOver();
  chat.reply({ yes: false });
  const items = [0, 1, 2, 3].map((index) => ({ item: longItem(index), count: 576 }));
  const bag = Array.from({ length: 36 }, (_unused, index) => ({ name: `${longItem(index % 5)}_${index}`, count: 64 }));
  // The near chests hold as many long lines again: the answer counts them as carried, so its worst reads them too.
  const stored = Array.from({ length: 8 }, (_unused, index) => ({ x: 3, y: 64, z: 0, blockName: "chest", item: `${longItem(index % 5)}_${index}`, count: 576, distance: 4 }));
  const opinion = `You and ${"N".repeat(16)}: -100, you see them as an enemy. Lately: ${Array.from({ length: 3 }, () => filler(120)).join("; ")}. 99 trades done, 99 kept late, 99 broken.`;
  await mind.answerAsk({ persona: chatWorst().persona, asker: "N".repeat(16), want: items.map(({ item }) => item), offer: items, bag, stored, lacks: items.map(({ item }) => item), opinion, where: `${"N".repeat(16)} is 4000 blocks away.` }, signal);
  const budget = calls[0]?.budget;
  assert.equal(budget?.overBudget, false);
  assert.ok((budget?.estimated ?? Number.POSITIVE_INFINITY) <= room("chat"), `${budget?.estimated} tokens against ${room("chat")}`);
  console.log(`ask answer worst: ${budget?.estimated}/${room("chat")}`);
});

test("the pick among three long yeses fits the chat room whole (plan 2026-12-24-wild-trade T15c)", async () => {
  const { chat, calls, mind } = mindOver();
  chat.reply({ pick: "" });
  const side = [0, 1, 2, 3].map((index) => `576 ${longItem(index)} (you carry 576)`).join(", ");
  const offers = ["A", "B", "C"].map((letter) => ({
    name: letter.repeat(16), line: `${letter.repeat(16)}: they give ${side}, you give ${side}, they first. You cannot pay this now.`,
    opinion: `You and ${letter.repeat(16)}: -100, you see them as an enemy. Lately: ${Array.from({ length: 3 }, () => filler(120)).join("; ")}.`,
    where: `${letter.repeat(16)} is 4000 blocks away.`,
  }));
  await mind.pickOffer({ persona: chatWorst().persona, want: [0, 1, 2, 3, 4].map(longItem), offers }, signal);
  const budget = calls[0]?.budget;
  assert.equal(budget?.overBudget, false);
  assert.ok((budget?.estimated ?? Number.POSITIVE_INFINITY) <= room("chat"), `${budget?.estimated} tokens against ${room("chat")}`);
  console.log(`ask pick worst: ${budget?.estimated}/${room("chat")}`);
});

test("characters per token are learnt from the model's own first replies, clamped to 2.5..4", async () => {
  const chars = workP50Characters();
  /** The estimate of the second call after the first reply came with these counts. */
  const secondEstimate = async (first: { promptTokens: number | null; contextTokens: number | null }, ...before: string[]) => {
    const { action, calls, mind } = mindOver();
    action.reply(...before).replyCounted(first, done).reply(done);
    await mind.next(workP50(), signal);
    await mind.next(workP50(), signal);
    return calls[1]?.budget;
  };
  // 5 characters per token is over the clamp: 4 is used.
  assert.equal((await secondEstimate({ promptTokens: Math.round(chars / 5), contextTokens: null }))?.estimated, Math.ceil(chars / 4));
  // 3.0 is inside it.
  const three = (await secondEstimate({ promptTokens: Math.round(chars / 3), contextTokens: null }))?.estimated ?? 0;
  assert.ok(Math.abs(three - chars / 3) <= 2, `${three} tokens for ${chars} characters`);
  // 1 character per token is under the clamp: 2.5 is used.
  assert.equal((await secondEstimate({ promptTokens: chars, contextTokens: null }))?.estimated, Math.ceil(chars / 2.5));
  // A count at 95 % of the window or more is Ollama's count after cutting the prompt: not a sample.
  const cut = await secondEstimate({ promptTokens: 15_600, contextTokens: 16_384 });
  assert.equal(cut?.estimated, Math.ceil(chars / 3.4));
  assert.equal(cut?.tokens, PROMPT_BUDGET.work);
  // The count of a repair round is not a sample: only the first reply of a call is read.
  const repaired = await secondEstimate({ promptTokens: 7_000, contextTokens: null }, "not json");
  assert.equal(repaired?.estimated, Math.ceil(chars / 3.4));
});

test("a small window cuts the budget and still sends", async () => {
  const smallest = mindOver();
  smallest.action.replyCounted({ promptTokens: null, contextTokens: 4_096 }, done).reply(done);
  await smallest.mind.next(workP50(), signal);
  await smallest.mind.next(workWorst(), signal);
  assert.equal(smallest.calls[0]?.budget?.tokens, PROMPT_BUDGET.work, "unknown window before the first answer: the table value");
  assert.equal(smallest.calls[1]?.budget?.tokens, 2_048);

  const tiny = mindOver();
  tiny.action.replyCounted({ promptTokens: null, contextTokens: 2_048 }, done).reply(done);
  await tiny.mind.next(workP50(), signal);
  const decision = await tiny.mind.next(workWorst(), signal);
  assert.equal(tiny.calls[1]?.budget?.tokens, 1_024);
  assert.equal(tiny.calls[1]?.budget?.overBudget, true);
  assert.deepEqual(decision, { kind: "done", summary: "ok" });
  assert.equal(tiny.action.requests.length, 2, "the call still went");
});

test("every model call logs its budget", async () => {
  const { action, chat, planner, calls, mind } = mindOver();
  action.reply(done);
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "hi" }, { say: "" }, { lines: ["welcome"] });
  planner.reply({ objective: "Build." });
  await mind.next(workWorst(), signal);
  await mind.chat(chatP50(), signal);
  await mind.chooseObjective(goalP50(), signal);
  await mind.narrate(narrateWorst(), signal);
  await mind.signLines({ persona: narrateWorst().persona, occasion: "claim", owner: "Steve", what: "a house" }, signal);
  assert.equal(PROMPT_BUDGET.sign, 6000);
  assert.deepEqual(calls.map((call) => call.tier), ["work", "chat", "goal", "narrate", "sign"]);
  for (const call of calls) {
    assert.equal(call.budget?.tokens, PROMPT_BUDGET[call.tier]);
    assert.ok(Number.isInteger(call.budget?.estimated) && (call.budget?.estimated ?? 0) > 0, call.tier);
    assert.equal(typeof call.budget?.overBudget, "boolean");
  }
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0, "the worst work prompt names what shrank");
  assert.deepEqual(calls[1]?.budget?.shrunk, []);
});

test("a hit event at its worst is sent within the work budget, its facts, carry-on and fight-back options in the message", async () => {
  // The measured floor (prompt-parts.test.ts) fits the budget, so the call's estimate stays within the table value.
  const { action, calls, mind } = mindOver();
  action.reply(done);
  const input = workHitWorst();
  await mind.next(input, signal);
  assert.ok((calls[0]?.budget?.estimated ?? Number.POSITIVE_INFINITY) <= PROMPT_BUDGET.work, `${calls[0]?.budget?.estimated} tokens`);
  const sent = action.requests[0]?.[1]?.content ?? "";
  assert.ok(sent.includes("- Event: Attackerxxxxxxxx hit you."), "the event line is sent");
  // The relation line is the last kept fact; the facts the model weighs go with it even in a prompt cut to the floor.
  assert.ok(sent.includes(input.situation!.view.kept.at(-1)!), "the attacker's relation line is sent");
  assert.ok(sent.includes("carry on with"), "the carry-on option is sent");
  assert.ok(sent.includes(`fight back: {"skill":"fight_player","player":"Attackerxxxxxxxx"}`), "the fight-back option is sent");
});

test("repair rounds resend the fitted text", async () => {
  const { action, calls, mind } = mindOver();
  action.reply("not json", done);
  await mind.next(workWorst(), signal);
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0);
  assert.equal(action.requests[1]?.length, 4, "system, request, the bad reply, the repair request");
  assert.equal(action.requests[1]?.[1]?.content, action.requests[0]?.[1]?.content);
});

test("a call that fails is logged with its budget too", async () => {
  const { action, calls, mind } = mindOver();
  action.reply("nope", "still nope", "nope again");
  await assert.rejects(mind.next(workWorst(), signal), /\[LLM_BAD_REPLY\]/u);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.error ?? "", /^\[LLM_BAD_REPLY\]/u);
  assert.equal(calls[0]?.budget?.tokens, PROMPT_BUDGET.work);
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0);
});

test("the chat request is the chat parts fitted into the budget", async () => {
  const { chat, mind } = mindOver();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "hi" });
  const input = chatP50();
  await mind.chat(input, signal);
  const expected = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, PROMPT_BUDGET.chat, 3.4);
  assert.equal(chat.requests[0]?.[1]?.content, expected.text);
});

/** The room a tier has after the reservations of the ledger (`reservedTokens`): what its parts must fit. */
const room = (tier: "work" | "goal" | "chat" | "narrate"): number => PROMPT_BUDGET[tier] - reservedTokens(tier);

test("the worst work prompt with a stance, its refusal and eight fights fits the work room at floor", () => {
  for (const unknownLast of [false, true]) {
    const view = stanceWorst(unknownLast);
    const input = { ...workWorst(), combatStance: view, situation: askedAgainWorst(view) };
    const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
    assert.match(fitted.text, /combat stance /u);
    assert.ok(fitted.estimated <= room("work"), `unknown last ${unknownLast}: ${fitted.estimated} tokens against ${room("work")}`);
  }
});

test("the worst chat prompt with a stance fits the chat room at floor", () => {
  const input = { ...chatWorst(), combatStance: stanceWorst() };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst chat prompt with a pen line fits the chat room and keeps the line whole", () => {
  const pen = penWorst()[0]!.text;
  const input = { ...chatWorst(), pen };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(fitted.text.includes(`Your pen: ${pen}`), "the pen line is not cut");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst chat prompt with an offer of four items a side fits the chat room and keeps the offer line whole", () => {
  const four = [
    { item: "diamond_chestplate", count: 64 },
    { item: "enchanted_golden_apple", count: 64 },
    { item: "cooked_porkchop", count: 64 },
    { item: "iron_ingot", count: 64 },
  ];
  const offer = { id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: four, get: four, first: "me" as const, postedAt: 1 };
  // The longest bracket: two digits for what I carry, two for the free part, and "not enough" on each of the four items.
  const line = offerLine("Bruno", offer, () => ({ bag: 63, given: 0, free: 55 }));
  const input = { ...chatWorst(), relations: { block: line, tradeOn: true, requests: [] } };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(fitted.text.includes(line), "the offer line is not cut");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst goal prompt with a stance fits the goal room at floor", () => {
  const input = { ...goalWorst(), combatStance: stanceWorst() };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.match(fitted.text, /You have stayed within 16 blocks/u);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
});

test("chat, goal and narrate worst prompts fit with every longest preference", () => {
  const chat = chatWorst();
  const goal = goalWorst();
  const narrate = narrateWorst();
  const preferences = testPersona({ preferences: preferencesWorst }).preferences;
  const chatInput = { ...chat, persona: { ...chat.persona, preferences }, combatStance: stanceWorst() };
  const goalInput = { ...goal, persona: { ...goal.persona, preferences }, combatStance: stanceWorst() };
  const narrateInput = { ...narrate, persona: { ...narrate.persona, preferences } };
  const { news, tell } = narrateText(narrateInput);
  const cases = [
    { tier: "chat" as const, system: chatSystemPrompt(chatInput.persona, true), parts: chatParts(chatInput, true) },
    { tier: "goal" as const, system: goalSystemPrompt(goalInput.persona, DRAWABLE_ACTIVITIES), parts: goalParts(goalInput) },
    { tier: "narrate" as const, system: narrateSystemPrompt(narrateInput.persona), parts: narrateParts(narrateInput, news, tell) },
  ];
  const sentence = "You love digging dirt, sand, gravel and clay and fighting monsters and like following someone and reshaping ground; you dislike fighting players and raising animals and hate cutting wood and exploring.";
  for (const { tier, system, parts } of cases) {
    assert.ok(system.includes(sentence), tier);
    const fitted = fitPrompt(system, parts, SHRINK_ORDER[tier], room(tier), 3.4);
    assert.ok(fitted.estimated <= room(tier), `${tier}: ${fitted.estimated} tokens against ${room(tier)}`);
    console.log(`${tier} longest feelings: ${fitted.estimated}/${room(tier)}`);
  }
});

test("the worst work prompts with eight preferences fit and the respawn retains its death-trip facts", () => {
  const worst = workWorst();
  const persona = { ...worst.persona, preferences: testPersona({ preferences: preferencesWorst }).preferences };
  const ordinary = { ...worst, persona, situation: undefined };
  const ordinaryFit = fitPrompt(workSystemPrompt(persona, ordinary.ownsTemporaryHouse === true, ordinary.hasHome === true, true, hasAnimalUses(ordinary), offeredLines(ordinary)), workParts(ordinary), SHRINK_ORDER.work, room("work"), 3.4);
  assert.doesNotMatch(ordinaryFit.text, /- Facts: /u);
  assert.ok(ordinaryFit.estimated <= room("work"), `${ordinaryFit.estimated} tokens against ${room("work")}`);
  const input = { ...worst, persona, situation: situationWorst() };
  const fitted = fitPrompt(workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.match(fitted.text, /- Facts: /u);
  assert.match(fitted.text, /your things lie 6 blocks below the surface \(surface at y 59\), in a cave; when you died there, hostile mobs within 16 blocks/u);
  assert.match(fitted.text, /hostile mobs within 16 blocks of your things now/u);
  assert.match(fitted.text, /14 deaths on the way in 20 game min/u);
  assert.match(fitted.text, /you carry no weapon \(bare hands, no bow with arrows\)/u);
  assert.match(fitted.text, /the game shows you these hostile mobs at the place you died on the straight way home/u);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
});

// The search record removed (plan 2026-12-16-l6-explore-enough-a1 A4): the death-trip facts line was whole at the work
// budget and shed one token under it. The farm line's 90 characters cut (plan 2026-12-14-animal-breeding Task 10, room for
// the breed line) moved that edge down 26 tokens to 9332 (a scan in steps of 1, `prompt-budget.ts`); the budget stays 9358.
// The farm line's "by your home (within 16 blocks of your house)" (plan 2026-12-20-farm-by-home Task t2) moved it up 14 tokens
// to 9346 (a scan in steps of 1 from 9000); the ordinary worst's estimate went from 9248 to 9262.
// The farm line's seed clause (plan 2026-12-20-farm-by-home-a2 T3) moved the edge up 27 tokens, from 9346 to 9373 (a scan in steps of 1
// from 9000); the work budget rose 9358 -> 9378 for it (master decision 2026-12-20).
// The protect_area and farm usage lines changed in plan 2026-12-21-land-plots-w2 Task 7 and moved the edge down 40
// tokens, from 9373 to 9333 (a bisection over the token target, the first target that keeps the facts line).
// The release_area usage line's wording (plan 2026-12-21-land-plots-w2 Task 12, review item 6) moved the edge up 23 tokens,
// from 9333 to 9356 (a scan in steps of 1 from 9300: the first target that keeps the facts line).
// The store_items usage line's ", or beside it on your plot" (w3 Task 15, review fixes) moved the edge up 8 tokens, from
// 9356 to 9364 (a scan in steps of 1 from 9300: the first target that keeps the facts line).
// The farm usage line of plan 2026-12-21-farm-grows Task C (spec D7: no size key or size clause, the grow end) is 23
// characters shorter and moved the edge down 6 tokens, from 9364 to 9358 (a scan in steps of 1 from 9000); the budget stays 9378.
// The "Your land" line of plan 2026-12-22-level6-d-fixes-brain Task B9 (spec s9 SF3: the own plots apart, the worst's areas
// hold three plots with their boxes) moved the edge up 4 tokens, from 9358 to 9362 (a scan in steps of 1 from 9300); the budget stays 9378.
// The farm usage line of plan 2026-12-22-one-farm-per-order Task 1 (it drops "13 x 13" and "; none: its first", and its tend clause names `beside` by position)
// is 8 characters shorter and moved the edge down 2 tokens, from 9362 to 9360 (a scan in steps of 1 from 9000, 2026-12-22);
// the budget stays 9378.
// The line of the same plan's a2 (the crop alone in the template, a farm named by `"beside":"farm"`) is 9 characters shorter
// and moved the edge down 3 tokens, from 9360 to 9357 (a scan in steps of 1 from 9000, 2026-12-22); the budget stays 9378.
// The merge of main into level 6 (main's work texts: trades, relations, fights, house templates; main's budget was 10264)
// moved the edge up 1054 tokens, from 9357 to 10411 (a scan in steps of 1 from 9000 to 11000, 2026-12-23); the budget is
// the edge, 10411.
// The health line of the shelter (plan 2026-12-23-r62-fixes T3): the dig_shelter usage and fact texts moved the edge up 38
// tokens, from 10411 to 10449 (a scan in steps of 1 from 10000 to 11000: red up to 10448, green from 10449); the budget is the edge, 10449.
// The farm usage line's "on an objective of your own" (plan 2026-12-22-live-test-faults Task 3) is 30 characters longer and moved
// the edge up 9 tokens, from 10449 to 10458 (a scan in steps of 1 from 10400 to 10500, 2026-12-23); the budget is the edge, 10458.
// The offer label's repeat part (plan 2026-12-23-trips-and-hunts T1, spec D1) in the worst respawn (two deaths at the pile, 999 items
// lost, the trips at their cap of 8) moved the edge up 115 tokens, from 10458 to 10573 (a scan in steps of 1 from 10000 to 12500,
// 2026-12-23: red up to 10572, green from 10573); the budget is the edge, 10573.
// The join of main with the persona review track (the track's shorter init-prompt texts; plan 2026-12-22-persona-fourth-cut-a2
// Task 1) moved the edge down 5 tokens, on main from 10411 to 10406, here from 10573 to 10568 (2026-12-24: whole at 10568, shed at 10567, the test below); the budget stays 10573.
// The small-homes build line (plan 2026-12-24-small-homes Task 5: the first-small-home sentence in, the materials list form out, `actions.ts` `buildUsage`) moved the edge down 11 tokens, here from 10568 to 10557 (2026-12-24: whole at 10557, shed at 10556).
// The `improve_house` line naming which house it works on and a small home's door (plan 2026-12-24-small-homes-w2 Task 3) moved the edge up 10 tokens, from 10557 to 10567 (a scan in steps of 1 from 10400 to 10800, 2026-12-24: red up to 10566).
// The pile sentence now gives its distance (plan 2026-12-25-vg1-work Task 8). As a sentence after the route it moved the edge up 7 tokens, from 10567 to 10574, one over the budget; inside the route sentence (the master's decision 2026-12-25) the edge
// is 2 tokens lower, 10572 (a scan in steps of 1 from 10400 to 11000, 2026-12-25: red up to 10571, whole from 10572); the budget stays 10573.
// The `give_item` field `in_return` (ticket #27, 47 characters) joined it on top and moved the edge up 15 tokens, from 10572 to 10587 (a scan in steps of 1 from 10000 to 12500, 2026-12-26: red up to 10586, green from 10587); the budget is the edge.
// The relation-score track, from main's 10406 above (each edge is that track's own): the join with the relation-score range (plan 2026-12-23-relation-score-range Task 1: the trust line worded by points in the persona prompt) moved the edge up 40 tokens, from 10406 to 10446 (a scan in steps of 1 from 9000 to 11000, 2026-12-23); the budget rose to the edge, 10446.
// The temperament words as traits (plan 2026-12-23-temperament-words Task 7) moved the edge up 65 tokens, from 10446 to 10511 (a scan in steps of 1 from 9000, 2026-12-24).
// The trust line of the persona in its new wording (plan 2026-12-23-relation-score-range-a2 Task 3) moved the edge up 16 tokens, from 10511 to 10527 (a scan in steps of 1 from 10011 to 11011, 2026-12-24).
// The Weigh line's boldness part names the five words or the scale (plan 2026-12-23-temperament-words Task 11) moved the edge up 5 tokens, from 10527 to 10532 (a scan in steps of 1 from 10527, 2026-12-24); the budget rises to the edge, 10532.
// The trust line as three labelled lines (plan 2026-12-23-relation-score-range-a5 Task 19) moved the edge down 9 tokens, from 10532 to 10523 (checked at both sides, 10522 red and 10523 green, 2026-12-24, not a scan in steps of 1); the budget falls to the edge, 10523.
// The `give_item` field `in_return` (ticket #27, 47 characters longer), joined with the relation-score track, moved the edge up 15 tokens, from 10523 to 10538 (a scan in steps of 1 from 9000 to 11000, 2026-12-26); the budget rises to the edge, 10538.
// The join of the two tracks: 10704 (a scan in steps of 1 from 10000 to 12500, 2026-12-26: red up to 10703, green from 10704).
// The shorter `explore` usage line (level 7, "it stops at wide water") moved the edge down 7 tokens, from 10704 to 10697, and
// the shorter "steps so far" rule (plan 2026-12-26-l7-talk-cost Task 3) 37 more, to 10660 (a scan in steps of 1 from 10000
// to 11000, 2026-12-26: red up to 10659, green from 10660); the budget is unchanged.
// The shorter `wait` usage line (plan 2026-12-26-l7-find-words Task 2) moved the edge down 4 tokens, from 10660 to 10656 (checked at both sides, 10655 red and 10656 green, 2026-12-26).
// The shorter build line and the steps header's count (plan 2026-12-26-l7-body-tools Task 5) together moved it down 3 more, to 10653 (a scan in steps of 1 from 10000 to 11000 on the merged base, 2026-12-26: red up to 10652, green from 10653).
// The shorter get_items usage line (plan 2026-12-26-l7-find-words Task 5: "such blocks" for "some", "and gathers there" cut) moved it down 3 more, to 10650 (a scan in steps of 1 from 10600 to 10720, 2026-12-26: red up to 10649, green from 10650).
// The shorter `sleep` usage line with its "home" option (plan 2026-12-26-l7-homes Task 3) moved it down 8 more, to 10642 (a scan in steps of 1 from 10000 on the merged base, 2026-12-27: red up to 10641, green from 10642).
const DEATH_TRIP_FACTS_EDGE = 10642;
test("the death-trip facts line is whole from its edge at the work budget and shed one token under the edge", () => {
  assert.equal(PROMPT_BUDGET.work, 10704);
  const worst = workWorst();
  const persona = { ...worst.persona, preferences: testPersona({ preferences: preferencesWorst }).preferences };
  const input = { ...worst, persona, situation: situationWorst() };
  const system = workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input));
  const fitAt = (tokens: number): string => fitPrompt(system, workParts(input), SHRINK_ORDER.work, tokens, 3.4).text;
  assert.match(fitAt(PROMPT_BUDGET.work), /- Facts: /u);
  assert.match(fitAt(PROMPT_BUDGET.work), /14 deaths on the way in 20 game min/u);
  assert.match(fitAt(DEATH_TRIP_FACTS_EDGE), /- Facts: /u);
  assert.doesNotMatch(fitAt(DEATH_TRIP_FACTS_EDGE - 1), /- Facts: /u);
});

// The hidden go-back trip (plan 2026-12-24-r64-words-and-measures Task 1, spec D1): its reason is printed under Not listed with
// the since-clause and three distances, and the asked-again pick points to it. Both keep the whole facts line at the work budget.
// Both fit with every clause: the asked-again form keeps them from 10684 (a scan in steps of 1 from 10000 to 11000, 2026-12-26;
// the shorter "steps so far" rule of plan 2026-12-26-l7-talk-cost Task 3 moved it under the budget, from 10721) and leaves
// its trip deaths out one token under. The shorter `wait` usage line (plan 2026-12-26-l7-find-words Task 2): 10684 -> 10680.
// The shorter build line and the steps header's count (plan 2026-12-26-l7-body-tools Task 5) together moved it down 3 more, to 10677 (a scan in steps of 1 from 10000 to 11000 on the merged base, 2026-12-26: red up to 10676, green from 10677).
// The shorter get_items usage line (plan 2026-12-26-l7-find-words Task 5) moved it down 4 more, to 10673 (a scan in steps of 1 from 10600 to 10720, 2026-12-26: red up to 10672, green from 10673).
// The shorter `sleep` usage line (plan 2026-12-26-l7-homes Task 3) moved it down 8 more, to 10665 (a scan in steps of 1 from 10500 on the merged base, 2026-12-27: red up to 10664, green from 10665).
const ASKED_AGAIN_WHOLE_EDGE = 10665;
const TRIP_DEATHS_LEFT_OUT = "situation-event: trip deaths left out of Not listed";
test("the respawn with the go-back trip hidden as tried, and its asked-again form, keep the whole facts line at the work budget", () => {
  const worst = workWorst();
  const persona = { ...worst.persona, preferences: testPersona({ preferences: preferencesWorst }).preferences };
  for (const situation of [situationTriedWorst(), askedAgainTriedWorst()]) {
    const input = { ...worst, persona, situation };
    const system = workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input));
    const parts = workParts(input);
    const whole = fitPrompt(system, parts, SHRINK_ORDER.work, Number.POSITIVE_INFINITY, 3.4).text;
    const facts = whole.split("\n").find((line) => line.startsWith("- Facts: ")) ?? "no facts line";
    const { text: fitted, shrunk } = fitPrompt(system, parts, SHRINK_ORDER.work, PROMPT_BUDGET.work, 3.4);
    assert.ok(fitted.includes(facts), `the facts line is shed or shortened at ${PROMPT_BUDGET.work}: ${facts}`);
    assert.equal(shrunk.includes(TRIP_DEATHS_LEFT_OUT), false, shrunk.join(", "));
    if (situation.refused !== undefined) {
      const under = fitPrompt(system, parts, SHRINK_ORDER.work, ASKED_AGAIN_WHOLE_EDGE - 1, 3.4);
      assert.ok(under.shrunk.includes(TRIP_DEATHS_LEFT_OUT) && under.text.includes(facts), under.shrunk.join(", "));
      assert.equal(fitPrompt(system, parts, SHRINK_ORDER.work, ASKED_AGAIN_WHOLE_EDGE, 3.4).shrunk.includes(TRIP_DEATHS_LEFT_OUT), false);
    }
    assert.match(fitted, /Not listed: go back for your things: already tried from here/u);
    if (situation.refused === undefined) assert.match(fitted, /since the death that left them you died 4 more times in this dimension in the last 20 game min, the nearest 21, 30 and 47 blocks from them/u);
    else assert.match(fitted, /Your last answer \{"skill":"recover_items"\} was not offered: see "Not listed" above\./u);
  }
});

// The combined case below may shed its facts line: it is the stance, refusal and respawn at once; the test keeps its
// fit, not its facts.
test("the combined work case (the worst stance view and its situation) fits the work room at floor", () => {
  const view = stanceWorst(true);
  const input = { ...workWorst(), persona: testPersona({ goal: "build yourself a base", description: filler(1900, "persona") }), combatStance: view, situation: askedAgainWorst(view) };
  const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.match(fitted.text, /Your last answer \{"skill":"dig_shelter","minutes":15\} was not offered/u);
  assert.match(fitted.text, /You have stayed within 16 blocks/u);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst hungry menu (a 30-character item, five-digit distances and places, every option, an order's carry on) fits the work room at floor and keeps every option", () => {
  const situation = hungryWorst();
  const input = { ...workWorst(), situation };
  const fitted = fitPrompt(workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  assert.equal(situation.view.options.length, 5, "carry on, chest, animal, new land, home");
  for (const { form } of situation.view.options) assert.ok(fitted.text.includes(form), form);
  assert.match(fitted.text, /You are hungry \(0\/20\) and carry no food/u);
  const event = situationEventPart(situation);
  for (let level = 0; level <= event.maxLevel; level++) assert.match(event.render(level), /look for food in new land/u, `level ${level}`);
});

test("the worst work call carries the room line at its longest, a farm and a pen of ROOM_PLACES places each, and sheds it first (plan 2026-12-21-land-plots-w2 Task 13)", () => {
  const input = workWorst();
  assert.equal(input.room?.match(/of your farm \d+ \(9999 blocks to level\)/gu)?.length, 2 * ROOM_PLACES, input.room ?? "no room line");
  assert.match(input.room ?? "", /^room for a farm: .*; room for a pen: /u);
  const system = workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input));
  const whole = fitPrompt(system, workParts(input), SHRINK_ORDER.work, Number.POSITIVE_INFINITY, 3.4);
  assert.ok(whole.text.includes(`- Room: ${input.room}.`), "unshrunk, the line is whole");
  const oneOver = fitPrompt(system, workParts(input), SHRINK_ORDER.work, whole.estimated - 1, 3.4);
  assert.deepEqual(oneOver.shrunk, ["room level 1"]);
  assert.equal(oneOver.text.includes("- Room:"), false);
  const fitted = fitPrompt(system, workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  console.log(`work worst: room line of ${input.room?.length} characters, ${fitted.text.includes("- Room:") ? "kept" : "shed"} to fit ${fitted.estimated}/${room("work")}`);
});

test("the worst respawn event keeps the fight reflex option at both shrink levels it is rendered at", () => {
  const view = stanceWorst();
  const event = situationEventPart(situationWorst(view));
  assert.ok(event.maxLevel > 0, "the event part shrinks");
  for (let level = 0; level <= event.maxLevel; level++) {
    assert.match(event.render(level), /change how your fight reflex acts \(now /u, `level ${level}`);
  }
});
