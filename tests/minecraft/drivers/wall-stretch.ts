// Builds a village wall from the brain's own line and survey (collaboration S5, Task 17): the stretches of a land's wall line,
// each surveyed from the world, sent to build_structure as `village_wall`, then read closed. With `route`, the gate of a
// closed ring is walked through in and out, must read shut after, and a cell inside is built from the far side with the ring kept.
// With `redo`, a walled square gets a plot beside it with its own line and gate, a run of the square's old side is dug, and the
// walks across the old side and through the new gate are checked (plan 2026-12-23-collab-s5-walls Task 21).
// Not covered, the `wall` step itself (`brain/src/skills/wall-build.ts`) is not run: its gates' facing, its walk to a part, its
// `pick_up_items`, its closing check, claims and houses in the survey (both empty here) and a take-down from the noted cells.
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { Position } from "#brain/runtime-client.ts";
import { columnKey, SIDES, wallLine } from "#brain/village/wall-line.ts";
import type { PlotBox } from "../../../src/world/plots.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { buildLand, GATE_BLOCK, openParts, reach, send, SETTLE_TICKS, stretchesOf, surveyOf, WALL_BLOCK } from "./wall-land.ts";

/** The params, arena-local cells read as world cells (the same file runs in any lane). */
function paramsOf(arena: ArenaFrame) {
  const cell = arenaCell(arena);
  const box = z.strictObject({ min: cell, max: cell });
  return z.strictObject({
    /** The land's boxes: a stretch build or a gate route names them; the redo scene names its own. */
    boxes: z.array(box).min(1).optional(),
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
    /** Present: the redo scene (a plot added beside a walled square) instead of the stretches. */
    redo: z
      .strictObject({
        /** The square before the plot, its gates, and the cells its line needs (the stretch count check). */
        oldBoxes: z.array(box).min(1),
        oldGates: z.array(cell),
        oldCells: z.number().int().positive(),
        /** The square and the new plot, the new plot's gates, and the cells the union's new line needs. */
        newBoxes: z.array(box).min(1),
        newGates: z.array(cell),
        newCells: z.number().int().positive(),
        /** The old side dug: the straight run from `from` to `to`, `height` cells up from each (air skipped). */
        takeDown: z.strictObject({ from: cell, to: cell, height: z.number().int().positive() }),
        /** The cells of the dig that must stand before it: the run's cells less the air (the old gate among them). */
        takeDownCells: z.number().int().positive(),
        /** The walk targets: inside the new plot (from the square and from outside), outside the new plot past its gate,
         * and inside the old square. */
        newInside: cell,
        outside: cell,
        oldInside: cell,
      })
      .optional(),
  });
}

type Params = z.infer<ReturnType<typeof paramsOf>>;
type Redo = NonNullable<Params["redo"]>;

/** The run: a stretch build when the params name sides only, the gate route when they name `route`, the redo scene for `redo`. */
export const run: ScenarioRun = async (context) => {
  const params = paramsOf(context.arena).parse(context.scenario.params);
  if (params.redo !== undefined) return redoScene(context, params.redo);
  if (params.boxes === undefined) return { status: "failed", detail: "the wall scene names no boxes" };
  if (params.route !== undefined) return gateRoute(context, params.boxes, params.route);
  return buildStretches(context, params.boxes, params);
};

/** Each chosen stretch of the params' land: built as a stretch build, the detail of the run. */
async function buildStretches(context: ScenarioContext, boxes: readonly PlotBox[], params: Params): Promise<ClientCompletion> {
  if (params.expectCells === undefined) return { status: "failed", detail: "the stretch build names no expectCells" };
  const built = await buildLand(context, boxes, [], params.sides ?? SIDES, params.expectCells);
  if (typeof built === "string") return { status: "failed", detail: built };
  context.log?.(`wall_stretch ${JSON.stringify({ stretches: built.stretches, cells: built.placed.length, standing: built.standing })}`);
  return { status: "succeeded", detail: `built ${built.placed.length} cells in ${built.stretches} stretches; ${built.standing} columns stand; the wall is closed` };
}

/** Navigates to a cell and checks the bot's feet landed on the side `onSide` names; null when it did, else why not. */
function walk(context: ScenarioContext, target: Position, side: string, onSide: (z: number) => boolean): Promise<string | null> {
  return reach(context, target, side, (at) => onSide(at.z));
}

/** The cells of a straight run from `from` to `to` (one axis differs), `height` cells up from each. */
function runCells(from: Position, to: Position, height: number): Position[] {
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
function blockName(bot: Bot, cell: Position): string {
  return bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name ?? "unloaded";
}

/** The cells as `x,y,z` strings, for a failure detail. */
function cellList(cells: readonly Position[]): string {
  return cells.map(({ x, y, z }) => `${x},${y},${z}`).join("; ");
}

/** The redo scene: the square built, the new plot's line built from inside it (the walk into it through the square's gate),
 * the walk out through the new gate and back in, the square's old side dug, then the walks across the dug side and back.
 * Every redo walk passes `digs` false, so a route that needs a dig to pass is refused or ends short. Red checks: the line
 * reads closed after each build; before the dig the old side holds `takeDownCells` cells with the old gate among them; after
 * it every cut cell reads air; the new gate reads shut after the walks and the line reads closed. */
async function redoScene(context: ScenarioContext, redo: Redo): Promise<ClientCompletion> {
  const gate = redo.newGates[0];
  if (gate === undefined) return { status: "failed", detail: "the redo names no new gate" };
  const oldGate = redo.oldGates[0];
  if (oldGate === undefined) return { status: "failed", detail: "the redo names no old gate" };
  const oldX = redo.takeDown.from.x;
  const square = await buildLand(context, redo.oldBoxes, redo.oldGates, SIDES, redo.oldCells);
  if (typeof square === "string") return { status: "failed", detail: `the square: ${square}` };
  const into = await reach(context, redo.newInside, "the new plot through the square's gate", (at) => at.x > oldX, false);
  if (into !== null) return { status: "failed", detail: into };
  const added = await buildLand(context, redo.newBoxes, redo.newGates, SIDES, redo.newCells);
  if (typeof added === "string") return { status: "failed", detail: `the new plot's line: ${added}` };
  const out = await reach(context, redo.outside, "outside the new plot", (at) => at.x > gate.x, false);
  if (out !== null) return { status: "failed", detail: `past the new gate: ${out}` };
  const back = await reach(context, redo.newInside, "the new plot from outside", (at) => at.x < gate.x, false);
  if (back !== null) return { status: "failed", detail: `through the new gate: ${back}` };
  // The old side's cells: the run's computed cells, air skipped. The count and the old gate are checked before the dig.
  const cut = runCells(redo.takeDown.from, redo.takeDown.to, redo.takeDown.height);
  const oldSide = cut.filter((cell) => blockName(context.bot, cell) !== "air");
  if (oldSide.length !== redo.takeDownCells) return { status: "failed", detail: `the old side holds ${oldSide.length} cells to dig, expected ${redo.takeDownCells}` };
  if (!oldSide.some((cell) => cell.x === oldGate.x && cell.y === oldGate.y && cell.z === oldGate.z)) return { status: "failed", detail: "the old gate is not among the old side's cells" };
  const oldGateName = blockName(context.bot, oldGate);
  if (oldGateName !== GATE_BLOCK) return { status: "failed", detail: `the old gate reads ${oldGateName} before the dig, not ${GATE_BLOCK}` };
  const dug = await send(context, "air", oldSide, true, [], true);
  if (dug !== null) return { status: "failed", detail: `the old side's dig: ${dug}` };
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return { status: "failed", detail: "the server's clock stood still after the dig" };
  const standing = cut.filter((cell) => blockName(context.bot, cell) !== "air");
  if (standing.length > 0) return { status: "failed", detail: `the old side still stands after the dig, not air at ${cellList(standing)}` };
  const inOld = await reach(context, redo.oldInside, "the old land", (at) => at.x < oldX, false);
  if (inOld !== null) return { status: "failed", detail: `across the dug old side: ${inOld}` };
  const across = await reach(context, redo.newInside, "the new plot from the old land", (at) => at.x > oldX, false);
  if (across !== null) return { status: "failed", detail: `from the old land: ${across}` };
  if ((await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) !== "moved") return { status: "failed", detail: "the server's clock stood still after the walks" };
  const shut = gateState(context.bot, gate);
  if (shut !== "shut") return { status: "failed", detail: `the new gate reads ${shut} after the walks` };
  const closed = await surveyOf(context, redo.newBoxes, wallLine(redo.newBoxes), stretchesOf(redo.newBoxes, redo.newGates, SIDES));
  const open = openParts(closed);
  if (open !== null) return { status: "failed", detail: `the new line is not closed after the walks: ${open}` };
  return { status: "succeeded", detail: `the square's gate and the new gate walked through; ${oldSide.length} old cells dug; walked from the old land to the new plot; the line reads closed` };
}

/** The gate route: the walk in and out through the gate, the gate reads shut, the walk round to the far side, then a build
 * from there into the ring, the ring kept. */
async function gateRoute(context: ScenarioContext, boxes: readonly PlotBox[], route: NonNullable<Params["route"]>): Promise<ClientCompletion> {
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
  if (block?.name !== GATE_BLOCK) return "not a gate";
  return String(block.getProperties().open) === "true" ? "open" : "shut";
}
