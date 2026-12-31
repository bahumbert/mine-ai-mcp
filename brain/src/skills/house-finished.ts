// A house whose parts all stand: its claim sign, its record as a place and home (a wall: as a place), and the words the step ends with.
import { placeText } from "#src/world/place-text.js";
import { houseBox } from "../building/house-site.ts";
import { wallRun, type HousePlan } from "../building/plan.ts";
import { remadeClause } from "../building/tool-loss.ts";
import type { KnownPlace } from "../mind.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { BUILD_COMPLETE, noteUnfinished } from "./build-house.ts";
import { claimAtEnd, type ClaimResult } from "./claim-sign.ts";
import { builtHouseEnd, smallHomeMarks } from "./small-home-build.ts";
import { noteAfterFinish, type PreviousNote } from "./unfinished-note.ts";

/** Confirmed text needs no end-pass repair; every other result gets the planned final check. */
export function claimWritten(claim: ClaimResult | null): boolean {
  return claim !== null && ["standing", "placed", "filled"].includes(claim.status);
}

/** Sign trouble describes the claim, without changing a successfully built house's result. */
export function claimClause(claim: ClaimResult | null, owner: string | undefined): string {
  if (claim === null) return "";
  return claimWritten(claim) ? `; claim sign placed: ${owner}; ${claim.detail}` : `; no claim sign yet: ${claim.status}; ${claim.detail}`;
}

/** What {@link finishHouse} is told of a house whose parts all stand: how it was built, its claim so far and what the step still has to say. */
export interface FinishedHouse {
  readonly own: boolean;
  readonly plan: HousePlan;
  readonly identity: Pick<UnfinishedHouse, "owner" | "dimension">;
  /** The note this house replaced, or the one it kept of that note (`noteAfterFinish`). */
  readonly noteBefore: UnfinishedHouse | PreviousNote | null;
  readonly replacedWhenBuilt: string;
  readonly claim: ClaimResult | null;
  readonly claimRecord: UnfinishedHouse["claim"];
  readonly remadeNotes: { readonly item: string; readonly note: string }[];
  /** Why the home has no plot; undefined when it has one. */
  readonly noPlot: string | undefined;
  /** Leaves the house unfinished with `part` parts standing (a stop before the record is made). */
  readonly leaveUnfinished: (part: number) => void;
}

/** A house whose parts all stand: its sign written if it was not yet, remembered, and told as built (a wall: as finished). */
export async function finishHouse(context: SkillContext, finished: FinishedHouse): Promise<SkillResult> {
  const { own, plan, identity, remadeNotes, noPlot, replacedWhenBuilt } = finished;
  const { template } = plan;
  const { kind } = template;
  const what = `a ${kind}`;
  let { claim, claimRecord } = finished;
  if (!claimWritten(claim)) {
    claim = await claimAtEnd(context, { plan, identity, what }, claimRecord, claim);
    claimRecord = claim?.claim ?? claimRecord;
    // Only a cancel ends the step: a claim stopped by anything else is told with the built house.
    if (context.signal.aborted) {
      finished.leaveUnfinished(plan.batches.length - 1);
      return { status: "stopped" };
    }
  }
  const name = `the ${kind} you built${own ? "" : ` for ${identity.owner ?? context.requester}`}`;
  const clauses = `${claimClause(claim, identity.owner)}${replacedWhenBuilt}${remadeClause(remadeNotes)}`;
  // The claim sign is no part of the bill: with it still to write, the build is not over, so the words wait for it.
  const complete = builtHouseEnd(plan, claim === null || claimWritten(claim) ? BUILD_COMPLETE : "");
  // The slot changes only once the build is remembered: a brain killed in between still has its note. It then holds the
  // note this house replaced, or the one it kept of that note, unless a note's house is this one (`noteAfterFinish`).
  const after = () => noteUnfinished(context, noteAfterFinish(context, plan, identity.dimension, finished.noteBefore));
  if (template.structure !== "house") {
    const wall = rememberFinishedWall(context, plan, name, clauses, complete);
    after();
    return wall;
  }
  const { door, facing } = plan.site;
  await rememberHouse(context, finished, name, claimRecord);
  after();
  return { status: "done", built: true, ...wholeIfComplete(complete), detail: `built ${what}, door at ${placeText(door)} facing ${facing}${clauses}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}${complete}` };
}

/** The `whole` mark of a done build: only a result ending in the build-is-complete words leaves nothing of the house (spec 2026-12-26-l7-goal-end D1). */
export function wholeIfComplete(complete: string): { readonly whole?: true } {
  return complete === BUILD_COMPLETE ? { whole: true } : {};
}

/**
 * Remembers a finished house as a place; the first own house it knows (no home record, no own house learned before:
 * an older memory's nearest own house is already its home) is also its home, the choice of `set_home` coming later.
 */
async function rememberHouse(context: SkillContext, { own, plan, identity }: Pick<FinishedHouse, "own" | "plan" | "identity">, name: string, claim: UnfinishedHouse["claim"]): Promise<void> {
  const { template } = plan;
  const { door, facing } = plan.site;
  const memory = { door, facing, materials: plan.materials, ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }), ...smallHomeMarks(plan) };
  // A classic file is remembered by its size and style as before; any other template by its id and family.
  const house: NonNullable<KnownPlace["house"]> = template.classic === undefined
    ? { template: template.id, family: template.family, ...memory }
    : { size: template.classic.size, style: template.classic.style, ...memory };
  const firstOwn = own && context.setHome !== undefined && context.home?.() === null && (context.ownHouses?.().length ?? 0) === 0;
  context.remember?.({ name, detail: houseDetail(plan), ...(own && { own: true }), house });
  if (firstOwn) context.setHome?.({ name, door, facing, dimension: identity.dimension ?? (await context.runtime.status()).dimension, ...houseBox(plan.batches.flat()), house });
}

/** The detail a remembered house is listed with: its door, its facing and the roof to stand on. */
export function houseDetail(plan: HousePlan): string {
  const { door, facing } = plan.site;
  const roof = plan.roofTop;
  return `door ${door.x} ${door.y} ${door.z} facing ${facing}; stand on its roof at ${roof.x} ${roof.y} ${roof.z}`;
}

/**
 * Remembers a finished wall as a place to go back to, never a house or a home (spec build-engine-stages-order-registry-a1
 * Q-W5): no `house`, and no `own` either, which alone counts as having a home (`homeOf`, the no-home opportunity). The
 * result it gives never starts with "built": the run analysis counts those as houses.
 */
function rememberFinishedWall(context: SkillContext, plan: HousePlan, name: string, clauses: string, complete: string): SkillResult {
  const { door: start, facing } = plan.site;
  const { toward, length } = wallRun(plan);
  const where = `${start.x} ${start.y} ${start.z} facing ${facing}, running ${toward} for ${length} blocks`;
  context.remember?.({ name, detail: `start ${where}` });
  return { status: "done", ...wholeIfComplete(complete), detail: `finished a ${plan.template.kind}, start at ${where}${clauses}${complete}` };
}
