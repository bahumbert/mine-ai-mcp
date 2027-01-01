// A build of her own house looks at its site before it digs: a house already standing there is refused, and the next best known spot is named (plan 2026-12-28-fix-shared-homes Task 2).
import { placeText } from "#src/world/place-text.js";
import type { Step } from "../actions.ts";
import { houseStands } from "../building/house-standing.ts";
import { styleOrDefault, type HousePlan } from "../building/plan.ts";
import { homeSites, type HomeSite } from "../building/site-survey.ts";
import { BodyDown } from "../body-down.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { holdSite } from "./site-prep.ts";
import { sameCell } from "./structure-audit.ts";

/** The start of a refusal's detail: a house of the site already stands there (`build-house` keeps this text whole in its result). */
export const TAKEN_HEAD = "a house already stands at ";

/** What the build is about: its plan, the step it came from, whose house it is, and the unfinished house it resumes (null: a new one). */
export interface Taken {
  readonly plan: HousePlan;
  readonly step: Extract<Step, { skill: "build" }>;
  readonly own: boolean;
  readonly resumed: UnfinishedHouse | null;
}

/** What the build does to its own site when it is refused: gives up the house it noted, and gives back what it holds. */
export interface TakenHooks {
  giveBack(): Promise<void>;
  giveUp(): void;
}

/**
 * The refusal of a build of her own house at a site where a house already stands: null (no read, nothing changed) for a
 * wall of another player, a structure that is no house, a resumed house whose site is levelled and has its parts
 * (`prepared` and past its first part), and the door of one of her houses. Otherwise the walls are read: a house standing
 * gives up this build's note and plot, holds the site for the offer and names the next best known spot (a starter), and a
 * cancel during the read gives back and stops. A read of the next spot that throws gives no spot; a body loss is rethrown.
 */
export async function takenSiteRefusal(context: SkillContext, at: Taken, hooks: TakenHooks): Promise<SkillResult | null> {
  const { plan, step, own, resumed } = at;
  const starter = plan.template.starter === true;
  // A resumed house with its site levelled and a part built is resumed as before: its own walls are not refused.
  const checked = resumed === null || resumed.prepared === false || (resumed.part === 0 && starter);
  if (!own || plan.template.structure !== "house" || !checked) return null;
  if (context.ownHouses?.().some(({ house }) => house !== undefined && sameCell(house.door, plan.site.door)) === true) return null;
  const status = await context.runtime.status();
  const stands = await houseStands(context.runtime, status.dimension, plan.site.door, { template: plan.template, site: plan.site });
  if (context.signal.aborted) {
    await hooks.giveBack();
    return { status: "stopped" };
  }
  if (!stands) return null;
  hooks.giveUp();
  await hooks.giveBack();
  await holdSite(context, plan);
  // A far spot is no use to a step placed by "beside" or "side", nor to a move whose partner is there to build beside.
  const placed = step.beside !== undefined || step.side !== undefined || context.villageMove?.pendingMove()?.partnerOnline === true;
  const next = starter && !placed ? await nextSpot(context, status) : null;
  const head = `${TAKEN_HEAD}${placeText(plan.site.door)}: `;
  const body = resumed === null ? "nothing was dug or built there" : `your unfinished ${plan.template.kind} there is given up, nothing was dug or built`;
  const other = placed ? `; try another "beside" or "side"` : "; build somewhere else";
  const tail = next === null ? other : `; the next best known spot: ${JSON.stringify({ ...step, x: next.door.x, y: next.door.y, z: next.door.z })} builds it there`;
  return { status: "failed", detail: `${head}${body}${tail}` };
}

/** The first known spot a small home can be built on (`homeSites`, one site); none when the read throws, except a lost body. */
async function nextSpot(context: SkillContext, status: BotSnapshot): Promise<HomeSite | null> {
  try {
    const sites = await homeSites(context.runtime, status, await context.runtime.protectedRegions(), styleOrDefault(context.style), context.self ?? "", 1);
    return sites[0] ?? null;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return null;
  }
}
