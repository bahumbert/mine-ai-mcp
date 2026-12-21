// Protecting an area from her own digging and placing, and releasing it (protect_area, release_area).
import type { Step } from "../actions.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isSelf, unseenPlayer, whereIs } from "./positions.ts";
import { noteArea } from "./protected-areas.ts";

/** The half-width of a player's area: a 21 x 21 plot around where they stand (plan 2026-12-21-land-plots-w2 Task 7; Task 12 changes it). */
export const PLAYER_AREA_RADIUS = 10;

/** Keeps another player's home out of her own digging and placing (ADR-012); its own choice, e.g. when asked. */
export async function protectArea(context: SkillContext, step: Extract<Step, { skill: "protect_area" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const seen = whereIs(snapshot, step.player, context.self);
  if (seen === null) return { status: "failed", detail: `cannot see ${step.player} to protect the area around them: ${unseenPlayer(snapshot, step.player)}` };
  const c = { x: Math.floor(seen.x), y: Math.floor(seen.y), z: Math.floor(seen.z) };
  const r = PLAYER_AREA_RADIUS;
  const outcome = await context.runtime.protectRegion({
    min: { x: c.x - r, y: c.y - r, z: c.z - r },
    max: { x: c.x + r, y: c.y + r, z: c.z + r },
    label: step.label,
    reason: `I chose to protect ${step.label}.`,
    ...(!isSelf(step.player, context.self) && { owner: step.player }),
  });
  if (outcome.status === "failed") return { status: "failed", detail: outcome.error };
  noteArea(context, outcome.area);
  return {
    status: "done",
    detail: `protected area #${outcome.area.regionId} '${outcome.area.label}' (${2 * r + 1} blocks across around ${c.x} ${c.y} ${c.z}): I will not dig or place blocks there`,
  };
}

export async function releaseArea(context: SkillContext, regionId: number): Promise<SkillResult> {
  const outcome = await context.runtime.unprotectRegion(regionId);
  if (outcome.status === "failed") return { status: "failed", detail: outcome.error };
  const index = context.areas?.findIndex((area) => area.regionId === regionId) ?? -1;
  if (index !== -1) context.areas?.splice(index, 1);
  return { status: "done", detail: `released area #${regionId}: I may dig and place blocks there again` };
}
