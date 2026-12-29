// What one bot knows for a village move (collaboration S1, spec D3-D4): its own land and facts, the others' land as told or
// seen, and whom it may ask. It reads only; the controller (controller.ts) decides and writes.
import { meetsPlot, plotBox, plotHalf, plotHalfOf, sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { isTemporaryHouse } from "../building/house-facts.ts";
import { bareDimension, plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { band } from "../relations/score.ts";
import type { Position } from "../runtime-client.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { homesOfCard, type LandCard } from "./card.ts";
import type { VillageClaimVotes } from "./claim-vote.ts";
import type { VillageDeps } from "./controller.ts";
import type { DoorClaim } from "./handover.ts";
import { homeSigned, isDoorRow, isVillagePlot, isWarehouseDoor, landRows, onVillageLand, villageMembers, warehousePlots, workedPlots, type KinHomes } from "./land.ts";
import type { VillageNote } from "./memory-note.ts";
import type { NeedTold } from "./needs-told.ts";
import { freeTold, warehouseTold } from "./places-note.ts";
import { liveWords, wordOf, type PlayerWord } from "./player-words.ts";
import { claimOffered, offerFor, type Candidate, type ClaimFacts, type VillageFacts } from "./offer.ts";
import type { VillageLand } from "./prompts.ts";
import { needsVote } from "./vote.ts";

const MINUTE_MS = 60_000;

const same = (found: string | null, name: string): boolean => found !== null && sameOwner(found, name);

const here = (place: { readonly dimension?: string }, dimension: string): boolean =>
  place.dimension === undefined || sameDimensionName(place.dimension, dimension);

/**
 * Whether a house of its own that is not temporary stands on the village land of `dimension`: joined to it, or its home
 * plot's ground meeting a village plot (a house whose home plot the store refused has no row at its door, and a bot that
 * has just claimed it would be offered a second one).
 */
function hasRealHouseOnLand(memory: Pick<VillageDeps["memory"], "areas" | "home" | "places">, self: string, dimension: string): boolean {
  const plots = landRows(memory.areas, self, dimension).filter((plot) => isVillagePlot(memory.areas, plot));
  return ownHousesOf(memory.places, memory.home).some(({ house }) => house !== undefined && here(house, dimension) && !isTemporaryHouse(house) &&
    (onVillageLand(memory.areas, self, dimension, house.door) || plots.some((plot) => meetsPlot(plotBox("home", house.door), plot))));
}

/** What a claim is judged on (`claimOffered`, `claimRule`) from what the bot keeps; the store's signs and the votes add to it. */
export function memoryClaimFacts(memory: Pick<VillageDeps["memory"], "areas" | "home" | "places" | "villageFree" | "villageClaim">, self: string, dimension: string, pendingMover: boolean): Omit<ClaimFacts, "namedDoors" | "freeSigns"> {
  const begun = memory.villageClaim;
  return {
    pendingMover,
    // A mover holds its host's rows before its own house is on the land: no member yet.
    member: !pendingMover && villageMembers(memory.areas, self).length > 0,
    freeDoors: freeTold(memory.villageFree, dimension).filter((house) => !sameOwner(house.builder, self)).map((house) => house.door),
    realHouseOnLand: hasRealHouseOnLand(memory, self, dimension),
    claimDoor: begun !== null && here(begun, dimension) ? begun.door : null,
  };
}

/** What the latest status and the note say now. */
export interface KnowledgeView {
  /** The players the last status listed (lower case). */
  readonly online: ReadonlySet<string>;
  /** The same names as the game lists them. */
  readonly listed: readonly string[];
  readonly dimension: string;
  readonly note: VillageNote;
  /** The caring needs last told (L3, `needs-told.ts`). */
  readonly needs: readonly NeedTold[];
  /** The claim votes of this bot (collaboration S4). */
  readonly claimVotes: VillageClaimVotes;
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

  /** Whether `name` is an agent, in any case: a bot of the board, or one the launcher names (players-in-villages D1). */
  isAgent(name: string): boolean {
    return this.deps.board.isLocal(name) || this.deps.otherAgents().some((other) => sameOwner(other, name));
  }

  /** Whether the note keeps words of players: not before it is recalled, nor before an older world's members are read. */
  keepsPlayers(): boolean {
    return this.view().note.players !== undefined;
  }

  /** Whether `name` may be a player: not this bot, and no agent now or ever seen (D1). That the game lists them is the caller's to know. */
  isNoAgent(name: string): boolean {
    const isName = (other: string) => sameOwner(other, name);
    return !isName(this.deps.self) && !this.isAgent(name) && !(this.view().note.knownAgents ?? []).some(isName);
  }

  /**
   * Whether a house of `owner` makes a neighbour (D1): a player on positive evidence, never an agent, with no live yes.
   * None while the note keeps no players: an older world's player members are not known yet.
   */
  isNeighbour(owner: string): boolean {
    const { players, seenPlayers = [] } = this.view().note;
    if (players === undefined || !this.isNoAgent(owner) || !seenPlayers.some((name) => sameOwner(name, owner))) return false;
    return wordOf(this.liveWords(), owner)?.answer !== "yes";
  }

  /** The words of players that still hold (D2), of `words`: by default those the note keeps. */
  liveWords(words: readonly PlayerWord[] = this.view().note.players ?? []): PlayerWord[] {
    const { offersForgetMinutes, goneForGoodMinutes } = this.deps.settings;
    return liveWords(words, this.wall(), { noMs: offersForgetMinutes * MINUTE_MS, yesMs: goneForGoodMinutes * MINUTE_MS });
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

  /** The homes that belong with this bot's besides its village rows: a pending move's partner's, and those the cards of its members and partner list. */
  kinHomes(): KinHomes {
    const listed = this.friendsOfTheLand().flatMap((owner) => {
      const card = this.deps.board.cardOf(this.deps.self, owner);
      return card === null ? [] : homesOfCard(card);
    });
    return { partner: this.view().note.pending?.partner ?? null, listed };
  }

  bandOf(name: string) {
    return band(Math.round(this.deps.rating(name)), this.deps.settings.score.bands);
  }

  /** The best-liked bot, or player this bot could invite, at the friend band, by its own ratings (R7), or null. */
  bestFriend(): string | null {
    const candidates = this.candidates().map((candidate) => ({ ...candidate, reachable: true, refusedLately: false, knowsHome: true }));
    const found = offerFor({ member: false, pending: false, hasHome: true, candidates });
    return "partner" in found ? found.partner : null;
  }

  /**
   * The best friend a move may be offered to now, or null (spec D4 "Offered to P about Q"; a member's is an invitation,
   * S3 D5). A player is invited only as the best friend of all, and nothing is offered while one's invitation is open
   * (players-in-villages D3).
   */
  offerPartner(): string | null {
    if (this.invitingAPlayer()) return null;
    const members = villageMembers(this.deps.memory.areas, this.deps.self);
    const member = members.length > 0;
    const freeHouse = member && this.mayInvite();
    const best = this.bestFriend();
    const all = this.candidates().filter(({ name }) => this.isBot(name) || same(best, name));
    // An invitation goes to a bot with no village of its own, and a member never moves; a player needs no free house.
    const candidates = !member ? all : all.filter(({ name }) => !members.some((other) => sameOwner(other, name)) &&
      this.deps.board.membersOf(name).length <= 1 && (freeHouse || !this.isBot(name)));
    const invites = freeHouse || (member && candidates.some(({ name }) => !this.isBot(name)));
    const found = offerFor({ member, pending: this.view().note.pending !== null, hasHome: this.deps.memory.home !== null, invites, candidates });
    return "partner" in found ? found.partner : null;
  }

  /** Whether this bot agreed to move to another's land. */
  movingAway(): boolean {
    return this.view().note.pending?.role === "mover";
  }

  /** Whether this bot has an invitation of a player out, or its village is voting on one. */
  private invitingAPlayer(): boolean {
    const { board, self } = this.deps;
    if (board.playerInvites.by(self) !== undefined) return true;
    const vote = board.votes.openVoteOf(self);
    return vote?.kind === "invite" && this.isNoAgent(vote.candidate);
  }

  /**
   * Whether taking `player` in is this village's vote (players-in-villages D4): three members or more, with another bot
   * of this brain to ask. A bot whose other members are players answers alone.
   */
  votesOnPlayer(player: string): boolean {
    const { board, self } = this.deps;
    return needsVote(this.facts(player).members) && board.membersOf(self).some((name) => this.isBot(name));
  }

  /** A member invites once it knows a free house in this dimension and its home is signed. */
  private mayInvite(): boolean {
    return this.signedHome() && freeTold(this.deps.memory.villageFree, this.view().dimension).length > 0;
  }

  /** Whether the village refused to take `name` by a vote this bot was asked in, lately: it invites it to nothing (spec S4 D4). */
  votedOut(name: string): boolean {
    return this.deps.board.votes.refusedLately(name, this.deps.self, (this.deps.now ?? monotonicNow)());
  }

  /**
   * Whether `host`'s village (the host, or a member it asked) voted down this bot's invitation lately: this bot was told
   * nothing of it, and proposes to none of them until `offersForgetMinutes` (spec S4 D4).
   */
  invitationVotedDown(host: string): boolean {
    const { board, self } = this.deps;
    const now = (this.deps.now ?? monotonicNow)();
    return [host, ...board.membersOf(host)].some((member) => board.votes.invitationRefused(self, member, now));
  }

  /**
   * The door `claim_house` would be offered for as news, from what the bot keeps (`claimOffered`); undefined with none, or
   * while a claim vote of its own is open (S4 D5). The signs that only the store holds are left to the work tier, which
   * reads them.
   */
  claimDoor(): Position | undefined {
    if (this.deps.board.votes.openVoteOf(this.deps.self)?.kind === "claim") return undefined;
    const { dimension, note, claimVotes } = this.view();
    return claimOffered({ ...memoryClaimFacts(this.deps.memory, this.deps.self, dimension, note.pending?.role === "mover"), namedDoors: [], votes: claimVotes.facts() })[0];
  }

  private signedHome(): boolean {
    const { memory } = this.deps;
    return memory.home !== null && homeSigned(memory.places, memory.home);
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
      signedHome: this.signedHome(),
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
      // A seen row is never relayed as told: its owner is what this bot saw, not what the member's card said.
      const plot = area.village === true && area.seen !== true ? plotOf(area) : undefined;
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
      return door === null ? [] : [{ owner, door, ...(this.isSmallHeld(owner, door) && { small: true as const }) }];
    });
    const houses = [...members, ...free.map((house) => ({ owner: house.builder, door: house.door }))];
    const tastes = this.deps.tastes;
    // The warehouse this bot built or was told of goes on in its card (a note with no facing tells none), and those ended.
    const warehouse = memory.villagePlaces ? warehouseTold(memory.villagePlaces) : null;
    const warehouseEnded = memory.villageWarehouseEnded;
    const { needs } = this.view();
    const players = this.liveWords();
    return {
      owner: self, dimension, door: home?.door ?? null,
      temporary: this.homeKind() === "temporary", houses, plots: [...this.ownPlots(), ...this.memberPlots(dimension)],
      ...(home?.house.starter === true && { small: true as const }),
      ...(tastes !== undefined && { tastes }), ...(warehouse !== null && { warehouse }), ...(warehouseEnded.length > 0 && { warehouseEnded }), ...(free.length > 0 && { free }), ...(freeEnded.length > 0 && { freeEnded }),
      ...(this.claimed !== undefined && { claimed: this.claimed }), ...(needs.length > 0 && { needs }), ...(players.length > 0 && { players }),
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

  /** Whether the home plot held of `name` on `door` is a small one: a card or its own build told it, never a sign. */
  private isSmallHeld(name: string, door: Position): boolean {
    return this.deps.memory.areas.some((area) => area.plot?.kind === "home" && sameOwner(area.owner, name) && sameCentre(area.plot.centre, door) && plotHalfOf(area) < plotHalf("home"));
  }

  /**
   * The door of a bot's house, whatever order its signs come in: a member that moved has two, the old one still standing.
   * A signed door a village home row is held on, else that row's (a member never moves; a card may be older than a
   * move), else the door its own card tells, else any signed door.
   */
  private houseDoorOf(name: string): Position | null {
    const card = this.deps.board.cardOf(this.deps.self, name);
    const { areas, claims, villageFree } = this.deps.memory;
    // A free house it built is nobody's home: its plot is no door of the builder's.
    const free = villageFree.houses.filter((house) => sameOwner(house.builder, name));
    const held = areas.filter((area) => area.village === true && sameOwner(area.owner, name) && !free.some((house) => isDoorRow(area, house.door)));
    const doors = claims.flatMap((found) => (sameOwner(found.owner, name) && found.door !== undefined && !isWarehouseDoor(found.door, warehousePlots(areas, found.dimension)) ? [found.door] : []));
    const plotDoor = held.find((area) => area.plot?.kind === "home")?.plot?.centre;
    const told = card !== null && !card.temporary ? card.door : null;
    return doors.find((door) => held.some((area) => isDoorRow(area, door))) ?? plotDoor ?? told ?? doors[0] ?? null;
  }

  private homeKind(): VillageFacts["home"] {
    const house = this.deps.memory.home?.house;
    if (house === undefined) return "none";
    return isTemporaryHouse(house) ? "temporary" : "real";
  }

  private candidates(): Candidate[] {
    return [...this.botCandidates(), ...this.playerCandidates()];
  }

  /**
   * The players in the game this bot could invite (players-in-villages D3 "Candidate"): it has a signed home and no
   * pending move, holds no word of them, knows of no invitation of them or vote on them, was not voted down on them, and
   * they are no member.
   */
  private playerCandidates(): Candidate[] {
    const { listed, note } = this.view();
    if (!this.keepsPlayers() || note.pending !== null || !this.signedHome()) return [];
    const { board, memory, self } = this.deps;
    const members = villageMembers(memory.areas, self);
    const words = this.liveWords();
    const invitable = (name: string): boolean => wordOf(words, name) === undefined && !this.votedOut(name) &&
      board.playerInvites.of(name) === undefined && board.votes.openVoteOn(name) === undefined && !members.some((member) => sameOwner(member, name));
    return listed.filter((name) => this.isNoAgent(name) && invitable(name)).map((name) => ({
      name, band: this.bandOf(name), score: Math.round(this.deps.rating(name)),
      homeDistance: null, reachable: true, refusedLately: false, knowsHome: false,
    }));
  }

  private botCandidates(): Candidate[] {
    const mine = this.deps.memory.home?.door;
    return this.deps.otherAgents().filter((name) => this.isBot(name)).map((name) => {
      const home = this.homeOf(name);
      return {
        // The shown (rounded) score: two records drift apart by their ages, and a tie is broken by the nearer home.
        name, band: this.bandOf(name), score: Math.round(this.deps.rating(name)),
        homeDistance: home === null || mine === undefined ? null : Math.hypot(home.x - mine.x, home.z - mine.z),
        reachable: this.view().online.has(name.toLowerCase()), refusedLately: this.refusedLately(name) || this.votedOut(name) || this.invitationVotedDown(name),
        knowsHome: home !== null,
      };
    });
  }

  private refusedLately(name: string): boolean {
    const refused = this.view().note.refusedBy;
    return refused !== null && sameOwner(refused.partner, name) && this.wall() - Date.parse(refused.at) < this.deps.settings.offersForgetMinutes * MINUTE_MS;
  }
}
