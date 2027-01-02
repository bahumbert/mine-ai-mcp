// A walk over a fake bot that ends held: the scene, the body, and one run of the real navigation with its events.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { setCombatPolicyProvider } from "../survival/state/combat-policy.js";
import { DEFAULT_COMBAT_POLICY } from "../survival/policy/combat/contract.js";
import { setProtectedRegionsProvider } from "../world/protected-regions.js";
import { exactBlockGoal } from "../navigation/goals/index.js";
import type { BlockPosition } from "../navigation/world/world.js";
import { createMovements, createNavigationRuntime } from "../navigation/runtime.js";
import type { NavigateOptions, NavigationResult } from "../navigation/navigate.js";
import type { NavigationEvent } from "../navigation/telemetry/index.js";
import { type FakeCell, createFakeBot, createFakeClock } from "./fake-bot/index.js";

export interface HeldScene {
  readonly cells: Record<string, FakeCell>;
  /** Stone at and below this level; null: only the named cells. A goal no walk reaches needs null and a bedrock floor:
   * the search digs stone for ever, and its time budgets stand still on the fake clock. */
  readonly groundY: number | null;
  readonly start: readonly [number, number, number];
  readonly goal: BlockPosition;
  /** The bot's own protected region (its roof). */
  readonly region?: { readonly min: BlockPosition; readonly max: BlockPosition };
}

export interface HeldBody {
  readonly health?: number;
  readonly criticalHealth?: number;
  readonly attributes?: Record<string, { value: number; modifiers: [] }>;
}

/** A fake bot in one scene at one server rate. */
export function heldBot(scene: HeldScene, ticksPerSecond: number, body: HeldBody = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, groundY: scene.groundY, cells: scene.cells,
    position: new Vec3(...scene.start), server: { ticksPerSecond }, ...(body.health !== undefined && { health: body.health }) });
  const { bot } = harness;
  if (body.criticalHealth !== undefined) {
    const critical = body.criticalHealth;
    setCombatPolicyProvider(bot, () => ({ ...DEFAULT_COMBAT_POLICY, critical_health: critical }));
  }
  if (body.attributes) Object.assign(bot.entity, { attributes: body.attributes });
  const region = scene.region;
  if (region) setProtectedRegionsProvider(bot, () => [{ regionId: 1, dimension: "overworld", ...region, owner: "TestBot", label: "house", heldBy: "TestBot", peer: false }]);
  return harness;
}

export type HeldBot = ReturnType<typeof heldBot>;

/** One walk to the scene's goal, with every event of its runs; the consent, the escape and the stop signal are the caller's. */
export async function heldWalk(f: HeldBot, goal: BlockPosition, options: Partial<NavigateOptions> = {},
  watch: (event: NavigationEvent) => void = () => {}): Promise<{ result: NavigationResult; events: NavigationEvent[] }> {
  const events: NavigationEvent[] = [];
  const runtime = createNavigationRuntime(f.bot);
  runtime.onEvent((event) => { events.push(event); watch(event); });
  try {
    const result = await f.clock.settle(runtime.navigate({ movements: createMovements(f.bot), goal: exactBlockGoal(goal), ...options }), 120_000);
    await f.clock.advance(2_000);
    return { result, events };
  } finally {
    await f.clock.settle(runtime.close(), 5_000);
  }
}

export const searchCount = (events: readonly NavigationEvent[]) => events.filter((event) => event.kind === "search_started").length;
export const feetText = (f: HeldBot) => `${f.bot.entity.position.x.toFixed(1)},${f.bot.entity.position.y.toFixed(1)},${f.bot.entity.position.z.toFixed(1)}`;
export const stoppedResult = (result: NavigationResult) => {
  assert.equal(result.status, "stopped", JSON.stringify(result));
  return result.status === "stopped" ? result : assert.fail("unreachable");
};

/** A bedrock corridor one wide at feet level 69, closed at both ends, with a one-wide pit at each of `gaps`: `floor` is what lies at the pit's bottom, `depth` blocks under the walk. */
export function gapCorridor(options: { readonly gaps: readonly number[]; readonly depth: number; readonly end: number; readonly floor?: FakeCell; readonly sealed?: number }): HeldScene {
  const { gaps, depth, end, floor = "bedrock", sealed } = options;
  const cells: Record<string, FakeCell> = {};
  const bottom = 68 - depth;
  for (let x = -1; x <= end + 1; x++) for (let y = bottom - 1; y <= 72; y++) for (const z of [-1, 1]) cells[`${x},${y},${z}`] = "bedrock";
  for (let y = bottom; y <= 72; y++) for (const x of [-1, end + 1]) cells[`${x},${y},0`] = "bedrock";
  for (let x = 0; x <= end; x++) {
    if (!gaps.includes(x)) for (let y = bottom; y <= 68; y++) cells[`${x},${y},0`] = "bedrock";
    else { cells[`${x},${bottom - 1},0`] = "bedrock"; cells[`${x},${bottom},0`] = floor; }
  }
  if (sealed !== undefined) for (let y = 69; y <= 72; y++) cells[`${sealed},${y},0`] = "bedrock";
  return { cells, groundY: null, start: [0.5, 69, 0.5], goal: { x: end, y: 69, z: 0 } };
}
