// The model-callable shelter skill supplies objective, memory and liveness context to the shelter flow.
import { withoutOwnPlots } from "../../../src/world/protected-regions.ts";
import type { Step } from "../actions.ts";
import { carriedKnown } from "../agent/hunger-watch.ts";
import { shelterNightOf } from "../agent/situations.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { templateOfHouse } from "../building/templates.ts";
import { carriesFood } from "../gathering/food-source.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import { digShelterFlow } from "../shelter/dig-in.ts";
import { HOME_NO_NIGHT, homeLayout, homeShelterFlow } from "../shelter/home-shelter.ts";
import { doorGone, plainDigStep, readDoorway } from "../shelter/home-shut.ts";
import { withResumes, type ShelterContext } from "../shelter/resume.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { REGENERATION_HUNGER } from "../../../src/world/food.ts";
import { placeText } from "#src/world/place-text.js";
import { markHomeHung } from "./set-home.ts";

/** The result of a daytime dig_shelter without minutes: it is refused, so the work tier sees it failed (plan 2026-12-19-day-dig-in). */
export const SHELTER_NO_NIGHT = '[SHELTER_NO_NIGHT] no night here: dig_shelter without "minutes" digs nothing while it is not night, and it never waits for night. To hide now: {"skill":"dig_shelter","minutes":<1-15>}.';

/** The sentence a daytime refusal adds when a hide heals nothing: food under the regeneration bar and no food carried (`""` otherwise). */
export function hideHealsNothing(snapshot: BotSnapshot): string {
  return snapshot.food < REGENERATION_HUNGER && carriedKnown(snapshot) && !carriesFood(snapshot) ? ` Your food is ${snapshot.food}/20: a hide heals nothing under ${REGENERATION_HUNGER}.` : "";
}

/** Whether it is a night to shelter from: the game's night, or the evening before it. */
export async function shelterNight(runtime: Pick<BotRuntime, "status">): Promise<boolean> {
  return shelterNightOf(await runtime.status());
}

/** Dig in when asked, protecting the objective's materials and remembering the finished hole. */
export async function digShelter(context: SkillContext, step: Extract<Step, { skill: "dig_shelter" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  if (step.home === true) return shutInHome(context, step.minutes, snapshot);
  if (step.minutes === undefined && !shelterNightOf(snapshot)) return withResumes({ status: "failed", detail: SHELTER_NO_NIGHT + hideHealsNothing(snapshot) }, []);
  // The hole the memory holds: a dig_shelter from inside it keeps that hole, digging nothing at full depth and on from
  // where it ended under that (spec 2027-01-01-p5-nights D4).
  return digShelterFlow({ ...shelterContextOf(context, snapshot), remembered: context.shelter?.() ?? null }, step, context.shelterExitRequested, context.shelterBegunByDay);
}

/** What both shelter steps give their flow. */
function shelterContextOf(context: SkillContext, snapshot: BotSnapshot): ShelterContext {
  return {
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: withoutOwnPlots(context.areas ?? [], context.self),
    needed: context.needed?.(snapshot),
    owed: context.owed,
    dugBack: context.dugBack,
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
  };
}

/** The refusal of no small home of mine: the plain step names the way to dig in instead. */
const noHome = (instead: string) => `I have no small home of mine to shut myself in: ${instead}`;

/**
 * The home step: shuts the bot in its own small home (spec 2026-12-24-small-homes D2a). The record's house names the
 * template; a hung house is stayed in behind its door, and one whose doorway holds no door now is shut as a doorless one.
 * Without minutes it waits for the night, as the plain step does.
 */
async function shutInHome(context: SkillContext, minutes: number | undefined, snapshot: BotSnapshot): Promise<SkillResult> {
  const record = context.home?.() ?? null;
  const house = record?.house;
  const byDay = !shelterNightOf(snapshot);
  const instead = `dig in with ${plainDigStep(byDay)} instead`;
  if (record === null || house === undefined || house.starter !== true) return withResumes({ status: "failed", detail: noHome(instead) }, []);
  if (!sameDimension(record.dimension, snapshot.dimension)) return withResumes({ status: "failed", detail: `my small home at ${placeText(house.door)} is not in this dimension: ${instead}` }, []);
  const template = templateOfHouse(house, context.templates);
  if (template === undefined) return withResumes({ status: "failed", detail: noHome(instead) }, []);
  const unhung = () => markHomeHung(context, house.door, record.dimension, false);
  const layout = house.hung === true ? homeLayout({ template, house }) : null;
  const gone = layout !== null && doorGone({ doorway: await readDoorway(context.runtime, layout) });
  if (gone) unhung();
  if (minutes === undefined && byDay) return withResumes({ status: "failed", detail: HOME_NO_NIGHT + hideHealsNothing(snapshot) }, []);
  const shelter: ShelterContext = { ...shelterContextOf(context, snapshot), onDoorFound: () => markHomeHung(context, house.door, record.dimension) };
  const home = { template, house: gone ? { ...house, hung: false } : house };
  return homeShelterFlow(shelter, home, { minutes, onDoorGone: unhung }, context.shelterExitRequested, context.shelterBegunByDay);
}
