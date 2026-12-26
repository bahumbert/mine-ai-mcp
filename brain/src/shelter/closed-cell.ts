// The closed cell the bot stands in, as its shelter: read it, close its open top, wait in it.
import { sleepMs } from "../wall-timers.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { carriedRoof, cellOf, MAX_RESUMES, stopped, timingsOf } from "./flow-basics.ts";
import type { ShelterAct, ShelterContext, ShelterProgress } from "./resume.ts";
import { closedCell, feetCell, type ClosedCell } from "./spot.ts";

/** The closed cell her feet are in at `position`, read now with its walls and top; null when not closed. A failed read rejects. */
export async function readClosed(runtime: Pick<BotRuntime, "blocksIn">, position: Position): Promise<ClosedCell | null> {
  const { x, y, z } = feetCell(position);
  const area = await runtime.blocksIn({ x: x - 1, y, z: z - 1 }, { x: x + 1, y: y + 2, z: z + 1 });
  return closedCell(area, position);
}

/** `readClosed`, null as well when the read failed: before a walk, an unread cell is not held. */
export function closedAt(runtime: Pick<BotRuntime, "blocksIn">, position: Position): Promise<ClosedCell | null> {
  return readClosed(runtime, position).catch(() => null);
}

/** Where she is now when her feet have left `cell`; null while she is in it. */
async function positionOutside(context: ShelterContext, cell: Position): Promise<Position | null> {
  const { position } = await context.runtime.status();
  return cellOf(feetCell(position)) === cellOf(cell) ? null : position;
}

/** How the roofing of an open cell ended: the block placed, why none is on, or where she is after being moved out. */
type CellRoof = { readonly block: string } | { readonly why: string } | { readonly movedTo: Position } | "stopped";

/** One carried block placed against the top's support; a refused place is tried once more a wait slice later, from the cell only. */
async function roofOpenCell(context: ShelterContext, act: ShelterAct, cell: ClosedCell): Promise<CellRoof> {
  if (cell.support === null) return { why: "no block beside the top to place against" };
  const block = await carriedRoof(context);
  if (block === null) return { why: "no carried block that stays put" };
  const { support, face } = cell.support;
  const hasLeft = async () => await positionOutside(context, cell.cell) !== null;
  const place = () => act("raw_action", { operation: "place", block_name: block, x: support.x, y: support.y, z: support.z, face }, hasLeft);
  if ((await place()).status === "succeeded") return { block };
  context.alive?.();
  await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
  if (context.signal.aborted) return "stopped";
  const movedTo = await positionOutside(context, cell.cell);
  if (movedTo !== null) return { movedTo };
  return (await place()).status === "succeeded" ? { block } : { why: "the roof was refused" };
}

/** A hold ended by a change (moved out, cell opened): one more resume cause and `changed`, or the failure at the bound. */
function noteChange(progress: Pick<ShelterProgress, "causes">, cell: Position, cause: string, position: Position): SkillResult | "changed" {
  if (progress.causes.length >= MAX_RESUMES) {
    return { status: "failed", detail: `could not stay in the closed cell at ${cellOf(cell)}: ${cause}; gave up after ${MAX_RESUMES} resumes; now at ${cellOf(position)}; call dig_shelter again where you are` };
  }
  progress.causes.push(cause);
  return "changed";
}

/** Waits in the closed cell, reading it each slice, until day, a stop, or a change: she is moved out or it is opened. */
async function waitInCell(context: ShelterContext, cell: ClosedCell, progress: Pick<ShelterProgress, "causes" | "waitedMs">, words: string): Promise<SkillResult | "changed"> {
  const now = context.now ?? (() => performance.now());
  for (;;) {
    if (context.signal.aborted) return stopped;
    if (await context.dayCame()) return { status: "done", detail: `${words} for ${Math.round((progress.waitedMs ?? 0) / timingsOf(context).minuteMs)} min; I did not dig out: any walk digs out` };
    const slice = now();
    context.alive?.();
    await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
    progress.waitedMs = (progress.waitedMs ?? 0) + (now() - slice);
    if (context.signal.aborted) return stopped;
    const movedTo = await positionOutside(context, cell.cell);
    if (movedTo !== null) return noteChange(progress, cell.cell, `left the cell at ${cellOf(cell.cell)}`, movedTo);
    // A failed read is unknown, not an opened cell: she keeps waiting and reads again.
    const again = await readClosed(context.runtime, cell.cell).catch(() => undefined);
    if (again === null || (cell.capped && again?.capped === false)) return noteChange(progress, cell.cell, "the cell was opened", cell.cell);
  }
}

/**
 * The hold of a closed cell the bot stands in, asked before each walk out of it. With its top closed it is the shelter:
 * she waits there. With its top open one carried block that stays put is placed against the support, and then it is the
 * shelter. With the top still open she moves on, unless `noSpot` (the search found no spot at all): then she waits in the
 * open walled cell. Null when she is not in a closed cell, or it is not to be held. `changed`: she was moved out or the
 * cell was opened (counted as a resume), so the caller looks again from where she is. Else the result of the hold.
 */
export async function holdIfClosed(context: ShelterContext, act: ShelterAct, progress: Pick<ShelterProgress, "causes" | "waitedMs">, noSpot = false): Promise<SkillResult | "changed" | null> {
  const here = await closedAt(context.runtime, (await context.runtime.status()).position);
  if (here === null) return null;
  const at = cellOf(here.cell);
  let cell = here;
  let words = `waited in the closed cell I already stood in at ${at}`;
  if (!here.capped) {
    const roof = await roofOpenCell(context, act, here);
    if (roof === "stopped") return stopped;
    if ("movedTo" in roof) return noteChange(progress, here.cell, `left the cell at ${at}`, roof.movedTo);
    if ("block" in roof) { words = `waited in the closed cell I already stood in, roofed with ${roof.block} at ${at}`; cell = { ...here, capped: true }; }
    else if (!noSpot) return null;
    else words = `waited in the walled cell at ${at}, its top open (${roof.why}),`;
  }
  context.onStayed?.();
  return waitInCell(context, cell, progress, words);
}
