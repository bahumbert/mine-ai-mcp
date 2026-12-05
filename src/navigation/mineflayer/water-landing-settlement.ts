// Ordinary grounded water-landing scoop and receipt settlement.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import type { BlockPosition } from "../world/world.js";
import type { WaterLandingEvidence } from "./water-landing.js";

/** Settle the ordinary wet landing, returning replacement to the owning flight scope. */
export async function settleWaterLanding(options: {
  readonly bot: Bot;
  readonly cell: BlockPosition;
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly current: (epoch: number) => boolean;
  readonly check: () => void;
  readonly evidence: WaterLandingEvidence;
  readonly publish: () => void;
  readonly scoop: (current: () => boolean) => Promise<"issued" | "replaced" | "missing">;
  readonly waterCount: () => number;
  readonly fullBefore: number;
  readonly fail: (reason: string) => WaterLandingEvidence;
}): Promise<WaterLandingEvidence | "replaced"> {
  const { bot, cell, signal, epoch, current, check, evidence, publish, scoop, waterCount, fullBefore, fail } = options;
  evidence.phase = "landed";
  publish();
  const result = await scoop(() => current(epoch));
  if (result === "replaced") return "replaced";
  if (result === "missing") return fail("No empty bucket remained for recovery.");
  for (let recovery = 0; recovery < 40; recovery++) {
    await waitForPhysicsTicks(bot, 1, signal);
    check();
    if (!current(epoch)) return "replaced";
    const after = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (waterCount() === fullBefore && after && !(after.name === "water" && Number(after.getProperties().level) === 0)) {
      evidence.waterRecovered = true;
      evidence.phase = "recovered";
      publish();
      return { ...evidence };
    }
  }
  return fail("The source removal and filled bucket were not both observed.");
}
