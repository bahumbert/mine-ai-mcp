// What a chat says about a village move (collaboration S1, spec D3-D4): what a call is shown about its speaker, and what its
// decision does (accept, refuse, propose, cancel). The model chooses; this code states facts and checks the conditions. The
// note of an agreed move is the controller's (controller.ts; its course is pending-move.ts), a vote is join-vote.ts, what the
// bot knows is knowledge.ts.
import { sameOwner } from "../../../src/world/plots.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { acceptProblem, unsaid } from "./answer-line.ts";
import type { VillageDeps } from "./controller.ts";
import type { InviteVotes } from "./invite-vote.ts";
import type { JoinVotes } from "./join-vote.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import { villageMembers } from "./land.ts";
import type { VillageMove, VillageNote } from "./memory-note.ts";
import type { VoteAsker } from "./vote-asker.ts";
import { acceptRefusal, defaultMover, type VillageFacts, type VillageOffer } from "./offer.ts";
import type { PlayerTalk } from "./player-talk.ts";
import { acceptHint, invitationPutText, inviteRefusedText, noAnswerYetText, playerInviteFactsText, playerStaysText, proposalPutText, PROPOSABLE_LINE, villageFactsText, voteClashText, votesFirstFact } from "./prompts.ts";
import { needsVote } from "./vote.ts";

/** What a line being sent says about the move: the words to say (none when it is not sent) and whether it goes by whisper. */
export interface VillageLine {
  readonly say: string;
  readonly whisper: boolean;
  /** Set when the line opened a vote: resolves once the voters it asks were whispered. */
  readonly asking?: Promise<void>;
  /** Set when code has more to say after the line: given the line's sending, which resolves once it is out. */
  readonly said?: (line: Promise<void>) => void;
}

/** What the talk reads of the village part it belongs to, and what it asks it to do. */
export interface MoveTalkHost {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  /** Casts this bot's answer on a vote it is asked in (a host's yes or no). */
  readonly asker: VoteAsker;
  readonly joins: JoinVotes;
  readonly invites: InviteVotes;
  /** The talk with a player: inviting one is a move proposed (players-in-villages D3). */
  readonly players: Pick<PlayerTalk, "placeFor" | "invite" | "cancelInvitation">;
  readonly note: () => VillageNote;
  readonly save: (note: VillageNote) => void;
  /** Where the bot stood at its last status; null before the first. */
  readonly position: () => Position | null;
  readonly saw: (snapshot: BotSnapshot) => void;
  readonly atStatus: (snapshot: BotSnapshot) => Promise<void>;
  /** Notes the move of an accepted offer and tells both sides. */
  readonly agree: (offer: VillageOffer) => void;
  readonly endPending: (why: string) => void;
  readonly journal: (event: Extract<BrainEvent, { kind: "village"; partner: string }>["event"], partner: string, detail?: string) => void;
}

/** One bot's talk about a move: what each chat call is shown and what its answer does. */
export class MoveTalk {
  constructor(private readonly host: MoveTalkHost) {}

  // --- what the chat tier is shown ---

  /** The village field of a chat call answering `speaker`: absent when nothing about a move is to be said to them. */
  chatInput(speaker: string, snapshot: BotSnapshot): ChatInput["village"] {
    const { deps, knows, joins } = this.host;
    const move = this.moveInput(speaker, snapshot);
    const shown = knows.isBot(speaker) ? joins.facts(speaker, move) : move;
    const view = { self: deps.self, board: deps.board, joins, facts: (partner: string) => knows.facts(partner), stands: (partner: string) => this.stands(partner) };
    // A player offers nothing: there is no yes of this bot's to check.
    if (!knows.isBot(speaker)) return shown;
    return shown && { ...shown, acceptProblem: (aboutElse) => acceptProblem(view, speaker, shown.seenOfferId, aboutElse) };
  }

  /** Whether a move with `speaker` stands: agreed and pending, or its house already on the land. */
  private stands(speaker: string): boolean {
    const { memory, self } = this.host.deps;
    const pending = this.host.note().pending;
    return (pending !== null && sameOwner(pending.partner, speaker)) || villageMembers(memory.areas, self).some((member) => sameOwner(member, speaker));
  }

  /** The move itself, as `speaker` is answered about it: the offer, the agreement or what may be proposed. */
  private moveInput(speaker: string, snapshot: BotSnapshot): ChatInput["village"] {
    const { deps, knows } = this.host;
    this.host.saw(snapshot);
    if (!knows.isBot(speaker)) return this.playerInput(speaker);
    const offer = deps.board.offerBetween(deps.self, speaker);
    if (offer !== null && sameOwner(offer.partner, deps.self)) return this.offeredInput(offer, snapshot);
    const pending = this.host.note().pending;
    if (pending !== null && sameOwner(pending.partner, speaker)) return { facts: this.pendingLine(pending), offered: false };
    if (offer === null && this.host.invites.openOn(speaker) === undefined && !same(knows.offerPartner(), speaker)) return undefined;
    return this.proposerInput(speaker, snapshot, offer);
  }

  /** A player this bot could invite now is one it can propose to; nothing else of a move is said of a player. */
  private playerInput(speaker: string): ChatInput["village"] {
    if (!same(this.host.knows.offerPartner(), speaker)) return undefined;
    return { facts: playerInviteFactsText(speaker, this.host.players.placeFor(speaker)), offered: false, proposable: true };
  }

  /** What may be proposed to `speaker`, with what a member's village does with an invitation of theirs (spec S4 D3). */
  private proposerInput(speaker: string, snapshot: BotSnapshot, offer: VillageOffer | null): NonNullable<ChatInput["village"]> {
    const { invites } = this.host;
    const voting = invites.openOn(speaker) !== undefined;
    const proposable = offer === null && !voting;
    const facts = [
      this.factsLine(speaker, this.partnerPosition(speaker, snapshot)),
      ...(proposable ? [PROPOSABLE_LINE] : []),
      ...(voting || (proposable && invites.tellsMembers(speaker)) ? [votesFirstFact(speaker)] : []),
    ];
    return { facts: facts.join(" "), offered: false, proposable };
  }

  private offeredInput(offer: VillageOffer, snapshot: BotSnapshot): NonNullable<ChatInput["village"]> {
    const hint = acceptHint(this.host.knows.bandOf(offer.proposer), offer.proposer);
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
    const { board, self } = this.host.deps;
    return pending.role === "host" && pending.voted === true && board.movesTo(pending.partner, self);
  }

  /**
   * The facts line of spec D5 about `partner`, from its told card (else what a sign tells) and this bot's own land. With an
   * offer of its own open (`proposed`), who moves by default is read from its side ("equal again: the proposer").
   */
  private factsLine(partner: string, fallback: Position | null, proposed = false): string {
    const { deps, knows } = this.host;
    const theirs = knows.landOf(partner);
    const mine = knows.ownLand();
    const their = knows.homeOf(partner) ?? fallback;
    const from = deps.memory.home?.door ?? this.host.position();
    const blocks = their === null || from === null ? null : Math.round(Math.hypot(their.x - from.x, their.z - from.z));
    const side = (land: typeof theirs, member: boolean) => ({ home: land.home, plots: land.farms + land.pens, member });
    const me = side(mine, villageMembers(deps.memory.areas, deps.self).length > 0);
    const them = side(theirs, deps.board.factsOf(partner, deps.self)?.member === true);
    const mover = !proposed ? defaultMover(me, them) : defaultMover(them, me) === "me" ? "them" : "me";
    const freeHouse = (deps.board.cardOf(deps.self, partner)?.free?.length ?? 0) > 0;
    return villageFactsText(partner, theirs, mine, blocks, mover, freeHouse);
  }

  private partnerPosition(partner: string, snapshot: BotSnapshot): Position | null {
    return snapshot.players.find((player) => sameOwner(player.username, partner))?.position ?? null;
  }

  /** Whether a whisper of `speaker` may be read as part of an offer it made to this bot (it is heard though it names nobody). */
  proposedToMe(speaker: string): boolean {
    const offer = this.host.deps.board.offerBetween(this.host.deps.self, speaker);
    return offer !== null && sameOwner(offer.partner, this.host.deps.self);
  }

  // --- the answers of the chat tier ---

  /**
   * An accept or a refuse of the offer the call was shown (`seenOfferId`); anything else is left alone. Resolves the
   * decision as it goes on: an accept that the code refuses, or that leaves no move with the speaker, is not said.
   */
  async answer(decision: ChatDecision, speaker: string, seenOfferId: string | undefined, snapshot: BotSnapshot): Promise<ChatDecision> {
    const { deps, joins } = this.host;
    const action = decision.village?.action;
    if ((action !== "accept" && action !== "refuse") || seenOfferId === undefined) return decision;
    this.host.saw(snapshot);
    const offer = deps.board.offerBetween(deps.self, speaker);
    let refused = false;
    if (offer === null || offer.id !== seenOfferId || !sameOwner(offer.partner, deps.self)) {
      deps.log(`village: ${speaker}'s offer changed since it was read: the ${action} is not applied`);
    } else if (decision.acceptRefused !== undefined) {
      this.refuseAccept(offer, decision.acceptRefused); // the call was told why, and wrote this line knowing it
    } else {
      const vote = joins.openOn(offer.proposer, deps.self);
      if (vote !== undefined) {
        this.host.asker.cast(vote, action === "accept");
      } else if (action === "refuse") {
        deps.board.end(offer.id, deps.self, "refused");
        this.host.journal("refused", offer.proposer);
        return decision;
      } else if (joins.votesNow(offer)) {
        await joins.openForHost(offer);
      } else {
        refused = !this.accept(offer);
      }
      await this.host.atStatus(snapshot);
    }
    if (action !== "accept" || (!refused && this.stands(speaker))) return decision;
    deps.log(`village: no move with ${speaker} is agreed: the line ${JSON.stringify(decision.say)} is not said`);
    return unsaid(decision);
  }

  /** Accepts the offer when the facts allow it (true), else refuses it and says why. */
  private accept(offer: VillageOffer): boolean {
    const refusal = acceptRefusal(offer, this.host.knows.facts(offer.proposer));
    if (refusal === null) this.host.agree(offer);
    else this.refuseAccept(offer, refusal);
    return refusal === null;
  }

  private refuseAccept(offer: VillageOffer, why: string): void {
    const { deps } = this.host;
    deps.memory.rememberOwnOutcome(`I did not agree to live together with ${offer.proposer}: ${why}.`);
    deps.log(`village: ${offer.proposer}'s offer is refused: ${why}`);
    deps.board.end(offer.id, deps.self, "refused");
    this.host.journal("refused", offer.proposer, why);
  }

  /** The bot among `names` this one's village still votes on inviting: nothing of this bot's is said to it meanwhile. */
  underVote(names: readonly string[]): string | undefined {
    // A player is still talked to and obeyed while the members vote on inviting them (players-in-villages D3).
    return names.find((name) => this.host.knows.isBot(name) && this.host.invites.openOn(name) !== undefined);
  }

  /**
   * The fact to tell when `partner`'s silence is a vote's, no answer yet (collaboration S4): a vote on this bot's own
   * proposal to it is open, or its village votes on inviting this bot, which holds its lines. Null when no vote does.
   */
  silentByVote(partner: string): string | null {
    const { board, self } = this.host.deps;
    if (this.host.invites.openOn(partner) !== undefined) return invitationPutText(partner);
    if (this.host.joins.openOn(self, partner) !== undefined) return proposalPutText(partner);
    const theirs = board.votes.openVoteOf(partner);
    return theirs?.kind === "invite" && sameOwner(theirs.candidate, self) ? noAnswerYetText(partner) : null;
  }

  /** A propose or a cancel, applied when the line is sent: an empty line was told to nobody, so neither applies. */
  speaking(decision: ChatDecision, speaker: string, seenOfferId: string | undefined, snapshot: BotSnapshot): VillageLine {
    const action = decision.village?.action;
    const plain: VillageLine = { say: decision.say, whisper: false };
    if (decision.say.trim() === "") return plain;
    if (!this.host.knows.isBot(speaker)) return this.speakingToPlayer(decision, speaker, snapshot);
    // Under its invitation's vote its words go to the members, not to the friend (spec S4 D3): a cancel ends the vote.
    if (action !== "cancel" && action !== "propose" && this.underVote([speaker]) !== undefined) {
      this.host.deps.log(`village: ${speaker} is not told ${JSON.stringify(decision.say)}: your village still votes on inviting it`);
      return { say: "", whisper: false };
    }
    if (action === undefined) return plain;
    this.host.saw(snapshot);
    if (action === "cancel") {
      // An invitation still voted on was never told to them: its cancel is not said either (spec S4 D4).
      if (this.host.invites.cancel(speaker)) return { say: "", whisper: false };
      this.cancel(speaker);
      return plain;
    }
    if (action === "propose") return this.propose(speaker, decision.village?.mover, decision.say);
    // While their join is voted on, an accept or a refuse is this host's vote: its words would tell them (spec S4 D3).
    if (this.host.joins.openOn(speaker, this.host.deps.self) !== undefined) return { say: "", whisper: false };
    return seenOfferId === undefined ? plain : { say: decision.say, whisper: true };
  }

  /**
   * A line to a player (players-in-villages D3): a proposal invites them, who is the one to move, and a cancel takes it
   * back. They post no offer, so an accept or a refuse reads nothing.
   */
  private speakingToPlayer(decision: ChatDecision, speaker: string, snapshot: BotSnapshot): VillageLine {
    const action = decision.village?.action;
    const plain: VillageLine = { say: decision.say, whisper: false };
    if ((action !== "propose" && action !== "cancel") || !this.host.knows.isNoAgent(speaker)) return plain;
    this.host.saw(snapshot);
    if (action === "cancel") {
      if (this.host.invites.cancel(speaker)) return { say: "", whisper: false };
      this.host.players.cancelInvitation(speaker);
      return plain;
    }
    if (decision.village?.mover === "me") return this.unsent(playerStaysText(speaker));
    return this.host.players.invite(speaker, decision.say);
  }

  private propose(partner: string, named: "me" | "them" | undefined, say: string): VillageLine {
    const { deps, knows, joins } = this.host;
    if (same(deps.board.offerBetween(deps.self, partner)?.proposer ?? null, partner)) {
      deps.memory.rememberOwnOutcome(joins.counted(partner) ? `Your answer on ${partner} is counted: the members are still voting.` : `${partner} already proposed living together: answer with "village" "accept" or "refuse".`);
      return { say, whisper: true };
    }
    if (knows.votedOut(partner)) return this.unsent(inviteRefusedText(partner));
    // A friend invited and voted down was told nothing: its proposal opens no vote and names no refusal (spec S4 D4).
    if (knows.invitationVotedDown(partner)) return this.unsent(voteClashText("candidate", partner));
    // Under their invitation's vote a proposal is not a plain line: they are told nothing before it passes.
    if (this.host.invites.openOn(partner) !== undefined) return this.unsent(voteClashText("asker", partner));
    if (!same(knows.offerPartner(), partner)) {
      deps.log(`village: no move can be offered to ${partner} now: the line is a plain one`);
      return { say, whisper: false };
    }
    if (deps.board.votes.openVoteOf(deps.self) !== undefined) return this.unsent(voteClashText("asker", partner));
    const mine = knows.facts(partner);
    const theirs = knows.landOf(partner);
    const host = deps.board.factsOf(partner, deps.self); // the partner's own facts: it hosts when this bot moves
    const member = host?.member === true;
    if (member && named === "them") return this.unsent(`${partner} is a member of a village and does not move: propose that you move beside its land.`);
    // A member's proposal is an invitation (S3 D5): the other side moves.
    if (mine.member && named === "me") return this.unsent(`You are in a village and do not move: propose that ${partner} moves beside your land.`);
    if (joins.refusedBy(partner)) return this.unsent(`${partner}'s village refused you lately: you cannot ask them again yet.`);
    const mover = named ?? defaultMover(mine, { home: theirs.home, plots: theirs.farms + theirs.pens, member });
    const offer: VillageOffer = {
      id: `${deps.self}-${partner}-${Math.round(knows.wall())}`, proposer: deps.self, partner,
      mover: mover === "me" ? "proposer" : "partner", postedAt: (deps.now ?? monotonicNow)(), proposerFacts: mine,
    };
    // An offer already open between the two is answered below: a village grown meanwhile votes at its host's accept.
    if (host !== null && mover === "me" && needsVote(host.members) && deps.board.offerBetween(deps.self, partner) === null) {
      const opened = joins.propose(offer, host, say);
      return "no" in opened ? this.unsent(opened.no) : { say, whisper: true, asking: opened.asking };
    }
    if (host !== null && this.host.invites.votesOn(partner) && deps.board.offerBetween(deps.self, partner) === null) return this.invite(offer, host, say);
    const posted = deps.board.propose(offer);
    if (posted === "not_best_friend") return this.notTheirBest(partner);
    if (posted === "posted") {
      joins.proposed(offer.id, say);
      this.host.journal(mine.member ? "invited" : "proposed", partner);
    }
    return { say, whisper: true };
  }

  /** A member's proposal in a village that votes: nothing is said to `offer.partner`, the members are asked (spec S4 D3). */
  private invite(offer: VillageOffer, theirs: VillageFacts, say: string): VillageLine {
    if (!theirs.partnerIsBest) return this.notTheirBest(offer.partner);
    const opened = this.host.invites.invite(offer, theirs, say);
    return "no" in opened ? this.unsent(opened.no) : { say: "", whisper: false, asking: opened.asking };
  }

  /** A partner that would have to move counts another closer: nothing is posted, and it is not asked again for a while. */
  private notTheirBest(partner: string): VillageLine {
    this.host.save({ ...this.host.note(), refusedBy: { partner, at: new Date(this.host.knows.wall()).toISOString() } });
    return this.unsent(`${partner} does not count you as its closest friend, so it cannot move beside you.`);
  }

  /** A line that is not sent: nothing was posted, and the bot is told why. */
  private unsent(why: string): VillageLine {
    this.host.deps.memory.rememberOwnOutcome(why);
    return { say: "", whisper: false };
  }

  /** Ends the open offer between the two, else the agreed move, telling the other side. */
  private cancel(partner: string): void {
    const { deps, joins } = this.host;
    const offer = deps.board.offerBetween(deps.self, partner);
    if (offer !== null) {
      if (!joins.mayCancel(offer)) return;
      deps.board.end(offer.id, deps.self, "cancelled");
      joins.withdraw(offer);
      this.host.journal("cancelled", partner);
      return;
    }
    const pending = this.host.note().pending;
    if (pending === null || !sameOwner(pending.partner, partner)) return;
    if (this.heldByVote(pending)) {
      deps.memory.rememberOwnOutcome(`The members voted that ${partner} moves beside your land: you cannot cancel it.`);
      return;
    }
    this.host.endPending("cancelled by me");
    deps.board.endMove(deps.self, partner);
  }
}

function same(found: string | null, name: string): boolean {
  return found !== null && sameOwner(found, name);
}
