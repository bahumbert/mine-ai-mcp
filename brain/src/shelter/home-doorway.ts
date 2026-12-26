// The doorway of a small home: the digs that open it (upper first, each dug block told back), the carried blocks it is
// shut with, and the steps the shut-in and its stay behind a hung door both take (walks, resumes, the words of a
// failure). Kept apart from `home-shelter.ts` so that `home-door-stay.ts` needs no runtime import of it
// (plan 2026-12-24-level6-f-fixes T12a).
import type { ActOutcome } from "../body.ts";
import { unusedItems } from "../building/small-home.ts";
import { carried, type Stacks } from "../gathering/stacks.ts";
import type { BlockKind, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { carriedRoofKinds, cellOf, MAX_RESUMES, stopped } from "./flow-basics.ts";
import { breachWords, isAt, isShut, plainDigStep, readDoorway, type DoorwayCell } from "./home-shut.ts";
import type { HomeLayout } from "./home-shelter.ts";
import type { ShelterAct, ShelterContext } from "./resume.ts";

/** The shelter context of one shut-in: whether it began by day, when the plain dig needs minutes. */
export type ShutContext = ShelterContext & { readonly startedByDay: boolean };
/** The plain step is named as the way to dig in instead, in the form that is accepted when the shut-in began. */
export const plainDig = ({ startedByDay }: ShutContext) => `dig in with ${plainDigStep(startedByDay)}`;
export const plainStep = (context: ShutContext) => `${plainDig(context)} instead`;
/** By day the plain dig without minutes is refused: what opens a doorway left closed then is her next step. */
export const NEXT_WALK_OPENS = "my next walking step digs my doorway open first";

export const failed = (detail: string): SkillResult => ({ status: "failed", detail });
/** A call the body was taken from (a reflex, speech, a death): the step stops and leaves the doorway as it is. */
export const taken = (outcome: ActOutcome) => outcome.preempted || outcome.status === "cancelled";

/** Whether she is in the room: her feet in one of its cells (the doorway and the cells outside it do not count). */
export async function inRoom(context: ShelterContext, layout: HomeLayout): Promise<boolean> {
  const { position } = await context.runtime.status();
  return layout.room.some((cell) => isAt(position, cell));
}

/** A walk to one cell: null when she is there. */
export async function walkTo(context: ShutContext, act: ShelterAct, cell: Position, failure: string): Promise<SkillResult | null> {
  const walk = await act("navigate", { ...cell, range: 0 });
  if (context.signal.aborted || taken(walk)) return stopped;
  return walk.status === "succeeded" ? null : failed(`${failure}: ${walk.error ?? walk.status}; ${plainStep(context)}`);
}

/** Past the resume bound (counted as `resume.ts` does): where she is, and what to do then (`next`). */
async function gaveUp(context: ShelterContext, cause: string, next: string): Promise<SkillResult> {
  return failed(`${cause}; gave up after ${MAX_RESUMES} resumes; now at ${cellOf((await context.runtime.status()).position)}; ${next}`);
}

/**
 * `again`, from what the world now holds, counted as a resume and within the bound: she was moved out, or a reflex cut a raw
 * dig or place (the runtime resumes none itself: `raw-action.ts` is a `task`). `stopped` when the step itself was stopped.
 */
export async function resumed<T>(context: ShutContext, causes: string[], cause: string, again: () => Promise<T>, next = plainStep(context)): Promise<T | SkillResult> {
  if (context.signal.aborted) return stopped;
  if (causes.length >= MAX_RESUMES) return gaveUp(context, cause, next);
  causes.push(cause);
  return again();
}

/** What an open wall, floor or roof cell says: which one, then the dig and the build that fills it. */
export function breachSteps(context: ShutContext, layout: HomeLayout, breach: Position): { readonly why: string; readonly next: string } {
  const { open: why, fill } = breachWords(layout, breach);
  return { why, next: `${plainDig(context)} ${context.startedByDay ? "for now" : "for tonight"}; ${fill}` };
}

/**
 * The cells still to place (lower first: air, or something to clear) and the carried blocks to place in them, at most one
 * for each doorway cell. A block that drops itself when dug with what she carries goes first: the morning's dig gives it
 * back (cobblestone dug by hand gives nothing).
 */
export async function doorwayNeeds(context: ShelterContext, doorway: readonly DoorwayCell[]) {
  const open = doorway.filter(({ hold }) => hold === "open" || hold === "other").map(({ cell }) => cell);
  const kinds = await carriedRoofKinds(context, await unusedItems(context.runtime));
  const { inventory } = await context.runtime.status();
  const data = await context.runtime.blockKinds(kinds.map(({ name }) => name));
  // What each block drops when broken (the game's loot tables): glass and leaves give no copy of themselves.
  // It only orders the blocks: a failed read leaves them as carried, and the doorway is shut all the same.
  const drops = await context.runtime.blockDrops(kinds.map(({ name }) => name)).catch((): Readonly<Record<string, readonly string[]>> => ({}));
  const dropping = (kind: { name: string }) => drops[kind.name]?.includes(kind.name) === true && dropsWhenDug(data[kind.name], inventory);
  const ordered = [...kinds.filter(dropping), ...kinds.filter((kind) => !dropping(kind))];
  const blocks = ordered.flatMap(({ name, count }) => Array<string>(Math.max(0, Math.min(count, doorway.length))).fill(name));
  return { open, blocks };
}

/** Whether a block's harvest tools (game data) are none, or one of them is carried: then a dig with it gives the block back. */
function dropsWhenDug(kind: BlockKind | undefined, inventory: Stacks): boolean {
  if (kind === undefined) return false;
  return kind.harvest === null || kind.harvest.some((tool) => carried(inventory, tool) > 0);
}

/** The cheapest carried tool `block` drops by (game data); null when a bare hand does, or she carries none. */
async function digTool(context: Pick<ShelterContext, "runtime">, block: string): Promise<string | null> {
  const tools = (await context.runtime.blockKinds([block]))[block]?.harvest;
  if (tools === null || tools === undefined) return null;
  const { inventory } = await context.runtime.status();
  return tools.find((tool) => carried(inventory, tool) > 0) ?? null;
}

/**
 * Digs what shuts the doorway, upper first, a door left as it hangs. Null when it is open, `cut` when the step was stopped or
 * the body taken, else the cell the dig could not open, with its error. What each dug block gives back is told (`dugBack`)
 * as its dig answers.
 */
export async function openDoorway(context: Pick<ShelterContext, "runtime" | "signal" | "dugBack">, act: ShelterAct, layout: HomeLayout): Promise<{ readonly cell: Position; readonly error: string } | "cut" | null> {
  return await digDoorwayCells(context, act, (await readDoorway(context.runtime, layout)).filter(isShut));
}

/** Digs these doorway cells, upper first. Ends as {@link openDoorway} does. */
export async function digDoorwayCells(context: Pick<ShelterContext, "runtime" | "signal" | "dugBack">, act: ShelterAct, cells: readonly DoorwayCell[]): Promise<{ readonly cell: Position; readonly error: string } | "cut" | null> {
  const solid = cells.map(({ cell, name }) => ({ cell, block: name }));
  const dug = await dropTeller(context, solid.map(({ block }) => block));
  return await digCells(context, act, [...solid].reverse(), dug);
}

/** Digs each cell in turn, calling `dug` for each dig that succeeded, with the tool held for it. Ends as {@link openDoorway} does. */
async function digCells(context: Pick<ShelterContext, "runtime" | "signal">, act: ShelterAct, cells: readonly { readonly cell: Position; readonly block: string }[], dug: (block: string, holding: string | null) => void): Promise<{ readonly cell: Position; readonly error: string } | "cut" | null> {
  // A block that drops only with a tool is dug with the carried one, held first; a refused hold digs as today.
  let holding: string | null = null;
  for (const { cell, block } of cells) {
    const tool = await digTool(context, block);
    if (tool !== null && tool !== holding) {
      const held = await act("equip", { items: [{ item_name: tool, destination: "hand" }] });
      if (context.signal.aborted || taken(held)) return "cut";
      if (held.status === "succeeded") holding = tool;
    }
    const outcome = await act("raw_action", { operation: "dig", ...cell });
    // Told before anything else is looked at: the drop may reach the bag at once, and a cut leaves it there too.
    if (outcome.status === "succeeded") dug(block, holding);
    if (context.signal.aborted || taken(outcome)) return "cut";
    if (outcome.status !== "succeeded") return { cell, error: outcome.error ?? outcome.status };
  }
  return null;
}

/**
 * What to tell once one of `blocks` is dug holding `holding`: its drop (game data), when the dig gets one. Read before
 * the digs, so that telling is immediate; a failed read tells nothing.
 */
async function dropTeller(context: Pick<ShelterContext, "runtime" | "dugBack">, blocks: readonly string[]): Promise<(block: string, holding: string | null) => void> {
  const nothing = () => {};
  const { dugBack } = context;
  if (dugBack === undefined || blocks.length === 0) return nothing;
  try {
    const { inventory } = await context.runtime.status();
    const kinds = await context.runtime.blockKinds(blocks);
    const drops = await context.runtime.blockDrops(blocks);
    return (block, holding) => {
      const tools = kinds[block]?.harvest;
      if (tools === undefined || (tools !== null && (holding === null || !tools.includes(holding)))) return;
      const back = (drops[block] ?? []).map((item) => ({ item, count: 1 }));
      if (back.length > 0) dugBack(back, inventory);
    };
  } catch {
    // The dig's own answer stands: a runtime that cannot say what a block drops must not fail the step.
    return nothing;
  }
}
