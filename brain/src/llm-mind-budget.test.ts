import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../src/world/plots.ts";
import type { ModelCall } from "./brain-log.ts";
import type { ChatInput, OpeningInput } from "./mind.ts";
import { describeOpening, openingSystemPrompt } from "./conversation/prompts.ts";
import type { ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import { DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { findCaringNeeds } from "./caring-finders.ts";
import { answersAsked } from "./chat-reply.ts";
import { capabilities, chatParts, chatSystemPrompt, goalSystemPrompt, LlmMind, narrateSystemPrompt, workSystemPrompt } from "./llm-mind.ts";
import { fitPrompt, PROMPT_BUDGET, reservedTokens } from "./prompt-budget.ts";
import { chestLines } from "./relations/chest-chat-lines.ts";
import { offerLine, relationsBlock } from "./relations/prompts.ts";
import { dangerClause, type Danger } from "./danger-places.ts";
import { goalParts, hasAnimalUses, narrateParts, narrateText, offeredLines, SHRINK_ORDER, workParts } from "./prompt-parts.ts";
import { situationEventPart } from "./prompt-parts-event.ts";
import { askedAgainWorst, chatP50, chatWorst, filler, goalP50, goalWorst, hungryWorst, narrateWorst, preferencesWorst, situationWorst, stanceWorst, workP50, workWorst } from "./prompt-fixtures.ts";
import { fullRelationLine, workHitWorst } from "./prompt-fixtures-hit.ts";
import { askedAgainTriedWorst, situationTriedWorst } from "./prompt-fixtures-tried.ts";
import { penWorst, pensWorst } from "./prompt-fixtures-worst.ts";
import { ROOM_PLACES } from "./land/places.ts";
import { freeSignLine } from "./village/free-signs.ts";
import { noChestWords, readNoChest } from "./village/warehouse.ts";
import { claimLostFact } from "./village/prompts.ts";
import { withVillageRooms } from "./village/move-lines.ts";
import { wallStretchList } from "./village/wall-facts.ts";
import type { WallRun } from "./village/wall-runs.ts";
import { acceptHint, answerInstructions, openOfferLine, refusedFact, villageFactsText, villageInstructions, villageSizeFact, voteBlock } from "./village/prompts.ts";
import { findOpportunities, stepTradeWords, villageClaimMoveHint, villageMoveHint, villageSignHint } from "./opportunities.ts";
import { offerText, openNeedText } from "./village/help-notice.ts";
import type { Need } from "./village/need.ts";
import { testPersona } from "./testing-model.ts";
import { FakeRuntime, ScriptedModel } from "./testing.ts";
import { ChestAsks } from "./relations/chest-asks.ts";
import { ChestBoard } from "./relations/chest-board.ts";
import { askableText, type ChestWorkLines } from "./relations/chest-lines.ts";

const signal = new AbortController().signal;
const done = { done: "ok" };

/** A mind over scripted models; `calls` collects what `onCall` hears (none when `logged` is false, as the bench). */
function mindOver(logged = true) {
  const models = { chat: new ScriptedModel("chat"), action: new ScriptedModel("action"), planner: new ScriptedModel("planner") };
  const calls: ModelCall[] = [];
  // The second look's check (`family-check`) is no chat call: it is left out of the records these tests count.
  return { ...models, calls, mind: new LlmMind(models, logged ? (call) => { if (call.event !== "family-check") calls.push(call); } : undefined) };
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

const MOVE_CLAUSE = ' Your own house beside Ayla: "own":true, "beside", "side" of a room line, no x y z or go_to.';

test("the build line and the room line name a pending move, and neither does without one (plan 2026-12-23-collab-s1-move-in Task 6)", async () => {
  const base = { ...workP50(), room: undefined };
  const move = { partner: "Ayla", room: "room for your house: south of Ayla's home" };
  const [plain, pending, withFarm, noPlace] = await workTexts(base, { ...base, villageMove: move },
    { ...base, room: "room for a farm: east of your home", villageMove: move }, { ...base, villageMove: { partner: "Ayla", room: null } });
  assert.ok(!plain?.system.includes("Your own house beside"), "no move: today's build line");
  assert.doesNotMatch(plain?.user ?? "", /- Room: /u);
  assert.equal(pending?.system, plain?.system.replace(/^(- \{"skill":"build".*)$/mu, (line) => `${line}${MOVE_CLAUSE}`), "the clause ends the build line, nothing else changes");
  assert.ok(pending?.system.includes(MOVE_CLAUSE));
  assert.ok(pending?.user.includes("- Room: room for your house: south of Ayla's home."), pending?.user);
  assert.ok(withFarm?.user.includes("- Room: room for a farm: east of your home; room for your house: south of Ayla's home."), withFarm?.user);
  assert.equal(noPlace?.system, plain?.system, "with no room line, no clause that points at it");
  assert.doesNotMatch(noPlace?.user ?? "", /- Room: /u);
});

const WAREHOUSE_CLAUSE = ` {"skill":"build","template":"tithe-barn","as":"warehouse"}  builds your village's shared warehouse, its chests open to every member.`;
const WAREHOUSE_PLACE_CLAUSE = ' Place it at a place of the room for a warehouse ("beside" its plot, "side" its direction), no x y z.';
/** Where the warehouse's step goes: at the end of the build line's house part, before the size form. */
const inHousePart = (line: string, clause: string): string => line.replace(' {"skill":"build","size":', `${clause} {"skill":"build","size":`);

test("the build line and the room line name the warehouse while it is offered, never with a situation event (plan 2026-12-23-collab-s3-warehouse Task 5)", async () => {
  const base = { ...workP50(), room: undefined };
  const villageWarehouse = { room: "room for a warehouse: south of your home" };
  const move = { partner: "Ayla", room: "room for your house: south of Ayla's home" };
  const event = { ...base, situation: situationWorst() };
  const [plain, offered, moving, noPlace, decided, deciding] = await workTexts(base, { ...base, villageWarehouse },
    { ...base, villageMove: move, villageWarehouse }, { ...base, villageWarehouse: { room: null } }, event, { ...event, villageWarehouse });
  const buildLine = /^(- \{"skill":"build".*)$/mu;
  assert.ok(!plain?.system.includes('"as":"warehouse"'), "not offered: no as usage");
  assert.equal(offered?.system, plain?.system.replace(buildLine, (line) => inHousePart(line, `${WAREHOUSE_CLAUSE}${WAREHOUSE_PLACE_CLAUSE}`)), "the step is in the build line's house part, nothing else changes");
  assert.ok(offered?.user.includes("- Room: room for a warehouse: south of your home."), offered?.user);
  assert.equal(moving?.system, plain?.system.replace(buildLine, (line) => `${inHousePart(line, `${WAREHOUSE_CLAUSE}${WAREHOUSE_PLACE_CLAUSE}`)}${MOVE_CLAUSE}`), "the move's clause still ends the line");
  assert.ok(moving?.user.includes("- Room: room for your house: south of Ayla's home; room for a warehouse: south of your home."), moving?.user);
  assert.equal(noPlace?.system, plain?.system.replace(buildLine, (line) => inHousePart(line, WAREHOUSE_CLAUSE)), "with no room line, no clause that points at it");
  assert.doesNotMatch(noPlace?.user ?? "", /- Room: /u);
  assert.deepEqual(deciding, decided, "a situation event decides: both lines are left out");
});

const FREE_CLAUSE = ` {"skill":"build","size":"small","as":"free"}  builds a free house on your village land for a newcomer, not your home.`;
const FREE_PLACE_CLAUSE = ' Place it at a place of the room for a free house ("beside" its plot, "side" its direction), no x y z.';
const FREE_SIGN_LINE = `- A sign on your village land names no owner, at the door x=40 y=64 z=9: "take it". claim_house takes that house: only if these words offer it.`;

test("the build line and the room line name the free house while it is offered, and a free house's sign is a line, never with a situation event (plan 2026-12-23-collab-s3-warehouse Task 14)", async () => {
  const base = { ...workP50(), room: undefined };
  const villageFree = { room: "room for a free house: south of your home" };
  const villageWarehouse = { room: null };
  const event = { ...base, situation: situationWorst() };
  const [plain, offered, both, signed, decided, deciding] = await workTexts(base, { ...base, villageFree },
    { ...base, villageWarehouse, villageFree }, { ...base, freeSign: FREE_SIGN_LINE }, event, { ...event, villageFree, freeSign: FREE_SIGN_LINE });
  const buildLine = /^(- \{"skill":"build".*)$/mu;
  assert.equal(offered?.system, plain?.system.replace(buildLine, (line) => inHousePart(line, `${FREE_CLAUSE}${FREE_PLACE_CLAUSE}`)), "the step is in the build line's house part, nothing else changes");
  assert.ok(offered?.user.includes("- Room: room for a free house: south of your home."), offered?.user);
  assert.equal(both?.system, plain?.system.replace(buildLine, (line) => inHousePart(line, `${WAREHOUSE_CLAUSE}${FREE_CLAUSE}${FREE_PLACE_CLAUSE}`)), "both steps, the warehouse's first");
  assert.equal(signed?.system, plain?.system);
  assert.equal(signed?.user.split("\n").filter((line) => line === FREE_SIGN_LINE).length, 1, signed?.user);
  assert.ok(!plain?.user.includes("names no owner"));
  assert.deepEqual(deciding, decided, "a situation event decides: the lines are left out");
});

test("the worst work call with no event fits with the free house's usage, its room line, two free signs and the claim line (plan 2026-12-23-collab-s3-warehouse Task 14)", () => {
  const places = Array.from({ length: ROOM_PLACES }, () => `north of "Abcdefghijklmnop"'s farm 10`).join(", ");
  const door = { x: -29_999_999, y: -64, z: -29_999_999 };
  const freeSign = freeSignLine(Array.from({ length: 2 }, () => ({ door, words: Array.from({ length: 3 }, () => "W".repeat(45)) })));
  const input = { ...workWorst(), situation: undefined, villageWarehouse: { room: null }, villageFree: { room: `room for a free house: ${places}` }, claimHouse: [door, door, door], freeSign };
  const system = workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), villageWarehouse: input.villageWarehouse, villageFree: input.villageFree, claimHouse: input.claimHouse });
  const fitted = fitPrompt(system, workParts(withVillageRooms(input)), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(system.includes('"as":"free"') && system.includes("claim_house"));
  assert.ok(fitted.text.includes(freeSign!));
  assert.equal(fitted.overBudget, false, `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst work call with no event fits with a claim vote's say in the usage and its result at its longest, the line whole (plan 2026-12-23-collab-s4-votes Task 6)", () => {
  const door = { x: -29_999_999, y: -64, z: -29_999_999 };
  const claimNews = claimLostFact(door, { yes: 16, no: 16 });
  const input = { ...workWorst(), situation: undefined, claimHouse: [door, door, door], claimVote: true, claimNews };
  const system = workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), claimHouse: input.claimHouse, claimVote: true });
  const fitted = fitPrompt(system, workParts(withVillageRooms(input)), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(system.includes('"say":"<ask the members>"'));
  assert.ok(fitted.text.includes(`- ${claimNews}`));
  assert.equal(fitted.overBudget, false, `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst work call with no event fits with the warehouse's usage and its room line at its longest (plan 2026-12-23-collab-s3-warehouse Task 5)", () => {
  const places = Array.from({ length: ROOM_PLACES }, () => `north of "Abcdefghijklmnop"'s farm 10`).join(", ");
  const input = { ...workWorst(), situation: undefined, villageWarehouse: { room: `room for a warehouse: ${places}` } };
  const system = workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), villageWarehouse: input.villageWarehouse });
  const fitted = fitPrompt(system, workParts(withVillageRooms(input)), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(system.includes('"as":"warehouse"'));
  assert.equal(fitted.overBudget, false, `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst work call with no event fits with the shared warehouse's fact at its longest; a situation event leaves it out (plan 2026-12-23-collab-s3-warehouse Task 6)", async () => {
  const item = "waxed_weathered_cut_copper_stairs";
  const stock = Array.from({ length: 4 }, () => `2304 ${item}`).join(", ");
  const needs = Array.from({ length: 2 }, () => `Abcdefghijklmnop 2304 ${item}`).join(", ");
  const sharedWarehouse = { fact: `shared warehouse (put in and take freely), as last seen: ${stock}; needs: ${needs}.` };
  // With no home the line is the warehouse's own, with one the line says both places, by the character's default: both are fitted.
  for (const hasHome of [false, true]) {
    const input = { ...workWorst(), situation: undefined, hasHome, sharedWarehouse };
    const system = workSystemPrompt(input.persona, true, true, true, hasAnimalUses(input), { ...offeredLines(input), sharedStore: { home: hasHome } });
    const fitted = fitPrompt(system, workParts(withVillageRooms(input)), SHRINK_ORDER.work, room("work"), 3.4);
    assert.ok(system.includes("where every member takes freely"), system);
    assert.ok(fitted.text.includes(sharedWarehouse.fact));
    assert.equal(fitted.overBudget, false, `${fitted.estimated} tokens against ${room("work")}`);
  }
  const base = { ...workP50(), room: undefined, hasHome: false };
  const event = { ...base, situation: situationWorst() };
  const [plain, offered, decided, deciding] = await workTexts(base, { ...base, sharedWarehouse }, event, { ...event, sharedWarehouse });
  assert.ok(!plain?.system.includes('"skill":"store_items"') && offered?.system.includes('"skill":"store_items"'), "store_items with no home while a warehouse is known");
  const [homeOnly, homed] = await workTexts({ ...base, hasHome: true }, { ...base, hasHome: true, sharedWarehouse });
  assert.ok(offered?.system.includes('"to":"warehouse"}  walk to your village\'s shared warehouse, where every member takes freely, and put') && !offered.system.includes("walk home and put"), "with no home, the usage line is the warehouse's");
  const storeLine = /^(- \{"skill":"store_items".*)$/mu;
  assert.equal(homed?.system.replace(storeLine, ""), homeOnly?.system.replace(storeLine, ""), "with a home, only the store_items line changes, to name both places (its text: village/warehouse-default.test.ts)");
  assert.ok(!homeOnly?.system.includes("shared warehouse"), "without a warehouse the line is the home's");
  assert.ok(offered?.user.includes(sharedWarehouse.fact) && !plain?.user.includes("shared warehouse"), offered?.user);
  assert.deepEqual(deciding, decided, "a situation event decides: the fact and the step are left out");
});

const USE_ON_LINE ='{"skill":"use_on","animal":"<id>","item":"<id>"}';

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

/**
 * The longest wall list: five stretches (four listed) at five-digit coordinates, three held by another 16-character member
 * who dislikes building and the fourth free with its step written whole (plan 2026-12-23-collab-s5-walls Tasks 16 and 18c),
 * each short of the longest full block name (Task 18b: a short count names its block, so a stretch entry is longer than a
 * gate's). A list with a missing gate is shorter (no step for a stretch then), and old stretches due beside stretches to
 * build need cut gates. More members who love or dislike building would each add their own words: the list bounds its
 * entries, not the village.
 */
function longestWallList(): string {
  const members = ["A", "B", "C", "D"].map((first) => `${first}bcdefghijklmnop`);
  const runs = [1, 2, 3, 4, 5].map((i): WallRun => ({ id: `north -3000${i},-30000`, from: { x: -30000 - i, z: -30000 }, to: { x: -30000 - i, z: -29994 }, state: "to_build", fill: 21, partlyStanding: false }));
  const holders = new Map(runs.slice(0, 3).map((run, index) => [run.id, members[index]!]));
  const carries = { blocks: [{ name: "waxed_weathered_chiseled_copper", count: 1 }], gates: [] };
  const list = wallStretchList({ member: true, skill: true, wall: { gates: [], standing: [], runs, complete: true, closed: false, old: [], takeDownDue: false } }, { at: { x: 0, z: 0 }, holderOf: (run) => holders.get(run.id), feelingOf: () => "dislikes", members, carries });
  assert.ok(list !== undefined, "the longest list is listed");
  for (const name of members.slice(0, 3)) assert.ok(list.includes(`${name} is building it`), `${name}'s entry, the name whole`);
  assert.equal(list.split(" dislikes building").length - 1, 4, "each member's taste once");
  assert.ok(list.includes("; ..; "), "the fifth run is '; ..'");
  assert.equal(list.split("step for ").length - 1, 1, "the free stretch's step");
  return list;
}

test("the work worst with a member's longest wall list fits the work room, the list whole, ordinary and respawn (plan 2026-12-23-collab-s5-walls Task 16)", () => {
  for (const base of [{ ...workWorst(), situation: undefined }, workWorst()]) {
    // The take-down form with the longest list: the longest the two can be together.
    const input = { ...base, wall: longestWallList(), wallTakeDown: true as const };
    const lines = { ...offeredLines(input), wallTakeDown: input.wallTakeDown };
    const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), lines), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
    assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
    assert.ok(fitted.text.includes(`- Wall: ${input.wall}.`), "the longest list is whole in the fitted prompt");
    console.log(`work worst${base.situation === undefined ? " (ordinary)" : " (respawn)"} with the longest wall list: ${fitted.estimated}/${room("work")}`);
  }
});

/** 200 houses, each door 21 blocks from the next: one land of 200 owners, so every claim names two and counts the rest. */
function houseChain(): SignClaimFact[] {
  return Array.from({ length: 200 }, (_, index) => ({
    owner: `O${index}`.padEnd(45, "W"), kind: "structure" as const, pending: false, dimension: "overworld",
    min: { x: 21 * index - 2, y: 64, z: -2 }, max: { x: 21 * index + 2, y: 70, z: 2 }, sign: { x: 21 * index - 3, y: 65, z: 0 },
    lines: [`O${index}`.padEnd(45, "W"), "keep out", "", ""], door: { x: 21 * index, y: 64, z: 0 },
  }));
}

/** Every lives-with clause of a prompt, and whether each one is whole: it ends in its own ; or . after its names. */
function assertLivesWithWhole(text: string): number {
  const clauses = [...text.matchAll(/lives with ("[^"]*"(?:, "[^"]*")?(?: and (?:"[^"]*"|\d+ more))?)[;.]/gu)];
  assert.equal(clauses.length, (text.match(/lives with /gu) ?? []).length, "every lives-with clause ends in its own ; or .");
  return clauses.length;
}

/** Ten seen rows, each owned by a 45-character sign text: the longest owners the zone watch stores, JSON-quoted in the areas line. */
function seenRows(): ProtectedArea[] {
  return Array.from({ length: 10 }, (_, index) => ({
    regionId: index + 1, label: `zone ${index}`, owner: `O${index}`.padEnd(45, "W"), seen: true as const,
    min: { x: 30 + index * 50, y: 60, z: 0 }, max: { x: 38 + index * 50, y: 80, z: 8 },
  }));
}

test("the work worst with 10 seen rows of 45-character owners fits the work room, the owners quoted (plan 2026-12-23-collab-s1c-zone-known Task 4c)", () => {
  const input = { ...workWorst(), situation: undefined, areas: seenRows() };
  const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  assert.ok(fitted.text.includes(JSON.stringify(seenRows()[0]!.owner)), "the nearest seen row's owner is JSON-quoted in the fitted prompt");
  assert.equal([...fitted.text.matchAll(/\(owner "O\d/gu)].length, 5, "the seen rows keep the 5 lines the fitter keeps of the areas part, each owner quoted");
  console.log(`work worst with 10 seen rows of 45-character owners: ${fitted.estimated}/${room("work")}`);
});

test("the work worst with 200 claims on one chain of shared land fits the work room, and every lives-with clause stays whole (plan 2026-12-23-collab-s4-votes Task 7)", () => {
  const input = { ...workWorst(), situation: undefined, claims: houseChain() };
  const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  const clauses = assertLivesWithWhole(fitted.text);
  assert.equal(clauses, 3, "the fitted work worst keeps 3 lives-with clauses (the suffix is in the prompt, and each stays whole)");
  console.log(`work worst with 200 claims on shared land: ${fitted.estimated}/${room("work")}, ${clauses} lives-with clauses`);
});

test("the goal worst with 200 claims on one chain of shared land fits the goal room, and every lives-with clause stays whole (plan 2026-12-23-collab-s4-votes Task 7)", () => {
  const input = { ...goalWorst(), claims: houseChain() };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  const clauses = assertLivesWithWhole(fitted.text);
  assert.equal(clauses, 6, "the fitted goal worst keeps 6 lives-with clauses (the suffix is in the prompt, and each stays whole)");
  console.log(`goal worst with 200 claims on shared land: ${fitted.estimated}/${room("goal")}, ${clauses} lives-with clauses`);
});

// Planted mutant for this test (and the 9j test it replaces): a villageMoveHint grown by 2000 characters (quoted in the report).
test("the goal worst with the agreed move's hint, marked agreed, and the agreed sentence fits the goal room, the hint whole (plan 2026-12-23-collab-s1-move-in Task 9k, commit B)", () => {
  const worst = goalWorst();
  const text = villageMoveHint("Bartholomew_Zedd");
  const input = { ...worst, opportunities: [{ activities: ["building"] as const, pressing: true, agreed: true, text }, ...worst.opportunities] };
  const system = goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES, true, true);
  const fitted = fitPrompt(system, goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  assert.ok(fitted.text.includes(text), "the move hint is whole");
  assert.ok(fitted.text.includes(`- (building, agreed) ${text}`), "the move line is marked agreed in the fitted prompt");
  assert.ok(system.includes("Things marked agreed are what you agreed with someone and have not done yet: you may pick one whatever you feel like now."), "the agreed sentence is whole in the system prompt the fit is measured with");
  console.log(`goal worst with the agreed move and its sentence: ${fitted.estimated}/${room("goal")}`);
});

test("the goal worst with the longest of the three agreed lines of a pending mover (move, claim, sign), a 16-character partner and a door at the world's edge, fits the goal room, the line whole and marked (plan 2026-12-23-collab-s1-move-in-ref Task 9k, commit C)", () => {
  const worst = goalWorst();
  const partner = "Bartholomew_Zedd";
  const door = { x: -29999984, y: 320, z: -29999984 };
  const doorStep = JSON.stringify({ skill: "build", template: "small-home-east-asia", own: true, ...door });
  const lines = [villageMoveHint(partner), villageClaimMoveHint(partner, door), villageSignHint(partner), villageSignHint(partner, doorStep)];
  const text = lines.reduce((longest, line) => (line.length > longest.length ? line : longest));
  const input = { ...worst, opportunities: [{ activities: ["building"] as const, pressing: true, agreed: true, text }, ...worst.opportunities] };
  const system = goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES, true, true);
  const fitted = fitPrompt(system, goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  assert.ok(fitted.text.includes(`- (building, agreed) ${text}`), "the longest agreed line is whole and marked in the fitted prompt");
  console.log(`goal worst with the longest agreed line (${text.length} characters): ${fitted.estimated}/${room("goal")}`);
});

test("the chat worst with 200 claims on one chain of shared land fits the chat room, and every lives-with clause stays whole (plan 2026-12-23-collab-s4-votes Task 7)", () => {
  const input: ChatInput = { ...chatWorst(), claims: houseChain() };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true, undefined, false, { villageOn: true, villagers: VILLAGE_FOUR }), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
  const clauses = assertLivesWithWhole(fitted.text);
  assert.equal(clauses, 3, "the fitted chat worst keeps 3 lives-with clauses (the suffix is in the prompt, and each stays whole)");
  console.log(`chat worst with 200 claims on shared land: ${fitted.estimated}/${room("chat")}, ${clauses} lives-with clauses`);
});

test("the goal worst with the pen hint still fits the goal room (plan 2026-12-14-animal-farm-pen a8)", () => {
  const goal = goalWorst();
  const pen = findOpportunities({ now: 0, snapshot: goal.snapshot, farms: [], unfinished: null, ownHome: true, temporaryHouse: null, pen: { made: false, animalNear: true, home: true, fences: 0, gates: 0 } }, [], []).filter((hint) => hint.activities.includes("ranching"));
  assert.equal(pen.length, 1, "the hint is found");
  const input = { ...goal, opportunities: [...goal.opportunities, ...pen] };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
});

test("the goal worst with the chest offer fits the goal room and the hint characters (plan 2026-12-23-collab-s2a-chests Task 12, spec D6)", () => {
  const goal = goalWorst();
  // The longest offer: a 16-character owner, four items of 18 to 21 characters lacked (three shown), the last ask never read.
  const offer = findOpportunities({ now: 0, snapshot: goal.snapshot, farms: [], unfinished: null, ownHome: true, temporaryHouse: null, chestOffer: { owner: "W".repeat(16), lacked: ["chiseled_stone_bricks", "chiseled_deepslate", "chiseled_quartz_block", "chiseled_sandstone"], ended: { minutesAgo: 9, state: "unread" } } }, [], []).filter((hint) => hint.text.startsWith("you lack"));
  assert.equal(offer.length, 1, "the offer is found");
  // The worst goal's three pressing hints and the offer fit the hint cap (1 600 characters): the offer is kept whole.
  // A cap that cannot hold it drops a whole line: the several-pens test below and prompt-budget.test.ts:135 cover that.
  const input = { ...goal, opportunities: [...goal.opportunities.slice(0, 3), ...offer] };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
  assert.match(fitted.text, /you lack chiseled_stone_bricks, chiseled_deepslate, chiseled_quartz_block and 1 more/u, "the fitted goal prompt keeps the offer");
  assert.ok(fitted.text.includes(`- ${offer[0]?.text}`), "the offer is kept whole");
  console.log(`goal worst with the chest offer: ${fitted.estimated}/${room("goal")}; the offer line ${offer[0]?.text.length} characters`);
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

/** A far old house: the longest coordinates the line names. */
const OLD_DOOR = { x: -29_999_999, y: -64, z: -29_999_999 };
const MOVE_THINGS_LINE = '- {"skill":"move_things"}  get your things from your old house (door -29999999 -64 -29999999): no need to walk there first, it walks to your chests there by itself, takes a load, walks home and stores it; once they are empty, a trip gives the old land up';

test("move_things is listed only while old land is left and no situation event decides; else the work prompt is unchanged (plan 2026-12-23-collab-s2b-needs Task 16)", async () => {
  const base = workP50();
  const event = { ...base, situation: situationWorst() };
  const without = { ...base, persona: { ...base.persona, skills: ["go_to" as const] } };
  const [plain, offered, decided, deciding, unskilled] = await workTexts(base, { ...base, oldHouseDoor: OLD_DOOR }, event, { ...event, oldHouseDoor: OLD_DOOR }, { ...without, oldHouseDoor: OLD_DOOR });
  assert.ok(!plain?.system.includes("move_things"));
  assert.equal(offered?.system.replace(`\n${MOVE_THINGS_LINE}`, ""), plain?.system, "one line more, nothing else changes");
  assert.ok(offered?.system.includes(MOVE_THINGS_LINE));
  assert.equal(offered?.user, plain?.user);
  assert.deepEqual(deciding, decided, "a situation event decides: no line");
  assert.ok(!unskilled?.system.includes("move_things"), "a persona without the skill never sees it");
});

test("the worst goal prompt with the old house's need and the worst ordinary work prompt with the move_things line stay within budget (plan 2026-12-23-collab-s2b-needs Task 16)", () => {
  const goal = goalWorst();
  const [house, ...rest] = goal.opportunities;
  // The longest form: three of the longest item names in full stacks, and more.
  const oldThings = ["waxed_weathered_cut_copper_stairs", "waxed_oxidized_cut_copper_stairs", "waxed_exposed_cut_copper_stairs", "waxed_weathered_cut_copper_slab"].map((item) => ({ item, count: 1728 }));
  const oldHome = findCaringNeeds({ snapshot: workP50().snapshot, ownHome: true, unfinished: false, ranged: null, oldLandLeft: true, oldThings }).find((need) => need.kind === "old_home")!.text;
  assert.match(oldHome, /and more of yours/u);
  const moved = { ...goal, opportunities: [{ ...house!, text: `${house!.text}; ${oldHome}` }, ...rest] };
  const fittedGoal = fitPrompt(goalSystemPrompt(moved.persona, DRAWABLE_ACTIVITIES), goalParts(moved), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.ok(fittedGoal.estimated <= room("goal"), `${fittedGoal.estimated} tokens against ${room("goal")}`);
  assert.ok(fittedGoal.text.includes(oldHome), "the house line with the old house is kept whole");
  console.log(`goal worst with the old house's need: ${fittedGoal.estimated}/${room("goal")}`);
  const system = (input: ReturnType<typeof workWorst>) => workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), oldHouseDoor: input.oldHouseDoor });
  const ordinary = { ...workWorst(), situation: undefined, oldHouseDoor: OLD_DOOR };
  const fitted = fitPrompt(system(ordinary), workParts(ordinary), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(system(ordinary).includes(MOVE_THINGS_LINE));
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  console.log(`work worst (ordinary) with the move_things line: ${fitted.estimated}/${room("work")}`);
});

test("the worst ordinary work call with the free house's lines, the move_things line, the whole wall list, a pending move, the warehouse (offered, or known with its fact) and the chest offer with its usage line fits the work budget, the offer line whole (plans 2026-12-23-collab-s3-warehouse Task 14, collab-s2b-needs Task 16, collab-s2a-chests Task 12d)", async () => {
  const places = Array.from({ length: ROOM_PLACES }, () => `north of "Abcdefghijklmnop"'s farm 10`).join(", ");
  const freeSign = freeSignLine(Array.from({ length: 2 }, () => ({ door: OLD_DOOR, words: Array.from({ length: 3 }, () => "W".repeat(45)) })));
  const item = "waxed_weathered_cut_copper_stairs";
  const stock = Array.from({ length: 4 }, () => `2304 ${item}`).join(", ");
  const needs = Array.from({ length: 2 }, () => `Abcdefghijklmnop 2304 ${item}`).join(", ");
  const fact = `shared warehouse (put in and take freely), as last seen: ${stock}; needs: ${needs}.`;
  const chestLines = await workChestOfferWorst();
  // The longest store line is that of a character that keeps at home: it trusts less than the default.
  const { persona } = workWorst();
  const temperament = { ...persona.settings.relations.temperament, trustfulness: 0.5 };
  const keeper = { ...persona, settings: { ...persona.settings, relations: { ...persona.settings.relations, temperament } } };
  const keeping = '"to":"home"}  (or "warehouse": ';
  const common = { ...workWorst(), persona: keeper, situation: undefined, villageMove: { partner: "Abcdefghijklmnop", room: `room for your house: ${places}` }, villageFree: { room: `room for a free house: ${places}` }, claimHouse: [OLD_DOOR, OLD_DOOR, OLD_DOOR], freeSign, oldHouseDoor: OLD_DOOR, wall: longestWallList(), wallTakeDown: true as const, chestLines };
  // One call never has both: building the warehouse is offered only while none is known.
  // Task 18: the put offer of a store that found no room, beside the take offer: its line and the two-op usage line.
  const putOffer = `your store found no room: "${"W".repeat(16)}" has a house near: you can ask them to keep items in their chest by whisper, at any distance (no walk there); after their yes, store_items puts them there (you asked 9 min ago: they had not read it in time)`;
  const offered = { ...common, villageWarehouse: { room: `room for a warehouse: ${places}` } };
  const known = { ...common, sharedWarehouse: { fact } };
  // A warehouse with no chest: its longest step, the one that fetches the chest first, in place of the stock. Read from a
  // box with no container in it, so the words measured are the code's.
  const bare = new FakeRuntime();
  bare.itemFamilies = { storage: ["chest"] };
  const noChest = await readNoChest(bare, plotBox("warehouse", OLD_DOOR), { inventory: [{ name: "cobblestone", count: 64 }], chestItem: "chest", owed: [] });
  assert.ok(noChest?.step?.includes('"skill":"get_items"'), "the longest step");
  const chestless = `shared warehouse (put in and take freely): it ${noChestWords(noChest!)}; needs: ${needs}.`;
  const sides = [
    { name: "offered", input: offered, usage: '"as":"warehouse"', told: "" },
    { name: "known", input: known, usage: keeping, told: fact },
    { name: "known with no chest, both chest offers and goods left", input: { ...common, sharedWarehouse: { fact: chestless }, chestLines: { ...chestLines, putOffer, left: LEFT_WORST } }, usage: keeping, told: chestless },
    { name: "offered, both chest offers", input: { ...offered, chestLines: { ...chestLines, putOffer } }, usage: '"op":"take"|"put"', told: `- ${putOffer}.` },
    { name: "known, both chest offers", input: { ...known, chestLines: { ...chestLines, putOffer } }, usage: '"op":"take"|"put"', told: `- ${putOffer}.` },
    // Task 33c: the longest line of goods to ask back, its own part, is shed before anything else makes room.
    { name: "offered, both chest offers and goods left", input: { ...offered, chestLines: { ...chestLines, putOffer, left: LEFT_WORST } }, usage: '"op":"take"|"put"', told: `- ${putOffer}.` },
  ];
  for (const { name, input, usage, told } of sides) {
    // Through the mind, so the lines are the ones it picks from the input, not a list this test hands the prompt.
    const { action, calls, mind } = mindOver();
    action.reply(done);
    await mind.next(input, signal);
    const [system = "", user = ""] = action.requests[0]?.map((message) => message.content) ?? [];
    assert.ok([usage, '"as":"free"', "claim_house", MOVE_THINGS_LINE, MOVE_CLAUSE.replace("Ayla", "Abcdefghijklmnop"), '{"skill":"ask_chest"'].every((part) => system.includes(part)), system);
    assert.ok([told, freeSign!, `- Wall: ${input.wall}.`, `- ${chestLines.offer}.`].every((part) => user.includes(part)), user);
    const estimated = calls[0]?.budget?.estimated ?? Number.POSITIVE_INFINITY;
    assert.equal(calls[0]?.budget?.overBudget, false, `${name}: ${estimated} tokens against ${room("work")}`);
    assert.ok(estimated <= room("work"), `${name}: ${estimated} tokens against ${room("work")}`);
    console.log(`work worst (ordinary) with the free house's and the move_things lines, warehouse ${name}: ${estimated}/${room("work")}`);
  }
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
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true, undefined, false, { villagers: VILLAGE_FOUR }), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst chat prompt with a pen line fits the chat room and keeps the line whole", () => {
  const pen = penWorst()[0]!.text;
  const input = { ...chatWorst(), pen };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true, undefined, false, { villagers: VILLAGE_FOUR }), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(fitted.text.includes(`Your pen: ${pen}`), "the pen line is not cut");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst chat prompt with village facts, an offer, both chest lines and a need of two long items fits the chat room of 6000 with each of those lines whole (16-character names, 21-character items)", () => {
  const speaker = "Ayla_the_builder";
  const twoItems = [{ item: "stripped_dark_oak_log", count: 64 }, { item: "stripped_dark_oak_log", count: 64 }];
  const facts = villageFactsText(speaker, { home: "temporary", farms: 9, pens: 9 }, { home: "temporary", farms: 9, pens: 9 }, 99_999, "them");
  const hint = acceptHint("enemy", speaker) ?? "";
  const base = chatWorst();
  const input: ChatInput = {
    ...base,
    message: { ...base.message, username: speaker },
    village: { facts, offered: true, proposer: speaker, mover: "them", hint },
    chest: { asked: { list: twoItems, held: twoItems, most: twoItems }, lentOpen: { list: twoItems } },
    need: { from: speaker, list: twoItems, work: "woodcutting", theirs: "dislikes", mine: "likes", held: 9 },
    villagers: VILLAGE_FOUR,
  };
  const line =`"${speaker}" asks you for 64 stripped_dark_oak_log, 64 stripped_dark_oak_log (woodcutting: they dislike it, you like it). You hold 9 such requests. Say in "help": "yes" or "no".`;
  const system = chatSystemPrompt(input.persona, true, undefined, false, { villageOn: true, asked: answersAsked(input), villagers: input.villagers ?? [] });
  const fitted = fitPrompt(system, chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(system.includes(answerInstructions(answersAsked(input))) && system.includes(`"help": null, "lend": null, "village": null, "say"`), "the worst chat carries the answer fields' line and keys");
  assert.ok(system.includes(`${VILLAGE_FOUR.slice(0, -1).join(", ")} and ${VILLAGE_FOUR.at(-1)} live in your village and may ask for all of it.`), "the village member sentence is in the worst chat");
  assert.equal(PROMPT_BUDGET.chat, 6000);
  assert.ok(fitted.text.includes(line), "the need line is whole");
  assert.ok(fitted.text.includes(facts) && fitted.text.includes(`${openOfferLine(speaker, "them")}\n${hint}`), "the village facts, offer and hint are whole");
  assert.ok(fitted.text.includes(chestLines(speaker, input.chest)), "both chest lines are whole");
  assert.match(fitted.text, /asks you for 64 stripped_dark_oak_log, 64 stripped_dark_oak_log; your chests hold 64 stripped_dark_oak_log, 64 stripped_dark_oak_log\. You may lend at most 64 stripped_dark_oak_log, 64 stripped_dark_oak_log\./u, "the chest ask line's wording");
  assert.match(fitted.text, /You lent "Ayla_the_builder" 64 stripped_dark_oak_log, 64 stripped_dark_oak_log from your chests, not yet taken/u, "the grant line's wording");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
  console.log(`chat worst with village, both chest lines and a need: ${fitted.estimated}/${room("chat")}, shrunk ${fitted.shrunk.join(", ") || "nothing"}`);
  // Task 18: an ask to put beside an open loan and an open put leave, the three chest lines at once.
  const put: ChatInput = { ...input, chest: { asked: { list: twoItems, held: [], rooms: 99 }, lentOpen: { list: twoItems }, putOpen: { list: twoItems } } };
  const putFitted = fitPrompt(system, chatParts(put, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(putFitted.text.includes(chestLines(speaker, put.chest)), "all three chest lines are whole");
  assert.match(putFitted.text, /asks to put 64 stripped_dark_oak_log, 64 stripped_dark_oak_log in your chest; 99 of your chests that you know have room\./u, "the put question's wording");
  assert.match(putFitted.text, /You let "Ayla_the_builder" put 64 stripped_dark_oak_log, 64 stripped_dark_oak_log in your chests, not yet there: that "stop" takes this back too\./u, "the put leave's wording");
  assert.ok(putFitted.text.includes(line) && putFitted.text.includes(facts), "the need and the village facts are whole");
  assert.ok(putFitted.estimated <= room("chat"), `${putFitted.estimated} tokens against ${room("chat")}`);
  console.log(`chat worst with village, a put ask, both open lines and a need: ${putFitted.estimated}/${room("chat")}`);
});

test("the worst chat prompt with my ask to a player and both things they lent me open fits the chat room, each line whole (spec 2026-12-23-collab-s2a-chests D10)", () => {
  const speaker = "Ayla_the_builder";
  const twoItems = [{ item: "stripped_dark_oak_log", count: 64 }, { item: "stripped_dark_oak_log", count: 64 }];
  const base = chatWorst();
  const input: ChatInput = { ...base, message: { ...base.message, username: speaker }, chest: { iAsked: { list: twoItems }, lentToMe: { list: twoItems }, putToMe: { list: twoItems } }, villagers: VILLAGE_FOUR };
  const asked = answersAsked(input);
  const system = chatSystemPrompt(input.persona, true, undefined, false, { villageOn: true, asked, villagers: VILLAGE_FOUR });
  const fitted = fitPrompt(system, chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(system.includes(answerInstructions(asked)) && system.includes(`"lent": null, "village": null, "say"`), "the reply field's line and key");
  assert.ok(fitted.text.includes(chestLines(speaker, input.chest)), "both chest lines are whole");
  assert.match(fitted.text, /You asked [^]* lends you /u, "my ask, then the open leaves");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
  console.log(`chat worst with a player's ask and leaves: ${fitted.estimated}/${room("chat")}`);
});

test("the worst opening with village facts, two relation lines and 16-character names fits the conversation budget with nothing shed (plan 2026-12-23-collab-s1-move-in Task 5e)", () => {
  const partners = ["Theo_the_builder", "Lena_the_builder"];
  const facts = villageFactsText(partners[0] ?? "", { home: "real", farms: 9, pens: 9 }, { home: "real", farms: 9, pens: 9 }, 99_999, "them");
  const estimates: number[] = [];
  // Both calls are measured: a shouted call adds its sentence, so the larger estimate is the worst case.
  for (const calling of [false, true]) {
    const input: OpeningInput = {
      persona: chatWorst().persona, kind: "social", calling, activity: "trading", lastFailed: { objective: "fetch iron_ingot", reason: "no iron in reach" },
      near: partners.map((username) => ({ username, distance: 3, lastTalk: { with: [username], topic: "the village", gist: filler(200), minutesAgo: 12 } })),
      lately: [filler(200, "a"), filler(200, "b"), filler(200, "c")],
      relations: partners.map((partner) => fullRelationLine(partner)),
      village: { facts },
    };
    const system = openingSystemPrompt(input.persona, { range: 64 }, true, true);
    const fitted = fitPrompt(system, [{ key: "request", maxLevel: 0, render: () => describeOpening(input, { range: 64 }) }], SHRINK_ORDER.conversation, PROMPT_BUDGET.conversation, 3.4);
    assert.ok(fitted.estimated <= PROMPT_BUDGET.conversation, `calling ${calling}: ${fitted.estimated} tokens against ${PROMPT_BUDGET.conversation}`);
    assert.deepEqual(fitted.shrunk, [], `calling ${calling}: nothing is shed`);
    assert.ok(fitted.text.includes(facts), `calling ${calling}: the village facts are whole`);
    estimates.push(fitted.estimated);
  }
  console.log(`opening worst with village facts and two relation lines: calling false/true ${estimates.join("/")} of ${PROMPT_BUDGET.conversation}, worst ${Math.max(...estimates)}`);
});

test("the worst own turn after a call, with the most lines a gist reads (gistLines) said so far at 200 characters each, fits the conversation budget with nothing shed (plan 2026-12-23-collab-s1-move-in Task 9e)", () => {
  const partner = "Theo_the_builder";
  // The controller keeps the talk's last `gistLines` lines (the most a gist reads, up to 200), so that many said lines is the most an own turn is given.
  const gistLines = testPersona().settings.conversation.gistLines;
  const said = Array.from({ length: gistLines }, (_, index) => ({ speaker: index % 2 === 0 ? "Ayla_the_builder" : partner, text: filler(200, `${index}`) }));
  const facts = villageFactsText(partner, { home: "real", farms: 9, pens: 9 }, { home: "real", farms: 9, pens: 9 }, 99_999, "them");
  const input: OpeningInput = {
    persona: chatWorst().persona, kind: "social", calling: false, called: true, activity: "trading", lastFailed: null,
    near: [{ username: partner, distance: 3, lastTalk: null }], lately: [], said, village: { facts },
  };
  const system = openingSystemPrompt(input.persona, { range: 64 }, true, true);
  const fitted = fitPrompt(system, [{ key: "request", maxLevel: 0, render: () => describeOpening(input, { range: 64 }) }], SHRINK_ORDER.conversation, PROMPT_BUDGET.conversation, 3.4);
  assert.ok(fitted.estimated <= PROMPT_BUDGET.conversation, `${fitted.estimated} tokens against ${PROMPT_BUDGET.conversation}`);
  assert.deepEqual(fitted.shrunk, [], "nothing is shed");
  assert.ok(fitted.text.includes("Said so far:"), "the lines said so far are whole in the request");
  console.log(`own turn worst, ${said.length} said lines at 200 characters after a call: ${fitted.estimated}/${PROMPT_BUDGET.conversation}`);
});

test("the worst answer of a fetch that is not run, the ask_help offer and the open need, reaches the next work prompt whole (16-character names, 21-character items)", () => {
  const names = ["Ayla_the_builder", "Theo_the_builder"];
  const wanted = [{ item: "stripped_dark_oak_log", count: 1_024 }, { item: "stripped_pale_oak_log", count: 1_024 }];
  const offered = offerText({ activity: "woodcutting", feeling: "dislikes", helpers: [{ name: names[0]!, feeling: "loves" }, { name: names[1]!, feeling: "likes" }], wanted });
  const need: Need = {
    id: "n1", poster: "Player4", items: wanted.map(({ item }) => ({ item, count: 64 })), activity: "woodcutting", to: names, bounds: { answerMs: 1, startMs: 1, quietMs: 1 },
    postedAt: 0, taker: names[0]!, takenAt: 0, startedAt: null, progressAt: null, high: 0, taken: wanted.map(({ item }) => ({ item, count: 32 })), received: [], holding: false, heldSince: null,
  };
  // Goods left on the ground in another dimension are the longest open-need answer.
  const lying: Need = { ...need, dueAtFeet: need.items, atFeetAt: { x: -30_000_000, y: -64, z: -30_000_000, dimension: "minecraft:the_nether" }, atFeetSince: 0 };
  for (const detail of [offered, openNeedText(need, 999 * 60_000, "overworld"), openNeedText(lying, 999 * 60_000, "overworld")]) {
    assert.match(detail, /^not started: .*stripped_dark_oak_log/u);
    const worst = workWorst();
    const input = { ...worst, steps: [...worst.steps, { step: "get_items 1024 stripped_dark_oak_log, 1024 stripped_pale_oak_log", outcome: "done" as const, detail, told: true as const }] };
    const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
    assert.ok(fitted.text.includes(detail), detail);
    assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  }
});

/** The worst chat input of a village: 16-character names, both chest lines and a need of two long items (spec S4 "Prompt cost"). */
function villageWorst(speaker: string): ChatInput {
  const twoItems = [{ item: "stripped_dark_oak_log", count: 64 }, { item: "stripped_dark_oak_log", count: 64 }];
  const base = chatWorst();
  return {
    ...base,
    message: { ...base.message, username: speaker },
    chest: { asked: { list: twoItems, held: twoItems, most: twoItems }, lentOpen: { list: twoItems } },
    need: { from: speaker, list: twoItems, work: "woodcutting", theirs: "dislikes", mine: "likes", held: 9 },
    villagers: VILLAGE_FOUR,
  };
}

/** `input` fitted as the chat tier sends it with the village field, and held to the chat room. */
function fitVillageChat(input: ChatInput): string {
  const system = chatSystemPrompt(input.persona, true, undefined, false, { villageOn: true, asked: answersAsked(input), villagers: input.villagers ?? [] });
  const fitted = fitPrompt(system, chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.ok(system.includes(answerInstructions(answersAsked(input))), "the worst chat carries the answer fields' line");
  assert.ok(system.includes(`${VILLAGE_FOUR.slice(0, -1).join(", ")} and ${VILLAGE_FOUR.at(-1)} live in your village and may ask for all of it.`), "the village member sentence is in the worst chat");
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
  console.log(`chat worst of a village vote: ${fitted.estimated}/${room("chat")}, shrunk ${fitted.shrunk.join(", ") || "nothing"}`);
  return fitted.text;
}

test("the worst chat prompt of a host asked to vote on a join, with both chest lines, a need and the enemy hint, fits the chat room with each of those lines and the village facts whole", () => {
  const speaker = "Ayla_the_builder";
  const facts = villageFactsText(speaker, { home: "temporary", farms: 9, pens: 9 }, { home: "temporary", farms: 9, pens: 9 }, 99_999, "them");
  const hint = acceptHint("enemy", speaker) ?? "";
  const vote = { id: "vote-1", kind: "join" as const, asker: speaker, candidate: speaker, size: 99, hint };
  const input: ChatInput = { ...villageWorst(speaker), village: { facts, offered: true, proposer: speaker, mover: "them", hint }, vote };
  const text = fitVillageChat(input);
  assert.ok(text.includes(voteBlock(vote)) && voteBlock(vote).endsWith(`\n${hint}`), "the vote line and its hint are whole");
  assert.ok(text.includes(facts), "the village facts are whole");
  assert.ok(text.includes(chestLines(speaker, input.chest)), "both chest lines are whole");
  assert.match(text, /You hold 9 such requests\. Say in "help": "yes" or "no"\./u);
});

test("the worst chat prompt of a proposer, with the size and refusal facts after its village facts, fits the chat room with the facts and both chest lines whole", () => {
  const speaker = "Ayla_the_builder";
  const facts = `${villageFactsText(speaker, { home: "temporary", farms: 9, pens: 9 }, { home: "temporary", farms: 9, pens: 9 }, 99_999, "them")} ${villageSizeFact(99)} ${refusedFact(speaker, 99, { yes: 99, no: 99 })}`;
  const input: ChatInput = { ...villageWorst(speaker), village: { facts, offered: false } };
  const text = fitVillageChat(input);
  assert.ok(text.includes(facts), "the facts are whole");
  assert.ok(text.includes(chestLines(speaker, input.chest)), "both chest lines are whole");
});

test("a chat with village state offers the village field, and the reply's decision comes back on the chat decision", async () => {
  const { chat, mind } = mindOver();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "ok", village: { action: "accept" } });
  const input = { ...chatP50(), village: { facts: "Living together with Ayla.", offered: true, proposer: "Dirk", mover: "me" as const } };
  const decision = await mind.chat(input, signal);
  assert.deepEqual(decision.village, { action: "accept" });
  assert.ok(chat.requests[0]?.[0]?.content.includes(villageInstructions()), "the system prompt carries the village instructions");
});

const VILLAGE_OFFER = { facts: "Living together with Dirk.", offered: true, proposer: "Dirk", mover: "me" as const };

/** The raw estimate of the chat prompt (no shrinking): what the village text adds is read from two of these. */
/** The worst village of the chat budget: four members of 16 characters each (the budget test has no larger village). */
const VILLAGE_FOUR: readonly string[] = ["Ayla_the_builder", "Dirk_the_farmers", "Mia_the_warden_1", "Tomas_the_scribe"];

function rawChat(input: ChatInput, tradeOn: boolean, villageOn: boolean): number {
  return fitPrompt(chatSystemPrompt(input.persona, true, undefined, false, { tradeOn, villageOn }), chatParts(input, true), [], Number.POSITIVE_INFINITY, 3.4).estimated;
}

// Spec D5 estimated +210; the measured bullet of plan 2026-12-23-collab-s1-move-in Task 5h and its example key made it 236, and the cut wording of Task 9j made it 239; the facts line of Task 9k (plan 2026-12-23-collab-s1-move-in Task 9k) makes it 237.
test("the village text adds at most 240 tokens to the longest chat prompt, with trade on or off (spec D5, plan Task 5h)", () => {
  const proposer = "Ayla_the_builder";
  const facts = villageFactsText(proposer, { home: "temporary", farms: 9, pens: 9 }, { home: "temporary", farms: 9, pens: 9 }, 99_999, "them");
  const village = { facts, offered: true, proposer, mover: "them" as const, hint: acceptHint("enemy", proposer) ?? "" };
  const relations = { block: relationsBlock([fullRelationLine("Speaker".padEnd(16, "x"))], []), tradeOn: true };
  for (const tradeOn of [false, true]) {
    const base: ChatInput = { ...chatWorst(), ...(tradeOn && { relations }) };
    const added = rawChat({ ...base, village }, tradeOn, true) - rawChat(base, tradeOn, false);
    assert.ok(added <= 240, `trade ${tradeOn ? "on" : "off"}: the village text adds ${added} tokens`);
  }
});

test("a village answer on a reply held as for someone else comes back on the held reading (the notHers return)", async () => {
  const { chat, mind } = mindOver();
  // The first reply names Player3 and the line calls Ayla by name: sent back (it answers no shown offer); the second names Player3 again, held as for them.
  chat.reply({ spoken_to: ["Player3"], say: "On it.", route: "act", request: "help with the fence", starts_now: true });
  chat.reply({ spoken_to: ["Player3"], say: "On it.", route: "act", request: "help with the fence", starts_now: true, village: { action: "accept" } });
  const decision = await mind.chat({ ...chatP50(), village: VILLAGE_OFFER }, signal);
  assert.deepEqual([decision.route, decision.to, decision.village], ["ignore", ["Player3"], { action: "accept" }]);
  assert.equal(chat.requests.length, 2);
});

test("a village answer on a reply held to its type comes back on the held type (the typeHold.type return)", async () => {
  const { chat, mind } = mindOver();
  const complaint = { spoken_to: ["Ayla"], type: "complaint", say: "On it.", route: "act", request: "level 5 blocks around Steve", starts_now: true };
  chat.reply(complaint, { ...complaint, type: "request", village: { action: "refuse" } });
  const message = { username: "Steve", channel: "chat" as const, message: "Ayla, you're destroying someone else's house here", addressed: true };
  const decision = await mind.chat({ ...chatP50(), message, village: VILLAGE_OFFER }, signal);
  assert.deepEqual([decision.route, decision.type, decision.village], ["talk", "complaint", { action: "refuse" }]);
  assert.equal(chat.requests.length, 2);
});

test("an accept on an act the type check lets through is applied with its route (the last return)", async () => {
  const { chat, mind } = mindOver();
  chat.reply({ spoken_to: ["Ayla"], type: "request", say: "On it.", route: "act", request: "collect 3 dirt", starts_now: true, village: { action: "accept" } });
  const decision = await mind.chat({ ...chatP50(), village: VILLAGE_OFFER }, signal);
  assert.deepEqual([decision.route, decision.request, decision.village], ["act", "collect 3 dirt", { action: "accept" }]);
  assert.equal(chat.requests.length, 1);
});

test("a village answer on a line to everyone that is not hers comes back (the left-alone return)", async () => {
  const { chat, mind } = mindOver();
  chat.reply({ spoken_to: ["everyone"], route: "talk", say: "yes", village: { action: "accept" } });
  const decision = await mind.chat({ ...chatP50(), history: [], message: { username: "Dirk", channel: "chat", message: "so what do you say?", addressed: false }, village: VILLAGE_OFFER }, signal);
  assert.deepEqual([decision.route, decision.village], ["ignore", { action: "accept" }]);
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
    { tier: "chat" as const, system: chatSystemPrompt(chatInput.persona, true, undefined, false, { villagers: VILLAGE_FOUR }), parts: chatParts(chatInput, true) },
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
// The raises of the collaboration track, then main's; each measured its own tree.
// A pending village move at its longest (plan 2026-12-23-collab-s1-move-in Task 6: a 16-character partner, ROOM_PLACES places)
// adds the end of the `build` line, which is never shed: the edge moved up 32 tokens, from 10406 to 10438 (a scan in steps of
// 1 from 9000 to 11500, 2026-12-24); the budget rose 10411 -> 10438. Its room line is shed before the facts line.
// The longest wall list of a member (plan 2026-12-23-collab-s5-walls Task 16: four stretches, each held by a 16-character
// name that loves building, in the work input) adds 151 tokens to the edge, from 10438 to 10589 (a scan in steps of 1 from
// 10400 to 10700, 2026-12-25: every budget from 10589 keeps the facts line); the budget rose 10438 -> 10589.
// Its true worst (four gates at five-digit coordinates and a fifth run, each holder another 16-character member who dislikes
// building) moves the edge to 10604 (a scan in steps of 1 from 10400 to 10900, 2026-12-25: every budget from 10604 keeps
// the facts line); the budget rose 10589 -> 10604.
// Each entry of that list now says what it takes and whether the bot carries it (plan 2026-12-23-collab-s5-walls Task 18b:
// "takes 1 fence gate, nothing to fetch" for "needs 1"), which moves the edge to 10638 (a scan in steps of 1 from 10550 to
// 10850, 2026-12-25); the budget rose 10604 -> 10638. A short count then names its block, so the worst is four short
// stretches of the longest block name: the edge moves to 10667 (a scan in steps of 1 from 10600 to 10900, 2026-12-25);
// the budget rose 10638 -> 10667.
// The list now opens with which step builds this wall and writes that step whole once per kind (plan 2026-12-23-collab-s5-walls
// Task 18c; a step on every entry moves the edge to 10780): the edge moves to 10728 (a scan in steps of 1 from 10500,
// 2026-12-25); the budget rose 10667 -> 10728.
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
// The collaboration track, from main's 10538 above:
// Both sides joined (2026-12-26, plan 2026-12-25-collab-after-trust Task 1): the edge is 10860 (a scan in steps of 1 from 9000 to 12000).
// The move's build usage clause is 6 characters shorter ("Your own house beside <partner>", 98 -> 92 characters, plan 2026-12-23-collab-s1-move-in-ref 9o, 2026-12-26): the edge moves down 1 token, to 10859 (a scan in steps of 1 from 9000 to 10860, 2026-12-26).
// The second join of origin/main into the collaboration track (2026-12-26): main's 166 tokens (10538 -> 10704 above) on the track's 10859: the edge is 11025 (a scan in steps of 1 from 9000 to 13000: red up to 11024, green from 11025).
// The farm line's words on a member's harvest (plan 2026-12-27-collab-live-finds Task 3, 57 characters): the edge is 11042.
// The build line's "near you" (its Task 5, 7 characters shorter): the edge is 11040; the budget stays.
// Main's track (level 7), from the 10704 above:
// The shorter `explore` usage line (level 7, "it stops at wide water") moved the edge down 7 tokens, from 10704 to 10697, and
// the shorter "steps so far" rule (plan 2026-12-26-l7-talk-cost Task 3) 37 more, to 10660 (a scan in steps of 1 from 10000
// to 11000, 2026-12-26: red up to 10659, green from 10660); the budget is unchanged.
// The shorter `wait` usage line (plan 2026-12-26-l7-find-words Task 2) moved the edge down 4 tokens, from 10660 to 10656 (checked at both sides, 10655 red and 10656 green, 2026-12-26).
// The shorter build line and the steps header's count (plan 2026-12-26-l7-body-tools Task 5) together moved it down 3 more, to 10653 (a scan in steps of 1 from 10000 to 11000 on the merged base, 2026-12-26: red up to 10652, green from 10653).
// The shorter get_items usage line (plan 2026-12-26-l7-find-words Task 5: "such blocks" for "some", "and gathers there" cut) moved it down 3 more, to 10650 (a scan in steps of 1 from 10600 to 10720, 2026-12-26: red up to 10649, green from 10650).
// The shorter `sleep` usage line with its "home" option (plan 2026-12-26-l7-homes Task 3) moved it down 8 more, to 10642 (a scan in steps of 1 from 10000 on the merged base, 2026-12-27: red up to 10641, green from 10642).
// The older `wait` and `sleep` usage lines back (both trials missed, 2026-12-27) moved it up 12, to 10654 (a scan in steps of 1 from 10000 to 11000: red up to 10653, green from 10654).
// The get_items usage line's "or animals" and "knowing none" wording (plan 2026-12-27-fix-meat-hunts Task 2) moved it down 1, to 10653 (a scan in steps of 1 from 10000 to 11000, 2026-12-27: red up to 10652, green from 10653).
// The area labels printed quoted and cut, and the owners bare or quoted (plan 2026-12-27-fix-steering-text Task 2a) moved it up 2, to 10655 (a scan in steps of 1 from 10000 to 11000, 2026-12-27: red up to 10654, green from 10655).
// The third join of origin/main (level 7) into the collaboration track (2026-12-31): main's 49 tokens less (10704 -> 10655) on the track's
// 11040: the edge is 10990 (a scan in steps of 1 from 10000 to 13000: red up to 10989, green from 10990); the budget stays.
// The dig_shelter usage line's new step-2 text (plan 2027-01-01-interview-haiku-texts Task 1: "unless night is under 0.4 min
// away or here; ... add \"home\":true to shut yourself in there") moved the edge up 28 tokens, from 10990 to 11018 (a scan in
// steps of 1 from 10900 to 11300, 2027-01-01); the budget stays 11042, which keeps the facts line.
// The farm line's new clause (Task 8, 49 characters) moved the edge up 15, from 11018 to 11033 (a scan in steps of 1 from 11018 to 11039, 2027-01-02:
// red at 11032, green at 11033); the work budget rises to 11057 (from 11042).
const DEATH_TRIP_FACTS_EDGE = 11033;

/** The village parts of the longest work call: an agreed move's room line with every place, and the longest wall list. */
function moveAndWallWorst() {
  const partner = "Abcdefghijklmnop";
  const first = JSON.stringify({ skill: "build", own: true, beside: `${partner}'s farm 10`, side: "north-east" });
  const lead = `room for your house, your own home beside "${partner}" as you agreed (one "build" step from here walks there itself: ${first}; "template" picks another of your houses; or take "beside" and "side" from another of these places)`;
  const room = `${lead}: ${Array.from({ length: ROOM_PLACES }, () => `north-east of ${partner}'s farm 10`).join(", ")}`;
  return { villageMove: { partner, room }, wall: longestWallList() };
}

test("the death-trip facts line is whole from its edge at the work budget and shed one token under the edge", () => {
  assert.equal(PROMPT_BUDGET.work, 11057);
  const worst = workWorst();
  const persona = { ...worst.persona, preferences: testPersona({ preferences: preferencesWorst }).preferences };
  const input = { ...worst, persona, situation: situationWorst(), ...moveAndWallWorst() };
  const system = workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), villageMove: input.villageMove });
  const fitAt = (tokens: number): string => fitPrompt(system, workParts(withVillageRooms(input)), SHRINK_ORDER.work, tokens, 3.4).text;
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
// The older `wait` and `sleep` usage lines back (both trials missed, 2026-12-27) moved it up 13, to 10678 (a scan in steps of 1 from 10000 to 11000: red up to 10677, green from 10678).
// The get_items usage line's "or animals" and "knowing none" wording (plan 2026-12-27-fix-meat-hunts Task 2) moved it down 1, to 10677 (a scan in steps of 1 from 10000 to 11000, 2026-12-27: red up to 10676, green from 10677).
// The area labels printed quoted and cut, and the owners bare or quoted (plan 2026-12-27-fix-steering-text Task 2a) moved it up 1, to 10678 (a scan in steps of 1 from 10000 to 11000, 2026-12-27: red up to 10677, green from 10678).
// Joined with the collaboration track's village parts (`moveAndWallWorst`, 2026-12-31): 11014 (a scan in steps of 1 from 10000 to 13000: red up to 11013, green from 11014).
// The dig_shelter usage line's new step-2 text (plan 2027-01-01-interview-haiku-texts Task 1) moved the asked-again edge up 28 tokens,
// from 11014 to 11042 (a scan in steps of 1 from 10900 to 11300, 2027-01-01: the tried form whole from 11005; the asked-again
// form shrinks its trip deaths at 11041 and keeps them at 11042); the budget stays 11042.
// The farm line's new clause (plan 2027-01-01-interview-haiku-texts Task 8, 49 characters) moved the asked-again edge up 15 tokens, from 11042 to 11057
// (the test's shed check at 11056 and keep check at 11057, 2027-01-02); the work budget rises to 11057 (from 11042).
const ASKED_AGAIN_WHOLE_EDGE = 11057;
const TRIP_DEATHS_LEFT_OUT = "situation-event: trip deaths left out of Not listed";
test("the respawn with the go-back trip hidden as tried, and its asked-again form, keep the whole facts line at the work budget", () => {
  const worst = workWorst();
  const persona = { ...worst.persona, preferences: testPersona({ preferences: preferencesWorst }).preferences };
  for (const situation of [situationTriedWorst(), askedAgainTriedWorst()]) {
    // With the village parts the budget is measured with (`moveAndWallWorst`): without them the asked-again form fits whole.
    const input = { ...worst, persona, situation, ...moveAndWallWorst() };
    const system = workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, true, hasAnimalUses(input), { ...offeredLines(input), villageMove: input.villageMove });
    const parts = workParts(withVillageRooms(input));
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

const WALL_USAGE ='Wall: {"skill":"wall","stretch":"<id>","block":"<block id>"} builds or mends one stretch; a gate takes "gate".';
const WALL_TAKE_DOWN_USAGE = '{"skill":"wall","stretch":"<old id>","take_down":true} takes an old stretch down.';

test("a member with stretches to build is offered wall: its usage in the skills and its stretch list (the caller's text) in the work facts; with none the prompts are today's (plan 2026-12-23-collab-s5-walls Task 16)", async () => {
  const base = { ...workP50(), room: undefined };
  const list = "gate west 5 long takes 1 fence gate; north 18 long takes 18 blocks, nothing to fetch, Ayla is building it, Ayla loves building";
  const [plain, offered, due] = await workTexts({ ...base, wall: undefined }, { ...base, wall: list }, { ...base, wall: list, wallTakeDown: true });
  assert.ok(due?.system.includes(`- ${WALL_USAGE} ${WALL_TAKE_DOWN_USAGE}\n`), "an old stretch due: the take-down form too");
  assert.equal(due?.system.replace(` ${WALL_TAKE_DOWN_USAGE}`, ""), offered?.system, "the form is the only change");
  assert.ok(!plain?.system.includes("Wall: "), "no wall: no usage line");
  assert.doesNotMatch(plain?.user ?? "", /- Wall: /u);
  assert.ok(offered?.system.includes(`- ${WALL_USAGE}\n`), "a member with stretches: the usage line is offered");
  assert.equal(offered?.system.replace(`- ${WALL_USAGE}\n`, ""), plain?.system, "the usage line is the only change in the system prompt");
  assert.ok(offered?.user.includes(`- Wall: ${list}.`), offered?.user);
});

/** The longest chest lines of 4 other bots, as the board and the grant rows give them: what each lends, and its second ask answered too late. */
async function workChestLinesWorst(): Promise<ChestWorkLines> {
  const owners = ["A", "B", "C", "D"].map((letter) => letter.repeat(16));
  const items = [{ item: "a".repeat(21), count: 64 }, { item: "b".repeat(21), count: 64 }];
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of [...owners, "Theo"]) board.join(name);
  const runtime = new FakeRuntime();
  runtime.chestGrantRows = items.map(({ item, count }) => [item, count, "2999-01-01T00:00:00.000Z"] as const);
  const time = { at: 1_000_000 };
  const chests = new ChestAsks({ self: "Theo", board, runtime, grantMinutes: 10, now: () => time.at, isOnline: () => true, score: async () => {}, log: () => {} });
  const ask = (owner: string) => {
    board.post({ owner, asker: "Theo", items, say: "Please?", postedAt: time.at, dimension: "overworld" });
    chests.heard(board.ask(owner, "Theo"));
  };
  for (const owner of owners) {
    ask(owner);
    board.answer(owner, "Theo", { lend: "yes", places: [] }, time.at);
    ask(owner);
  }
  time.at += 2 * 60_000;
  for (const owner of owners) board.answer(owner, "Theo", { lend: "yes", places: [] }, time.at);
  return (await chests.lines(undefined));
}

test("the longest chest lines of 4 other bots keep the work prompt within its room (plan 2026-12-23-collab-s2a-chests Task 12b)", async () => {
  const chestLines = await workChestLinesWorst();
  assert.equal(chestLines.states.length, 8, "a lent line and an ended ask for each of the 4");
  const input = { ...workWorst(), situation: undefined, chestLines };
  const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input)), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  assert.ok(fitted.text.includes(`- ${chestLines.states[0]}.`), "the first chest line is kept");
  const longest = Math.max(...chestLines.states.map((line) => line.length));
  console.log(`work worst with the chest lines of 4 bots: ${fitted.estimated}/${room("work")}; the longest line ${longest} characters`);
});

// Plan 2026-12-29-ask-on-order Task 1: with loans open there is no offer of goods, so an order's call adds who can be asked.
test("an order's worst work call with the lines of 4 other bots and the line of who can be asked keeps within its room, that line and ask_chest kept", async () => {
  const askable = askableText(["W".repeat(16), "X".repeat(16), "Y".repeat(16)]);
  const input = { ...workWorst(), situation: undefined, chestLines: { ...await workChestLinesWorst(), askable } };
  assert.notEqual(input.objective.requester, null, "an order");
  const system = workSystemPrompt(input.persona, true, input.hasHome === true, true, hasAnimalUses(input), offeredLines(input));
  const fitted = fitPrompt(system, workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
  assert.ok(fitted.text.includes(`- ${askable}.`), "the line of who can be asked is kept");
  assert.ok(system.includes('"skill":"ask_chest"'), "the step it names is offered");
  console.log(`work worst with the line of who can be asked: ${fitted.estimated}/${room("work")}`);
});

/** The longest line of goods to ask back: three chests named, each with two long kinds, and more counted. */
const LEFT_WORST = `you put ${Array.from({ length: 3 }, () => `2304 ${"a".repeat(21)} and 2304 ${"b".repeat(21)} in "${"W".repeat(16)}"'s chest at -29999999 319 -29999999`).join(", ")} and 99 more on their yes: ask_chest asks for them back`;

/** The longest chest lines that carry an offer: it is made with no ask waiting and no loan open (spec D6), so beside it stand only asks that ended, one of each of 4 bots. */
async function workChestOfferWorst(): Promise<ChestWorkLines> {
  const owners = ["A", "B", "C", "D"].map((letter) => letter.repeat(16));
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of [...owners, "Theo"]) board.join(name);
  const time = { at: 1_000_000 };
  const chests = new ChestAsks({ self: "Theo", board, runtime: new FakeRuntime(), grantMinutes: 10, now: () => time.at, isOnline: () => true, score: async () => {}, log: () => {} });
  for (const owner of owners) {
    board.post({ owner, asker: "Theo", items: [{ item: "a".repeat(21), count: 64 }, { item: "b".repeat(21), count: 64 }], say: "Please?", postedAt: time.at, dimension: "overworld" });
    chests.heard(board.ask(owner, "Theo"));
  }
  time.at += 2 * 60_000;
  for (const owner of owners) board.answer(owner, "Theo", { lend: "yes", places: [] }, time.at);
  const lacked = ["chiseled_stone_bricks", "chiseled_deepslate", "chiseled_quartz_block", "chiseled_sandstone"];
  const lines = await chests.lines({ owner: "W".repeat(16), lacked, ended: { minutesAgo: 9, state: "unread" } });
  assert.equal(lines.states.length, 4, "an ended ask of each of the 4");
  return lines;
}

// The worst danger clause is the death with two hostile groups, 79 characters (about 23 tokens at 3.4 characters a token),
// above the spec's 12-18 tokens a clause: measured 2026-12-28. The six worst clauses come to 326 characters, 96 tokens.
// Prompt wiring (plan 2026-12-28-fix-hide-danger-recover Tasks 7a and 7b) counts these clauses before the work budget moves.
test("the six worst danger clauses fit 108 tokens in all, the longest one 79 characters, at 3.4 characters a token (plan 2026-12-28-fix-hide-danger-recover Task 6)", () => {
  const nowMs = Date.parse("2026-12-28T18:00:00.000Z");
  const at = (minutesAgo: number): string => new Date(nowMs - minutesAgo * 60_000).toISOString();
  const place = { x: 0, z: 0 };
  const hurt = (threats: { name: string; count: number }[]): Danger => ({ dimension: null, position: { x: 0, y: 64, z: 0 }, at: at(9999), died: false, reach: 16, threats });
  const death = (threats: { name: string; count: number }[]): Danger => ({ dimension: "minecraft:overworld", position: { x: 0, y: 64, z: 0 }, at: at(9999), died: true, reach: 16, threats });
  // The longest names the game gives a hostile, with the largest count a clause shows, in each of the six forms.
  const worst: Danger[][] = [
    [hurt([{ name: "wither skeleton", count: 1 }])],
    [hurt([{ name: "wither skeleton", count: 9 }])],
    [hurt([{ name: "wither skeleton", count: 9 }, { name: "zombified piglin", count: 9 }])],
    [death([])],
    [death([{ name: "wither skeleton", count: 99 }])],
    [death([{ name: "wither skeleton", count: 99 }, { name: "zombified piglin", count: 99 }])],
  ];
  const clauses = worst.map((dangers) => dangerClause(dangers, place, "overworld", nowMs));
  for (const clause of clauses) assert.ok(clause.length <= 79, `${clause.length} characters: ${clause}`);
  const tokens = clauses.reduce((sum, clause) => sum + clause.length / 3.4, 0);
  assert.ok(tokens <= 108, `${tokens.toFixed(1)} tokens: ${clauses.join(" | ")}`);
});
