/**
 * The server's answer to an item used on an animal (`use_entity`, mouse 0, main hand), as the 1.21.4 server gave it (contract
 * check `animal-shear-milk`, Mine Labs 2026-12-14: 3 runs at each of 20 and 10 tps, and 3 more of each for the regrowth scene;
 * facts `animal-shear-and-milk.md` "Shearing and milking (G8)"). In the tick after the packet, in this order: shears on a grown white
 * sheep spawn 1 to 3 separate `white_wool` drops of 1 each (the fake spawns 2, a value seen 5 times in 12), then the sheep's
 * wool byte becomes 16 and the shears' slot holds one more damage; the same sheep shorn again, a young sheep and a young cow
 * give nothing; an empty bucket on a grown cow takes one bucket off the stack and a `milk_bucket` takes a free slot (the held
 * slot itself for the last bucket of the stack), no drop, and the cow gives again at once.
 * The answer reads the server's state when it runs, never a copy made at the packet: the held slot is the one selected when
 * the packet was sent, its stack is read at the answer.
 * Not measured, so the fake's convention or an extrapolation: the reach (the server's reach for any entity, measured for a
 * boat: `boat-mount-refused`), which free slot the milk takes (hotbar first, as `fake-inventory-replace.ts`), a drop's spot (a
 * block above the animal: vanilla's `Sheep.shear`, not measured), the colours other than white, the off hand, a creative bot.
 * Not modelled, refused by `activateEntity` before the packet is sent (and ignored by the server): shears at their last point of
 * wear (the game breaks them), a stack of buckets with no free slot (the game drops the milk). The regrowth of wool is
 * random and never faked: a test calls `regrow`.
 */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { observeMobAge } from "../../world/mob-age.js";
import { inEntityReach } from "./fake-bot-entity-reach.js";
import type { ServerEntities } from "./fake-bot-entities.js";
import type { FakeBot } from "./fake-bot.js";
import { type FakeInventory, itemOf } from "./fake-inventory.js";
import { firstFreeSlot, replaceOneOfStack } from "./fake-inventory-replace.js";
import { itemWithCount } from "./item-variants.js";
import type { FakeServer } from "./fake-server.js";

const MAIN_HAND = 0;
/** Vanilla drops a shorn sheep's wool a block above it (`Sheep.shear`: `spawnAtLocation(item, 1)`); the check measured only "within 3 blocks". */
const DROP_HEIGHT = 1;

/** One thing an item does to an animal of a kind. */
export interface AnimalUse {
  /** The held item's name. */
  readonly item: string;
  /** Drops that many separate stacks of 1 beside the animal. */
  readonly gives?: { readonly item: string; readonly count: number };
  /** The held item (one of the stack) becomes this item. */
  readonly swapsTo?: string;
  /** The animal's metadata key takes this value; while it holds it, the use gives nothing more. */
  readonly metadata?: { readonly key: string; readonly value: unknown };
}

/** The uses by animal kind. */
export type AnimalUses = Readonly<Record<string, readonly AnimalUse[]>>;

export interface AnimalUseOptions {
  /** Test data, labelled so (production code never reads it): the uses instead of the measured shears on a sheep and bucket on a cow. */
  readonly uses?: AnimalUses;
}

/** What `animal-shear-milk` measured: shears on a sheep (the fake gives 2 wool drops: 1 to 3 were seen), a bucket on a cow. */
const MEASURED_USES: AnimalUses = {
  sheep: [{ item: "shears", gives: { item: "white_wool", count: 2 }, metadata: { key: "wool", value: 16 } }],
  cow: [{ item: "bucket", swapsTo: "milk_bucket" }],
};

export interface AnimalUseParts {
  readonly bot: FakeBot;
  readonly server: FakeServer;
  readonly inventory: FakeInventory;
  readonly spawn: ServerEntities["spawn"];
}

export interface FakeAnimalUse {
  /** The animal grows what a use took back: its metadata is as before the use, so the same use gives again. */
  regrow(animal: Entity): void;
}

/** What the answers share: the fake's parts, the uses, and the metadata each animal had before a use changed it. */
interface AnimalUseContext extends AnimalUseParts {
  readonly uses: AnimalUses;
  readonly before: WeakMap<Entity, Map<string, unknown>>;
}

/** The index of `key` in the metadata of `animal`'s kind. */
function metadataIndex(bot: Bot, animal: Entity, key: string): number {
  const index = bot.registry.entitiesByName[animal.name!]?.metadataKeys?.indexOf(key) ?? -1;
  if (index < 0) throw new Error(`${animal.name} has no metadata ${key} in ${bot.registry.version.minecraftVersion}`);
  return index;
}

/** The use `held` has on `animal` when the server would answer it: a grown animal within reach, an item with a use on its kind, an effect not already on the animal. */
function answeredUse(context: AnimalUseContext, animal: Entity | undefined, held: Item | null | undefined): AnimalUse | undefined {
  if (animal === undefined || held == null || observeMobAge(context.bot, animal) !== "adult" || !inEntityReach(context.bot, context.server, animal)) return undefined;
  const use = context.uses[animal.name ?? ""]?.find((candidate) => candidate.item === held.name);
  if (use?.metadata === undefined) return use;
  return animal.metadata[metadataIndex(context.bot, animal, use.metadata.key)] === use.metadata.value ? undefined : use;
}

/** Why the fake does not model this use, or null: what the game does there was never measured (`code-changes.md`: a fake answers only what was measured). */
function notModelled(held: Item, use: AnimalUse, inventory: FakeInventory): string | null {
  if (held.maxDurability != null && held.durabilityUsed + 1 >= held.maxDurability) return `${held.name} would break on this use`;
  if (use.swapsTo !== undefined && held.count > 1 && firstFreeSlot(inventory) === null) return `${use.swapsTo} would find no free slot`;
  return null;
}

/** The held stack worn by one point, its other components kept. */
function wear(bot: Bot, inventory: FakeInventory, held: Item): void {
  const worn = itemWithCount(bot.registry, held, held.count);
  worn.durabilityUsed = held.durabilityUsed + 1;
  inventory.updateSlot(held.slot, worn);
}

/** The server handles the use of the item in `slot` on animal `target`: the drops, then the animal's metadata, then the slots, all as the world is now. */
function answerUse(context: AnimalUseContext, target: number, slot: number): void {
  const { bot, inventory } = context;
  const animal = bot.entities[target];
  const held = inventory.slots[slot];
  const use = answeredUse(context, animal, held);
  if (animal === undefined || held == null || use === undefined || notModelled(held, use, inventory) !== null) return;
  for (let drop = 0; drop < (use.gives?.count ?? 0); drop++) {
    context.spawn({ name: "item", position: animal.position.offset(0, DROP_HEIGHT, 0), item: { name: use.gives!.item, count: 1 } });
  }
  if (use.metadata !== undefined) {
    const index = metadataIndex(bot, animal, use.metadata.key);
    context.before.set(animal, (context.before.get(animal) ?? new Map()).set(use.metadata.key, animal.metadata[index]));
    Reflect.set(animal.metadata, index, use.metadata.value);
    bot.emit("entityUpdate", animal);
  }
  if (held.maxDurability != null) wear(bot, inventory, held);
  if (use.swapsTo !== undefined) replaceOneOfStack(bot, inventory, held, itemOf(bot.registry, use.swapsTo, 1));
}

/**
 * Give `bot` `activateEntity` (Mineflayer `inventory.js:284-294`: the look, then the main-hand `use_entity`) and the server's answer
 * to it. A use the fake does not model throws from `activateEntity` after the look, before any packet. A young animal is one a
 * spec marked `baby: true` (the fake reads no nbt: `FakeEntities.fill`).
 */
export function installAnimalUseAnswers(parts: AnimalUseParts, options: AnimalUseOptions = {}): FakeAnimalUse {
  const { bot, server, inventory } = parts;
  const context: AnimalUseContext = { ...parts, uses: options.uses ?? MEASURED_USES, before: new WeakMap() };
  bot.activateEntity = async (entity) => {
    await bot.lookAt(entity.position.offset(0, 1, 0), false);
    const use = answeredUse(context, entity, bot.heldItem);
    const reason = use === undefined ? null : notModelled(bot.heldItem!, use, inventory);
    if (reason !== null) throw new Error(`${reason}: not modelled, unmeasured (measure it with a contract check first)`);
    bot._client.write("use_entity", { target: entity.id, mouse: 0, sneaking: false, hand: MAIN_HAND, location: new Vec3(0, 0, 0) });
  };
  server.onPacket("use_entity", (data) => {
    const { target, mouse, hand } = data as { target: number; mouse: number; hand: number };
    if (mouse !== 0 || hand !== MAIN_HAND) return;
    const slot = inventory.hotbarStart + inventory.quickBarSlot; // the hand's slot as the packet found it, whatever the client selects before the answer
    server.answer(() => answerUse(context, target, slot));
  });
  return {
    regrow(animal) {
      for (const [key, value] of context.before.get(animal) ?? []) Reflect.set(animal.metadata, metadataIndex(bot, animal, key), value);
      if (context.before.delete(animal)) bot.emit("entityUpdate", animal);
    },
  };
}
