// The hunt's pen guard: a protected pen holds two grown cows nearer the bot than a grown cow outside it. The hunt for beef takes
// the outside cow, and its evidence counts the pen cows it left alone (skippedInRegions >= 1: the guard met its boundary).
// The server markers in hunt-skips-pen.yaml witness that the pen cows lived.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { huntMobResultSchema } from "../../../src/actions/hunt-mob/contract.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = z.strictObject({ penMin: arenaCell(context.arena), penMax: arenaCell(context.arena) }).parse(context.scenario.params);
  const region = await context.call("protect_region", {
    corner_a: params.penMin, corner_b: params.penMax, label: "the pen", reason: "The pen's cows are kept, the hunt takes the outside one.",
  });
  if (region.result.status !== "succeeded") return { status: "failed", detail: `protect_region: ${region.summary}` };

  const hunt = await context.call("collect_mob_drop", { mob_name: "cow", drop_name: "beef", count: 1 });
  if (hunt.result.status !== "succeeded") return { status: "failed", detail: `hunt: ${hunt.summary}` };
  const result = huntMobResultSchema.parse(hunt.result);
  const skipped = result.hunt.skippedInRegions ?? 0;
  if (skipped < 1) return { status: "failed", detail: `hunt left no protected cow alone (skippedInRegions ${skipped}): ${hunt.summary}` };
  return { status: "succeeded", detail: `${region.summary}; ${hunt.summary}; skippedInRegions ${skipped}` };
}
