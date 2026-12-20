// Static block facts and foods kept for the session, with fresh material activities and finished-step classifications.
import type { Step } from "../actions.ts";
import { activityOf, activityTimes, gatheringActivity, type Activity, type ActionTime, type ActivityPhase, type ActivitySpan } from "../activities.ts";
import type { MaterialCount } from "../building/blueprint.ts";
import { PEN_SIZES } from "../building/pen.ts";
import { animalMobs } from "../animals-nearby.ts";
import { openNeeds, penClause, usesOf, type MobDrops } from "../animal-uses.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { bedNeedFires, type BedSources } from "../caring-finders.ts";
import { bedSources } from "../caring.ts";
import { obtainedBy } from "../gathering/how-to-get.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Shortfall } from "../opportunities.ts";
import type { BlockKind, BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { homeOutOfReach } from "../skills/light-zone.ts";
import { sameCell } from "../skills/pen-note.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { carriedOf, getsAnimalUses, isHungrySituation, type Work } from "./work.ts";

/** What the home and the pen say about the ranch (the agent's memory, read late by a closure: the memory is built after the facts). */
export interface RanchFacts {
  readonly home: HomeRecord | null;
  readonly pen: KnownPen | null;
  readonly places: readonly KnownPlace[];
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
  /** The bed recipe's mob-made ingredients, by bed item (what the brain needs of it, the item and its count, does not change). */
  private readonly beds = new Map<string, BedSources>();

  constructor(private readonly runtime: BotRuntime, private readonly log: (line: string) => void, private readonly ranch: () => RanchFacts = () => ({ home: null, pen: null, places: [] })) {}

  /**
   * The pen's clause of each animal in sight (plan 2026-12-20-ranching-sooner Task 3a): `could be penned` with no pen, the
   * count in a pen a bring can use. Only for an own objective or a hungry question's work, and only while the home is in
   * reach: `{}` otherwise, when the pen is being built, or when the read fails. A species' food comes from its kept `eats`;
   * its huntable answer is read as `animalUses` reads it (at a prompt: species not yet read; at a leg's end `"stop"`: all).
   */
  async penUses(work: Pick<Work, "objective" | "situation">, snapshot: BotSnapshot, at: "prompt" | "stop" = "prompt"): Promise<Readonly<Record<string, string>>> {
    if (!getsAnimalUses(work) || isHungrySituation(work)) return {};
    const ranch = this.inReach(snapshot);
    if (ranch === null || ranch.home === null || ranch.pen?.state === "building") return {};
    const home = ranch.home;
    const pen = ranch.pen;
    const species = this.speciesInSight(snapshot, at);
    if (species.length === 0) return {};
    const answered = await this.readHuntable(at === "stop" ? species : species.filter((name) => !this.huntable.has(name)));
    const bringable = pen !== null && pen.state === "ready" && sameDimension(pen.dimension, snapshot.dimension) && sameCell(pen.homeDoor, home.door) && pen.size >= PEN_SIZES.min;
    return Object.fromEntries(species.flatMap((name) => {
      const eats = this.eats.get(name);
      const huntable = this.huntable.get(name) === true && (at === "prompt" || answered.has(name));
      if (!huntable || !eats || eats.length === 0) return [];
      const clause = penClause(name, eats, snapshot.inventory, pen, bringable);
      return clause === "" ? [] : [[name, clause] as const];
    }));
  }

  /** The home and the pen when the bot stands within reach of the home's door (`homeOutOfReach`) and owns a house; else null. */
  private inReach(snapshot: BotSnapshot): RanchFacts | null {
    const ranch = this.ranch();
    return homeOutOfReach(ranch.home, snapshot, "") === null && ownHousesOf(ranch.places, ranch.home).length > 0 ? ranch : null;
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
    const answered = await this.readHuntable(asked);
    return Object.fromEntries(species.flatMap((name) => {
      const drops = this.animalDrops.get(name);
      const uses = drops === undefined || this.huntable.get(name) !== true || (at === "stop" && !answered.has(name)) ? "" : usesOf(drops, needs);
      return uses === "" ? [] : [[name, uses] as const];
    }));
  }

  /** One runtime read of these species: keeps their drops and whether they may be hunted; the names it got an answer for (a failed read gets none, and keeps nothing). */
  private async readHuntable(species: readonly string[]): Promise<ReadonlySet<string>> {
    const answered = new Set<string>();
    if (species.length === 0) return answered;
    const answers = await this.runtime.mobWhereabouts(species).catch((): Readonly<Record<string, MobWhereabouts>> => ({}));
    for (const [name, answer] of Object.entries(answers)) {
      if (answer.drops === undefined) continue;
      if (answer.eats !== undefined) this.eats.set(name, answer.eats);
      this.animalDrops.set(name, answer.drops);
      this.huntable.set(name, (answer.loaded ?? 0) > 0);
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
