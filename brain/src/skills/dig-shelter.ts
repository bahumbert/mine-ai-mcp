// The model-callable shelter skill supplies objective, memory and liveness context to the shelter flow.
import { withoutOwnPlots } from "../../../src/world/protected-regions.ts";
import type { Step } from "../actions.ts";
import { shelterNightOf } from "../agent/situations.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { digShelterFlow } from "../shelter/dig-in.ts";
import { withResumes } from "../shelter/resume.ts";
import type { SkillContext, SkillResult } from "../skills.ts";

/** The result of a daytime dig_shelter without minutes: it is refused, so the work tier sees it failed (plan 2026-12-19-day-dig-in). */
export const SHELTER_NO_NIGHT = '[SHELTER_NO_NIGHT] no night here: dig_shelter without "minutes" digs nothing while it is not night, and it never waits for night. To hide now: {"skill":"dig_shelter","minutes":<1-15>}.';

/** Whether it is a night to shelter from: the game's night, or the evening before it. */
export async function shelterNight(runtime: Pick<BotRuntime, "status">): Promise<boolean> {
  return shelterNightOf(await runtime.status());
}

/** Dig in when asked, protecting the objective's materials and remembering the finished hole. */
export async function digShelter(context: SkillContext, step: Extract<Step, { skill: "dig_shelter" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  if (step.minutes === undefined && !shelterNightOf(snapshot)) return withResumes({ status: "failed", detail: SHELTER_NO_NIGHT }, []);
  return digShelterFlow({
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: withoutOwnPlots(context.areas ?? [], context.self),
    needed: context.needed?.(snapshot),
    owed: context.owed,
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
  }, step, context.shelterExitRequested, context.shelterBegunByDay);
}
