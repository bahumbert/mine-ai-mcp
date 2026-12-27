// What a running step is wired to (`step-runner.ts`): the shelter's cooperative end, and the watches on the body's actions.
import { MEMORY_TOOLS, type Body } from "../body.ts";
import type { ActionTime } from "../activities.ts";
import type { DeathWatch } from "../death-watch.ts";
import type { GainWatch } from "../gain-watch.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { SkillContext } from "../skills.ts";
import type { Work } from "./work.ts";

/**
 * A `dig_shelter` step, and a `sleep` step that may dig one, can be asked to end cooperatively: the ask goes on the
 * running record, and the skill gets the hooks that answer it and report back to that record.
 */
export function wireShelter(running: NonNullable<Work["running"]>): Pick<SkillContext, "shelterExitRequested" | "shelterBegunByDay" | "shelterPhase"> {
  if (running.step.skill !== "dig_shelter" && running.step.skill !== "sleep") return {};
  let exitRequested = false;
  running.requestShelterExit = (requested) => { exitRequested = requested; };
  return {
    shelterExitRequested: () => exitRequested,
    shelterBegunByDay: (byDay) => { running.shelterBegunByDay = byDay; },
    shelterPhase: (on) => { running.shelterPhase = on; },
  };
}

/**
 * Puts the running step on the body: no action but a memory note is sent once the bot has died during the step, and
 * every action is told to both watches and timed. The returned release clears only what is still this step's: a newer
 * step may have replaced it while this one unwound.
 */
export function wireBody(body: Body, death: DeathWatch, gain: GainWatch, actions: ActionTime[]): () => void {
  const gate: NonNullable<Body["beforeSubmit"]> = (tool) => MEMORY_TOOLS.has(tool) ? Promise.resolve(false) : death.check();
  const report: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    gain.alive();
    death.actionEnded(outcome);
    if (!MEMORY_TOOLS.has(tool)) actions.push({ tool, input, ms, ended: monotonicNow() });
  };
  body.beforeSubmit = gate;
  body.onAction = report;
  return () => {
    if (body.beforeSubmit === gate) body.beforeSubmit = null;
    if (body.onAction === report) body.onAction = null;
  };
}
