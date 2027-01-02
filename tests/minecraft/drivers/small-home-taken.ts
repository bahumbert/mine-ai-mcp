// The taken-spot scene: the real Agent is asked to build a small home at a door where a house already stands (its 18 wall cells
// are cobblestone, in the scene's fill rows, and no door is there), with the bag of 26 full blocks and an iron pickaxe. The build
// must not dig or build over the standing house. Preconditions, before the step: the 18 wall cells hold cobblestone, the bag holds
// its 26 blocks and the pickaxe. Witnesses, in this order: no block update of the step changed a wall cell; W every one of the 18
// wall cells still holds cobblestone; the build step ended failed with "a house already stands at"; the bag still holds its 26
// blocks; the bot holds no protected region. The checks that read no server are pure functions, exported for
// `small-home-taken.test.ts`.
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import type { ScenarioContext } from "../scenario.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { reportBuildProgress } from "./build-progress.ts";
import { askBuild, cellText, homeOf, homeParams, startListening, type Bot, type Cell, type Home, type Scene } from "./home-scene.ts";

/** The build step's bound, in server ticks: the at-hand scene's first build, 4 times its longest measured span. */
const BUILD_TICKS = 1440;
/** The text the scripted model sends with the step. */
const BUILD_TEXT = "build your small home here";
/** The wall cells' block the scene fills them with. */
const WALL_BLOCK = "cobblestone";
/** The full blocks of the bag, and how many the bag holds at the start: 26, one less than the at-hand scene's 27. */
const BAG_BLOCKS: readonly string[] = ["dirt", "cobblestone", "netherrack"];
const BAG_COUNT = 26;
/** The words a refusal of a taken spot carries (`taken-site.ts`). */
const TAKEN_TEXT = "a house already stands at";

/** A cell read by `cellsAt`: what the block is and whether its chunk is loaded. */
export interface CellRead {
  readonly loaded: boolean;
  readonly name: string;
}

/** The 18 wall cells of the home's plan, in plan order: the cells at the door's two heights that are walls. */
export function takenWallCells(home: Home): Cell[] {
  return home.plan.cells
    .filter((cell) => cell.role === "wall" && (cell.y === home.door.y || cell.y === home.door.y + 1))
    .map(({ x, y, z }) => ({ x, y, z }));
}

/** Witness W: the first wall cell that does not hold cobblestone, named; null when every wall cell does. */
export function wallWitnessFailure(cells: readonly Cell[], reads: readonly CellRead[]): string | null {
  for (const [index, cell] of cells.entries()) {
    const read = reads[index];
    if (read === undefined || !read.loaded) return `witness walls: the wall cell ${cellText(cell)} is not loaded`;
    if (read.name !== WALL_BLOCK) return `witness walls: the wall cell ${cellText(cell)} holds ${read.name}, not ${WALL_BLOCK}`;
  }
  return null;
}

/** Witness W during the step: a block update that gives a wall cell another block, named; null when the update is none of that. */
export function wallChangeFailure(walls: ReadonlySet<string>, cell: Cell, name: string): string | null {
  return walls.has(cellText(cell)) && name !== WALL_BLOCK ? `witness walls: the wall cell ${cellText(cell)} held ${name} during the step, not ${WALL_BLOCK}` : null;
}

/** Witness step: the build ended failed, and its detail says a house already stands there; null when it does. */
export function takenStepFailure(outcome: string, detail: string): string | null {
  if (outcome !== "failed") return `witness step: the build ended ${outcome}, not failed: ${detail}`;
  return detail.includes(TAKEN_TEXT) ? null : `witness step: the failure does not say "${TAKEN_TEXT}": ${detail}`;
}

/** Witness bag: the carried full blocks still number BAG_COUNT; null when they do. */
export function bagFailure(items: readonly { readonly name: string; readonly count: number }[]): string | null {
  const held = items.filter((item) => BAG_BLOCKS.includes(item.name)).reduce((sum, item) => sum + item.count, 0);
  return held === BAG_COUNT ? null : `witness bag: the bot holds ${held} of its ${BAG_COUNT} blocks`;
}

/** Precondition: the bot carries an iron pickaxe, without which the old code digs nothing; null when it does. */
export function pickaxeFailure(items: readonly { readonly name: string }[]): string | null {
  return items.some((item) => item.name === "iron_pickaxe") ? null : "no iron_pickaxe in the bag";
}

/** Throws the failure, if there is one: a witness's failure ends the scene and names what it found. */
function check(failure: string | null): void {
  if (failure !== null) throw new Error(failure);
}

/** A precondition the scene needs before its step: a failure names the fixture that is missing, so it is not read as a fault of the build. */
function precondition(about: string, failure: string | null): void {
  if (failure !== null) throw new Error(`precondition (${about}): ${failure}`);
}

/** The whole scene: the listening, the preconditions, the build step, then the witnesses in order; each pushes what it read to `found`. */
async function runTaken(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  await startListening(scene, bot, signal);
  const cells = takenWallCells(home);
  const walls = new Set(cells.map(cellText));
  precondition("the standing house", wallWitnessFailure(cells, await scene.runtime.cellsAt(cells)));
  precondition("the bag", bagFailure(bot.inventory.items()));
  precondition("the bag", pickaxeFailure(bot.inventory.items()));

  // The server's block updates during the step: a wall cell dug or built over is seen here, whatever the bag holds at the end.
  let changed: string | null = null;
  const onBlock = (_old: unknown, block: { readonly name: string; readonly position: Cell }) => {
    changed ??= wallChangeFailure(walls, block.position, block.name);
  };
  bot.on("blockUpdate", onBlock);
  try {
    askBuild(scene, home.step, BUILD_TEXT);
    await waitFor(bot, "the build step ends", BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 1, signal);
  } finally {
    bot.removeListener("blockUpdate", onBlock);
  }
  const step = skillSteps(scene.events, "build")[0]!;

  check(changed);
  check(wallWitnessFailure(cells, await scene.runtime.cellsAt(cells)));
  found.push(`W ${cells.length} wall cells hold ${WALL_BLOCK}, none changed in the step`);

  check(takenStepFailure(step.outcome, step.detail));
  found.push(`step ${step.outcome}: ${step.detail}`);

  check(bagFailure(bot.inventory.items()));
  found.push(`bag holds its ${BAG_COUNT} blocks`);

  const regions = await scene.runtime.protectedRegions();
  check(regions.length === 0 ? null : `witness regions: the bot holds ${regions.length} protected region(s) after the refusal`);
  found.push("regions none");
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = homeParams(context.arena).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot or sign of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  let stopProgress: (() => void) | undefined;
  try {
    const home = homeOf(params.template, params.door, params.facing);
    // The house is laid from one cell: without its blocks the trial's stall rule reads that as standing still.
    stopProgress = reportBuildProgress(bot, home.plan, (reason) => context.progress(reason));
    await runTaken(scene, bot, home, found, signal);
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
