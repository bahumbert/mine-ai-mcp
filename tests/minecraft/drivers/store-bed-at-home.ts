// The store-bed scene (plan 2026-12-28-fix-missing-words Task 2): by day the real Agent builds a small home (its walls and roof, the
// first build call, as `small-home.ts`), then a scripted model asks for `store_items` of the one bed the bot carries. Witnesses:
// S1 the store ends done and says the bed is out of the bag at the home; S2 a bed block stands in the room; S3 the bag holds no bed.
// Each witness says what it read. Not proven: the model's own choice (it is scripted) and where the game puts the bed in the room.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { homeLayout } from "#brain/shelter/home-shelter.ts";
import type { ScenarioContext } from "../scenario.ts";
import { reportBuildProgress } from "./build-progress.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { askBuild, buildShell, cellText, homeOf, homeParams, startListening, type Bot, type Cell, type Home, type Scene } from "./home-scene.ts";

/** The bed the bot carries, and the step and words the scripted model sends for it. */
const BED = "white_bed";
const STORE_TEXT = "store your bed in your home";
const STORE_STEP = { skill: "store_items", items: [{ item: BED }] };
/** The words S1 must find in the store's detail: the bed left the bag and stands at the home. */
const BED_OUT = "your bed is out of your bag, at your home";
/** Stall backstops of `waitFor`, in server ticks: the store, then the bed's block in the room. Not measured yet: the first run sets them. */
const STORE_TICKS = 1200;
const BED_TICKS = 400;

/** Whether a block name is a bed of any colour. */
const isBed = (name: string): boolean => name.endsWith("_bed");

/**
 * S2: a bed block stands on one of the room's cells. `nameAt` reads a cell's block name (undefined when unknown); throws with
 * the cells read when none is a bed.
 */
export function bedInRoomWitness(room: readonly Cell[], nameAt: (cell: Cell) => string | undefined): string {
  const beds = room.filter((cell) => {
    const name = nameAt(cell);
    return name !== undefined && isBed(name);
  });
  assert.ok(beds.length > 0, `S2 no bed stands in the room (${room.length} cells read)`);
  return `S2 bed in the room at ${beds.map(cellText).join(", ")}`;
}

/** S3: the bag holds no bed; throws with the beds still carried. */
export function bagWitness(carried: readonly string[]): string {
  const beds = carried.filter(isBed);
  assert.deepEqual(beds, [], `S3 a bed is still in the bag: ${beds.join(", ")}`);
  return "S3 no bed in the bag";
}

/** The store and its witnesses: the scripted model asks for the store, S1 reads its end, then S2 and S3 read the world. */
async function storeBed(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  askBuild(scene, STORE_STEP, STORE_TEXT);
  await waitFor(bot, "the store ends", STORE_TICKS, () => skillSteps(scene.events, "store_items").length >= 1, signal);
  const store = skillSteps(scene.events, "store_items")[0]!;
  assert.equal(store.outcome, "done", `S1 the store is done: ${store.detail}`);
  assert.ok(store.detail.includes(BED_OUT), `S1 the store says the bed is out of the bag at the home: ${store.detail}`);
  found.push(`S1 ${store.detail}`);
  const layout = homeLayout({ template: home.template, house: { door: home.door, facing: home.facing, materials: {} } });
  assert.ok(layout !== null, "the template has a room to put the bed in");
  const nameAt = (cell: Cell) => bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name;
  await waitFor(bot, "the bed stands in the room", BED_TICKS, () => layout.room.some((cell) => {
    const name = nameAt(cell);
    return name !== undefined && isBed(name);
  }), signal);
  found.push(bedInRoomWitness(layout.room, nameAt));
  found.push(bagWitness(bot.inventory.items().map((item) => item.name)));
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = homeParams(context.arena).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  let stopProgress: (() => void) | undefined;
  try {
    const home = homeOf(params.template, params.door, params.facing);
    stopProgress = reportBuildProgress(bot, home.plan, (reason) => context.progress(reason));
    await startListening(scene, bot, signal);
    await buildShell(scene, bot, home, found, signal);
    await storeBed(scene, bot, home, found, signal);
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
