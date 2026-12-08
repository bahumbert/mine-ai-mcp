// The `sleep` skill: one runtime sleep and, at night where a carried bed has no safe zone, the shelter dug for it.
import { sleepResultSchema } from "#src/actions/sleep/contract.js";
import type { Step } from "../actions.ts";
import { bedShelterFlow } from "../shelter/bed-shelter.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { shelterNight } from "./dig-shelter.ts";
import { resultOf } from "./single-action.ts";

/** Sleeps; a night `[BED_NO_SAFE_ZONE]` digs the bed shelter (owner 2026-12-07), by day it is the step's failure. */
export async function sleep(context: SkillContext, _step: Extract<Step, { skill: "sleep" }>, why: string): Promise<SkillResult> {
  const outcome = await context.body.act("sleep", {}, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.code === "BED_NO_SAFE_ZONE" && await shelterNight(context.runtime)) return await shelterWithBed(context);
  // A night call answers only once the bot is out of bed and a day call only sets the respawn point: the detail is what the
  // action observed, "slept" only for an answer this brain cannot read (report 2026-11-29-p410sc-sleep-answer-analysis).
  return resultOf("sleep", outcome, (result) => sleepResultSchema.safeParse(result).data?.sleep?.observation ?? "slept");
}

/** The bed shelter with what a `dig_shelter` step gets, and the hook that tells the host she is sheltering. */
async function shelterWithBed(context: SkillContext): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  return await bedShelterFlow({
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: context.areas ?? [],
    needed: context.needed?.(snapshot),
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
    shelterPhase: context.shelterPhase,
  }, context.shelterExitRequested);
}
