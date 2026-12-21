// The bot's own land: a home plot, a pen plot touching it, and a fence box inside the pen plot; then lead_animals takes the two
// grown cows standing on the home plot to the pen's gate. The cows' walk into the pen is witnessed by markers in bring-across-land.yaml.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { protectRegionResultSchema } from "../../../src/actions/protect-region/contract.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks the client has to receive both summoned cows: a bound on the wait, not a measured delay. */
const COWS_LOADED_WITHIN_TICKS = 100;

const cell = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });

const requestSchema = z.strictObject({
  homeCentre: cell,
  penCentre: cell,
  fence: z.strictObject({ corner_a: cell, corner_b: cell }),
  lead: z.record(z.string(), z.unknown()),
});

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { homeCentre, penCentre, fence, lead } = requestSchema.parse(context.scenario.params);
  const shift = <T>(input: T): T => arenaActionInput(input, context.arena);
  const summaries: string[] = [];

  const home = await context.call("protect_region", shift({ plot: { kind: "home", center: homeCentre }, label: "home", reason: "The bot's home plot." }));
  summaries.push(`home: ${home.summary}`);
  if (home.result.status !== "succeeded") return { status: "failed", detail: summaries.join("; ") };

  const pen = await context.call("protect_region", shift({ plot: { kind: "pen", center: penCentre }, label: "pen", reason: "The bot's pen plot." }));
  summaries.push(`pen: ${pen.summary}`);
  if (pen.result.status !== "succeeded") return { status: "failed", detail: summaries.join("; ") };
  const penId = protectRegionResultSchema.parse(pen.result).region?.regionId;
  if (penId === undefined) return { status: "failed", detail: `protect_region gave no region id for the pen plot: ${pen.summary}` };

  const box = await context.call("protect_region", shift({ ...fence, land: penId, label: "pen fence", reason: "The pen's fence box." }));
  summaries.push(`fence box: ${box.summary}`);
  if (box.result.status !== "succeeded") return { status: "failed", detail: summaries.join("; ") };

  // The server may not have sent the summoned cows to this client yet: a lead called first finds none (`[LEAD_NONE_NEAR] ... none loaded`).
  const bothLoaded = () => Object.values(context.bot.entities).filter((entity) => entity.name === "cow" && entity.isValid).length >= 2;
  await waitServerTicks(context.bot, COWS_LOADED_WITHIN_TICKS, { signal: context.signal, until: bothLoaded });
  if (!bothLoaded()) return { status: "failed", detail: `${summaries.join("; ")}; the two cows were not loaded within ${COWS_LOADED_WITHIN_TICKS} server ticks` };

  const walk = await context.call("lead_animals", shift(lead));
  summaries.push(`lead: ${walk.summary}`);
  if (walk.result.status !== "succeeded") return { status: "failed", detail: summaries.join("; ") };
  return { status: "succeeded", detail: summaries.join("; ") };
}
