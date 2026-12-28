// The village wall as the brain's own read judges it (collaboration S5): `wall-read.ts` reads the line from the world, picks
// its gates and finds the bot's own old wall, and the `wall` step's take-down (`wall-cut.ts`) digs it.
// With `gate`, a tree trunk stands before the column the gate would take: the gate the read picks is another, the wall built
// with it is walked through both ways, and the read then counts that standing gate as leading out (review 2026-12-28 walls SF1).
// With `takeDown`, the bot builds a dirt wall on a plot's inner edge, the server turns one cell of it to grass, and the
// take-down of that old stretch must dig every column whole (walls watch 1).
// Not covered: the land is the params' boxes, not stored rows (`wall-site.ts` `wallSite`: no houses, no others' rows), and of
// the `wall` step only the read and the take-down run, with no board claim and no "take-down due" check.
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { readBlockBox } from "#brain/building/read-block-box.ts";
import type { ActOutcome } from "#brain/body.ts";
import type { Position } from "#brain/runtime-client.ts";
import { takeDown } from "#brain/skills/wall-cut.ts";
import type { PartJob } from "#brain/skills/wall-job.ts";
import type { SkillContext } from "#brain/skills.ts";
import type { BuiltCell } from "#brain/village/notes.ts";
import { SIDES, wallLine } from "#brain/village/wall-line.ts";
import { newWallMemo } from "#brain/village/wall-memo.ts";
import { rereadForTakeDown, rereadUnits } from "#brain/village/wall-read.ts";
import type { WallContext, WallSite } from "#brain/village/wall-site.ts";
import type { PlotBox } from "../../../src/world/plots.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { setByServer } from "./server-set.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { blockName, buildLand, cellList, LIGHT_BLOCK, reach, runCells, send, SETTLE_TICKS } from "./wall-land.ts";

/** The block of the old wall, and what the server turns one of its cells into: the same soil with grass grown over it. */
const OLD_BLOCK = "dirt";
const GROWN_BLOCK = "grass_block";

/** The params, arena-local cells read as world cells (the same file runs in any lane). */
function paramsOf(arena: ArenaFrame) {
  const cell = arenaCell(arena);
  const boxes = z.array(z.strictObject({ min: cell, max: cell })).min(1);
  return z.strictObject({
    gate: z
      .strictObject({
        boxes,
        /** The home's door column, whose side of the land gets the gate. */
        door: cell,
        /** The lowest cell of the trunk, outside the line before the column the gate would take. */
        trunk: cell,
        /** The walk targets on each side of the gate, which lies on the north side. */
        inside: cell,
        outside: cell,
        /** The cells the survey must find to fill once the picked gate is left out. */
        expectCells: z.number().int().positive(),
      })
      .optional(),
    takeDown: z
      .strictObject({
        boxes,
        door: cell,
        /** The old wall: the straight run from `from` to `to`, `height` cells up from each. */
        from: cell,
        to: cell,
        height: z.number().int().positive(),
        /** The cell of the old wall the server turns to grass. */
        turned: cell,
      })
      .optional(),
  });
}

type Params = z.infer<ReturnType<typeof paramsOf>>;
type GateScene = NonNullable<Params["gate"]>;
type TakeDownScene = NonNullable<Params["takeDown"]>;

export const run: ScenarioRun = async (context) => {
  const params = paramsOf(context.arena).parse(context.scenario.params);
  if (params.gate !== undefined) return pickedGate(context, params.gate);
  if (params.takeDown !== undefined) return grownTakeDown(context, params.takeDown);
  return { status: "failed", detail: "the wall scene names neither gate nor takeDown" };
};

const failed = (detail: string): ClientCompletion => ({ status: "failed", detail });

/** A land given as boxes, with the home's door in it, as the brain's wall read takes it; `built`: the bot's noted cells. */
function wallOf(context: ScenarioContext, boxes: readonly PlotBox[], door: Position, built: readonly BuiltCell[]): { read: WallContext; site: WallSite } {
  const column = { x: door.x, z: door.z };
  const dimension = context.bot.game.dimension;
  const plot = { regionId: 1, kind: "home" as const, centre: door, landId: 1, ...boxes[0]! };
  const site: WallSite = {
    land: boxes.map((box) => ({ ...box, house: false })), line: wallLine(boxes), foreign: [], houses: [], plots: [plot],
    doors: [column], wanting: [], homeDoor: column, built,
  };
  const source = { blocksIn: (min: Position, max: Position) => readBlockBox(async (input) => ({ result: (await context.call("view_blocks", input)).result }), min, max) };
  const read: WallContext = {
    source, self: context.bot.username, dimension, at: context.bot.entity.position, home: { door, dimension, min: door, max: door },
    areas: [], claims: [], lightBlock: LIGHT_BLOCK, built,
  };
  return { read, site };
}

/** The gate the read picks past the trunk, built into the wall, walked through both ways and then still read as a way out. */
async function pickedGate(context: ScenarioContext, scene: GateScene): Promise<ClientCompletion> {
  const signal = context.signal ?? new AbortController().signal;
  const { read, site } = wallOf(context, scene.boxes, scene.door, []);
  const memo = newWallMemo();
  const readAll = () => rereadUnits(read, site, memo, () => true, signal);
  const { facts, missed } = await readAll();
  if (!facts.complete || missed.size > 0) return failed(`could not read the whole wall: ${[...missed].join(", ")}`);
  if (blockName(context.bot, scene.trunk) === "air") return failed(`no trunk stands at ${cellList([scene.trunk])}`);
  const [gate, second] = facts.gates;
  if (gate === undefined || second !== undefined) return failed(`the read picks ${facts.gates.length} gates, expected one`);
  if (Math.abs(gate.x - scene.trunk.x) + Math.abs(gate.z - scene.trunk.z) <= 1) return failed(`the ${gate.id} stands right before the trunk at ${cellList([scene.trunk])}`);
  if (gate.y === undefined) return failed(`the ${gate.id} names no row`);
  const built = await buildLand(context, scene.boxes, [{ x: gate.x, y: gate.y, z: gate.z, facing: gate.side }], SIDES, scene.expectCells);
  if (typeof built === "string") return failed(built);
  const walks = [
    { target: scene.inside, label: "inside the wall", onSide: (z: number) => z >= gate.z + 1 },
    { target: scene.outside, label: "outside, through the gate", onSide: (z: number) => z < gate.z },
    { target: scene.inside, label: "back inside, through the gate", onSide: (z: number) => z >= gate.z + 1 },
  ];
  for (const { target, label, onSide } of walks) {
    const short = await reach(context, target, label, (at) => onSide(at.z), false);
    if (short !== null) return failed(short);
  }
  const after = (await readAll()).facts.gates;
  if (after.length !== 1 || !after[0]!.standing || !after[0]!.leadsOut) return failed(`after the build the read gives ${after.map((g) => `${g.id} standing=${g.standing} leadsOut=${g.leadsOut}`).join("; ") || "no gate"}`);
  return { status: "succeeded", detail: `the read picked ${gate.id} past the trunk; walked out and in through it; it reads as a way out` };
}

/**
 * The members `takeDown` reads of a step's context: the signal, the body's position and its actions, each action sent as the
 * scene's own call. The rest of a brain's context is not there.
 */
function stepContextOf(context: ScenarioContext): SkillContext {
  const act = async (tool: string, input: Record<string, unknown>): Promise<ActOutcome> => {
    const result = (await context.call(tool, input)).result;
    return { status: result.status, error: "error" in result ? result.error : null, code: null, preempted: false, result: result as Record<string, unknown> };
  };
  const signal = context.signal ?? new AbortController().signal;
  return { signal, body: { act }, runtime: { status: async () => ({ position: context.bot.entity.position }) } } as unknown as SkillContext;
}

/** The old wall built, one cell of it turned to grass by the server, then the `wall` step's own take-down of what the read lists. */
async function grownTakeDown(context: ScenarioContext, scene: TakeDownScene): Promise<ClientCompletion> {
  const settle = async () => (await waitServerTicks(context.bot, SETTLE_TICKS, { signal: context.signal })) === "moved";
  const cells = runCells(scene.from, scene.to, scene.height);
  const refused = await send(context, OLD_BLOCK, cells, false, [], true);
  if (refused !== null) return failed(`the old wall: ${refused}`);
  const turned = await setByServer(context, scene.turned, GROWN_BLOCK);
  if (turned !== null) return failed(turned);
  let noted: readonly BuiltCell[] = cells.map((cell) => ({ ...cell, block: OLD_BLOCK }));
  const { read, site } = wallOf(context, scene.boxes, scene.door, noted);
  const memo = newWallMemo();
  const step = stepContextOf(context);
  const { facts } = await rereadForTakeDown(read, site, memo, step.signal);
  const [old, second] = facts.old;
  if (old === undefined || second !== undefined) return failed(`the read lists ${facts.old.length} old stretches, expected one`);
  const job: PartJob = {
    context: step, read, site, memo, material: "",
    part: { id: old.id, gate: false, side: "north", columns: old.columns, needs: 0, takeDown: old.cells },
    closingRefusal: async () => null,
    note: (added) => { noted = [...noted, ...added]; },
    unseen: () => {},
    forget: (gone) => { noted = noted.filter((cell) => !gone.some((dug) => dug.x === cell.x && dug.y === cell.y && dug.z === cell.z)); },
    built: () => noted,
    next: async () => undefined,
  };
  const answer = await takeDown(job, old.cells);
  const said = `${answer.status}${"detail" in answer ? `: ${answer.detail}` : ""}`;
  if (!(await settle())) return failed("the server's clock stood still after the take-down");
  const standing = cells.filter((cell) => blockName(context.bot, cell) !== "air");
  if (standing.length > 0) return failed(`the take-down of ${old.id} left ${standing.map((cell) => `${blockName(context.bot, cell)} at ${cellList([cell])}`).join("; ")}; it answered ${said}`);
  return { status: "succeeded", detail: `the take-down of ${old.id} dug every column whole, the grown cell included; ${said}` };
}
