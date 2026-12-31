import { z } from "zod";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { navigateResultSchema } from "../../../src/actions/navigate/contract.ts";
import { forbidDigStraightDown } from "./styled-navigate-shared.ts";
import { waitServerTicks } from "./server-ticks.ts";

const routeSchemaIn = (arena: ArenaFrame) => z.strictObject({
  dig: z.boolean().default(false),
  noDigStraightDown: z.boolean().default(false),
  legs: z.array(z.strictObject({
    target: arenaPoint(arena),
    range: z.number().nonnegative(),
    label: z.string(),
    dig: z.boolean().optional(),
    scaffold: z.boolean().optional(),
    expectFailure: z.string().optional(),
  })).min(1),
});

/** Verify each named arrival or expected refusal before continuing the route. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { legs, dig, noDigStraightDown } = routeSchemaIn(context.arena).parse(context.scenario.params);
  if (noDigStraightDown) {
    const failure = await forbidDigStraightDown(context);
    if (failure) return failure;
  }
  const completed: string[] = [];
  for (const { target: [x, y, z], range, label, dig: legDig, scaffold: legScaffold, expectFailure } of legs) {
    const output = await context.call("navigate", { x, y, z, range, dig: legDig ?? dig, scaffold: legScaffold ?? false });
    completed.push(`${label}: ${output.summary}`);
    if (expectFailure !== undefined) {
      const result = navigateResultSchema.safeParse(output.result);
      if (!result.success || result.data.status !== "failed" || !output.summary.includes(expectFailure) || "escapeRelaxed" in result.data.navigation) {
        return { status: "failed", detail: `${label}: expected failure containing ${JSON.stringify(expectFailure)} without relaxed escape rules; ${completed.join("; ")}` };
      }
      continue;
    }
    if (output.result.status !== "succeeded") {
      return { status: "failed", detail: completed.join("; ") };
    }
    // A route can enter its accepted feet cell while the last drop is still
    // settling. Observe the arrival after that landing, including any damage.
    if (await waitServerTicks(context.bot, 10) !== "moved") {
      return { status: "failed", detail: `${label}: server clock stopped during the arrival wait; ${completed.join("; ")}` };
    }
    const status = await context.call("view_status", {});
    const observed = viewStatusResultSchema.parse(status.result);
    if (observed.status !== "succeeded") return { status: "failed", detail: `${label}: ${status.summary}` };
    const position = observed.situation.position;
    // Navigate ranges use integer feet cells. Allow the horizontal half-cell
    // diagonal and fractional footing when comparing the actual entity position.
    const distance = Math.hypot(position.x - (x + 0.5), position.y - y, position.z - (z + 0.5));
    if (!position.onGround || distance > range + 0.75 || observed.situation.vitals.health < 20) {
      return { status: "failed", detail: `${label}: observed arrival ${distance.toFixed(2)} blocks from marker, grounded ${position.onGround}, health ${observed.situation.vitals.health}; ${completed.join("; ")}` };
    }
  }
  return { status: "succeeded", detail: completed.join("; ") };
}
