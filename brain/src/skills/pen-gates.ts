// pen-gates: shuts a pen's gates from outside it (plan 2026-12-19 l6-review-b-fixes Task 1; the walk of plan 2026-12-19 animal-farm-capture-a2 b0), or from where a bot inside it stands (plan 2026-12-22-level6-d-fixes-brain Task B14).
import { GATE_REACH } from "#src/actions/use-gate/contract.js";
import { STANDING_EYE_HEIGHT } from "#src/world/block-visibility.js";
import { FACING_VECTOR, type Facing } from "../building/blueprint.ts";
import type { PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { BlockCell, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { navigateInput } from "./positions.ts";
import { penWords, planOf } from "./pen-note.ts";

/**
 * How the gates of a pen stood after `shutGates`: shut, not all read (one unknown, never claimed shut), stopped by the signal, or failed with the words to say.
 * `shut` carries `stillInside` (the walk's words) when the walk out was refused and the bot still stands inside the pen's box: its gates are shut and it is not out.
 * `failed` carries `unknownGates` when some of its gates' shuts ended with no answer (`GATE_STATE_UNKNOWN`): those gates may be shut, and are not failed.
 */
export type ShutResult =
  | { readonly kind: "shut"; readonly stillInside?: string }
  | { readonly kind: "unread" }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly text: string; readonly unknownGates?: readonly Position[] };

/** Whether the feet are in the pen's fence box: x and z up to its edges, the height of its cells (a bot in a mine under the pen is outside). */
function inPenBox(box: { readonly min: Position; readonly max: Position }, at: Position): boolean {
  return at.x >= box.min.x && at.x <= box.max.x && at.z >= box.min.z && at.z <= box.max.z && at.y >= box.min.y && at.y < box.max.y + 1;
}

/** Whether a bot left here ended in the pen: in its fence box, or in a gate cell (the gate's outer half is past the box's edge). */
export function endsInPen(pen: KnownPen, at: Position): boolean {
  const plan = planOf(pen);
  return inPenBox(plan.box, at) || plan.gates.some((gate) => Math.floor(at.x) === gate.x && Math.floor(at.y) === gate.y && Math.floor(at.z) === gate.z);
}

/** Whether the bot stands inside the pen's box (a bot unplaced by the runtime stands outside). */
async function standsInside(context: SkillContext, box: { readonly min: Position; readonly max: Position }): Promise<boolean> {
  const { position } = await context.runtime.status();
  return position !== null && inPenBox(box, position);
}

/** A refused walk out that leaves an open gate within use reach of the bot, outside the box: the gates read after it, and the shut goes on (`continue`). */
type RefusedWalk = ShutResult | { readonly kind: "continue"; readonly cells: readonly BlockCell[] };

/** Whether the bot's eye reaches the middle of a gate's cell within `GATE_REACH`: the test `use_gate` makes before it sends (`use-gate.ts` `reachTo`). */
async function inUseReach(context: SkillContext, cell: Position): Promise<boolean> {
  const { position } = await context.runtime.status();
  if (position === null) return false;
  return Math.hypot(position.x - (cell.x + 0.5), position.y + STANDING_EYE_HEIGHT - (cell.y + 0.5), position.z - (cell.z + 0.5)) <= GATE_REACH;
}

/**
 * A walk out that was refused: the gates are read again, and when every gate reads shut the pen is shut (`shut`, said as still inside when the bot
 * stands in the box after the refusal). A walk that settled `failed` while the bot stands outside the box and an open gate is within use reach goes on
 * to the use (`continue`): the cells decide, not the walk's status alone. Any other walk that did not succeed (a reflex took the body: `partial`,
 * `cancelled`) keeps the walk's words as `failed`, and so does a gate open out of reach or from inside the box.
 */
async function afterRefusedWalk(context: SkillContext, plan: PenPlan, walkFailed: boolean, text: string): Promise<RefusedWalk> {
  const cells = await context.runtime.cellsAt(plan.gates);
  if (context.signal.aborted) return { kind: "stopped" };
  if (cells.every((cell) => cell?.open === false)) return await standsInside(context, plan.box) ? { kind: "shut", stillInside: text } : { kind: "shut" };
  const open = cells.findIndex((cell) => cell?.open === true);
  if (walkFailed && open >= 0 && !(await standsInside(context, plan.box)) && await inUseReach(context, plan.gates[open]!)) return { kind: "continue", cells };
  return { kind: "failed", text };
}

/** The round of `use_gate` shut on the gates: all read (`allShut`), a use refused for the bot's own body (`doorway`, its words), or a stop or a failure (`unknownGates`: see `ShutResult`). */
type UseRound = { readonly kind: "done"; readonly allShut: boolean } | { readonly kind: "doorway"; readonly text: string; readonly unknownGates: readonly Position[] } | { readonly kind: "stopped" } | { readonly kind: "failed"; readonly text: string; readonly unknownGates?: readonly Position[] };

/** A failed round; `unknownGates` is set only when some of its gates ended with no answer. */
function failedRound(text: string, unknownGates: readonly Position[]): Extract<UseRound, { readonly kind: "failed" }> {
  return unknownGates.length === 0 ? { kind: "failed", text } : { kind: "failed", text, unknownGates };
}

/**
 * `use_gate` shut on each gate that reads open, in the pen's order. A stop is read before each gate's act; a refusal for the bot's own body ends the round
 * as `doorway`, so the caller steps out of the cell first. A use that ends with no answer (`GATE_STATE_UNKNOWN`) does not end the round: the other open
 * gates are tried, then the round ends failed with that answer's words and its gates in `unknownGates`. Any other failure ends the round at once.
 */
async function useOpenGates(context: SkillContext, pen: KnownPen, cells: readonly BlockCell[]): Promise<UseRound> {
  let allShut = true;
  let unknownText: string | null = null;
  const unknownGates: Position[] = [];
  for (const [index, gate] of planOf(pen).gates.entries()) {
    const open = cells[index]?.open;
    if (open !== true) {
      if (open !== false) allShut = false;
      continue;
    }
    // A stop is read before a gate's act, never after the answer of the last one: a gate shut and then a stop reads shut (plan 2026-12-20-goal-met-reads-done Task 6a).
    if (context.signal.aborted) return { kind: "stopped" };
    const shut = await context.body.act("use_gate", { x: gate.x, y: gate.y, z: gate.z, open: false }, "Shut the gate of my pen.", { signal: context.signal });
    if (shut.status === "succeeded") continue;
    if (context.signal.aborted) return { kind: "stopped" };
    const text = shut.error ?? `shutting the gate of ${penWords(pen)} ${shut.status}`;
    if (shut.code === "GATE_DOORWAY_OCCUPIED") return { kind: "doorway", text, unknownGates: [...unknownGates] };
    if (shut.code !== "GATE_STATE_UNKNOWN") return failedRound(text, unknownGates);
    unknownText ??= text;
    unknownGates.push(gate);
  }
  return unknownText === null ? { kind: "done", allShut } : failedRound(unknownText, unknownGates);
}

/** What a round of uses that was not refused for the bot's body leaves to say: every gate shut, one unread, or the round's own stop or failure. */
function roundResult(round: Exclude<UseRound, { readonly kind: "doorway" }>): ShutResult {
  if (round.kind !== "done") return round;
  return round.allShut ? { kind: "shut" } : { kind: "unread" };
}

/**
 * The open gates of `cells` (the pen's gates as just read, in its plan's order) shut from where the bot stands, with no walk, when each of
 * them is in use reach: the bot stays where it is. Null when `shutGates` has to walk out first: an open gate out of reach, or a use refused
 * for the bot's own body.
 */
export async function shutGatesInPlace(context: SkillContext, pen: KnownPen, cells: readonly BlockCell[]): Promise<ShutResult | null> {
  const plan = planOf(pen);
  for (const [index, gate] of plan.gates.entries()) {
    if (cells[index]?.open === true && !(await inUseReach(context, gate))) return null;
  }
  const round = await useOpenGates(context, pen, cells);
  return round.kind === "doorway" ? null : roundResult(round);
}

/** The cell behind the first gate along the facing (one out, the cell beyond the gate's cell): where a step out of the gate cell goes. */
function stepOutCell(plan: PenPlan, facing: Facing): Position {
  const [dx, dz] = FACING_VECTOR[facing];
  const first = plan.gates[0];
  return { x: first.x - dx, y: first.y, z: first.z - dz };
}

/**
 * The step out of a gate cell the bot's body fills: one walk to `stepOutCell`, with no digging and no scaffolding (a wall beside the gate is kept).
 * Null when it succeeded; else the stop, or `refusal` (the use's words) when the walk did not succeed.
 */
async function stepOutOfGate(context: SkillContext, plan: PenPlan, facing: Facing, refusal: string): Promise<ShutResult | null> {
  const step = await context.body.act("navigate", { ...navigateInput(stepOutCell(plan, facing), 0), dig: false, scaffold: false }, "Step out of my pen's gate cell.", { signal: context.signal });
  if (context.signal.aborted) return { kind: "stopped" };
  return step.status === "succeeded" ? null : { kind: "failed", text: refusal };
}

/**
 * The pen's gates, each shut from outside it when it reads open or the bot stands inside its box: one walk to the cell behind the first gate, then `use_gate` on each gate that
 * reads open. The gates are read again after the walk: a route opens a gate it passes and does not walk back to close it out of reach
 * (`opened-passages.ts`), so the read taken before the walk can be stale for a gate it read shut. A gate that reads shut is left as it is; one not
 * read (`open` absent: unknown, never open) is left as it is and not claimed shut, so "shut" is said only when every gate of the pen reads shut
 * after the step.
 *
 * A walk out that was refused goes on to the use when the bot stands outside the box with an open gate in use reach (`afterRefusedWalk`). A use refused
 * for the bot's own body (`GATE_DOORWAY_OCCUPIED`) makes one step out of the gate cell and uses the open gates once more; a second refusal fails with its words.
 */
export async function shutGates(context: SkillContext, pen: KnownPen): Promise<ShutResult> {
  const plan = planOf(pen);
  let cells = await context.runtime.cellsAt(plan.gates);
  if (cells.some((cell) => cell?.open === true) || await standsInside(context, plan.box)) {
    const outside = stepOutCell(plan, pen.facing);
    const there = await context.body.act("navigate", navigateInput(outside, 0), "Walk out of my pen to shut its gates.", { signal: context.signal });
    if (context.signal.aborted) return { kind: "stopped" };
    if (there.status === "succeeded") {
      cells = await context.runtime.cellsAt(plan.gates);
    } else {
      const refused = await afterRefusedWalk(context, plan, there.status === "failed", there.error ?? `walking out of ${penWords(pen)} ${there.status}`);
      if (refused.kind !== "continue") return refused;
      cells = refused.cells;
    }
  }
  let round = await useOpenGates(context, pen, cells);
  if (round.kind === "doorway") {
    const { unknownGates } = round;
    const stepOut = await stepOutOfGate(context, plan, pen.facing, round.text);
    if (stepOut !== null) return stepOut.kind === "failed" ? failedRound(stepOut.text, unknownGates) : stepOut;
    round = await useOpenGates(context, pen, await context.runtime.cellsAt(plan.gates));
    if (round.kind === "doorway") return failedRound(round.text, [...unknownGates, ...round.unknownGates]);
  }
  return roundResult(round);
}
