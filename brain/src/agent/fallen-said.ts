// What a step's builds say came down and is not back (`build_structure`'s `fallen`), said at the end of the step.
import { z } from "zod";
import { isAir } from "../../../src/world/block-classification.ts";
import type { ActOutcome, Body } from "../body.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillResult } from "../skills.ts";

const fallenResultSchema = z.object({
  structure: z.object({ fallen: z.object({ left: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), block: z.string(), reason: z.string() })) }) }),
});
const sentSchema = z.object({ blocks: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), block_name: z.string() })) });

/** A block a build said is not back, where it stood, and why. */
type NotBack = z.output<typeof fallenResultSchema>["structure"]["fallen"]["left"][number];

/** What a step's builds asked and answered, by cell. */
interface Heard {
  /** The block each cell was last asked to hold ("air": dug clear). */
  readonly asked: Map<string, string>;
  readonly down: Map<string, NotBack>;
}

/** Keep one build's cells and the blocks it says are not back; a later build of the step may still set or clear them. */
function note(heard: Heard, input: unknown, outcome: ActOutcome | null): void {
  const sent = sentSchema.safeParse(input);
  if (sent.success) {
    for (const cell of sent.data.blocks) {
      const key = areaKey(cell.x, cell.y, cell.z);
      heard.asked.set(key, cell.block_name);
      if (cell.block_name === "air") heard.down.delete(key);
    }
  }
  const parsed = fallenResultSchema.safeParse(outcome?.result);
  if (parsed.success) for (const block of parsed.data.structure.fallen.left) heard.down.set(areaKey(block.x, block.y, block.z), block);
}

/**
 * The words for the blocks still not back: the cells are read again, since a later part of a build places what an earlier
 * one could not (a house's door). An unread cell is still named. Only what is true of this step is offered: the step
 * again for a cell its builds ask for, and after an improve of a house, the step that sets a light.
 */
async function notBackWords(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, heard: Heard, house: boolean): Promise<string | null> {
  if (heard.down.size === 0) return null;
  const blocks = [...heard.down.values()];
  const cells = await runtime.cellsAt(blocks).catch(() => null);
  const down = blocks.filter((_, index) => {
    const cell = cells?.[index];
    return cell === undefined || !cell.loaded || isAir({ name: cell.name });
  });
  if (down.length === 0) return null;
  const named = down.map(({ x, y, z, block, reason }) => `${block} at ${x} ${y} ${z} (${reason})`).join(", ");
  const asked = down.some(({ x, y, z, block }) => heard.asked.get(areaKey(x, y, z)) === block);
  const again = asked ? "; the same step sent again sets what is part of its build" : "";
  const kinds = house ? await runtime.blockKinds(down.map((block) => block.block)).catch(() => null) : null;
  const light = down.some(({ block }) => (kinds?.[block]?.emitLight ?? 0) > 0) ? '; {"skill":"light_zone","zone":"interior"} sets a light in your home again' : "";
  return `came down when the block holding it was dug, and is not back: ${named}${again}${light}`;
}

/**
 * Run a step, hearing every build it sends on `body`, and end its answer with what came down and is not back (`house`: the
 * step works on the bot's house). The body's own watcher hears every action too, and is put back after.
 */
export async function sayingWhatFell(body: Body, runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, house: boolean, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const heard: Heard = { asked: new Map(), down: new Map() };
  const before = body.onAction;
  const hear: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    if (tool === "build_structure") note(heard, input, outcome);
    before?.(tool, input, ms, outcome);
  };
  body.onAction = hear;
  try {
    const result = await run();
    if (result.status === "stopped") return result;
    const words = await notBackWords(runtime, heard, house);
    return words === null ? result : { ...result, detail: `${result.detail}; ${words}` };
  } finally {
    if (body.onAction === hear) body.onAction = before;
  }
}
