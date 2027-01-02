// A route executor on the real actuator whose body's health, danger line and fall numbers the test sets while it walks.
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { type MovementSnapshot, releasedControls } from "../navigation/execution/movement-controls.js";
import { ExpectedMutationLedger } from "../navigation/execution/mutations.js";
import { decideRefusedTakeoff } from "../navigation/execution/refused-takeoff.js";
import { floorCoastTicks, PLAYER_STEP_HEIGHT } from "../world/player-physics.js";
import { OpenedPassages } from "../navigation/execution/opened-passages.js";
import { RouteExecutor, type RouteExecutionRequest } from "../navigation/execution/route-executor.js";
import { MineflayerBot, mineflayerBotSurface } from "../navigation/mineflayer/bot.js";
import { MineflayerWorldView } from "../navigation/mineflayer/world.js";
import type { PlannedStep } from "../navigation/movements/movement.js";
import { fallBudget } from "../world/fall-damage.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "./fake-bot/index.js";
import { movementStep, routePlan } from "./navigation.js";

/** The engine's player state (`prismarine-physics` ships no typings). */
const { PlayerState } = createRequire(import.meta.url)("prismarine-physics") as { PlayerState: new (bot: object, controls: object) => object };

/** A body at the takeoff: where it is over the takeoff cell (x 0, z 0) and its move a tick. */
export interface TakeoffStart { readonly x: number; readonly z: number; readonly vx: number; readonly vz: number }

/** More ticks than any brake lasts (twice its bound on blue ice) and any fall in the scene. */
const TABLE_TICKS = 260;

/**
 * The refused takeoff's brake beside a body simply released at the same moment, on the fake's engine with no executor and no
 * clock, so a table of thousands of starts stays quick. `cells` replace the scene of `hurtingExecutor`; the takeoff is (0, 63, 0).
 */
function brakeTable(cells: Record<string, string>) {
  const f = hurtingExecutor(20, cells);
  const { bot, world } = f;
  const engine = bot.physics as unknown as { simulatePlayer(state: object, world: object): { apply(bot: object): void } };
  // The cells never change, so the engine's thousands of reads of one cell are answered once.
  const read = new Map<string, unknown>();
  const blocks = { getBlock: (at: Vec3) => {
    const key = `${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`;
    if (!read.has(key)) { const block = bot.blockAt(at, false); read.set(key, block && bot.collisionShapesAt ? bot.collisionShapesAt(block) : block); }
    return read.get(key);
  } };
  const step = movementStep("jump", { x: 0, y: 63, z: 0 }, { x: 3, y: 63, z: 0 });
  const tick = (controls: object) => engine.simulatePlayer(new PlayerState(bot, { ...releasedControls, ...controls }), blocks).apply(bot);
  /** The body put there: on the floor under it, if one takes its feet within the step, else in the air. */
  const place = ({ x, z, vx, vz }: TakeoffStart) => {
    bot.entity.position.set(x, 63, z);
    bot.entity.velocity.set(0, 0, 0);
    bot.entity.onGround = false;
    bot.entity.yaw = -Math.PI / 2; // facing the jump, as the step's look leaves it
    for (let settle = 0; settle < 12 && !bot.entity.onGround; settle++) tick({});
    const stands = bot.entity.onGround && bot.entity.position.y > 63 - PLAYER_STEP_HEIGHT;
    if (!stands) { bot.entity.position.set(x, 63, z); bot.entity.onGround = false; }
    bot.entity.position.x = x;
    bot.entity.position.z = z;
    bot.entity.velocity.set(vx, 0, vz);
    return stands;
  };
  /** Runs the body from `start`, braked as the executor brakes it (a cancel asked each tick when `cancelled`), or released. */
  const run = (start: TakeoffStart, braked: boolean, cancelled = false) => {
    const stands = place(start);
    let previous = bot.entity.position.clone();
    const sample = (velocity: Vec3): MovementSnapshot => ({ position: { ...previous }, velocity, onGround: bot.entity.onGround, isInWater: false, climbing: false, yaw: -Math.PI / 2 });
    let snapshot = sample(new Vec3(start.vx, 0, start.vz));
    const from = { x: step.from.x + 0.5, y: step.from.y, z: step.from.z + 0.5 };
    const decided = braked ? decideRefusedTakeoff(step, snapshot, world, Math.max(floorCoastTicks(bot, snapshot.position), floorCoastTicks(bot, from))) : undefined;
    let brake = decided?.kind === "stays" ? decided.brake : undefined;
    let controls: object = brake?.initialControls ?? {};
    let held = 0;
    for (let ticks = 0; ticks < TABLE_TICKS; ticks++) {
      if (brake && cancelled && brake.cancel(snapshot) === "stopped") { brake = undefined; controls = {}; }
      if (brake) held = ticks + 1;
      tick(controls);
      const moved = bot.entity.position.minus(previous);
      previous = bot.entity.position.clone();
      snapshot = sample(moved);
      if (brake) {
        const answer = brake.advance(snapshot);
        if (answer.kind === "running") controls = answer.controls;
        else { brake = undefined; controls = {}; }
      } else if (bot.entity.onGround && moved.norm() < 1e-4) break;
    }
    return { jumps: decided?.kind === "jumps", stands, y: bot.entity.position.y, held };
  };
  return { run, close: () => { f.world.close(); } };
}

/** The floors of the takeoff cell (y 62), and what lies under a slab. */
const TABLE_FLOORS: Record<string, Record<string, string>> = {
  ...Object.fromEntries(["stone", "ice", "blue_ice", "chest", "magma_block", "honey_block", "soul_sand", "air"].map(name => [name, { "0,62,0": name }])),
  "slab on a floor": { "0,62,0": "stone_slab", "0,61,0": "stone" },
  "slab over air": { "0,62,0": "stone_slab" },
};
/** Along and across the takeoff cell: from 0.45 before its centre to 0.3 past each edge. */
const ALONG = [0.05, 0.3, 0.5, 0.75, 1.05, 1.15, 1.3];
const ACROSS = [-0.3, -0.15, 0.05, 0.5, 1.15, 1.3];
const MOVES = [[0, 0], ...[0.1, 0.2, 0.3].flatMap(speed => [[speed, 0], [-speed, 0], [0, speed]])] as [number, number][];

/**
 * Every start of the table where the brake does worse than a body released at the same moment: it ends more than a step lower
 * (within a step is no fall: a braked body stays on a chest or slab top where a released one slid back onto the run-up), or a
 * body at rest is held past 2 ticks of a cancel.
 */
export function brokenBrakeRows(): string[] {
  const broken: string[] = [];
  for (const [floor, cells] of Object.entries(TABLE_FLOORS)) {
    const table = brakeTable(cells);
    for (const x of ALONG) for (const z of ACROSS) for (const [vx, vz] of MOVES) {
      const start = { x, z, vx, vz };
      const row = `${floor} x ${x} z ${z} v ${vx},${vz}`;
      const braked = table.run(start, true);
      if (braked.jumps) continue;
      // Nothing released ends above the feet's 63, so the released run is only asked for a body that ended a step under it.
      if (braked.y < 63 - PLAYER_STEP_HEIGHT) {
        const released = table.run(start, false);
        if (released.y - braked.y > PLAYER_STEP_HEIGHT) broken.push(`lower: ${row}: ${braked.y.toFixed(2)} < ${released.y.toFixed(2)}`);
      }
      if (vx || vz || !braked.stands) continue;
      const { held } = table.run(start, true, true);
      if (held > 2) broken.push(`held: ${row}: ${held} ticks`);
    }
    table.close();
  }
  return broken;
}

/** Shoves the body sideways at `vz` once the step has looked at its jump, so the takeoff meets it sliding. */
export function shoveSidewaysAtTakeoff(f: ReturnType<typeof hurtingExecutor>, vz: number): void {
  const look = f.port.lookAt;
  f.port.lookAt = async (target, force) => {
    await look(target, force);
    await new Promise<void>(resolve => {
      let ticks = 0;
      const push = () => {
        if (++ticks === 1) f.bot.entity.velocity.z = vz;
        if (ticks === 2) { f.bot.off("physicsTick", push); resolve(); }
      };
      f.bot.on("physicsTick", push);
    });
  };
}

/** Real actuator with a deferred preparation seam; the shared fake supplies physics and server time. */
export function hurtingExecutor(rate = 20, extra: Record<string, string> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5), groundY: 56,
    // A run-up of floor behind the takeoff cell (x 0) and a landing three blocks past it; the pit between is 6 deep.
    cells: { ...Object.fromEntries([-4, -3, -2, -1, 0, 3, 4].map(x => [`${x},62,0`, "stone"])), ...extra },
    server: { ticksPerSecond: rate, startAge: 0 } });
  const world = new MineflayerWorldView(harness.bot);
  const port = mineflayerBotSurface(harness.bot);
  const actuator = new MineflayerBot(port, world);
  const added = listenersAddedSince(harness.bot);
  let live = { health: 20, criticalHealth: 8, budget: 12 as number | null, rule: { safe: 3, multiplier: 1 }, maxHealth: 20 };
  let onRead = () => {};
  const receipts: { blocks: number; damage: number }[] = [];
  const drop = { ...movementStep("drop", { x: 0, y: 63, z: 0 }, { x: 1, y: 57, z: 0 }), hurtingDrop: { blocks: 6, damage: 3 } };
  const control = new AbortController();
  const start = (steps: PlannedStep[] = [drop], passages = new OpenedPassages(world, "overworld"), request: Partial<RouteExecutionRequest> = {}) => {
    const executor = new RouteExecutor({ context: { world, bot: actuator, signal: control.signal, ledger: new ExpectedMutationLedger(), runId: "hurting" },
      passages, allowDoors: true, plan: routePlan(steps), stepStarted() {}, phase() {}, effectConfirmed() {}, stepCompleted: () => "continue",
      hurtingDropNow: () => { onRead(); return live; }, hurtingDropLanded: receipt => receipts.push(receipt), ...request });
    return { executor, pending: executor.execute() };
  };
  return { ...harness, world, port, actuator, added, receipts, drop, control, start,
    onRead: (read: () => void) => { onRead = read; },
    // A health or line change without a budget is the budget the body then has (`fallBudget`), as the live read gives it.
    setLive: (patch: Partial<typeof live>) => {
      const moved = patch.health !== undefined || patch.criticalHealth !== undefined;
      live = { ...live, ...patch, ...(moved && patch.budget === undefined && { budget: fallBudget(patch.health ?? live.health, patch.criticalHealth ?? live.criticalHealth) }) };
    } };
}
