// The text of a hunt's result: what a model reads after `collect_mob_drop` returns (moved out of hunt-mob.ts, which is over its size limit).
import type { HuntMobResult } from "./contract.js";

/** Loaded quarry beyond this many are counted, not listed; the nearest are the ones worth walking to. */
const MAX_LISTED_TARGETS = 16;

function coordinate(position: { x: number; y: number; z: number }): string {
  const axis = (value: number) => String(Math.round(value * 10) / 10);
  return `${axis(position.x)},${axis(position.y)},${axis(position.z)}`;
}

/** The headline of a hunt whose goal is kills: how it ended, in the words of the input that ended it. */
function cullHeadline(hunt: HuntMobResult["hunt"]): string {
  const { cull, kills = 0 } = hunt;
  if (!cull) return "";
  const where = cull.regionId === null ? "" : ` in region #${cull.regionId}`;
  const ending = {
    max_kills: `ended after ${kills} kills (max_kills)`,
    keep_adults: `ended after ${kills} kills (keep_adults ${cull.keepAdults}: ${cull.grownLeft} grown left)`,
    inventory_full: `ended: inventory full after ${kills} kills`,
  };
  return `Culled **${hunt.mob}**${where}: ${cull.end === null ? `${kills} of ${cull.maxKills} kills` : ending[cull.end]}.`;
}

export function formatHuntMobResult(result: HuntMobResult): string {
  const { hunt } = result;
  const styles = hunt.combatStyles.length > 0 ? hunt.combatStyles.join(", ") : "none";
  const evidence = [
    `- Collection outcome: ${result.termination}.`,
    `- Handoff: ${result.handoff.kind === "safe" ? `observed ${result.handoff.basis} at ${JSON.stringify(result.handoff.position)}` : `${result.handoff.kind}: ${result.handoff.reason}`}.`,
    hunt.cull ? cullHeadline(hunt) : `Observed **${hunt.drop} ${hunt.gained}/${hunt.requested}** while intentionally hunting loaded \`${hunt.mob}\`.`,
    ...(hunt.arrowHunt
      ? ["- Bow policy: bow use was temporarily disabled for this arrow hunt, including defensive interruptions. The hunt restriction is released when the request ends; the survival policy's combat permissions apply again, including any existing bow prohibition."]
      : []),
    ...(hunt.cull
      ? [`- Gained (net inventory change, loose drops included): ${hunt.cull.gains.length === 0 ? "nothing" : hunt.cull.gains.map((gain) => `${gain.item} ×${gain.count}`).join(", ")}`]
      : [`- Inventory: ${hunt.inventoryBefore} → ${hunt.inventoryAfter}`]),
    `- Engagement attempts: ${hunt.targetsEngaged}; retargets: ${hunt.retargets}`,
    ...hunt.targetChanges.map((change) => `- Target #${change.fromTargetId} → #${change.toTargetId}: ${change.reason}`),
    `- Target deaths observed: ${hunt.targetDeathsObserved}`,
    `- Attacks: ${hunt.attacks}; combat styles: ${styles}; ranged windups met with the shield: ${hunt.projectileGuards}`,
    `- Other drops picked up: ${hunt.otherDropsCollected}`,
    ...(hunt.cull ? [] : [`- Items still lying loaded at return (not kill attribution): ${
      hunt.drops.length === 0
        ? "none"
        : hunt.drops
            .map(
              (drop) =>
                `#${drop.id} ${drop.item} ×${drop.observedCount} at ${coordinate(drop.position)}` +
                ` (in ${drop.blocks.atPosition ?? "unknown"}, above ${drop.blocks.belowPosition ?? "unknown"}` +
                `${drop.collectedByOther ? "; other collector observed" : ""}; last seen ${drop.observedAt})`,
            )
            .join("; ")
    }`]),
    ...(hunt.cull && hunt.skippedInRegions ? [`- Left alone inside protected areas: ${hunt.skippedInRegions}`] : []),
    // Where the mobs are is the one thing a count cannot say, and it is what
    // a model needs to walk closer and ask again.
    `- Loaded ${hunt.mob} at return: ${
      hunt.targets.length === 0
        ? "none"
        : hunt.targets
            .slice(0, MAX_LISTED_TARGETS)
            .map((target) => `#${target.id} at ${target.x},${target.y},${target.z} (${target.distance} blocks)`)
            .join("; ") +
          (hunt.targets.length > MAX_LISTED_TARGETS ? `; +${hunt.targets.length - MAX_LISTED_TARGETS} more farther away` : "")
    }`,
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}
