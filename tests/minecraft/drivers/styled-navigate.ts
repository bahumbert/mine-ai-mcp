import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { forbidDigStraightDown } from "./styled-navigate-shared.ts";

const requestSchemaIn = (arena: ArenaFrame) => z.strictObject({
  /** The style override the persona carries: routes may not dig straight down. */
  noDigStraightDown: z.boolean(),
  target: arenaPoint(arena),
  range: z.number().nonnegative(),
});

/** Set the bot's style override as run 15's personas had it, then navigate; Mine Labs checks the final world. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { noDigStraightDown, target: [x, y, z], range } = requestSchemaIn(context.arena).parse(context.scenario.params);
  if (noDigStraightDown) {
    const refused = await forbidDigStraightDown(context);
    if (refused) return refused;
  }
  const output = await context.call("navigate", { x, y, z, range });
  return output.result.status === "succeeded"
    ? { status: "succeeded", detail: output.summary }
    : { status: "failed", detail: output.summary };
}
