// One bot's part in a village move (collaboration S1, spec D3-D4): the note of the village, its place on the board, and
// the land cards it tells and has written. The model chooses to propose, accept, refuse or cancel: what a chat is shown of
// that and what its decision does is move-talk.ts, and the move agreed, from the yes to its end, is pending-move.ts. What
// it knows is knowledge.ts, the rows it writes are rows.ts, and what a village of three or more adds, a vote on the
// newcomer (collaboration S4), is join-vote.ts, or invite-vote.ts when a member invites it.
import { sameOwner } from "../../../src/world/plots.ts";
import type { AgentOptions } from "../agent.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { Activity } from "../activities.ts";
import type { Recalled } from "../memory.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { WeightedNeed } from "../caring.ts";
import type { MemberNeed } from "../caring-finders.ts";
import { memberNeedsFor } from "./care.ts";
import { GoneForGood } from "./gone-for-good.ts";
import type { EngineSettings } from "../engine-settings.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import type { Preferences } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { ownChestFor, type Place } from "../relations/partner-chest.ts";
import type { BotRuntime, BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { MemberPosition, VillageBoard, VillageOutcome, VillagePeer } from "./board.ts";
import { BuilderFreeHouses, type VillageFreeHouses } from "./free-house.ts";
import { BuilderWarehouse, type VillageWarehouse } from "./warehouse-build.ts";
import { ClaimVoting } from "./claim-vote.ts";
import { NeedPart } from "./errand.ts";
import { VillageGifts } from "./gifts.ts";
import { InviteVotes } from "./invite-vote.ts";
import { JoinVotes } from "./join-vote.ts";
import { VillageKnowledge } from "./knowledge.ts";
import { villageMembers, type KinHomes } from "./land.ts";
import { toldChange, toldNeeds, type NeedTold } from "./needs-told.ts";
import type { NeedEnd, Need } from "./need.ts";
import type { HaulNote, HelpNote, NeedJournalEvent } from "./notes.ts";
import type { VillageNote } from "./memory-note.ts";
import { MoveTalk } from "./move-talk.ts";
import { markNeighbours } from "./neighbour-mark.ts";
import { withOlderMembers, withSeenNames } from "./player-evidence.ts";
import { mergeWords, type PlayerWord } from "./player-words.ts";
import type { PendingVillageMove } from "./move.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import { PendingMove } from "./pending-move.ts";
import { VillageRows } from "./rows.ts";
import { VoteAsker } from "./vote-asker.ts";
import type { Vote } from "./vote.ts";

/** What the controller reads from the bot it belongs to; it reads no other bot's store or memory (ADR-035 point 6). */
export interface VillageDeps {
  readonly self: string;
  readonly settings: Pick<EngineSettings["relations"], "offersForgetMinutes" | "goneForGoodMinutes" | "score">;
  readonly board: VillageBoard;
  readonly runtime: BotRuntime;
  readonly memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "villagePlaces" | "villageWarehouseEnded" | "villageFree" | "villageClaim" | "memorize" | "rememberOwnOutcome"> & Partial<Pick<AgentMemory, "pendingMove" | "kinHomes" | "building">>;
  /** How this bot rates another now (its own relation record, drifted). */
  readonly rating: (name: string) => number;
  readonly otherAgents: () => readonly string[];
  readonly journal: (event: Extract<BrainEvent, { kind: "village" }>) => void;
  /** Scores a member that fetched items of a need of this bot (its own relation record). */
  readonly helped?: (partner: string, why: string) => void;
  /** Scores a member's gift to this bot (S3 D9, `gifts.ts`; its own relation record). */
  readonly gifted?: (partner: string, why: string) => void;
  /** Goods of these items reached this bot from a member: its requests to the member for them are paid. */
  readonly paid?: (partner: string, items: readonly string[]) => void;
  readonly log: (line: string) => void;
  /** The persona's own preference lists, carried on the card (absent when it has none). */
  readonly tastes?: Preferences;
  /** Wall clock, for the note's times (kept across restarts). */
  readonly wallNow?: () => number;
  /** The board's monotonic clock, which an offer's posting time is compared with. */
  readonly now?: () => number;
  /** A whisper code sent itself (to a voter): it enters the chat history as the bot's own line. */
  readonly recordOwnWhisper?: (text: string, to: string) => void;
}

/** The village part of an agent on a board; none without a board or with relations off. */
export function createVillage(
  options: Pick<AgentOptions, "villageBoard" | "persona" | "runtime" | "otherAgents" | "journal" | "log">,
  memory: VillageDeps["memory"],
  relations: Pick<AgentRelations, "rating" | "recordOwnWhisper" | "helped" | "gifted" | "paid"> | null,
): VillageController | null {
  if (options.villageBoard === undefined || relations === null) return null;
  return new VillageController({
    self: options.persona.username, settings: options.persona.settings.relations, board: options.villageBoard, runtime: options.runtime, memory,
    tastes: options.persona.preferences,
    rating: (name) => relations.rating(name), otherAgents: () => options.otherAgents.names(),
    helped: (partner, why) => void relations.helped(partner, why).catch((error: unknown) => options.log(`could not score ${partner}'s help: ${String(error)}`)),
    gifted: (partner, why) => void relations.gifted(partner, why).catch((error: unknown) => options.log(`could not score ${partner}'s gift: ${String(error)}`)),
    paid: (partner, items) => void relations.paid(partner, items),
    journal: (event) => options.journal?.(event), log: options.log, recordOwnWhisper: relations.recordOwnWhisper,
  });
}

/** The dimension before any status was read: the one a bot with no home is taken to be in. */
const FIRST_DIMENSION = "minecraft:overworld";

const MINUTE_MS = 60_000;

/** One bot's village part: it joins the board as its peer (see the file's note). */
export class VillageController implements VillagePeer {
  private state: VillageNote = { pending: null, refusedBy: null };
  /** The players the last status listed (lower case), and where the bot stood then. */
  private online = new Set<string>();
  private lastPosition: Position | null = null;
  private lastWorldAge: number | undefined;
  private dimension = FIRST_DIMENSION;
  /** The own farms and pens last told to the members. */
  private toldPlots = "";
  /** The caring needs the card carries (L3); empty until the first goal pick of the run. */
  private toldCaring: readonly NeedTold[] = [];
  /** Members already known on the land: those of the run's first status (told by the start) and those told since. */
  private knownMembers: Set<string> | null = null;
  /** The start told the bots of the board this bot's card: from then on it greets a newcomer with it. */
  private started = false;
  /** Whether the stored note was recalled: until then no player is recorded, so a note not read is never written over. */
  private recalled = false;
  /** The neighbours journaled in this run (lower case). */
  private readonly journaledNeighbours = new Set<string>();
  /** Its side of the needs it posted or took (`errand.ts`). */
  private readonly needs: NeedPart;
  private readonly knows: VillageKnowledge;
  private readonly rows: VillageRows;
  private readonly asker: VoteAsker;
  readonly claimVotes: ClaimVoting; // Its claims of free houses that its village votes on (S4): the step asks, the work tier hears the result.
  private readonly joins: JoinVotes;
  private readonly invites: InviteVotes;
  private readonly move: PendingMove; // The move agreed and not ended.
  readonly talk: MoveTalk; // What a chat is shown about a move and what its decision does.
  readonly warehouse: VillageWarehouse; // Its part in the village's warehouse (S3): the job, the note and what the members are told of it.
  readonly freeHouses: VillageFreeHouses;
  readonly gifts: VillageGifts; // What a member did for it, scored as a gift received (S3 D9).
  private readonly gone: GoneForGood; // Ends what it waits on a bot for, once that bot is gone for good.

  constructor(private readonly deps: VillageDeps) {
    deps.memory.pendingMove = () => this.pendingMove();
    deps.memory.kinHomes = () => this.kinHomes();
    this.knows = new VillageKnowledge(deps, () => ({ online: this.online, dimension: this.dimension, note: this.state, needs: this.toldCaring, claimVotes: this.claimVotes }));
    this.rows = new VillageRows(deps, () => this.tellMembers(), (told) => this.keepWords(told));
    this.asker = new VoteAsker({ deps, online: () => this.online, told: (names) => this.told(names) });
    this.claimVotes = new ClaimVoting(deps);
    this.joins = new JoinVotes({
      deps, asker: this.asker, knows: this.knows, note: () => this.state,
      agree: (offer) => this.move.agree(offer), journal: (event, partner, detail) => this.journal(event, partner, detail),
    });
    this.invites = new InviteVotes({
      deps, knows: this.knows, asker: this.asker, told: (names) => this.told(names),
      journal: (event, partner, detail) => this.journal(event, partner, detail),
    });
    this.move = new PendingMove({
      deps, knows: this.knows, rows: this.rows, joins: this.joins, note: () => this.state, save: (note) => this.save(note),
      online: () => this.online, dimension: () => this.dimension, told: (names) => this.told(names), journal: (event, partner, detail) => this.journal(event, partner, detail),
    });
    this.talk = new MoveTalk({
      deps, knows: this.knows, asker: this.asker, joins: this.joins, invites: this.invites, note: () => this.state, save: (note) => this.save(note),
      position: () => this.lastPosition, saw: (snapshot) => this.saw(snapshot), atStatus: (snapshot) => this.atStatus(snapshot),
      agree: (offer) => this.move.agree(offer), endPending: (why) => this.move.end(why), journal: (event, partner, detail) => this.journal(event, partner, detail),
    });
    this.warehouse = new BuilderWarehouse(deps, this.rows, () => this.pendingMove()?.partner ?? null, (stored) => this.tellMembers(stored));
    this.gifts = new VillageGifts({ self: deps.self, windowMs: deps.settings.offersForgetMinutes * MINUTE_MS, now: deps.now ?? monotonicNow, free: () => deps.memory.villageFree, keepFree: (free) => this.rows.keepFree(free), gifted: (partner, why) => deps.gifted?.(partner, why), paid: (partner, items) => deps.paid?.(partner, items) });
    this.freeHouses = new BuilderFreeHouses(deps, this.rows, () => this.warehouse.isMember(), () => this.outsiders(), (door, builder) => { this.claimVotes.claimed(door); this.knows.claimed = { door }; this.tellMembers(); if (builder !== undefined) { this.told([builder]); this.gifts.claimed(builder, door); } });
    this.needs = new NeedPart(deps, (name) => this.knows.bandOf(name));
    this.gone = new GoneForGood({ deps, note: () => this.state, save: (note) => this.save(note), endPending: (why) => this.move.end(why), dropWarehouse: (ended) => this.rows.dropWarehouse(ended) });
    deps.runtime.setNeighbourRule?.((owner) => this.knows.isNeighbour(owner));
    deps.board.join(deps.self, this);
  }

  /** The note as it is now (saved as a memory on each change). */
  note(): VillageNote {
    return this.state;
  }

  /** The note recalled at start (null: none was ever noted), and the "help" and "haul" notes recalled with it. */
  load(note: VillageNote | null, kept?: Pick<Recalled, "help" | "haul">): void {
    this.state = note ?? { pending: null, refusedBy: null };
    this.recalled = true;
    this.needs.notes.load(kept);
  }

  // The "help" and "haul" notes (S2b D6, D8) are kept by `kept-notes.ts`, which the need part holds.
  saveHelp(note: HelpNote): void { this.needs.notes.saveHelp(note); }
  saveHaul(note: HaulNote): void { this.needs.notes.saveHaul(note); }
  haulNote(): HaulNote | null { return this.needs.notes.haulNote(); }
  journalHaul(event: Extract<BrainEvent, { kind: "village" }>): void { this.deps.journal(event); }
  coveredWork(snapshot: BotSnapshot): ReadonlySet<Activity> { return this.needs.coveredWork(snapshot.players); }
  /** The work the agreed move asks of this bot, which the draw gives the second place (`withAgreed`): building for the mover of a pending move whose partner is in the game; else none. */
  agreedWork(snapshot: BotSnapshot): Activity | null {
    this.saw(snapshot);
    return this.moveFacts(snapshot)?.pending?.role === "mover" ? "building" : null;
  }

  // --- what the goal tier is shown ---

  /** The village facts of the goal tier: the move's ({@link moveFacts}), and what warehouses and free houses offer (S3). */
  opportunityFacts(snapshot: BotSnapshot): OpportunityFacts["village"] {
    this.saw(snapshot);
    const move = this.moveFacts(snapshot);
    const [warehouse, standing, claim] = [this.warehouse.offered(), this.freeHouses.offered(), this.knows.claimDoor()];
    if (!warehouse && standing === null && claim === undefined) return move;
    return { ...move, ...(warehouse && { warehouse: true }), ...(standing !== null && { buildFree: { standing } }), ...(claim !== undefined && { claim }) };
  }

  /** The care offers this bot can make its members: what it can spare for a family a member's card tells it lacks (`memberNeedsFor`). */
  memberNeeds(): readonly MemberNeed[] {
    const board = this.deps.board;
    return memberNeedsFor({ care: board.care, membersOf: (name) => board.membersOf(name), cardOf: (reader, owner) => board.cardOf(reader, owner), present: (reader, member) => board.isLocal(member) && board.sees(reader, member), postedBy: (name) => board.postedBy(name), takingFor: (name) => board.heldBy(name) > 0 }, this.deps.self);
  }

  /** The agreed move (hidden while the partner is offline), else the best friend to talk to, or for a member to invite. */
  private moveFacts(snapshot: BotSnapshot): OpportunityFacts["village"] {
    if (this.state.pending !== null) return this.move.shown(snapshot.dimension);
    const partner = this.knows.offerPartner();
    // An offer already made, or an invitation under vote (one at a time), leaves nothing to hint.
    if (partner === null || this.invites.openOn() !== undefined || this.deps.board.offerBetween(this.deps.self, partner) !== null) return undefined;
    return villageMembers(this.deps.memory.areas, this.deps.self).length > 0 ? { invite: { partner } } : { offered: { partner } };
  }

  // --- the board's calls (VillagePeer) ---

  bestFriend(): string | null {
    return this.knows.bestFriend();
  }

  offerClosed(offer: VillageOffer, outcome: VillageOutcome): void {
    const mine = sameOwner(offer.proposer, this.deps.self);
    const other = mine ? offer.partner : offer.proposer;
    if (mine) this.joins.offerEnded(offer.id);
    if (outcome === "cancelled") this.joins.withdraw(offer);
    if (outcome === "accepted") {
      if (mine) this.move.acceptedByPartner(offer);
      return;
    }
    if (outcome === "refused" && mine) this.save({ ...this.state, refusedBy: { partner: other, at: new Date(this.knows.wall()).toISOString(), ...this.joins.takeCounts(other) } });
    this.journal(outcome, other);
  }

  members(): string[] {
    return [this.deps.self, ...villageMembers(this.deps.memory.areas, this.deps.self)];
  }

  /** The homes that belong with this bot's already, for the house writes (`claimMeetsLand`). */
  kinHomes(): KinHomes {
    return this.knows.kinHomes();
  }

  factsFor(partner: string): VillageFacts {
    return this.knows.facts(partner);
  }

  sees(name: string): boolean {
    return this.online.has(name.toLowerCase());
  }

  worldAge(): number | undefined {
    return this.lastWorldAge;
  }

  movesTo(host: string): boolean {
    return this.state.pending?.role === "mover" && sameOwner(this.state.pending.partner, host);
  }

  gaveUpOn(partner: string): boolean {
    return this.state.gaveUp?.some((name) => sameOwner(name, partner)) ?? false;
  }

  voteOpened(vote: Vote): Promise<void> {
    return this.asker.ask(vote, this.invites.wordsOf(vote.id) ?? this.claimVotes.wordsOf(vote.id) ?? this.joins.wordsOf(vote));
  }

  voteAnswered(vote: Vote, by: string, yes: boolean): void {
    this.asker.answered(vote, by, yes);
  }

  voteLogged(vote: Vote): void {
    this.asker.closed(vote);
    this.joins.keepRefusal(vote);
  }

  voteClosed(vote: Vote): void {
    if (vote.kind === "invite") this.invites.act(vote);
    else if (vote.kind === "claim") this.claimVotes.act(vote);
    else this.joins.act(vote);
  }

  moveEnded(by: string): void {
    if (this.state.pending !== null && sameOwner(this.state.pending.partner, by)) this.move.end(`ended by ${by}`);
  }

  greet(newcomer: string): void {
    if (this.started) this.told([newcomer]);
  }

  needEnded(need: Need, why: NeedEnd): void { this.needs.ended(need, why); }

  stillPartner(name: string): boolean { return this.needs.stillPartner(name); }
  chestFor(from: Place): Promise<Position | null> { return ownChestFor(this.deps.runtime, this.deps.self, from, { whereverIAm: true }); }
  storedBy(storer: string, items: readonly ItemCount[]): void { this.gifts.stored(storer, items); }
  caredFor(carer: string, item: string): void { this.gifts.cared(carer, item); }

  /** A need line of a need this bot posted: it goes to the bot's journal. */
  needJournal(event: NeedJournalEvent): void { this.deps.journal(event); this.needs.journalled(event); }

  /** Why a need of this bot ended, by its id, or null when it has not ended (or no end was told). */
  endedWhy(id: string): NeedEnd | null {
    return this.needs.endedWhy(id);
  }

  /** Where the bot stood at its last status, with the dimension it was in; null before the first status. */
  position(): MemberPosition | null {
    return this.lastPosition === null ? null : { ...this.lastPosition, dimension: this.dimension };
  }

  // --- the pending move (`pending-move.ts`), as the skills and the errands ask of it ---

  moveDone(door: Position): void { this.move.done(door); }
  moveMade(partner: string): Position | null { return this.move.made(partner); }
  pendingMove(): PendingVillageMove | null { return this.move.ofMover(); }
  moveAgreed(): { readonly partner: string; readonly at: number } | null { return this.move.agreed(); }

  // --- at each status, and telling ---

  /**
   * What the latest status allows: the host's note ends once the mover's home row is here, the mover's ends when it no
   * longer counts the host a friend, and the members' and partner's told cards are written in their dimension.
   */
  atStatus(snapshot: BotSnapshot): Promise<void> {
    this.saw(snapshot);
    this.move.atStatus();
    this.gone.atStatus();
    this.invites.dropUnfriended();
    const written = this.rows.writeCards(snapshot.dimension, () => ({
      owners: this.knows.friendsOfTheLand(), moveTo: this.state.pending?.role === "mover" ? this.state.pending.partner : null, claimed: this.knows.claimsTold(),
    }));
    // A member whose house is first written on the land is told this card once; the first status only sets the baseline.
    const members = villageMembers(this.deps.memory.areas, this.deps.self);
    this.noteBuilt(members);
    if (this.knownMembers === null) this.knownMembers = new Set(members);
    for (const member of members) {
      if (this.knownMembers.has(member)) continue;
      this.knownMembers.add(member);
      this.deps.board.tell(this.deps.self, member, this.knows.card());
    }
    return written;
  }

  /**
   * The first status of a run: what it allows, every bot of the board is told this bot's card (one that joins later is
   * greeted with it), and the members are told this bot's land.
   */
  async startRun(snapshot: BotSnapshot): Promise<void> {
    await this.atStatus(snapshot);
    this.started = true;
    this.told(this.deps.otherAgents());
    this.tellMembers();
  }

  /** Tells each other bot of the board among `names` this bot's card (the card of a line said to it). */
  told(names: readonly string[]): void {
    for (const name of new Set(names)) if (this.knows.isBot(name)) this.deps.board.tell(this.deps.self, name, this.knows.card());
  }

  /** Tells the members and the pending partner this bot's card, whether or not they are on the board yet. */
  tellMembers(stored?: readonly ItemCount[]): void {
    this.toldPlots = JSON.stringify(this.knows.ownPlots());
    for (const name of this.knows.friendsOfTheLand()) this.deps.board.tell(this.deps.self, name, { ...this.knows.card(), ...(stored !== undefined && { stored }) });
  }

  /** At a goal pick: the members are told again when the caring needs a member can answer are another set. */
  needsChanged(caring: readonly WeightedNeed[], inventory: BotSnapshot["inventory"]): void {
    const changed = toldChange(this.toldCaring, toldNeeds(caring, inventory));
    if (changed === null) return;
    this.toldCaring = changed;
    this.tellMembers();
  }

  /** After a farm step: the members are told again when a farm or pen was added or released. */
  tellIfPlotsChanged(): void {
    if (JSON.stringify(this.knows.ownPlots()) !== this.toldPlots) this.tellMembers();
  }

  /** Reads a status: the players online, the position and the dimension, as the offers and the facts are shown. */
  saw(snapshot: BotSnapshot): void {
    this.online = new Set(snapshot.players.map((player) => player.username.toLowerCase()));
    this.lastPosition = snapshot.position;
    this.lastWorldAge = snapshot.clock?.worldAge;
    this.dimension = snapshot.dimension;
    this.readPlayers(snapshot.players.map((player) => player.username));
  }

  /** Records who is a player among `listed` (`player-evidence.ts`), then marks the rows held again: a word may lapse too. */
  private readPlayers(listed: readonly string[]): void {
    if (!this.recalled) return;
    const { self, memory } = this.deps;
    const isAgent = (name: string) => this.knows.isAgent(name);
    const older = withOlderMembers(this.state, memory.areas, { self, isAgent }, new Date(this.knows.wall()).toISOString());
    const note = withSeenNames(older, { self, listed, otherAgents: this.deps.otherAgents(), isAgent });
    if (note !== this.state) this.save(note);
    this.markRows();
  }

  /** Marks the neighbours' rows of the list held, in place (the runtime answers with the same marks); a new neighbour is journaled. */
  private markRows(): void {
    const { areas } = this.deps.memory;
    const marked = markNeighbours(areas, (owner) => this.knows.isNeighbour(owner));
    if (marked.some((area, index) => area !== areas[index])) areas.splice(0, areas.length, ...marked);
    for (const { neighbour, owner } of marked) {
      if (neighbour !== true || this.journaledNeighbours.has(owner.toLowerCase())) continue;
      this.journaledNeighbours.add(owner.toLowerCase());
      this.journal("neighbour", owner);
    }
  }

  /**
   * The words of players a card tells (spec players-in-villages D2), merged with those kept that still hold; the rows are
   * marked and the members told again only when a word changed.
   */
  private keepWords(told: readonly PlayerWord[]): void {
    const held = this.knows.liveWords();
    const words = mergeWords(held, told);
    if (JSON.stringify(words) !== JSON.stringify(held)) this.keepPlayers(words);
  }

  /** Keeps a yes as built once its house makes the player a member: it never lapses then. */
  private noteBuilt(members: readonly string[]): void {
    const words = this.knows.liveWords();
    const isNewlyBuilt = (word: PlayerWord) => word.answer === "yes" && word.built !== true && members.some((member) => sameOwner(member, word.name));
    const built = words.filter(isNewlyBuilt);
    if (built.length === 0) return;
    this.keepPlayers(words.map((word) => (built.includes(word) ? { ...word, built: true } : word)));
    for (const { name } of built) this.journal("player_built", name);
  }

  private keepPlayers(players: readonly PlayerWord[]): void {
    this.save({ ...this.state, players });
    this.markRows();
    this.tellMembers();
  }

  /** The players the last status listed who are neither this bot nor a member of its village (a free house's taker, S3 D4). */
  private outsiders(): number {
    const self = this.deps.self.toLowerCase();
    const members = new Set(villageMembers(this.deps.memory.areas, this.deps.self).map((member) => member.toLowerCase()));
    return [...this.online].filter((name) => name !== self && !members.has(name)).length;
  }

  private save(note: VillageNote): void {
    this.state = note;
    void this.deps.memory.memorize({ kind: "village", ...note });
  }

  private journal(event: Extract<BrainEvent, { kind: "village"; partner: string }>["event"], partner: string, detail?: string): void {
    this.deps.journal({ kind: "village", event, partner, ...(detail !== undefined && { detail }) });
  }
}
