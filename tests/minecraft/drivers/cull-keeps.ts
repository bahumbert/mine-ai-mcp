// The cull in the bot's own pen: five grown cows inside a protected region, `max_kills` 3 and `keep_adults` 2. The hunt ends after
// three kills; the server markers in cull-keeps.yaml witness that two pen cows and a walker that left the pen survived.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { huntMobResultSchema } from "../../../src/actions/hunt-mob/contract.ts";
import { protectRegionResultSchema } from "../../../src/actions/protect-region/contract.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = z.strictObject({ penMin: arenaCell(context.arena), penMax: arenaCell(context.arena) }).parse(context.scenario.params);
  const region = await context.call("protect_region", {
    corner_a: params.penMin, corner_b: params.penMax, label: "the herd pen", reason: "The cull keeps two of the pen's grown cows.",
  });
  if (region.result.status !== "succeeded") return { status: "failed", detail: `protect_region: ${region.summary}` };
  const regionId = protectRegionResultSchema.parse(region.result).region?.regionId;
  if (regionId === undefined) return { status: "failed", detail: `protect_region gave no region id: ${region.summary}` };

  const hunt = await context.call("collect_mob_drop", { mob_name: "cow", region_id: regionId, max_kills: 3, keep_adults: 2 });
  if (hunt.result.status !== "succeeded") return { status: "failed", detail: `cull: ${hunt.summary}` };
  const result = huntMobResultSchema.parse(hunt.result);
  if (result.hunt.kills !== 3) return { status: "failed", detail: `cull killed ${result.hunt.kills ?? 0}, not 3: ${hunt.summary}` };
  return { status: "succeeded", detail: `${region.summary}; ${hunt.summary}` };
}
