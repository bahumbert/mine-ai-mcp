/** The steps that take a file's passes out of the store when it did not pass: a run's (`verdict-finish.ts`) and an audit's (`verdicts.ts`). */
import { removePass, writeMark, type FailInfo } from "./verdict-store.ts";

/**
 * Runs every step, even after one throws, then throws the first error: a refused write does not keep the others from being
 * made (a fail or a mark is written even when the pass beside it cannot be removed).
 */
export function attemptAll(steps: readonly (() => void)[]): void {
  let failure: { readonly thrown: unknown } | null = null;
  for (const step of steps) {
    try {
      step();
    } catch (thrown) {
      failure ??= { thrown };
    }
  }
  if (failure !== null) throw failure.thrown;
}

/** One step per key that is not null: the removal of that key's pass. */
export function passRemovals(dir: string, keys: readonly (string | null)[]): (() => void)[] {
  return keys.filter((key): key is string => key !== null).map((key) => () => removePass(dir, key));
}

/**
 * A file that did not pass: the passes of `keys` are removed, then the mark goes under `base`, so a pass of these inputs
 * stored before is not served (a pass written later is). Returns `marked`, or `no verdict` with no base.
 */
export function unpass(dir: string, keys: readonly (string | null)[], base: string | null, info: FailInfo): "marked" | "no verdict" {
  const removals = passRemovals(dir, keys);
  if (base === null) {
    attemptAll(removals);
    return "no verdict";
  }
  attemptAll([...removals, () => writeMark(dir, base, info)]);
  return "marked";
}
