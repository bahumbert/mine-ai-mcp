import type { Bot, BotEvents } from "mineflayer";
import { harvestToolsOf } from "./block-kind.js";
import { familyIndexOf, type ItemFamily } from "./item-families.js";
import { equipmentClass, rankedItem, snapshotTools, type EquipmentClass, type ToolSnapshotEntry } from "./tool-tiers.js";

/** The families whose loss is observed: the tools a break or a fight selects. */
const LOSS_FAMILIES = ["pickaxe", "shovel", "axe", "hoe", "sword"] as const satisfies readonly ItemFamily[];
type LossFamily = typeof LOSS_FAMILIES[number];
const isLossFamily = (kind: EquipmentClass): kind is LossFamily => (LOSS_FAMILIES as readonly string[]).includes(kind);

export interface ToolTierLoss {
  readonly class: LossFamily;
  readonly before: ToolSnapshotEntry;
  readonly now: ToolSnapshotEntry;
  /** The best item of the class carried at this loss (`now.item`), null when empty then; later breaks do not change it. */
  readonly remaining: string | null;
  /** Why it was lost, as far as the bot knows: `you died` (dead since the last respawn), else the uses it had when last
   * seen, else `""`. */
  readonly cause: string;
  readonly reason: string;
}

/** The cause of a loss in words: the death when the bot died and has not respawned, else the durability last seen. */
function lossCause(before: ToolSnapshotEntry, diedSinceRespawn: boolean): string {
  if (diedSinceRespawn) return "you died";
  if (before.durabilityLeft === null || before.maximumDurability === null) return "";
  return `it had ${before.durabilityLeft} of ${before.maximumDurability} uses left when last seen`;
}

/**
 * Observe when a tool family actually selected for a break ranks lower than it did
 * (`FamilyIndex.compareRank`: harvest capability, then maximum durability, then mining speed) or its last carried item
 * is gone. Families merely carried by the bot are irrelevant. The failure names the family (`family: pickaxe`) so the
 * brain reads it without parsing an item name. Adjacent cases: one of two equal-rank tools breaking, or a lower tool
 * breaking beside a better one, is no loss; a loss with a spare of the class carried names it as `remaining`.
 * By default the first loss aborts at the navigator/process safe boundary. Continuing observers record each downgrade
 * against the last observed loss without aborting, so a walk can go on with the tools it still carries.
 * `passes` lets a caller accept a loss it does not need to stop for: a passed loss is recorded and watching goes on
 * against the new best tool, and the first loss that does not pass aborts.
 */
export function observeToolTierLoss(bot: Bot, options: {
  readonly continuing?: boolean;
  readonly passes?: (loss: ToolTierLoss) => boolean;
} = {}): {
  signal: AbortSignal;
  loss: () => ToolTierLoss | null;
  losses: () => readonly ToolTierLoss[];
  select: (itemType: number | null) => void;
  close: () => void;
} {
  const controller = new AbortController();
  const initial = new Map(snapshotTools(bot).tools.map((entry) => [entry.class, entry]));
  const relevant = new Set<LossFamily>();
  const losses: ToolTierLoss[] = [];
  let inspectionScheduled = false;
  let closed = false;
  let diedSinceRespawn = false;
  const onDead: BotEvents["entityDead"] = (entity) => { if (entity === bot.entity) diedSinceRespawn = true; };
  const onRespawn = () => { diedSinceRespawn = false; };
  const inspect = () => {
    if (closed || controller.signal.aborted) return;
    const current = new Map(snapshotTools(bot).tools.map((entry) => [entry.class, entry]));
    const index = familyIndexOf(bot);
    for (const kind of relevant) {
      const before = initial.get(kind)!;
      const now = current.get(kind)!;
      if (!before.item) continue;
      // The same item, its durability changed: this is the last entry seen, which a later loss names.
      if (now.item === before.item) { initial.set(kind, now); continue; }
      if (now.item && index.compareRank(rankedItem(now), rankedItem(before), kind) <= 0) continue;
      const position = bot.entity?.position?.floored?.() ?? bot.entity?.position ?? { x: 0, y: 0, z: 0 };
      const remaining = now.item ? `${now.item} remains` : `no ${kind} remains`;
      const cause = lossCause(before, diedSinceRespawn);
      const reason = `[TOOL_TIER_LOST] ${before.item} was lost at ${position.x},${position.y},${position.z}; family: ${kind}; ${remaining}${cause ? `; ${cause}` : ""}.`;
      const loss: ToolTierLoss = { class: kind, before, now, remaining: now.item, cause, reason };
      losses.push(loss);
      initial.set(kind, now);
      if (!options.continuing && !(options.passes?.(loss) ?? false)) {
        controller.abort(reason);
        return;
      }
    }
  };
  const scheduleInspect = () => {
    if (inspectionScheduled) return;
    inspectionScheduled = true;
    queueMicrotask(() => {
      inspectionScheduled = false;
      inspect();
    });
  };
  const select = (itemType: number | null) => {
    if (itemType === null) return;
    // The snapshot's own classifier: an item in two families is watched under the class the snapshot files it in.
    const kind = equipmentClass(familyIndexOf(bot), bot.registry.items[itemType]?.name ?? "");
    if (kind && isLossFamily(kind)) relevant.add(kind);
  };
  bot.inventory.on?.("updateSlot", scheduleInspect);
  bot.on?.("heldItemChanged", scheduleInspect);
  bot.on?.("entityDead", onDead);
  bot.on?.("respawn", onRespawn);
  return {
    signal: controller.signal,
    loss: () => losses[0] ?? null,
    losses: () => losses,
    select,
    close: () => {
      closed = true;
      bot.inventory.off?.("updateSlot", scheduleInspect);
      bot.off?.("heldItemChanged", scheduleInspect);
      bot.off?.("entityDead", onDead);
      bot.off?.("respawn", onRespawn);
    },
  };
}

/**
 * The `passes` of a collection with `on_tool_loss` `stop` (other values: no loss passes): a loss passes while a tool of
 * its class remains and no block of the request needs a tool to harvest (dirt, not stone). A request of a block that
 * needs a tool stops at its first loss, as before.
 */
export function toolLossPasses(bot: Bot, onToolLoss: string, blockNames: Iterable<string>): (loss: ToolTierLoss) => boolean {
  if (onToolLoss !== "stop") return () => false;
  const toolGated = [...blockNames].some((name) => harvestToolsOf(bot, name).length > 0);
  return (loss) => loss.remaining !== null && !toolGated;
}
