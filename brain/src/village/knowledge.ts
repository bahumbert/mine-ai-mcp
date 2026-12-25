// What one bot knows for a village move (collaboration S1, spec D3-D4): its own land and facts, the others' land as told or
// seen, and whom it may ask. It reads only; the controller (controller.ts) decides and writes.
import { sameOwner } from "../../../src/world/plots.ts";
import { isTemporaryHouse } from "../building/house-facts.ts";
import { bareDimension, plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import { band } from "../relations/score.ts";
import type { Position } from "../runtime-client.ts";
import type { LandCard } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import type { DoorClaim } from "./handover.ts";
import { homeSigned, isWarehouseDoor, villageMembers, warehousePlots, workedPlots } from "./land.ts";
import type { VillageNote } from "./memory-note.ts";
import type { NeedTold } from "./needs-told.ts";
import { freeTold, warehouseTold } from "./places-note.ts";
import { offerFor, type Candidate, type VillageFacts } from "./offer.ts";
import type { VillageLand } from "./prompts.ts";

const MINUTE_MS = 60_000;

/** What the latest status and the note say now. */
export interface KnowledgeView {
  /** The players the last status listed (lower case). */
  readonly online: ReadonlySet<string>;
  readonly dimension: string;
  readonly note: VillageNote;
  /** The caring needs last told (L3, `needs-told.ts`). */
  readonly needs: readonly NeedTold[];
}

export class VillageKnowledge {
  /** The free house this bot claimed in this run: on every card from then on, so no later card drops the word. */
  claimed: LandCard["claimed"];

  constructor(private readonly deps: VillageDeps, private readonly view: () => KnowledgeView) {}

  wall(): number {
    return (this.deps.wallNow ?? Date.now)();
  }

  isBot(name: string): boolean {
    return !sameOwner(name, this.deps.self) && this.deps.board.isLocal(name);
  }

  /** The houses other bots' cards say they claimed (S3 D6): a claimer need not be a member of this bot's land yet. */
  claimsTold(): DoorClaim[] {
    return this.deps.otherAgents().flatMap((name) => {
      const card = this.deps.board.cardOf(this.deps.self, name);
      return card?.claimed === undefined ? [] : [{ door: card.claimed.door, claimer: card.owner, dimension: card.dimension }];
    });
  }

  /** The members of the land and the pending partner: whose cards are written, and who is told. */
  friendsOfTheLand(): string[] {
    const members = villageMembers(this.deps.memory.areas, this.deps.self);
    const partner = this.view().note.pending?.partner;
    return partner === undefined || members.some((member) => sameOwner(member, partner)) ? members : [...members, partner];
  }

  bandOf(name: string) {
    return band(Math.round(this.deps.rating(name)), this.deps.settings.score.bands);
  }

  /** The best-liked bot at the friend band, by this bot's own ratings (R7), or null. */
  bestFriend(): string | null {
    const candidates = this.candidates().map((candidate) => ({ ...candidate, reachable: true, refusedLately: false, knowsHome: true }));
    const found = offerFor({ member: false, pending: false, hasHome: true, candidates });
    return "partner" in found ? found.partner : null;
  }

  /** The best friend a move may be offered to now, or null (spec D4 "Offered to P about Q"). */
  offerPartner(): string | null {
    const members = villageMembers(this.deps.memory.areas, this.deps.self).length;
    const found = offerFor({ member: members > 0, pending: this.view().note.pending !== null, hasHome: this.deps.memory.home !== null, candidates: this.candidates() });
    return "partner" in found ? found.partner : null;
  }

  /** This bot's own facts about a move with `partner`. */
  facts(partner: string): VillageFacts {
    const { memory, self } = this.deps;
    const members = villageMembers(memory.areas, self);
    const others = members.length;
    // The size a vote reads: a newcomer agreed with a member and not yet signed counts, `partner` itself never.
    const size = this.deps.board.votes.voteSize([self, ...members], partner);
    const land = this.ownLand();
    const best = this.bestFriend();
    return {
      signedHome: memory.home !== null && homeSigned(memory.places, memory.home),
      members: size > 1 ? size : 0,
      pending: this.view().note.pending !== null,
      member: others > 0,
      partnerIsBest: best !== null && sameOwner(best, partner),
      plots: land.farms + land.pens,
      home: land.home,
    };
  }

  ownLand(): VillageLand {
    const plots = this.ownPlots();
    return { home: this.homeKind(), farms: plots.filter((plot) => plot.kind === "farm").length, pens: plots.filter((plot) => plot.kind === "pen").length };
  }

  /** The farms and pens of the members on this bot's land, as its village rows hold them: its card tells them too. */
  private memberPlots(dimension: string): LandCard["plots"] {
    const members = villageMembers(this.deps.memory.areas, this.deps.self);
    return this.deps.memory.areas.flatMap((area) => {
      const plot = area.village === true ? plotOf(area) : undefined;
      if (plot === undefined || plot.kind === "home" || plot.kind === "warehouse" || !members.some((member) => sameOwner(member, area.owner)) || !sameDimension(area, dimension)) return [];
      return [{ kind: plot.kind, centre: plot.centre, owner: area.owner }];
    });
  }

  /** Its own farms and pens: with a home, those of the worked land only (a moved home leaves the old land out). */
  ownPlots(): LandCard["plots"] {
    const { memory, self } = this.deps;
    const home = memory.home;
    const worked = home === null ? null : new Set(workedPlots(memory.areas, self, home.dimension, home).map((plot) => plot.regionId));
    return memory.areas.flatMap((area) => {
      const plot = plotOf(area);
      if (plot === undefined || plot.kind === "home" || plot.kind === "warehouse" || !sameOwner(area.owner, self)) return [];
      if (worked === null ? !sameDimension(area, this.view().dimension) : !worked.has(plot.regionId)) return [];
      return [{ kind: plot.kind, centre: plot.centre, owner: self }];
    });
  }

  /** This bot's card: its home, the member houses it holds and the farms and pens of its home's land, each with its owner; the warehouse and free houses it knows, and the needs it last told. */
  card(): LandCard {
    const { memory, self } = this.deps;
    const home = memory.home;
    const dimension = home?.dimension ?? this.view().dimension;
    const free = freeTold(memory.villageFree, dimension);
    const freeEnded = memory.villageFree.ended;
    const members = villageMembers(memory.areas, self).flatMap((owner) => {
      const door = this.houseDoorOf(owner);
      return door === null ? [] : [{ owner, door }];
    });
    const houses = [...members, ...free.map((house) => ({ owner: house.builder, door: house.door }))];
    const tastes = this.deps.tastes;
    // The warehouse this bot built or was told of goes on in its card (a note with no facing tells none), else one's end.
    const warehouse = memory.villagePlaces ? warehouseTold(memory.villagePlaces) : memory.villageWarehouseEnded;
    const { needs } = this.view();
    return {
      owner: self, dimension, door: home?.door ?? null,
      temporary: this.homeKind() === "temporary", houses, plots: [...this.ownPlots(), ...this.memberPlots(dimension)],
      ...(tastes !== undefined && { tastes }), ...(warehouse !== null && { warehouse }), ...(free.length > 0 && { free }), ...(freeEnded.length > 0 && { freeEnded }),
      ...(this.claimed !== undefined && { claimed: this.claimed }), ...(needs.length > 0 && { needs }),
    };
  }

  /** What is known of a partner's land: its told card, else only that a sign shows a home. */
  landOf(partner: string): VillageLand {
    const card = this.deps.board.cardOf(this.deps.self, partner);
    if (card === null) return { home: this.homeOf(partner) === null ? "none" : "real", farms: 0, pens: 0 };
    const theirs = card.plots.filter((plot) => sameOwner(plot.owner, partner)); // its own, as the move's default counts them
    return {
      home: card.door === null ? "none" : card.temporary ? "temporary" : "real",
      farms: theirs.filter((plot) => plot.kind === "farm").length, pens: theirs.filter((plot) => plot.kind === "pen").length,
    };
  }

  /** The door of a bot's home: its told card's, else its sign claim's, else the house row held of it. */
  homeOf(name: string): Position | null {
    return this.deps.board.cardOf(this.deps.self, name)?.door ?? this.houseDoorOf(name);
  }

  /** The dimension of a bot's `door`, from whichever of those holds that door; undefined when none does. */
  dimensionOf(name: string, door: Position): string | undefined {
    const card = this.deps.board.cardOf(this.deps.self, name);
    if (card?.door && sameCentre(card.door, door)) return card.dimension;
    const claim = this.deps.memory.claims.find((found) => sameOwner(found.owner, name) && found.door !== undefined && sameCentre(found.door, door));
    const row = this.deps.memory.areas.find((area) => area.village === true && sameOwner(area.owner, name) && area.plot?.kind === "home" && sameCentre(area.plot.centre, door));
    const stored = claim?.dimension ?? row?.dimension; // a claim and a row may name it without "minecraft:"
    return stored === undefined ? undefined : `minecraft:${bareDimension(stored)}`;
  }

  private houseDoorOf(name: string): Position | null {
    const { areas, claims } = this.deps.memory;
    const claim = claims.find((found) => sameOwner(found.owner, name) && found.door !== undefined && !isWarehouseDoor(found.door, warehousePlots(areas, found.dimension)));
    if (claim?.door !== undefined) return claim.door;
    // A free house it built is nobody's home: its plot is no door of the builder's.
    const free = this.deps.memory.villageFree.houses.filter((house) => sameOwner(house.builder, name));
    const row = this.deps.memory.areas.find((area) => area.village === true && sameOwner(area.owner, name) && area.plot?.kind === "home" && !free.some((house) => sameCentre(house.door, area.plot!.centre)));
    return row?.plot?.centre ?? null;
  }

  private homeKind(): VillageFacts["home"] {
    const house = this.deps.memory.home?.house;
    if (house === undefined) return "none";
    return isTemporaryHouse(house) ? "temporary" : "real";
  }

  private candidates(): Candidate[] {
    const mine = this.deps.memory.home?.door;
    return this.deps.otherAgents().filter((name) => this.isBot(name)).map((name) => {
      const home = this.homeOf(name);
      return {
        // The shown (rounded) score: two records drift apart by their ages, and a tie is broken by the nearer home.
        name, band: this.bandOf(name), score: Math.round(this.deps.rating(name)),
        homeDistance: home === null || mine === undefined ? null : Math.hypot(home.x - mine.x, home.z - mine.z),
        reachable: this.view().online.has(name.toLowerCase()), refusedLately: this.refusedLately(name),
        knowsHome: home !== null,
      };
    });
  }

  private refusedLately(name: string): boolean {
    const refused = this.view().note.refusedBy;
    return refused !== null && sameOwner(refused.partner, name) && this.wall() - Date.parse(refused.at) < this.deps.settings.offersForgetMinutes * MINUTE_MS;
  }
}
