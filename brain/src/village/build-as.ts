// What `build` with `as` shares between the warehouse (`warehouse-build.ts`) and a free house (`free-house.ts`;
// collaboration S3 D1-D2 and D4): the house a step goes back to, the refusals both give, and how a build ends. Its site is
// `village-site.ts`. The model chooses to build; code says why it cannot.
import type { Step } from "../actions.ts";
import { feelingOf } from "../activity-draw.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { builtWith } from "../building/house-facts.ts";
import { houseBox } from "../building/house-site.ts";
import type { HousePlan } from "../building/plan.ts";
import { classicTemplate, resumeStep, templateFor, templateOfKind, TEMPLATES, type BuildAs } from "../building/templates.ts";
import { bareDimension, sameCentre, type Plot } from "../land/plots.ts";
import { releasePlot } from "../land/reserve.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import type { PreviousNote } from "../skills/unfinished-note.ts";
import type { HouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";

/** The work prompt's warehouse, only while building it is offered: the places for it beside the village land, if any. */
export interface WarehouseLines {
  readonly room: string | null;
}

/** How a step takes a place of the room line: no place named by the line's own words, no coordinates. */
export const placeClause = (noun: string): string => `Place it at a place of the room for a ${noun} ("beside" its plot, "side" its direction), no x y z.`;

/** Whether the persona loves or likes building: only then is a building for the village offered to it (S3 D1, D4). */
export function likesBuilding(tastes: VillageDeps["tastes"]): boolean {
  const feeling = feelingOf("building", tastes);
  return feeling === "loves" || feeling === "likes";
}

/** A `build` "as" about to start: the house left unfinished, the one it goes back to, and the dimension it is asked in. */
export interface BuildStart {
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly resumed: UnfinishedHouse | null;
  readonly dimension: string;
}

/** The door of the house built "as" left unfinished in this dimension, which the next `build` of the same `as` goes back to; else null. */
export function leftAs(step: Extract<Step, { skill: "build" }>, unfinished: UnfinishedHouse | null | undefined, dimension: string): Position | null {
  if (step.as === undefined || unfinished?.as !== step.as || unfinished.dimension === undefined) return null;
  return sameDimensionName(unfinished.dimension, dimension) ? unfinished.site.door : null;
}

/**
 * Whether a `build` step goes on with the unfinished structure of its template, built as it was (`resumable`,
 * `build-house.ts`, which also asks how near the step is; a wall resumes too, it is built through the same rule).
 */
export function sameTemplateUnfinished(context: Pick<SkillContext, "style" | "templates">, step: Extract<Step, { skill: "build" }>, unfinished: UnfinishedHouse): boolean {
  if (unfinished.as !== step.as) return false;
  const templates = context.templates ?? TEMPLATES;
  const template = step.template === undefined ? classicTemplate(context.style, step.size ?? "small", templates) : templateFor(step.template, templates);
  return template !== undefined && (unfinished.template ?? templateOfKind(unfinished.kind, templates)?.id) === template.id;
}

/**
 * Whether a `build` step goes on with the unfinished house rather than another: a house, of its template, built as it was
 * (`buildSite`, `danger-hold.ts`, which walks back to it only for a house).
 */
export function resumesUnfinished(context: Pick<SkillContext, "style" | "templates">, step: Extract<Step, { skill: "build" }>, unfinished: UnfinishedHouse): boolean {
  return step.structure === "house" && sameTemplateUnfinished(context, step, unfinished);
}

/** How a build "as" ended: whether every part stands, and the dimension it stands in. */
interface BuildEnd {
  readonly built: boolean;
  readonly dimension: string | undefined;
}

/**
 * After a build "as": with every part standing it is told (the warehouse ready, the free house on the card); else its plot
 * is kept while its unfinished note is, and released with the end told.
 */
export async function settleBuildAs(context: SkillContext, as: BuildAs, plan: HousePlan, plot: Plot, { built, dimension }: BuildEnd): Promise<void> {
  const village = context.villageMove;
  if (built) {
    if (as === "warehouse") village?.warehouse?.built(plot.centre);
    else village?.freeHouses?.built(freeTold(context.self ?? "", plan), dimension);
    return;
  }
  const note = context.building?.unfinished;
  if (note?.as === as && sameCentre(note.site.door, plot.centre)) return;
  const released = await releasePlot(context, plot);
  if (released.status !== "done") return;
  if (as === "warehouse") village?.warehouse?.released(plot.centre);
  else village?.freeHouses?.released(plot.centre);
}

/** The free house of `builder` built to `plan`, as its card tells it. */
function freeTold(builder: string, plan: HousePlan): HouseTold {
  const { template } = plan;
  const { min, max } = houseBox(plan.batches.flat());
  return { builder, ...builtWith(plan), min, max, template: template.id, ...(template.classic !== undefined && { size: template.classic.size, style: template.classic.style }) };
}

/** Why a house for the village may not be started by one who is no member of one, the words of each case in `why`; null for a member. */
export function memberRefusal(context: SkillContext, why: { readonly moving: string; readonly none: string }): string | null {
  const village = context.villageMove?.warehouse;
  const moving = village?.movingTo() ?? null;
  if (moving !== null) return `your move beside ${moving} is not done: ${why.moving}; build your house there first, without "as"`;
  return village === undefined || !village.isMember() ? `you are in no village: ${why.none}; build without "as"` : null;
}

/** The dimension a house stands in when it is not `dimension`, else null: from here no step resumes it. */
function awayIn(house: Pick<UnfinishedHouse, "dimension">, dimension: string): string | null {
  return house.dimension !== undefined && !sameDimensionName(house.dimension, dimension) ? bareDimension(house.dimension) : null;
}

/** The refusal of a new house "as" while one is unfinished; from another dimension no step here would resume it. */
export function unfinishedRefusal(noun: string, unfinished: UnfinishedHouse, dimension: string): string {
  const away = awayIn(unfinished, dimension);
  const finish = away === null ? `: ${resumeStep(unfinished)} finishes it` : ` in ${away}: finish it there`;
  return `your ${noun} is unfinished${finish}, or abandon_house gives it up`;
}

/**
 * The refusal while the unfinished house "as" is kept behind the house begun after it (`unfinished`, in the slot): that
 * one is finished or given up first, which brings the kept note back. `replaced`: the one in the slot is not to be
 * finished (another member's warehouse stands for the village), so only giving it up is told.
 */
export function keptRefusal(noun: string, unfinished: UnfinishedHouse, kept: PreviousNote, dimension: string, replaced = false): string {
  const [away, keptAway] = [awayIn(unfinished, dimension), awayIn(kept, dimension)];
  const finish = away === null ? `: ${resumeStep(unfinished)} finishes that one` : ` in ${away}: finish that one there`;
  const first = replaced ? ": abandon_house gives that one up" : `${finish}, or abandon_house gives it up`;
  const then = keptAway === null ? `${resumeStep(kept)} goes on with your ${noun}` : `go on with your ${noun} in ${keptAway}`;
  return `your ${noun} is unfinished, kept behind the ${unfinished.kind} you began after it${first}; then ${then}`;
}
