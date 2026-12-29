// The land rows a village move writes and releases (collaboration S1, spec D3-D4): the cards told by the members and the
// pending partner, and the mover's rows of a dropped move. Writes run one after the other; a failure is logged.
import { meetsPlot, sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { builderWarehouseRows, endsByOthers, isSecondWarehouse, shrinkHomes, writeCard, type CardHouse, type CardWriter, type LandCard, type WarehouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { handOverClaimed, renameClaimedPlaces, type DoorClaim } from "./handover.ts";
import { isDoorRow, isHeldByAnother, memberHouses, releaseRow, villageMembers, warehousePlots } from "./land.ts";
import type { PlayerWord } from "./player-words.ts";
import { endFreeHouse, type EndedPlace, type EndedWarehouse, endWarehouse, type FreeHouseNote, type FreeHouses, hasEnded, isEndedPlace, isSameWarehouse, mergeFree, mergeWarehouse, ownStandingWarehouse, ownWordTime, type WarehouseNote, warehouseNoteOf, warehouseNoteOfRow, withEnd, withoutEndOf, withoutOutdatedEnds } from "./places-note.ts";

export class VillageRows {
  /** What each card was last written from, all of it taken: such a card with an unchanged village writes nothing again. */
  private readonly written = new Map<string, string>();
  /** The refusals already logged: a row asked again at each pass is told once. */
  private readonly refusals = new Set<string>();
  private applying: Promise<unknown> = Promise.resolve();

  /** `changed`: the warehouse note changed, so the members are told again (they pass it on). `keepWords`: the words of players a card tells. */
  constructor(private readonly deps: Pick<VillageDeps, "self" | "board" | "runtime" | "memory" | "otherAgents" | "wallNow" | "journal" | "log">, private readonly changed: () => void = () => {}, private readonly keepWords: (told: readonly PlayerWord[]) => void = () => {}) {}

  /** Forgets what was written, so the next cards are applied again (a dropped move changes what a card gives). */
  forget(): void {
    this.written.clear();
    this.refusals.clear();
  }

  /**
   * Writes the cards told by `owners` in the dimension the bot stands in; `moveTo` is the host this bot moves to. A free
   * house another claimed (`claimed` by the claimers' cards, or a sign claim) is handed over first, before a card that
   * still ends or lists it is applied.
   */
  writeCards(dimension: string, told: () => { readonly owners: readonly string[]; readonly moveTo: string | null; readonly claimed?: readonly DoorClaim[] }): Promise<void> {
    this.queue(async () => {
      const { owners, moveTo, claimed = [] } = told();
      for (const end of await handOverClaimed(this.writer(dimension), this.deps.memory.villageFree.houses, claimed)) {
        this.keepFree(endFreeHouse(this.deps.memory.villageFree, end));
        if (sameOwner(end.builder, this.deps.self)) renameClaimedPlaces(this.deps.memory, end);
      }
      for (const owner of owners) await this.writeCardOf(owner, moveTo, dimension);
      this.noteWarehouseRow(dimension);
    });
    return this.applying.then(() => undefined);
  }

  /**
   * The mover's own home plot on the host's land, reserved for the new house: a home plot touching a village row that is not
   * the one of `from`, its home when the move was agreed (the new house may be its home before its claim is written).
   */
  homePlotReserved(dimension: string, from: Position | null): boolean {
    const { memory: { areas }, self } = this.deps;
    const rows = areas.filter((area) => area.village === true && area.neighbour !== true);
    return areas.some((area) => area.plot?.kind === "home" && sameOwner(area.owner, self)
      && (from === null || !sameCentre(area.plot.centre, from))
      && rows.some((row) => sameDimension(area, row.dimension ?? dimension) && meetsPlot(area, row)));
  }

  /**
   * Releases the village rows written for a dropped move, keeping the house rows a claim near the bot's own land keeps. The
   * village's warehouse goes from the note too, unless the bot built it: a dropped mover passes on no word of it.
   */
  releaseMove(dimension: string): void {
    this.forgetToldPlaces(); // at once: the cancel line is said with this bot's card, before the releases run
    this.queue(async () => {
      const { memory, self } = this.deps;
      const own = memory.areas.flatMap((area) => (sameOwner(area.owner, self) ? plotOf(area) ?? [] : []));
      const kept = memberHouses({ land: own, claims: memory.claims, self, dimension, warehouses: warehousePlots(memory.areas, dimension) });
      // A seen row (a sign's land, not told to the store) is not this bot's to give back: only its owner may open it.
      // A neighbour's row stays: it keeps a player's house from being dug or built over (players-in-villages D1).
      for (const row of memory.areas.filter((area) => area.village === true && area.seen !== true && area.neighbour !== true)) {
        if (kept.some((house) => sameOwner(house.owner, row.owner) && isDoorColumnRow(row, house.door))) continue;
        await this.release(row);
      }
      this.forgetToldPlaces(); // a card queued before this one may have noted them again
    });
  }

  /**
   * A warehouse its builder left unfinished, gone for good: its village rows are released, then its end is kept and told
   * as an `ended` card's. A refused release keeps it, and the next status asks again.
   */
  dropWarehouse(ended: EndedWarehouse): void {
    this.queue(async () => {
      // Another status dropped it already, or a card noted another warehouse since this was asked.
      const note = this.deps.memory.villagePlaces;
      if (note === null || !isEndedPlace(note, ended)) return;
      if (!(await this.releaseWarehouseRows(ended, note.dimension))) return;
      this.deps.log(`village: ${ended.builder} is gone for good: its unfinished warehouse at ${placeText(ended.ended)} is dropped`);
      this.deps.journal({ kind: "village", event: "warehouse_dropped", detail: `${ended.builder}'s, unfinished, at ${placeText(ended.ended)}` });
      this.keep(null, ended);
    });
  }

  /** Releases the village rows of one builder's warehouse; false when one stays. A seen row is not told to the store: nothing of it to give back. */
  private async releaseWarehouseRows(of: EndedWarehouse, dimension: string | undefined): Promise<boolean> {
    for (const row of builderWarehouseRows(this.deps.memory.areas, of, dimension).filter((area) => area.seen !== true)) {
      if (!(await this.release(row))) return false;
    }
    return true;
  }

  /** Clears the warehouse and free houses of the note that the bot did not build. */
  private forgetToldPlaces(): void {
    const { villagePlaces, villageFree } = this.deps.memory;
    if (villagePlaces !== null && villagePlaces.source !== "built") this.keep(null, null);
    const own = villageFree.houses.filter((house) => sameOwner(house.builder, this.deps.self));
    if (own.length < villageFree.houses.length) this.keepFree({ ...villageFree, houses: own });
  }

  private writer(dimension: string): CardWriter {
    const { runtime, memory, self } = this.deps;
    return { runtime, areas: memory.areas, self, dimension, log: (line) => this.logRefusal(line), claims: memory.claims, noted: memory.villagePlaces };
  }

  private async writeCardOf(owner: string, moveTo: string | null, dimension: string): Promise<void> {
    const { board, memory, self } = this.deps;
    const card = board.cardOf(self, owner);
    if (card === null) return;
    const mover = moveTo !== null && sameOwner(moveTo, owner);
    // Words of players are no rows: read before both gates below. A mover takes its host's only: the others are its old land's.
    const takesWords = moveTo === null || mover;
    if (card.players !== undefined && takesWords) this.keepWords(card.players);
    // Before the gate below: a home read from its sign after the card was taken is still shrunk.
    await shrinkHomes(this.writer(dimension), card);
    // Only the mover takes homes from a card (they are not yet on the land to see); everyone else learns a home from its sign.
    const taken = mover ? { ...card, temporary: false } : { ...card, door: null, houses: [] };
    const known = { warehouse: memory.villagePlaces, warehouseEnds: memory.villageWarehouseEnded, freeEnded: memory.villageFree.ended };
    const current = withoutEndedPlaces(this.withoutStaleEnds(taken, owner), { teller: owner, isHere: board.isLocal(owner) }, known);
    const used: LandCard = withoutTakenDoors(current, memory.home, memory.areas);
    // Whether its warehouse is held back is part of it: that one is written once the older has ended. No other row is, so a
    // card still telling an ended warehouse is not applied again.
    const held = card.warehouse !== undefined && isSecondWarehouse(this.writer(dimension), owner, card.warehouse, endsByOthers(card, self));
    const signature = JSON.stringify([{ ...used, players: undefined }, mover, villageMembers(memory.areas, self), held]);
    if (this.written.get(owner.toLowerCase()) === signature) return;
    // Forgotten before the writes: one that stops halfway leaves no card taken as done, the earlier one included.
    this.written.delete(owner.toLowerCase());
    const result = await writeCard(this.writer(dimension), used);
    if (result === "kept") return;
    const passed = await this.keepWarehouse(used, owner);
    this.keepFree(mergeFree(memory.villageFree, { teller: owner, self, dimension: used.dimension, houses: used.free ?? [], ended: used.freeEnded ?? [] }));
    const released = await this.releaseUntold(card, dimension);
    // A card with a row not written or not released is tried again at the next status, not taken as done.
    if (result === "written" && passed && released) this.written.set(owner.toLowerCase(), signature);
  }

  /**
   * A card without the ends that would release what stands since: of a free house its builder told this bot, on a member's
   * word; of a warehouse begun before the one noted, or before the one its builder's own card tells, at that door; and of a
   * drop whose builder went on with it.
   */
  private withoutStaleEnds(card: LandCard, teller: string): LandCard {
    const { board, memory, self } = this.deps;
    const current = withoutRelayedFreeEnds(card, teller, memory.villageFree.houses);
    const { warehouseEnded } = current;
    if (warehouseEnded === undefined) return current;
    const told = warehouseEnded.flatMap(({ builder }) => board.cardOf(self, builder)?.warehouse ?? []);
    const later = withoutOutdatedEnds(warehouseEnded, [...(memory.villagePlaces ? [memory.villagePlaces] : []), ...told]);
    return { ...current, warehouseEnded: later.filter((ended) => !this.isOfADropUndone(ended)) };
  }

  /**
   * Whether `ended` is that of a drop whose builder went on with the warehouse: a drop ends it at its own `begun`, a release
   * later, and its builder's card still tells it at that `begun`, the builder on the board or the warehouse finished (only
   * an unfinished one is dropped).
   */
  private isOfADropUndone({ ended, builder, begun }: EndedWarehouse): boolean {
    const { board, self } = this.deps;
    const own = board.cardOf(self, builder)?.warehouse;
    return begun !== undefined && own !== undefined && own.begun === begun && (own.ready || board.isLocal(builder)) && isSameWarehouse(own, { door: ended, builder });
  }

  private logRefusal(line: string): void {
    if (this.refusals.has(line)) return;
    this.refusals.add(line);
    this.deps.log(line);
  }

  /**
   * Keeps what a card tells of warehouses. Each end clears the one noted at its door and is kept to be passed on; only the
   * builder ends its own. The warehouse is noted: the builder's own word as told, which also ends its end, a relayed one as
   * relayed.
   *
   * Where the note passes from another builder's unfinished one, its village rows are released first, never this bot's own:
   * a row left behind would be noted again, for good, once the standing one ends. A ready one stands, and stays shared.
   * False when a release was refused: the note stays, and the next status asks again.
   */
  private async keepWarehouse(card: LandCard, owner: string): Promise<boolean> {
    const { warehouse } = card;
    const { memory, self } = this.deps;
    for (const ended of endsByOthers(card, self)) this.keep(endWarehouse(memory.villagePlaces, ended), ended);
    if (warehouse === undefined) return true;
    const isBuildersWord = sameOwner(warehouse.builder, owner);
    if (isBuildersWord) this.save(memory.villagePlaces, withoutEndOf(memory.villageWarehouseEnded, warehouse));
    // The card's ends are applied above: the note judged against is what is left of it.
    if (isSecondWarehouse(this.writer(card.dimension), owner, warehouse)) return true;
    const { villagePlaces } = memory;
    const told = warehouseNoteOf(warehouse, isBuildersWord ? "told" : "relayed", card.dimension);
    const next = mergeWarehouse(villagePlaces, told);
    if (villagePlaces !== null && villagePlaces.ready !== true && !sameOwner(villagePlaces.builder, next.builder) && !sameOwner(villagePlaces.builder, self)
      && !(await this.releaseWarehouseRows({ ended: villagePlaces.door, builder: villagePlaces.builder }, card.dimension))) return false;
    // Merged again: a build of this bot's own may have noted it while the release ran.
    this.keep(mergeWarehouse(memory.villagePlaces, told), null);
    return true;
  }

  /**
   * With no warehouse noted: a standing one of this bot's own is noted again; else a village warehouse row of `dimension`
   * that no card wrote gives the note its door from the row's centre. A row tells no `ready`: with its builder in no list
   * of the bots playing no card will (one listed may only not have joined yet), so it is taken as standing, or no member
   * could use it nor build another.
   */
  private noteWarehouseRow(dimension: string): void {
    const { memory, self, otherAgents } = this.deps;
    const noted = memory.villagePlaces;
    // One read from a row (no facing) and not ready is read again: its builder may have left since.
    if (noted !== null && (noted.facing !== undefined || noted.ready === true)) return;
    const now = ownWordTime(self, noted, memory.villageWarehouseEnded, (this.deps.wallNow ?? Date.now)());
    // A row whose release was refused is not noted again once its end was told.
    const found = ownStandingWarehouse(self, memory, dimension, now) ?? memory.areas.flatMap((row) => (sameDimension(row, dimension) ? warehouseNoteOfRow(row) ?? [] : [])).find((note) => !hasEnded(memory.villageWarehouseEnded, note));
    if (found === undefined) return;
    const isPlaying = sameOwner(found.builder, self) || otherAgents().some((other) => sameOwner(other, found.builder));
    this.keep(isPlaying ? found : { ...found, ready: true }, null);
  }

  /**
   * Keeps the warehouse known, or none, and `ended` among those that ended; one noted stands, so its own end is over. The
   * members are told when either changed.
   */
  keep(next: WarehouseNote | null, ended: EndedWarehouse | null): void {
    const known = this.deps.memory.villageWarehouseEnded;
    const ends = next === null ? known : withoutEndOf(known, next);
    this.save(next, ended === null ? ends : withEnd(ends, ended));
  }

  private save(next: WarehouseNote | null, ends: readonly EndedWarehouse[]): void {
    const { memory } = this.deps;
    if (JSON.stringify([next, ends]) === JSON.stringify([memory.villagePlaces, memory.villageWarehouseEnded])) return;
    // With the note emptied, a card applied already may tell the warehouse that now stands: each is read again.
    if (next === null && memory.villagePlaces !== null) this.written.clear();
    memory.villagePlaces = next;
    memory.villageWarehouseEnded = ends;
    this.saveNote();
  }

  /** The same for the free houses known and those that ended. */
  keepFree(free: FreeHouses): void {
    const { memory } = this.deps;
    if (JSON.stringify(free) === JSON.stringify(memory.villageFree)) return;
    memory.villageFree = free;
    this.saveNote();
  }

  private saveNote(): void {
    const { memory } = this.deps;
    const { villageWarehouseEnded: ends, villageFree: { houses, ended: freeEnded, scored } } = memory;
    void memory.memorize({ kind: "village_places", warehouse: memory.villagePlaces, ...(ends.length > 0 && { warehouseEnded: ends }), ...(houses.length > 0 && { free: houses }), ...(freeEnded.length > 0 && { freeEnded }), ...(scored !== undefined && { scored }) });
    this.changed();
  }

  /** Releases the village farms and pens of a card's owner, in its dimension, that the card no longer lists; false when one stays. */
  private async releaseUntold(card: LandCard, dimension: string): Promise<boolean> {
    if (!sameDimensionName(card.dimension, dimension)) return true;
    let released = true;
    for (const row of [...this.deps.memory.areas]) {
      const { plot } = row;
      if (row.village !== true || row.seen === true || plot === undefined || (plot.kind !== "farm" && plot.kind !== "pen") || !sameOwner(row.owner, card.owner) || !sameDimension(row, dimension)) continue;
      if (!card.plots.some((told) => sameOwner(told.owner, row.owner) && told.kind === plot.kind && sameCentre(told.centre, plot.centre))) released = await this.release(row) && released;
    }
    return released;
  }

  private async release(row: ProtectedArea): Promise<boolean> {
    const refused = await releaseRow({ runtime: this.deps.runtime, areas: this.deps.memory.areas }, row);
    if (refused !== null) this.logRefusal(`village: could not release ${row.owner}'s row #${row.regionId}: ${refused}`);
    return refused === null;
  }

  private queue(step: () => Promise<void>): void {
    this.applying = this.applying.then(step).catch((error: unknown) => this.deps.log(`village: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** What this bot knows that a card is judged by: the warehouse noted, those that ended, and the free houses that did. */
interface KnownPlaces {
  readonly warehouse: WarehouseNote | null;
  readonly warehouseEnds: readonly EndedWarehouse[];
  readonly freeEnded: readonly EndedPlace[];
}

/** Who told a card, and whether it is on the board now. */
interface Teller {
  readonly teller: string;
  readonly isHere: boolean;
}

/**
 * Whether a card's word of a warehouse is not taken. A relayed one of a warehouse known to have ended is not. A teller not
 * on the board told its last card before any end this bot may not have heard: its word counts only for the one noted
 * already, and a builder's of its own finished one, unless an end of another time is known at its door. An end at the same
 * `begun` is a drop's, and its builder finished that one all the same.
 */
function isOverWarehouse(warehouse: WarehouseTold, { teller, isHere }: Teller, noted: WarehouseNote | null, ends: readonly EndedWarehouse[]): boolean {
  const isRelayed = !sameOwner(teller, warehouse.builder);
  if (isRelayed && hasEnded(ends, warehouse)) return true;
  if (isHere) return false;
  if (ends.some((ended) => isEndedPlace(warehouse, ended) && (warehouse.begun === undefined || ended.begun !== warehouse.begun))) return true;
  return (noted === null || !isSameWarehouse(noted, warehouse)) && (isRelayed || warehouse.ready !== true);
}

/**
 * A card without the relayed word of a free house known to have ended, and without a word of a warehouse that is over
 * ({@link isOverWarehouse}); the builder's own word, on the board, is kept (it built there again).
 */
function withoutEndedPlaces(card: LandCard, teller: Teller, { warehouse: noted, warehouseEnds, freeEnded }: KnownPlaces): LandCard {
  const { warehouse, free, ...rest } = card;
  const kept = warehouse === undefined || isOverWarehouse(warehouse, teller, noted, warehouseEnds) ? undefined : warehouse;
  const houses = free?.filter((house) => !(!sameOwner(teller.teller, house.builder) && freeEnded.some((known) => isEndedPlace(house, known))));
  return { ...rest, ...(kept !== undefined && { warehouse: kept }), ...(houses !== undefined && { free: houses }) };
}

/**
 * A card without the relayed end of a free house its builder told this bot: the builder may have built at that door again
 * since, and only its own word ends what it told.
 */
function withoutRelayedFreeEnds(card: LandCard, teller: string, free: readonly FreeHouseNote[]): LandCard {
  const told = free.filter((house) => house.toldByBuilder === true);
  const isTaken = (end: EndedPlace) => sameOwner(teller, end.builder) || !told.some((place) => isEndedPlace(place, end));
  const { freeEnded, ...rest } = card;
  return { ...rest, ...(freeEnded !== undefined && { freeEnded: freeEnded.filter(isTaken) }) };
}

/**
 * A card without another's house or free house at the door of this bot's own home, or a free house at a door another's
 * village row holds: a builder's card told before the house was claimed names it still, and would be written over it.
 */
function withoutTakenDoors(card: LandCard, home: HomeRecord | null, areas: readonly ProtectedArea[]): LandCard {
  const atHome = (place: { readonly door: Position }) => home !== null && sameDimensionName(home.dimension, card.dimension) && sameCentre(place.door, home.door);
  const { houses, free, ...rest } = card;
  const taken = (free ?? []).filter((house) => atHome(house) || isHeldByAnother(areas, house.door, house.builder, card.dimension));
  const isFree = (house: CardHouse) => !atHome(house) && !taken.some((other) => sameCentre(other.door, house.door) && sameOwner(other.builder, house.owner));
  return { ...rest, houses: houses.filter(isFree), ...(free !== undefined && { free: free.filter((house) => !taken.includes(house)) }) };
}

/**
 * `isDoorRow`, but a row with no plot holds the door by its columns alone, the door's height not asked: the rule by which
 * a dropped move keeps a house's row.
 */
function isDoorColumnRow(row: ProtectedArea, door: Position): boolean {
  return isDoorRow(row, row.plot === undefined ? { ...door, y: row.min.y } : door);
}
