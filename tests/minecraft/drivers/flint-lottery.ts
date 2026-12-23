// Verdict on the flint-from-gravel lottery: an exhausted run with no flint is the one accepted unsuccessful outcome.
import type { CollectBlockResult } from "../../../src/actions/collect-block/contract.ts";

/**
 * Null when the unsuccessful run is the honest exhausted lottery: status `failed` (a zero-gain break), nothing carried, zero
 * reported gain, the whole break budget used and `DROP_RECOVERY_EXHAUSTED`. Otherwise the one-line reason.
 */
export function exhaustedLotteryHolds(result: CollectBlockResult, carried: number, budget: number): string | null {
  if (result.status !== "failed") return `status is ${result.status}, not failed`;
  if (carried !== 0) return `carried ${carried}, not 0`;
  if (result.collected.gained !== 0) return `reported gain ${result.collected.gained}, not 0`;
  if (result.collected.blocksBroken !== budget) return `broke ${result.collected.blocksBroken} of the ${budget} budget`;
  const error = "error" in result ? result.error ?? "" : "";
  return /\[DROP_RECOVERY_EXHAUSTED\]/u.test(error) ? null : `error does not name DROP_RECOVERY_EXHAUSTED: ${error}`;
}
