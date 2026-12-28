// The world the `wall` step tests are built from (wall.test.ts and wall-take-down.test.ts): a member of a village over the
// fake runtime with the step runner's host wiring, and the ways to stop a step or read the wall as the watch does.
import assert from "node:assert/strict";
import { stepSchema, type Step } from "../actions.ts";
import { areaKey } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import type { BuiltCell } from "../village/notes.ts";
import { addBuiltCells, forgetBuiltCells, newWallReader, readVillageWall, type WallReader } from "../village/wall-watch.ts";
import { cellsIn, DIM, EAST_WALL, HOME, SELF, VILLAGE, wallUp, world } from "../village/wall-fixtures.test.ts";
import type { Column } from "../village/wall-line.ts";
import { markWallStale, newWallMemo, type WallMemo } from "../village/wall-memo.ts";
import { readWall } from "../village/wall-read.ts";
import type { WallFacts } from "../village/wall-runs.ts";
import { type WallContext, wallSite } from "../village/wall-site.ts";
import { contextFor } from "./skill-fixtures.test.ts";

export interface World {
  readonly runtime: FakeRuntime;
  readonly board: VillageBoard;
  readonly memo: WallMemo;
  readonly context: SkillContext;
  /** The cells the step noted as its own, one list per write. */
  readonly noted: BuiltCell[][];
  /** The cells the step placed blocks in but could not see afterwards, one list per time. */
  readonly unseen: BuiltCell[][];
  /** How often the step marked the wall stale. */
  readonly stales: () => number;
  /** The bot's wall reader as agent-memory holds it: the note's cells (a new list on every change) and the cells not yet seen. */
  readonly reader: WallReader;
  /** The cells the bot has noted as its own now. */
  readonly built: readonly BuiltCell[];
}

export function village(extra: Partial<SkillContext> = {}, runtime = world()): World {
  runtime.placesBuiltBlocks();
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memo = newWallMemo();
  const noted: BuiltCell[][] = [];
  const unseen: BuiltCell[][] = [];
  let stales = 0;
  // The host as the step runner wires it, on the real reader.
  const reader = newWallReader();
  reader.memo = memo;
  reader.home = HOME;
  const host = {
    board, memo: () => memo, stale: () => { stales += 1; markWallStale(memo); },
    keepRead: (facts: WallFacts) => { reader.facts = facts; },
    built: () => reader.built,
    noteBuilt: (cells: readonly BuiltCell[]) => { noted.push([...cells]); addBuiltCells(reader, cells); },
    forget: (cells: readonly BuiltCell[]) => { forgetBuiltCells(reader, cells); },
    unseen: (cells: readonly BuiltCell[]) => { unseen.push([...cells]); reader.unsettled = [...reader.unsettled, ...cells]; },
  };
  const context = contextFor(runtime, { self: SELF, home: () => HOME, areas: [...VILLAGE], claims: [], lightBlock: "torch", wall: host, ...extra });
  return { runtime, board, memo, context, noted, unseen, stales: () => stales, reader, get built() { return reader.built; } };
}

export function carry(runtime: FakeRuntime, ...inventory: { name: string; count: number }[]): void {
  runtime.snapshot = { ...runtime.snapshot, inventory };
}

export function set(runtime: FakeRuntime, column: Column, y: number, block: string): void {
  runtime.world.set(areaKey(column.x, y, column.z), block);
}

export const at = (runtime: FakeRuntime, x: number, y: number, z: number): string | undefined => runtime.world.get(areaKey(x, y, z));

/** The watch's read of the whole wall into the memo, as agent-memory's timer does it. */
export async function watched(w: World): Promise<WallFacts> {
  const context: WallContext = { source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: w.context.areas ?? VILLAGE, claims: [], lightBlock: "torch", built: w.built };
  for (let pass = 0; pass < 12; pass += 1) {
    const facts = await readWall(context, w.memo, pass);
    if (facts?.complete === true) return facts;
  }
  assert.fail("the wall is not complete after 12 passes");
}

/** The watch's timer pass through the bot's reader, as agent-memory runs it: cells not yet seen are settled first. */
export async function watchPass(w: World): Promise<void> {
  const input = { source: w.runtime, self: SELF, home: HOME, snapshot: { position: HOME.door, dimension: DIM }, areas: w.context.areas ?? VILLAGE, claims: [], lightBlock: "torch", periodMs: 0, log: () => undefined, keepBuilt: (cells: readonly BuiltCell[]) => { addBuiltCells(w.reader, cells); } };
  await readVillageWall(w.reader, input, 0, () => undefined);
}

export const wallStep = (fields: Record<string, unknown>): Step => stepSchema.parse({ skill: "wall", ...fields });
export const run = (w: World, step: Step): Promise<SkillResult> => runStep(step, w.context);

/** The next step, after one that was stopped: the same bot under a signal of its own; its outcome alone, as {@link runOutcome}. */
export const next = (w: World, step: Step): Promise<SkillResult> => runOutcome({ ...w, context: { ...w.context, signal: new AbortController().signal } }, step);

export type BuildCall = { blocks: { x: number; y: number; z: number; block_name: string; facing?: string }[]; remove_wrong_blocks: boolean; village_wall?: boolean };

/** The whole wall of {@link VILLAGE} as the step and the watch read it. */
const siteOf = (w: World) => wallSite({ source: w.runtime, self: SELF, dimension: DIM, at: HOME.door, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" })!;

/**
 * The new wall built: the line walled 2 high but the columns of `open`, a gate on each side of the old wall, and the old
 * east side standing, noted as the bot's own unless `note` is false.
 */
export function walledWorld(open: readonly Column[] = [], extra: Parameters<typeof village>[0] = {}, note = true): World {
  const w = village(extra);
  const left = new Set(open.map((column) => `${column.x},${column.z}`));
  wallUp(w.runtime, siteOf(w).line.filter((column) => !left.has(`${column.x},${column.z}`)));
  for (const gate of [{ x: 0, z: -10 }, { x: 11, z: -10 }]) {
    set(w.runtime, gate, 64, "oak_fence_gate");
    set(w.runtime, gate, 65, "air");
  }
  wallUp(w.runtime, EAST_WALL);
  if (note) addBuiltCells(w.reader, cellsIn(EAST_WALL));
  return w;
}

/**
 * The bot's own wall: the home's three sides (the line's columns x 9 and less) and the old east wall, 2 high, every cell
 * noted as the bot's. Its cut gate is `gate north 0,-10`.
 */
export function ownWall(w: World): void {
  const columns = [...siteOf(w).line.filter((column) => column.x <= 9), ...EAST_WALL];
  wallUp(w.runtime, columns);
  addBuiltCells(w.reader, cellsIn(columns));
}

/** The `build_structure` calls sent, each of them a wall call. */
export function buildCalls(runtime: FakeRuntime): BuildCall[] {
  const calls = runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as BuildCall);
  for (const call of calls) assert.equal(call.village_wall, true, "every build of the step is a village wall's");
  return calls;
}

/** Runs the step and returns the detail of its failure. */
export async function refused(w: World, step: Step): Promise<string> {
  const result = await run(w, step);
  assert.equal(result.status, "failed");
  return result.status === "failed" ? result.detail : "";
}

/** The next part an answer names, or why it names none: its words are held by wall-next-step.test.ts. */
const NEXT_PART = /; (?:nearest open part: [^{]*\{[^}]*\}|(?:nothing else of the wall|every (?:other open part|(?:other )?missing gate)|part of the wall could not)[^;]*)/u;

/** {@link run} without that clause: the outcome of the step alone. */
export async function runOutcome(w: World, step: Step): Promise<SkillResult> {
  const result = await run(w, step);
  return "detail" in result && result.detail !== undefined ? { ...result, detail: result.detail.replace(NEXT_PART, "") } : result;
}

/** {@link refused} without that clause. */
export const refusedOutcome = async (w: World, step: Step): Promise<string> => (await refused(w, step)).replace(NEXT_PART, "");

export const done = (detail: string): SkillResult => ({ status: "done", detail });

export const notedAt = (w: World, { x, z }: Column): BuiltCell[] => w.built.filter((cell) => cell.x === x && cell.z === z);

export type Stop = "cancel" | "death";
export const STOPS: readonly Stop[] = ["cancel", "death"];

/**
 * Stops the step while it runs `tool`: by the brain's cancel, or by a death, where the runtime cancels the running action.
 * `also`: what else happens at that moment.
 */
export function stopDuring(w: World, tool: "build_structure" | "pick_up_items", how: Stop, abort: AbortController, also: () => void = () => undefined): void {
  w.runtime.durations[tool] = 1;
  const wait = w.runtime.wait.bind(w.runtime);
  let stopped = false;
  w.runtime.wait = (actionId) => {
    if (!stopped) {
      stopped = true;
      also();
      if (how === "cancel") abort.abort();
      else w.runtime.die("zombie");
    }
    return wait(actionId);
  };
}
