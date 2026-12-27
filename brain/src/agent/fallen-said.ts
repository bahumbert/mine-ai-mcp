// What a step's builds say came down and is not back (`build_structure`'s `fallen`), said at the end of the step.
import { z } from "zod";
import { isAir } from "../../../src/world/block-classification.ts";
import type { ActOutcome, Body } from "../body.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillResult } from "../skills.ts";

const fallenResultSchema = z.object({
  structure: z.object({ fallen: z.object({ left: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), block: z.string() })) }) }),
});

/** A block a build said is not back, and where it stood. */
type NotBack = z.output<typeof fallenResultSchema>["structure"]["fallen"]["left"][number];

/** Keep the blocks one build's result says are not back, by cell: a later build of the step may still name them. */
function noteNotBack(heard: Map<string, NotBack>, outcome: ActOutcome | null): void {
  const parsed = fallenResultSchema.safeParse(outcome?.result);
  if (parsed.success) for (const block of parsed.data.structure.fallen.left) heard.set(areaKey(block.x, block.y, block.z), block);
}

/**
 * The words for the blocks still not back: the cells are read again, since a later part of a build places what an earlier
 * one could not (a house's door). A light source is named with the step that sets a light; an unread cell is still named.
 */
async function notBackWords(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, heard: ReadonlyMap<string, NotBack>): Promise<string | null> {
  if (heard.size === 0) return null;
  const blocks = [...heard.values()];
  const cells = await runtime.cellsAt(blocks).catch(() => null);
  const down = blocks.filter((_, index) => {
    const cell = cells?.[index];
    return cell === undefined || !cell.loaded || isAir({ name: cell.name });
  });
  if (down.length === 0) return null;
  const kinds = await runtime.blockKinds(down.map((block) => block.block)).catch(() => null);
  const named = down.map(({ x, y, z, block }) => `${block} at ${x} ${y} ${z}`).join(", ");
  const light = down.some(({ block }) => (kinds?.[block]?.emitLight ?? 0) > 0) ? '; {"skill":"light_zone","zone":"interior"} sets a light in your home again' : "";
  return `came down when the block holding it was dug, and is not back: ${named}; the same step sent again sets what is part of its build${light}`;
}

/**
 * Run a step, hearing every build it sends on `body`, and end its answer with what came down and is not back. The body's
 * own watcher hears every action too, and is put back after.
 */
export async function sayingWhatFell(body: Body, runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const heard = new Map<string, NotBack>();
  const before = body.onAction;
  const hear: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    if (tool === "build_structure") noteNotBack(heard, outcome);
    before?.(tool, input, ms, outcome);
  };
  body.onAction = hear;
  try {
    const result = await run();
    if (result.status === "stopped") return result;
    const words = await notBackWords(runtime, heard);
    return words === null ? result : { ...result, detail: `${result.detail}; ${words}` };
  } finally {
    if (body.onAction === hear) body.onAction = before;
  }
}
