// The held-drop scene (plan 2026-12-27-fix-stuck-bots Task 4): a bot on a branch is held by the drop below it. The first
// walk fails and names the drop in navigation.heldDrop; the body stays where it is for the server's ticks; the same walk
// with accept_fall_damage takes the drop. The body is read from the server (health, feet), never from the client.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { navigateResultSchema } from "../../../src/actions/navigate/contract.ts";
import { readServerBody } from "./perch-collect-then-bridge-shared.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Half a block: the feet the server reports may differ by float noise, never by a step. */
const STILL_BLOCKS = 0.5;

function paramsIn(arena: ArenaFrame) {
  return z.strictObject({
    target: arenaPoint(arena),
    /** The body's health before the walks (the server's Health). */
    health: z.number().int().positive(),
    /** The drop's damage the held walk must name, and the number the second walk sends. */
    damage: z.number().int().nonnegative(),
    /** Server ticks the held body must stand still after the failed walk. */
    holdServerTicks: z.number().int().positive(),
  });
}

/** The navigate result, or null when the call returned no navigate result (a runtime failure, a cancelled call). */
function navigateOf(output: ScenarioCall) {
  const parsed = navigateResultSchema.safeParse(output.result);
  return parsed.success ? parsed.data : null;
}

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsIn(context.arena).parse(context.scenario.params);
  const [x, y, z] = params.target;
  const request = { x, y, z, range: 0 };
  const before = await readServerBody(context);
  if (before.health !== params.health)
    return { status: "failed", detail: `the body should start at health ${params.health}, the server reads ${before.health}` };

  const held = await context.call("navigate", request);
  const heldResult = navigateOf(held);
  if (heldResult?.status !== "failed")
    return { status: "failed", detail: `the held walk should fail: ${held.summary}` };
  const drop = heldResult.navigation?.heldDrop;
  if (drop === undefined)
    return { status: "failed", detail: `the failed walk names no navigation.heldDrop: ${held.summary}` };
  if (!drop.takeable || drop.damage !== params.damage || drop.acceptedDamage !== undefined)
    return { status: "failed", detail: `heldDrop should be takeable with damage ${params.damage} and no accepted damage: ${JSON.stringify(drop)}` };

  const waited = await waitServerTicks(context.bot, params.holdServerTicks, { signal: context.signal });
  if (waited !== "moved")
    return { status: "failed", detail: "the server clock stopped during the held wait; retry when it advances" };
  const after = await readServerBody(context);
  const moved = Math.hypot(...after.feet.map((value, axis) => value - before.feet[axis]!));
  if (moved > STILL_BLOCKS || after.health !== before.health)
    return { status: "failed", detail: `the held body moved or was hurt: ${JSON.stringify({ before, after })}` };

  const taken = await context.call("navigate", { ...request, accept_fall_damage: params.damage });
  if (navigateOf(taken)?.status !== "succeeded")
    return { status: "failed", detail: `the walk with accept_fall_damage ${params.damage} should succeed: ${taken.summary}` };
  // The goal's health is a minimum: the drop's exact cost is asserted here, on the server's health.
  const landed = await readServerBody(context);
  if (landed.health !== params.health - params.damage)
    return { status: "failed", detail: `the taken drop should leave health ${params.health - params.damage}, the server reads ${landed.health}` };
  return { status: "succeeded", detail: taken.summary };
}
