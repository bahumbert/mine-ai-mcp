// Settle a mining run from its observed quantity, rejections, and weighing evidence.
import type { MineTarget } from "./mine-process.js";
import type { MineTargeting } from "./mine-targeting.js";
import type { BlockPosition } from "../../world/world.js";
import type { PassedOverNearest } from "./target-weighing.js";
import type { Seal } from "./sealed-group.js";
import type { RoutingRefusal } from "./mine-route-guard.js";

export type MineResult = {
  readonly status: "satisfied" | "no_targets" | "unreachable" | "exhausted" | "stopped";
  readonly broken: readonly BlockPosition[];
  readonly reason: string | null;
  readonly underWater?: true;
  readonly sealed?: readonly Seal[];
  readonly allSealed?: boolean;
  readonly attempted?: boolean;
  readonly passedOver?: number;
  readonly passedOverNearest?: PassedOverNearest | null;
  /** Present only when the route guard gave the run up; `sealed` then holds what the counted searches could not harvest. */
  readonly routingRefusal?: Omit<RoutingRefusal, "seal">;
};

function rejectionSummary(rejections: ReadonlyMap<string, number>): string {
  const total = [...rejections.values()].reduce((sum, count) => sum + count, 0);
  const detail = [...rejections.entries()]
    .sort(([, left], [, right]) => right - left)
    .map(([reason, count]) => (count === 1 ? reason : `${reason} (×${count})`))
    .join("; ");
  return `${total} loaded matching block(s) cannot be mined: ${detail}`;
}

/** Preserve an attempted drain's failure; only a wholly unattempted drowned scan gets the special refusal. */
function rejectedTargetsResult(targeting: MineTargeting): MineResult {
  const summary = rejectionSummary(targeting.rejections);
  targeting.lastReason = (targeting.blacklisted > 0 || targeting.attemptedWork) && targeting.lastReason
    ? `${targeting.lastReason}; ${summary}` : summary;
  const total = [...targeting.rejections.values()].reduce((sum, count) => sum + count, 0);
  const satisfied = targeting.isSatisfied();
  return {
    status: satisfied ? "satisfied" : "unreachable", broken: targeting.broken, reason: targeting.lastReason,
    ...targeting.weighing.result(),
    ...(!satisfied && targeting.sealed.length > 0 && { sealed: targeting.sealed,
      allSealed: targeting.rejectionEvidence.length > 0 && targeting.rejectionEvidence.every((entry) => entry.kind === "seal"),
      attempted: targeting.attemptedWork || targeting.blacklisted > 0 }),
    ...(!satisfied && !targeting.attemptedWork && targeting.blacklisted === 0 && targeting.underWaterRejections === total && { underWater: true as const }),
  };
}

/** Settle with the quantity and weighing evidence observed by this run. */
export function settledMineResult(targeting: MineTargeting, status: MineResult["status"]): MineResult {
  const satisfied = targeting.isSatisfied();
  return {
    status: satisfied ? "satisfied" : status,
    broken: targeting.broken,
    reason: targeting.lastReason,
    ...targeting.weighing.result(),
    ...(!satisfied && targeting.sealed.length > 0 && { sealed: targeting.sealed }),
  };
}

/** Settle a run the route guard gave up: its count and walk, and one seal of what the counted searches could not harvest. */
export function routingRefusedResult(targeting: MineTargeting, { seal, ...routingRefusal }: RoutingRefusal): MineResult {
  return { ...settledMineResult(targeting, "unreachable"), sealed: [seal], routingRefusal };
}

/** End an empty or failed scan without confusing rejected targets with an unexplored world. */
export function mineStopAfterScan(targeting: MineTargeting, targets: readonly MineTarget[]): MineResult | null {
  if (targeting.waterFailure !== null) return settledMineResult(targeting, "unreachable");
  if (targets.length > 0) return null;
  // Rejections and exhausted blacklists prove matching targets existed; an empty unexplored scan does not.
  if (targeting.rejections.size > 0) return rejectedTargetsResult(targeting);
  if (targeting.explorationFailure !== null) return settledMineResult(targeting, "stopped");
  return targeting.exploring ? null : settledMineResult(targeting, targeting.blacklisted > 0 ? "unreachable" : "no_targets");
}
