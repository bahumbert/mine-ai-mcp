// The materials a fetch brings in are held off the runtime's scaffold list while they are being gathered and used.
import type { BotRuntime } from "../runtime-client.ts";
import { carried } from "./stacks.ts";

/** Relists the kept blocks that are spare (`spareFrom` does not name one, or that many are carried); answers the list's first block when that one stays off, undefined otherwise, when nothing was taken off or the status cannot be read. */
export type Release = (spareFrom: ReadonlyMap<string, number>) => Promise<string | undefined>;

/**
 * Materials being fetched are not scaffolding (live 2026-10-04: walking out of a cave, Tom's routes used 16 of the 36
 * cobblestone fetched for his house, and the build was short again): while `run` runs, those of `items` on the
 * runtime's scaffold list are taken off it, and the list is put back after (owner, 2026-10-07).
 */
export async function withMaterialsKept<T>(runtime: BotRuntime, items: readonly string[], run: (release: Release) => Promise<T>, later?: () => readonly string[]): Promise<T> {
  if (items.length === 0 && later === undefined) return run(async () => undefined);
  const policy = (await runtime.status()).policy;
  const scaffold = policy?.scaffoldBlocks ?? [];
  const kept = scaffold.filter((block) => items.includes(block));
  if (policy === null || (kept.length === 0 && later === undefined)) return run(async () => undefined);
  if (kept.length > 0 && !(await runtime.setScaffoldBlocks(scaffold.filter((block) => !kept.includes(block)), policy.revision).catch(() => false))) return run(async () => undefined);
  const release: Release = async (spareFrom) => {
    // `later`: a block a small home chooses after the hold began is held from this part on (it chooses its blocks again while it builds).
    for (const block of later?.() ?? []) {
      if (scaffold.includes(block) && !kept.includes(block)) kept.push(block);
    }
    const status = await runtime.status().catch(() => null);
    const held = status?.policy == null ? [] : kept.filter((block) => carried(status.inventory, block) < (spareFrom.get(block) ?? 0));
    const listed = scaffold.filter((block) => !held.includes(block));
    if (status?.policy != null && listed.join() !== (status.policy.scaffoldBlocks ?? []).join()) await runtime.setScaffoldBlocks(listed, status.policy.revision).catch(() => false);
    return held.find((block) => block === scaffold[0]);
  };
  try {
    return await run(release);
  } finally {
    // A death wipes policies (the list is back to its defaults then): putting the old one back is harmless.
    const now = (await runtime.status().catch(() => null))?.policy;
    if (now != null) await runtime.setScaffoldBlocks(scaffold, now.revision).catch(() => false);
  }
}
