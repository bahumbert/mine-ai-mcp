// A trade's side left in the partner's own chest while the partner is out of sight (private ticket #27): the partner, a
// character of this brain, names the chest itself (nobody reads its files), counts what was left, and fetches it.
import { privateContainers } from "../chest-facts.ts";
import { chestKey, takeFromChests } from "../gathering/chest-stock.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { findPlayer } from "../skills/positions.ts";
import { RETAKE_AFTER_MS } from "./gives.ts";
import type { Handoff, TakenCredit } from "./handoff.ts";
import { carriedOf, sideText } from "./items.ts";
import { TRADE_CHEST_REACH } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/** How often a fetch of what a partner left is taken before the items stay in the chest. */
const FETCH_TRIES = 3;

/** Where the giver stands when it asks for a chest. */
export interface Place { readonly position: Position; readonly dimension: string }

const cellText = ({ x, y, z }: Position): string => `${x} ${y} ${z}`;

/**
 * My own chest with room nearest to a giver at `from`, within {@link TRADE_CHEST_REACH} of the giver and of me, the village
 * warehouse's chests left out; null when I have none. A failed read counts as none.
 */
export async function ownChestFor(runtime: Pick<BotRuntime, "knownContainers" | "readProtectedRegions" | "status">, self: string, from: Place): Promise<Position | null> {
  const me = await runtime.status().catch(() => null);
  if (me === null || me.dimension !== from.dimension) return null;
  const known = await privateContainers(runtime, self, from.position, TRADE_CHEST_REACH, from.dimension);
  const away = (chest: Position, to: Position): number => Math.hypot(chest.x - to.x, chest.z - to.z);
  const [nearest] = known
    .filter((chest) => (chest.slotCount === null || chest.usedSlots < chest.slotCount) && away(chest, from.position) <= TRADE_CHEST_REACH && away(chest, me.position) <= TRADE_CHEST_REACH)
    .sort((a, b) => away(a, from.position) - away(b, from.position));
  return nearest === undefined ? null : { x: nearest.x, y: nearest.y, z: nearest.z };
}

/** What a giver asks of a partner of this brain that it cannot see. */
export interface ChestOfPartner {
  /** One of the partner's own chests near both; null when it has none. */
  readonly find: (from: Place) => Promise<Position | null>;
  /** Tells the partner what now lies in its chest. */
  readonly left: (at: Position, items: readonly ItemCount[]) => void;
}

/**
 * Puts my side into the chest a partner out of sight names; null when that is no way (the partner is in sight, or names no
 * chest), so the give goes on as ever. What went in is read from the bag and credited; a rest leaves the give failed and due.
 */
export async function leaveInChest(context: SkillContext, partner: string, items: readonly ItemCount[], chest: ChestOfPartner, credit?: TakenCredit): Promise<SkillResult | null> {
  const before = await context.runtime.status();
  if ((findPlayer(before, partner)?.position ?? null) !== null) return null;
  const at = await chest.find(before);
  if (context.signal.aborted) return { status: "stopped" };
  if (at === null) return null;
  const outcome = await context.body.act("use_container", { operation: "deposit", ...at, items: items.map(({ item, count }) => ({ item_name: item, count })) }, `Leave ${partner} my side of our trade in their chest.`, { signal: context.signal });
  const { inventory } = await context.runtime.status();
  const left = items.map(({ item, count }) => ({ item, count: Math.min(count, carriedOf(before.inventory, item) - carriedOf(inventory, item)) })).filter(({ count }) => count > 0);
  // Counted even when the step was stopped after the deposit: the items are in their chest.
  if (left.length > 0) {
    for (const entry of left) credit?.(entry);
    chest.left(at, left);
  }
  const whole = items.every(({ item, count }) => left.some((entry) => entry.item === item && entry.count === count));
  if (whole) return { status: "done", detail: `left ${sideText(items)} in ${partner}'s chest at ${cellText(at)}, ${partner} being out of sight` };
  if (context.signal.aborted || outcome.preempted || outcome.status === "refused" || outcome.status === "cancelled") return { status: "stopped" };
  return { status: "failed", detail: `${left.length === 0 ? "could not leave my side" : `left only ${sideText(left)}`} in ${partner}'s chest at ${cellText(at)}: ${outcome.error ?? "it has no more room"}` };
}

type Fetch = Extract<Handoff, { kind: "fetch" }>;

/** Takes what a partner left in my chest: done when any of it came out (the bag may be full). */
export async function fetchLeft(context: SkillContext, h: Fetch): Promise<SkillResult> {
  const stop = { ...h.chest, blockName: "container I own", takes: h.items };
  const { clauses, stopped } = await takeFromChests(context, h.items, async (_short, visited) => visited.has(chestKey(stop)) ? undefined : stop, async () => {});
  if (stopped) return { status: "stopped" };
  return clauses.length > 0 ? { status: "done", detail: clauses.join("; ") } : { status: "failed", detail: `took nothing of the ${sideText(h.items)} left in my chest at ${cellText(h.chest)}` };
}

/** What partners left in my chests and I have not fetched. Memory only: after a restart the items simply lie in my chest. */
export class LeftForMe {
  private readonly waiting: { readonly fetch: Fetch; tries: number; notBefore: number; running: boolean }[] = [];

  constructor(private readonly now: () => number, private readonly take: (h: Handoff) => void) {}

  get size(): number { return this.waiting.length; }

  add(tradeId: string, chest: Position, items: readonly ItemCount[]): void {
    this.waiting.push({ fetch: { kind: "fetch", tradeId, chest, items }, tries: 0, notBefore: this.now(), running: false });
  }

  /** Hands the agent the next fetch that is due, one at a time. */
  start(): void {
    if (this.waiting.some((w) => w.running)) return;
    const due = this.waiting.find((w) => this.now() >= w.notBefore);
    if (due === undefined) return;
    due.running = true;
    due.tries += 1;
    this.take(due.fetch);
  }

  /** The running fetch ended: done, it is over; else it is taken again after a wait, {@link FETCH_TRIES} times at the most. */
  ended(done: boolean): void {
    const at = this.waiting.findIndex((w) => w.running);
    const ran = this.waiting[at];
    if (ran === undefined) return;
    if (done || ran.tries >= FETCH_TRIES) return void this.waiting.splice(at, 1);
    ran.running = false;
    ran.notBefore = this.now() + RETAKE_AFTER_MS;
  }

  /** The key of the running fetch, for the look at the agent's stack; null when none runs. */
  running(): string | null {
    const ran = this.waiting.find((w) => w.running);
    return ran === undefined ? null : fetchKey(ran.fetch.tradeId);
  }
}

export const fetchKey = (tradeId: string): string => `fetch:${tradeId}`;
