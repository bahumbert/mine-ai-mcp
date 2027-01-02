/** The navigate result's lines for what a route set aside to get through. */
import { RELAXED_DIG_STRAIGHT_DOWN, RELAXED_FLOWING_WATER, type BlockPosition, type NavigationResult, jumpWords } from "../../navigation/index.js";
import type { NavigationEvidence } from "./contract.js";

/** The lines that tell the model which rule of its own was set aside once to get it out, what that dug, and what it came down on. */
export function describeEscape(relaxed: readonly string[], drops: NavigationResult["hurtingDrops"] = [], landings: readonly BlockPosition[] = []): string {
  const lines = drops.map(({ blocks, damage }) => `- Dropped ${blocks} blocks out of a perch: about ${damage} health by the fall rule.`);
  const flowing = relaxed.includes(RELAXED_FLOWING_WATER);
  if (relaxed.includes(RELAXED_DIG_STRAIGHT_DOWN))
    lines.push(`- Dug down out of a pocket: your rule against digging straight down was set aside once${flowing ? " and a dig next to flowing water was allowed" : ""}.`);
  else if (flowing)
    lines.push("- Dug out of a pocket: a dig that lets in flowing water was allowed once (a water source and lava still refuse).");
  for (const { x, y, z } of landings) lines.push(`- No other route was found, so it came down on farmland at ${x} ${y} ${z}: a crop there may be lost.`);
  return lines.join("\n");
}

/** The line of a walk that went beside lava at rest. */
export function describeBesideLava({ steps, damage }: NonNullable<NavigationEvidence["besideLava"]>): string {
  return `- Passed beside lava (${steps} ${steps === 1 ? "step" : "steps"}): about ${damage} health if touched.`;
}

/** What is not taken and what it costs: a held walk's drop, or the jump that is the only way on, held here or further on. */
function heldHead({ blocks, damage, risk }: NonNullable<NavigationEvidence["heldDrop"]>): string {
  if (!risk) return `- Held here: the only way down is a drop of ${blocks} blocks, about ${damage} health`;
  const { x, y, z } = risk.landing;
  const way = risk.goFirst ? "the only way found goes over" : "the only way on is";
  const opening = risk.held ? `- Held here: ${way}` : `- ${way.charAt(0).toUpperCase()}${way.slice(1)}`;
  return `${opening} a ${jumpWords(risk.kind, blocks, risk)} at ${x} ${y} ${z}, about ${damage} health if missed`;
}

/**
 * The action line of a held walk's drop or a jump on the only way: the same request with `accept_fall_damage` takes it, when
 * it may be taken; otherwise why not (fatal, or the danger line). The block carried comes last, as the facts line.
 */
export function describeHeldDrop(held: NonNullable<NavigationEvidence["heldDrop"]>): string {
  const { damage, health, criticalHealth, takeable, carried, acceptedDamage } = held;
  const head = heldHead(held);
  // The goal lies past one search: a number sent with this request is not used for the jump, only one sent to its landing.
  if (held.risk?.goFirst) {
    const { x, y, z } = held.risk.landing;
    return `${head} (you have ${roundedHealth(health)}). Go to ${x} ${y} ${z} first with \`accept_fall_damage: ${damage}\`: that request can take it. ${carried}`;
  }
  if (takeable && acceptedDamage !== undefined && acceptedDamage >= damage) {
    return `${head} (you have ${roundedHealth(health)}). The walk was sent \`accept_fall_damage: ${acceptedDamage}\` and did not take it. ${carried}`;
  }
  if (takeable) return `${head} (you have ${roundedHealth(health)}). The same request with \`accept_fall_damage: ${damage}\` takes it. ${carried}`;
  return `${head} (${refusalReason(damage, health, criticalHealth)}); it will not be taken. ${carried}`;
}

/** Why a drop of `damage` may not be taken: it would be fatal, or it reaches the danger line. */
function refusalReason(damage: number, health: number, criticalHealth: number): string {
  return damage >= health ? `fatal: you have ${roundedHealth(health)}` : `your danger line is ${criticalHealth} and you have ${roundedHealth(health)}`;
}

/** One decimal, as view-status.ts rounds the health it shows. */
function roundedHealth(health: number): number {
  return Math.round(health * 10) / 10;
}

/** The least-damage dry landing actually seen by the armed search, using its terminal health snapshot. */
export function describeRefusedDrop(route: Extract<NavigationResult, { status: "stopped" }>): string {
  const { refusedDrop: drop, health, criticalHealth } = route;
  if (!drop || health === undefined || criticalHealth === undefined) return "";
  const reason = refusalReason(drop.damage, health, criticalHealth);
  const { x, y, z } = drop.landing;
  return ` The nearest way down is a drop of ${drop.blocks} blocks to ${x} ${y} ${z}, about ${drop.damage} health (${reason}).`;
}
