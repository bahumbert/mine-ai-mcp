/**
 * The server's answer to food held out for an animal, and the young that two fed animals make (contract checks `animal-feed-love`,
 * `animal-breed-young`, `animal-rest-refuses`, `animal-young-loot`; facts `animals-breeding.md`, Mine Labs 2026-12-14, 1.21.4).
 * Measured: a grown animal fed its food gives hearts (entity status 18) and spends one of the food within 19 ticks of the packet (12 of 12);
 * a re-feed after about 660 ticks is accepted (12 of 12); two in love of one name 2 or 8 blocks apart give one young 141 to 213 ticks after
 * the first took food (30 of 30); a feed within 39 ticks of the birth is refused (6 of 6); a young animal gives no drop when killed (18 of 18),
 * a grown one gives its loot (beef 6 of 6, mutton and white_wool 6 of 6, chicken 6 of 6).
 * Unverified, so conventions here: the love span of 600 ticks (a feed inside it is refused; only the re-feed bound of about 660 is measured);
 * the parents' rest of 6000 ticks (facts: unverified); a young is not fed (no measurement for any kind); the pair range of 8 (the largest
 * measured; 9 is not measured); the young 177 ticks after the first feed (the midpoint of the measured 141 to 213); the young placed where the
 * first animal stands at its birth; the food taken and the hearts sent on the tick after the packet (one tick, not measured); the loot counts
 * (one of each drop; leather and feather are left out); the birth hearts (entity status 18) sent on the first parent at the young's spawn tick
 * (which parent the game sends them on: unverified; the contract checks need one of them).
 * A test sets `youngAfterTicks` to vary the birth; the game has no such knob.
 */
import type { Entity } from "prismarine-entity";
import { isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { observeMobAge } from "../../world/mob-age.js";
import type { ServerEntities } from "./fake-bot-entities.js";
import { inEntityReach } from "./fake-bot-entity-reach.js";
import type { FakeBot } from "./fake-bot.js";
import { onServerTick } from "./fake-bot-server-ticks.js";
import type { FakeInventory } from "./fake-inventory.js";
import { itemWithCount } from "./item-variants.js";
import type { FakeServer } from "./fake-server.js";

const MAIN_HAND = 0;
/** Entity status of the hearts the server sends a fed animal (`entity_status` 18). */
const HEARTS_STATUS = 18;
/** Ticks an animal stays in love after a feed (unverified: the measured bound is the re-feed at about 660). */
const LOVE_TICKS = 600;
/** The largest distance (blocks) of two in-love animals of one name that make a young (measured 2 and 8). */
const PAIR_RANGE = 8;
/** Ticks from the first feed to the young: the midpoint of the measured 141 to 213. */
const YOUNG_AFTER_TICKS = 177;
/** Ticks the parents rest from the birth: a feed in that span is refused (unverified: facts `animals-breeding.md`, Rest). */
const BREED_REST_TICKS = 6_000;

export interface AnimalAnswerOptions {
  /** Test data, labelled so (production code never reads it): the foods by animal name, instead of the game's `<animal>_food` item tag. */
  readonly foods?: Readonly<Record<string, readonly string[]>>;
  /** Fault injection, labelled so (the game has no such knob): ticks from the first feed to the young, or null for no young at all. */
  readonly youngAfterTicks?: number | null;
}

export interface AnimalAnswerParts {
  readonly bot: FakeBot;
  readonly server: FakeServer;
  readonly inventory: FakeInventory;
  readonly spawn: ServerEntities["spawn"];
}

/** What the server keeps for one animal: the tick its love started and ends, and the tick its rest ends. */
interface AnimalState {
  loveFrom: number;
  loveUntil: number;
  restUntil: number;
}

/** A young the pair will make, due at a tick, placed where the first parent stands at that tick. */
interface Birth {
  readonly name: string;
  readonly first: Entity;
  readonly due: number;
  readonly parents: readonly [Entity, Entity];
}

/**
 * A grown animal's loot when its spec gives none: the kinds the measured kills gave (6 of 6 for beef, mutton, white_wool and chicken),
 * one of each. The counts are not measured; leather and feather (4 of 6, 5 of 6) are left out.
 */
const GROWN_LOOT: Readonly<Record<string, readonly string[]>> = { cow: ["beef"], sheep: ["mutton", "white_wool"], chicken: ["chicken"] };

/** Whether `item` is the food of an animal kind: the test's list, else the game's tag (`isFoodOf`). */
function foodOf(bot: FakeBot, options: AnimalAnswerOptions, name: string, item: string): boolean {
  const listed = options.foods?.[name];
  if (listed !== undefined) return listed.includes(item);
  return isFoodOf(name, item, Object.keys(bot.registry.itemsByName), tagsOfItemFor(bot));
}

/**
 * The drops a spawned animal carries when the server kills it: a young gives none (measured 18 of 18); a grown one keeps its spec's
 * drops, else gets its measured loot. Set at the spawn (`fake-bot.ts` wraps the spawn), so no listener sits on the bot.
 */
export function animalDrops(bot: FakeBot, entity: Entity): void {
  if (bot.registry.entitiesByName[entity.name ?? ""]?.type !== "animal") return;
  if (observeMobAge(bot, entity) === "baby") Reflect.set(entity, "drops", []);
  else if (Reflect.get(entity, "drops") === undefined) Reflect.set(entity, "drops", (GROWN_LOOT[entity.name!] ?? []).map((name) => ({ name, count: 1 })));
}

/** The server's spawn with the drops of each animal: the fixtures already on the bot get them now, every spawned one (a summoned one too) on its spawn. */
export function withAnimalDrops(bot: FakeBot, spawn: ServerEntities["spawn"]): ServerEntities["spawn"] {
  for (const fixture of Object.values(bot.entities)) animalDrops(bot, fixture); // the fixtures are spawned before the wrap: the same drops as a summoned one
  return (spec) => {
    const spawned = spawn(spec);
    animalDrops(bot, spawned);
    return spawned;
  };
}

/** What the fake's animal answers keep, for the tests to read: the love an animal has left (0 for one never fed, or one whose love ended). */
export interface AnimalAnswers {
  loveTicksLeft(animal: Entity): number;
}

/** Give the animals of the fake the answers to food held out for them: hearts and a spent food, love, the young of a pair, the rest after a birth. */
export function installAnimalAnswers(parts: AnimalAnswerParts, options: AnimalAnswerOptions = {}): AnimalAnswers {
  const { bot, server, inventory, spawn } = parts;
  const youngAfter = options.youngAfterTicks === undefined ? YOUNG_AFTER_TICKS : options.youngAfterTicks;
  const states = new Map<Entity, AnimalState>();
  let births: Birth[] = [];

  /** The state of an animal, created on first use: not in love, not resting. */
  const stateOf = (animal: Entity): AnimalState => {
    let state = states.get(animal);
    if (state === undefined) {
      state = { loveFrom: 0, loveUntil: 0, restUntil: 0 };
      states.set(animal, state);
    }
    return state;
  };

  /** A feed is answered for a grown animal in reach that is not in love or resting, with the food of its kind. */
  const feedable = (animal: Entity, item: string): boolean => {
    if (bot.registry.entitiesByName[animal.name ?? ""]?.type !== "animal") return false;
    if (observeMobAge(bot, animal) !== "adult" || !inEntityReach(bot, server, animal)) return false;
    if (!foodOf(bot, options, animal.name!, item)) return false;
    const state = stateOf(animal);
    return state.loveUntil <= server.gameTime && state.restUntil <= server.gameTime;
  };

  /** The other in-love animal of the same name within the pair range, not already paired. */
  const partnerOf = (animal: Entity): Entity | undefined => {
    const now = server.gameTime;
    return Object.values(bot.entities).find((other) => other !== animal && other.name === animal.name && other.isValid !== false
      && stateOf(other).loveUntil > now && !births.some((birth) => birth.parents.includes(other))
      && other.position.distanceTo(animal.position) <= PAIR_RANGE);
  };

  /** The server handles a feed: one food spent, hearts sent, love started, and a pair set to have a young. */
  const answerFeed = (target: number, slot: number): void => {
    const animal = bot.entities[target];
    const held = inventory.slots[slot];
    if (animal === undefined || held == null || !feedable(animal, held.name)) return;
    const state = stateOf(animal);
    const now = server.gameTime;
    inventory.updateSlot(slot, held.count > 1 ? itemWithCount(bot.registry, held, held.count - 1) : (null as never)); // an empty slot is null at runtime, as fake-bot-held-use.ts:87 has it
    state.loveFrom = now;
    state.loveUntil = now + LOVE_TICKS;
    bot._client.emit("entity_status", { entityId: animal.id, entityStatus: HEARTS_STATUS });
    const partner = partnerOf(animal);
    if (partner === undefined || youngAfter === null) return;
    const first = stateOf(partner).loveFrom <= state.loveFrom ? partner : animal;
    births = [...births, { name: animal.name!, first, due: stateOf(first).loveFrom + youngAfter, parents: [animal, partner] }];
  };

  /** The tick a pair's young is due: it appears where the first parent stands then, and both parents rest. */
  onServerTick(server, () => {
    const now = server.gameTime;
    births = births.filter((birth) => {
      if (birth.parents.some((parent) => parent.isValid === false)) return false;
      if (now < birth.due) return true;
      // The hearts first, then the young's spawn: `animal-breed-young`'s `ownedNewborns` reads the young only after the parent's status
      // (the order of the game is unverified here; the check's measured pass is the proof of its own order).
      bot._client.emit("entity_status", { entityId: birth.first.id, entityStatus: HEARTS_STATUS });
      spawn({ name: birth.name, position: birth.first.position.clone(), baby: true });
      for (const parent of birth.parents) {
        const state = stateOf(parent);
        state.loveUntil = 0;
        state.restUntil = now + BREED_REST_TICKS;
      }
      return false;
    });
  });

  server.onPacket("use_entity", (data) => {
    const { target, mouse, hand } = data as { target: number; mouse: number; hand: number };
    if (mouse !== 0 || hand !== MAIN_HAND) return;
    const slot = inventory.hotbarStart + inventory.quickBarSlot; // the hand's slot as the packet found it
    server.answer(() => answerFeed(target, slot));
  });

  return {
    loveTicksLeft: (animal) => Math.max(0, (states.get(animal)?.loveUntil ?? 0) - server.gameTime),
  };
}
