/**
 * Use the held item at a looked-at point, and wait for what it should change.
 *
 * A right-click reaches the server in one of two packets. "Use item" names
 * no block: the server casts its own ray from the player's eyes through
 * where they are looking, which is how a bucket finds its source or its
 * face. "Use item on block" names a block and a face, and is the only way
 * an item that acts on a block, flint and steel among them, acts at all. So
 * a use either looks at a point, or names a block and a face; either way the
 * client then confirms the world and the hand changed the way the item
 * should have changed them. Placement in `placement.ts` is the on-block
 * form specialised for putting a block down.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { asVec3, type Position3 } from "../utils/index.js";
import { raceSignal } from "../utils/race-signal.js";
import { waitForTicksOrCancel } from "../utils/physics-ticks.js";
import type { InventoryItem, WorldBlock } from "./placement.js";
import { carriedCount } from "./inventory-count.js";
import { foreignRegionAt, regionRefusalText } from "./protected-regions.js";
import { waitForWorldAge, type WorldAgeOptions } from "./world-age.js";

/** A cell that should read as `matches` once the use has taken effect. */
export interface ExpectedCell {
  readonly position: Position3;
  readonly matches: (block: WorldBlock) => boolean;
}

export interface ItemUse {
  readonly item: InventoryItem;
  /** The point the player looks at; the server's ray passes through it. */
  readonly lookAt: Position3;
  /** Use the item on this block's face instead of into the air, for items that act on a block. */
  readonly on?: { readonly block: WorldBlock; readonly face: Position3 };
  readonly expectedCells?: readonly ExpectedCell[];
  /** The item name the hand should hold afterwards, or null for an empty hand; omitted means the hand is not checked. */
  readonly expectedHeldItem?: string | null;
  /** An observed inventory gain, including results placed outside the held stack. */
  readonly expectedInventoryGain?: { readonly item: string; readonly count: number };
  /** How many ticks to wait for the change before reporting failure. */
  readonly timeoutTicks?: number;
  /** Wait on the server's world age (and the wall clock) instead of client ticks: a server far behind still gets its time. */
  readonly serverWait?: { readonly ticks: number } & Pick<WorldAgeOptions, "wallMs" | "now" | "sleep">;
  /** Called right before the use packet is sent: an abort after it may still leave the world changed. */
  readonly onSent?: () => void;
  readonly signal?: AbortSignal;
  /** A reflex saving the body (a water bucket under a fall): allowed inside another owner's protected region, as in `BlockPlacement`. */
  readonly lifeSaving?: true;
}

export type ItemUseResult = { kind: "used" } | { kind: "failed"; error: string; /** Set when the use went out and the wait ended with the expected change not seen (not a thrown error): how many ticks the server clock (`bot.time.age`) advanced since the use, 0 when unknown. */ serverTicksWaited?: number; /** Set when a server wait ended on the wall clock with the world age not moved far enough: the server's answer is unknown. */ timedOut?: true };

const DEFAULT_TIMEOUT_TICKS = 40;

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function cellsSettled(bot: Bot, use: ItemUse): boolean {
  return (use.expectedCells ?? []).every((cell) => {
    const block = bot.blockAt(asVec3(cell.position));
    return block !== null && cell.matches(block);
  });
}

function handSettled(bot: Bot, use: ItemUse): boolean {
  if (use.expectedHeldItem === undefined) return true;
  return (bot.heldItem?.name ?? null) === use.expectedHeldItem;
}

function observed(bot: Bot, use: ItemUse): string {
  const cells = (use.expectedCells ?? []).map((cell) => {
    const block = bot.blockAt(asVec3(cell.position));
    return `(${cell.position.x}, ${cell.position.y}, ${cell.position.z})=${block?.name ?? "unloaded"}`;
  });
  const hand = use.expectedHeldItem === undefined ? [] : [`hand=${bot.heldItem?.name ?? "empty"}`];
  return [...cells, ...hand].join(", ");
}

/** The refusal for a use that would change a cell of someone else's protected region (ADR-012), or null: the block it acts on and each cell it should change are checked. */
function regionRefusal(bot: Bot, use: ItemUse): string | null {
  if (use.lifeSaving) return null;
  const cells = [...(use.on ? [use.on.block.position] : []), ...(use.expectedCells ?? []).map((cell) => asVec3(cell.position))];
  for (const cell of cells) {
    const region = foreignRegionAt(bot, cell);
    if (region !== null) {
      return `Use of ${use.item.name} at cell (${cell.x}, ${cell.y}, ${cell.z}) is ${regionRefusalText(region)}: use it elsewhere or ask its owner.`;
    }
  }
  return null;
}

/**
 * Use a block: look at its centre, then send the use with Mineflayer's send step alone. `activateBlock` makes its own look, which no signal
 * reaches, so a cancel during that look would still send the use; here the signal is checked after the look and before the send.
 */
export async function useBlockAt(
  bot: Bot,
  block: Parameters<Bot["activateBlock"]>[0],
  face: Vec3 | undefined,
  signal?: AbortSignal,
  onSend?: () => void,
): Promise<void> {
  signal?.throwIfAborted();
  await raceSignal(bot.lookAt(block.position.offset(0.5, 0.5, 0.5), false), signal);
  signal?.throwIfAborted();
  onSend?.();
  (bot as unknown as { _sendBlockUse(block: unknown, direction?: Vec3): void })._sendBlockUse(block, face);
}

/** Equip, look, use, and confirm the expected cells and hand; the item is released whatever happens. */
export async function useItemAt(bot: Bot, use: ItemUse): Promise<ItemUseResult> {
  const refusal = regionRefusal(bot, use);
  if (refusal !== null) return { kind: "failed", error: refusal };
  const timeoutTicks = use.timeoutTicks ?? DEFAULT_TIMEOUT_TICKS;
  const gain = use.expectedInventoryGain;
  let timedOut = false;
  const inventoryBefore = gain ? carriedCount(bot, gain.item) : 0;
  try {
    use.signal?.throwIfAborted();
    await raceSignal(bot.equip(use.item, "hand"), use.signal);
    use.signal?.throwIfAborted();
    await raceSignal(bot.lookAt(asVec3(use.lookAt), true), use.signal);
    use.signal?.throwIfAborted();
    if (use.on) await useBlockAt(bot, use.on.block, asVec3(use.on.face), use.signal, use.onSent);
    else {
      use.onSent?.();
      bot.activateItem();
    }
    const ageAtUse = bot.time?.age;
    const settled = () => cellsSettled(bot, use) && handSettled(bot, use) && (!gain || carriedCount(bot, gain.item) >= inventoryBefore + gain.count);
    if (use.serverWait) {
      const { ticks, ...clock } = use.serverWait;
      const ended = await waitForWorldAge(bot, ticks, { ...clock, until: settled, ...(use.signal && { signal: use.signal }) });
      if (ended === "until") return { kind: "used" };
      timedOut = ended === "timeout";
    } else {
      for (let tick = 0; tick < timeoutTicks; tick += 1) {
        await waitForTicksOrCancel(bot, 1, use.signal);
        use.signal?.throwIfAborted();
        if (settled()) return { kind: "used" };
      }
    }
    return {
      kind: "failed",
      ...(timedOut && { timedOut: true as const }),
      serverTicksWaited: ageAtUse === undefined || bot.time?.age === undefined ? 0 : bot.time.age - ageAtUse,
      error: `The use of ${use.item.name} was not confirmed within ${use.serverWait ? `${use.serverWait.ticks} server ticks` : `${timeoutTicks} ticks`}; observed ${[
        observed(bot, use),
        ...(gain
          ? [
              `${gain.item} inventory=${carriedCount(bot, gain.item)}, expected at least ${inventoryBefore + gain.count}`,
            ]
          : []),
      ]
        .filter(Boolean)
        .join(", ")}.`,
    };
  } catch (cause) {
    if (use.signal?.aborted) throw cause;
    return { kind: "failed", error: message(cause) };
  } finally {
    // A bucket's use is instantaneous, but Mineflayer keeps the hand flagged
    // as in use until told otherwise, and a later action would inherit it.
    if (bot.usingHeldItem) bot.deactivateItem();
  }
}
