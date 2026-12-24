// The walks around a door that stands with no wall beside it (plan 2026-12-24-door-first-a2 Task 9): each case sets the door,
// puts the Actor on its start cell and walks to its end cell, and every case runs whatever the earlier ones did. The first line
// of the detail holds the door's collision box as the client reads it; then one line per case:
// `case=<name> result=<ok|elsewhere|fell|error code> end=<arena cell> crossed=<yes|no>[ fell=<yes|no>]`. A fixture the client
// does not read back ends the run with a `SETUP` detail: such a run is no measure, it is run again.
//
// Forgetting the last case's failed edges: a navigator keeps a twice-failed edge for 10 minutes and drops it early only when
// that edge succeeds or when a run sees the bot 4 or more blocks away (`orchestration/failed-edges.ts`, `noteBotAt` in
// `navigation-run.ts`), so before each case the Actor is teleported to a far pad and walks two cells along it (+z).
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks the client has to read back what the server was asked to set. */
const READ_BACK_TICKS = 40;
/** How far along the far pad the walk that forgets the failed edges goes. */
const PAD_WALK_CELLS = 2;

const paramsSchemaIn = (arena: ArenaFrame) => z.strictObject({
  /** The door's lower cell. */
  door: arenaCell(arena),
  open: z.boolean(),
  /** A cell of the far pad, `PAD_WALK_CELLS` of pad ahead of it along +z. */
  pad: arenaCell(arena),
  /** Walks over the door's top: the lowest feet height that is still on top. A sample under it is a fall. */
  minTopY: z.number().optional(),
  cases: z.array(z.strictObject({ name: z.string().min(1), from: arenaCell(arena), to: arenaCell(arena) })).min(1),
});

type Params = z.output<ReturnType<typeof paramsSchemaIn>>;
type DoorCase = Params["cases"][number];
type Cell = DoorCase["from"];

/** The block a position's feet are in (a height may read a hair under its whole number). */
const feetCell = ({ x, y, z }: Cell): Cell => ({ x: Math.floor(x), y: Math.floor(y + 0.01), z: Math.floor(z) });
const sameCell = (a: Cell, b: Cell): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
const yesNo = (value: boolean): string => (value ? "yes" : "no");

function shownCell(context: ScenarioContext, { x, y, z }: Cell): string {
  return context.arena.local([x, y, z]).join(",");
}

/** Send the commands and wait, on the server's clock, until the client reads their effect; else why it does not. */
async function arrange(context: ScenarioContext, commands: readonly string[], missing: () => string | null): Promise<string | null> {
  for (const command of commands) context.bot.chat(command);
  const waited = await waitServerTicks(context.bot, READ_BACK_TICKS, { signal: context.signal, until: () => missing() === null });
  return waited === "stalled" ? "the server's clock stood still" : missing();
}

const teleportCommand = ({ x, y, z }: Cell): string => `/tp @s ${x + 0.5} ${y} ${z + 0.5}`;

/** Why the Actor does not stand in `cell`, or null. */
function notStandingIn(context: ScenarioContext, cell: Cell): string | null {
  const feet = feetCell(context.bot.entity.position);
  return sameCell(feet, cell) ? null : `the teleport to ${shownCell(context, cell)} was not read back, the Actor is in ${shownCell(context, feet)}`;
}

const doorHalves = (door: Cell) => [{ half: "lower", cell: door }, { half: "upper", cell: { ...door, y: door.y + 1 } }] as const;

/** Why the client does not read both halves of the door as set, or null. */
function doorNotRead(context: ScenarioContext, door: Cell, open: boolean): string | null {
  for (const { half, cell } of doorHalves(door)) {
    const block = context.bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    const state = block?.getProperties();
    if (block?.name !== "oak_door" || state?.facing !== "north" || state.hinge !== "left" || state.open !== open || state.half !== half) {
      return `the door's ${half} half was not read back, the client reads ${block?.name ?? "no block"} ${JSON.stringify(state ?? {})}`;
    }
  }
  return null;
}

/** Walk the far pad, then set the door and stand the Actor on the case's start; why the case cannot be measured, or null. */
async function prepareCase(context: ScenarioContext, { door, open, pad }: Params, { from }: DoorCase): Promise<string | null> {
  const onPad = await arrange(context, [teleportCommand(pad)], () => notStandingIn(context, pad));
  if (onPad !== null) return onPad;
  const padWalk = await context.call("navigate", { ...pad, z: pad.z + PAD_WALK_CELLS, range: 0 });
  if (padWalk.result.status !== "succeeded") return `the walk along the pad did not succeed: ${padWalk.summary} ${JSON.stringify(padWalk.result)}`;
  const setBlocks = doorHalves(door).map(({ half, cell }) =>
    `/setblock ${cell.x} ${cell.y} ${cell.z} oak_door[facing=north,hinge=left,open=${open},half=${half}]`);
  return arrange(context, [...setBlocks, teleportCommand(from)], () => doorNotRead(context, door, open) ?? notStandingIn(context, from));
}

/** One walk, watched: whether it reached its cell, and whether the body was in (or over) the door's cell on the way. */
async function walkCase(context: ScenarioContext, { door, minTopY }: Params, { name, to }: DoorCase): Promise<{ line: string; ok: boolean }> {
  const { bot } = context;
  let crossed = false;
  let fell = false;
  const sample = () => {
    const at = bot.entity.position;
    if (minTopY === undefined) {
      crossed ||= sameCell(feetCell(at), door);
      return;
    }
    crossed ||= Math.floor(at.x) === door.x && Math.floor(at.z) === door.z && at.y >= minTopY;
    fell ||= at.y < minTopY;
  };
  bot.on("move", sample);
  const { result } = await context.call("navigate", { ...to, range: 0 }).finally(() => bot.off("move", sample));
  const end = feetCell(bot.entity.position);
  let outcome = sameCell(end, to) ? "ok" : "elsewhere";
  if (result.status !== "succeeded") outcome = ("error" in result ? /\[([A-Z0-9_]+)\]/u.exec(result.error ?? "")?.[1] : undefined) ?? result.status;
  else if (outcome === "ok" && fell) outcome = "fell";
  const onTop = minTopY === undefined ? "" : ` fell=${yesNo(fell)}`;
  return { line: `case=${name} result=${outcome} end=${shownCell(context, end)} crossed=${yesNo(crossed)}${onTop}`, ok: outcome === "ok" };
}

/** Every case in order; failed when any is not `ok`. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const lines: string[] = [];
  let failed = false;
  for (const doorCase of params.cases) {
    const unready = await prepareCase(context, params, doorCase);
    if (unready !== null) return { status: "failed", detail: [`SETUP case=${doorCase.name}: ${unready}`, ...lines].join("\n") };
    if (lines.length === 0) {
      const { x, y, z } = params.door;
      lines.push(`door open=${params.open} box=${JSON.stringify(context.bot.blockAt(new Vec3(x, y, z))?.shapes)}`);
    }
    const { line, ok } = await walkCase(context, params, doorCase);
    failed ||= !ok;
    lines.push(line);
    context.log?.(line);
    context.progress(line);
  }
  return { status: failed ? "failed" : "succeeded", detail: lines.join("\n") };
}
