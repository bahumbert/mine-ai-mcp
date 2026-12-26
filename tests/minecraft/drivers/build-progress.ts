/** The progress a scene reports while its bot builds: shared by every driver whose build stands still long enough to matter. */
import type { Vec3 } from "vec3";
import { houseBox } from "#brain/building/house-site.ts";
import type { HousePlan } from "#brain/building/plan.ts";
import { BUILD_REACH } from "#src/navigation/processes/building/build-process.ts";
import type { ScenarioContext } from "../scenario.ts";

/**
 * The scene's progress while a build lays blocks: the trial's stall rule sees only the bot's block position, and a house
 * laid from one cell moves the bot nowhere for more than its 520 game ticks. Progress is a cell of the house, or within
 * reach of it (its scaffold), taking a block it has not taken in this run, so a build that digs and lays one cell again
 * and again still ends. Returns the stop.
 */
export function reportBuildProgress(bot: Pick<ScenarioContext["bot"], "on" | "off">, plan: HousePlan, progress: (reason: string) => void): () => void {
  const { min, max } = houseBox(plan.batches.flat());
  const near = (value: number, from: number, to: number) => value >= from - BUILD_REACH && value <= to + BUILD_REACH;
  const taken = new Set<string>();
  const listener = (before: { name: string } | null, after: { name: string; position: Vec3 } | null) => {
    if (before === null || after === null || before.name === after.name) return;
    const { x, y, z } = after.position;
    const key = `${x},${y},${z} ${after.name}`;
    if (taken.has(key) || !near(x, min.x, max.x) || !near(y, min.y, max.y) || !near(z, min.z, max.z)) return;
    taken.add(key);
    progress("the build changes blocks of the house or its scaffold");
  };
  bot.on("blockUpdate", listener);
  return () => void bot.off("blockUpdate", listener);
}
