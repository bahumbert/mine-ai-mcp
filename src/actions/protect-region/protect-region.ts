import type { Bot } from "mineflayer";
import type { PlotOutcome, ProtectOutcome, ProtectedRegionStore } from "../../bot-data/protected-regions.js";
import { StoreWriteCut, waitForStore } from "../../bot-data/store-wait.js";
import { sameOwner, type PlotKind } from "../../world/plots.js";
import { describeProtectedRegion, ownerWords } from "../../world/protected-regions.js";
import { defineAction } from "../action.js";
import {
  parseProtectRegionRequest,
  PROTECT_REGION,
  PROTECT_REGION_DESCRIPTION,
  protectRegionAnnotations,
  protectRegionInputSchema,
  protectRegionOutcomes,
  protectRegionResultSchema,
  regionResult,
  type ProtectRegionResult,
} from "./contract.js";

export function formatProtectRegionResult(result: ProtectRegionResult): string {
  if (result.status !== "succeeded" || result.region === null) {
    return `**${result.status === "cancelled" ? "Unconfirmed" : "Not protected"}:** ${"error" in result ? result.error : "no region was stored."}`;
  }
  const { region } = result;
  return (
    `${result.created ? "Stored" : "Already stored"} ${describeProtectedRegion(region)}: ` +
    `${region.min.x},${region.min.y},${region.min.z} to ${region.max.x},${region.max.y},${region.max.z} in \`${region.dimension}\`.`
  );
}

function refused(error: string): ProtectRegionResult {
  return { status: "failed", error, region: null, created: false };
}

function boxResult(outcome: ProtectOutcome): ProtectRegionResult {
  switch (outcome.kind) {
    case "created":
    case "existing":
      return { status: "succeeded", region: regionResult(outcome.region), created: outcome.kind === "created" };
    case "too_large":
      return refused(protectRegionOutcomes.tooLarge(outcome.side));
    case "limit_reached":
      return refused(protectRegionOutcomes.landLimitReached());
    case "built_box_outside_plot":
      return refused(protectRegionOutcomes.builtBoxOutsidePlot(outcome.regionId));
    case "land_not_plot":
      return refused(protectRegionOutcomes.landNotPlot(outcome.regionId));
  }
}

function plotResult(outcome: PlotOutcome, plotKind: PlotKind): ProtectRegionResult {
  switch (outcome.kind) {
    case "created":
    case "existing":
      return { status: "succeeded", region: regionResult(outcome.region), created: outcome.kind === "created" };
    case "plot_overlap":
      return refused(protectRegionOutcomes.plotOverlap(
        plotKind,
        describeProtectedRegion(outcome.region),
        outcome.region.plot !== undefined,
        ownerWords(outcome.region),
      ));
    case "not_touching":
      return refused(protectRegionOutcomes.plotNotTouching(outcome.plotKind));
    case "limit_reached":
      return refused(protectRegionOutcomes.landLimitReached());
  }
}

/** Writes a region; the body is not needed, so it runs beside whatever the bot is doing. */
export function createProtectRegionAction(bot: Bot, regions: ProtectedRegionStore) {
  return defineAction({
    name: PROTECT_REGION,
    description: PROTECT_REGION_DESCRIPTION,
    inputSchema: protectRegionInputSchema,
    resultSchema: protectRegionResultSchema,
    parse: parseProtectRegionRequest,
    execution: { kind: "concurrent" },
    annotations: protectRegionAnnotations,
    formatResult: formatProtectRegionResult,
    execute: async (request, context): Promise<ProtectRegionResult> => {
      context.signal?.throwIfAborted();
      const owner = request.owner ?? bot.username;
      // A village is another member's land: this bot's own name as its owner is refused, before any write.
      if (request.village === true && sameOwner(owner, bot.username)) return refused(protectRegionOutcomes.villageOwnName(bot.username));
      const stored = {
        dimension: bot.game.dimension,
        owner,
        label: request.label,
        reason: request.reason,
        createdBy: bot.username,
        village: request.village === true,
      };
      try {
        if (request.plot !== undefined) {
          const { kind, centre, small } = request.plot;
          const outcome = await waitForStore(regions.protectPlot({ ...stored, kind, centre, small }), context.signal, "write");
          return plotResult(outcome, kind);
        }
        const outcome = await waitForStore(
          regions.protect({ ...stored, min: request.min, max: request.max, land: request.land }),
          context.signal,
          "write",
        );
        return boxResult(outcome);
      } catch (cause) {
        // The store keeps the queued write and drops its answer: the region may exist, so the answer says so.
        if (cause instanceof StoreWriteCut) return { status: "cancelled", region: null, created: false, error: protectRegionOutcomes.maybeStored };
        throw cause;
      }
    },
  });
}
