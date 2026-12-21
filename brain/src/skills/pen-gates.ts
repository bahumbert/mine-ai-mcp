// pen-gates: shuts a pen's gates from outside it (plan 2026-12-19 l6-review-b-fixes Task 1; the walk of plan 2026-12-19 animal-farm-capture-a2 b0).
import { FACING_VECTOR } from "../building/blueprint.ts";
import type { PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { navigateInput } from "./positions.ts";
import { planOf } from "./pen-note.ts";

/**
 * How the gates of a pen stood after `shutGates`: shut, not all read (one unknown, never claimed shut), stopped by the signal, or failed with the words to say.
 * `shut` carries `stillInside` (the walk's words) when the walk out was refused and the bot still stands inside the pen's box: its gates are shut and it is not out.
 */
export type ShutResult =
  | { readonly kind: "shut"; readonly stillInside?: string }
  | { readonly kind: "unread" }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly text: string };

/** Whether the bot stands inside the pen's box (x and z; a bot unplaced by the runtime stands outside). */
async function standsInside(context: SkillContext, box: { readonly min: Position; readonly max: Position }): Promise<boolean> {
  const { position } = await context.runtime.status();
  if (position === null) return false;
  return position.x >= box.min.x && position.x <= box.max.x && position.z >= box.min.z && position.z <= box.max.z;
}

/**
 * A walk out that was refused: the gates are read again, and when every gate reads shut the pen is shut (`shut`, said as still inside when the bot
 * stands in the box after the refusal). A gate open or not read after the refusal keeps the walk's words as `failed`.
 */
async function afterRefusedWalk(context: SkillContext, plan: PenPlan, text: string): Promise<ShutResult> {
  const cells = await context.runtime.cellsAt(plan.gates);
  if (context.signal.aborted) return { kind: "stopped" };
  if (!cells.every((cell) => cell?.open === false)) return { kind: "failed", text };
  return await standsInside(context, plan.box) ? { kind: "shut", stillInside: text } : { kind: "shut" };
}

/**
 * The pen's gates, each shut from outside it when it reads open or the bot stands inside its box: one walk to the cell behind the first gate, then `use_gate` on each gate that
 * reads open. The gates are read again after the walk: a route opens a gate it passes and does not walk back to close it out of reach
 * (`opened-passages.ts`), so the read taken before the walk can be stale for a gate it read shut. A gate that reads shut is left as it is; one not
 * read (`open` absent: unknown, never open) is left as it is and not claimed shut, so "shut" is said only when every gate of the pen reads shut
 * after the step.
 */
export async function shutGates(context: SkillContext, pen: KnownPen): Promise<ShutResult> {
  const plan = planOf(pen);
  let cells = await context.runtime.cellsAt(plan.gates);
  if (cells.some((cell) => cell?.open === true) || await standsInside(context, plan.box)) {
    const first = plan.gates[0];
    const [dx, dz] = FACING_VECTOR[pen.facing];
    const outside = { x: first.x - dx, y: first.y, z: first.z - dz };
    const there = await context.body.act("navigate", navigateInput(outside, 0), "Walk out of my pen to shut its gates.", { signal: context.signal });
    if (context.signal.aborted) return { kind: "stopped" };
    if (there.status !== "succeeded") return afterRefusedWalk(context, plan, there.error ?? `walking out of your pen ${there.status}`);
    cells = await context.runtime.cellsAt(plan.gates);
  }
  let allShut = true;
  for (const [index, gate] of plan.gates.entries()) {
    const open = cells[index]?.open;
    if (open !== true) {
      if (open !== false) allShut = false;
      continue;
    }
    // A stop is read before a gate's act, never after the answer of the last one: a gate shut and then a stop reads shut (plan 2026-12-20-goal-met-reads-done Task 6a).
    if (context.signal.aborted) return { kind: "stopped" };
    const shut = await context.body.act("use_gate", { x: gate.x, y: gate.y, z: gate.z, open: false }, "Shut the gate of my pen.", { signal: context.signal });
    if (shut.status !== "succeeded") return context.signal.aborted ? { kind: "stopped" } : { kind: "failed", text: shut.error ?? `shutting the gate of your pen ${shut.status}` };
  }
  return allShut ? { kind: "shut" } : { kind: "unread" };
}
