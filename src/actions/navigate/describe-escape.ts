/** The navigate result's lines for what a route set aside to get through. */
import { RELAXED_DIG_STRAIGHT_DOWN, RELAXED_FLOWING_WATER, type BlockPosition, type NavigationResult } from "../../navigation/index.js";

/** The lines that tell the model which rule of its own was set aside once to get it out, what that dug, and what it came down on. */
export function describeEscape(relaxed: readonly string[], drops: NavigationResult["hurtingDrops"] = [], landings: readonly BlockPosition[] = []): string {
  const lines = drops.map(({ blocks, damage }) => `- Dropped ${blocks} blocks out of a perch: about ${damage} health by the fall rule.`);
  const flowing = relaxed.includes(RELAXED_FLOWING_WATER);
  if (relaxed.includes(RELAXED_DIG_STRAIGHT_DOWN))
    lines.push(`- Dug down out of a pocket: your rule against digging straight down was set aside once${flowing ? " and a dig next to flowing water was allowed" : ""}.`);
  else if (flowing)
    lines.push("- Dug out of a pocket beside flowing water: a dig that lets in flowing water was allowed once (a water source and lava still refuse).");
  for (const { x, y, z } of landings) lines.push(`- No other route was found, so it came down on farmland at ${x} ${y} ${z}: a crop there may be lost.`);
  return lines.join("\n");
}

/** The least-damage dry landing actually seen by the armed search, using its terminal health snapshot. */
export function describeRefusedDrop(route: Extract<NavigationResult, { status: "stopped" }>): string {
  const { refusedDrop: drop, health, criticalHealth } = route;
  if (!drop || health === undefined || criticalHealth === undefined) return "";
  const shown = Math.round(health * 10) / 10; // one decimal, as view-status.ts rounds the health it shows
  const reason = drop.damage >= health ? `fatal: you have ${shown}` : `your danger line is ${criticalHealth} and you have ${shown}`;
  const { x, y, z } = drop.landing;
  return ` The nearest way down is a drop of ${drop.blocks} blocks to ${x} ${y} ${z}, about ${drop.damage} health (${reason}).`;
}
