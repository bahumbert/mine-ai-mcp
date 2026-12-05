// Ordinary grounded water-landing scoop and receipt settlement.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import type { BlockPosition } from "../world/world.js";
import type { WaterLandingEvidence } from "./water-landing.js";
import type { IssuedWater } from "./water-landing-source.js";
import { canAccessLiquid } from "../goals/liquid-access.js";
import { liveBlockReader } from "./world.js";
import type { WorldView } from "../world/world.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { isLiquidSource } from "../../world/liquid.js";
import { itemVariantKey } from "../../world/item-variant.js";
import { waitForServerAnswer, SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { acquireWaterLandingAim } from "../../world/water-landing-aim.js";
import { armTimeout } from "../../utils/wall-timers.js";
import { raceSignal } from "../../utils/race-signal.js";

type Recovery = "recovered" | "unavailable" | "replaced";
export interface ScoopAttempt extends Disposable {
  readonly epoch: number;
  readonly sent: boolean;
  readonly sentAtAge: number | undefined;
  readonly receipt: Promise<Exclude<Recovery, "replaced">>;
}
interface RecoveryOptions {
  readonly bot: Bot;
  readonly issuedWater: IssuedWater;
  readonly signal: AbortSignal;
  /** Revokes obsolete aiming, while the parent still owns a sent scoop's receipts. */
  readonly aimSignal?: AbortSignal;
  readonly epoch: number;
  readonly current: (epoch: number) => boolean;
  readonly check: () => void;
  readonly onAttempt?: (attempt: ScoopAttempt) => void;
}
/** Use the pour's pre-armed observers; a slot prediction or world-age advance alone proves no recovery. */
async function pairedScoopReceipt(options: RecoveryOptions, age: number | undefined, signal: AbortSignal): Promise<"recovered" | "unavailable"> {
  const { bot, issuedWater, check } = options;
  const result = await waitForServerAnswer(bot, age, { signal, wallMs: 15000, stallMs: SERVER_CLOCK_STOPPED_MS,
    until: () => {
      check();
      if (!issuedWater.valid()) throw new Error("The issued water's causal record changed.");
      return issuedWater.history.some(entry => entry.kind === "filled") && issuedWater.history.some(entry => entry.kind === "removed");
    } });
  return result === "until" ? "recovered" : "unavailable";
}
/** Own one bounded receipt promise, independently of any obsolete landing aim. */
function prepareScoopAttempt(options: RecoveryOptions) {
  const cancel = new AbortController(), deadline = armTimeout(15000);
  const signal = AbortSignal.any([options.signal, cancel.signal, deadline.signal]);
  let sent = false, age: number | undefined, start!: (sent: boolean) => void;
  const ready = new Promise<boolean>(resolve => { start = resolve; });
  const dispose = () => { cancel.abort(); start(false); deadline[Symbol.dispose](); };
  const receipt = raceSignal(ready, signal).then(issued => issued ? pairedScoopReceipt(options, age, signal) : "unavailable" as const)
    .catch(() => "unavailable" as const).finally(() => deadline[Symbol.dispose]());
  const attempt: ScoopAttempt = { epoch: options.epoch, get sent() { return sent; }, get sentAtAge() { return age; }, receipt, [Symbol.dispose]: dispose };
  return { attempt, signal, send() {
    options.issuedWater.markRecoverySent();
    if (!options.issuedWater.valid()) throw new Error("The issued source cannot be scooped with this bucket.");
    age = options.bot.time.age; sent = true; start(true);
    options.bot.activateItem();
  } };
}
/** Recheck the live body, source, dry support, reach and original single empty bucket before every effect. */
function canRecoverIssuedWater(options: RecoveryOptions, world: WorldView): boolean {
  const { bot, issuedWater, signal, epoch, current, check } = options;
  signal.throwIfAborted(); check();
  const sent = issuedWater.sent, bucket = sent && bot.inventory.slots[sent.slot];
  return current(epoch) && issuedWater.acknowledged() && issuedWater.valid() && bot.entity.onGround && !bot.entity.vehicle &&
    !bot.currentWindow && !bot.inventory.selectedItem && !!bucket && `${itemVariantKey(bucket)}:${bucket.count}` === sent?.expectedEmpty &&
    canAccessLiquid(world, bot.entity.position, issuedWater.cell, "water", observedEyeHeight(bot.entity));
}
/** Reclaim only this save's acknowledged source from safe dry ground; H owns flight handoff and protection. */
export async function recoverFailedWaterLanding(options: RecoveryOptions): Promise<Recovery> {
  const { bot, issuedWater, epoch, current } = options;
  const world: WorldView = { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} };
  const pending = prepareScoopAttempt(options);
  const aimSignal = AbortSignal.any([pending.signal, options.aimSignal ?? pending.signal]);
  let transferred = false;
  try {
    if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
    options.onAttempt?.(pending.attempt);
    aimSignal.throwIfAborted();
    bot.setQuickBarSlot(issuedWater.sent!.slot - bot.inventory.hotbarStart);
    if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
    {
      using _aim = acquireWaterLandingAim(bot, aimSignal);
      const { x, y, z } = issuedWater.cell;
      await raceSignal(bot.lookAt(new Vec3(x + .5, y + .9, z + .5), true), aimSignal);
      aimSignal.throwIfAborted();
      if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
      pending.send();
    }
    const result = await raceSignal(pending.attempt.receipt, aimSignal);
    return current(epoch) ? result : "replaced";
  } catch {
    transferred = pending.attempt.sent && !current(epoch) && !!options.onAttempt && !options.signal.aborted;
    return current(epoch) ? "unavailable" : "replaced";
  } finally {
    try { if (!transferred) pending.attempt[Symbol.dispose](); }
    catch { return current(epoch) ? "unavailable" : "replaced"; }
  }
}

/** Settle the ordinary wet landing, returning replacement to the owning flight scope. */
export async function settleWaterLanding(options: {
  readonly bot: Bot;
  readonly cell: BlockPosition;
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly current: (epoch: number) => boolean;
  readonly check: () => void;
  readonly evidence: WaterLandingEvidence;
  readonly publish: () => void;
  readonly scoop: (current: () => boolean) => Promise<"issued" | "replaced" | "missing">;
  readonly waterCount: () => number;
  readonly fullBefore: number;
  readonly fail: (reason: string) => WaterLandingEvidence;
}): Promise<WaterLandingEvidence | "replaced"> {
  const { bot, cell, signal, epoch, current, check, evidence, publish, scoop, waterCount, fullBefore, fail } = options;
  evidence.phase = "landed";
  publish();
  const result = await scoop(() => current(epoch));
  if (result === "replaced") return "replaced";
  if (result === "missing") return fail("No empty bucket remained for recovery.");
  for (let recovery = 0; recovery < 40; recovery++) {
    await waitForPhysicsTicks(bot, 1, signal);
    check();
    if (!current(epoch)) return "replaced";
    const after = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (waterCount() === fullBefore && after && !isLiquidSource(bot, after, "water")) {
      evidence.waterRecovered = true;
      evidence.phase = "recovered";
      publish();
      return { ...evidence };
    }
  }
  return fail("The source removal and filled bucket were not both observed.");
}
