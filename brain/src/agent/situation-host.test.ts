// The small home's shut-in through the real situation host (spec 2026-12-24-small-homes D2a "The offer", "Asked inside
// too"): what is offered once the doorway is read, what a pick does, and when a night or bedtime question is raised.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepKey } from "../actions.ts";
import { DIG_ROLE } from "../building/blueprint.ts";
import { planTemplate, siteAt } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { testPersona } from "../testing.ts";
import { prepareGoalInput } from "./goal-input.ts";
import { reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";

const CARRY = { done: "carry on" };
const CARRY_FORM = '{"done":"carry on"}';
const DIG_FORM = '{"skill":"dig_shelter"}';
const SHUT_IN = { step: { skill: "dig_shelter" as const, home: true as const } };
const SHUT_IN_FORM = '{"skill":"dig_shelter","home":true}';
const BED = { name: "white_bed", count: 1, families: ["bed"] };
const DUSK = { phase: "day", timeOfDay: 12_100, minutesUntilChange: 1, sleeping: false } as const;
const NIGHT = { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } as const;
const OFFSETS: Readonly<Record<string, readonly [number, number, number]>> = { up: [0, 1, 0], down: [0, -1, 0], north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0] };

interface HomeOptions {
  /** The door's x: 25 is close to the bot's start, 400 is far. */
  readonly doorX?: number;
  /** Where the bot stands; `far` is at the world's origin. */
  readonly at?: "inside" | "outside" | "far";
  readonly closed?: boolean;
  /** Only the lower cell of the doorway holds a block. */
  readonly halfClosed?: boolean;
  readonly hung?: boolean;
  /** A door stands in the doorway. */
  readonly door?: boolean;
  readonly blocks?: number;
  readonly bed?: boolean;
  /** The persona's own goal; without one the agent picks no objective of its own. */
  readonly goal?: string;
}

/** A small home of the bot's own (door facing north: the room lies at z 1 and 2), its walls in the world, the real agent beside it. */
function homeRig(clock: FakeClock, options: HomeOptions = {}) {
  const x = options.doorX ?? 25;
  const door = { x, y: 64, z: 0 };
  const h = setup(clock, { persona: { ...testPersona(), boldness: "cautious", ...(options.goal === undefined ? {} : { goal: options.goal }) } });
  const record: HomeRecord = {
    name: "home", door, facing: "north", dimension: "overworld", min: { x: x - 2, y: 63, z: 0 }, max: { x: x + 2, y: 67, z: 3 },
    house: { template: "small-home-europe", family: "europe", door, facing: "north", materials: {}, starter: true, ...(options.hung === true ? { hung: true } : {}) },
  };
  h.agent["memory"].setHome(record);
  const template = templateFor("small-home-europe")!;
  for (const cell of planTemplate(template, siteAt(door, null, "north"), {}, {}, [], { door: false, sign: false }).cells) {
    if (cell.role !== DIG_ROLE) h.runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  }
  const doorway = [`${x},64,0`, `${x},65,0`];
  if (options.closed === true) for (const key of doorway) h.runtime.world.set(key, "oak_planks");
  if (options.halfClosed === true) h.runtime.world.set(doorway[0]!, "oak_planks");
  if (options.door === true) for (const key of doorway) {
    h.runtime.world.set(key, "oak_door");
    h.runtime.openCells.set(key, false);
  }
  const at = options.at ?? "inside";
  const position = at === "far" ? { x: 0.5, y: 64, z: 0.5 } : { x: x + 0.5, y: 64, z: at === "inside" ? 1.5 : -0.5 };
  const blocks = options.blocks ?? 2;
  h.runtime.snapshot = { ...h.runtime.snapshot, position, inventory: [...(blocks > 0 ? [{ name: "cobblestone", count: blocks }] : []), ...(options.bed === true ? [BED] : [])] };
  const places: string[] = [];
  h.runtime.succeedEffects.raw_action = (input) => {
    const [dx, dy, dz] = input.operation === "place" ? OFFSETS[String(input.face)] ?? [0, 0, 0] : [0, 0, 0];
    const key = `${Number(input.x) + dx},${Number(input.y) + dy},${Number(input.z) + dz}`;
    if (input.operation === "place") places.push(key);
    h.runtime.world.set(key, input.operation === "place" ? String(input.block_name) : "air");
  };
  h.runtime.succeedEffects.navigate = (input) => {
    const to: Position = input.range === 0 ? { x: Number(input.x) + 0.5, y: Number(input.y), z: Number(input.z) + 0.5 } : { x: Number(input.x) + 0.5, y: Number(input.y), z: -0.5 };
    h.runtime.snapshot = { ...h.runtime.snapshot, position: to };
  };
  h.runtime.durations.navigate = 1;
  const decisions = h.agent["situations"];
  const rows = (event: string, situation?: string) => h.situations().filter((row) => row.event === event && (situation === undefined || row.situation === situation));
  /** One look at the night without the agent's loops, its question settled. */
  const ask = async (change: Partial<BotSnapshot> = {}) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: NIGHT, ...change };
    await clock.settle(decisions.watch.observe(h.runtime.snapshot), 20_000);
    await clock.settle(decisions.settled(), 20_000);
  };
  /** The forms the model was offered at its first request. */
  const offered = () => rows("requested")[0]!.offeredForms!;
  const finish = async () => { decisions.stopFor(null); await h.stop(); };
  return { ...h, decisions, rows, ask, offered, finish, doorway, places: () => places };
}

/** One test body on a mocked clock, the agent always stopped at its end and no timer left. */
function scene(name: string, options: HomeOptions, body: (r: ReturnType<typeof homeRig>, clock: FakeClock) => Promise<void>) {
  test(name, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const r = homeRig(clock, options);
    try { await body(r, clock); } finally { await r.finish(); }
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

scene("inside a small home with its doorway open the night is asked once, and the shut-in picked from the menu runs", {}, async (r, clock) => {
  r.action.reply(SHUT_IN);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => r.places().length === 2);
  assert.deepEqual(r.places(), r.doorway, "lower first");
  assert.deepEqual(r.offered(), [CARRY_FORM, SHUT_IN_FORM]);
  assert.deepEqual(r.rows("refused"), [], "a pick of an offered step is not refused as the hidden plain dig");
  assert.equal(r.rows("decided")[0]!.choiceForm, SHUT_IN_FORM);
  await r.sample({ clock: DUSK });
  assert.equal(r.rows("raised").length, 1);
});

scene("the plain dig picked beside the shut-in is refused with its reason", {}, async (r) => {
  r.action.reply({ step: { skill: "dig_shelter" } }, CARRY);
  await r.ask();
  assert.deepEqual(r.rows("refused").map((row) => [row.choiceForm, row.reason]), [[DIG_FORM, `dig an emergency shelter here: your small home is close: shut yourself in it instead (${SHUT_IN_FORM})`]]);
  assert.equal(r.rows("decided")[0]!.answer, "carried on");
});

scene("go home picked beside the shut-in is refused: the shut-in walks home by itself", {}, async (r) => {
  r.action.reply({ step: { skill: "go_to", x: 25, y: 64, z: 0 } }, CARRY);
  await r.ask();
  assert.deepEqual(r.rows("refused").map((row) => [row.choiceForm, row.reason]), [['{"skill":"go_to","x":25,"y":64,"z":0}', `go home: shutting yourself in walks home by itself (${SHUT_IN_FORM})`]]);
  assert.equal(r.rows("decided")[0]!.answer, "carried on");
});

for (const [name, options, shutIn] of [
  ["the doorway closed and no block carried: the shut-in, no plain dig", { at: "outside", closed: true, blocks: 0 }, true],
  ["one block carried and both cells open: the plain dig, no shut-in", { at: "outside", blocks: 1 }, false],
  ["one block and one cell open: the shut-in", { at: "outside", blocks: 1, halfClosed: true }, true],
] as const) scene(name, options, async (r) => {
  r.action.reply(CARRY);
  await r.ask();
  assert.equal(r.offered().includes(SHUT_IN_FORM), shutIn, String(r.offered()));
  assert.equal(r.offered().includes(DIG_FORM), !shutIn, String(r.offered()));
  assert.equal(r.offered().includes('{"skill":"go_to","x":25,"y":64,"z":0}'), !shutIn, "go home is offered only where the shut-in is not");
});

for (const read of ["fails", "never answers"] as const) scene(`a doorway read that ${read} gives the plain dig, not the shut-in`, { at: "outside" }, async (r) => {
  const cellsAt = r.runtime.cellsAt.bind(r.runtime);
  r.runtime.cellsAt = (positions) => {
    if (!positions.some((cell) => `${cell.x},${cell.y},${cell.z}` === r.doorway[0])) return cellsAt(positions);
    return read === "fails" ? Promise.reject(new Error("[READ_FAILED] no answer")) : new Promise(() => {});
  };
  r.action.reply(CARRY);
  await r.ask();
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, String(r.offered()));
  assert.equal(r.offered().includes(DIG_FORM), true);
});

scene("a shut-in picked though the read swapped it for the plain dig is not refused, runs, and fails naming the missing block with nothing placed", { at: "outside", blocks: 1 }, async (r, clock) => {
  r.action.reply(SHUT_IN, CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  const steps = () => r.events.filter((event) => event.kind === "step");
  await reaches(clock, () => steps().length > 0);
  assert.deepEqual(r.rows("refused"), []);
  assert.equal(r.rows("decided")[0]!.answer, "shut yourself in your small home until day");
  assert.equal(steps()[0]!.outcome, "failed");
  assert.match(steps()[0]!.detail, /^missing 1 full block to shut my doorway \(I carry 1\)/u);
  assert.deepEqual(r.places(), []);
});

/** A wall cell beside the doorway of the small home at x 25. */
const WALL = "24,64,0";
const HOME_KEY = stepKey({ skill: "dig_shelter", home: true });
const GO_HOME_FORM = '{"skill":"go_to","x":25,"y":64,"z":0}';

/** The shut-in failed a moment ago, at night, as the step runner remembers it. */
function failedShutIn(r: ReturnType<typeof homeRig>): void {
  r.agent["failedSteps"].remember({ text: "night has fallen", requester: null, purpose: null }, "shut yourself in your small home until day", HOME_KEY, "could not walk into my small home", null, null, { inWindow: true, nightRule: true });
}

scene("a wall open: the night is asked with the plain dig, not the shut-in, and the dig picked runs", { at: "outside" }, async (r) => {
  r.runtime.world.set(WALL, "air");
  r.action.reply({ step: { skill: "dig_shelter" } }, CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, GO_HOME_FORM, DIG_FORM]);
  assert.deepEqual(r.rows("refused"), []);
  assert.equal(r.rows("decided")[0]!.choiceForm, DIG_FORM);
});

/** A hung home's go home walk ends inside, on the inner cell (plan 2026-12-25-vg1-homes T2), not at the door. */
const HUNG_GO_HOME_FORM = '{"skill":"go_to","x":25,"y":64,"z":1}';

scene("a hung home with a wall open: the plain dig is offered though the home is close", { hung: true, at: "outside" }, async (r) => {
  r.runtime.world.set(WALL, "air");
  for (const key of r.doorway) r.runtime.world.set(key, "oak_door");
  r.action.reply(CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, HUNG_GO_HOME_FORM, DIG_FORM]);
});

scene("a door standing that the record does not know: no shut-in, the dig hidden as for any close home, and the home written hung", { at: "outside" }, async (r) => {
  for (const key of r.doorway) r.runtime.world.set(key, "oak_door");
  r.action.reply(CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, GO_HOME_FORM]);
  assert.equal(r.agent["memory"].home?.house.hung, true);
});

scene("a hung home whose door is gone: the night offers the shut-in and the record no longer says hung", { hung: true, at: "outside" }, async (r) => {
  r.action.reply(CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, SHUT_IN_FORM]);
  assert.equal(r.agent["memory"].home?.house.hung, undefined);
});

scene("after a failed shut-in tonight the night menu offers it and the plain dig, and the dig picked runs", { at: "outside" }, async (r) => {
  failedShutIn(r);
  r.action.reply({ step: { skill: "dig_shelter" } }, CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, SHUT_IN_FORM, DIG_FORM]);
  assert.deepEqual(r.rows("refused"), []);
  assert.equal(r.rows("decided")[0]!.choiceForm, DIG_FORM);
});

scene("after a failed shut-in, a wall still open leaves the plain dig alone", { at: "outside" }, async (r) => {
  failedShutIn(r);
  r.runtime.world.set(WALL, "air");
  r.action.reply(CARRY);
  await r.ask();
  assert.deepEqual(r.offered(), [CARRY_FORM, GO_HOME_FORM, DIG_FORM]);
});

scene("the shut-in that fails leaves both in the event's later call, and a plain dig picked there runs as picked", { at: "outside" }, async (r, clock) => {
  r.runtime.failNext.raw_action = { error: "the block was not placed" };
  r.action.reply(SHUT_IN, { step: { skill: "dig_shelter" } }, CARRY, CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => r.action.requests.length >= 2);
  const later = r.action.requests[1]!.at(-1)!.content.split("\n").find((line) => line.startsWith("- What you can do now")) ?? "";
  assert.equal(later.includes(SHUT_IN_FORM) && later.includes(DIG_FORM), true, later);
  const running = () => r.stack.at(-1)?.running?.step;
  await reaches(clock, () => stepsRun(r).length === 1 && running()?.skill === "dig_shelter");
  assert.deepEqual(running(), { skill: "dig_shelter" });
});

scene("inside a small home with only the lower doorway cell shut, the night is asked", { halfClosed: true }, async (r) => {
  r.action.reply(CARRY);
  await r.ask();
  assert.equal(r.rows("raised").length, 1);
});

scene("under other cover, away from an open small home, no night question", { at: "far" }, async (r) => {
  r.runtime.world.set("0,66,0", "stone");
  await r.ask();
  assert.deepEqual(r.rows("raised"), []);
});

/** The steps the agent ran, in order. */
const stepsRun = (r: ReturnType<typeof homeRig>) => r.events.filter((event) => event.kind === "step");

scene("collecting cobblestone with 64 carried: the plain dig is offered, and a shut-in picked anyway counts none of it", { at: "outside", blocks: 64 }, async (r, clock) => {
  r.stack.push(newWork({ text: "collect cobblestone", requester: null, purpose: null }));
  r.action.reply({ step: { skill: "get_items", items: [{ item: "cobblestone", count: 64 }] } }, SHUT_IN, CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => stepsRun(r).some((event) => event.kind === "step" && event.outcome === "failed"));
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, String(r.offered()));
  assert.equal(r.offered().includes(DIG_FORM), true);
  const failed = stepsRun(r).find((event) => event.kind === "step" && event.outcome === "failed");
  assert.match(failed?.kind === "step" ? failed.detail : "", /^missing 2 full blocks to shut my doorway \(I carry 0\)/u);
});

scene("blocks of the unfinished house's bill do not shut the doorway: the offer, the door line and the shut-in's step count the same", { at: "outside", blocks: 64 }, async (r, clock) => {
  const memory = r.agent["memory"];
  r.runtime.itemFamilies = { wooden_door: ["oak_door"] };
  r.action.reply(SHUT_IN, CARRY);
  await r.start();
  // Set after the start: the start recalls the saved house, which would clear one set before it.
  memory.building.unfinished = { kind: "small medieval house", template: "medieval-small", site: siteAt({ x: 200, y: 64, z: 0 }, null, "north"), part: 0, materials: { wall: "cobblestone" } };
  await r.sample({ clock: DUSK });
  await reaches(clock, () => stepsRun(r).length > 0);
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, String(r.offered()));
  assert.equal(r.offered().includes(DIG_FORM), true);
  const step = stepsRun(r)[0]!;
  assert.match(step.kind === "step" ? step.detail : "", /^missing 2 full blocks to shut my doorway \(I carry 0\)/u);
  const source = { memory, facts: r.agent["facts"], runtime: r.runtime, style: undefined, self: testPersona().username, log: () => {} };
  const input = await clock.settle(prepareGoalInput(source, { ...r.runtime.snapshot, clock: NIGHT }, testPersona(), () => 0), 20_000);
  assert.match(input.caring.find((need) => need.kind === "home_door")?.text ?? "", /; tonight you need 2 more blocks to close it$/u);
});

scene("blocks owed to a trade are not offered for the doorway, and the own goal's door line counts none of them", { at: "outside", blocks: 64, goal: "keep a home" }, async (r, clock) => {
  r.agent["relations"]!.trades.owed = () => [{ item: "cobblestone", count: 64, partner: "Tom", tradeId: "t1" }];
  r.runtime.itemFamilies = { wooden_door: ["oak_door"] };
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: NIGHT };
  r.action.reply(CARRY);
  r.planner.reply({ done: "nothing now" });
  await r.start();
  const prompts = () => [r.chat, r.action, r.planner].flatMap((model) => model.requests.map((request) => request.at(-1)!.content));
  await reaches(clock, () => prompts().some((prompt) => prompt.includes("your small home has no door")) && r.rows("requested").length > 0);
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, String(r.offered()));
  assert.equal(prompts().some((prompt) => prompt.includes("tonight you need 2 more blocks to close it")), true);
});

scene("with all but one of the carried blocks owed to a trade, the night menu has the plain dig, not the shut-in", { at: "outside", blocks: 64 }, async (r, clock) => {
  r.agent["relations"]!.trades.owed = () => [{ item: "cobblestone", count: 63, partner: "Tom", tradeId: "t1" }];
  r.action.reply(CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => r.rows("requested").length > 0);
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, String(r.offered()));
  assert.equal(r.offered().includes(DIG_FORM), true);
});

for (const [name, options] of [
  ["its doorway closed", { closed: true }],
  ["a door hung", { hung: true, door: true }],
] as const) scene(`inside a small home with ${name} no night question is raised`, options, async (r) => {
  await r.ask();
  assert.deepEqual(r.rows("raised"), []);
});

scene("after the walk to a far home the next menu offers the shut-in", { doorX: 400, at: "far" }, async (r, clock) => {
  r.action.reply({ step: { skill: "go_to", x: 400, y: 64, z: 0 } }, CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => r.action.requests.length === 2);
  assert.equal(r.offered().includes(SHUT_IN_FORM), false, "far: not offered before the walk");
  assert.equal(r.action.requests[1]!.at(-1)!.content.includes(SHUT_IN_FORM), true, r.action.requests[1]!.at(-1)!.content);
});

scene("while the shut-in runs, bedtime raises no question and a low-health menu offers no dig", { bed: true }, async (r, clock) => {
  r.action.reply(SHUT_IN, CARRY);
  await r.start();
  await r.sample({ clock: DUSK });
  await reaches(clock, () => r.places().length === 2);
  await r.sample({ clock: NIGHT });
  await flush();
  assert.deepEqual(r.rows("raised", "bedtime"), []);
  await r.sample({ health: 6 });
  await reaches(clock, () => r.rows("requested", "low_health").length === 1);
  const forms = r.rows("requested", "low_health")[0]!.offeredForms!;
  assert.deepEqual(forms.filter((form) => form === DIG_FORM || form === SHUT_IN_FORM), [], String(forms));
});
