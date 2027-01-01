/** Which searched blocks `collect_block` passes over: another owner's guarded cells and the places others' signs claim. */
import type { Bot } from "mineflayer";
import type { MinecraftBlock, MineResult } from "../../navigation/processes/mining/mine-process.js";
import type { MineTargetDecision } from "../../navigation/processes/mining/target-safety.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { readSignClaims } from "../../world/claim-provider.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { outcomes, type CollectBlockRequest } from "./contract.js";

/**
 * Keep-off of others' sign claims for one run (spec 2026-11-25-sign-claims D6): a searched block inside one is passed over with its owner named, and a run that ends unreachable after passing any over says how to take them.
 * An exact target or `ignore_claims` is never refused for a claim, but another owner's guarded chest, door or sign (`guardedBreak`) is always refused with the guard's reason and never offered `ignore_claims`.
 */
export function claimKeepOff(bot: Bot, request: CollectBlockRequest) {
  const claims = request.exactTarget !== null || request.ignoreClaims ? null : readSignClaims(bot);
  let passedOver = false;
  return {
    refusal({ position }: MinecraftBlock): MineTargetDecision | null {
      const guarded = position == null ? null : guardedBreak(bot, position);
      if (guarded !== null) return { kind: "prohibited", reason: guarded };
      const claim = claims === null || position == null ? null : claims.at(bot.game.dimension, position.x, position.y, position.z);
      // Where a protected row refuses, the row answers: `ignore_claims` cannot lift a row, so it is not offered (collaboration S1c, spec D6).
      if (claim === null || position == null || foreignRegionAt(bot, position) !== null) return null;
      passedOver = true;
      return { kind: "prohibited", reason: outcomes.insideClaim(claim.owner) };
    },
    explain(result: MineResult): MineResult {
      if (!passedOver || result.status !== "unreachable") return result;
      return { ...result, reason: `${result.reason ?? "no route was found"}${outcomes.claimsPassedOver}` };
    },
  };
}
