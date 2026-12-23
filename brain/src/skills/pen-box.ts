// The pen's inside box for an action taken near the pen (plan 2026-12-19-l6-review-b-fixes Task 10, s1 F1): breed and use_on both read it from here.
import { sameDimension } from "../bot-data-sql.ts";
import type { Position } from "../building/blueprint.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { SkillContext } from "../skills.ts";
import { penWords } from "./pen-note.ts";

/** How near the bot stands to its pen's gate for an action to work the pen's own animals: 16 blocks, horizontally (the spec's range; `penInReach` measures the same way). */
export const PEN_REACH = 16;

/** The pen's inside box, the region an action is confined to. */
export type PenBox = { readonly min: Position; readonly max: Position };

/**
 * The bot's pen (`context.pen`) and its inside box when the bot is in the pen's dimension within {@link PEN_REACH} blocks of
 * its gate; otherwise the reason in the step's words. Reads the bot's position only: the caller decides what the pen's animals must be.
 */
export async function penInsideNear(context: SkillContext): Promise<{ readonly pen: KnownPen; readonly box: PenBox } | { readonly why: string }> {
  const pen = context.pen?.() ?? null;
  if (pen === null) return { why: "you have no pen" };
  const status = await context.runtime.status();
  if (!sameDimension(pen.dimension, status.dimension)) return { why: `${penWords(pen)} is in ${pen.dimension}` };
  const away = Math.hypot(status.position.x - pen.gate.x, status.position.z - pen.gate.z);
  if (away > PEN_REACH) return { why: `${penWords(pen)} is ${Math.round(away)} blocks away` };
  return { pen, box: planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1).inside };
}
