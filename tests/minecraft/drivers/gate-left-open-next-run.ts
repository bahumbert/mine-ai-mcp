// The left-open gate scene (spec 2026-12-21 D4, ranching-food-and-gates Task 8). Run 1's goal range takes in the gate cell,
// so the run ends with its body over the gate and the gate stays open: the run fails "The bot still occupies the doorway.".
// Run 2 walks on, and the next run of the navigator closes that gate once its body has left the doorway, on its way to its
// target (the body-in-doorway case; a body outside the doorway is the unit tests' case). Witnesses: A the server reads the
// gate open after run 1, B it reads shut after run 2 (also the scenario's blockAt goal), C run 2 succeeds.
import { z } from "zod";
import { viewBlocksResultSchema } from "@aibengineering/mine-ai-mcp";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { navigateResultSchema } from "../../../src/actions/navigate/contract.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks for the server to send a gate's state change before the scene reads it (the pen scene's answer margin). */
const STATE_TICKS = 20;

const paramsSchemaIn = (arena: ArenaFrame) => z.strictObject({
  gate: arenaCell(arena),
  firstTarget: arenaCell(arena),
  secondTarget: arenaCell(arena),
  range: z.number().int().nonnegative(),
});

type Cell = { readonly x: number; readonly y: number; readonly z: number };

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { gate, firstTarget, secondTarget, range } = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const navigateTo = (target: Cell) => context.call("navigate", { ...target, range, dig: false, scaffold: false });
  const gateOpen = async (): Promise<boolean | undefined> => {
    const output = await context.call("view_blocks", { cells: [gate] });
    return viewBlocksResultSchema.parse(output.result).blocks.cells[0]?.open;
  };
  const doorway = `Doorway at ${gate.x},${gate.y},${gate.z}: The bot still occupies the doorway.`;

  // Run 1: the route ends over the gate cell, so the passage is not restored and the run fails naming it.
  const first = await navigateTo(firstTarget);
  const firstResult = navigateResultSchema.safeParse(first.result);
  if (!firstResult.success || firstResult.data.status !== "failed" || !firstResult.data.error.includes(doorway)) {
    return { status: "failed", detail: `run 1: expected a failure naming ${JSON.stringify(doorway)}; ${first.summary}` };
  }
  if (await waitServerTicks(context.bot, STATE_TICKS) !== "moved") {
    return { status: "failed", detail: `run 1: the server clock stood still before the gate read; ${first.summary}` };
  }
  // Witness A: the server reads the gate open with the body in its doorway.
  const openAfterFirst = await gateOpen();
  if (openAfterFirst !== true) {
    const reads = openAfterFirst === undefined ? "no state" : openAfterFirst ? "open" : "shut";
    return {
      status: "failed",
      detail: `witness A: the gate ${gate.x},${gate.y},${gate.z} reads ${reads} after run 1, expected open; ${first.summary}`,
    };
  }

  // Run 2: the next run closes the gate it inherits once the body has left the doorway; witness C is its success.
  const second = await navigateTo(secondTarget);
  if (second.result.status !== "succeeded") {
    return { status: "failed", detail: `witness C: run 2 expected succeeded; ${second.summary}` };
  }
  if (await waitServerTicks(context.bot, STATE_TICKS) !== "moved") {
    return { status: "failed", detail: `run 2: the server clock stood still before the gate read; ${second.summary}` };
  }
  // Witness B: the server reads the gate shut after run 2.
  const openAfterSecond = await gateOpen();
  if (openAfterSecond !== false) {
    const reads = openAfterSecond === undefined ? "no state" : "open";
    return {
      status: "failed",
      detail: `witness B: the gate ${gate.x},${gate.y},${gate.z} reads ${reads} after run 2, expected shut; ${second.summary}`,
    };
  }
  return { status: "succeeded", detail: `run 1 ended in its doorway with the gate open; run 2 ${second.summary}; the gate reads shut` };
}
