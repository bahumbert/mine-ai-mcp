// A route executor on the real actuator whose body's health, danger line and fall numbers the test sets while it walks.
import { Vec3 } from "vec3";
import { ExpectedMutationLedger } from "../navigation/execution/mutations.js";
import { OpenedPassages } from "../navigation/execution/opened-passages.js";
import { RouteExecutor, type RouteExecutionRequest } from "../navigation/execution/route-executor.js";
import { MineflayerBot, mineflayerBotSurface } from "../navigation/mineflayer/bot.js";
import { MineflayerWorldView } from "../navigation/mineflayer/world.js";
import type { PlannedStep } from "../navigation/movements/movement.js";
import { fallBudget } from "../world/fall-damage.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "./fake-bot/index.js";
import { movementStep, routePlan } from "./navigation.js";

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
