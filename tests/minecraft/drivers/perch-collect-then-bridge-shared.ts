// Shared by the pinned drivers: failing routes, the pinned window, the server's reading of the body, the refused escape.
import type { ClientCompletion } from "mine-labs/client";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** `data get ... <scale>` answers an integer: thousandths keep the health and the position. */
const NBT_SCALE = 1_000;

export const walkTo = (context: ScenarioContext, [x, y, z]: readonly [number, number, number]) => () =>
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
