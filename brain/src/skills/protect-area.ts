// Protecting another player's home from the bot's own digging and placing, and releasing protected areas (protect_area, release_area).
import { sameOwner } from "../../../src/world/protected-regions.ts";
import type { Step } from "../actions.ts";
import { homePlotClash, protectPlot, sameDimension } from "../land/plots.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { penPlotOf, penStep, regionOf } from "./pen-note.ts";
import { isSelf, unseenPlayer, whereIs } from "./positions.ts";
import { boxesOverlap } from "./protected-areas.ts";

/** What protect_area for the bot itself answers: its own land is made by building, not by this step (plan 2026-12-21-land-plots-w2 Task 12). */
export const OWN_LAND_REFUSAL = "your own land comes with what you build: a house makes your home plot, and a farm or a pen adds one beside it";

/** Keeps another player's home out of the bot's own digging and placing (ADR-012); its own choice, e.g. when asked. */
export async function protectArea(context: SkillContext, step: Extract<Step, { skill: "protect_area" }>): Promise<SkillResult> {
  if (isSelf(step.player, context.self)) return { status: "failed", detail: OWN_LAND_REFUSAL };
  const snapshot = await context.runtime.status();
  const seen = whereIs(snapshot, step.player, context.self);
  if (seen === null) return { status: "failed", detail: `cannot see ${step.player} to protect the area around them: ${unseenPlayer(snapshot, step.player)}` };
  const cell = { x: Math.floor(seen.x), y: Math.floor(seen.y), z: Math.floor(seen.z) };
  const areas = await context.runtime.protectedRegions();
  const theirs = areas.find((area) => area.plot !== undefined && sameOwner(area.owner, step.player) && sameDimension(area, snapshot.dimension) && boxesOverlap(area, { min: cell, max: cell }));
  if (theirs !== undefined) return { status: "done", detail: `${step.player}'s home is already protected as #${theirs.regionId}` };
  const reserved = await protectPlot(context, "home", cell, step.label, `I chose to protect ${step.label}.`, step.player);
  if ("refused" in reserved) {
    // The row that blocks the plot, read from the stored rows (the store's refusal text is not parsed).
    const blocking = homePlotClash(areas, step.player, snapshot.dimension, cell);
    if (blocking === undefined) return { status: "failed", detail: reserved.refused };
    // Their own plot beside where they stand: their home is protected already; another owner's: they stand in it.
    if (sameOwner(blocking.owner, step.player)) return { status: "done", detail: `${step.player}'s home is already protected as #${blocking.regionId}` };
    return { status: "failed", detail: `ask ${step.player} to stand in their home, away from #${blocking.regionId}` };
  }
  return {
    status: "done",
    detail: `protected ${step.player}'s home as #${reserved.plot.regionId} '${step.label}' (a plot around ${cell.x} ${cell.y} ${cell.z}): I will not dig or place blocks there`,
  };
}

/** `release_area`: a plot or a built box of the bot's own land is given back with its build, never on its own; any other area is released. */
export async function releaseAreaStep(context: SkillContext, regionId: number): Promise<SkillResult> {
  const regions = await context.runtime.protectedRegions();
  const area = regions.find((known) => known.regionId === regionId);
  const ownLand = area !== undefined && sameOwner(area.owner, context.self ?? "") && (area.plot !== undefined || (area.landId ?? null) !== null);
  if (ownLand) {
    // The pen whose plot or fence box this is names its own release step (a pen of one kind: its kind; a pen for any kind: the bare step).
    const owner = (context.pens?.() ?? []).find((pen) => penPlotOf(regions, pen, context.self)?.regionId === regionId || regionOf(regions, pen, context.self)?.regionId === regionId);
    return { status: "failed", detail: `area #${regionId} is part of your land: it is given back with its build (a pen: ${penStep(owner ?? {}, "release")})` };
  }
  return await releaseArea(context, regionId);
}

export async function releaseArea(context: SkillContext, regionId: number): Promise<SkillResult> {
  const outcome = await context.runtime.unprotectRegion(regionId);
  if (outcome.status === "failed") return { status: "failed", detail: outcome.error };
  const index = context.areas?.findIndex((area) => area.regionId === regionId) ?? -1;
  if (index !== -1) context.areas?.splice(index, 1);
  return { status: "done", detail: `released area #${regionId}: I may dig and place blocks there again` };
}
