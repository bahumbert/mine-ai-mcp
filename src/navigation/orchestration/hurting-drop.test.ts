// The look at a held walk's drop and the caller's consent to take one capped drop (plan 2026-12-27-fix-stuck-bots Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeCell, createFakeBot, createFakeClock, listenerCounts } from "../../test-support/fake-bot/index.js";
import { setCombatPolicyProvider } from "../../survival/state/combat-policy.js";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { exactBlockGoal } from "../goals/index.js";
import type { BlockPosition } from "../world/world.js";
import { createMovements, createNavigationRuntime } from "../runtime.js";
import type { NavigateOptions, NavigationResult } from "../navigate.js";
import type { NavigationEvent } from "../telemetry/index.js";

interface Scene {
  readonly cells: Record<string, FakeCell>;
  /** Stone at and below this level; null: only the named cells. A goal no walk reaches needs null and a bedrock floor:
   * the search digs stone for ever, and its time budgets stand still on the fake clock. */
  readonly groundY: number | null;
  readonly start: readonly [number, number, number];
  readonly goal: BlockPosition;
  /** The bot's own protected region (its roof). */
  readonly region?: { readonly min: BlockPosition; readonly max: BlockPosition };
}

interface SceneOptions {
  readonly health?: number;
  readonly criticalHealth?: number;
  readonly attributes?: Record<string, { value: number; modifiers: [] }>;
}

/** A fake bot in one scene at one server rate. */
function held(scene: Scene, ticksPerSecond: number, options: SceneOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, groundY: scene.groundY, cells: scene.cells,
    position: new Vec3(...scene.start), server: { ticksPerSecond }, ...(options.health !== undefined && { health: options.health }) });
  const { bot } = harness;
  if (options.criticalHealth !== undefined) {
    const critical = options.criticalHealth;
    setCombatPolicyProvider(bot, () => ({ ...DEFAULT_COMBAT_POLICY, critical_health: critical }));
  }
  if (options.attributes) Object.assign(bot.entity, { attributes: options.attributes });
  const region = scene.region;
  if (region) setProtectedRegionsProvider(bot, () => [{ regionId: 1, dimension: "overworld", ...region, owner: "TestBot", label: "house", heldBy: "TestBot", peer: false }]);
  return harness;
}

type Held = ReturnType<typeof held>;

/** One walk to the scene's goal, with every event of its runs; the consent, the escape and the stop signal are the caller's. */
async function walk(f: Held, goal: BlockPosition, options: Partial<NavigateOptions> = {},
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

const searches = (events: readonly NavigationEvent[]) => events.filter((event) => event.kind === "search_started").length;
const feet = (f: Held) => `${f.bot.entity.position.x.toFixed(1)},${f.bot.entity.position.y.toFixed(1)},${f.bot.entity.position.z.toFixed(1)}`;
const stopped = (result: NavigationResult) => {
  assert.equal(result.status, "stopped", JSON.stringify(result));
  return result.status === "stopped" ? result : assert.fail("unreachable");
};

/** r52ac Mira: a lone log six blocks over grass, nothing carried. */
const branch: Scene = { cells: { "0,68,0": "oak_log" }, groundY: 62, start: [0.5, 69, 0.5], goal: { x: 6, y: 63, z: 0 } };

/** On the bot's own protected roof, five over the grass, empty hands. */
function ownRoof(): Scene {
  const cells: Record<string, FakeCell> = {};
  for (let x = -4; x <= 0; x++) for (let z = -2; z <= 2; z++) cells[`${x},68,${z}`] = "oak_planks";
  return { cells, groundY: 63, start: [-1.5, 69, 0.5], goal: { x: 4, y: 64, z: 0 },
    region: { min: { x: -4, y: 64, z: -2 }, max: { x: 0, y: 68, z: 2 } } };
}

/** r52p Lena: a plank walkway with a plank wall beside it, 36 blocks over the floor, nothing carried. */
function walkway(): Scene {
  const cells: Record<string, FakeCell> = {};
  for (const z of [-1, 0, 1]) cells[`0,62,${z}`] = "oak_planks";
  for (const z of [-1, 0, 1]) for (const y of [63, 64, 65]) cells[`-1,${y},${z}`] = "oak_planks";
  return { cells, groundY: 26, start: [0.5, 63, 0.5], goal: { x: 8, y: 27, z: 0 } };
}

/** A bedrock floor at `y` from -`reach` to `reach` each way. */
function bedrockFloor(y: number, reach: number): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -reach; x <= reach; x++) for (let z = -reach; z <= reach; z++) cells[`${x},${y},${z}`] = "bedrock";
  return cells;
}

/** The branch over a floor closed in by bedrock walls: the goal is outside, so the drop leads nowhere. */
function pit(): Scene {
  const cells: Record<string, FakeCell> = { ...bedrockFloor(62, 3), "0,68,0": "oak_log" };
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
    if (Math.abs(x) === 3 || Math.abs(z) === 3) for (let y = 63; y <= 72; y++) cells[`${x},${y},${z}`] = "bedrock";
  }
  return { cells, groundY: null, start: [0.5, 69, 0.5], goal: { x: 8, y: 63, z: 0 } };
}

/** Two six-block steps down: the log, a small platform six below it, the ground six below that. */
function terraces(): Scene {
  const cells: Record<string, FakeCell> = { "0,68,0": "oak_log" };
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) cells[`${x},62,${z}`] = "oak_planks";
  return { cells, groundY: 56, start: [0.5, 69, 0.5], goal: { x: 6, y: 57, z: 0 } };
}

/** A walled walk held only at its far end: thirteen blocks of bridge, two down (no way back up), then six off the last cells. */
function longLedge(): Scene {
  const cells: Record<string, FakeCell> = {};
  for (let x = 0; x <= 16; x++) {
    cells[`${x},${x <= 12 ? 68 : 66},0`] = "bedrock";
    for (const z of [-1, 1]) for (let y = 66; y <= 70; y++) cells[`${x},${y},${z}`] = "bedrock";
  }
  for (const y of [69, 70]) cells[`-1,${y},0`] = "bedrock";
  return { cells, groundY: 60, start: [0.5, 69, 0.5], goal: { x: 21, y: 61, z: 0 } };
}

/** A perch nine blocks up with a 21-block floor under it, for a body whose safe fall distance covers the drop. */
const tower: Scene = { cells: { "0,68,0": "oak_log" }, groundY: 47, start: [0.5, 69, 0.5], goal: { x: 6, y: 48, z: 0 } };

/** A held walk over the branch that must name its drop and move nothing: the body, the consent and what happens meanwhile. */
interface NamedRow {
  readonly when: string;
  readonly body?: { readonly health: number; readonly criticalHealth: number };
  /** The damage a consent allows; absent: no consent. */
  readonly consented?: number;
  readonly serverStopped?: true;
  /** Run once, when the first search has answered. */
  readonly atFirstAnswer?: (f: Held) => void;
}

const namedRows: readonly NamedRow[] = [
  { when: "with no consent" },
  { when: "with a consent below its damage", consented: 2 },
  { when: "with health 8 over a danger line of 6", body: { health: 8, criticalHealth: 6 } },
  { when: "with that health and a consent", body: { health: 8, criticalHealth: 6 }, consented: 3 },
  { when: "with the server stopped", serverStopped: true },
  { when: "with a block changed far away before the second search", atFirstAnswer: (f) => f.world.setCell(new Vec3(40, 62, 40), "air") },
];

for (const rate of [20, 10]) {
  for (const row of namedRows) test(`a held walk names the drop and does not move, ${row.when} (${rate} tps)`, async () => {
    const f = held(branch, rate, row.body);
    using _timers = f.clock.install();
    if (row.serverStopped) f.server.stop();
    const before = feet(f);
    const consent = row.consented === undefined ? undefined : { damage: row.consented, spent: false };
    let pending = row.atFirstAnswer;
    const { result, events } = await walk(f, branch.goal, { hurtingDrop: { ...(consent && { consent }) }, timeoutMs: 30_000 }, (event) => {
      if (event.kind !== "search_finished") return;
      pending?.(f);
      pending = undefined;
    });
    const drop = stopped(result).heldDrop;
    assert.deepEqual(drop && { blocks: drop.blocks, damage: drop.damage, takeable: drop.takeable, health: drop.health, criticalHealth: drop.criticalHealth },
      { blocks: 6, damage: 3, takeable: row.body === undefined, health: row.body?.health ?? 20,
        criticalHealth: row.body?.criticalHealth ?? DEFAULT_COMBAT_POLICY.critical_health });
    assert.equal(stopped(result).refusedDrop, undefined, "a look reports no refused drop of an escape");
    assert.equal(result.hurtingDrops, undefined);
    assert.equal(feet(f), before);
    assert.equal(consent?.spent ?? false, false);
    assert.equal(searches(events), 2, "the walk's own search, then one that names the drop: a look, or the consent's refused one");
    assert.equal(pending, undefined);
  });

  test(`consent for the named damage takes the drop and spends itself (${rate} tps)`, async () => {
    const f = held(branch, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    const { result } = await walk(f, branch.goal, { hurtingDrop: { consent } });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(result.hurtingDrops, [{ blocks: 6, damage: 3 }]);
    assert.equal(consent.spent, true);
    assert.equal(f.bot.entity.position.y, 63);
  });

  test(`from the bot's own roof the drop is named, then taken (${rate} tps)`, async () => {
    const scene = ownRoof();
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const told = await walk(f, scene.goal, { hurtingDrop: {} });
    const drop = stopped(told.result).heldDrop;
    assert.deepEqual(drop && { blocks: drop.blocks, damage: drop.damage, takeable: drop.takeable }, { blocks: 5, damage: 2, takeable: true });
    const taken = await walk(f, scene.goal, { hurtingDrop: { consent: { damage: 2, spent: false } } });
    assert.equal(taken.result.status, "completed", JSON.stringify(taken.result));
    assert.deepEqual(taken.result.hurtingDrops, [{ blocks: 5, damage: 2 }]);
  });

  test(`a 36-block walkway names a drop it never takes (${rate} tps)`, async () => {
    const scene = walkway();
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const before = feet(f);
    const { result } = await walk(f, scene.goal, { hurtingDrop: { consent: { damage: 40, spent: false } } });
    const drop = stopped(result).heldDrop;
    assert.deepEqual(drop && { blocks: drop.blocks, takeable: drop.takeable }, { blocks: 36, takeable: false });
    assert.equal(feet(f), before);
  });

  test(`a drop into a closed pit is not taken and reads as it does without consent (${rate} tps)`, async () => {
    const scene = pit();
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const before = feet(f);
    const told = await walk(f, scene.goal, { hurtingDrop: {} });
    const consent = { damage: 3, spent: false };
    const asked = await walk(f, scene.goal, { hurtingDrop: { consent } });
    assert.ok(stopped(told.result).heldDrop, JSON.stringify(told.result));
    assert.deepEqual(stopped(asked.result).heldDrop, stopped(told.result).heldDrop);
    assert.equal(asked.result.hurtingDrops, undefined);
    assert.equal(consent.spent, false);
    assert.equal(feet(f), before);
  });

  test(`a drop onto a ledge whose only way on is fatal is not taken (${rate} tps)`, async () => {
    const cells: Record<string, FakeCell> = { "0,68,0": "oak_log" };
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) cells[`${x},62,${z}`] = "oak_planks";
    const scene: Scene = { cells, groundY: 26, start: [0.5, 69, 0.5], goal: { x: 8, y: 27, z: 0 } };
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    const { result } = await walk(f, scene.goal, { hurtingDrop: { consent } });
    assert.equal(result.hurtingDrops, undefined, JSON.stringify(result));
    assert.equal(consent.spent, false);
    assert.equal(f.bot.entity.position.y, 69);
  });

  test(`a consent ends when the world opens a way without a drop (${rate} tps)`, async () => {
    // A walled bridge missing its first six blocks: held at the start, then filled as the armed search begins. Its far end
    // is not held (the way back is open), so the drop off it is one nobody was told of.
    const cells: Record<string, FakeCell> = {};
    for (let x = 0; x <= 20; x++) {
      if (x === 0 || x > 6) cells[`${x},68,0`] = "bedrock";
      for (const z of [-1, 1]) for (let y = 66; y <= 70; y++) cells[`${x},${y},${z}`] = "bedrock";
    }
    for (const y of [69, 70]) cells[`-1,${y},0`] = "bedrock";
    const scene: Scene = { cells, groundY: 62, start: [0.5, 69, 0.5], goal: { x: 25, y: 63, z: 0 } };
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    let started = 0;
    const { result } = await walk(f, scene.goal, { hurtingDrop: { consent }, searchLimits: { primaryTimeoutMs: 0 } }, (event) => {
      if (event.kind === "search_started" && ++started === 2) for (let x = 1; x <= 6; x++) f.world.setCell(new Vec3(x, 68, 0), "bedrock");
    });
    assert.ok(f.bot.entity.position.x > 6, `walked over the filled gap: ${feet(f)}`);
    assert.equal(result.hurtingDrops, undefined, JSON.stringify(result));
    assert.equal(consent.spent, false);
  });

  test(`a consent arms nothing on a walk that is not held, or with the retry refused (${rate} tps)`, async () => {
    const strip: Record<string, FakeCell> = {};
    for (let x = 0; x <= 8; x++) strip[`${x},68,0`] = "bedrock";
    const open: Scene = { cells: strip, groundY: 62, start: [0.5, 69, 0.5], goal: { x: 14, y: 63, z: 0 } };
    for (const [scene, extra] of [[open, {}], [branch, { hurtingDropRetry: false }]] as const) {
      const f = held(scene, rate);
      using _timers = f.clock.install();
      const consent = { damage: 3, spent: false };
      const { result, events } = await walk(f, scene.goal, { hurtingDrop: { consent }, ...extra });
      assert.equal(stopped(result).heldDrop, undefined);
      assert.equal(searches(events), 1);
      assert.equal(consent.spent, false);
      assert.equal(f.bot.entity.position.y, 69);
    }
  });

  test(`cancelled in the armed search or the pit check takes nothing; in mid-fall it still spends (${rate} tps)`, async () => {
    for (const nth of [2, 3]) {
      const scene = pit();
      const f = held(scene, rate);
      using _timers = f.clock.install();
      const consent = { damage: 3, spent: false };
      const stop = new AbortController();
      let started = 0;
      const { result, events } = await walk(f, scene.goal, { hurtingDrop: { consent }, stopSignal: stop.signal }, (event) => {
        if (event.kind === "search_started" && ++started === nth) stop.abort("enough");
      });
      assert.equal(stopped(result).reason, "enough", `search ${nth}`);
      assert.ok(!events.some((event) => event.kind === "route_committed"), `no route is committed after a cancel at search ${nth}`);
      assert.equal(consent.spent, false);
      assert.equal(f.bot.entity.position.y, 69);
    }
    const f = held(branch, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    const stop = new AbortController();
    f.bot.on("physicsTick", () => { if (f.bot.entity.position.y < 68) stop.abort("reflex"); });
    const { result } = await walk(f, branch.goal, { hurtingDrop: { consent }, stopSignal: stop.signal });
    assert.equal(stopped(result).reason, "reflex", JSON.stringify(result));
    assert.equal(consent.spent, true);
  });

  test(`one consent takes one drop of two, in the run and in the next (${rate} tps)`, async () => {
    const scene = terraces();
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    const first = await walk(f, scene.goal, { hurtingDrop: { consent } });
    assert.equal(stopped(first.result).hurtingDrops?.length, 1, JSON.stringify(first.result));
    assert.equal(f.bot.entity.position.y, 63);
    assert.ok(stopped(first.result).heldDrop, "the second drop is named");
    const second = await walk(f, scene.goal, { hurtingDrop: { consent } });
    assert.equal(second.result.hurtingDrops, undefined);
    assert.equal(f.bot.entity.position.y, 63);
    assert.ok(stopped(second.result).heldDrop);
  });

  test(`held only after walking to the ledge, the drop is named there and taken there (${rate} tps)`, async () => {
    const scene = longLedge();
    const told = held(scene, rate);
    {
      using _timers = told.clock.install();
      // A budget of 0 ms commits a partial route as soon as one has travelled, so the walk goes on before it is held.
      const { result } = await walk(told, scene.goal, { hurtingDrop: {}, searchLimits: { primaryTimeoutMs: 0 } });
      assert.equal(stopped(result).heldDrop?.blocks, 6, JSON.stringify(result));
      assert.ok(told.bot.entity.position.x > 12, `walked to the ledge first: ${feet(told)}`);
    }
    const f = held(scene, rate);
    using _timers = f.clock.install();
    const { result } = await walk(f, scene.goal, { hurtingDrop: { consent: { damage: 3, spent: false } }, searchLimits: { primaryTimeoutMs: 0 } });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(result.hurtingDrops, [{ blocks: 6, damage: 3 }]);
  });

  test(`a body whose safe fall covers the drop takes it for no damage (${rate} tps)`, async () => {
    const attributes = { "generic.safe_fall_distance": { value: 25, modifiers: [] as [] } };
    const told = held(tower, rate, { attributes });
    {
      using _timers = told.clock.install();
      const { result } = await walk(told, tower.goal, { hurtingDrop: {} });
      const drop = stopped(result).heldDrop;
      assert.deepEqual(drop && { blocks: drop.blocks, damage: drop.damage, takeable: drop.takeable }, { blocks: 21, damage: 0, takeable: true });
    }
    const f = held(tower, rate, { attributes });
    using _timers = f.clock.install();
    const { result } = await walk(f, tower.goal, { hurtingDrop: { consent: { damage: 0, spent: false } } });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(result.hurtingDrops, [{ blocks: 21, damage: 0 }]);
  });

  test(`no option, or no held walk, searches once and names nothing (${rate} tps)`, async () => {
    {
      const f = held(branch, rate);
      using _timers = f.clock.install();
      const plain = await walk(f, branch.goal);
      assert.equal(stopped(plain.result).heldDrop, undefined);
      assert.equal(searches(plain.events), 1);
    }
    // A bedrock room of open floor with the goal sealed in its own cell: the search gets far, so the walk is not held.
    const cells = bedrockFloor(63, 8);
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) {
      if (Math.abs(x) === 8 || Math.abs(z) === 8) for (let y = 64; y <= 67; y++) cells[`${x},${y},${z}`] = "bedrock";
    }
    for (const [x, z] of [[5, 0], [7, 0], [6, 1], [6, -1]]) for (let y = 64; y <= 66; y++) cells[`${x},${y},${z}`] = "bedrock";
    cells["6,66,0"] = "bedrock";
    const room: Scene = { cells, groundY: null, start: [0.5, 64, 0.5], goal: { x: 6, y: 64, z: 0 } };
    const f = held(room, rate);
    using _timers = f.clock.install();
    const { result, events } = await walk(f, room.goal, { hurtingDrop: {} });
    assert.equal(stopped(result).held, undefined, JSON.stringify(result));
    assert.equal(stopped(result).heldDrop, undefined);
    assert.equal(searches(events), 1);
  });

  test(`an escape ignores the consent and takes its own drop (${rate} tps)`, async () => {
    const perch: Scene = { cells: { "0,68,0": "oak_log" }, groundY: 60, start: [0.5, 69, 0.5], goal: { x: 6, y: 61, z: 0 } };
    const f = held(perch, rate);
    using _timers = f.clock.install();
    const consent = { damage: 3, spent: false };
    const { result } = await walk(f, perch.goal, { escape: true, hurtingDrop: { consent } });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(result.hurtingDrops, [{ blocks: 8, damage: 5 }]);
    assert.equal(consent.spent, false);
  });

  test(`cancelled between the failure and the look's answer: cancelled, no drop, listeners released (${rate} tps)`, async () => {
    const f = held(branch, rate);
    using _timers = f.clock.install();
    createMovements(f.bot); // its effect trackers stay on the bot: part of the idle state
    const idle = listenerCounts(f.bot);
    const stop = new AbortController();
    let started = 0;
    const { result } = await walk(f, branch.goal, { hurtingDrop: {}, stopSignal: stop.signal }, (event) => {
      if (event.kind === "search_started" && ++started === 2) stop.abort("enough");
    });
    assert.equal(stopped(result).reason, "enough", JSON.stringify(result));
    assert.equal(stopped(result).heldDrop, undefined);
    assert.deepEqual(listenerCounts(f.bot), idle);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
  });
}
