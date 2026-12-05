// Measure the two complete bed approaches through the unchanged navigate action.
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { Vec3 } from "vec3";
import { navigateResultSchema } from "../../../src/actions/navigate/contract.ts";
import { armTimeout } from "../../../src/utils/wall-timers.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

// wall bound: B1 authorizes a 600 s backstop; navigate exposes no timeoutMs input.
// Keep it on the caller's signal, with its timer disposed after every route.
const WALK_BACKSTOP_MS = 600_000;

type Point = readonly [number, number, number];

/** Use the action's standard createMovements and nearGoal, as approachBed does. */
async function walk(context: ScenarioContext, target: Point, range: number) {
  using deadline = armTimeout(WALK_BACKSTOP_MS);
  const signal = context.signal ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal;
  const [x, y, z] = target;
  return await context.call("navigate", { x, y, z, range }, { signal });
}

/** A route may dig either side of the three-wide obstruction; query each possible feet cell. */
async function confirmsDig(context: ScenarioContext, obstruction: Point, label: string): Promise<boolean> {
  const [x, y, z] = obstruction;
  for (const offset of [-1, 0, 1]) {
    const observed = await readResumeObservation(context, `block ${x} ${y} ${z + offset} air`, `${label}_air${offset + 1}`);
    if (observed.matched) return true;
  }
  return false;
}

/** Measure only the approach, then ask the server to confirm the physical arrival. */
async function measureApproach(context: ScenarioContext, label: string, bed: Point, obstruction?: Point) {
  const start = context.bot.entity.position.clone();
  const startAge = context.bot.time.age;
  const output = await walk(context, bed, 2);
  const ticks = context.bot.time.age - startAge;
  const result = navigateResultSchema.safeParse(output.result);
  if (!result.success || result.data.status !== "succeeded") return { status: "failed" as const, detail: output.summary };
  const straightBlocks = start.distanceTo(new Vec3(...bed));
  const [x, y, z] = bed;
  const condition = `entity @s[nbt={OnGround:1b},x=${x - 3},y=${y - 1},z=${z - 3},dx=6,dy=3,dz=6] if block ${x} ${y} ${z} red_bed[part=head,occupied=false]`;
  let observed = await readResumeObservation(context, condition, label);
  let arrived = observed.matched && observed.position.floored().distanceTo(new Vec3(...bed)) <= 2;
  if (!arrived) {
    const pendingAt = context.bot.time.age;
    const waited = await waitServerTicks(context.bot, 40, { signal: context.signal });
    if (waited !== "moved") throw new Error(`${label} arrival settlement: ${waited}`);
    observed = await readResumeObservation(context, condition, `${label}_settled`);
    arrived = observed.matched && observed.position.floored().distanceTo(new Vec3(...bed)) <= 2;
    context.log?.(`BED_ARRIVAL_RECHECK ${JSON.stringify({ label, waitedTicks: context.bot.time.age - pendingAt, arrived })}`);
  }
  const measurement = { label, start: start.toArray(), bed, straightBlocks, ticks, ticksPerBlock: ticks / straightBlocks,
    walkMs: output.durationMs, end: observed.position.toArray(), digs: result.data.navigation.digs };
  context.log?.(`BED_WALK ${JSON.stringify(measurement)}`);
  if (!arrived || ticks <= 0 || (obstruction && (result.data.navigation.digs.count < 1 || !await confirmsDig(context, obstruction, label))))
    return { status: "failed" as const, detail: `Unconfirmed bed approach: ${JSON.stringify(measurement)}` };
  context.progress(`Server confirmed ${label} bed approach`);
  return { status: "succeeded" as const, detail: JSON.stringify(measurement) };
}

/** Measure descent and dig variants from their own surfaces; repositioning is outside both samples. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const point = arenaPoint(context.arena);
  const { variants, next } = z.strictObject({
    variants: z.array(z.strictObject({ label: z.string(), start: point, bed: point, obstruction: point.optional() })).min(1),
    next: point,
  }).parse(context.scenario.params);
  const measurements: string[] = [];
  for (const [index, variant] of variants.entries()) {
    if (index > 0) {
      const transfer = await walk(context, variant.start, 0);
      if (transfer.result.status !== "succeeded") return { status: "failed", detail: `Between variants: ${transfer.summary}` };
    }
    const measured = await measureApproach(context, variant.label, variant.bed, variant.obstruction);
    if (measured.status === "failed") return measured;
    measurements.push(measured.detail);
  }
  const after = await walk(context, next, 0);
  return { status: after.result.status === "succeeded" ? "succeeded" : "failed",
    detail: `${measurements.join("; ")}; next navigate: ${after.summary}` };
}
