// Reads a work answer as the trade a step hint offered (`agent/trade-step-hint.ts`), shared by the brain and the benches.
import { z } from "zod";
import type { TradeHintOpen } from "./mind.ts";

// A model writes an item and a count beside the name (probe 2026-12-24): they are dropped, for the want is the hinted
// item and the offer the routine's. A walk stays as strict as any step.
const reply = z.discriminatedUnion("skill", [
  z.object({ skill: z.literal("trade"), player: z.string() }),
  z.strictObject({ skill: z.literal("go_to_player"), player: z.string() }),
]);

/**
 * The hinted bot `step` asks a trade of, or null: the answer is read as any other. `trade` is one while the hint is
 * unused. A walk to a hinted bot is one only as the very next answer after the hint (`next`): that is what a model
 * answers, and nothing in a fetch can trade once it stands there. `walk` says which of the two was written.
 */
export function tradeAnswer(step: unknown, hint: TradeHintOpen | undefined): { readonly player: string; readonly walk: boolean } | null {
  if (hint === undefined) return null;
  const read = reply.safeParse(step);
  if (!read.success) return null;
  const walk = read.data.skill === "go_to_player";
  if (walk && !hint.next) return null;
  const player = hint.names.find((name) => name.toLowerCase() === read.data.player.toLowerCase());
  return player === undefined ? null : { player, walk };
}
