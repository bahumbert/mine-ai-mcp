// What the agent knows and keeps across restarts: known places, farms, protected areas, its own outcomes, activity time, the unfinished house.
import { forgetOldActivityNotes } from "../activity-note-rotation.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { AgentOptions } from "../agent.ts";
import type { Body } from "../body.ts";
import { READING_GAP_MS, type Near } from "../farming/growth.ts";
import { unfinishedPlace } from "../building/house-facts.ts";
import { placeToImprove, swappableRoles } from "../building/house-swap.ts";
import { CARING_SHOW_AT, homeLightUrgency, type HomeLightFacts } from "../caring-finders.ts";
import { carried as carriedCount } from "../gathering/stacks.ts";
import { lightSpacing, type LightPlan, type LightZone } from "../skills/light-plan.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";
import { landOutOfReach } from "../land/plots.ts";
import { isHomePlace, litPlots, onVillageLand, writeMemberHouses, type KinHomes } from "../village/land.ts";
import { unfinishedHiddenByMove } from "../village/move-hides.ts";
import type { PendingVillageMove } from "../village/move.ts";
import { type EndedWarehouse, type FreeHouseNote, type FreeHouses, NO_FREE_HOUSES, type WarehouseNote } from "../village/places-note.ts";
import type { BuiltCell } from "../village/notes.ts";
import { forgetReleasedAt } from "../village/old-land.ts";
import { addBuiltCells, forgetBuiltCells, newWallReader, readVillageWall, standingCellsOf } from "../village/wall-watch.ts";
import { AreaRefresh } from "./area-refresh.ts";
import { countingUnreadCells } from "./unread-cells.ts";
import { noteUnlit, unreadLight, type LightRead } from "./light-read.ts";
import { STORAGE_FAMILY, carriesFamily } from "../inventory-room.ts";
import { FAILED_STEP_MINUTES, type HomeRecord, type KnownPlace } from "../mind.ts";
import { learnedClauses } from "../animals-nearby.ts";
import { recallShelter, recallWallCells, saveShelterNote, saveWallBuiltNote, shelterNotesQuery, type NoteSaver } from "../apart-notes.ts";
import { keptPlaces, newestFirst, placeNoteKey } from "../memory-places.ts";
import { memoryNote, recall, recallQuery, type AnimalUse, type KnownFarm, type KnownPen, type Memory, type Recalled, type ShelterHole } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { withPeerAreas } from "../protected-areas.ts";
import type { BotRuntime, BotSnapshot, KnownContainer, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { readZone } from "../skills/light-zone.ts";
import { isHomeHouse, ownHousesOf } from "../skills/set-home.ts";
import { lastOfPlay, type ActivityTime } from "../time-spent.ts";
import { UnfinishedHouseSaver } from "../unfinished-house-saver.ts";
import { dropPen, keepSeenPen, saveCensusPen, withPen, writePens } from "./pen-notes.ts";
import { KNOWN_HERDS, restoreHerds } from "./herd-store.ts";
import { farmPlaces, isNearFarm, keptNotes, type FarmReading } from "./farm-places.ts";
import { chestsKey, homeChestRoom, homeDetail } from "./home-view.ts";
import { StayWatch } from "./stay.ts";
import { readMemoryRows, readOnce, recallProtectedAreas, type StartReader } from "./start-reads.ts";

/** Known places shown to the models; the oldest is forgotten first. */
const KNOWN_PLACES = 8;
/** Outcomes of its own objectives remembered for the goal tier. */
const OWN_MEMORY = 5;
/** Farms it remembers and every tier sees. */
export const KNOWN_FARMS = 4;
/** What uses of an item on an animal gave, kept by (animal, item): the newest of each is what it knows. */
const KNOWN_ANIMAL_USES = 8;
/** Activity records read back at start: more than an hour of steps. */
const ACTIVITY_MEMORY = 200;
/** How often activity-time notes older than the last hour of play are deleted (the hour rotates). */
const ROTATE_EVERY_MS = 10 * 60_000;
/** How often the home's chests are read again (its bed is seen at every goal call). */
const HOME_READ_MS = 30_000;
/** How far from the home's door its chests are read (the chests inside its box are the ones counted). */
export const HOME_CHEST_REACH = 16;
/** How often the home's room is read for light (spec 2026-12-11-l6-light-at-home D6; an estimate: a torch is placed or broken rarely, a read is one box). */
export const HOME_LIGHT_READ_MS = 60_000;
/** How often the ground around the home is read for light, only while its room is lit (an estimate: a read is a few dozen box slices). */
export const HOME_AREA_READ_MS = 300_000;

/** The per-farm intervals since its last tend; never persisted across a restart. */
interface FarmNearTime { readonly started: number; reading: FarmReading | null; near: number; unknown: number }
/** What the home's place shows from the last goal call: its bed respawn point, and its chests as last read (null: not read yet). */
interface HomeRead { home: HomeRecord; respawn: BotSnapshot["respawn"]; chests: readonly KnownContainer[] | null; readAt: number; failing: boolean; bot: Pick<BotSnapshot, "position" | "dimension">; carried: boolean; light: LightRead }

export class AgentMemory {
  readonly stay = new StayWatch();
  readonly places: KnownPlace[] = [];
  /** The house it calls home (its first own house, or the one set with `set_home`); null before one is known. */
  home: HomeRecord | null = null;
  /** The home's bed and chests as the last goal call saw them (see {@link refreshHome}). */
  private homeRead: HomeRead | null = null;
  readonly wall = newWallReader();
  /** The mover's pending move, given by the village (none without one): {@link knownPlaces} tells no step that builds an old home while it is pending. */
  pendingMove: () => PendingVillageMove | null = () => null;
  /** The homes that belong with its own already, given by the village (none without one): read at each house write. */
  kinHomes: () => KinHomes | undefined = () => undefined;
  /** A `store_items` found no free cell at this home for the carried chest (see {@link keepNoFreeCell}); never persisted: a restart forgets it. */
  private noFreeCell: { readonly home: string; readonly chests: string; readonly at: number } | null = null;
  /** The light each block name gives, asked of the runtime once (game data). */
  private readonly emitLights = new Map<string, number>();
  /** Its farms, oldest first, each as it was at its last tend. */
  readonly farms: KnownFarm[] = [];
  /** What a use of an item on an animal gave, oldest first, one per (animal, item): what the animals line shows as learned (see {@link animalLearned}). */
  readonly animalUses: AnimalUse[] = [];
  /** The pens the character keeps, in the order they were kept: each as its last saved note has it, with the census's seenAt refreshed in memory by a pen read. */
  pens: readonly KnownPen[] = [];
  /** The pens notes being saved now (a count: one save at a time, see {@link writePens}). */
  penSaves = 0;
  /** The hole it last dug in (see {@link rememberShelter}); null until a dig-in, or a restart's recall of the newest shelter note. */
  shelter: ShelterHole | null = null;
  readonly lately: string[] = [];
  /** Each finished step's activity and time over the last hour of play, oldest first. */
  readonly times: ActivityTime[] = [];
  /** The areas it never digs or places blocks in (ADR-012), kept in step with the skills that change them. */
  readonly areas: ProtectedArea[] = [];
  /**
   * Others' sign claims around it at its last read, nearest first (spec 2026-11-25-sign-claims D7), replaced in place by
   * {@link refreshClaims}: a running skill's context holds this list and sees the latest read.
   */
  readonly claims: SignClaimFact[] = [];
  villagePlaces: WarehouseNote | null = null; // with the two below, the last `village_places` note: the card tells it on
  villageWarehouseEnded: readonly EndedWarehouse[] = [];
  villageFree: FreeHouses = NO_FREE_HOUSES; villageClaim: FreeHouseNote | null = null; // villageClaim: the claim begun and not finished (the `claim` note)
  readonly building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  /** Saves the unfinished house to memory when it changed (also while a step runs: a throw skips the save after it). */
  readonly unfinishedSaver = new UnfinishedHouseSaver((house) => this.memorize({ kind: "unfinished_house", house }), () => this.building.unfinished);
  /** The combat stance last chosen before this brain started (null: none was noted); the agent starts with it. */
  combatStance: string | null = null;
  /** When old activity notes were last deleted. */
  private rotatedAt = Number.NEGATIVE_INFINITY;
  /** The last claim read failed: the next failure is not logged again until a read works. */
  private claimsReadFailing = false;
  private readonly farmNearTime = new Map<KnownFarm, FarmNearTime>();
  private lastPosition: FarmReading | null = null; readonly areaRefresh: AreaRefresh; // the village part tells it of rows marked in place

  // The body is given the standing wall: a build of this bot keeps it, so its routes never dig it (plan 2026-12-23-collab-s5-walls Task 24).
  constructor(private readonly options: Pick<AgentOptions, "runtime" | "log" | "persona">, private readonly body: Body, onAreasChanged: () => void = () => undefined) { this.areaRefresh = new AreaRefresh(options.log, onAreasChanged); body.wallCells = () => this.wallStandingCells(); }

  /** The persona's Minecraft username: the name its own builds are told by (an unfinished house for another player names him). */
  get username(): string {
    return this.options.persona.username;
  }

  /**
   * The places shown to the models: the known ones, and the unfinished house with where to stand to resume it (live
   * 2026-10-02: asked to "go back and finish the house you started", she began a new one where she stood).
   */
  knownPlaces(): KnownPlace[] {
    // Her farms, as they were at their last tend: the models only know what the situation says (when to come back is
    // their choice).
    const farms = farmPlaces(this.farms, this.areas, this.username, this.home, Date.now());
    // The home record's house is listed once, as the home, even when a newer place is the same house or eight newer
    // places have pushed its own note out of the list.
    const record = this.home;
    const places = record === null ? this.places : this.places.filter((place) => !isHomePlace(place, record));
    const home = this.homePlace();
    const known = [...places, ...(home === null ? [] : [home]), ...farms];
    const house = this.building.unfinished;
    if (house === null) return known;
    const move = this.pendingMove();
    const untold = unfinishedHiddenByMove(move, { areas: this.areas, claims: this.claims, self: this.username, dimension: move?.dimension ?? "" }, house);
    return [...known, unfinishedPlace(house, this, untold)];
  }

  /** The home record as a place the models read (its name, door and facing), or null when none is known. */
  homePlace(): KnownPlace | null {
    const home = this.home;
    if (home === null) return null;
    const { x, y, z } = home.door;
    // Its temporary parts, bed and chests are named once a goal call has read them (refreshHome); before, the door alone.
    const read = this.homeRead?.home === home ? this.homeRead : null;
    const detail = read === null ? `door ${x} ${y} ${z} facing ${home.facing}` : homeDetail(home, read.respawn, read.chests);
    return { name: `your home: ${home.name}`, detail, own: true, home: true, house: { ...home.house, dimension: home.dimension } };
  }

  /** Sets the home: its first own house, or the one set with `set_home`; saved, so the next brain knows it. */
  setHome(home: HomeRecord): void {
    this.options.log(`home: ${home.name}`);
    // A new record of the same house (improve_house, set_home again) keeps its read: the same door and dimension is not a new home.
    if (this.homeRead !== null && isHomeHouse(this.home, home.door, home.dimension)) this.homeRead.home = home;
    this.home = home;
    this.memorize({ kind: "home", home });
  }

  /**
   * Called before every goal call: keeps the bed respawn point of this call, and reads the home's chests (in its box,
   * within {@link HOME_CHEST_REACH} of its door) at most once per {@link HOME_READ_MS} of `now`, and again at once when
   * the bot's carried container changed since the last read (a chest stored or placed, or one crafted: the box's count
   * must not be stale for a chest that just left the inventory). A failed read keeps the last chests and is logged once
   * per failure streak. The owner is the persona's username.
   */
  async refreshHome(runtime: BotRuntime, snapshot: BotSnapshot, now: number): Promise<void> {
    const home = this.home;
    if (home === null) return;
    if (this.homeRead?.home !== home) this.homeRead = { home, respawn: undefined, chests: null, readAt: Number.NEGATIVE_INFINITY, failing: false, bot: snapshot, carried: false, light: unreadLight() };
    const read = this.homeRead;
    read.respawn = snapshot.respawn;
    read.bot = { position: snapshot.position, dimension: snapshot.dimension };
    await this.readHomeChests(runtime, read, snapshot, now);
    await this.readHomeLight(runtime, read, snapshot, now);
    await readVillageWall(this.wall, { source: runtime, self: this.options.persona.username, home: this.home, snapshot, areas: this.areas, claims: this.claims, lightBlock: this.options.persona.settings.light.block, periodMs: HOME_AREA_READ_MS, log: this.options.log, keepBuilt: (cells) => { this.keepWallBuilt(cells); } }, now, (note) => this.memorize({ kind: "village_wall", ...note }));
  }

  /** Keeps wall cells it placed as its own and saves the whole list (see {@link saveWallBuiltNote}). */
  keepWallBuilt(cells: readonly BuiltCell[], gone: readonly BuiltCell[] = []): void {
    forgetBuiltCells(this.wall, gone); addBuiltCells(this.wall, cells);
    void saveWallBuiltNote(this.noteSaver(), this.wall);
  }

  /** The cells standing on the village wall at its last read (none before one): a build keeps them (plan 2026-12-23-collab-s5-walls Task 24). */
  wallStandingCells(): readonly Position[] {
    return this.home === null ? [] : standingCellsOf(this.wall);
  }

  private async readHomeChests(runtime: BotRuntime, read: HomeRead, snapshot: BotSnapshot, now: number): Promise<void> {
    const { home } = read;
    const carried = carriesFamily(snapshot.inventory, STORAGE_FAMILY);
    if (!sameDimension(snapshot.dimension, home.dimension) || (now - read.readAt < HOME_READ_MS && carried === read.carried)) return;
    read.readAt = now;
    read.carried = carried;
    try {
      read.chests = await runtime.knownContainers(this.options.persona.username, home.door, HOME_CHEST_REACH, home.dimension);
      read.failing = false;
    } catch (error) {
      if (!read.failing) this.options.log(`could not read the chests of your home: ${String(error)}`);
      read.failing = true;
    }
  }

  /** What `light_zone` is about, read for the caring hint: spec D6 (the room each {@link HOME_LIGHT_READ_MS}, the area each {@link HOME_AREA_READ_MS} once the room is lit, within {@link HOME_LIGHT_RANGE} of the door or of the home's land (the area only), in the home's dimension). */
  private async readHomeLight(runtime: BotRuntime, read: HomeRead, snapshot: BotSnapshot, now: number): Promise<void> {
    const { home, light } = read;
    const block = this.options.persona.settings.light.block;
    light.carried = carriedCount(snapshot.inventory, block);
    const inDimension = sameDimension(snapshot.dimension, home.dimension);
    const away = Math.round(Math.hypot(snapshot.position.x - home.door.x, snapshot.position.z - home.door.z));
    const doorNear = inDimension && away <= HOME_LIGHT_RANGE;
    // The area is read from the land's reach once the room is lit: the area step (`light_zone area`) works from there too.
    const land = inDimension && light.interior === 0 ? litPlots(this.areas, this.options.persona.username, home.dimension, home.door) : [];
    const landNear = land.length > 0 && landOutOfReach(land, snapshot, "") === null;
    light.inRange = doorNear || landNear;
    if (!light.inRange) return;
    let readNow = false;
    if (doorNear && now - light.interiorAt >= HOME_LIGHT_READ_MS) {
      light.interiorAt = now;
      readNow = true;
      await this.readLightZone(runtime, home, light, "interior", snapshot.position);
    }
    if (light.interior === 0 && now - light.areaAt >= HOME_AREA_READ_MS) {
      light.areaAt = now;
      readNow = true;
      await this.readLightZone(runtime, home, light, "area", snapshot.position);
    }
    const need = light.interior === 0 ? (light.area ?? 0) : (light.interior ?? 0);
    if (light.carried > 0 || need === 0) light.craft = null;
    else if (readNow || light.craft?.need !== need) light.craft = { need, text: await this.craftClause(runtime, block, need) };
  }

  /**
   * The light block the home's raised light need offers, for the needed set (`neededItems`): kept while the room, or the area
   * once the room is lit, has an uncovered point the caring weight shows (spec D6), read at the home, within range of the door or (room lit) of the home's land.
   * Null otherwise: no home, no read there, or no need shown.
   */
  lightBlockKept(weight: number): string | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || !read.light.inRange) return null;
    const { interior, area } = read.light;
    const urgency = interior === null ? 0 : homeLightUrgency(interior, area ?? 0);
    return urgency > 0 && urgency * weight >= CARING_SHOW_AT ? this.options.persona.settings.light.block : null;
  }

  /** One zone's uncovered points, from the same plan `light_zone` makes; a failed read, or one with cells not loaded, keeps the last result and is logged once per streak. */
  private async readLightZone(runtime: BotRuntime, home: HomeRecord, light: LightRead, zone: LightZone, standing: Position): Promise<void> {
    const name = this.options.persona.settings.light.block;
    const counting = countingUnreadCells(runtime);
    let plan: LightPlan | null = null;
    try {
      const emitLight = await this.emitLightOf(runtime, name);
      const spacing = lightSpacing(emitLight);
      if (spacing < 1) throw new Error(`${name} gives light ${emitLight}: too little to light a zone`);
      const read = await readZone(counting.runtime, home, zone, this.options.persona.username, { name, emitLight }, spacing, standing);
      if (counting.unread() > 0) throw new Error(`${counting.unread()} cells of the ${zone} are not loaded`);
      if (zone === "interior") light.interior = read.uncovered.length;
      else light.area = read.uncovered.length;
      light.failing = false;
      plan = read;
    } catch (error) {
      if (!light.failing) this.options.log(`could not read the light of your home: ${String(error)}`);
      light.failing = true;
    }
    // A member's area read saves its unlit spots (plan 2026-12-23-collab-s5-walls Task 2); a non-member's saves none.
    // Not awaited: the save queues behind the survival reflexes (up to 30 s), and the goal call must not wait for it.
    if (plan !== null && zone === "area" && onVillageLand(this.areas, this.options.persona.username, home.dimension, home.door)) void noteUnlit(light, plan, (memory) => this.memorize(memory));
  }

  /** The light a block gives (the game's data), asked of the runtime once per block name. */
  private async emitLightOf(runtime: BotRuntime, name: string): Promise<number> {
    const known = this.emitLights.get(name);
    if (known !== undefined) return known;
    const emitLight = (await runtime.blockKinds([name]))[name]?.emitLight ?? 0;
    this.emitLights.set(name, emitLight);
    return emitLight;
  }

  /** Spec D5's craft clause for `need` of the light block: what a craft makes from what is carried, what it lacks, or that the bot carries none. */
  private async craftClause(runtime: BotRuntime, item: string, need: number): Promise<string> {
    try {
      const craft = await runtime.craftingNeeds([{ item, count: need }]);
      if (craft.status === "ready") return `craft_item ${item} makes ${need} from what you carry`;
      if (craft.status === "missing_materials" && craft.missing.length > 0) return `{"skill":"get_items","items":[{"item":"${item}","count":${need}}]} gets the ${craft.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")} and makes them`;
    } catch (error) {
      this.options.log(`could not work out what a ${item} takes: ${String(error)}`);
    }
    return `you carry no ${item}`;
  }

  /** The home's light as the last reads left it, with the light block carried at the last goal call; null with no home or before the room was read. */
  homeLight(): HomeLightFacts | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.light.interior === null) return null;
    const { home, light } = read;
    const lightBlock = this.options.persona.settings.light.block;
    return {
      interiorUncovered: light.interior ?? 0,
      areaUncovered: light.area,
      village: onVillageLand(this.areas, this.options.persona.username, home.dimension, home.door),
      block: light.carried > 0 ? { name: lightBlock, count: light.carried } : null,
      lightBlock,
      craft: light.carried > 0 ? "" : light.craft?.text ?? `you carry no ${lightBlock}`,
    };
  }

  /** Light was placed (the skill context's `homeLightStale`): the next goal call reads the room and the area again. */
  markHomeLightStale(): void {
    const light = this.homeRead?.light;
    if (light === undefined) return;
    light.interiorAt = Number.NEGATIVE_INFINITY;
    light.areaAt = Number.NEGATIVE_INFINITY;
  }

  /**
   * How far home is and whether a chest there can take items, from the last home read: `distance` is horizontal, door to
   * `at` (the bot where it is now; else where it stood at the last goal call), rounded; `room` is an inside chest with a
   * free slot or never opened; `chests` the inside count; `held` the kinds the inside chests hold a full stack of. Null with no home, no read yet, or the bot in another dimension
   * than the home (nothing to store there).
   */
  homeStoreRoom(at?: Pick<BotSnapshot, "position" | "dimension">): { distance: number; room: boolean; chests: number; held: ReadonlySet<string>; stored: ReadonlyMap<string, number> } | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.chests === null) return null;
    const bot = at ?? read.bot;
    if (!sameDimension(bot.dimension, this.home.dimension)) return null;
    return { distance: Math.round(Math.hypot(bot.position.x - this.home.door.x, bot.position.z - this.home.door.z)), ...homeChestRoom(this.home, read.chests) };
  }

  /**
   * A `store_items` ended with no free cell at the home for the carried chest (the result's `noFreeCell`): kept for this
   * home with its chests as the last read has them, so the next full inventory is told to drop instead of walking home
   * again (review 2026-12-12 storage F1). Nothing is kept before the home's chests were read. See {@link noFreeCellKept}.
   */
  keepNoFreeCell(): void {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.chests === null) return;
    this.noFreeCell = { home: JSON.stringify(this.home), chests: chestsKey(this.home, read.chests), at: monotonicNow() };
  }

  /**
   * Whether the kept no-free-cell still stands: for the same home record (box and house included), the same inside chests
   * (`chests`, else the last read's: one more, one less or one with room ends it) and for {@link FAILED_STEP_MINUTES}. A
   * fact that stopped standing is forgotten for good.
   */
  noFreeCellKept(chests: readonly KnownContainer[] | null = this.homeRead?.chests ?? null): boolean {
    const kept = this.noFreeCell;
    if (kept === null) return false;
    const standing = this.home !== null && chests !== null && kept.home === JSON.stringify(this.home) && kept.chests === chestsKey(this.home, chests) && monotonicNow() - kept.at < FAILED_STEP_MINUTES * 60_000;
    if (!standing) this.noFreeCell = null;
    return standing;
  }

  /** Whether it has any own house, the home record or a learned own place. */
  hasOwnHome(): boolean {
    return this.home !== null || this.places.some((place) => place.own === true);
  }

  /** Existing farms can be tended; a new one needs an own house. */
  farmOffered(): boolean {
    return ownHousesOf(this.places, this.home).length > 0 || this.farms.length > 0;
  }

  /** The house `improve_house` works on: the home or the latest temporary own house (`placeToImprove`). */
  houseToImprove(): KnownPlace | null { return placeToImprove(this.homePlace(), this.temporaryHouse()); }

  /**
   * Its latest own house that can still be improved: the latest note of each place counts, an improved one no longer. A
   * small home is improved only as the home (spec D3): after a move it is not offered.
   */
  temporaryHouse(): KnownPlace | null {
    const record = this.home;
    const latest = new Map<string, KnownPlace>();
    // The home record's own house is the home, never a temporary house of its own: its learned copy is left out.
    // A house of its own is told by its door ({@link placeNoteKey}): two of one template share a name.
    for (const place of this.places) if (record === null || !isHomePlace(place, record)) latest.set(placeNoteKey(place), place);
    return [...latest.values()].reverse().find((place) => place.own === true && place.house !== undefined && place.house.starter !== true && swappableRoles(place.house).length > 0) ?? null;
  }

  learnPlace(place: KnownPlace): void {
    this.options.log(`known place: ${place.name} (${place.detail})`);
    this.places.splice(0, this.places.length, ...keptPlaces([...this.places, place], KNOWN_PLACES));
    this.memorize({ kind: "place", place });
  }

  learnFarm(farm: KnownFarm): void {
    this.options.log(`farm: ${farm.crop} ${farm.size}x${farm.size} around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z} (${farm.state.planted} planted)`);
    const index = this.farms.findIndex((known) => known.centre.x === farm.centre.x && known.centre.y === farm.centre.y && known.centre.z === farm.centre.z);
    const previous = this.farms[index];
    if (previous !== undefined && farm.paceFresh === undefined && previous.paceFresh !== undefined) farm = { ...farm, paceFresh: previous.paceFresh };
    if (index >= 0) this.farms.splice(index, 1);
    this.farms.push(farm);
    this.farms.splice(0, this.farms.length, ...keptNotes(this.farms, this.areas, this.username, KNOWN_FARMS));
    const started = monotonicNow();
    const tally = previous?.tendedAt === farm.tendedAt ? this.farmNearTime.get(previous) : undefined;
    this.farmNearTime.set(farm, tally ?? { started, reading: this.lastPosition, near: 0, unknown: 0 });
    for (const known of this.farmNearTime.keys()) if (!this.farms.includes(known)) this.farmNearTime.delete(known);
    this.memorize({ kind: "farm", farm });
  }

  /** Keeps a pen a read saw, with no note (see {@link keepSeenPen}). */
  keepSeen(pen: KnownPen): void { keepSeenPen(this, pen); }

  /** Saves the pen into the list (a pen of the same key is replaced). True when the note was seen to succeed. */
  async savePen(pen: KnownPen): Promise<boolean> {
    return writePens(this, this.body, this.options.log, withPen(this.pens, pen));
  }

  /** Takes a pen out of the list and saves the list (see {@link dropPen}); a pen not kept answers true with no note. */
  dropPen(pen: KnownPen): Promise<boolean> {
    return dropPen(this, this.body, this.options.log, pen);
  }

  saveCensus(pen: KnownPen): void { saveCensusPen(this, this.body, this.options.log, pen); }

  /** A use that gave items (the skill tells only those): the newest per (animal, item) replaces the older and is saved as a note. */
  learnAnimalUse(use: AnimalUse): void {
    this.options.log(`animal use: ${use.item} on ${use.animal} gave ${use.gained.map(({ count, item }) => `${count} ${item}`).join(", ")}`);
    this.keepAnimalUse(use);
    this.memorize({ kind: "animal_use", ...use });
  }

  private keepAnimalUse(use: AnimalUse): void {
    const index = this.animalUses.findIndex((known) => known.animal === use.animal && known.item === use.item);
    if (index >= 0) this.animalUses.splice(index, 1);
    this.animalUses.push(use);
    if (this.animalUses.length > KNOWN_ANIMAL_USES) this.animalUses.splice(0, this.animalUses.length - KNOWN_ANIMAL_USES);
  }

  /** What a use gave it before, by animal, as the animals line words it (`shears gave white_wool`). */
  animalLearned(): Record<string, string> {
    return learnedClauses(this.animalUses);
  }

  /** Credits only intervals whose endpoints were sampled, short enough, in the same dimension and within reach. */
  notePosition(position: Position, dimension: string, atMs: number, deathId?: string, health?: number): void {
    this.stay.observe(position, dimension, atMs, deathId, health);
    const reading = { position: { ...position }, dimension, at: atMs };
    this.lastPosition = reading;
    for (const [farm, tally] of this.farmNearTime) {
      const previous = tally.reading;
      // Keep the real sample gap, but credit only time after the tend (task review, 2026-11-09).
      const elapsed = atMs - Math.max(previous?.at ?? tally.started, tally.started);
      if (elapsed < 0) continue;
      if (previous === null || atMs - previous.at > READING_GAP_MS) tally.unknown += elapsed / 60_000;
      else if (isNearFarm(farm, previous) && isNearFarm(farm, reading)) tally.near += elapsed / 60_000;
      tally.reading = reading;
    }
  }

  /** A recalled farm has no process-local baseline; an unsampled tail remains unknown until another reading. */
  nearMinutes(farm: KnownFarm): Near | null {
    const tally = this.farmNearTime.get(farm);
    if (tally === undefined || farm.dimension === undefined) return null;
    const now = monotonicNow();
    const tail = Math.max(0, now - Math.max(tally.reading?.at ?? tally.started, tally.started)) / 60_000;
    return { near: tally.near, unknown: tally.unknown + (tail * 60_000 > READING_GAP_MS ? tail : 0), since: Math.max(0, now - tally.started) / 60_000 };
  }

  /**
   * The hole it last dug in, for the monitor's map and the brain's walks after a restart (`recallShelter`): a new one replaces the old, and the older notes are deleted once
   * the new one is saved (one shelter note per bot). Never part of {@link knownPlaces}: the models learn of a hole from
   * the dig's own result.
   */
  rememberShelter(hole: Omit<ShelterHole, "at">): void {
    this.shelter = { ...hole, ...(this.lastPosition && { dimension: this.lastPosition.dimension }), at: new Date().toISOString() };
    this.options.log(`shelter: dug in at ${hole.x} ${hole.y} ${hole.z}, ${hole.depth} deep, ${hole.roofed ? "roofed" : "open"}`);
    void saveShelterNote(this.noteSaver(), this.shelter);
  }

  private noteSaver(): NoteSaver {
    return { username: this.options.persona.username, runtime: this.options.runtime, body: this.body, log: this.options.log };
  }

  /**
   * The areas the models are shown: her own, and the other bots' near `snapshot` (a peer's area has no id of hers). `areas`
   * stays her own alone: the skills, `release_area` and the consent guard read it. Never rejects.
   */
  async areasToShow(snapshot: BotSnapshot): Promise<ProtectedArea[]> {
    return withPeerAreas(this.areas, this.options.runtime, snapshot.position);
  }
  /** The areas protected in this world's bot data, so the models know them from the first prompt. */
  async recallAreas(reads: StartReader): Promise<void> {
    await recallProtectedAreas(reads, this.options.runtime, this.areas, this.options.log);
  }

  /**
   * Reads others' claims around where `snapshot` stands (one SQL read through the runtime), before each decision that
   * shows them, after its own protected rows are read again ({@link AreaRefresh}). A failed read keeps the last list and is logged once until a read works again. Never rejects.
   */
  async refreshClaims(snapshot: BotSnapshot): Promise<readonly SignClaimFact[]> {
    await this.areaRefresh.refresh(this.options.runtime, this.areas);
    try {
      const read = await this.options.runtime.signClaims(this.options.persona.username, { position: snapshot.position, dimension: snapshot.dimension });
      this.claims.splice(0, this.claims.length, ...read);
      this.claimsReadFailing = false;
    } catch (error) {
      // The claims of another dimension (it went through a portal) are no places near it: only this one's are kept.
      const here = this.claims.filter((claim) => sameDimension(claim.dimension, snapshot.dimension));
      this.claims.splice(0, this.claims.length, ...here);
      if (!this.claimsReadFailing) this.options.log(`could not read others' sign claims: ${String(error)}; keeps the ${this.claims.length} it knew`);
      this.claimsReadFailing = true;
    }
    await writeMemberHouses({ runtime: this.options.runtime, areas: this.areas, self: this.options.persona.username, dimension: snapshot.dimension, log: this.options.log, kin: this.kinHomes() }, this.claims, this.home, this.places);
    return [...this.claims];
  }

  /** What it knew before this brain started: the memories saved as notes in this world's bot data. Returns what was recalled (conversations and relations are the agent's to load), null when the read failed or the brain was stopped. */
  async recallMemory(reads: StartReader = readOnce): Promise<Recalled | null> {
    // Many farms: the bot's own and members' are each capped once their owners are known.
    const limits = { places: KNOWN_PLACES, lately: OWN_MEMORY, farms: 8 * KNOWN_FARMS,times: ACTIVITY_MEMORY, animalUses: KNOWN_ANIMAL_USES, herds: KNOWN_HERDS };
    const { username } = this.options.persona;
    try {
      const read = await readMemoryRows(reads, this.options.runtime, { notes: recallQuery(username, limits), shelter: shelterNotesQuery(username) }, this.options.log);
      // The wall cells it placed are read apart too, before anything is kept (`recallWallCells`).
      if (!read.done || !(await recallWallCells(reads, this.noteSaver(), this.wall))) return null;
      const parsed = recall(newestFirst(read.value.notes), limits); const recalled = parsed.haul?.released === undefined ? parsed : await forgetReleasedAt(parsed, this.options.runtime, username); // no release: no extra await, so startup keeps its turn order
      this.places.push(...recalled.places);
      [this.home, this.pens] = [recalled.home, recalled.pens];
      this.lately.push(...recalled.lately);
      // The rows say whose each farm is; read only when the cap may drop one (a failed read counts them all as own).
      const areas = recalled.farms.length > KNOWN_FARMS ? await this.options.runtime.protectedRegions().catch(() => []) : [];
      this.farms.push(...keptNotes(recalled.farms, areas, this.options.persona.username, KNOWN_FARMS));
      for (const use of recalled.animalUses) this.keepAnimalUse(use);
      restoreHerds(this, recalled.herds);
      for (const time of recalled.times) this.spent(time, false);
      this.building.unfinished = recalled.unfinished;
      this.unfinishedSaver.known(recalled.unfinished);
      this.combatStance = recalled.combatStance;
      [this.villagePlaces, this.villageWarehouseEnded, this.villageFree, this.villageClaim] = [recalled.villagePlaces, recalled.villageWarehouseEnded, recalled.villageFree, recalled.villageClaim];
      this.shelter = recallShelter(read.value.shelter);
      const house = recalled.unfinished === null ? "" : `, an unfinished ${recalled.unfinished.kind}`;
      this.options.log(`remembers ${recalled.places.length} place(s), ${recalled.farms.length} farm(s), ${recalled.lately.length} own objective(s)${house}${recalled.gone.map((line) => `; ${line}`).join("")}`);
      this.lately.push(...recalled.gone); // what the model reads about its own past: a house it can no longer finish
      return recalled;
    } catch (error) {
      this.options.log(`could not recall its memory: ${String(error)}`);
      return null;
    }
  }

  /** Whether {@link ROTATE_EVERY_MS} have passed since the old activity notes were last deleted. */
  activityNotesDue(): boolean {
    return monotonicNow() - this.rotatedAt >= ROTATE_EVERY_MS;
  }

  /** Deletes its activity-time notes older than its last hour of play, at start and then every {@link ROTATE_EVERY_MS}. */
  async rotateActivityNotes(): Promise<void> {
    this.rotatedAt = monotonicNow();
    await forgetOldActivityNotes(this.options.runtime, this.body, this.options.persona.username, this.options.log);
  }

  /** Saves one memory as a note; it takes the body between steps (the runtime runs `note_save` as a task). Resolves whether the note was saved; never rejects. */
  memorize(memory: Memory): Promise<boolean> {
    return this.body.act("note_save", memoryNote(memory), "Remember this across restarts.")
      .then((outcome) => {
        if (outcome.status !== "succeeded") this.options.log(`could not save a memory (${outcome.status}): ${outcome.error ?? ""}`);
        return outcome.status === "succeeded";
      })
      .catch((error: unknown) => {
        this.options.log(`could not save a memory: ${String(error)}`);
        return false;
      });
  }

  /** Saves the combat stance the model chose, so the next brain starts with it. */
  noteCombatStance(name: string): void {
    this.memorize({ kind: "combat_stance", name });
  }

  /** Saves the unfinished house to memory when it differs from the last saved one. */
  memorizeUnfinishedHouse(): void {
    this.unfinishedSaver.request();
  }

  /** Counts a step's time towards its activity; a long enough one is remembered across restarts. */
  spent(time: ActivityTime, remember: boolean): void {
    this.times.push(time);
    this.times.splice(0, this.times.length, ...lastOfPlay(this.times));
    if (remember) this.memorize({ kind: "activity_time", time });
  }

  /** Keeps the outcome of one of its own objectives for the goal tier: the last {@link OWN_MEMORY} are kept. */
  rememberOwnOutcome(line: string): void {
    this.lately.push(line);
    if (this.lately.length > OWN_MEMORY) this.lately.splice(0, this.lately.length - OWN_MEMORY);
  }
}
