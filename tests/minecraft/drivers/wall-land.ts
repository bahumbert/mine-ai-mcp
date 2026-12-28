// What the village wall scenes share: the survey of a land's wall line, the build of its missing cells and the walks that
// check it. `wall-stretch.ts` and `wall-reads.ts` import from here; this module imports no scene's driver.
import { readBlockBox } from "#brain/building/read-block-box.ts";
import type { BlockArea, Position } from "#brain/runtime-client.ts";
import { type Column, type EdgeSide, stretches, type Stretch, wallLine } from "#brain/village/wall-line.ts";
import { lightForms } from "#brain/village/wall-read.ts";
import { type StretchState, surveyStretch } from "#brain/village/wall-survey.ts";
import type { PlotBox } from "../../../src/world/plots.ts";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The block a stretch's missing cells are filled with, and the light the survey reads as a torch (a torch-stood column is cleared). */
export const WALL_BLOCK = "cobblestone";
export const LIGHT_BLOCK = "torch";
export const GATE_BLOCK = "oak_fence_gate";
/** The read runs from the lowest box row minus READ_BELOW to the highest box row plus READ_ABOVE: wider than the wall step's
 * plot-centre rows (`wall-read.ts` `boxOfUnit`), so every row the boxes name is read. */
const READ_BELOW = 4;
const READ_ABOVE = 8;
/** Server ticks a built structure settles in before it is read again (S3: a state read again 40 game ticks later). */
export const SETTLE_TICKS = 40;

/** The read the survey judges by: the boxes' columns and their rows, one column around them, read as `view_blocks` answers. */
function readOver(context: ScenarioContext, boxes: readonly PlotBox[]): Promise<BlockArea> {
  const min: Position = { x: Math.min(...boxes.map((box) => box.min.x)) - 1, y: Math.min(...boxes.map((box) => box.min.y)) - READ_BELOW, z: Math.min(...boxes.map((box) => box.min.z)) - 1 };
  const max: Position = { x: Math.max(...boxes.map((box) => box.max.x)) + 1, y: Math.max(...boxes.map((box) => box.max.y)) + READ_ABOVE, z: Math.max(...boxes.map((box) => box.max.z)) + 1 };
  return readBlockBox(async (input) => ({ result: (await context.call("view_blocks", input)).result }), min, max);
}

/** The survey of the chosen stretches, from one read of the land. */
export async function surveyOf(context: ScenarioContext, boxes: readonly PlotBox[], line: readonly Column[], chosen: readonly Stretch[]): Promise<StretchState[]> {
  const read = await readOver(context, boxes);
  return chosen.map((stretch) => surveyStretch(read, stretch, [...boxes], [...line], [], [], lightForms(LIGHT_BLOCK)));
}

/** The stretches of a land's line on these sides, the gate cells' columns left out of every stretch. */
export function stretchesOf(boxes: readonly PlotBox[], gates: readonly Position[], sides: readonly EdgeSide[]): Stretch[] {
  const gateColumns = gates.map((gate) => ({ x: gate.x, z: gate.z }));
  return stretches(boxes, wallLine(boxes), gateColumns).filter((stretch) => sides.includes(stretch.side));
}

/** The parts of a closed-line read that are still open: null when every stretch is closed, else what each still lacks. */
export function openParts(after: readonly StretchState[]): string | null {
  const open = after.filter((state) => state.fill.length > 0 || state.clear.length > 0 || state.gaps.length > 0 || state.unread);
  if (open.length === 0) return null;
  return open.map((state) => `${state.id} has ${state.fill.length} to fill, ${state.clear.length} to clear, ${state.gaps.length} gaps${state.unread ? ", unread" : ""}`).join("; ");
}

/** Sends one build_structure call for these cells (a gate may name its `facing`); null when it went through, else the refusal. `village` says the cells are a village wall. */
export async function send(context: ScenarioContext, block: string, cells: readonly (Position & { readonly facing?: string })[], clearing: boolean, keep: readonly Position[], village: boolean): Promise<string | null> {
  const call = await context.call("build_structure", {
    village_wall: village,
    remove_wrong_blocks: clearing,
    ...(keep.length > 0 && { keep: keep.map(({ x, y, z }) => ({ x, y, z })) }),
    blocks: cells.map(({ x, y, z, facing }) => ({ x, y, z, block_name: block, ...(facing !== undefined && { facing }) })),
  });
  return call.result.status === "succeeded" ? null : `build_structure refused ${cells.length} ${block} cells: ${call.summary}`;
}

/** What one land build placed, and how many stretches and columns it had. */
type LandBuild = { placed: Position[]; stretches: number; standing: number };

/** Builds the missing cells of a land's line on these sides: the gates first, then each chosen stretch (its torches and ground
 * cover cleared, named cells only, then its missing cells filled), one settle, then the read that must find the line closed.
 * Resolves to the failure, or to what it built. `expectCells` is the count the survey must find before anything is sent. */
export async function buildLand(context: ScenarioContext, boxes: readonly PlotBox[], gates: readonly (Position & { readonly facing?: string })[], sides: readonly EdgeSide[], expectCells: number): Promise<string | LandBuild> {
  const line = wallLine(boxes);
  const chosen = stretchesOf(boxes, gates, sides);
  const before = await surveyOf(context, boxes, line, chosen);
  const unread = before.filter((state) => state.unread).map((state) => state.id);
  if (unread.length > 0) return `the wall read leaves ${unread.join("; ")} unread`;
  const needed = before.reduce((sum, state) => sum + state.fill.length, 0);
  if (needed !== expectCells) return `the survey finds ${needed} cells to fill, expected ${expectCells}`;
  const placed: Position[] = [];
  if (gates.length > 0) {
    const refused = await send(context, GATE_BLOCK, gates, false, [], true);
    if (refused !== null) return refused;
    placed.push(...gates);
  }
  for (const state of before) {
    if (state.clear.length > 0) {
      const refused = await send(context, "air", state.clear, true, placed, true);
      if (refused !== null) return `${state.id}: ${refused}`;
    }
    if (state.fill.length > 0) {
      const refused = await send(context, WALL_BLOCK, state.fill, false, placed, true);
      if (refused !== null) return `${state.id}: ${refused}`;
      placed.push(...state.fill);
    }
  }
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return "the server's clock stood still after the build";
  const after = await surveyOf(context, boxes, line, chosen);
  const open = openParts(after);
  if (open !== null) return `the wall is not closed: ${open}`;
  const standing = after.reduce((sum, state) => sum + state.standing.length, 0);
  return { placed, stretches: chosen.length, standing };
}

/** The cells of a straight run from `from` to `to` (one axis differs), `height` cells up from each. */
export function runCells(from: Position, to: Position, height: number): Position[] {
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.z - from.z));
  const dx = Math.sign(to.x - from.x);
  const dz = Math.sign(to.z - from.z);
  const cells: Position[] = [];
  for (let step = 0; step <= steps; step++) {
    for (let up = 0; up < height; up++) cells.push({ x: from.x + dx * step, y: from.y + up, z: from.z + dz * step });
  }
  return cells;
}

/** The name of the block the bot's copy of the world holds at a cell; "unloaded" when the cell is not loaded. */
export function blockName(bot: Bot, cell: Position): string {
  return bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name ?? "unloaded";
}

/** The cells as `x,y,z` strings, for a failure detail. */
export function cellList(cells: readonly Position[]): string {
  return cells.map(({ x, y, z }) => `${x},${y},${z}`).join("; ");
}

/** Navigates to a cell: null when it arrived where `arrived` says, else why not (the refusal, or where the feet are). `digs`
 * is whether the pathfinder may dig obstructions on the way; the redo walks pass false, so a route that needs a dig fails. */
export async function reach(context: ScenarioContext, target: Position, label: string, arrived: (at: Vec3) => boolean, digs = true): Promise<string | null> {
  const call = await context.call("navigate", { x: target.x, y: target.y, z: target.z, range: 1, scaffold: false, dig: digs });
  if (call.result.status !== "succeeded") return `navigate to ${label} (${target.x},${target.y},${target.z}) refused: ${call.summary}`;
  const at = context.bot.entity.position;
  return arrived(at) ? null : `the walk to ${label} ended at ${at.x.toFixed(2)},${at.z.toFixed(2)}`;
}
