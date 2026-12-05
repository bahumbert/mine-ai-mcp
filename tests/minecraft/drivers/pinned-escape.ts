import type { ClientCompletion } from "mine-labs/client";
import type { ScenarioContext } from "../scenario.ts";
import { pinnedWindowParamsIn } from "./pinned-window-params.ts";
import { forbidDigStraightDown } from "./styled-navigate.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import { z as schema } from "zod";

/** `data get ... <scale>` answers an integer: thousandths keep the health and the position. */
const NBT_SCALE = 1_000;

/**
 * The driver's params: where to, how long to stand pinned, and what the escape must do. `escaped` may name a next
 * destination; `refused` names the text of the escape's failure and of the `[PINNED]` refusal after it.
 */
function escapeParamsIn(arena: ArenaFrame) {
  const legacy = pinnedWindowParamsIn(arena).extend({
    followUpTarget: arenaPoint(arena).optional(),
    expect: schema.enum(["escaped", "refused"]).default("escaped"),
    escapeErrorContains: schema.string().min(1).optional(),
    pinnedErrorContains: schema.string().min(1).optional(),
  });
  const serverTicks = legacy.omit({ waitTicks: true }).extend({ waitServerTicks: schema.number().int().positive() })
    .transform(({ waitServerTicks, ...rest }) => ({ ...rest, waitTicks: waitServerTicks }));
  return legacy.or(serverTicks).superRefine((params, issue) => {
    const texts = [params.escapeErrorContains, params.pinnedErrorContains].filter((text) => text !== undefined).length;
    if (params.expect === "refused" && (texts !== 2 || params.followUpTarget !== undefined))
      issue.addIssue({ code: "custom", message: "expect: refused needs escapeErrorContains and pinnedErrorContains, and takes no followUpTarget" });
    if (params.expect === "escaped" && texts !== 0)
      issue.addIssue({ code: "custom", message: "escapeErrorContains and pinnedErrorContains belong to expect: refused" });
  });
}

const walkTo = (context: ScenarioContext, [x, y, z]: readonly [number, number, number]) => () =>
  context.call("navigate", { x, y, z, range: 0 });

/** Three navigates that must fail, then the pinned window on the server's clock; a completion when either goes otherwise. */
export async function failUntilPinned(context: ScenarioContext, target: readonly [number, number, number], waitTicks: number): Promise<ClientCompletion | null> {
  const walk = walkTo(context, target);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const failed = await walk();
    if (failed.result.status !== "failed") return { status: "failed", detail: `attempt ${attempt} should fail in the corridor: ${failed.summary}` };
  }
  const waited = await waitServerTicks(context.bot, waitTicks, { signal: context.signal });
  return waited === "moved" ? null
    : { status: "failed", detail: "the server clock stopped during the pinned window; retry when it advances" };
}

/** The body's health and feet as the server holds them (the actor must be an operator). */
export async function readServerBody(context: ScenarioContext): Promise<{ health: number; feet: readonly [number, number, number] }> {
  const readings = await createMeasureReader({ bot: context.bot }).read(
    ["Health", "Pos[0]", "Pos[1]", "Pos[2]"].map((path) => `run data get entity @s ${path} ${NBT_SCALE}`), context.signal);
  if (readings.some(({ present }) => !present)) throw new Error("the server answered no Health or Pos for the actor; is it an operator?");
  const [health, x, y, z] = readings.map(({ raw }) => raw / NBT_SCALE) as [number, number, number, number];
  return { health, feet: [x, y, z] };
}

/**
 * The escape, which must fail, then the next travel request, which must be refused as `[PINNED]`; the server must show
 * the body unhurt and in place across both.
 */
export async function expectRefusedEscape(context: ScenarioContext, target: readonly [number, number, number],
  texts: { readonly escapeErrorContains?: string; readonly pinnedErrorContains: string }): Promise<ClientCompletion> {
  const walk = walkTo(context, target);
  const before = await readServerBody(context);
  const escape = await walk();
  if (escape.result.status !== "failed") return { status: "failed", detail: `the escape should fail from the perch: ${escape.summary}` };
  if (!escape.result.error.includes(texts.escapeErrorContains ?? ""))
    return { status: "failed", detail: `the escape's failure lacks ${JSON.stringify(texts.escapeErrorContains)}: ${escape.result.error}` };
  const refused = await walk();
  const error = refused.result.status === "failed" ? refused.result.error : "";
  if (!error.startsWith("[PINNED]") || !error.includes(texts.pinnedErrorContains))
    return { status: "failed", detail: `expected [PINNED] with ${JSON.stringify(texts.pinnedErrorContains)}: ${error || refused.summary}` };
  // From the expected text to its end, the escape's failure must reach the model again in the refusal.
  const { error: escapeError } = escape.result;
  const evidence = texts.escapeErrorContains === undefined ? "" : escapeError.slice(escapeError.indexOf(texts.escapeErrorContains));
  if (!error.includes(evidence))
    return { status: "failed", detail: `the refusal does not quote the escape's ${JSON.stringify(evidence)}: ${error}` };
  const after = await readServerBody(context);
  const moved = Math.hypot(...after.feet.map((value, axis) => value - before.feet[axis]!));
  if (after.health !== before.health || moved > 1)
    return { status: "failed", detail: `the body changed across the refused escape: ${JSON.stringify({ before, after })}` };
  return { status: "succeeded", detail: `health ${after.health} at ${after.feet.join(" ")}; ${error}` };
}

/**
 * Three failed routes and the pinned window trigger an escape. It gets out, and an optional next destination proves the
 * body is reusable; or, expected refused, it fails and the request after it is refused as `[PINNED]`.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = escapeParamsIn(context.arena).parse(context.scenario.params);
  const { target, waitTicks, followUpTarget } = params;
  const refusedForbid = await forbidDigStraightDown(context);
  if (refusedForbid) return refusedForbid;
  const unpinned = await failUntilPinned(context, target, waitTicks);
  if (unpinned) return unpinned;
  if (params.expect === "refused")
    return expectRefusedEscape(context, target, { escapeErrorContains: params.escapeErrorContains, pinnedErrorContains: params.pinnedErrorContains! });
  const escape = await walkTo(context, target)();
  if (escape.result.status !== "succeeded") return { status: "failed", detail: `the escape did not get out: ${escape.summary}` };
  if (followUpTarget) {
    const next = await walkTo(context, followUpTarget)();
    if (next.result.status !== "succeeded") return { status: "failed", detail: `the next navigate failed: ${next.summary}` };
  }
  return { status: "succeeded", detail: escape.summary };
}
