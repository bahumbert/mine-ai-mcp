// Reserves, protects and gives back a land's plots and the boxes built in them: the calls that ask the store (its rule is `src/world/plots.ts`).
import type { PlotKind } from "../../../src/world/plots.ts";
import { insideColumns, sameOwner } from "../../../src/world/plots.ts";
import type { AreaOutcome, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { saidText } from "../said-text.ts";
import { noteArea } from "../skills/protected-areas.ts";
import { plotOf, type Plot } from "./plots.ts";

/**
 * Reserves the plot on a chosen centre (`small`: a starter house's 9 x 9 home plot); `noteArea` on created or existing.
 * A `village` plot is another member's on the shared land (the store flags it, `village: true`).
 */
export async function protectPlot(
  context: Pick<SkillContext, "runtime" | "areas" | "landSurvey">,
  kind: PlotKind,
  centre: Position,
  label: string,
  reason: string,
  owner?: string,
  { small, village }: { readonly small?: true | undefined; readonly village?: true | undefined } = {},
): Promise<{ readonly plot: Plot; readonly created: boolean } | { readonly refused: string }> {
  const outcome = await context.runtime.protectPlot({ kind, centre, label, reason, ...(owner !== undefined && { owner }), ...(small === true && { small: true }), ...(village === true && { village: true }) });
  if (outcome.status === "failed") return { refused: outcome.error };
  const plot = plotOf(outcome.area);
  if (plot === undefined) return { refused: `the store kept no plot for ${saidText(label, 80)}` };
  if (outcome.created === true) context.landSurvey?.invalidate();
  noteArea(context, outcome.area);
  return { plot, created: outcome.created === true };
}

/**
 * Protects a built box in a plot (`protect_region` with corners and `land`); `noteArea`. A box stored earlier with no land
 * link (made before its plot) is given back and protected again in the plot's land, so the store links it.
 */
export async function protectBuilt(
  context: SkillContext,
  plot: Plot,
  box: { readonly min: Position; readonly max: Position },
  label: string,
  reason: string,
  owner?: string,
): Promise<AreaOutcome> {
  const request = { min: box.min, max: box.max, label, reason, land: plot.regionId, ...(owner !== undefined && { owner }) };
  let outcome = await context.runtime.protectRegion(request);
  if (outcome.status === "succeeded" && outcome.created === false && outcome.area.landId !== plot.landId) {
    // Protected again whatever the give-back answered: one cut before its answer may have removed the box, and the
    // store keeps one box for the same place and owner.
    await context.runtime.unprotectRegion(outcome.area.regionId);
    forgetArea(context, outcome.area.regionId);
    outcome = await context.runtime.protectRegion(request);
    // Refused with the land (the store keeps no box then): the box alone, as it was before the plot.
    if (outcome.status === "failed") {
      const { land: _land, ...alone } = request;
      outcome = await context.runtime.protectRegion(alone);
    }
  }
  if (outcome.status === "succeeded") noteArea(context, outcome.area);
  return outcome;
}

/** Forgets a region in `context.areas`, the protections this session knows of. */
function forgetArea(context: SkillContext, regionId: number): void {
  const index = context.areas?.findIndex((area) => area.regionId === regionId) ?? -1;
  if (index !== -1) context.areas?.splice(index, 1);
}

/**
 * Protects a house's box in the home plot `reserved` (`protectBuilt`); with no plot reserved (`refused`, the store's
 * text kept as `noPlot`) the box is protected alone, and with `undefined` (not a home) alone without a note. `noteArea` on success.
 */
export async function protectHouseBox(
  context: SkillContext,
  reserved: Awaited<ReturnType<typeof protectPlot>> | undefined,
  box: { readonly min: Position; readonly max: Position },
  label: string,
  reason: string,
  owner?: string,
): Promise<{ readonly outcome: AreaOutcome; readonly noPlot?: string }> {
  if (reserved === undefined) return { outcome: await protectAlone(context, box, label, reason, owner) };
  if ("refused" in reserved) return { outcome: await protectAlone(context, box, label, reason, owner), noPlot: reserved.refused };
  return { outcome: await protectBuilt(context, reserved.plot, box, label, reason, owner) };
}

/** A box protected with no plot (`protect_region` with its corners); `noteArea`. */
async function protectAlone(context: SkillContext, box: { readonly min: Position; readonly max: Position }, label: string, reason: string, owner?: string): Promise<AreaOutcome> {
  const outcome = await context.runtime.protectRegion({ min: box.min, max: box.max, label, reason, ...(owner !== undefined && { owner }) });
  if (outcome.status === "succeeded") noteArea(context, outcome.area);
  return outcome;
}

/** Forgets the areas `isGiven` names that are known here and no longer stored (a give-back cut before its answer). */
function forgetUnstored(context: SkillContext, rows: readonly ProtectedArea[], isGiven: (area: ProtectedArea) => boolean): void {
  for (const known of [...(context.areas ?? [])]) {
    if (isGiven(known) && !rows.some((row) => row.regionId === known.regionId)) forgetArea(context, known.regionId);
  }
}

/** Gives a plot and its built boxes back (`unprotect_region` each); removes them from `context.areas`. */
export async function releasePlot(context: SkillContext, plot: Plot): Promise<SkillResult> {
  const self = context.self ?? "";
  const { values: rows, complete } = await context.runtime.readProtectedRegions();
  const own = rows.find((area) => area.regionId === plot.regionId);
  // The land as the store holds it now: a land whose first plot was released was handed on, so the kept `plot.landId` may be stale.
  const landId = own === undefined ? plot.landId : own.landId ?? own.regionId;
  // Its built boxes first (no plot of their own, the plot's land, inside its columns), then the plot itself.
  const isBuilt = (area: ProtectedArea) => area.plot === undefined && (area.landId ?? area.regionId) === landId && sameOwner(area.owner, self) && insideColumns(area, plot);
  const built = rows.filter(isBuilt);
  const targets = own === undefined ? built : [...built, own];
  // A read cut short does not show that a row is gone.
  if (complete) forgetUnstored(context, rows, (area) => area.regionId === plot.regionId || isBuilt(area));
  if (own === undefined) context.landSurvey?.invalidate(plot.regionId);
  for (const target of targets) {
    const outcome = await context.runtime.unprotectRegion(target.regionId);
    if (outcome.status === "failed") return { status: "failed", detail: outcome.error };
    if (target.regionId === plot.regionId) context.landSurvey?.invalidate(plot.regionId);
    forgetArea(context, target.regionId);
  }
  return { status: "done", detail: `released the ${plot.kind} plot #${plot.regionId} and its ${built.length} built box${built.length === 1 ? "" : "es"}` };
}
