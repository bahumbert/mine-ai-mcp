// Static block facts and foods kept for the session, with fresh material activities and finished-step classifications.
import type { Step } from "../actions.ts";
import { BREED_FOOD_MIN, BREED_RANGE } from "#src/actions/breed-animals/contract.js";
import { activityOf, activityTimes, gatheringActivity, type Activity, type ActionTime, type ActivityPhase, type ActivitySpan } from "../activities.ts";
import type { MaterialCount } from "../building/blueprint.ts";
import { PEN_SIZES } from "../building/pen.ts";
import { penBill, carriedParts, type PenBill } from "../building/pen-parts.ts";
import { animalMobs } from "../animals-nearby.ts";
import { breedChoice, openNeeds, penClause, usesOf, type MobDrops } from "../animal-uses.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { FixedGameData } from "../gathering/fixed-game-data.ts";
import { bedNeedFires, type BedSources } from "../caring-finders.ts";
import { bedSources } from "../caring.ts";
import { foodWay, obtainedBy, type FoodWay } from "../gathering/how-to-get.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Shortfall } from "../opportunities.ts";
import type { BlockKind, BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import { homeLand, landOutOfReach, ownPlots } from "../land/plots.ts";
import { homeOutOfReach } from "../skills/light-zone.ts";
import { holds, penForStep } from "../skills/pen-choice.ts";
import { sameCell } from "../skills/pen-note.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { carriedOf, getsAnimalUses, isHungrySituation, type Work } from "./work.ts";

/** What the home and the pen say about the ranch (the agent's memory, read late by a closure: the memory is built after the facts). */
export interface RanchFacts {
  readonly home: HomeRecord | null;
  /** Every pen kept (`memory.pens`: any home and dimension, each fact refuses the ones it cannot use); each fact picks its own with `penForStep`. */
  readonly pens: readonly KnownPen[];
  readonly places: readonly KnownPlace[];
  /** The bot's own name: its plots are the ones it owns (`ownPlots`). */
  readonly self: string;
}

/** The farmed food kept per carried set before the ways are cleared (`waysOf`). */
const FOOD_WAYS_KEPT = 256;

/**
 * A pen of the bot's home that a bring can use holds these grown of a kind: the food they breed with (`breedFood`). `grows` is set
 * when that food is farmed (plan 2026-12-21-ranching-food-and-gates Task 3): the crop it is, and the seed that plants it.
 */
export interface BreedFood {
  readonly animal: string;
  readonly adults: number;
  readonly where: "pen" | "near";
  /** The `animal` of the pen the line names (`in your cow pen`); null for a pen for any kind. A `near` line names the nearest bringable pen (by its box, not `penForStep`) the same way. */
  readonly pen: string | null;
  readonly food: string;
  readonly others: number;
  readonly carried: number;
  readonly grows?: { readonly crop: string; readonly seed: string };
}

/** Whether a bring can lead animals into this pen from the home: ready, in the bot's dimension, built for the home's door, size 5 or more (`lead_animals` refuses 3 and 4). */
function bringsInto(pen: KnownPen, home: HomeRecord, dimension: string): boolean {
  return pen.state === "ready" && sameDimension(pen.dimension, dimension) && sameCell(pen.homeDoor, home.door) && pen.size >= PEN_SIZES.min;
}

/**
 * The kind in sight with the most grown animals that has no pen for it (no pen of its own and no pen for any kind), the name
 * ascending on a tie; null when every kind in sight has one. Only a kind `takes` (a bring can lead it: huntable, with food to
 * follow) counts: a bill for a kind no bring can take would never be paid off.
 */
function lackingKind(pens: readonly KnownPen[], snapshot: BotSnapshot, takes: (name: string) => boolean): string | null {
  const grown = new Map<string, number>();
  for (const mob of animalMobs(snapshot.mobs)) if (takes(mob.name)) grown.set(mob.name, (grown.get(mob.name) ?? 0) + grownOf(mob));
  const lacking = [...grown].filter(([name]) => !pens.some((pen) => pen.animal === name || pen.animal === undefined));
  lacking.sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  return lacking[0]?.[0] ?? null;
}

/** Grown animals of a group in sight: its count less the babies. */
function grownOf(mob: NearbyMob): number {
  return mob.count - (mob.young ?? 0);
}

/** Horizontal distance from a position to a pen's box, 0 inside it (the breed range of a pen's animals). */
function horizontalToBox(at: Position, box: KnownPen["box"]): number {
  const dx = Math.max(box.min.x - at.x, 0, at.x - box.max.x);
  const dz = Math.max(box.min.z - at.z, 0, at.z - box.max.z);
  return Math.hypot(dx, dz);
}

export class GameFacts {
  /** The game's data per block name, as the runtime reports it (null: no such block), read once. */
  private readonly blockKindCache = new Map<string, BlockKind | null>();
  readonly foods = new Set<string>();
  /** What each animal species drops, as read for the session (game data: kept whatever a later read of the species says; a failed read is not kept). */
  private readonly animalDrops = new Map<string, MobDrops>();
  /**
   * Whether the bot may hunt each species in sight, as its last read said (`loaded` over 0: not all of its animals are inside
   * protected areas). A species leaves it when none is in sight at a prompt, so it is read again when it comes into sight anew.
   */
  private readonly huntable = new Map<string, boolean>();
  /** What each species eats, as its last read said (`view_block_drops` `eats`; null: the game has no food tag); kept with the drops, and an answer with none keeps nothing. */
  private readonly eats = new Map<string, readonly string[] | null>();
  /** What makes each species follow when held, as its last read said (`view_block_drops` `tempts`; the pen clause's list); kept like `eats`. */
  private readonly tempts = new Map<string, readonly string[] | null>();
  /** The bed recipe's mob-made ingredients, by bed item (what the brain needs of it, the item and its count, does not change). */
  private readonly beds = new Map<string, BedSources>();
  /** `foodWay` answers by food and the sorted names of the carried items (a new item carried reads again); a failed read is not kept. */
  private readonly foodWays = new Map<string, FoodWay>();

  /** `data`: the recipes and drops no world changes, one for every character of the process (`main.ts`). */
  constructor(private readonly runtime: BotRuntime, private readonly log: (line: string) => void, private readonly ranch: () => RanchFacts = () => ({ home: null, pens: [], places: [], self: "" }), readonly data: FixedGameData = new FixedGameData()) {}

  /**
   * The pen a bring of this kind uses (`penForStep`), left out when that pen is for another kind and does not hold this kind:
   * the kind then has no pen (its clause is `could be penned`, its bill names it). A pen of another dimension is no pen to bring
   * into: `penForStep` leaves it out. When it finds none, a pen made for the kind in another dimension still counts as the kind's
   * pen (no bill; the clause then names it, not bringable): a rare case, a pen left in another world with none here.
   */
  private bringPen(pens: readonly KnownPen[], kind: string, snapshot: BotSnapshot): KnownPen | null {
    const pen = penForStep(pens, { skill: "pen", do: "bring", animal: kind }, { position: snapshot.position, dimension: snapshot.dimension });
    if (pen === null) return pens.find((other) => other.animal === kind || other.animal === undefined) ?? null;
    if (pen.animal === undefined || pen.animal === kind) return pen;
    return holds(pen, kind) ? pen : null;
  }

  /**
   * The pen's clause of each animal in sight (plan 2026-12-20-ranching-sooner Task 3a): `could be penned` with no pen, the
   * count in a pen a bring can use. Only for an own objective or a hungry question's work, and only while the home is in
   * reach: `{}` otherwise, when the pen is being built, or when the read fails. A species follows what its kept `tempts` names
   * (its tempt tag's items; a read with no `tempts` falls back to its kept `eats`, its foods); its huntable answer is read as
   * `animalUses` reads it (at a prompt: species not yet read; at a leg's end `"stop"`: all).
   */
  async penUses(work: Pick<Work, "objective" | "situation">, snapshot: BotSnapshot, at: "prompt" | "stop" = "prompt"): Promise<Readonly<Record<string, string>>> {
    if (!getsAnimalUses(work) || isHungrySituation(work)) return {};
    const ranch = await this.inReach(snapshot);
    if (ranch === null || ranch.home === null) return {};
    const home = ranch.home;
    const species = this.speciesInSight(snapshot, at);
    if (species.length === 0) return {};
    const answered = await this.readSpecies(at === "stop" ? species : species.filter((name) => !this.huntable.has(name)));
    return Object.fromEntries(species.flatMap((name) => {
      const follows = this.tempts.get(name) ?? this.eats.get(name);
      const huntable = this.huntable.get(name) === true && (at === "prompt" || answered.has(name));
      if (!huntable || !follows || follows.length === 0) return [];
      const pen = this.bringPen(ranch.pens, name, snapshot);
      const clause = penClause(name, follows, snapshot.inventory, pen, pen !== null && bringsInto(pen, home, snapshot.dimension));
      return clause === "" ? [] : [[name, clause] as const];
    }));
  }

  /**
   * The pen's bill for what the bot carries (plan 2026-12-20-ranching-sooner Task 3b): `null` while the home is out of reach,
   * and when the block kinds cannot be read (not kept: read again next call). With no pen note, the bill of today. With pens, a
   * bill only when a kind in sight has no pen for it (plan 2026-12-21-several-pens Task 8): `forAnimal` is that kind, the one
   * with the most grown in sight; `null` when every kind in sight has one. Only a kind a bring can take counts (huntable, with
   * food to follow, from the kept reads: `penUses` reads them first at the prompt and at a leg's end).
   */
  async penBillFor(snapshot: BotSnapshot): Promise<PenBill | null> {
    const ranch = await this.inReach(snapshot);
    if (ranch === null) return null;
    const takes = (name: string): boolean => this.huntable.get(name) === true && (this.tempts.get(name) ?? this.eats.get(name) ?? []).length > 0;
    const forAnimal = ranch.pens.length === 0 ? undefined : lackingKind(ranch.pens, snapshot, takes);
    if (forAnimal === null) return null;
    try {
      const bill = penBill(await carriedParts((names) => this.kindsOf(names).then(Object.fromEntries), snapshot.inventory));
      return forAnimal === undefined ? bill : { ...bill, forAnimal };
    } catch {
      return null;
    }
  }

  /**
   * The food each kind breeds with, for the work prompt's breed line (Task 3b): `[]` unless a pen a bring can use stands within
   * reach. Candidates: a kind the pen holds 2 or more grown of (`where` "pen"); a kind in sight, not in the census, with 2 or more
   * grown while the bot stands within `BREED_RANGE` of the pen's box (`where` "near", left out when the bot carries `BREED_FOOD_MIN`
   * of its food). A `near` kind whose animals in sight carry the `breedable` fact is left to the breed line; a `pen` kind keeps its
   * line (spec 2026-12-21-ranching-r3-fixes D1). A kind with no food list
   * (or none kept, read when not kept) is left out. Most grown first, then by name; at most 2. Its read keeps no huntable answer
   * (`penUses` and `animalUses` read that themselves).
   */
  async breedFood(snapshot: BotSnapshot): Promise<readonly BreedFood[]> {
    const ranch = await this.inReach(snapshot);
    if (ranch === null || ranch.home === null) return [];
    const home = ranch.home;
    const bringable = ranch.pens.filter((pen) => bringsInto(pen, home, snapshot.dimension));
    if (bringable.length === 0) return [];
    const at = { position: snapshot.position, dimension: snapshot.dimension };
    const sight = new Map(animalMobs(snapshot.mobs).map((mob) => [mob.name, mob] as const));
    const nearest = bringable.reduce((a, b) => (horizontalToBox(snapshot.position, b.box) < horizontalToBox(snapshot.position, a.box) ? b : a));
    const nearPen = horizontalToBox(snapshot.position, nearest.box) <= BREED_RANGE;
    // A kind of a bringable pen's census gives a `pen` line only in the pen its breed pick names (the same kind in two pens: one line).
    const penned = bringable.flatMap((pen) => (pen.census?.animals ?? [])
      .filter((kind) => kind.adults >= 2 && penForStep(ranch.pens, { skill: "breed", animal: kind.name, in: "pen" }, at) === pen)
      .map((kind) => ({ name: kind.name, adults: kind.adults, where: "pen" as const, pen: pen.animal ?? null })));
    const censusNames = new Set(bringable.flatMap((pen) => pen.census?.animals.map((kind) => kind.name) ?? []));
    const near = nearPen
      ? [...sight.values()].filter((mob) => !censusNames.has(mob.name) && grownOf(mob) >= 2).map((mob) => ({ name: mob.name, adults: grownOf(mob), where: "near" as const, pen: nearest.animal ?? null }))
      : [];
    const candidates = [...penned, ...near].filter((kind) => kind.where === "pen" || sight.get(kind.name)?.breedable === undefined);
    await this.readSpecies(candidates.map((kind) => kind.name).filter((name) => !this.eats.has(name)), false);
    const fed: BreedFood[] = [];
    for (const kind of candidates) {
      const eats = this.eats.get(kind.name);
      if (eats === undefined || eats === null || eats.length === 0) continue;
      const choice = breedChoice(eats, snapshot.inventory, await this.waysOf(eats, snapshot.inventory));
      if (choice === null) continue;
      // A near kind with the feed a pair already carried gets no line: its near form would say `get_items`, for food the bot has.
      if (kind.where === "near" && choice.carried >= BREED_FOOD_MIN) continue;
      fed.push({ animal: kind.name, adults: kind.adults, where: kind.where, pen: kind.pen, ...choice });
    }
    return fed.sort((a, b) => b.adults - a.adults || (a.animal < b.animal ? -1 : 1)).slice(0, 2);
  }

  /**
   * The way of each of these foods (`foodWay`), read once per food and carried set (plan 2026-12-21-ranching-food-and-gates Task 3):
   * a read that throws keeps nothing and its food reads as fetched (the breed line of today). The kept ways are cleared past
   * `FOOD_WAYS_KEPT` entries.
   */
  private async waysOf(foods: readonly string[], inventory: BotSnapshot["inventory"]): Promise<ReadonlyMap<string, FoodWay>> {
    const carriedNames = inventory.map((stack) => stack.name).sort().join(",");
    const ways = new Map<string, FoodWay>();
    for (const food of foods) {
      const key = `${food}|${carriedNames}`;
      const kept = this.foodWays.get(key);
      if (kept !== undefined) {
        ways.set(food, kept);
        continue;
      }
      const read = await foodWay(this.runtime, food).catch((): null => null);
      if (read === null) {
        ways.set(food, { way: "fetch" });
        continue;
      }
      this.foodWays.set(key, read);
      if (this.foodWays.size > FOOD_WAYS_KEPT) this.foodWays.clear();
      ways.set(food, read);
    }
    return ways;
  }

  /**
   * The home and the pen when the bot stands within reach of the home (its land's reach, `landOutOfReach`, when the home has
   * a land plot; else `homeOutOfReach`) and owns a house; else null.
   */
  private async inReach(snapshot: BotSnapshot): Promise<RanchFacts | null> {
    const ranch = this.ranch();
    if (ownHousesOf(ranch.places, ranch.home).length === 0) return null;
    const inHomeWorld = ranch.home !== null && sameDimension(ranch.home.dimension, snapshot.dimension);
    const land = !inHomeWorld ? [] : homeLand(ownPlots(await this.runtime.protectedRegions(), ranch.self, ranch.home.dimension), ranch.home.door);
    const away = land.length === 0 ? homeOutOfReach(ranch.home, snapshot, "") : landOutOfReach(land, snapshot, "");
    return away === null ? ranch : null;
  }

  /** The species of the animals in sight; at a prompt, the species out of sight are forgotten (their huntable answer is read again when they come back). */
  private speciesInSight(snapshot: BotSnapshot, at: "prompt" | "stop"): string[] {
    const species = [...new Set(animalMobs(snapshot.mobs).map((mob) => mob.name))];
    if (at === "prompt") for (const name of this.huntable.keys()) if (!species.includes(name)) this.huntable.delete(name);
    return species;
  }

  /** Whether some animal group near carries the runtime's `breedable` fact: the agent's `canBreed`, the breed skill line (plan 2026-12-14-animal-breeding Task 10). */
  breedableNear(status: Pick<BotSnapshot, "mobs">): boolean {
    return status.mobs.some((mob) => mob.breedable !== undefined);
  }

  /**
   * The kind of work a finished step was, from game facts the runtime gives (block tags, hostile species, foods),
   * learnt once per name. Null for errands, or when the facts cannot be read (the step still happened).
   */
  async activityOf(step: Step, actions: readonly ActionTime[], before: BotSnapshot, started: number, ended: number, phases: readonly ActivityPhase[], after?: BotSnapshot | null): Promise<{ readonly activity: Activity | null; readonly spans: readonly ActivitySpan[]; readonly carried: string | null; readonly position: Position | null; readonly room: Pick<BotSnapshot, "inventory" | "foods"> | null }> {
    try {
      after ??= await this.runtime.status();
      for (const food of [...before.foods, ...after.foods]) this.foods.add(food.name);
      const hostile = new Set([...before.mobs, ...after.mobs].filter((mob) => mob.hostile).map((mob) => mob.name));
      const blocks = actions.flatMap((action) => action.tool === "collect_block" && typeof action.input.block_name === "string" ? [action.input.block_name] : []);
      if (step.skill === "collect_block") blocks.push(step.block);
      const facts = { tags: await this.tagsOf(blocks), hostile, foods: this.foods };
      const carried = carriedOf(after);
      return { activity: activityOf(step, actions, facts), spans: activityTimes(step, actions, facts, started, ended, phases), carried, position: after.position, room: { inventory: after.inventory, foods: after.foods } };
    } catch (error) {
      this.log(`could not tell what kind of work that was: ${String(error)}`);
      return { activity: null, spans: [], carried: null, position: null, room: null };
    }
  }

  /** The game's block tags of these blocks, asked of the runtime once per name. */
  async tagsOf(blocks: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>> {
    const kinds = await this.kindsOf(blocks);
    return Object.fromEntries(blocks.map((block) => [block, kinds.get(block)?.tags ?? []]));
  }

  /** The game's data for these names (an item that is no block has none), asking the runtime only for names not yet known. */
  async kindsOf(names: readonly string[]): Promise<ReadonlyMap<string, BlockKind | null>> {
    const unknown = [...new Set(names)].filter((name) => !this.blockKindCache.has(name));
    if (unknown.length > 0) {
      const kinds = await this.runtime.blockKinds(unknown);
      for (const name of unknown) this.blockKindCache.set(name, kinds[name] ?? null);
    }
    return this.blockKindCache;
  }

  /**
   * What each animal in sight gives that the bot lacks (spec 2026-12-16-l6-explore-enough D6), by animal, for the work prompt's
   * animals line: `{}` for an order or a situation (`getsAnimalUses`), with no need, no animal, or a read that fails (the line
   * is then today's, and the read is made again next time). The drops of a species are read once for the session; whether
   * its animals may be hunted (`loaded` 0: all inside protected areas: no use) is read when the species comes into sight
   * anew, and at a leg's end (`at` "stop": before an explore is stopped for it) for every species of the snapshot, in one
   * read. A leg-end call forgets no species and answers only for those it just read.
   */
  async animalUses(work: Pick<Work, "objective" | "situation">, snapshot: BotSnapshot, foodReserve?: number, at: "prompt" | "stop" = "prompt"): Promise<Readonly<Record<string, string>>> {
    if (!getsAnimalUses(work)) return {};
    const species = this.speciesInSight(snapshot, at);
    if (species.length === 0) return {};
    const bed = bedNeedFires(snapshot) ? await this.bedOf(snapshot) : null;
    const needs = openNeeds(snapshot, bed, foodReserve, isHungrySituation(work));
    if (needs.food === null && needs.items.length === 0) return {};
    const asked = at === "stop" ? species : species.filter((name) => !this.huntable.has(name));
    const answered = await this.readSpecies(asked);
    return Object.fromEntries(species.flatMap((name) => {
      const drops = this.animalDrops.get(name);
      const uses = drops === undefined || this.huntable.get(name) !== true || (at === "stop" && !answered.has(name)) ? "" : usesOf(drops, needs);
      return uses === "" ? [] : [[name, uses] as const];
    }));
  }

  /**
   * One runtime read of these species: keeps their drops and foods, and whether they may be hunted when `keepHuntable` (the
   * prompt's and the leg-end's reads; `breedFood` keeps no huntable answer, so a later prompt reads it when the species is in
   * sight). The names it got an answer for (a failed read gets none, and keeps nothing).
   */
  private async readSpecies(species: readonly string[], keepHuntable = true): Promise<ReadonlySet<string>> {
    const answered = new Set<string>();
    if (species.length === 0) return answered;
    const answers = await this.runtime.mobWhereabouts(species).catch((): Readonly<Record<string, MobWhereabouts>> => ({}));
    for (const [name, answer] of Object.entries(answers)) {
      if (answer.drops === undefined) continue;
      if (answer.eats !== undefined) this.eats.set(name, answer.eats);
      if (answer.tempts !== undefined) this.tempts.set(name, answer.tempts);
      this.animalDrops.set(name, answer.drops);
      if (keepHuntable) this.huntable.set(name, (answer.loaded ?? 0) > 0);
      answered.add(name);
    }
    return answered;
  }

  /** The bed's recipe and its mob-made ingredients, read once per bed item (a failed read is not kept: null, read again next time). */
  private async bedOf(snapshot: BotSnapshot): Promise<BedSources | null> {
    const item = snapshot.bedItem;
    const kept = item ? this.beds.get(item) : undefined;
    if (kept !== undefined) return kept;
    const bed = await bedSources(this.runtime, snapshot).catch(() => null);
    if (bed !== null) this.beds.set(bed.item, bed);
    return bed;
  }

  /** Fresh work for each material, derived once per name in this call; items no work gets are left out. */
  async withActivities(items: readonly MaterialCount[]): Promise<Shortfall[]> {
    const itemActivities = new Map<string, Activity | null>();
    const missing: Shortfall[] = [];
    for (const { item, count } of items) {
      let activity = itemActivities.get(item);
      if (activity === undefined) {
        const how = await obtainedBy(this.runtime, item);
        activity = how.way === "gather"
          ? gatheringActivity(how.block, { tags: await this.tagsOf([how.block]), hostile: new Set(), foods: this.foods })
          : how.way === "craft" || how.way === "smelt" ? "crafting" : how.way === "farm" ? "farming" : how.way === "hunt" ? "hunting" : null;
        itemActivities.set(item, activity);
      }
      if (activity !== null) missing.push({ item, count, activity });
    }
    return missing;
  }
}
