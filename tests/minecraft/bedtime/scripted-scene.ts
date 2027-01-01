// What a scene driving the real Agent with a scripted model needs: a bounded server-paced wait, the idle asks answered, a
// skill's steps read, and a scene's run on a bedtime agent of its own.
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import type { BrainEvent } from "../../../brain/src/brain-log.ts";
import type { ScriptedModel } from "../../../brain/src/testing-model.ts";
import { waitServerTicks } from "../drivers/server-ticks.ts";
import type { ScenarioContext } from "../scenario.ts";
import { createBedtimeAgent } from "./agent.ts";

export type BedtimeScene = Awaited<ReturnType<typeof createBedtimeAgent>>;
export type Cell = { x: number; y: number; z: number };

/** The block cell a position is in. */
export const flooredCell = ({ x, y, z }: Cell): Cell => ({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });

/**
 * Runs `play` on a bedtime agent of its own, with the cell the bot stands in at the start; its words are the success. A
 * failure carries where the bot stands and what `record` reads. `cleanup` runs before the agent closes, on every end.
 */
export async function playOnBedtimeAgent(
  context: ScenarioContext,
  play: (scene: BedtimeScene, start: Cell, signal: AbortSignal) => Promise<string>,
  end: { record: (scene: BedtimeScene) => string; cleanup: () => void },
): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  answerSpentScript(scene.action);
  const start = flooredCell(bot.entity.position);
  try {
    return { status: "succeeded", detail: await play(scene, start, signal) };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; at ${JSON.stringify(flooredCell(bot.entity.position))}; ${end.record(scene)}` };
  } finally {
    end.cleanup();
    await scene.close();
  }
}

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
