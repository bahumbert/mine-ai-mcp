// A navigator, a two-cell door across its way and a bot whose door uses the server answers some ticks later: the rig of the left-open and held-use tests.
import assert from "node:assert/strict";
import type { EffectHandle } from "../navigation/bot.js";
import { exactBlockGoal } from "../navigation/goals/index.js";
import type { PlannedOperation } from "../navigation/movements/movement.js";
import { createMovementPolicy } from "../navigation/movements/policy.js";
import { createNavigator } from "../navigation/orchestration/navigator.js";
import type { NavigationEvent } from "../navigation/telemetry/index.js";
import type { MemoryWorld } from "../navigation/world/memory-world.js";
import { createFakeBot, createFakeClock, type FakeHarness } from "./fake-bot/index.js";
import { FakeNavigationBot, flatWorld, onEvent } from "./navigation.js";

/**
 * Answers each door activation `answerTicks` server ticks after it, toggling the two-cell door it names. The use is sent by `startEffect`, so a cancel
 * after it does not call the answer off: the game toggles a use it was sent, cancelled or not.
 * Stopgaps (unverified on the server; `.agent/claude/rules/code-changes.md`, a fake answers only what the game was measured to answer): the answer's timing,
 * which `animal-pen-gate-measures.md` measured for the pen gate only (6 of 6, 0 or 1 tick); the toggle moving both halves
 * and the failed close's text "The gate would not close." are not measured. Each waits for a contract check of a gate's
 * use and close answers (`tests/minecraft/contract/`), run on the fake and the real 1.21.4 server, then the fake.
 */
export class DoorBot extends FakeNavigationBot {
  answer = true;
  failClose = false;
  answerTicks = 60;
  uses = 0;
  /** Run once the use `n` (from 1) is sent: a test cancels a run at it. */
  onUse: (n: number) => void = () => {};
  constructor(readonly world: MemoryWorld, readonly fake: FakeHarness, readonly rate: number) { super(); }
  worldAge() { return this.fake.bot.time.age; }
  override startEffect(operation: Exclude<PlannedOperation, { kind: "move" }>): EffectHandle {
    let finish!: (result: { kind: "accepted" } | { kind: "failed"; observation: string }) => void;
    const completion = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
    this.fake.clock.after((this.answerTicks * 1_000) / this.rate, () => {
      if (!this.answer) return;
      if (operation.kind === "activate") {
        if (this.failClose && doorOpen(this.world)) return finish({ kind: "failed", observation: "The gate would not close." });
        setDoor(this.world, !doorOpen(this.world));
      }
      this.current = { ...this.current, worldRevision: this.world.revision };
      finish({ kind: "accepted" });
    });
    const n = ++this.uses;
    queueMicrotask(() => this.onUse(n));
    return { issued: true, completion, cancel: () => finish({ kind: "failed", observation: "cancelled" }) };
  }
}

export function setDoor(world: MemoryWorld, open: boolean): void {
  for (const y of [63, 64])
    world.load({ x: 1, y, z: 0 }, { stateId: open ? 3 : 2, traits: { activationGroup: "oak_door", openable: true, open, upperHalf: y === 64 } });
}

export function doorOpen(world: MemoryWorld): boolean {
  const block = world.blockAt(1, 63, 0);
  return block.kind === "loaded" && block.traits.open;
}

/** The rig, its door shut; the caller installs `clock`. */
export function startDoorNavigation(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  const world = flatWorld();
  setDoor(world, false);
  const bot = new DoorBot(world, fake, rate);
  const events: NavigationEvent[] = [];
  const navigator = createNavigator({ bot, world, telemetry: onEvent(event => events.push(event)) });
  const policy = createMovementPolicy({
    evaluateBreak: () => ({ decision: { kind: "allowed" }, tool: { itemType: 42, expectedTicks: 10 } }),
  });
  return { clock, fake, world, bot, navigator, events, policy };
}

export type DoorRig = ReturnType<typeof startDoorNavigation>;

/** One run to `x` to its end, the clock moving in 5 ms steps (a coarse step would let the server answer before the next run starts). */
export async function walkTo({ clock, navigator, policy }: DoorRig, x: number, options: { readonly closeLeftOpen?: false } = {}, cancel?: { readonly bot: DoorBot; readonly use: number }) {
  const started = navigator.startRun({ goal: exactBlockGoal({ x, y: 63, z: 0 }), policy, ...options });
  if (started.kind !== "started") return assert.fail("busy");
  if (cancel) cancel.bot.onUse = (n) => { if (n === cancel.use) started.handle.cancel("retarget"); };
  await clock.advance(5, 5);
  return await clock.settle(started.handle.outcome, 60_000);
}
