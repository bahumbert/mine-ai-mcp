// Walks straight east across one floor cell of a two-high corridor (plan 2026-12-26-l7-homes Task 8, H7): the cell holds an
// open trapdoor or door, or, as controls, stone or air. Forward (or forward and sprint) is held over a run-up with the body
// centred; the run-up's start is spread over one stride, so the crossings meet the cell at every phase of a client tick.
// Each crossing is judged by the position the server holds once the body is at rest. No runtime walks here
// (`--without-runtime`): this measures the client's physics and the server, not a route. One line per case and gait:
// `case=<name> gait=<walk|sprint> crossed=<k>/<n> fell=<n> other=<n> dipped=<n> stride=<blocks> corrected=<n>`, where
// `dipped` counts crossings that went under floor height and `corrected` the server's position corrections during the walk.
// The count is a finding, not a verdict: the completion is failed only when a `stone` case does not cross every time (the
// rig cannot drive) or a block is not read back (`SETUP`); a teleport not read back, a body that never rests and a
// position the server does not give throw.
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import { createMeasureReader, type MeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Steady speeds of a vanilla player, blocks a client tick (4.317 and 5.612 blocks a second). */
const GAITS = [
  { name: "walk", sprint: false, stride: 4.317 / 20 },
  { name: "sprint", sprint: true, stride: 5.612 / 20 },
] as const;
/** Server ticks the client has to read back a block or a teleport, and to come to rest after a walk. */
const READ_BACK_TICKS = 40;
/** Server ticks one walk may take: the run-up and the cell are under 30 client ticks. */
const DRIVE_TICKS = 60;
/** A body this far under the floor cannot step back onto it (vanilla step height). */
const STEP_HEIGHT = 0.6;
/** Where the held keys are let go, past the near edge of the crossed cell. */
const RELEASE_PAST = 1.5;
/** A body at rest this far past the near edge stands wholly past the crossed cell. */
const ACROSS = 1.3;
/** `data get` answers whole numbers: thousandths of a block. */
const SERVER_SCALE = 1_000;

const paramsSchemaIn = (arena: ArenaFrame) => z.strictObject({
  /** The floor cell that is crossed; the cell under it is air, or a door's lower half. */
  gap: arenaCell(arena),
  /** Blocks from the start of a walk to the near edge of the crossed cell. */
  runUp: z.number().positive(),
  crossings: z.number().int().positive(),
  cases: z.array(z.strictObject({
    name: z.string().min(1),
    block: z.enum(["stone", "air", "oak_trapdoor", "oak_door"]),
    facing: z.enum(["north", "south", "east", "west"]).optional(),
    /** The side of the cell the open panel must be read on, seen by a body walking east. */
    side: z.enum(["behind", "ahead", "left", "right"]).optional(),
  })).min(1),
});

type Params = z.output<ReturnType<typeof paramsSchemaIn>>;
type Case = Params["cases"][number];
type Cell = Params["gap"];
type Gait = (typeof GAITS)[number];
type Outcome = "crossed" | "fell" | "other";
interface Walk { minY: number; stride: number; corrected: number }
interface Crossing extends Walk { outcome: Outcome; rest: string }

/** The side of its cell a thin box lies on, seen by a body walking east (+x): north is its left. */
function panelSide(shapes: readonly number[][] | undefined): Case["side"] {
  const [minX, , minZ, maxX, , maxZ] = shapes?.[0] ?? [0, 0, 0, 1, 1, 1];
  if (maxX! - minX! < 0.5) return minX === 0 ? "behind" : "ahead";
  if (maxZ! - minZ! < 0.5) return minZ === 0 ? "left" : "right";
  return undefined;
}

function setCommands(gap: Cell, { block, facing }: Case): string[] {
  const at = `${gap.x} ${gap.y} ${gap.z}`;
  const under = `${gap.x} ${gap.y - 1} ${gap.z}`;
  if (block === "oak_door") {
    const half = (part: string) => `oak_door[facing=${facing},hinge=left,open=true,half=${part}]`;
    return [`/setblock ${under} ${half("lower")}`, `/setblock ${at} ${half("upper")}`];
  }
  const state = block === "oak_trapdoor" ? `[facing=${facing},half=bottom,open=true]` : "";
  return [`/setblock ${under} air`, `/setblock ${at} ${block}${state}`];
}

/** Why the client does not read the crossed cell and the one under it as set, or null. */
function notAsSet(context: ScenarioContext, gap: Cell, { block, side }: Case): string | null {
  const read = context.bot.blockAt(new Vec3(gap.x, gap.y, gap.z));
  const under = context.bot.blockAt(new Vec3(gap.x, gap.y - 1, gap.z));
  const expectedUnder = block === "oak_door" ? "oak_door" : "air";
  if (read?.name !== block || under?.name !== expectedUnder) return `the client reads ${read?.name} over ${under?.name}`;
  if (side !== undefined && panelSide(read.shapes) !== side) return `the panel is not on the ${side} side: ${JSON.stringify(read.shapes)}`;
  return null;
}

/** Waits on the server's clock for a state the client reads; false when the ticks passed or the clock stood still. */
async function reads(context: ScenarioContext, state: () => boolean, ticks = READ_BACK_TICKS): Promise<boolean> {
  return (await waitServerTicks(context.bot, ticks, { signal: context.signal, until: state })) === "until";
}

/** Stands the body at rest at `x` on the near floor, centred in the corridor and facing east. */
async function standAt(context: ScenarioContext, x: number, y: number, z: number): Promise<void> {
  const { bot } = context;
  bot.chat(`/tp @s ${x.toFixed(4)} ${y} ${z.toFixed(4)} -90 0`);
  const there = () => Math.abs(bot.entity.position.x - x) < 0.001 && Math.abs(bot.entity.position.y - y) < 0.001 && bot.entity.onGround;
  if (!(await reads(context, there))) throw new Error(`the teleport to ${x.toFixed(4)} was not read back: ${bot.entity.position}`);
  await bot.lookAt(new Vec3(x + 16, y + bot.entity.height * 0.9, z), true);
}

/** Holds the gait's keys until the body is past the cell or too low to get back, then lets go. */
async function walkAcross(context: ScenarioContext, gap: Cell, { sprint }: Gait): Promise<Walk> {
  const { bot } = context;
  const floor = gap.y + 1;
  let lastX = bot.entity.position.x;
  const walk: Walk = { minY: bot.entity.position.y, stride: 0, corrected: 0 };
  const moved = () => {
    const { x, y } = bot.entity.position;
    walk.stride = Math.max(walk.stride, x - lastX);
    walk.minY = Math.min(walk.minY, y);
    lastX = x;
  };
  const corrected = () => { walk.corrected += 1; };
  bot.on("move", moved);
  bot.on("forcedMove", corrected);
  try {
    bot.setControlState("sprint", sprint);
    bot.setControlState("forward", true);
    await reads(context, () => bot.entity.position.x >= gap.x + RELEASE_PAST || bot.entity.position.y < floor - STEP_HEIGHT, DRIVE_TICKS);
  } finally {
    bot.clearControlStates();
    bot.off("move", moved);
    bot.off("forcedMove", corrected);
  }
  return walk;
}

/** Where the server holds the body, once the client's has come to rest. */
async function restingFeet(context: ScenarioContext, server: MeasureReader): Promise<[number, number, number]> {
  const { bot } = context;
  const rests = () => bot.entity.onGround && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) < 0.003;
  if (!(await reads(context, rests))) throw new Error(`the body did not come to rest: ${bot.entity.position}`);
  const readings = await server.read([0, 1, 2].map((axis) => `run data get entity @s Pos[${axis}] ${SERVER_SCALE}`), context.signal);
  if (readings.some(({ present }) => !present)) throw new Error("the server answered no Pos for the actor; is it an operator?");
  return readings.map(({ raw }) => raw / SERVER_SCALE) as [number, number, number];
}

function outcomeOf(gap: Cell, [x, y]: readonly number[]): Outcome {
  const floor = gap.y + 1;
  if (y! < floor - STEP_HEIGHT) return "fell";
  return x! >= gap.x + ACROSS && y! >= floor - 0.01 ? "crossed" : "other";
}

async function cross(context: ScenarioContext, { gap, runUp, crossings }: Params, gait: Gait, index: number, server: MeasureReader): Promise<Crossing> {
  await standAt(context, gap.x - runUp + (gait.stride * index) / crossings, gap.y + 1, gap.z + 0.5);
  const walk = await walkAcross(context, gap, gait);
  const feet = await restingFeet(context, server);
  return { ...walk, outcome: outcomeOf(gap, feet), rest: context.arena.local(feet).map((value) => value.toFixed(3)).join(",") };
}

function summary(gap: Cell, name: string, gait: Gait, walks: readonly Crossing[]): string {
  const count = (test: (walk: Crossing) => boolean) => walks.filter(test).length;
  const other = walks.find(({ outcome }) => outcome === "other");
  return `case=${name} gait=${gait.name} crossed=${count((walk) => walk.outcome === "crossed")}/${walks.length}`
    + ` fell=${count((walk) => walk.outcome === "fell")} other=${count((walk) => walk.outcome === "other")}`
    + ` dipped=${count((walk) => walk.minY < gap.y + 1 - 0.01)} stride=${Math.max(...walks.map((walk) => walk.stride)).toFixed(3)}`
    + ` corrected=${walks.reduce((total, walk) => total + walk.corrected, 0)}${other ? ` otherAt=${other.rest}` : ""}`;
}

async function crossings(context: ScenarioContext, params: Params, name: string, gait: Gait, server: MeasureReader): Promise<Crossing[]> {
  const walks: Crossing[] = [];
  for (let index = 0; index < params.crossings; index += 1) {
    walks.push(await cross(context, params, gait, index, server));
    context.progress(`${name} ${gait.name} ${index + 1}/${params.crossings}`);
  }
  return walks;
}

/** Every case with both gaits, in order. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const server = createMeasureReader({ bot: context.bot });
  const lines: string[] = [];
  let rigFailed = false;
  // A sprint needs food above 6: hundreds of sprinted crossings would use it up.
  context.bot.chat("/effect give @s saturation infinite 0 true");
  for (const hatchCase of params.cases) {
    for (const command of setCommands(params.gap, hatchCase)) context.bot.chat(command);
    if (!(await reads(context, () => notAsSet(context, params.gap, hatchCase) === null))) {
      return { status: "failed", detail: [`SETUP case=${hatchCase.name}: ${notAsSet(context, params.gap, hatchCase)}`, ...lines].join("\n") };
    }
    for (const gait of GAITS) {
      const walks = await crossings(context, params, hatchCase.name, gait, server);
      rigFailed ||= hatchCase.block === "stone" && walks.some(({ outcome }) => outcome !== "crossed");
      const line = summary(params.gap, hatchCase.name, gait, walks);
      lines.push(line);
      context.log?.(line);
    }
  }
  return { status: rigFailed ? "failed" : "succeeded", detail: lines.join("\n") };
}
