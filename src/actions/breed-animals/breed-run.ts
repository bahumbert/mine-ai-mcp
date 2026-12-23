/** The state of one `breed_animals` call and the rest map it writes: the types the feed and the young steps share (split out of `breed-animals.ts`). */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { NavigationRuntime } from "../../navigation/index.js";
import type { BreedCandidate } from "./breed-pair.js";
import { BREED_LOVE_TICKS, type BreedAnimalsRequest, type BreedPosition } from "./contract.js";

/** Per bot: the world tick each fed parent rests until, by `restKeyOf`. Lost on restart; kept across a death. */
const restMaps = new WeakMap<Bot, Map<string, number>>();

/** The parents this bot has bred and the world tick each rests until (the rest map the pair pick and `view_status` read). */
export function breedRestOf(bot: Bot): ReadonlyMap<string, number> {
  return restMapOf(bot);
}

export function restMapOf(bot: Bot): Map<string, number> {
  let rest = restMaps.get(bot);
  if (rest === undefined) restMaps.set(bot, (rest = new Map()));
  return rest;
}

/** Mark the animal `key` resting until the world tick `until`; a longer rest already marked stays (a mark never shortens one). */
export function restAtLeast(bot: Bot, key: string, until: number): void {
  const rest = restMapOf(bot);
  rest.set(key, Math.max(rest.get(key) ?? until, until));
}

/** Entity status of the hearts the server sends a fed animal. */
const HEARTS_STATUS = 18;

/** Record the world age of each heart status the server sends; disposing removes the listener. */
export function watchHearts(bot: Bot): HeartsWatch {
  const ages = new Map<number, number | null>();
  const onStatus = (packet: { entityId: number; entityStatus: number }) => {
    if (packet.entityStatus === HEARTS_STATUS && !ages.has(packet.entityId)) ages.set(packet.entityId, bot.time?.age ?? null);
  };
  bot._client.on("entity_status", onStatus);
  return { ages, [Symbol.dispose]: () => void bot._client.off("entity_status", onStatus) };
}

/** A call that ends without a young: each parent it fed with hearts rests as an animal in love, until its hearts + the love span. */
export function markFedInLove(run: Run): void {
  for (const { id, key } of run.tally.fedAnimals) {
    const age = run.hearts.ages.get(id);
    if (age !== null && age !== undefined) restAtLeast(run.bot, key, age + BREED_LOVE_TICKS);
  }
}

/** The rest map's key of an animal: its uuid (an entity id when the server sent none: ids are unique for a session). */
export const restKeyOf = (entity: Entity): string => entity.uuid ?? `entity:${entity.id}`;

export const positionOf = (entity: Entity): BreedPosition => ({ x: entity.position.x, y: entity.position.y, z: entity.position.z });

export const distanceBetween = (a: BreedPosition, b: BreedPosition): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** What a call has done so far: the receipt it returns on every exit. */
export interface Tally {
  fed: number;
  foodUnconfirmed: number;
  parents: BreedPosition[];
  /** The fed parents' entity ids and rest-map keys, in feed order. */
  fedAnimals: { readonly id: number; readonly key: string }[];
  /** World age of the first parent's hearts: the second feed and the young wait count 600 ticks from it. */
  firstHeartsAge: number | null;
  young: { readonly entityId: number; readonly position: BreedPosition } | null;
  adultsNear: number;
  youngNear: number;
}

/** The hearts the server sent since each id was fed, with the world age they came at. */
export interface HeartsWatch extends Disposable {
  readonly ages: Map<number, number | null>;
}

/** The call's fixed inputs. */
export interface Run {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: BreedAnimalsRequest;
  readonly signal: AbortSignal | undefined;
  readonly tally: Tally;
  readonly hearts: HeartsWatch;
  readonly food: string;
  /** The entities loaded when the first feed is sent (filled then): a young among them is never this pair's. */
  readonly baseline: Set<number>;
  /** The pair picked, read again before each feed when the call has `within`. */
  readonly pair: readonly [BreedCandidate, BreedCandidate];
  /** The dimension the call started in: a `within` box is read in it only. */
  readonly dimension: string;
  /** The hotbar slot selected when the call started: the hand goes back to it when it holds no food. */
  readonly startSlot: number;
}

/** The end of a call that stops before the young: the error, whatever the receipt holds. */
export interface Stop {
  readonly error: string;
}

export function newTally(): Tally {
  return { fed: 0, foodUnconfirmed: 0, parents: [], fedAnimals: [], firstHeartsAge: null, young: null, adultsNear: 0, youngNear: 0 };
}
