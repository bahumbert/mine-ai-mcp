// Builds a village wall the way the `wall` step does (collaboration S5, Task 17): the stretches of a land's wall line, each
// surveyed from the world with the brain's own rule, sent to build_structure, then read closed. With `route`, the gate of a
// closed ring is walked through in and out, must read shut after, and a cell inside is built from the far side with the ring kept.
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { readBlockBox } from "#brain/building/read-block-box.ts";
import type { BlockArea, Position } from "#brain/runtime-client.ts";
import { type Column, columnKey, type EdgeSide, stretches, type Stretch, wallLine } from "#brain/village/wall-line.ts";
import { lightForms } from "#brain/village/wall-read.ts";
import { type StretchState, surveyStretch } from "#brain/village/wall-survey.ts";
import type { PlotBox } from "../../../src/world/plots.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The block a stretch's missing cells are filled with, and the light the survey reads as a torch (a torch-stood column is cleared). */
const WALL_BLOCK = "cobblestone";
const LIGHT_BLOCK = "torch";
/** The read runs from the lowest box row minus READ_BELOW to the highest box row plus READ_ABOVE: wider than the wall step's
 * plot-centre rows (`wall-read.ts` `boxOfUnit`), so every row the boxes name is read. */
const READ_BELOW = 4;
const READ_ABOVE = 8;
/** Server ticks a built structure settles in before it is read again (S3: a state read again 40 game ticks later). */
const SETTLE_TICKS = 40;

/** The params, arena-local cells read as world cells (the same file runs in any lane). */
function paramsOf(arena: ArenaFrame) {
  const cell = arenaCell(arena);
  return z.strictObject({
    /** The land's boxes. */
    boxes: z.array(z.strictObject({ min: cell, max: cell })).min(1),
    /** The sides to build; all four when absent. */
    sides: z.array(z.enum(["north", "south", "east", "west"])).optional(),
    /** The cells the survey must find to fill before the build (a stretch build only): a missing or wrong count fails before anything is sent. */
    expectCells: z.number().int().positive().optional(),
    /** Present: the gate route instead of the stretches. */
    route: z
      .strictObject({
        /** The gate's block; the cell above it (the ring's upper row) is air. The ring's column at the gate is not wall. */
        gate: cell,
        /** The rows of the ring: the gate's row first, then the rows above it. */
        ringRows: z.array(z.number().int()).min(1),
        /** The navigate target inside the ring; the target outside it, past the gate; and one outside on the far side. */
        inside: cell,
        outside: cell,
        southOutside: cell,
        /** The cell inside the ring that the build from the far side places. */
        build: cell,
      })
      .optional(),
  });
}

type Params = z.infer<ReturnType<typeof paramsOf>>;

/** The run: a stretch build when the params name sides only, the gate route when they name `route`. */
export const run: ScenarioRun = async (context) => {
  const params = paramsOf(context.arena).parse(context.scenario.params);
  if (params.route !== undefined) return gateRoute(context, params, params.route);
  return buildStretches(context, params);
};

/** The read the survey judges by: the boxes' columns and their rows, one column around them, read as `view_blocks` answers. */
function readOver(context: ScenarioContext, boxes: readonly PlotBox[]): Promise<BlockArea> {
  const min: Position = { x: Math.min(...boxes.map((box) => box.min.x)) - 1, y: Math.min(...boxes.map((box) => box.min.y)) - READ_BELOW, z: Math.min(...boxes.map((box) => box.min.z)) - 1 };
  const max: Position = { x: Math.max(...boxes.map((box) => box.max.x)) + 1, y: Math.max(...boxes.map((box) => box.max.y)) + READ_ABOVE, z: Math.max(...boxes.map((box) => box.max.z)) + 1 };
  return readBlockBox(async (input) => ({ result: (await context.call("view_blocks", input)).result }), min, max);
}

/** The survey of the chosen stretches, from one read of the land. */
async function surveyOf(context: ScenarioContext, boxes: readonly PlotBox[], line: readonly Column[], chosen: readonly Stretch[]): Promise<StretchState[]> {
  const read = await readOver(context, boxes);
  return chosen.map((stretch) => surveyStretch(read, stretch, [...boxes], [...line], [], [], lightForms(LIGHT_BLOCK)));
}

/** Sends one build_structure call for these cells; null when it went through, else the refusal. `village` says the cells are a village wall. */
async function send(context: ScenarioContext, block: string, cells: readonly Position[], clearing: boolean, keep: readonly Position[], village: boolean): Promise<string | null> {
  const call = await context.call("build_structure", {
    village_wall: village,
    remove_wrong_blocks: clearing,
    ...(keep.length > 0 && { keep: keep.map(({ x, y, z }) => ({ x, y, z })) }),
    blocks: cells.map(({ x, y, z }) => ({ x, y, z, block_name: block })),
  });
  return call.result.status === "succeeded" ? null : `build_structure refused ${cells.length} ${block} cells: ${call.summary}`;
}

/** Each chosen stretch: its torches and ground cover cleared (named cells only), then its missing cells filled. */
async function buildStretches(context: ScenarioContext, params: Params): Promise<ClientCompletion> {
  const boxes: PlotBox[] = params.boxes;
  const line = wallLine(boxes);
  const sides: readonly EdgeSide[] = params.sides ?? ["north", "south", "east", "west"];
  const chosen = stretches(boxes, line, []).filter((stretch) => sides.includes(stretch.side));
  const before = await surveyOf(context, boxes, line, chosen);
  const unread = before.filter((state) => state.unread).map((state) => state.id);
  if (unread.length > 0) return { status: "failed", detail: `the wall read leaves ${unread.join("; ")} unread` };
  if (params.expectCells === undefined) return { status: "failed", detail: "the stretch build names no expectCells" };
  const needed = before.reduce((sum, state) => sum + state.fill.length, 0);
  if (needed !== params.expectCells) return { status: "failed", detail: `the survey finds ${needed} cells to fill, expected ${params.expectCells}` };
  const placed: Position[] = [];
  for (const state of before) {
    if (state.clear.length > 0) {
      const refused = await send(context, "air", state.clear, true, placed, true);
      if (refused !== null) return { status: "failed", detail: `${state.id}: ${refused}` };
    }
    if (state.fill.length > 0) {
      const refused = await send(context, WALL_BLOCK, state.fill, false, placed, true);
      if (refused !== null) return { status: "failed", detail: `${state.id}: ${refused}` };
      placed.push(...state.fill);
    }
  }
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return { status: "failed", detail: "the server's clock stood still after the build" };
  const after = await surveyOf(context, boxes, line, chosen);
  const open = after.filter((state) => state.fill.length > 0 || state.clear.length > 0 || state.gaps.length > 0 || state.unread);
  if (open.length > 0) {
    const parts = open.map((state) => `${state.id} has ${state.fill.length} to fill, ${state.clear.length} to clear, ${state.gaps.length} gaps${state.unread ? ", unread" : ""}`);
    return { status: "failed", detail: `the wall is not closed: ${parts.join("; ")}` };
  }
  const standing = after.reduce((sum, state) => sum + state.standing.length, 0);
  context.log?.(`wall_stretch ${JSON.stringify({ stretches: chosen.length, cells: placed.length, standing })}`);
  return { status: "succeeded", detail: `built ${placed.length} cells in ${chosen.length} stretches; ${standing} columns stand; the wall is closed` };
}

/** Navigates to a cell and checks the bot's feet landed on the side `onSide` names; null when it did, else why not. */
async function walk(context: ScenarioContext, target: Position, side: string, onSide: (z: number) => boolean): Promise<string | null> {
  const call = await context.call("navigate", { x: target.x, y: target.y, z: target.z, range: 1, scaffold: false });
  if (call.result.status !== "succeeded") return `navigate to ${side} (${target.x},${target.y},${target.z}) refused: ${call.summary}`;
  const z = context.bot.entity.position.z;
  return onSide(z) ? null : `the walk to ${side} ended at z ${z.toFixed(2)}`;
}

/** The gate route: the walk in and out through the gate, the gate reads shut, the walk round to the far side, then a build
 * from there into the ring, the ring kept. */
async function gateRoute(context: ScenarioContext, params: Params, route: NonNullable<Params["route"]>): Promise<ClientCompletion> {
  const boxes: PlotBox[] = params.boxes;
  const line = wallLine(boxes);
  const gate = route.gate;
  const gateColumn = columnKey({ x: gate.x, z: gate.z });
  // The ring's cells: every row of every line column; the gate column is the gate and the air above it, not wall.
  const ring = line.flatMap((column) => route.ringRows.map((y) => ({ x: column.x, y, z: column.z })));
  const walled = ring.filter((cell) => columnKey(cell) !== gateColumn);
  const farSideZ = Math.max(...boxes.map((box) => box.max.z));
  const inward = await walk(context, route.inside, "inside the ring", (z) => z > gate.z);
  if (inward !== null) return { status: "failed", detail: inward };
  const outward = await walk(context, route.outside, "outside the ring, past the gate", (z) => z < gate.z);
  if (outward !== null) return { status: "failed", detail: outward };
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return { status: "failed", detail: "the server's clock stood still after the walk" };
  const shut = gateState(context.bot, gate);
  if (shut !== "shut") return { status: "failed", detail: `the gate reads ${shut} after the walk through it` };
  const round = await walk(context, route.southOutside, "outside the ring, on the far side", (z) => z > farSideZ);
  if (round !== null) return { status: "failed", detail: round };
  // The ring goes as keep. Not red-proven: with keep=[] the far-side build still left the ring whole (run, 1/1), so the
  // ring-whole read is the check here, and the keep is not claimed to decide the outcome.
  const refused = await send(context, WALL_BLOCK, [route.build], false, ring, false);
  if (refused !== null) return { status: "failed", detail: `the build from the far side: ${refused}` };
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return { status: "failed", detail: "the server's clock stood still after the build" };
  const gaps = walled.filter((cell) => context.bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name !== WALL_BLOCK).map(({ x, y, z }) => `${x},${y},${z}`);
  if (gaps.length > 0) return { status: "failed", detail: `the ring is not whole after the build: not cobblestone at ${gaps.join("; ")}` };
  const builtName = context.bot.blockAt(new Vec3(route.build.x, route.build.y, route.build.z))?.name ?? "unloaded";
  if (builtName !== WALL_BLOCK) return { status: "failed", detail: `the inside cell reads ${builtName}, not ${WALL_BLOCK}` };
  const afterBuild = gateState(context.bot, gate);
  if (afterBuild !== "shut") return { status: "failed", detail: `the gate reads ${afterBuild} after the build from the far side` };
  return { status: "succeeded", detail: `walked in and out; the gate reads shut; walked round to the far side; ${walled.length} ring cells whole; the inside cell is built from there` };
}

/** Whether the gate cell reads a fence gate that is closed, in the bot's copy of the world (fed by the server's block updates). */
function gateState(bot: Bot, gate: Position): "shut" | "open" | "not a gate" {
  const block = bot.blockAt(new Vec3(gate.x, gate.y, gate.z));
  if (block?.name !== "oak_fence_gate") return "not a gate";
  return String(block.getProperties().open) === "true" ? "open" : "shut";
}
