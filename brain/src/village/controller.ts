// One bot's part in a village move (collaboration S1, spec D3-D4): the offer it is shown and its answer, the note of an
// agreed move, and the land cards it tells and has written. The model chooses to propose, accept, refuse or cancel; this
// code states facts and checks the conditions. What it knows is knowledge.ts, the rows it writes are rows.ts, and what a
// village of three or more adds, a vote on the newcomer (collaboration S4), is join-vote.ts.
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { AgentOptions } from "../agent.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { Activity } from "../activities.ts";
import type { Recalled } from "../memory.ts";
import { acceptProblem, answerOnly, unsaid } from "./answer-line.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { EngineSettings } from "../engine-settings.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import type { Preferences } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { BotRuntime, BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import type { MemberPosition, VillageBoard, VillageOutcome, VillagePeer } from "./board.ts";
import { BuilderFreeHouses, BuilderWarehouse, type VillageFreeHouses, type VillageWarehouse } from "./build-as.ts";
import { NeedPart } from "./errand.ts";
import { JoinVotes } from "./join-vote.ts";
import { VillageKnowledge } from "./knowledge.ts";
import { villageMembers } from "./land.ts";
import type { NeedEnd, Need } from "./need.ts";
import type { HaulNote, HelpNote, NeedJournalEvent } from "./notes.ts";
import type { VillageMove, VillageNote } from "./memory-note.ts";
import { moveHouse } from "./move.ts";
import { acceptRefusal, defaultMover, type VillageFacts, type VillageOffer } from "./offer.ts";
import { acceptHint, PROPOSABLE_LINE, villageFactsText, voteClashText } from "./prompts.ts";
import { VillageRows } from "./rows.ts";
import { needsVote, type Vote } from "./vote.ts";

/** What the controller reads from the bot it belongs to; it reads no other bot's store or memory (ADR-035 point 6). */
export interface VillageDeps {
  readonly self: string;
  readonly settings: Pick<EngineSettings["relations"], "offersForgetMinutes" | "score">;
  readonly board: VillageBoard;
  readonly runtime: BotRuntime;
  readonly memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "villagePlaces" | "villageWarehouseEnded" | "villageFree" | "memorize" | "rememberOwnOutcome">;
  /** How this bot rates another now (its own relation record, drifted). */
  readonly rating: (name: string) => number;
  readonly otherAgents: () => readonly string[];
  readonly journal: (event: Extract<BrainEvent, { kind: "village" }>) => void;
  /** Scores a member that fetched items of a need of this bot (its own relation record). */
  readonly helped?: (partner: string, why: string) => void;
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
  relations: Pick<AgentRelations, "rating" | "recordOwnWhisper" | "helped"> | null,
): VillageController | null {
  if (options.villageBoard === undefined || relations === null) return null;
  return new VillageController({
    self: options.persona.username, settings: options.persona.settings.relations, board: options.villageBoard, runtime: options.runtime, memory,
    tastes: options.persona.preferences,
    rating: (name) => relations.rating(name), otherAgents: () => options.otherAgents.names(),
    helped: (partner, why) => void relations.helped(partner, why).catch((error: unknown) => options.log(`could not score ${partner}'s help: ${String(error)}`)),
    journal: (event) => options.journal?.(event), log: options.log, recordOwnWhisper: relations.recordOwnWhisper,
  });
}

/** The dimension before any status was read: the one a bot with no home is taken to be in. */
const FIRST_DIMENSION = "minecraft:overworld";

/** What a line being sent says about the move: the words to say (none when it is not sent) and whether it goes by whisper. */
export interface VillageLine {
  readonly say: string;
  readonly whisper: boolean;
  /** Set when the line opened a vote: resolves once the voters it asks were whispered. */
  readonly asking?: Promise<void>;
}

export { answerOnly };

/** One bot's village part: it joins the board as its peer (see the file's note). */
export class VillageController implements VillagePeer {
  private state: VillageNote = { pending: null, refusedBy: null };
  /** The players the last status listed (lower case), and where the bot stood then. */
  private online = new Set<string>();
  private lastPosition: Position | null = null;
  private dimension = FIRST_DIMENSION;
  /** The own farms and pens last told to the members. */
  private toldPlots = "";
  /** Members already known on the land: those of the run's first status (told by the start) and those told since. */
  private knownMembers: Set<string> | null = null;
  /** The start told the bots of the board this bot's card: from then on it greets a newcomer with it. */
  private started = false;
  /** Its side of the needs it posted or took (`errand.ts`). */
  private readonly needs: NeedPart;
  private readonly knows: VillageKnowledge;
  private readonly rows: VillageRows;
  private readonly joins: JoinVotes;
  readonly warehouse: VillageWarehouse; // Its part in the village's warehouse (S3): the job, the note and what the members are told of it.
  readonly freeHouses: VillageFreeHouses;

  constructor(private readonly deps: VillageDeps) {
    this.knows = new VillageKnowledge(deps, () => ({ online: this.online, dimension: this.dimension, note: this.state }));
    this.rows = new VillageRows(deps, () => this.tellMembers());
    this.joins = new JoinVotes({
      deps, knows: this.knows, online: () => this.online, note: () => this.state,
      agree: (offer) => this.agree(offer), told: (names) => this.told(names), journal: (event, partner, detail) => this.journal(event, partner, detail),
    });
    [this.warehouse, this.freeHouses] = [new BuilderWarehouse(deps, this.rows, () => this.pendingMove()?.partner ?? null, (stored) => this.tellMembers(stored)), new BuilderFreeHouses(deps, this.rows, (door, builder) => { this.knows.claimed = { door }; this.tellMembers(); if (builder !== undefined) this.told([builder]); })];
    this.needs = new NeedPart(deps, (name) => this.knows.bandOf(name));
    deps.board.join(deps.self, this);
  }

  /** The note as it is now (saved as a memory on each change). */
  note(): VillageNote {
    return this.state;
  }

  /** The note recalled at start (null: none was ever noted), and the "help" and "haul" notes recalled with it. */
  load(note: VillageNote | null, kept?: Pick<Recalled, "help" | "haul">): void {
    this.state = note ?? { pending: null, refusedBy: null };
    this.needs.notes.load(kept);
  }

  // The "help" and "haul" notes (S2b D6, D8) are kept by `kept-notes.ts`, which the need part holds.
  saveHelp(note: HelpNote): void { this.needs.notes.saveHelp(note); }
  saveHaul(note: HaulNote): void { this.needs.notes.saveHaul(note); }
  haulNote(): HaulNote | null { return this.needs.notes.haulNote(); }
  coveredWork(snapshot: BotSnapshot): ReadonlySet<Activity> { return this.needs.coveredWork(snapshot.players); }

  // --- what the chat and goal tiers are shown ---

  /** The village field of a chat call answering `speaker`: absent when nothing about a move is to be said to them. */
  chatInput(speaker: string, snapshot: BotSnapshot): ChatInput["village"] {
    const move = this.moveInput(speaker, snapshot);
    const shown = this.knows.isBot(speaker) ? this.joins.facts(speaker, move) : move;
    const view = { self: this.deps.self, board: this.deps.board, joins: this.joins, facts: (partner: string) => this.knows.facts(partner), stands: (partner: string) => this.stands(partner) };
    return shown && { ...shown, acceptProblem: (aboutElse) => acceptProblem(view, speaker, shown.seenOfferId, aboutElse) };
  }

  /** Whether a move with `speaker` stands: agreed and pending, or its house already on the land. */
  private stands(speaker: string): boolean {
    const pending = this.state.pending;
    return (pending !== null && sameOwner(pending.partner, speaker)) || villageMembers(this.deps.memory.areas, this.deps.self).some((member) => sameOwner(member, speaker));
  }

  /** The move itself, as `speaker` is answered about it: the offer, the agreement or what may be proposed. */
  private moveInput(speaker: string, snapshot: BotSnapshot): ChatInput["village"] {
    this.saw(snapshot);
    if (!this.knows.isBot(speaker)) return undefined;
    const offer = this.deps.board.offerBetween(this.deps.self, speaker);
    if (offer !== null && sameOwner(offer.partner, this.deps.self)) return this.offeredInput(offer, snapshot);
    const pending = this.state.pending;
    if (pending !== null && sameOwner(pending.partner, speaker)) return { facts: this.pendingLine(pending), offered: false };
    if (offer === null && !same(this.knows.offerPartner(), speaker)) return undefined;
    return { facts: [this.factsLine(speaker, this.partnerPosition(speaker, snapshot)), ...(offer === null ? [PROPOSABLE_LINE] : [])].join(" "), offered: false, proposable: offer === null };
  }

  private offeredInput(offer: VillageOffer, snapshot: BotSnapshot): NonNullable<ChatInput["village"]> {
    const hint = acceptHint(this.knows.bandOf(offer.proposer), offer.proposer);
    return {
      facts: this.factsLine(offer.proposer, this.partnerPosition(offer.proposer, snapshot), true),
      offered: true,
      proposer: offer.proposer,
      mover: offer.mover === "partner" ? "me" : "them",
      seenOfferId: offer.id,
      ...(hint !== null && { hint }),
    };
  }

  private pendingLine(pending: VillageMove): string {
    const who = pending.role === "mover" ? "you move beside their land" : "they move beside your land";
    const end = this.heldByVote(pending) ? "The members voted it." : `"village" "cancel" ends it.`;
    return `You and ${pending.partner} agreed to live together: ${who}. ${end}`;
  }

  /**
   * Whether this host is held to an agreement the members voted (spec S4 D4): while the mover still holds it. A mover
   * that dropped it while this host was away leaves nothing to hold to.
   */
  private heldByVote(pending: VillageMove): boolean {
    return pending.role === "host" && pending.voted === true && this.deps.board.movesTo(pending.partner, this.deps.self);
  }

  /**
   * The facts line of spec D5 about `partner`, from its told card (else what a sign tells) and this bot's own land. With an
   * offer of its own open (`proposed`), who moves by default is read from its side ("equal again: the proposer").
   */
  private factsLine(partner: string, fallback: Position | null, proposed = false): string {
    const theirs = this.knows.landOf(partner);
    const mine = this.knows.ownLand();
    const their = this.knows.homeOf(partner) ?? fallback;
    const from = this.deps.memory.home?.door ?? this.lastPosition;
    const blocks = their === null || from === null ? null : Math.round(Math.hypot(their.x - from.x, their.z - from.z));
    const side = (land: typeof theirs, member: boolean) => ({ home: land.home, plots: land.farms + land.pens, member });
    const me = side(mine, villageMembers(this.deps.memory.areas, this.deps.self).length > 0);
    const them = side(theirs, this.deps.board.factsOf(partner, this.deps.self)?.member === true);
    const mover = !proposed ? defaultMover(me, them) : defaultMover(them, me) === "me" ? "them" : "me";
    return villageFactsText(partner, theirs, mine, blocks, mover);
  }

  private partnerPosition(partner: string, snapshot: BotSnapshot): Position | null {
    return snapshot.players.find((player) => sameOwner(player.username, partner))?.position ?? null;
  }

  /** Whether a whisper of `speaker` may be read as part of an offer it made to this bot (it is heard though it names nobody). */
  proposedToMe(speaker: string): boolean {
    const offer = this.deps.board.offerBetween(this.deps.self, speaker);
    return offer !== null && sameOwner(offer.partner, this.deps.self);
  }

  /** The village facts of the goal tier: the move's ({@link moveFacts}) and whether a warehouse is offered. */
  opportunityFacts(snapshot: BotSnapshot): OpportunityFacts["village"] {
    this.saw(snapshot);
    return this.warehouse.offered() ? { ...this.moveFacts(snapshot), warehouse: true } : this.moveFacts(snapshot);
  }

  /** The agreed move (hidden while the partner is offline), else the best friend to talk to. */
  private moveFacts(snapshot: BotSnapshot): OpportunityFacts["village"] {
    const pending = this.state.pending;
    if (pending !== null) return this.online.has(pending.partner.toLowerCase()) ? { pending: { partner: pending.partner, role: pending.role, ...(this.builtForMove(snapshot.dimension) && { built: true }) } } : undefined;
    const partner = this.knows.offerPartner();
    if (partner === null || this.deps.board.offerBetween(this.deps.self, partner) !== null) return undefined;
    return { offered: { partner } };
  }

  /** Whether the mover's house for the move stands: it only needs its claim sign. False for the host. */
  private builtForMove(dimension: string): boolean {
    const move = this.pendingMove();
    const { areas, claims, places, home } = this.deps.memory;
    return move !== null && moveHouse(move, { areas, claims, self: this.deps.self, dimension }, ownHousesOf(places, home)) !== null;
  }

  // --- the answers of the chat tier ---

  /**
   * An accept or a refuse of the offer the call was shown (`seenOfferId`); anything else is left alone. Resolves the
   * decision as it goes on: an accept that the code refuses, or that leaves no move with the speaker, is not said.
   */
  async answer(decision: ChatDecision, speaker: string, seenOfferId: string | undefined, snapshot: BotSnapshot): Promise<ChatDecision> {
    const action = decision.village?.action;
    if ((action !== "accept" && action !== "refuse") || seenOfferId === undefined) return decision;
    this.saw(snapshot);
    const offer = this.deps.board.offerBetween(this.deps.self, speaker);
    let refused = false;
    if (offer === null || offer.id !== seenOfferId || !sameOwner(offer.partner, this.deps.self)) {
      this.deps.log(`village: ${speaker}'s offer changed since it was read: the ${action} is not applied`);
    } else if (decision.acceptRefused !== undefined) {
      this.refuseAccept(offer, decision.acceptRefused); // the call was told why, and wrote this line knowing it
    } else {
      const vote = this.joins.openOn(offer.proposer, this.deps.self);
      if (vote !== undefined) {
        this.joins.cast(vote, action === "accept");
      } else if (action === "refuse") {
        this.deps.board.end(offer.id, this.deps.self, "refused");
        this.journal("refused", offer.proposer);
        return decision;
      } else if (this.joins.votesNow(offer)) {
        await this.joins.openForHost(offer);
      } else {
        refused = !this.accept(offer);
      }
      await this.atStatus(snapshot);
    }
    if (action !== "accept" || (!refused && this.stands(speaker))) return decision;
    this.deps.log(`village: no move with ${speaker} is agreed: the line ${JSON.stringify(decision.say)} is not said`);
    return unsaid(decision);
  }

  /** Accepts the offer when the facts allow it (true), else refuses it and says why. */
  private accept(offer: VillageOffer): boolean {
    const refusal = acceptRefusal(offer, this.knows.facts(offer.proposer));
    if (refusal === null) this.agree(offer);
    else this.refuseAccept(offer, refusal);
    return refusal === null;
  }

  private refuseAccept(offer: VillageOffer, why: string): void {
    this.deps.memory.rememberOwnOutcome(`I did not agree to live together with ${offer.proposer}: ${why}.`);
    this.deps.log(`village: ${offer.proposer}'s offer is refused: ${why}`);
    this.deps.board.end(offer.id, this.deps.self, "refused");
    this.journal("refused", offer.proposer, why);
  }

  /** The offer is agreed: its card is told first and the move noted before the proposer is told. */
  private agree(offer: VillageOffer): void {
    this.told([offer.proposer]);
    this.notePending(offer.mover === "partner" ? "mover" : "host", offer.proposer, offer.voteId !== undefined);
    this.journal("accepted", offer.proposer);
    this.deps.board.accept(offer.id, this.deps.self);
  }

  /** A propose or a cancel, applied when the line is sent: an empty line was told to nobody, so neither applies. */
  speaking(decision: ChatDecision, speaker: string, seenOfferId: string | undefined, snapshot: BotSnapshot): VillageLine {
    const action = decision.village?.action;
    const plain: VillageLine = { say: decision.say, whisper: false };
    if (action === undefined || decision.say.trim() === "" || !this.knows.isBot(speaker)) return plain;
    this.saw(snapshot);
    if (action === "cancel") {
      this.cancel(speaker);
      return plain;
    }
    if (action === "propose") return this.propose(speaker, decision.village?.mover, decision.say);
    // While their join is voted on, an accept or a refuse is this host's vote: its words would tell them (spec S4 D3).
    if (this.joins.openOn(speaker, this.deps.self) !== undefined) return { say: "", whisper: false };
    return seenOfferId === undefined ? plain : { say: decision.say, whisper: true };
  }

  private propose(partner: string, named: "me" | "them" | undefined, say: string): VillageLine {
    if (same(this.deps.board.offerBetween(this.deps.self, partner)?.proposer ?? null, partner)) {
      this.deps.memory.rememberOwnOutcome(this.joins.counted(partner) ? `Your answer on ${partner} is counted: the members are still voting.` : `${partner} already proposed living together: answer with "village" "accept" or "refuse".`);
      return { say, whisper: true };
    }
    if (!same(this.knows.offerPartner(), partner)) {
      this.deps.log(`village: no move can be offered to ${partner} now: the line is a plain one`);
      return { say, whisper: false };
    }
    if (this.deps.board.votes.openVoteOf(this.deps.self) !== undefined) return this.unsent(voteClashText("asker", partner));
    const mine = this.knows.facts(partner);
    const theirs = this.knows.landOf(partner);
    const host = this.deps.board.factsOf(partner, this.deps.self);
    const member = host?.member === true;
    if (member && named === "them") return this.unsent(`${partner} is a member of a village and does not move: propose that you move beside its land.`);
    if (this.joins.refusedBy(partner)) return this.unsent(`${partner}'s village refused you lately: you cannot ask them again yet.`);
    const mover = named ?? defaultMover(mine, { home: theirs.home, plots: theirs.farms + theirs.pens, member });
    const offer: VillageOffer = {
      id: `${this.deps.self}-${partner}-${Math.round(this.knows.wall())}`, proposer: this.deps.self, partner,
      mover: mover === "me" ? "proposer" : "partner", postedAt: this.now(), proposerFacts: mine,
    };
    // An offer already open between the two is answered below: a village grown meanwhile votes at its host's accept.
    if (host !== null && mover === "me" && needsVote(host.members) && this.deps.board.offerBetween(this.deps.self, partner) === null) {
      const opened = this.joins.propose(offer, host, say);
      return "no" in opened ? this.unsent(opened.no) : { say, whisper: true, asking: opened.asking };
    }
    const posted = this.deps.board.propose(offer);
    if (posted === "not_best_friend") {
      this.deps.memory.rememberOwnOutcome(`${partner} does not count you as its closest friend, so it cannot move beside you.`);
      this.save({ ...this.state, refusedBy: { partner, at: new Date(this.knows.wall()).toISOString() } });
      return { say: "", whisper: false };
    }
    if (posted === "posted") {
      this.joins.proposed(offer.id, say);
      this.journal("proposed", partner);
    }
    return { say, whisper: true };
  }

  /** A line that is not sent: nothing was posted, and the bot is told why. */
  private unsent(why: string): VillageLine {
    this.deps.memory.rememberOwnOutcome(why);
    return { say: "", whisper: false };
  }

  /** Ends the open offer between the two, else the agreed move, telling the other side. */
  private cancel(partner: string): void {
    const offer = this.deps.board.offerBetween(this.deps.self, partner);
    if (offer !== null) {
      if (!this.joins.mayCancel(offer)) return;
      this.deps.board.end(offer.id, this.deps.self, "cancelled");
      this.joins.withdraw(offer);
      this.journal("cancelled", partner);
      return;
    }
    const pending = this.state.pending;
    if (pending === null || !sameOwner(pending.partner, partner)) return;
    if (this.heldByVote(pending)) {
      this.deps.memory.rememberOwnOutcome(`The members voted that ${partner} moves beside your land: you cannot cancel it.`);
      return;
    }
    this.endPending("cancelled by me");
    this.deps.board.endMove(this.deps.self, partner);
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
      if (mine) this.acceptedByPartner(offer);
      return;
    }
    if (outcome === "refused" && mine) this.save({ ...this.state, refusedBy: { partner: other, at: new Date(this.knows.wall()).toISOString(), ...this.joins.takeCounts(other) } });
    this.journal(outcome, other);
  }

  members(): string[] {
    return [this.deps.self, ...villageMembers(this.deps.memory.areas, this.deps.self)];
  }

  factsFor(partner: string): VillageFacts {
    return this.knows.facts(partner);
  }

  sees(name: string): boolean {
    return this.online.has(name.toLowerCase());
  }

  movesTo(host: string): boolean {
    return this.state.pending?.role === "mover" && sameOwner(this.state.pending.partner, host);
  }

  voteOpened(vote: Vote): Promise<void> {
    return this.joins.ask(vote);
  }

  voteAnswered(vote: Vote, by: string, yes: boolean): void {
    this.joins.answered(vote, by, yes);
  }

  voteLogged(vote: Vote): void {
    this.joins.closed(vote);
  }

  voteClosed(vote: Vote): void {
    this.joins.act(vote);
  }

  /** My offer was accepted: my own facts are checked again before anything is noted; a fact that changed lapses the move. */
  private acceptedByPartner(offer: VillageOffer): void {
    const role = offer.mover === "proposer" ? "mover" : "host";
    const mine = this.knows.facts(offer.partner);
    const problem = mine.pending ? "waiting on another move"
      : role === "mover" ? (mine.member ? "a member of a village" : mine.partnerIsBest ? null : "not its closest friend any more")
        : !mine.signedHome ? "no signed home" : needsVote(mine.members) && offer.voteId === undefined ? "its village decides by a vote now" : null;
    if (problem !== null) {
      this.deps.log(`village: ${offer.partner} accepted, but the move lapses: ${problem}`);
      this.journal("lapsed", offer.partner, problem);
      this.deps.board.endMove(this.deps.self, offer.partner);
      return;
    }
    this.notePending(role, offer.partner, offer.voteId !== undefined);
    this.journal("accepted", offer.partner);
    this.told([offer.partner]);
  }

  moveEnded(by: string): void {
    if (this.state.pending !== null && sameOwner(this.state.pending.partner, by)) this.endPending(`ended by ${by}`);
  }

  greet(newcomer: string): void {
    if (this.started) this.told([newcomer]);
  }

  needEnded(need: Need, why: NeedEnd): void { this.needs.ended(need, why); }

  stillPartner(name: string): boolean { return this.needs.stillPartner(name); }

  /** A need line of a need this bot posted: it goes to the bot's journal. */
  needJournal(event: NeedJournalEvent): void {
    this.deps.journal(event);
  }

  /** Why a need of this bot ended, by its id, or null when it has not ended (or no end was told). */
  endedWhy(id: string): NeedEnd | null {
    return this.needs.endedWhy(id);
  }

  /** Where the bot stood at its last status, with the dimension it was in; null before the first status. */
  position(): MemberPosition | null {
    return this.lastPosition === null ? null : { ...this.lastPosition, dimension: this.dimension };
  }

  // --- the pending move ---

  private notePending(role: VillageMove["role"], partner: string, voted: boolean): void {
    const own = this.deps.memory.home?.door ?? null;
    const door = role === "mover" ? this.knows.homeOf(partner) : own;
    this.save({ ...this.state, pending: { partner, role, door, at: new Date(this.knows.wall()).toISOString(), ...(role === "mover" && { from: own }), ...(voted && { voted: true as const }) } });
    this.joins.agreed(role, partner);
  }

  /** Ends the pending move. Before its home plot is reserved the mover releases the rows written for it that no claim keeps. */
  private endPending(why: string): void {
    const pending = this.state.pending;
    if (pending === null) return;
    const reserved = pending.role === "mover" && this.rows.homePlotReserved(this.dimension, pending.from ?? null);
    this.save({ ...this.state, pending: null });
    this.joins.ended(pending);
    this.rows.forget();
    this.journal("cancelled", pending.partner, reserved ? `${why}; the house is finished as an ordinary house` : why);
    if (pending.role === "mover" && !reserved) this.rows.releaseMove(this.dimension);
  }

  /** Ends the mover's note: the claim of its new house is written (the host ends its own from the sign it sees). */
  moveDone(door: Position): void {
    const pending = this.state.pending;
    if (pending?.role !== "mover") return;
    this.save({ ...this.state, pending: null });
    this.joins.ended(pending);
    this.journal("moved", pending.partner, placeText(door));
  }

  /** The mover's pending move, partner online or not; null for the host and with no move. `dimension` is the door's, when known. */
  pendingMove(): { partner: string; door: Position | null; dimension?: string; partnerOnline: boolean } | null {
    const pending = this.state.pending;
    if (pending?.role !== "mover") return null;
    const door = pending.door ?? this.knows.homeOf(pending.partner);
    const dimension = door === null ? undefined : this.knows.dimensionOf(pending.partner, door);
    return { partner: pending.partner, door, ...(dimension !== undefined && { dimension }), partnerOnline: this.online.has(pending.partner.toLowerCase()) };
  }

  // --- at each status, and telling ---

  /**
   * What the latest status allows: the host's note ends once the mover's home row is here, the mover's ends when it no
   * longer counts the host a friend, and the members' and partner's told cards are written in their dimension.
   */
  atStatus(snapshot: BotSnapshot): Promise<void> {
    this.saw(snapshot);
    const pending = this.state.pending;
    if (pending?.role === "host" && villageMembers(this.deps.memory.areas, this.deps.self).some((member) => sameOwner(member, pending.partner))) {
      this.save({ ...this.state, pending: null });
      this.joins.ended(pending);
      this.deps.log(`village: ${pending.partner}'s house is on the land: the move is done`);
    }
    if (pending?.role === "mover" && this.knows.bandOf(pending.partner) !== "friend" && !this.rows.homePlotReserved(this.dimension, pending.from ?? null)) {
      this.endPending(`I no longer count ${pending.partner} a friend`);
      this.deps.board.endMove(this.deps.self, pending.partner);
    }
    const written = this.rows.writeCards(snapshot.dimension, () => ({
      owners: this.knows.friendsOfTheLand(), moveTo: this.state.pending?.role === "mover" ? this.state.pending.partner : null,
    }));
    // A member whose house is first written on the land is told this card once; the first status only sets the baseline.
    const members = villageMembers(this.deps.memory.areas, this.deps.self);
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

  /** After a farm step: the members are told again when a farm or pen was added or released. */
  tellIfPlotsChanged(): void {
    if (JSON.stringify(this.knows.ownPlots()) !== this.toldPlots) this.tellMembers();
  }

  /** Reads a status: the players online, the position and the dimension, as the offers and the facts are shown. */
  saw(snapshot: BotSnapshot): void {
    this.online = new Set(snapshot.players.map((player) => player.username.toLowerCase()));
    this.lastPosition = snapshot.position;
    this.dimension = snapshot.dimension;
  }

  private now(): number {
    return (this.deps.now ?? monotonicNow)();
  }

  private save(note: VillageNote): void {
    this.state = note;
    void this.deps.memory.memorize({ kind: "village", ...note });
  }

  private journal(event: Extract<BrainEvent, { kind: "village"; partner: string }>["event"], partner: string, detail?: string): void {
    this.deps.journal({ kind: "village", event, partner, ...(detail !== undefined && { detail }) });
  }
}

function same(found: string | null, name: string): boolean {
  return found !== null && sameOwner(found, name);
}
