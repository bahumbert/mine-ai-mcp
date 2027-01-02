// Two navigates out of a flooded one-column hole under a dirt roof: the first walk is the one the breath reflex used to cut.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const cellSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const requestSchema = z.strictObject({
  /** Arena-local feet cells the Actor walks to, in order; each walk starts where the last one ended. */
  walks: z.array(z.tuple([z.number().int(), z.number().int(), z.number().int()])).min(1),
  /** Server ticks before the first action, for the water to settle into the hole (the scene's 100, used by the runs of 2026-12-29 and 2027-01-01). */
  settleTicks: z.number().int().nonnegative(),
  /** The head cell's flowing level: 1 under the dirt roof; 8 in the roof-less control, where the column falls straight through. */
  flowLevel: z.number().int().min(0).max(15),
  /** The head cell of the hole. */
  flowCell: cellSchema,
  /** The feet cell of the hole: falling water. */
  fallingCell: cellSchema,
  /** The health the Actor must still have after both walks. */
  minimumHealth: z.number(),
});

/** Falling water is at level 8 and up (FULL_FLUID_AMOUNT in src/world/eyes-in-water.ts). The scene: red on the base 1 of 1 at each rate (2026-12-29, run scenes-red-20261229-040529); green 15 of 15 at each rate (2027-01-01, run scenes-green-water-20270101-105331). */
const FALLING_LEVEL = 8;

/** A receipt as one line of the detail: which survival reflex or observer, and what kind of evidence. */
function describeReceipt(receipt: Pick<SurvivalReceipt, "kind" | "source">): string {
  return `${receipt.source} ${receipt.kind}`;
}

/** The water's level in a cell, or what is there instead. */
function describeCell(bot: Bot, cell: Vec3): string {
  const block = bot.blockAt(cell);
  if (block?.name !== "water") return block?.name ?? "nothing";
  return `water level ${Number(block.getProperties().level)}`;
}

/** Why the hole is not the scene the walk needs, or undefined when it is. */
function sceneMismatch(bot: Bot, flow: Vec3, falling: Vec3, flowLevel: number): string | undefined {
  const flowing = bot.blockAt(flow);
  if (flowing?.name !== "water" || Number(flowing.getProperties().level) !== flowLevel) {
    return `${flow} holds ${describeCell(bot, flow)}, expected water level ${flowLevel}`;
  }
  const feet = bot.blockAt(falling);
  if (feet?.name !== "water" || Number(feet.getProperties().level) < FALLING_LEVEL) {
    return `${falling} holds ${describeCell(bot, falling)}, expected falling water`;
  }
  return undefined;
}

/** The text a result carries: an unsuccessful result's error, or a succeeded result's afterGoal. */
function resultWords(call: ScenarioCall): string {
  return call.result.status === "succeeded" ? call.result.afterGoal ?? "" : call.result.error;
}

/** A breath cut shows in the walk's result text or in an interruption it reports. */
function cutByBreath(call: ScenarioCall): boolean {
  return resultWords(call).includes("[BREATH]") || (call.interruptions ?? []).some((reason) => reason.includes("[BREATH]"));
}

/** Let the water settle, check the hole is the one the walk is for, then walk each cell in order and record every step. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { walks, settleTicks, flowLevel, flowCell, fallingCell, minimumHealth } = requestSchema.parse(context.scenario.params);
  if (!context.onSurvivalReceipt) return { status: "failed", detail: "invalid evidence: no survival receipt observer" };
  const { bot, arena } = context;
  const receipts: string[] = [];
  const stopReceipts = context.onSurvivalReceipt((receipt) => receipts.push(describeReceipt(receipt)));
  try {
    if ((await waitServerTicks(bot, settleTicks, { signal: context.signal })) === "stalled") {
      return { status: "failed", detail: "the server's clock stood still" };
    }
    const world = (cell: { x: number; y: number; z: number }) => new Vec3(...arena.world([cell.x, cell.y, cell.z]));
    const mismatch = sceneMismatch(bot, world(flowCell), world(fallingCell), flowLevel);
    if (mismatch !== undefined) return { status: "failed", detail: `bad scene: ${mismatch}` };

    const steps: string[] = [];
    let reached = true;
    let breathCut = false;
    for (const [index, [x, y, z]] of walks.entries()) {
      const call = await context.call("navigate", arenaActionInput({ x, y, z, range: 0 }, arena));
      const words = resultWords(call);
      const interruptions = call.interruptions?.length ? ` interrupted ${JSON.stringify(call.interruptions)}` : "";
      steps.push(`${index + 1}. ${call.result.status}${words ? ` ${words}` : ""}${interruptions}`);
      if (cutByBreath(call)) breathCut = true;
      const target = arena.world([x, y, z]);
      const at = bot.entity.position.floored();
      if (at.x !== target[0] || at.y !== target[1] || at.z !== target[2]) reached = false;
    }
    const health = bot.health;
    const detail = `${steps.join("; ")}; health ${health}; receipts ${receipts.join(", ") || "none"}`;
    const ok = !breathCut && reached && health >= minimumHealth;
    return { status: ok ? "succeeded" : "failed", detail };
  } finally {
    stopReceipts();
  }
}
