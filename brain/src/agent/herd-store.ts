// The herds the agent bred, kept beside its memory (plan 2026-12-14-animal-breeding T11): one per spot, saved as notes.
import { sameHerdSpot, type KnownHerd, type Memory } from "../memory.ts";

/** Herd spots kept: the oldest goes out past this. */
export const KNOWN_HERDS = 4;

/** The part of an agent memory the herds need: the save of one memory as a note. */
export interface HerdHolder {
  memorize(memory: Memory): void;
}

/** One list per agent memory, as `pen-census.ts` keeps one reader per holder. */
const herds = new WeakMap<HerdHolder, KnownHerd[]>();

/** The herds a holder keeps, oldest first. */
export function herdsOf(holder: HerdHolder): readonly KnownHerd[] {
  return herds.get(holder) ?? [];
}

/** Keeps a herd: one in a known spot replaces it and becomes the newest, and past {@link KNOWN_HERDS} the oldest goes out. */
function keepHerd(holder: HerdHolder, herd: KnownHerd): void {
  const kept = (herds.get(holder) ?? []).filter((known) => !sameHerdSpot(known, herd));
  kept.push(herd);
  herds.set(holder, kept.slice(-KNOWN_HERDS));
}

/** A breed of `herd`: logged, kept and saved as a note. A failed save is logged by `memorize`; the herd stays kept. */
export function learnHerd(holder: HerdHolder, herd: KnownHerd, log: (line: string) => void): void {
  log(`herd: ${herd.animal} bred at ${herd.x} ${herd.y} ${herd.z}, ${herd.dimension}`);
  keepHerd(holder, herd);
  holder.memorize({ kind: "herd", ...herd });
}

/** The herds recalled at a restart (oldest first): kept, none saved again. */
export function restoreHerds(holder: HerdHolder, recalled: readonly KnownHerd[]): void {
  for (const herd of recalled) keepHerd(holder, herd);
}
