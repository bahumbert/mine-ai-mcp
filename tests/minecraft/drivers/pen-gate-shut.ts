// The pen scenes: the real Agent builds a pen with two gates side by side on a plot beside its home's (a scripted model asks
// for the pen skill). Both scenes witness A the ring built whole and shut and E the pen's plot touching the home's, the
// fence box in it and both gates toward home. The gate-shut scene then has the bot open both gates, stands a NoAI cow in
// each gate's cell and shuts each gate on its cow: B both gates read shut after the shut, C where the cows stand at least
// 600 server ticks later, D the pen skill's own shut (both gates opened again, the pen step asked for again, both read
// shut). The uneven-ground scene (`uneven: true`) builds only: the pen's place was uneven before and is flat after, no block
// outside the pen's plot changed, and the bot does not stand in a hole. The pure witnesses are in `pen-witness.ts`.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { ScriptedModel } from "../../../brain/src/testing-model.ts";
import type { HomeRecord } from "../../../brain/src/mind.ts";
import { FACING_VECTOR } from "../../../brain/src/building/blueprint.ts";
import { planPen, type PenPlan } from "../../../brain/src/building/pen.ts";
import { navigateInput } from "../../../brain/src/skills/positions.ts";
import type { ScenarioContext } from "../scenario.ts";
import { arenaCell } from "../arena/params.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { changedOutside, cowPlace, overlapsCell, penPlotFault, stepOf, unevenCells, type Cell, type CowPlace } from "./pen-witness.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Bounds in server ticks, each a stall backstop of `waitServerTicks`: the agent's start-up (its listening line), the pen step's end, the summoned cow's appearance. */
const FIRST_ASK_TICKS = 200;
const PEN_TICKS = 2400;
const SUMMON_TICKS = 200;
/** The cows' time in the scene after the shut: witness C reads where they stand then. */
const COW_TICKS = 600;
/** A cow within this many blocks of the first gate's centre is one of the scene's cows (the second gate is one block beside it). */
const COW_NEAR = 4;
/**
 * The blocks watched for a change: this far from the door on x and z (a pen's plot beside the home's ends 25 blocks from the
 * door: 10 of the home plot, 15 of its own; one more) and this many rows under and over it (bedrock to over the fences).
 */
const WATCHED_HALF = 26;
const WATCHED_ROWS = 4;

type Scene = Awaited<ReturnType<typeof createBedtimeAgent>>;
type Gate = { x: number; y: number; z: number };
type Facing = HomeRecord["facing"];
type Home = { door: Gate; facing: Facing; min: Gate; max: Gate };
type Bot = ScenarioContext["bot"];

/** The pen the skill built, as the scene reads it: its gate, the wall's facing, its size, the plan of its ring and the build's ticks. */
interface Built {
  readonly gate: Gate;
  readonly facing: Facing;
  readonly size: number;
  readonly plan: PenPlan;
  readonly buildTicks: number;
}

/** Waits for a server-paced condition; a bound that runs out or a stall fails with the wait's own word. */
async function waitFor(bot: Bot, label: string, ticks: number, until: () => boolean, signal: AbortSignal): Promise<void> {
  const result = await waitServerTicks(bot, ticks, { signal, until });
  if (result !== "until") throw new Error(`${label}: ${result}`);
}

/** Answers the idle agent's asks with `{ done }` once the script is spent; each such answer is counted (the scene's report). */
function answerSpentScript(model: ScriptedModel): { extra: () => number } {
  let extra = 0;
  const complete = model.complete.bind(model);
  model.complete = async (turns) => {
    try { return await complete(turns); }
    catch (error) {
      if (!String(error).includes("no scripted reply left")) throw error;
      extra += 1;
      return { text: JSON.stringify({ done: "idle" }), promptTokens: null, contextTokens: null };
    }
  };
  return { extra: () => extra };
}

/** The ring cells other than the gates read `oak_fence`, each gate cell reads `oak_fence_gate` shut (witness A). */
async function assertRingShut(scene: Scene, plan: PenPlan): Promise<void> {
  const cells = await scene.runtime.cellsAt([...plan.ring]);
  plan.ring.forEach((cell, index) => {
    const read = cells[index];
    const isGate = plan.gates.some((gate) => cell.x === gate.x && cell.y === gate.y && cell.z === gate.z);
    assert.ok(read?.loaded, `ring cell ${cell.x} ${cell.y} ${cell.z} is loaded`);
    if (isGate) assert.deepEqual([read?.name, read?.open], ["oak_fence_gate", false], "witness A: the gate cell is a shut gate");
    else assert.equal(read.name, "oak_fence", `witness A: ring cell ${cell.x} ${cell.y} ${cell.z} is a fence`);
  });
}

/** The gate's state as the runtime reads it now (`open` absent is unknown, never shut). */
async function gateOpen(scene: Scene, gate: Gate): Promise<boolean | undefined> {
  const [cell] = await scene.runtime.cellsAt([gate]);
  return cell?.open;
}

/** The server answered the shut (20 ticks on) and every gate of the pen reads shut; `witness` names the check in the failure. */
async function assertGatesShut(scene: Scene, bot: Bot, plan: PenPlan, witness: string, signal: AbortSignal): Promise<void> {
  const afterShut = await waitServerTicks(bot, 20, { signal });
  assert.equal(afterShut, "moved", `the server answers the shut: ${afterShut}`);
  for (const gate of plan.gates) assert.equal(await gateOpen(scene, gate), false, `${witness}: the gate ${gate.x} ${gate.z} reads shut after the shut`);
}

/** Kills the scene's cows around the first gate (by position, so concurrent lanes never touch each other's cows). */
function killCows(bot: Bot, gate: Gate): void {
  bot.chat(`/kill @e[type=minecraft:cow,x=${gate.x + 0.5},y=${gate.y},z=${gate.z + 0.5},distance=..6]`);
}

/** The cows of the world, from the bot's entity list. */
function cowsOf(bot: Bot): Entity[] {
  return Object.values(bot.entities).filter((entity) => entity.name === "cow");
}

/** An entity's feet, width and height, as `overlapsCell` reads a body. */
function bodyOf(entity: Entity): { x: number; y: number; z: number; width: number; height: number } {
  return { x: entity.position.x, y: entity.position.y, z: entity.position.z, width: entity.width, height: entity.height };
}

/** The cows standing within `COW_NEAR` blocks of the gate's centre. */
function cowsNear(bot: Bot, gate: Gate): Entity[] {
  const centre = { x: gate.x + 0.5, z: gate.z + 0.5 };
  return cowsOf(bot).filter((cow) => Math.hypot(cow.position.x - centre.x, cow.position.z - centre.z) <= COW_NEAR);
}

/** The journal's pen steps, each with any outcome (so a failed one ends a wait at once). */
function penSteps(scene: Scene): Scene["events"] {
  return scene.events.filter(event => event.kind === "step" && typeof event.input === "object" && event.input !== null && Reflect.get(event.input, "skill") === "pen");
}

/** The build: the agent listens, its home is set, then a scripted model asks for the pen and the real pen skill runs, its MCP calls and all. */
async function buildPen(scene: Scene, bot: Bot, home: Home, signal: AbortSignal): Promise<Built> {
  // The run recalls its memory and then listens; the home is set after that, since the recall replaces it. The
  // model is asked only for an order or an objective, so none is queued here (a queued reply would answer the pen ask).
  void scene.start();
  await waitFor(bot, "the agent listens", FIRST_ASK_TICKS, () => scene.logs.some(line => line.startsWith("listening as")), signal);

  // The home, from params, then the pen asked for by a scripted model: the real pen skill runs, its MCP calls and all.
  const { door, facing, min, max } = home;
  const record: HomeRecord = {
    name: "home", door, facing, dimension: "overworld", min, max,
    house: { size: "small", style: "medieval", door, facing, materials: {} },
  };
  scene.agent["memory"].setHome(record);
  assert.ok(scene.agent["memory"].home !== null, "the home is set before the pen is asked for");
  scene.action.reply({ step: { skill: "pen", do: "build", size: 5 } }, { done: "pen built" });
  const takenAt = bot.time.age;
  scene.agent["take"]({ text: "build a pen by your house", requester: "Player", purpose: null });

  // The pen step ends (with any outcome, so a failed one shows at once); it must be done, and its note gives the
  // gate, facing and size (the site is the skill's own choice).
  await waitFor(bot, "the pen step ends", PEN_TICKS, () => penSteps(scene).length >= 1, signal);
  assert.ok(stepOf(scene.events, "pen") !== undefined, `the pen step is done: ${JSON.stringify(scene.events.filter(event => event.kind === "step"))}`);
  const buildTicks = bot.time.age - takenAt;
  const pen = scene.agent["memory"].pens[0];
  assert.ok(pen, "the pen is kept in the agent's memory");
  assert.equal(pen.state, "ready", "the pen's note is ready after its build");
  // A new pen is built with two gates; a note from before the change has one (`KnownPen.gates` absent).
  return { gate: pen.gate, facing: pen.facing, size: pen.size, plan: planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1), buildTicks };
}

/** Walks out to the cell behind the pen's first gate (the one walk the pen skill's own shut makes) and opens every gate of the pen from there. */
async function openGatesFromOutside(scene: Scene, bot: Bot, built: Built, signal: AbortSignal): Promise<void> {
  const [first] = built.plan.gates;
  assert.ok(first !== undefined && built.plan.gates.length === 2, "a new pen is built with two gates");
  const [dx, dz] = FACING_VECTOR[built.facing];
  const outside = { x: first.x - dx, y: first.y, z: first.z - dz };
  const there = await scene.agent["body"].act("navigate", navigateInput(outside, 0), "Walk out of my pen to open its gates.", { signal });
  assert.equal(there.status, "succeeded", `walk out of the pen: ${there.error ?? there.status}`);
  for (const gate of built.plan.gates) {
    const opened = await scene.agent["body"].act("use_gate", { ...gate, open: true }, "Open a gate of my pen.", { signal });
    assert.equal(opened.status, "succeeded", `open the gate ${gate.x} ${gate.z}: ${opened.error ?? opened.status}`);
    assert.equal(await gateOpen(scene, gate), true, `the gate ${gate.x} ${gate.z} reads open after use_gate open`);
  }
}

/** The shut on cows: the bot walks out and opens both gates, a NoAI cow is summoned in each gate's cell, each gate is shut on its cow;
 * witness B reads both gates shut after the server has answered. */
async function shutOnCows(scene: Scene, bot: Bot, built: Built, signal: AbortSignal): Promise<void> {
  await openGatesFromOutside(scene, bot, built, signal);

  // A NoAI cow in each gate's cell (world coordinates: the note's gates are).
  for (const gate of built.plan.gates) {
    bot.chat(`/summon cow ${gate.x + 0.5} ${gate.y} ${gate.z + 0.5} {NoAI:1b,Age:0}`);
    await waitFor(bot, `the cow stands in the gate's cell ${gate.x} ${gate.z}`, SUMMON_TICKS, () => cowsOf(bot).some((cow) => overlapsCell(bodyOf(cow), gate)), signal);
  }

  // Shut each gate with its cow in it. Witness B: both gates read shut after the server has answered.
  for (const gate of built.plan.gates) {
    const shut = await scene.agent["body"].act("use_gate", { ...gate, open: false }, "Shut a gate of my pen.", { signal });
    assert.equal(shut.status, "succeeded", `shut the gate ${gate.x} ${gate.z} on the cow: ${shut.error ?? shut.status}`);
  }
  await assertGatesShut(scene, bot, built.plan, "witness B", signal);
}

/** Frees the cows by position (so concurrent lanes never touch each other's cows), then lets the server run COW_TICKS. */
async function freeCows(bot: Bot, built: Built, signal: AbortSignal): Promise<void> {
  for (const gate of built.plan.gates) {
    const centre = `x=${gate.x + 0.5},y=${gate.y},z=${gate.z + 0.5}`;
    bot.chat(`/data merge entity @e[type=minecraft:cow,${centre},distance=..3,sort=nearest,limit=1] {NoAI:0b}`);
  }
  const settled = await waitServerTicks(bot, COW_TICKS, { signal });
  assert.equal(settled, "moved", `the cows settle for ${COW_TICKS} ticks: ${settled}`);
}

/** Witness C's reading: the cows near the first gate with their places against the pen, and each gate's state. Reads only; `run` asserts. */
async function witnessCows(scene: Scene, bot: Bot, built: Built): Promise<{ cows: number; places: CowPlace[]; shutAfter: (boolean | undefined)[]; cowText: string }> {
  const cows = cowsNear(bot, built.gate);
  const places = cows.map((cow) => cowPlace(cow.position, built.plan));
  const shutAfter = await Promise.all(built.plan.gates.map((gate) => gateOpen(scene, gate)));
  const cowText = cows.length === 0 ? "cows none" : cows.map((cow, index) => `cow ${cow.position.x.toFixed(2)} ${cow.position.y.toFixed(2)} ${cow.position.z.toFixed(2)} ${places[index]}`).join("; ");
  return { cows: cows.length, places, shutAfter, cowText };
}

/** Witness D: the pen skill's own shut of two gates. Both gates are opened again (no cows now), the pen step is asked for again
 * on the whole ring, and both gates read shut once it ends done: the second gate shut in game, through the real skill. */
async function shutByPenStep(scene: Scene, bot: Bot, built: Built, signal: AbortSignal): Promise<void> {
  await openGatesFromOutside(scene, bot, built, signal);
  const before = penSteps(scene).length;
  scene.action.reply({ step: { skill: "pen", do: "build", size: 5 } }, { done: "pen shut" });
  scene.agent["take"]({ text: "shut your pen", requester: "Player", purpose: null });
  await waitFor(bot, "the second pen step ends", PEN_TICKS, () => penSteps(scene).length > before, signal);
  const second = penSteps(scene)[before];
  assert.equal(second === undefined ? undefined : Reflect.get(second, "outcome"), "done", `witness D: the second pen step is done: ${JSON.stringify(second)}`);
  await assertGatesShut(scene, bot, built.plan, "witness D", signal);
}

/** A block's name as the client holds the server's answer, or undefined in a chunk not loaded. */
function nameAt(bot: Bot): (cell: Cell) => string | undefined {
  return ({ x, y, z }) => bot.blockAt(new Vec3(x, y, z))?.name;
}

/** Every block around the door before the build: what the uneven-ground witnesses compare against. */
function watch(bot: Bot, door: Gate): (Cell & { readonly name: string })[] {
  const read = nameAt(bot);
  const cells: (Cell & { name: string })[] = [];
  for (let x = door.x - WATCHED_HALF; x <= door.x + WATCHED_HALF; x += 1) {
    for (let z = door.z - WATCHED_HALF; z <= door.z + WATCHED_HALF; z += 1) {
      for (let y = door.y - WATCHED_ROWS; y <= door.y + WATCHED_ROWS; y += 1) {
        const name = read({ x, y, z });
        assert.ok(name !== undefined, `the watched block ${x} ${y} ${z} is loaded before the build`);
        cells.push({ x, y, z, name });
      }
    }
  }
  return cells;
}

/** Witness E: the pen's plot beside the home's, the fence box in it, both gates toward home. Returns the pen plot. */
async function assertPenPlot(scene: Scene, plan: PenPlan): Promise<{ readonly min: Gate; readonly max: Gate }> {
  const areas = await scene.runtime.protectedRegions();
  const fault = penPlotFault(areas, plan);
  assert.equal(fault, null, `witness E: ${fault}`);
  return areas.find((area) => area.plot?.kind === "pen")!;
}

/**
 * The uneven-ground scene's witnesses, once the server has answered the build: the pen's place was uneven before it and is
 * flat now (F), no block outside the pen's plot changed (G), and the bot stands neither under the pen's row nor inside the
 * shut pen (H).
 */
async function assertLevelledPen(bot: Bot, built: Built, before: readonly (Cell & { readonly name: string })[], plot: { readonly min: Gate; readonly max: Gate }, signal: AbortSignal): Promise<string> {
  const settled = await waitServerTicks(bot, 40, { signal });
  assert.equal(settled, "moved", `the server answers the build: ${settled}`);
  const names = new Map(before.map((cell) => [`${cell.x} ${cell.y} ${cell.z}`, cell.name]));
  const was = unevenCells(built.plan, ({ x, y, z }) => names.get(`${x} ${y} ${z}`), false);
  assert.ok(was.length > 0, "the pen's place was uneven before the build, or the scene levels nothing");
  const uneven = unevenCells(built.plan, nameAt(bot), true);
  assert.deepEqual(uneven, [], `witness F: the ground of the pen is flat (before the build: ${was.join("; ")})`);
  const outside = changedOutside(before, nameAt(bot), plot);
  assert.deepEqual(outside, [], "witness G: no block outside the pen's plot changed");
  const { x, y, z } = bot.entity.position;
  assert.ok(y > built.gate.y - 0.5, `witness H: the bot does not stand in a hole: ${x.toFixed(2)} ${y.toFixed(2)} ${z.toFixed(2)}`);
  assert.equal(cowPlace(bot.entity.position, built.plan), "outside", `witness H: the bot is not shut in its pen: ${x.toFixed(2)} ${y.toFixed(2)} ${z.toFixed(2)}`);
  return `${was.length} uneven cells levelled (${was.join("; ")}); no block changed outside the pen's plot; bot at ${x.toFixed(1)} ${y.toFixed(1)} ${z.toFixed(1)}`;
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = z.object({
    home: z.strictObject({
      door: arenaCell(context.arena),
      facing: z.enum(["north", "south", "east", "west"]),
      min: arenaCell(context.arena),
      max: arenaCell(context.arena),
    }),
    uneven: z.boolean().default(false),
  }).parse(context.scenario.params);
  const before = params.uneven ? watch(bot, params.home.door) : null;
  // The bot's data is in temporary storage: each run starts with no region, plot or note of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  let gate: Gate | undefined;
  let cowText = "cows none";
  try {
    const built = await buildPen(scene, bot, params.home, signal);
    gate = built.gate;
    await assertRingShut(scene, built.plan);
    const plot = await assertPenPlot(scene, built.plan);
    const place = `pen ${built.size} ${built.facing} gate ${built.gate.x} ${built.gate.y} ${built.gate.z} (${built.plan.gates.length} gates), build ${built.buildTicks} ticks`;
    if (before !== null) {
      const levelled = await assertLevelledPen(bot, built, before, plot, signal);
      context.log?.(`${place}; ${levelled}; extra replies ${spent.extra()}`);
      return { status: "succeeded", detail: `${place}; ${levelled}` };
    }
    await shutOnCows(scene, bot, built, signal);
    await freeCows(bot, built, signal);
    const witnessed = await witnessCows(scene, bot, built);
    cowText = witnessed.cowText;
    context.log?.(`${place}; ${witnessed.cowText}; gates open ${JSON.stringify(witnessed.shutAfter)}; extra replies ${spent.extra()}`);
    assert.equal(witnessed.cows, built.plan.gates.length, "witness C: a cow per gate stands within reach of the gates after the wait");
    assert.deepEqual(witnessed.shutAfter, built.plan.gates.map(() => false), `witness C: both gates still read shut ${COW_TICKS} ticks on`);
    assert.ok(witnessed.places.every((place) => place !== "outside"), `witness C: no cow is outside the pen: ${witnessed.cowText}`);
    killCows(bot, gate);
    await shutByPenStep(scene, bot, built, signal);
    return { status: "succeeded", detail: `pen built in ${built.buildTicks} ticks; both gates shut on a cow each, cows ${witnessed.places.join(", ")} after ${COW_TICKS} ticks; the pen step shut both gates` };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; gate=${JSON.stringify(gate ?? null)}; ${cowText}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    if (gate !== undefined) killCows(bot, gate);
    await scene.close();
  }
}
