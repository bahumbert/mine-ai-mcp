// The shared fake's `build_structure`: what it places in the fake world and what it answers when cells stay wrong.
import { buildStructureOutcomes, NAMED_CELLS_PER_REASON, type BuildStructureResult } from "#src/actions/build-structure/contract.ts";
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";

/** A cell of a `build_structure` request. */
interface AskedCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly block_name: string;
}

/** The fake world and bag a build works on. */
export interface FakeBuildSite {
  readonly world: Map<string, string>;
  holds(key: string, y: number): string;
  readonly dimension: string;
  carried(item: string): number;
  addItem(item: string, delta: number): void;
}

const LEFT_WORDS = { block_not_carried: "need a block the bot does not carry", not_loaded: "are not loaded" } as const;
type Left = keyof typeof LEFT_WORDS;

/**
 * One call on the fake: a cell already holding its block is left alone; air is dug for nothing; a wrong block is dug out,
 * then the asked one is placed and taken from the bag. A cell whose block is not carried stays empty (`build-process.ts`
 * `classify`: `not_carried`), and an unloaded one stays as it is (`unloaded`). Null when every cell then holds what was asked, else the failure the action answers
 * (`build-structure.ts` `buildAttempt`: `[BUILD_INCOMPLETE]` with its audit).
 */
export function placeBuilt(site: FakeBuildSite, blocks: readonly AskedCell[]): BuildStructureResult | null {
  const wrong: (AskedCell & { readonly reason: Left })[] = [];
  let placed = 0;
  let dug = 0;
  for (const cell of blocks) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    const holds = site.holds(key, cell.y);
    if (holds === "unloaded") wrong.push({ ...cell, reason: "not_loaded" });
    else if (cell.block_name === DIG_CLEAR_BLOCK) {
      site.world.set(key, DIG_CLEAR_BLOCK);
      if (holds !== DIG_CLEAR_BLOCK) dug += 1;
    } else if (holds !== cell.block_name) {
      // A wrong block is dug out before the builder looks in the bag (`build-process.ts` `classify`: `diggable` first).
      if (holds !== DIG_CLEAR_BLOCK) {
        site.world.set(key, DIG_CLEAR_BLOCK);
        dug += 1;
      }
      if (site.carried(cell.block_name) === 0) wrong.push({ ...cell, reason: "block_not_carried" });
      else {
        site.world.set(key, cell.block_name);
        site.addItem(cell.block_name, -1);
        placed += 1;
      }
    }
  }
  if (wrong.length === 0) return null;
  const left = (Object.keys(LEFT_WORDS) as Left[]).flatMap((reason) => {
    const cells = wrong.filter((cell) => cell.reason === reason);
    return cells.length === 0 ? [] : [{ reason, count: cells.length, named: cells.slice(0, NAMED_CELLS_PER_REASON).map(({ x, y, z }) => ({ x, y, z })) }];
  }).sort((a, b) => b.count - a.count);
  const needed = new Map<string, number>();
  for (const { block_name } of wrong) if (block_name !== DIG_CLEAR_BLOCK) needed.set(block_name, (needed.get(block_name) ?? 0) + 1);
  const missing = [...needed].map(([block, count]) => ({ block, count: count - site.carried(block) })).filter((entry) => entry.count > 0).sort((a, b) => a.block.localeCompare(b.block));
  const named = left.map((group) => `${group.count} ${LEFT_WORDS[group.reason]} (${group.named.map(({ x, y, z }) => `${x},${y},${z}`).join("; ")}${group.count > group.named.length ? `, and ${group.count - group.named.length} more` : ""})`);
  const error = buildStructureOutcomes.incomplete(wrong.length, named.join("; "), missing.map(({ block, count }) => `${count} ${block}`).join(", "));
  const correct = blocks.length - wrong.length;
  return { status: "failed", error, structure: { dimension: site.dimension, cells: blocks.length, correct, placed, dug, wrong: wrong.length, left, missing, passes: 1, complete: false } };
}
