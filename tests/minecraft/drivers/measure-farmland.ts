// Farmland game facts (plan 2026-12-21-land-plots-w2-a2 Task F0: G1-G6). Server only: no fake models moisture or trampling.
// Every reading is a server-confirmed query (`execute if block` / `if entity` through acknowledgedCommand) taken after the
// world age has moved; the client only walks and jumps. Coordinates are arena-local and repeat the two scenes' geometry
// (measure-farmland-wet-rows.yaml, measure-farmland-moves.yaml): change both together.
import { setTimeout as delay } from "node:timers/promises";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import { z } from "zod";
import type { ArenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { acknowledgedCommand, type ClockContext, waitServerTicksOrStall } from "./server-commands.ts";

type Cell = readonly [number, number, number];
type Key = "forward" | "sprint" | "jump";
type Sleep = (ms: number) => Promise<void>;

/** The water row of the wet scene and the surface row the moves scene walks on. */
const W = -57;
/** G1: each cell's expected moisture after `WET_TICKS` server ticks. */
const WET_CELLS: readonly { readonly cell: Cell; readonly moisture: number }[] = [
  { cell: [4, W + 1, 0], moisture: 0 },
  { cell: [-4, W, 0], moisture: 7 },
  { cell: [0, W - 1, 4], moisture: 7 },
  { cell: [0, W - 2, -4], moisture: 0 },
  { cell: [5, W, 1], moisture: 0 },
  { cell: [1, W - 1, 5], moisture: 0 },
];
/** G2: the second source's flow reaches this cell within `PROBE_TICKS` server ticks. */
const SECOND_WATER_CELL: Cell = [11, W, 0];
const PROBE_TICKS = 40;
const WET_TICKS = 1200;
/** A walker's motion is cut at this many server ticks, when the landing never comes. */
const MOTION_TICKS = 60;
/** The item test's pick-up window (server ticks after the summon). */
const ITEM_TICKS = 40;
/** Tries per lane (the brief: a and c 20 each, b 20 jumps and 20 walks, d 5). */
const TRIES = 20;
const ITEM_TRIES = 5;
const EAST = -Math.PI / 2;
/** A player's half-width and a farmland block's height (`prismarine-physics` `playerHalfWidth`; farmland's shape in game data). */
const HALF_WIDTH = 0.3;
const FARMLAND_HEIGHT = 15 / 16;

const paramsSchema = z.strictObject({ part: z.enum(["wet", "moves"]) });

interface Lane {
  readonly name: string;
  /** Arena-local feet cell: the walker stands at its centre (x + 0.5, z + 0.5) with feet at `feet`. */
  readonly stand: Cell;
  readonly feet: number;
  readonly keys: readonly Key[];
  /** `landing`: stop on the first landing; `reachX`: stop when the walker's x reaches it (arena-local). */
  readonly stop: { readonly landing: true } | { readonly reachX: number };
  /** Farmland set back to farmland before each try. */
  readonly farm: readonly Cell[];
  /** Cells read for dirt after each try. */
  readonly read: readonly Cell[];
}

const LANES: readonly Lane[] = [
  { name: "a-stone-fall", stand: [-10, -56, 0], feet: -55, keys: ["forward"], stop: { landing: true }, farm: [[-9, -57, 0]], read: [[-9, -57, 0]] },
  { name: "a-farm-fall", stand: [-20, -56, 0], feet: -55, keys: ["forward"], stop: { landing: true }, farm: [[-19, -57, 0]], read: [[-19, -57, 0]] },
  { name: "b-jump-up", stand: [-30, -58, 0], feet: -57, keys: ["forward", "jump"], stop: { landing: true }, farm: [[-29, -57, 0]], read: [[-29, -57, 0]] },
  { name: "b-walk", stand: [-28, -57, 0], feet: -56, keys: ["forward"], stop: { reachX: -23.8 },
    farm: [[-27, -57, 0], [-26, -57, 0], [-25, -57, 0]], read: [[-27, -57, 0], [-26, -57, 0], [-25, -57, 0]] },
  { name: "c-sprint-gap", stand: [-40, -57, 0], feet: -56, keys: ["forward", "sprint", "jump"], stop: { landing: true },
    farm: [[-38, -57, 0]], read: [[-38, -57, 0]] },
];

/** The arena's world coordinates of a local cell, as the command text (`x y z`). */
function at(arena: ArenaFrame, cell: readonly number[]): string {
  return arena.world([cell[0]!, cell[1]!, cell[2]!]).join(" ");
}

/** The cell one block above a farmland cell: where its crop stands. */
function above(cell: Cell): Cell {
  return [cell[0], cell[1] + 1, cell[2]];
}

/** One answer per reading: a server-confirmed `execute if` query after the commands. */
function reading(context: ClockContext, query: string): Promise<boolean> {
  return acknowledgedCommand(context, [], query);
}

/**
 * True when a fall stopped on the cell's farmland: the feet at its top and the walker's square over its square. The
 * walker's centre may lie past the cell's edge: a fall stops on any block under the square. All in arena-local terms.
 */
export function landedOnFarmland(centre: readonly [number, number], feet: number, cell: Cell): boolean {
  const over = (at: number, low: number): boolean => at + HALF_WIDTH > low && at - HALF_WIDTH < low + 1;
  return Math.abs(feet - (cell[1] + FARMLAND_HEIGHT)) < 1e-6 && over(centre[0], cell[0]) && over(centre[1], cell[2]);
}

/** The walker's centre (arena-local x and z) and feet height. */
function localPose(bot: Bot, arena: ArenaFrame): { centre: [number, number]; feet: number } {
  const [x, y, z] = arena.local([bot.entity.position.x, bot.entity.position.y, bot.entity.position.z]);
  return { centre: [x!, z!], feet: y! };
}

/** True once the walker has moved off its placed point and is not on the ground. The teleport tick alone never counts. */
function leftGround(bot: Bot, origin: readonly [number, number]): boolean {
  const moved = Math.hypot(bot.entity.position.x - origin[0], bot.entity.position.z - origin[1]) >= 0.1;
  return moved && bot.entity.onGround !== true;
}

function releaseAll(bot: Bot): void {
  for (const key of ["forward", "sprint", "jump"] as const) bot.setControlState(key, false);
}

/** One try of a lane: where its walker's fall stopped (arena-local centre), whether that was on its cell, and which read cells trampled. */
interface LaneTry {
  readonly landed: boolean;
  readonly onCell: boolean;
  readonly centre?: readonly [number, number];
  readonly feet: readonly number[];
  readonly trampled: readonly string[];
}

/** A lane's counts: tries, landings, tries that ended on their cell, and tries that trampled. */
export interface LaneTally {
  tries: number;
  landed: number;
  onCell: number;
  trampled: number;
}

/** One try of a walk lane: restore the farmland and its crop, place the walker, move, read the cells. */
async function walkTry(context: ClockContext & { readonly arena: ArenaFrame }, lane: Lane): Promise<LaneTry> {
  const { bot, arena } = context;
  const restore = lane.farm.flatMap((cell) => [`setblock ${at(arena, cell)} farmland`, `setblock ${at(arena, above(cell))} wheat[age=0]`]);
  const feetAt = arena.world([lane.stand[0] + 0.5, lane.feet, lane.stand[2] + 0.5]);
  const placed = await acknowledgedCommand(context, [...restore, `tp @s ${feetAt.join(" ")}`], `if block ${at(arena, lane.farm[0]!)} farmland`);
  if (!placed) throw new Error(`${lane.name}: farmland restore or placement failed`);
  await bot.look(EAST, 0, true);
  // A walk lane stops at its reach (world x); a fall or jump lane at its first landing.
  const reachX = "reachX" in lane.stop ? arena.world([lane.stop.reachX, 0, 0])[0] : undefined;
  const origin: readonly [number, number] = [feetAt[0]!, feetAt[2]!];
  const motion: { airborne: boolean; last: [number, number]; landing?: { centre: [number, number]; feet: number } } =
    { airborne: false, last: [lane.stand[0] + 0.5, lane.stand[2] + 0.5] };
  // The landing is sampled on every physics tick. The physics stops a fall (y) before it moves the walker sideways
  // (`prismarine-physics` `moveEntity`), so the fall was stopped at the tick before's x and z.
  const onTick = (): void => {
    if (leftGround(bot, origin)) {
      motion.airborne = true;
      bot.setControlState("jump", false);
    }
    const now = localPose(bot, arena);
    if (motion.airborne && motion.landing === undefined && bot.entity.onGround === true) {
      motion.landing = { centre: motion.last, feet: now.feet };
      releaseAll(bot);
    }
    motion.last = now.centre;
  };
  // The teleport leaves the walker just over its block: it stands first, so every try starts the same way.
  await waitServerTicksOrStall(context, MOTION_TICKS, () => bot.entity.onGround === true);
  bot.on("physicsTick", onTick);
  try {
    for (const key of lane.keys) bot.setControlState(key, true);
    await waitServerTicksOrStall(context, MOTION_TICKS, () => (reachX !== undefined ? bot.entity.position.x >= reachX : motion.landing !== undefined));
  } finally {
    bot.off("physicsTick", onTick);
    releaseAll(bot);
  }
  const { x, y, z } = bot.entity.position;
  const trampled: string[] = [];
  for (const cell of lane.read) {
    if (await reading(context, `if block ${at(arena, cell)} dirt`)) trampled.push(at(arena, cell));
  }
  const { landing } = motion;
  const reached = reachX !== undefined ? x >= reachX : landing !== undefined && landedOnFarmland(landing.centre, landing.feet, lane.read[0]!);
  return {
    landed: landing !== undefined,
    onCell: reached,
    ...(landing !== undefined && { centre: landing.centre }),
    feet: [x, y, z].map((n) => Math.round(n * 1000) / 1000),
    trampled,
  };
}

/** The item test (G6): summon a wheat seed beside the walker on farmland, let 40 server ticks pass, read whether it lies there. */
async function itemTry(context: ClockContext & { readonly arena: ArenaFrame }): Promise<boolean> {
  const { arena } = context;
  const itemCell: Cell = [-50, W - 1, 0];
  const itemAt = arena.world([itemCell[0] + 0.5, W, itemCell[2] + 0.5]);
  const walkerAt = arena.world([-48.5, -56, 0.5]);
  const near = `@e[type=minecraft:item,distance=..1.5,x=${itemAt[0]},y=${itemAt[1]},z=${itemAt[2]}]`;
  const summoned = await acknowledgedCommand(context, [
    `kill @e[type=minecraft:item,distance=..4]`,
    `tp @s ${walkerAt.join(" ")}`,
    `summon minecraft:item ${itemAt.join(" ")} {Item:{id:"minecraft:wheat_seeds",count:1}}`,
  ], `if entity ${near}`);
  if (!summoned) throw new Error("item test: the summon did not happen");
  await waitServerTicksOrStall(context, ITEM_TICKS);
  return reading(context, `if entity ${near}`);
}

export interface Verdict {
  readonly status: "succeeded" | "failed";
  readonly reason: string;
}

/** The lanes G4 says never trample (jump up, walk). The other lanes' trample rates are reported, whatever they are. */
const UNTRAMPLED_LANES: ReadonlySet<string> = new Set(["b-jump-up", "b-walk"]);

/**
 * G3-G6 verdict. Every try of every lane reached its cell, so each rate counts tries that met the farmland; no try of
 * a b lane trampled. A missing lane fails, so no run passes on tries it did not make.
 */
export function movesVerdict(lanes: Readonly<Record<string, LaneTally | undefined>>): Verdict {
  for (const { name } of LANES) {
    const lane = lanes[name];
    if (lane === undefined) return { status: "failed", reason: `${name}: no tries measured` };
    if (lane.onCell !== lane.tries) return { status: "failed", reason: `${name}: ${lane.tries - lane.onCell} of ${lane.tries} tries did not reach their cell` };
    if (UNTRAMPLED_LANES.has(name) && lane.trampled > 0) return { status: "failed", reason: `${name}: ${lane.trampled} of ${lane.tries} tries trampled the farmland` };
  }
  return { status: "succeeded", reason: "every try reached its cell; no b try trampled" };
}

/** G3-G6 measured: counts per lane (with the misses), and the item tests. */
async function runMoves(context: ClockContext & { readonly arena: ArenaFrame }): Promise<Record<string, unknown>> {
  const lanes: Record<string, LaneTally> = {};
  const misses: Record<string, LaneTry[]> = {};
  for (const lane of LANES) {
    const tally: LaneTally = { tries: 0, landed: 0, onCell: 0, trampled: 0 };
    lanes[lane.name] = tally;
    misses[lane.name] = [];
    for (let i = 0; i < TRIES; i++) {
      const result = await walkTry(context, lane);
      tally.tries++;
      if (result.landed) tally.landed++;
      if (result.onCell) tally.onCell++; else misses[lane.name]!.push(result);
      if (result.trampled.length > 0) tally.trampled++;
    }
  }
  let picked = 0;
  for (let i = 0; i < ITEM_TRIES; i++) {
    if (!(await itemTry(context))) picked++;
  }
  return { lanes, misses, item: { tries: ITEM_TRIES, picked, stillThere: ITEM_TRIES - picked } };
}

/** G1 and G2 one cell: its exact moisture reading, or else the first other value it holds (a miss is diagnosed only now). */
async function readMoisture(context: ClockContext & { readonly arena: ArenaFrame }, cell: Cell, expected: number): Promise<{ exact: boolean; actual: string }> {
  const { arena } = context;
  if (await reading(context, `if block ${at(arena, cell)} farmland[moisture=${expected}]`)) return { exact: true, actual: String(expected) };
  for (let m = 0; m <= 7; m++) {
    if (m !== expected && await reading(context, `if block ${at(arena, cell)} farmland[moisture=${m}]`)) return { exact: false, actual: String(m) };
  }
  return { exact: false, actual: "other" };
}

/** G1 and G2: one reading each after the waits, every cell read by its exact expected moisture. */
async function runWet(context: ClockContext & { readonly arena: ArenaFrame }): Promise<{ pass: boolean; detail: Record<string, unknown> }> {
  const { bot, arena } = context;
  const ageStart = bot.time.age;
  await waitServerTicksOrStall(context, PROBE_TICKS);
  const secondWater = await reading(context, `if block ${at(arena, SECOND_WATER_CELL)} water`);
  await waitServerTicksOrStall(context, WET_TICKS - PROBE_TICKS);
  const cells: { cell: number[]; expected: number; exact: boolean; actual: string }[] = [];
  for (const { cell, moisture } of WET_CELLS) {
    const { exact, actual } = await readMoisture(context, cell, moisture);
    cells.push({ cell: [...cell], expected: moisture, exact, actual });
  }
  const pass = secondWater && cells.every((c) => c.exact);
  return { pass, detail: { part: "wet", serverTicks: bot.time.age - ageStart, secondWaterAt11: secondWater, cells } };
}

/** The scene's driver: `wet` measures G1 and G2 (its pass is their exact readings); `moves` measures G3-G6 (its pass is `movesVerdict`). */
export async function run(context: ScenarioContext, sleep: Sleep = delay, now: () => number = monotonicNow): Promise<ClientCompletion> {
  const { part } = paramsSchema.parse(context.scenario.params);
  if (!context.arena) throw new Error("Missing arena frame");
  const clock: ClockContext & { readonly arena: ArenaFrame } = { bot: context.bot, signal: context.signal, arena: context.arena, wait: sleep, now };
  if (part === "wet") {
    const wet = await runWet(clock);
    return { status: wet.pass ? "succeeded" : "failed", detail: JSON.stringify(wet.detail) };
  }
  const moves = await runMoves(clock);
  const verdict = movesVerdict(moves.lanes as Record<string, LaneTally>);
  return { status: verdict.status, detail: JSON.stringify({ part: "moves", ...moves, verdict }) };
}
