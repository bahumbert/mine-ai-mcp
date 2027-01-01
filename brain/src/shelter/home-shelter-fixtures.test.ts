// The rig of the small-home shut-in's tests: the starter's cells as a test sees them, a fake world where digs and places
// change blocks, a server night whose `sleep` answers at the wake, and the check of each call against its real schema.
import assert from "node:assert/strict";
import { equipInputSchema } from "#src/actions/equip/contract.js";
import { navigateInputSchema } from "#src/actions/navigate/contract.js";
import { pickUpItemsInputSchema } from "#src/actions/pick-up-items/contract.js";
import { rawActionInputSchema } from "#src/actions/raw-action/contract.js";
import { sleepInputSchema } from "#src/actions/sleep/contract.js";
import { dayPhase, DAY_LENGTH_TICKS, isBedSleepTime } from "#src/world/daylight.js";
import { shelterNightOf } from "../agent/situations.ts";
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import { DIG_ROLE } from "../building/blueprint.ts";
import { planTemplate, siteAt } from "../building/plan.ts";
import { isOverDoor } from "../building/small-home.ts";
import { TEMPLATES, templateFor, type Template } from "../building/templates.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { sleepEvidence } from "./bed-shelter-fixtures.test.ts";
import type { HomeShelter } from "./home-shelter.ts";
import type { ShelterContext } from "./resume.ts";

/** Quick waits: the slices last milliseconds on the fake clock. */
export const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
export const DOOR: Position = { x: 0, y: 64, z: 0 };
export const HOUSE: NonNullable<KnownPlace["house"]> = { template: "small-home-europe", family: "europe", door: DOOR, facing: "north", materials: {}, starter: true };
export const RECORD: HomeRecord = { name: "my small home", door: DOOR, facing: "north", dimension: "minecraft:overworld", min: DOOR, max: DOOR, house: HOUSE };
const RUN_MS = 5_000;

function starter(): Template {
  const template = templateFor("small-home-europe", TEMPLATES);
  assert.ok(template !== undefined, "the starter template loads");
  return template;
}
export const HOME: HomeShelter = { template: starter(), house: HOUSE };

/**
 * `template` with the roof cell over its door, which the small homes built before 2027-01-01 lack: the roof cell of the row
 * behind, one row forward, in the file's order (before the cells behind it). The same template once its file has the cell.
 */
export function withDoorCover(template: Template): Template {
  const { cells } = template.blueprint;
  const door = cells.filter((cell) => cell.role === "door").sort((a, b) => a.y - b.y)[0]!;
  const above = (z: number) => cells.find((cell) => cell.x === door.x && cell.y === door.y + 2 && cell.z === z);
  if (above(door.z) !== undefined) return template;
  const behind = above(door.z + 1)!;
  const covered = [...cells];
  covered.splice(cells.findIndex((cell) => cell.y === behind.y && cell.z === behind.z), 0, { ...behind, z: door.z });
  return { ...template, blueprint: { ...template.blueprint, cells: covered } };
}

/** The built-in europe starter with that cell until disposed, for the readers that take no templates (the night menu, `coveredForNight`). */
export function coveredStarter(): Disposable & { readonly template: Template; readonly templates: ReadonlyMap<string, Template> } {
  const templates = TEMPLATES as Map<string, Template>;
  const plain = starter();
  const template = withDoorCover(plain);
  templates.set(template.id, template);
  return { template, templates, [Symbol.dispose]: () => { templates.set(plain.id, plain); } };
}

export const cellKey = ({ x, y, z }: Position) => `${x},${y},${z}`;
export const centre = (cell: Position): Position => ({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 });

/** The starter's door faces north at {@link DOOR}: its doorway, the room cell inside and the front cell, lower first. */
export const LOWER: Position = { x: 0, y: 64, z: 0 };
export const UPPER: Position = { x: 0, y: 65, z: 0 };
export const INNER: Position = { x: 0, y: 64, z: 1 };
export const OUTER: Position = { x: 0, y: 64, z: -1 };
export const LOWER_KEY = cellKey(LOWER);
export const UPPER_KEY = cellKey(UPPER);

const PLAN = planTemplate(HOME.template, siteAt(DOOR, null, HOUSE.facing), {}, {}, [], { door: false, sign: false });
/** The dug cells off the door's column: the room. */
export const ROOM = PLAN.cells.filter((cell) => cell.role === DIG_ROLE && (cell.x !== DOOR.x || cell.z !== DOOR.z)).map(({ x, y, z }) => ({ x, y, z }));
/** The standing rig's blocks. Not the cell over the door, whatever the file plans there: a test of a filled home sets it. */
export const WALLS = PLAN.cells.filter((cell) => cell.role !== DIG_ROLE && !isOverDoor(cell, DOOR));
/** A room cell at the floor other than the one beside the door: where a bed stands. */
export const BED_CELL = ROOM.find((cell) => cell.y === DOOR.y && cellKey(cell) !== cellKey(INNER))!;

const OFFSETS: Readonly<Record<string, readonly [number, number, number]>> = { up: [0, 1, 0], down: [0, -1, 0], north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0] };

/** A place names its support cell and the face it is placed on: the cell that gets the block is one step along that face. */
function placedCell(input: Readonly<Record<string, unknown>>): Position {
  const [dx, dy, dz] = OFFSETS[String(input.face)] ?? [0, 0, 0];
  return { x: Number(input.x) + dx, y: Number(input.y) + dy, z: Number(input.z) + dz };
}

/** Whether a standing body (0.6 wide, 1.8 high) reaches into the cell. */
function bodyOver(at: Position, cell: Position): boolean {
  return at.x + 0.3 > cell.x && at.x - 0.3 < cell.x + 1 && at.z + 0.3 > cell.z && at.z - 0.3 < cell.z + 1 && at.y + 1.8 > cell.y && at.y < cell.y + 1;
}

export interface RigOptions {
  readonly inventory?: { readonly name: string; readonly count: number; readonly families?: readonly string[] }[];
  /** The doorway starts shut (planks in both cells). */
  readonly closed?: boolean;
  /** Outside the house, beside the door. */
  readonly outside?: boolean;
  /**
   * Where a dug block goes: into the inventory at once, onto the ground (a `pick_up_items` takes it), or nowhere (the
   * default: a drop that is never seen again). "game": the block drops itself when it needs no tool, or the item the body
   * last equipped (`equip`) is one of its harvest tools (`harvestTools`); a block in `notDropped` never drops itself.
   * Cobblestone dug by hand drops nothing, as in the game (the raw dig equips nothing).
   */
  readonly drops?: "carried" | "lying" | "lost" | "game";
  readonly clock?: NonNullable<FakeRuntime["snapshot"]["clock"]>;
}

export function homeRig(options: RigOptions = {}) {
  const runtime = new FakeRuntime();
  // A bed is not a full cube: it is no roof block (the fake's default kind is a full cube).
  runtime.blockKindOverrides = { white_bed: { fullCube: false }, red_bed: { fullCube: false } };
  runtime.simulateInventory = true;
  for (const cell of WALLS) runtime.world.set(cellKey(cell), cell.block);
  if (options.closed === true) for (const cell of [LOWER, UPPER]) runtime.world.set(cellKey(cell), "oak_planks");
  runtime.snapshot = {
    ...runtime.snapshot,
    position: centre(options.outside === true ? OUTER : INNER),
    inventory: [...(options.inventory ?? [{ name: "cobblestone", count: 2 }])],
    clock: options.clock ?? { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 },
  };
  // The item the body last equipped into its hand (the `equip` calls below).
  let held: string | null = null;
  runtime.succeedEffects.raw_action = (input) => {
    const key = `${Number(input.x)},${Number(input.y)},${Number(input.z)}`;
    if (input.operation === "dig") {
      const name = runtime.world.get(key) ?? "air";
      runtime.world.set(key, "air");
      if (name !== "air" && options.drops === "carried") runtime.addItem(name, 1);
      // The game: a block drops itself when the held item is one of its harvest tools, or it needs none (the fake's table).
      const tools = runtime.harvestTools[name];
      if (name !== "air" && options.drops === "game" && !runtime.notDropped.has(name) && (tools === undefined || (held !== null && tools.includes(held)))) runtime.addItem(name, 1);
      if (name !== "air" && options.drops === "lying") runtime.groundItems.push({ item: name, count: 1 });
    }
    if (input.operation === "place") {
      runtime.world.set(cellKey(placedCell(input)), String(input.block_name));
      runtime.addItem(String(input.block_name), -1);
    }
  };
  const moveTo = (cell: Position) => { runtime.snapshot = { ...runtime.snapshot, position: centre(cell) }; };
  // The fake walk goes through walls and ends at the cell's middle, and one `pick_up_items` takes every ground item. A
  // test that needs an off-centre arrival sets the position itself.
  runtime.succeedEffects.navigate = (input) => moveTo({ x: Number(input.x), y: Number(input.y), z: Number(input.z) });
  // The server puts no block where a body is (vanilla's placement check; the repo's own placing moves clear of it first,
  // `src/navigation/mineflayer/bot.ts` `#moveClearOfCell`), and `raw_action` `place` moves nothing.
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "equip") {
      const first = (Array.isArray(input.items) ? input.items[0] : undefined) as { item_name?: unknown } | undefined;
      if (typeof first?.item_name === "string") held = first.item_name;
    }
    if (tool === "raw_action" && input.operation === "place" && bodyOver(runtime.snapshot.position, placedCell(input))) {
      runtime.failNext.raw_action = { error: "the block was not placed: my body is in the way" };
    }
    return submit(tool, input);
  };
  const controller = new AbortController();
  const day = { over: false };
  const context: ShelterContext = {
    runtime,
    body: new Body(runtime, () => undefined, INSTANT_TYPING),
    signal: controller.signal,
    areas: [],
    dayCame: async () => day.over,
    timings: FAST,
  };
  const calls = (tool: string, operation?: string) => runtime.submitted.filter((call) => call.tool === tool && (operation === undefined || call.input.operation === operation)).map((call) => call.input);
  const cells = (inputs: readonly Readonly<Record<string, unknown>>[]) => inputs.map((input) => `${Number(input.x)},${Number(input.y)},${Number(input.z)}`);
  return {
    runtime,
    context,
    controller,
    moveTo,
    moveOutside: () => moveTo(OUTER),
    dayAt: (ms: number) => { setTimeout(() => { day.over = true; }, ms); },
    bedInRoom: () => {
      runtime.world.set(cellKey(BED_CELL), "red_bed");
      runtime.itemFamilies = { bed: ["red_bed"] };
    },
    // A cell never written is the fake's air above its ground.
    blockAt: (cell: Position) => runtime.world.get(cellKey(cell)) ?? "air",
    digs: () => cells(calls("raw_action", "dig")),
    places: () => calls("raw_action", "place").map((input) => cellKey(placedCell(input))),
    sleeps: () => calls("sleep").length,
    walks: () => cells(calls("navigate")),
    pickUps: () => calls("pick_up_items").length,
  };
}
export type HomeRig = ReturnType<typeof homeRig>;

const SCHEMAS = { equip: equipInputSchema, navigate: navigateInputSchema, raw_action: rawActionInputSchema, pick_up_items: pickUpItemsInputSchema, sleep: sleepInputSchema } as const;

/** Every call sent parses against the action's real input schema: the runtime refuses a field it does not know. */
function assertRealInputs(r: HomeRig): void {
  for (const { tool, input } of r.runtime.submitted) {
    const schema = SCHEMAS[tool as keyof typeof SCHEMAS];
    if (schema !== undefined) assert.doesNotThrow(() => schema.parse(input), `the runtime would refuse ${tool} ${JSON.stringify(input)}`);
  }
}

/** A mocked clock, installed for the test's life. */
export function mocked() {
  const clock = createFakeClock({ mode: "mocked" });
  return { clock, installed: clock.install() };
}

/** What the model reads of a result; nothing for a stopped step. */
export const said = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

/** Settles a flow on the fake clock and checks every call it sent. */
export async function run<T>(clock: FakeClock, r: HomeRig, flow: Promise<T>, maxMs = RUN_MS, stepMs = 10): Promise<T> {
  const result = await clock.settle(flow, maxMs, stepMs);
  assertRealInputs(r);
  return result;
}

type Intercept = (tool: string, input: Readonly<Record<string, unknown>>) => ActOutcome | null;
/** Answers some of the body's calls itself, as a reflex or the server would; the rest go on as usual. */
export function intercept(r: HomeRig, hook: Intercept): void {
  const original = r.context.body.act.bind(r.context.body);
  r.context.body.act = async (tool, input, reason, options) => hook(tool, input) ?? original(tool, input, reason, options);
}
export const refused = (error: string, code: string | null = null): ActOutcome => ({ status: "failed", error, code, preempted: false });
export const holding = (): ActOutcome => ({ status: "refused", error: "a reflex holds the body", code: "ACTION_BUSY", preempted: false });
/** The body taken from the running call: the runtime cancels it, the brain's own signal stays as it was. */
export const cut = (): ActOutcome => ({ status: "cancelled", error: "a reflex took the body", code: null, preempted: false });

/**
 * The server's night as the shut-in meets it: the time of day moves `tps` ticks each second of the fake clock until
 * `stop()`, and a `sleep` answers only at the wake, with the morning (`src/actions/sleep/sleep.ts` `awaitWake`). The
 * caller's `context` reads the day from that clock, as the skill does. `stop()` also ends the clock's timer.
 */
export function serverNight(clock: FakeClock, r: HomeRig, { tps, from }: { readonly tps: number; readonly from: number }) {
  const state = { timeOfDay: from, inBed: false, dugAt: [] as number[] };
  const show = () => {
    const timeOfDay = state.timeOfDay % DAY_LENGTH_TICKS;
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: dayPhase(timeOfDay), minutesUntilChange: 5, timeOfDay, sleeping: state.inBed } };
  };
  show();
  const stop = clock.every(() => {
    state.timeOfDay += tps;
    if (state.inBed && !isBedSleepTime(state.timeOfDay % DAY_LENGTH_TICKS)) state.inBed = false;
    show();
  }, 1_000);
  const submit = r.runtime.submit.bind(r.runtime);
  const wait = r.runtime.wait.bind(r.runtime);
  r.runtime.submit = async (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig") state.dugAt.push(state.timeOfDay);
    if (tool !== "sleep") return submit(tool, input);
    state.inBed = true;
    show();
    r.runtime.durations.sleep = 1;
    r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({}) } };
    return submit(tool, input);
  };
  r.runtime.wait = async (actionId) => {
    if (state.inBed && !r.runtime.cancelled.includes(actionId)) {
      await clock.sleep(1_000);
      return { state: "pending", actionId };
    }
    state.inBed = false;
    return wait(actionId);
  };
  const context: ShelterContext = { ...r.context, timings: {}, dayCame: async () => !shelterNightOf(await r.runtime.status()) };
  return { context, state, stop };
}
