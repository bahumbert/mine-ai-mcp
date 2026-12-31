// A farm or pen step the code knows will not do what a player expects goes back once with the facts, before it runs (plan 2026-12-22-one-farm-per-order a2 Task a2-3).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import type { ModelCall } from "../brain-log.ts";
import { LlmMind } from "../llm-mind.ts";
import type { KnownFarm, KnownPen } from "../memory.ts";
import type { HomeRecord, WorkInput } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { forgetFarmNotice, plotStepNotice } from "./plot-step-notice.ts";

const DOOR = { x: 0, y: 64, z: 0 };
/** The land's first farm plot ("farm" alone, "farm 1" with a second) and farm 2. */
const A = { x: 17, y: 63, z: 0 };
const B = { x: -17, y: 63, z: 0 };
/** A pen plot north of the door, of the bot's own area. */
const PEN = { x: 0, y: 64, z: 14 };

const note = (centre: Position, extra: Partial<KnownFarm> = {}): KnownFarm =>
  ({ crop: "wheat_seeds", size: 3, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 }, ...extra });

const pen = (extra: Partial<KnownPen> = {}): KnownPen => ({
  state: "ready", box: { min: { x: -3, y: 63, z: 14 }, max: { x: 3, y: 65, z: 20 } }, gate: { x: 0, y: 64, z: 14 }, gates: 2,
  facing: "north", size: 5, dimension: "overworld", madeAt: "t0", homeDoor: DOOR, ...extra,
});

interface Scene {
  readonly plots?: readonly Position[];
  readonly farms?: readonly KnownFarm[] | undefined;
  readonly pens?: readonly KnownPen[];
  /** The bot's feet, x and z. */
  readonly at?: readonly [number, number];
  /** The home the bot has: by default the one at its door; null: none. */
  readonly home?: HomeRecord | null;
  /** Pen plots of the bot's own areas, at these centres (none by default). */
  readonly penPlots?: readonly Position[];
}

const HOME: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: 0 }, max: { x: 3, y: 68, z: 6 }, house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} } };

/** A work turn of a bot with a home plot at its door and a farm plot on each of `plots`, standing at `at`. */
function turn(scene: Scene = {}): WorkInput {
  const { plots = [A], pens, at = [0, 0], home = HOME, penPlots = [] } = scene;
  // "farms: undefined" is a scene with no farm notes given.
  const farms = "farms" in scene ? scene.farms : [note(A)];
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: DOOR, farms: plots, pens: penPlots, owner: "Ayla" });
  return {
    persona: testPersona(), objective: { text: "make a wheat farm", requester: "Steve", purpose: null },
    snapshot: { ...runtime.snapshot, position: { x: at[0], y: 64, z: at[1] } },
    places: [], areas: runtime.areas, steps: [], paused: [], home,
    ...(farms !== undefined && { farms }), ...(pens !== undefined && { pens }),
  };
}

const farm = (place: Record<string, unknown> = {}): Step => stepSchema.parse({ skill: "farm", crop: "wheat_seeds", ...place });
const penStep = (place: Record<string, unknown> = {}): Step => stepSchema.parse({ skill: "pen", do: "build", size: 5, ...place });

const reasonOf = (step: Step, scene?: Scene): string | null => plotStepNotice(step, turn(scene))?.reason ?? null;
/** The send-back of a step, as its id and words. */
const told = (step: Step, input: WorkInput) => {
  const notice = plotStepNotice(step, input);
  return notice === null ? null : { reason: notice.reason, text: notice.message };
};

test("a step that asks for a new farm while farm plots are held is told so, with each farm, its distance, the step that tends the nearest and the two ways on", () => {
  assert.deepEqual(told(farm(), turn({ plots: [A, B], farms: [note(A), note(B, { crop: "carrot" })], at: [6, 0] })), {
    reason: "farm-new",
    text: 'this farm step asks for a new farm, not one you have: farm 1 (wheat_seeds, 11 blocks away), farm 2 (carrot, 23 blocks away). To tend one, send {"skill":"farm","beside":"farm 1"} with no "side"; if your objective is already met, answer done; for a new farm, send the same step again',
  });
});

test("the step offered tends a noted farm, though a plot with no note is nearer; with no farm noted, the step that takes the plot up carries a crop", () => {
  const text = plotStepNotice(farm({ side: "west" }), turn({ plots: [A, B], farms: [note(A)], at: [-6, 0] }))?.message;
  assert.match(text ?? "", /farm 1 \(wheat_seeds, 23 blocks away\), farm 2 \(11 blocks away\)\. To tend one, send \{"skill":"farm","beside":"farm 1"\} with no "side"/u);
  const unnoted = plotStepNotice(farm({ side: "west" }), turn({ plots: [A, B], farms: [], at: [-6, 0] }))?.message;
  assert.match(unnoted ?? "", /To tend one, send \{"skill":"farm","crop":"wheat_seeds","beside":"farm 2"\} with no "side"/u);
  // Four farms noted and a fifth plot with no note, the nearest: tending it would be refused, so a noted one is named.
  const plots = [A, B, { x: 0, y: 63, z: 17 }, { x: 0, y: 63, z: -17 }, { x: 34, y: 63, z: 0 }];
  const five = plotStepNotice(farm({ side: "west" }), turn({ plots, farms: plots.slice(0, 4).map((centre) => note(centre)), at: [30, 0] }))?.message;
  assert.match(five ?? "", /To tend one, send \{"skill":"farm","beside":"farm 1"\}/u);
});

test("a side, a farm's name with a side, and a plot of another kind as \"beside\" ask for a new farm", () => {
  for (const place of [{ side: "west" }, { beside: "farm", side: "west" }, { beside: "home" }, { beside: "home", side: "west" }]) {
    assert.equal(reasonOf(farm(place)), "farm-new", JSON.stringify(place));
  }
});

test("a \"beside\" in the room line's words is read as the side or place it names: a bare side or a place of the land asks for a new farm, never an unknown name", () => {
  for (const place of [{ beside: "west" }, { beside: "north of your home" }, { beside: "north of your farm" }]) {
    assert.equal(reasonOf(farm(place)), "farm-new", JSON.stringify(place));
  }
});

test("a step that tends a farm, or takes a plot up, is left alone", () => {
  // A farm within 8 blocks (FARM_RANGE) of the bot: a bare step tends it. One block farther is a new farm.
  assert.equal(reasonOf(farm(), { at: [A.x - 8, 0] }), null);
  assert.equal(reasonOf(farm(), { at: [A.x - 9, 0] }), "farm-new");
  // A farm plot with no note is taken up by a bare step, never a new farm.
  assert.equal(reasonOf(farm(), { plots: [A, B] }), null);
  for (const place of [{ beside: "farm" }, { beside: "farm 1" }, { beside: "17 63 0" }, { beside: "17 0", side: "west" }]) {
    assert.equal(reasonOf(farm(place)), null, JSON.stringify(place));
  }
  assert.equal(reasonOf(farm({ beside: "farm 2" }), { plots: [A, B] }), null, "an unnoted plot named is taken up");
  // A position in a noted farm with no plot names that farm.
  assert.equal(reasonOf(farm({ beside: "500 63 500" }), { farms: [note(A), note({ x: 500, y: 63, z: 500 })] }), null);
});

test("no new-farm notice with no crop, no farm plot, no farm notes given, or where the new farm is refused anyway", () => {
  assert.equal(reasonOf(stepSchema.parse({ skill: "farm", side: "west" })), null);
  assert.equal(reasonOf(farm(), { plots: [], farms: [] }), null);
  assert.equal(reasonOf(farm(), { farms: undefined }), null);
  // A farm plot of another dimension is no land here.
  const input = turn();
  assert.equal(plotStepNotice(farm(), { ...input, snapshot: { ...input.snapshot, dimension: "minecraft:the_nether" } }), null);
  // 48 blocks (HOME_LIGHT_RANGE) from the nearest plot is in reach; 49 is out: the farm step refuses that itself.
  assert.equal(reasonOf(farm(), { at: [A.x + 6 + 48, 0] }), "farm-new");
  assert.equal(reasonOf(farm(), { at: [A.x + 6 + 49, 0] }), null);
});

test("with four farms kept on the land, a new one asked is told no fifth is made, with the farms and the step that tends the nearest, and no way to send it for a new one", () => {
  const plots = [A, B, { x: 0, y: 63, z: 17 }, { x: 0, y: 63, z: -17 }];
  const farms = plots.map((centre) => note(centre));
  assert.deepEqual(told(farm({ side: "west" }), turn({ plots, farms, at: [6, 0] })), {
    reason: "farm-new",
    text: 'this farm step asks for a new farm and you keep 4, the most: no fifth is made while all 4 stand: farm 1 (wheat_seeds, 11 blocks away), farm 2 (wheat_seeds, 23 blocks away), farm 3 (wheat_seeds, 18 blocks away), farm 4 (wheat_seeds, 18 blocks away). To tend one, send {"skill":"farm","beside":"farm 1"} with no "side"; if your objective is already met, answer done',
  });
  // Three kept: a fourth is made, so the step may be sent again.
  assert.match(plotStepNotice(farm({ side: "west" }), turn({ plots: plots.slice(1), farms: farms.slice(1) }))?.message ?? "", /answer done; for a new farm, send the same step again$/u);
  // A tend at the limit is left alone.
  assert.equal(reasonOf(farm({ beside: "farm 2" }), { plots, farms }), null);
});

const BARE = '{"skill":"farm","crop":"wheat_seeds"}';
const NEW_PLACE = 'For a new farm, send "beside" and "side" of a place of the room line';

test("a \"beside\" that names nothing on the land is told the names that exist, what the bare step does from here and how a new farm is asked", () => {
  const head = (has: string) => `"this plot" names nothing on your land, which has: ${has}. From here, a bare ${BARE}, with no "beside" and no "side",`;
  // A farm within FARM_RANGE: the bare step tends it, and it is the only one.
  assert.deepEqual(told(farm({ beside: "this plot" }), turn({ at: [12, 0] })), {
    reason: "beside-unknown",
    text: `${head("home, farm (wheat_seeds, 5 blocks away)")} tends farm. ${NEW_PLACE}`,
  });
  // No farm in reach: a new one is asked; the farm farther off is tended by its name.
  assert.equal(plotStepNotice(farm({ beside: "this plot" }), turn({ at: [6, 0] }))?.message,
    `${head("home, farm (wheat_seeds, 11 blocks away)")} asks for a new farm. ${NEW_PLACE}; another farm is tended by its name as "beside"`);
  // A farm plot with no note and no farm in reach: the bare step takes it up.
  assert.equal(plotStepNotice(farm({ beside: "this plot" }), turn({ plots: [A, B], at: [6, 0] }))?.message,
    `${head("home, farm 1 (wheat_seeds, 11 blocks away), farm 2 (23 blocks away)")} takes up farm 2. ${NEW_PLACE}; another farm is tended by its name as "beside"`);
  for (const place of [{ beside: "#4 farm wheat_seeds" }, { beside: "farm 2" }, { beside: "500 500" }, { beside: "500 63 500", side: "west" }]) {
    assert.equal(reasonOf(farm(place)), "beside-unknown", JSON.stringify(place));
  }
  const first = plotStepNotice(stepSchema.parse({ skill: "farm", beside: "this plot" }), turn({ plots: [], farms: undefined }))?.message;
  // No farm kept and no farm plot: the first farm's words, the step finds the place itself (plan 2026-12-27-fix-building-places Task 5).
  assert.equal(first, `"this plot" names nothing on your land, which has: home. You have no farm yet: send {"skill":"farm","crop":"<item to plant>"} alone, with no "beside" and no "side"; the step finds the place, walks there and levels it`);
  // A model's own quotes stay inside one escaped quote: they cannot end ours.
  const copied = plotStepNotice(stepSchema.parse({ skill: "farm", beside: '#1 "a" b' }), turn({ plots: [], farms: undefined }))?.message ?? "";
  assert.ok(copied.startsWith(`"#1 \\"a\\" b" names nothing on your land, which has: home. `), copied);
});

test("a \"beside\" that names nothing is cut at 96 characters, the closing quote after the 96th", () => {
  // The schema caps beside at 96 (placeName), so a 97-character step is built past it on purpose.
  const over = { ...stepSchema.parse({ skill: "farm", beside: "x" }), beside: "a".repeat(97) };
  const long = plotStepNotice(over, turn({ plots: [], farms: undefined }))?.message ?? "";
  assert.ok(long.startsWith(`"${"a".repeat(96)}" names nothing on your land`), long);
});

test("with four farms kept, a \"beside\" that names nothing is told no fifth is made instead of how a new one is asked", () => {
  const plots = [A, B, { x: 0, y: 63, z: 17 }, { x: 0, y: 63, z: -17 }];
  const text = plotStepNotice(farm({ beside: "this plot" }), turn({ plots, farms: plots.map((centre) => note(centre)), at: [12, 0] }))?.message;
  assert.equal(text?.split("tends farm 1. ")[1], 'You keep 4, the most: no fifth is made while all 4 stand; another farm is tended by its name as "beside"');
  // Out of reach of the land the farm step refuses for that itself.
  assert.equal(reasonOf(farm({ beside: "this plot" }), { at: [A.x + 6 + 49, 0] }), null);
});

test("a notice's key names the plots by their centres, not their region ids: the same plots registered in another order give the same key", () => {
  const step = farm({ side: "west" });
  const notices = [[A, B], [B, A]].map((plots) => plotStepNotice(step, turn({ plots, farms: [note(A), note(B)] })));
  assert.notEqual(notices[0] ?? null, null, "the new farm asked while two are held is told");
  assert.equal(notices[0]?.key, notices[1]?.key);
});

const reply = (step: unknown) => ({ thought: "", step });
const NEW_FARM = { skill: "farm", crop: "wheat_seeds", side: "west" };

test("the step goes back once: the same step sent again stands, in that call and in the objective's later calls", async () => {
  const { action, chat, planner } = scriptedMind();
  const calls: ModelCall[] = [];
  const mind = new LlmMind({ chat, action, planner }, (call) => calls.push(call));
  const signal = new AbortController().signal;
  const input = { ...turn(), sentBackSteps: new Set<string>() };
  action.reply(reply(NEW_FARM), reply(NEW_FARM));
  const decision = await mind.next(input, signal);
  assert.deepEqual(decision.kind === "step" ? decision.step : null, NEW_FARM);
  assert.equal(action.requests.length, 2);
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /^That was not valid \(this farm step asks for a new farm, not one you have: .*send the same step again\)\./u);
  assert.deepEqual(calls[0]?.rounds, { repairs: 0, sendBacks: 1, reasons: ["farm-new"] });
  action.reply(reply(NEW_FARM));
  assert.equal((await mind.next(input, signal)).kind, "step");
  assert.equal(action.requests.length, 3);
});

const sideFarm = (side: string): Record<string, unknown> => ({ skill: "farm", crop: "wheat_seeds", beside: "home", side });

test("a new farm asked while a farm is held is sent back once: the next side named runs, not a fresh send-back", async () => {
  const { action, chat, planner } = scriptedMind();
  const mind = new LlmMind({ chat, action, planner });
  const signal = new AbortController().signal;
  const input = { ...turn({ at: [6, 0] }), sentBackSteps: new Set<string>() };
  action.reply(reply(sideFarm("north")), reply(sideFarm("north-east")), reply(sideFarm("east")), reply(sideFarm("south-east")));
  const decision = await mind.next(input, signal);
  assert.deepEqual(decision.kind === "step" ? decision.step : null, stepSchema.parse(sideFarm("north-east")));
  assert.equal(action.requests.length, 2);
});

test("a new farm asked again after a farm is made is sent back once more; the same place sent again then runs", async () => {
  const { action, chat, planner } = scriptedMind();
  const mind = new LlmMind({ chat, action, planner });
  const signal = new AbortController().signal;
  const first = { ...turn(), sentBackSteps: new Set<string>() };
  action.reply(reply(NEW_FARM), reply(NEW_FARM));
  await mind.next(first, signal);
  assert.equal(action.requests.length, 2);
  // A farm made in between: the land holds two, the objective and the sent-back set are the same.
  const later = { ...turn({ plots: [A, B], farms: [note(A), note(B)] }), objective: first.objective, sentBackSteps: first.sentBackSteps };
  action.reply(reply(NEW_FARM), reply(NEW_FARM));
  assert.equal((await mind.next(later, signal)).kind, "step");
  assert.equal(action.requests.length, 4, "the notice is told again once for the new farm");
});

test("a \"beside\" that names nothing is sent back once for the land as it is: a different step after it runs, and a farm made makes it told again", async () => {
  const { action, chat, planner } = scriptedMind();
  const mind = new LlmMind({ chat, action, planner });
  const signal = new AbortController().signal;
  const input = { ...turn({ at: [6, 0] }), sentBackSteps: new Set<string>() };
  const unknown = { skill: "farm", crop: "wheat_seeds", beside: "this plot", side: "west" };
  const second = { skill: "farm", crop: "wheat_seeds", beside: "farm 2", side: "west" };
  action.reply(reply(unknown), reply(second), reply(unknown));
  const decision = await mind.next(input, signal);
  assert.deepEqual(decision.kind === "step" ? decision.step : null, stepSchema.parse(second));
  assert.equal(action.requests.length, 2, "the second unknown place runs after the one notice");
  // A farm made since: the notice is due again for the same place.
  const later = { ...turn({ at: [6, 0], plots: [A, B], farms: [note(A), note(B)] }), objective: input.objective, sentBackSteps: input.sentBackSteps };
  action.reply(reply(unknown), reply(unknown));
  await mind.next(later, signal);
  assert.equal(action.requests.length, 4, "the same place is told again after a farm is made");
});

test("a bare pen build at a pen that stands is asked once: its answer runs, with no send-back", async () => {
  const { action, chat, planner } = scriptedMind();
  const mind = new LlmMind({ chat, action, planner });
  const signal = new AbortController().signal;
  const base = turn({ pens: [pen()], at: [0, 0] });
  // The last step is another one (so the just-succeeded rule stays out of it): the breed's own answer came before it, with the pen's gate note.
  const steps = [
    { step: "breed cow in the pen", outcome: "done" as const, detail: "bred 2 cow; the gates of your pen were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then pen build shuts them" },
    { step: "store the food", outcome: "done" as const, detail: "stored 3 bread" },
  ];
  const input = { ...base, steps, sentBackSteps: new Set<string>() };
  action.reply(reply(penStep()), reply(penStep()));
  const decision = await mind.next(input, signal);
  assert.deepEqual(decision.kind === "step" ? decision.step : null, stepSchema.parse({ skill: "pen", do: "build", size: 5 }));
  assert.equal(action.requests.length, 1, "a pen step is never sent back");
});

/** The region id of the bot's own plot of `kind` in a work turn's areas. */
const plotId = (input: WorkInput, kind: "farm" | "pen"): number => input.areas.find((area) => area.plot?.kind === kind)!.regionId;

test("a farm step beside the bot's own pen by its number is not told of an unknown name, beside the number of a farm plot of the bot's own it still is (plan 2026-12-27-fix-building-places Task 2)", () => {
  const pen = turn({ plots: [], penPlots: [PEN] });
  assert.equal(told(farm({ beside: `#${plotId(pen, "pen")}` }), pen), null);
  const farmed = turn({ plots: [A], penPlots: [PEN] });
  assert.equal(told(farm({ beside: `#${plotId(farmed, "farm")}` }), farmed)?.reason, "beside-unknown");
});

test("after a farm step not done forgets its new-farm notice, the next new farm asked is told again and the step sent back runs (plan 2026-12-27-fix-building-places Task 1)", async () => {
  const { action, chat, planner } = scriptedMind();
  const mind = new LlmMind({ chat, action, planner });
  const signal = new AbortController().signal;
  const input = { ...turn(), sentBackSteps: new Set<string>() };
  action.reply(reply(NEW_FARM), reply(NEW_FARM));
  await mind.next(input, signal);
  assert.equal(action.requests.length, 2, "the first new farm is told once");
  // The step sent back was not done: the notice is forgotten, so the same new farm is told again before it runs.
  forgetFarmNotice(input.sentBackSteps);
  action.reply(reply(NEW_FARM), reply(NEW_FARM));
  assert.equal((await mind.next(input, signal)).kind, "step");
  assert.equal(action.requests.length, 4, "the next new farm is told again after the forget");
});
