// Speed per step kind on a walk with no mob (plan 2026-12-14-armour-and-flight B3, spec D6): the stepped tunnel and the flat
// one of the evade measurements. It records each client tick's position, horizontal speed and world age beside the step kind
// the navigation events name, then reports the speed per kind (blocks per world-age second) and the speed at the first tick
// of the step after each step_up. The order is the scene's; the scene passes when the target is reached.
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitForNavigationStart } from "./evade-flight-policy.ts";

/** Minecraft's tick rate: world age moves 20 a second whatever the server's pace, the client ticks 20 a second too. */
const WORLD_TICKS_PER_SECOND = 20;

export interface TickSample {
  /** The cached world age at the tick; null before the first time update. */
  readonly age: number | null;
  readonly x: number;
  readonly z: number;
  /** Horizontal speed, blocks a second (client velocity per tick times 20). */
  readonly speed: number;
  /** The step kind the navigation events last named, null between steps. */
  readonly kind: string | null;
}

export interface KindSpeed {
  /** Horizontal blocks covered by consecutive ticks of this kind. */
  readonly blocks: number;
  /** World-age seconds those ticks span (the denominator: the server's clock, not the client's). */
  readonly worldSeconds: number;
  /** `blocks / worldSeconds`; null when the kind's ticks span no world age. */
  readonly blocksPerWorldSecond: number | null;
}

/**
 * Blocks per world-age second for each step kind. A pair of consecutive ticks counts only when both carry the same kind and
 * a world age; its blocks are divided by the world age the kind's ticks span in all, so a world age that moves in jumps of 20
 * (one second) is averaged over the kind's whole run, not read tick by tick.
 */
export function speedByKind(samples: readonly TickSample[]): Record<string, KindSpeed> {
  const totals = new Map<string, { blocks: number; ticks: number }>();
  for (let i = 1; i < samples.length; i++) {
    const before = samples[i - 1]!, after = samples[i]!;
    if (after.kind === null || after.kind !== before.kind || before.age === null || after.age === null) continue;
    const total = totals.get(after.kind) ?? { blocks: 0, ticks: 0 };
    total.blocks += Math.hypot(after.x - before.x, after.z - before.z);
    total.ticks += after.age - before.age;
    totals.set(after.kind, total);
  }
  return Object.fromEntries([...totals].map(([kind, { blocks, ticks }]) => [kind, { blocks,
    worldSeconds: ticks / WORLD_TICKS_PER_SECOND, blocksPerWorldSecond: ticks > 0 ? blocks * WORLD_TICKS_PER_SECOND / ticks : null }]));
}

export function stepSpeedParams(arena: ArenaFrame) {
  return z.strictObject({ target: arenaPoint(arena) });
}

/** Walk the scene's tunnel to its target with no mob, recording each tick and each step's kind. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = stepSpeedParams(context.arena).parse(context.scenario.params);
  const { bot } = context;
  if (!context.onNavigationEvent) throw new Error("Missing navigation event observer");
  const samples: TickSample[] = [];
  /** The speed at the first tick of each step that follows a step_up. */
  const afterStepUp: { kind: string; speed: number; age: number | null }[] = [];
  let kind: string | null = null;
  let lastStep: string | null = null;
  let pendingAfterUp: string | null = null;
  const unsubscribe = context.onNavigationEvent((event) => {
    if (event.kind === "step_started") {
      if (lastStep === "step_up") pendingAfterUp = event.movement;
      lastStep = event.movement;
      kind = event.movement;
    } else if (event.kind === "step_completed") kind = null;
  });
  const onTick = () => {
    const { x, z } = bot.entity.position;
    const age = typeof bot.time.age === "number" ? bot.time.age : null;
    const speed = Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) * WORLD_TICKS_PER_SECOND;
    samples.push({ age, x, z, speed, kind });
    if (pendingAfterUp !== null) {
      afterStepUp.push({ kind: pendingAfterUp, speed, age });
      pendingAfterUp = null;
    }
  };
  bot.on("physicsTick", onTick);
  try {
    const [x, y, z] = params.target;
    const start = bot.entity.position.clone();
    let ended = false;
    // Dig and scaffold off, as the evade walks; the navigate action has no parkour or dark-cost switch (client side).
    const order = context.call("navigate", { x, y, z, range: 2, dig: false, scaffold: false });
    void order.then(() => { ended = true; }, () => { ended = true; });
    await waitForNavigationStart(bot, start, () => ended);
    const result = await order;
    const status = result.result.status;
    const body = { target: params.target, orderStatus: status, ticks: samples.length, kinds: speedByKind(samples), afterStepUp };
    return { status: status === "succeeded" ? "succeeded" : "failed", detail: JSON.stringify(body) };
  } finally {
    bot.off("physicsTick", onTick);
    unsubscribe();
  }
}
