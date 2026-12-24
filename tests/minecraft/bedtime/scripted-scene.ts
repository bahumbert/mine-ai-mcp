// What a scene driving the real Agent with a scripted model needs: a bounded server-paced wait, the idle asks answered and a skill's steps read.
import type { BrainEvent } from "../../../brain/src/brain-log.ts";
import type { ScriptedModel } from "../../../brain/src/testing-model.ts";
import { waitServerTicks } from "../drivers/server-ticks.ts";
import type { ScenarioContext } from "../scenario.ts";

/** Waits for a server-paced condition; a bound that runs out or a stall fails with the wait's own word. */
export async function waitFor(bot: ScenarioContext["bot"], label: string, ticks: number, until: () => boolean, signal: AbortSignal): Promise<void> {
  const result = await waitServerTicks(bot, ticks, { signal, until });
  if (result !== "until") throw new Error(`${label}: ${result}`);
}

/** The journal's steps of `skill`, each with any outcome (so a failed one ends a wait at once). */
export function skillSteps(events: readonly BrainEvent[], skill: string): Extract<BrainEvent, { kind: "step" }>[] {
  return events.filter((event): event is Extract<BrainEvent, { kind: "step" }> => event.kind === "step" &&
    typeof event.input === "object" && event.input !== null && Reflect.get(event.input, "skill") === skill);
}

/** Answers the idle agent's asks with `{ done }` once the script is spent; each such answer is counted (the scene's report). */
export function answerSpentScript(model: ScriptedModel): { extra: () => number } {
  let extra = 0;
  const complete = model.complete.bind(model);
  model.complete = async (turns) => {
    try { return await complete(turns); }
    catch (error) {
      if (!String(error).includes("no scripted reply left")) throw error;
      extra += 1;
      return { text: JSON.stringify({ done: "idle" }), promptTokens: null, contextTokens: null };
    }
  };
  return { extra: () => extra };
}
