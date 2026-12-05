import type { ClientCompletion } from "mine-labs/client";
import type { ScenarioContext } from "../scenario.ts";
import { pinnedWindowParamsIn } from "./pinned-window-params.ts";
import { forbidDigStraightDown } from "./styled-navigate.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { arenaPoint } from "../arena/params.ts";
import { z as schema } from "zod";

/**
 * Three failed routes and the pinned window trigger an escape; an optional next destination proves the body is reusable.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const legacy = pinnedWindowParamsIn(context.arena).extend({ followUpTarget: arenaPoint(context.arena).optional() });
  const params = legacy.or(legacy.omit({ waitTicks: true }).extend({ waitServerTicks: schema.number().int().positive() })
    .transform(({ waitServerTicks, ...rest }) => ({ ...rest, waitTicks: waitServerTicks })));
  const { target: [x, y, z], waitTicks, followUpTarget } = params.parse(context.scenario.params);
  const refused = await forbidDigStraightDown(context);
  if (refused) return refused;
  const walk = () => context.call("navigate", { x, y, z, range: 0 });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const failed = await walk();
    if (failed.result.status !== "failed") return { status: "failed", detail: `attempt ${attempt} should fail in the corridor: ${failed.summary}` };
  }
  const waited = await waitServerTicks(context.bot, waitTicks, { signal: context.signal });
  if (waited !== "moved") return { status: "failed", detail: "the server clock stopped during the pinned window; retry when it advances" };
  const escape = await walk();
  if (escape.result.status !== "succeeded") return { status: "failed", detail: `the escape did not get out: ${escape.summary}` };
  if (followUpTarget) {
    const [x, y, z] = followUpTarget;
    const next = await context.call("navigate", { x, y, z, range: 0 });
    if (next.result.status !== "succeeded") return { status: "failed", detail: `the next navigate failed: ${next.summary}` };
  }
  return { status: "succeeded", detail: escape.summary };
}
