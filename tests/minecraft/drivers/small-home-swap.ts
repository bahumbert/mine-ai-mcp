// The swap scenes of a small home (spec D3): the real Agent builds the shell as small-home.ts does, a bed is placed by `place_block`
// with no cell given (the bot's own rule puts it in the furniture row z=2, world z door + 2), the door and the sign are hung, then
// planks are carried and `improve_house` swaps the temporary walls and roof for the palette's. Two shapes, by `stopInRoof`:
//  - the bed scene: the swap runs to its end. P every wall and roof cell holds the palette's block; F the bed, the door and the sign
//    still stand; N the bot is neither inside a wall or roof cell nor standing on one.
//  - the stopped scene: the swap is stopped (`stopAndRest`) on the first roof cell it digs. The step ends "interrupted" (S), every
//    wall cell already holds an oak plank, at most one roof cell is open, air, and some still hold their temporary block (P), the
//    bed, the door and the sign stand (F), and the bot is not inside or on a wall or roof cell (N). Asked again with the same
//    step, the swap ends: all the palette's (P), F and N again.
// Each witness says what it read; the run also reports each phase's server ticks (the world age, which the client gets every 20).
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import type { Block } from "prismarine-block";
import { z } from "zod";
import type { WorldCell } from "#brain/building/blueprint.ts";
import type { HousePlan } from "#brain/building/plan.ts";
import type { ScenarioContext } from "../scenario.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { reportBuildProgress } from "./build-progress.ts";
import { assertDoorAndSign, buildShell, hangDoorAndSign, homeOf } from "./small-home.ts";
import { GIFT_TICKS, cellText, homeParams, startListening, type Bot, type Cell, type Scene } from "./home-scene.ts";

/** Bounds in server ticks, each a stall backstop of `waitFor`; the scene's comment gives the measured span behind each. */
/**
 * One improve_house step: the swap of every wall and roof cell, one build per cell. Measured: the bed scene's swap took 2060 to
 * 2350 server ticks (12 runs, half at 20 tps and half at 10); the bound is 4 times the longest.
 */
const IMPROVE_TICKS = 9400;
/** The bed the scene gives: a white bed, one of the furniture items (spec D3). */
const BED_ITEM = "white_bed";
/** The palette's full block the walls and roof are swapped to (template small-home-europe). */
const PALETTE_BLOCK = "oak_planks";
/** The planks the bot carries for the swap: the house's 25 cells of walls and roof, with a margin. */
const PLANK_COUNT = 48;
/** The step's own words for the model: the same step each time. */
const IMPROVE_STEP = { skill: "improve_house" } as const;
const IMPROVE_TEXT = "swap the temporary parts of my house for the planks";
const IMPROVE_AGAIN_TEXT = "swap the rest of the temporary parts of my house for the planks";

type Home = ReturnType<typeof homeOf>;
type StepEvent = ReturnType<typeof skillSteps>[number];
/** A phase mark, written to the run's log with the server's world age. */
type Log = (what: string) => void;

const keyOf = ({ x, y, z }: Cell): string => `${x},${y},${z}`;

/** Gives the bot the items, by `/give`, and waits until it carries them all. */
async function giveItems(bot: Bot, items: readonly (readonly [string, number])[], signal: AbortSignal): Promise<void> {
  for (const [name, count] of items) bot.chat(`/give ${bot.username} ${name} ${count}`);
  const carries = (name: string, count: number) =>
    bot.inventory.items().filter((item) => item.name === name).reduce((total, item) => total + item.count, 0) >= count;
  await waitFor(bot, `the bot carries ${items.map(([name, count]) => `${count} ${name}`).join(", ")}`, GIFT_TICKS,
    () => items.every(([name, count]) => carries(name, count)), signal);
}

/**
 * Places the bed by `place_block` with the block name only: the bot picks the cell by the bed's own rule (`placeCarriedBed`), which
 * refuses the door's 3 x 3 columns, so the bed goes in the furniture row z=2 (world z door + 2, spec D3). Reads the two halves
 * back from the room (the door's columns, the two rows behind it) and returns the first one, the foot cell for witness F.
 */
async function placeBed(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal, log: Log): Promise<Cell> {
  await giveItems(bot, [[BED_ITEM, 1]], signal);
  log("place_block: the bed is given, the action starts");
  const placed = await scene.agent["body"].act("place_block", { block_name: BED_ITEM }, "Place my bed in my house.", { signal });
  log(`place_block: ${placed.status} ${placed.error ?? ""}`);
  assert.equal(placed.status, "succeeded", `place_block of the bed: ${placed.error ?? placed.status}`);
  const room: Cell[] = [];
  for (let x = home.door.x - 1; x <= home.door.x + 1; x += 1)
    for (let z = home.door.z + 1; z <= home.door.z + 2; z += 1) room.push({ x, y: home.door.y, z });
  const cells = await scene.runtime.cellsAt(room);
  const halves = room.filter((_, index) => /_bed$/.test(cells[index]?.name ?? ""));
  assert.equal(halves.length, 2, `the room holds the two halves of the bed after place_block, not ${halves.length}`);
  const row = home.door.z + 2;
  assert.ok(halves.every((cell) => cell.z === row), `the bed is in the furniture row z=2 (world z ${row}), not at ${halves.map(cellText).join(" and ")}`);
  found.push(`bed placed by place_block, both halves in row z=2 (world z ${row}): ${halves.map(cellText).join(" and ")}`);
  return halves[0]!;
}

/**
 * Witness P: the wall and roof cells of the plan. With `allowOpen` null every one holds the palette's block. Otherwise the swap
 * was stopped in the roof: the walls, which come first, all hold it; at most `allowOpen` cells are air, the one the swap dug and
 * stopped on (spec D3: a stop leaves at most one open cell); and some still hold their temporary block, so the stop cut the swap.
 */
async function assertPalette(scene: Scene, plan: HousePlan, allowOpen: number | null): Promise<string> {
  const parts: WorldCell[] = plan.cells.filter((cell) => cell.role === "wall" || cell.role === "roof");
  const cells = await scene.runtime.cellsAt(parts);
  const names = parts.map((cell, index) => ({ cell, name: cells[index]?.loaded ? cells[index]?.name ?? "nothing" : "unloaded" }));
  const palette = names.filter(({ cell, name }) => name === cell.block);
  const open = names.filter(({ name }) => name === "air" || name === "unloaded");
  const temporary = names.length - palette.length - open.length;
  if (allowOpen === null) {
    const wrong = names.filter(({ cell, name }) => name !== cell.block).map(({ cell, name }) => `${cell.role} ${cellText(cell)} reads ${name}`);
    assert.equal(wrong.length, 0, `witness P: wall and roof cells not yet the palette's: ${wrong.join("; ")}`);
  } else {
    const dug = open.map(({ cell, name }) => `${cell.role} ${cellText(cell)} reads ${name}`);
    assert.ok(open.length <= allowOpen, `witness P: ${open.length} wall and roof cells are open, at most ${allowOpen}: ${dug.join("; ")}`);
    const walls = names.filter(({ cell, name }) => cell.role === "wall" && name !== cell.block).map(({ cell, name }) => `${cellText(cell)} reads ${name}`);
    assert.equal(walls.length, 0, `witness P: walls not yet the palette's at a stop in the roof: ${walls.join("; ")}`);
    assert.ok(temporary > 0, "witness P: no cell still holds its temporary block, so the stop did not cut the swap");
  }
  const rest = allowOpen === null ? "" : `; ${temporary} still temporary, ${open.length} open (air)`;
  return `P ${palette.length} of ${parts.length} wall and roof cells hold ${PALETTE_BLOCK}${rest}`;
}

/** Witness F: the bed stands (its foot cell and one neighbouring cell, its head), the door and the sign still stand. */
async function assertFurnitureStands(scene: Scene, home: Home, bed: Cell): Promise<string> {
  const [foot] = await scene.runtime.cellsAt([bed]);
  assert.match(foot?.name ?? "", /_bed$/, `witness F: the bed's foot cell ${cellText(bed)} holds a bed, not ${foot?.name}`);
  const neighbours: Cell[] = [
    { x: bed.x + 1, y: bed.y, z: bed.z }, { x: bed.x - 1, y: bed.y, z: bed.z },
    { x: bed.x, y: bed.y, z: bed.z + 1 }, { x: bed.x, y: bed.y, z: bed.z - 1 },
  ];
  const around = await scene.runtime.cellsAt(neighbours);
  const head = neighbours.find((_, index) => around[index]?.name === foot?.name);
  assert.ok(head !== undefined, `witness F: no cell beside the bed's foot ${cellText(bed)} holds the bed's head`);
  const door = await assertDoorAndSign(scene, home.door, home.sign);
  return `F bed foot ${cellText(bed)} with its head at ${cellText(head)}; ${door}`;
}

/** Witness N: the bot is neither inside a wall or roof cell nor standing on one. */
async function assertNotInside(bot: Bot, plan: HousePlan): Promise<string> {
  const structure = new Set(plan.cells.filter((cell) => cell.role === "wall" || cell.role === "roof").map(keyOf));
  const feet = { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) };
  const head = { ...feet, y: feet.y + 1 };
  const below = { ...feet, y: feet.y - 1 };
  assert.ok(!structure.has(keyOf(feet)), `witness N: the bot's feet are in a wall or roof cell at ${cellText(feet)}`);
  assert.ok(!structure.has(keyOf(head)), `witness N: the bot's head is in a wall or roof cell at ${cellText(head)}`);
  assert.ok(!structure.has(keyOf(below)), `witness N: the bot stands on a wall or roof cell at ${cellText(below)}`);
  return `N the bot stands at ${cellText(feet)}, in no wall or roof cell and on none`;
}

/**
 * Runs one improve_house step with the same words and returns its step event (its outcome and detail). `thenDone`: the scripted
 * model's answer after the step, which a stopped step never asks for (its `done` would stay queued and answer the next objective).
 * Each swap progress event (one per part of the plan) is reported as the scene's progress when it comes: the trial's stall rule
 * (520 game ticks without one) would otherwise end a swap of 25 parts, and a swap that stops advancing still ends it.
 */
async function improveOnce(scene: Scene, bot: Bot, text: string, signal: AbortSignal, log: Log, progress: (reason: string) => void, thenDone = true): Promise<StepEvent> {
  const before = skillSteps(scene.events, "improve_house").length;
  const progressCount = () => scene.events.filter((event) => event.kind === "progress").length;
  let reported = progressCount();
  scene.action.reply({ step: IMPROVE_STEP }, ...(thenDone ? [{ done: "small home step ended" }] : []));
  scene.agent["take"]({ text, requester: "Player", purpose: null });
  log("improve_house: the step is asked");
  await waitFor(bot, "the improve ends", IMPROVE_TICKS, () => {
    const count = progressCount();
    if (count > reported) progress(`the swap advances: ${count} progress events`);
    reported = count;
    return skillSteps(scene.events, "improve_house").length > before;
  }, signal);
  return skillSteps(scene.events, "improve_house")[before]!;
}

/**
 * Stops the agent's work once, on the first roof cell the swap digs (the cell reads air). The walls come first in the plan, so
 * the stop lands during the roof and at most this one roof cell is open after it.
 */
function stopOnRoofDig(scene: Scene, bot: Bot, roof: readonly WorldCell[]): { fired: () => string | null; stop: () => void } {
  const roofAt = new Map(roof.map((cell) => [keyOf(cell), cell] as const));
  let fired: string | null = null;
  const onBlock = (_old: Block | null, block: Block) => {
    if (fired !== null || block.name !== "air") return;
    const cell = roofAt.get(keyOf(block.position));
    if (cell === undefined) return;
    fired = cellText(cell);
    scene.agent["stopAndRest"]("Player");
  };
  bot.on("blockUpdate", onBlock);
  return { fired: () => fired, stop: () => bot.removeListener("blockUpdate", onBlock) };
}

/** What both scenes swap: the built shell with a bed, a door and a sign, the planks carried. Returns the bed's foot cell. */
async function homeReadyToSwap(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal, log: Log): Promise<Cell> {
  await buildShell(scene, bot, home, found, signal);
  log("the first build is witnessed");
  const bed = await placeBed(scene, bot, home, found, signal, log);
  await hangDoorAndSign(scene, bot, home, found, signal);
  log("the door and the sign hang");
  await giveItems(bot, [[PALETTE_BLOCK, PLANK_COUNT]], signal);
  return bed;
}

/** The bed scene: the swap runs to its end, and every witness is read after it. */
async function runBedSwap(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal, log: Log, progress: (reason: string) => void): Promise<void> {
  const bed = await homeReadyToSwap(scene, bot, home, found, signal, log);
  const from = bot.time.age;
  const step = await improveOnce(scene, bot, IMPROVE_TEXT, signal, log, progress);
  log("the swap step ended");
  assert.equal(step.outcome, "done", `the swap is done: ${step.detail}`);
  found.push(`server ticks: swap ${bot.time.age - from}`);
  found.push(await assertPalette(scene, home.plan, null));
  found.push(await assertFurnitureStands(scene, home, bed));
  found.push(await assertNotInside(bot, home.plan));
}

/** The stopped scene: the swap is stopped during the roof, then asked again with the same step. */
async function runStoppedSwap(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal, log: Log, progress: (reason: string) => void): Promise<void> {
  const bed = await homeReadyToSwap(scene, bot, home, found, signal, log);
  const roof = home.plan.cells.filter((cell) => cell.role === "roof");
  const stop = stopOnRoofDig(scene, bot, roof);
  try {
    const from = bot.time.age;
    const stopped = await improveOnce(scene, bot, IMPROVE_TEXT, signal, log, progress, false);
    log("the stopped swap ended");
    const digged = stop.fired();
    assert.ok(digged !== null, "the stop came: the swap ended before a roof cell was dug");
    assert.equal(stopped.outcome, "interrupted", `the swap stopped during the roof at ${digged} is interrupted: ${stopped.detail}`);
    found.push(`S swap stopped at roof cell ${digged}, outcome ${stopped.outcome}; server ticks ${bot.time.age - from}`);
    found.push(await assertPalette(scene, home.plan, 1));
    found.push(await assertFurnitureStands(scene, home, bed));
    found.push(await assertNotInside(bot, home.plan));
  } finally {
    stop.stop();
  }
  const from = bot.time.age;
  const rest = await improveOnce(scene, bot, IMPROVE_AGAIN_TEXT, signal, log, progress);
  assert.equal(rest.outcome, "done", `asked again, the swap is done: ${rest.detail}`);
  found.push(`server ticks: asked again ${bot.time.age - from}`);
  found.push(await assertPalette(scene, home.plan, null));
  found.push(await assertFurnitureStands(scene, home, bed));
  found.push(await assertNotInside(bot, home.plan));
}

/** The scene's params: the house's template, its door cell, the facing, and whether the swap is stopped in the roof. */
function swapParams(context: ScenarioContext) {
  return homeParams(context.arena).extend({ stopInRoof: z.boolean().default(false) }).parse(context.scenario.params);
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = swapParams(context);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  const progress = (reason: string) => context.progress(reason);
  let stopProgress: (() => void) | undefined;
  try {
    await startListening(scene, bot, signal);
    const home = homeOf(params.template, params.door, params.facing);
    // The first build lays the house from one cell: its blocks are the scene's progress, as each swap part is (`improveOnce`).
    stopProgress = reportBuildProgress(bot, home.plan, progress);
    const log: Log = (what) => context.log?.(`${what} (server age ${bot.time.age})`);
    if (params.stopInRoof) await runStoppedSwap(scene, bot, home, found, signal, log, progress);
    else await runBedSwap(scene, bot, home, found, signal, log, progress);
    const detail = `${found.join("; ")}; extra replies ${spent.extra()}`;
    context.log?.(detail);
    return { status: "succeeded", detail };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; read before it: ${found.join("; ") || "nothing"}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    stopProgress?.();
    await scene.close();
  }
}
