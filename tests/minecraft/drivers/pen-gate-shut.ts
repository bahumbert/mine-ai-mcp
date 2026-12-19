// The gate-shut scene: the real Agent builds a pen by its home (a scripted model asks for the pen skill), the bot opens the gate,
// a NoAI cow stands in the gate's cell and the gate is shut. Witnesses: A the ring built whole and shut, B the gate read shut
// after the shut, C where the cow stands at least 600 server ticks later (`pen-witness.ts`).
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { Entity } from "prismarine-entity";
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
import { cowPlace, overlapsCell, stepOf, type CowPlace } from "./pen-witness.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Bounds in server ticks, each a stall backstop of `waitServerTicks`: the agent's start-up (its listening line), the pen step's end, the summoned cow's appearance. */
const FIRST_ASK_TICKS = 200;
const PEN_TICKS = 2400;
const SUMMON_TICKS = 200;
/** The cow's time in the scene after the shut: witness C reads where it stands then. */
const COW_TICKS = 600;
/** A cow within this many blocks of the gate's centre is the scene's cow. */
const COW_NEAR = 4;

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

/** The ring cells other than the gate read `oak_fence`, the gate cell reads `oak_fence_gate` shut (witness A). */
async function assertRingShut(scene: Scene, plan: PenPlan): Promise<void> {
  const cells = await scene.runtime.cellsAt([...plan.ring]);
  plan.ring.forEach((cell, index) => {
    const read = cells[index];
    const isGate = cell.x === plan.gate.x && cell.y === plan.gate.y && cell.z === plan.gate.z;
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

/** The cows of the world, from the bot's entity list. */
function cowsOf(bot: Bot): Entity[] {
  return Object.values(bot.entities).filter((entity) => entity.name === "cow");
}

/** An entity's feet, width and height, as `overlapsCell` reads a body. */
function bodyOf(entity: Entity): { x: number; y: number; z: number; width: number; height: number } {
  return { x: entity.position.x, y: entity.position.y, z: entity.position.z, width: entity.width, height: entity.height };
}

/** The cow nearest the gate's centre, when one stands within `COW_NEAR` blocks. */
function cowNear(bot: Bot, gate: Gate): Entity | undefined {
  const centre = { x: gate.x + 0.5, z: gate.z + 0.5 };
  return cowsOf(bot)
    .filter((cow) => Math.hypot(cow.position.x - centre.x, cow.position.z - centre.z) <= COW_NEAR)
    .sort((a, b) => Math.hypot(a.position.x - centre.x, a.position.z - centre.z) - Math.hypot(b.position.x - centre.x, b.position.z - centre.z))[0];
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
  scene.action.reply({ step: { skill: "pen", do: "build", size: 3 } }, { done: "pen built" });
  const takenAt = bot.time.age;
  scene.agent["take"]({ text: "build a pen by your house", requester: "Player", purpose: null });

  // The pen step ends (with any outcome, so a failed one shows at once); it must be done, and its note gives the
  // gate, facing and size (the site is the skill's own choice).
  const penEnded = () => scene.events.some(event => event.kind === "step" && typeof event.input === "object" && event.input !== null && Reflect.get(event.input, "skill") === "pen");
  await waitFor(bot, "the pen step ends", PEN_TICKS, penEnded, signal);
  assert.ok(stepOf(scene.events, "pen") !== undefined, `the pen step is done: ${JSON.stringify(scene.events.filter(event => event.kind === "step"))}`);
  const buildTicks = bot.time.age - takenAt;
  const pen = scene.agent["memory"].pen;
  assert.equal(pen?.state, "ready", "the pen's note is ready after its build");
  return { gate: pen.gate, facing: pen.facing, size: pen.size, plan: planPen(pen.gate, pen.facing, pen.size), buildTicks };
}

/** The shut on a cow: the bot walks out and opens the gate, a NoAI cow is summoned in the gate's cell, the gate is shut on it;
 * witness B reads the gate shut after the server has answered. */
async function shutOnCow(scene: Scene, bot: Bot, built: Built, signal: AbortSignal): Promise<void> {
  const { gate } = built;

  // Outside the gate: open it. The bot's own body, as the pen skill walks out to shut it (`pen.ts` shutGate).
  const [dx, dz] = FACING_VECTOR[built.facing];
  const outside = { x: gate.x - dx, y: gate.y, z: gate.z - dz };
  const there = await scene.agent["body"].act("navigate", navigateInput(outside, 0), "Walk out of my pen to open its gate.", { signal });
  assert.equal(there.status, "succeeded", `walk out of the pen: ${there.error ?? there.status}`);
  const opened = await scene.agent["body"].act("use_gate", { ...gate, open: true }, "Open the gate of my pen.", { signal });
  assert.equal(opened.status, "succeeded", `open the gate: ${opened.error ?? opened.status}`);
  assert.equal(await gateOpen(scene, gate), true, "the gate reads open after use_gate open");

  // The NoAI cow in the gate's cell (world coordinates: the note's gate is one).
  bot.chat(`/summon cow ${gate.x + 0.5} ${gate.y} ${gate.z + 0.5} {NoAI:1b,Age:0}`);
  await waitFor(bot, "the cow stands in the gate's cell", SUMMON_TICKS, () => cowsOf(bot).some((cow) => overlapsCell(bodyOf(cow), gate)), signal);

  // Shut the gate with the cow in it. Witness B: the gate reads shut after the server has answered.
  const shut = await scene.agent["body"].act("use_gate", { ...gate, open: false }, "Shut the gate of my pen.", { signal });
  assert.equal(shut.status, "succeeded", `shut the gate on the cow: ${shut.error ?? shut.status}`);
  const afterShut = await waitServerTicks(bot, 20, { signal });
  assert.equal(afterShut, "moved", `the server answers the shut: ${afterShut}`);
  assert.equal(await gateOpen(scene, gate), false, "witness B: the gate reads shut after the shut");
}

/** Frees the cow by position (so concurrent lanes never touch each other's cow), then lets the server run COW_TICKS. */
async function freeCow(bot: Bot, gate: Gate, signal: AbortSignal): Promise<void> {
  const centre = `x=${gate.x + 0.5},y=${gate.y},z=${gate.z + 0.5}`;
  bot.chat(`/data merge entity @e[type=minecraft:cow,${centre},distance=..3,sort=nearest,limit=1] {NoAI:0b}`);
  const settled = await waitServerTicks(bot, COW_TICKS, { signal });
  assert.equal(settled, "moved", `the cow settles for ${COW_TICKS} ticks: ${settled}`);
}

/** Witness C's reading: the cow nearest the gate with its place against the pen, and the gate's state. Reads only; `run` asserts. */
async function witnessCow(scene: Scene, bot: Bot, built: Built): Promise<{ cow: Entity | undefined; cowAt: CowPlace | undefined; shutAfter: boolean | undefined; cowText: string }> {
  const cow = cowNear(bot, built.gate);
  const cowAt = cow ? cowPlace(cow.position, built.plan) : undefined;
  const shutAfter = await gateOpen(scene, built.gate);
  const cowText = cow ? `cow ${cow.position.x.toFixed(2)} ${cow.position.y.toFixed(2)} ${cow.position.z.toFixed(2)} ${cowAt}` : "cow none";
  return { cow, cowAt, shutAfter, cowText };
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
  }).parse(context.scenario.params);
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  let gate: Gate | undefined;
  let cowAt: CowPlace | undefined;
  try {
    const built = await buildPen(scene, bot, params.home, signal);
    gate = built.gate;
    await assertRingShut(scene, built.plan);
    await shutOnCow(scene, bot, built, signal);
    await freeCow(bot, built.gate, signal);
    const witnessed = await witnessCow(scene, bot, built);
    cowAt = witnessed.cowAt;
    context.log?.(`pen ${built.size} ${built.facing} gate ${built.gate.x} ${built.gate.y} ${built.gate.z}; build ${built.buildTicks} ticks; ${witnessed.cowText}; gate open ${String(witnessed.shutAfter)}; extra replies ${spent.extra()}`);
    assert.ok(witnessed.cow, "witness C: a cow stands within reach of the gate after the wait");
    assert.equal(witnessed.shutAfter, false, `witness C: the gate still reads shut ${COW_TICKS} ticks on`);
    assert.notEqual(cowAt, "outside", "witness C: the cow is not outside the pen");
    return { status: "succeeded", detail: `pen built in ${built.buildTicks} ticks; gate shut on a cow, cow ${cowAt} after ${COW_TICKS} ticks` };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; gate=${JSON.stringify(gate ?? null)}; cow=${cowAt ?? "none"}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    if (gate !== undefined) bot.chat(`/kill @e[type=minecraft:cow,x=${gate.x + 0.5},y=${gate.y},z=${gate.z + 0.5},distance=..6]`);
    await scene.close();
  }
}
