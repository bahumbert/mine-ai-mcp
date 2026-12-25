// The village offer rules (collaboration S1, spec D4): when a bot may offer a move beside its best friend, what the other
// side refuses on accept, and who moves by default. Each side judges only the facts it owns: a bot's own state, its own
// score, the signs and cards it has read. No relation band refuses an accept (a model answers that, spec D4). A village
// of three or more takes a newcomer only through an offer its members' vote passed (collaboration S4).
import type { Band } from "../relations/types.ts";
import { needsVote } from "./vote.ts";

/** One side's facts as a move is judged: its signed home, its village, its own pending agreement, its plots, its home. */
export interface VillageFacts {
  /** Its home is signed (a sign of the home is written): the host must have one. */
  readonly signedHome: boolean;
  /** Members of its village (0 when it has none). */
  readonly members: number;
  /** It waits on an agreement in either role. */
  readonly pending: boolean;
  /** It is a member of a village. */
  readonly member: boolean;
  /** It counts the other bot as its best friend (its own fact, never read from the other side). */
  readonly partnerIsBest: boolean;
  /** Its farms and pens. */
  readonly plots: number;
  readonly home: "none" | "temporary" | "real";
}

/** A posted move: the proposer's id is the offer's id; `mover` names who moves; `proposerFacts` are its facts at posting. */
export interface VillageOffer {
  readonly id: string;
  readonly proposer: string;
  readonly partner: string;
  readonly mover: "proposer" | "partner";
  /** Monotonic time of posting (`monotonicNow()`). */
  readonly postedAt: number;
  readonly proposerFacts: VillageFacts;
  /** The join vote that passed this offer (set only by that pass): a village of three or more accepts no other. */
  readonly voteId?: string;
}

/**
 * A bot the proposer knows, as offerFor reads it. A member may be asked (its village votes); a friend's own pending move
 * is not known here: its facts are checked when the proposal is made or accepted.
 */
export interface Candidate {
  readonly name: string;
  readonly band: Band;
  readonly score: number;
  /** Distance to its known home, null when the home is not known. */
  readonly homeDistance: number | null;
  /** On the board and online. */
  readonly reachable: boolean;
  /** It refused us within `offersForgetMinutes`. */
  readonly refusedLately: boolean;
  /** We know its home (a sign or a card). */
  readonly knowsHome: boolean;
}

export interface OwnFacts {
  readonly member: boolean;
  readonly pending: boolean;
  readonly hasHome: boolean;
}

/** The candidates in board order. */
export interface OfferFacts extends OwnFacts {
  readonly candidates: readonly Candidate[];
}

/** The best-liked friend among the friend band: highest score, then the nearer known home, then board order. */
function bestFriend(candidates: readonly Candidate[]): Candidate | null {
  let best: Candidate | null = null;
  for (const candidate of candidates) {
    if (candidate.band !== "friend") continue;
    if (best === null || candidate.score > best.score) best = candidate;
    else if (candidate.score === best.score && nearer(candidate, best)) best = candidate;
  }
  return best;
}

function nearer(a: Candidate, b: Candidate): boolean {
  if (a.homeDistance === null) return false;
  return b.homeDistance === null || a.homeDistance < b.homeDistance;
}

/** The partner to offer a move to, or the reason none is offered (spec D4 "Offered to P about Q"). */
export function offerFor(facts: OfferFacts): { partner: string } | { no: string } {
  if (facts.member || facts.pending) return { no: "a member, or waiting on a move" };
  const best = bestFriend(facts.candidates);
  if (best === null) return { no: "no friend at the friend band" };
  if (!best.reachable) return { no: "not on the board or offline" };
  if (best.refusedLately) return { no: "it refused lately" };
  if (!facts.hasHome && !best.knowsHome) return { no: "neither home is known" };
  return { partner: best.name };
}

/**
 * The accepter's refusal of an offer, or null to accept. The accepter is the partner: `mine` are its facts. The mover is
 * the side that moves; the host is the other. A village of three or more accepts only an offer its vote passed.
 */
export function acceptRefusal(offer: VillageOffer, mine: VillageFacts): string | null {
  const refusal = joinRefusal(offer, mine);
  if (refusal !== null) return refusal;
  const host = offer.mover === "proposer" ? mine : offer.proposerFacts;
  return needsVote(host.members) && offer.voteId === undefined ? "the members of that village decide it by a vote" : null;
}

/** What refuses a move whatever the village's size (the checks a passed vote does not waive), or null. */
export function joinRefusal(offer: VillageOffer, mine: VillageFacts): string | null {
  const mover = offer.mover === "proposer" ? offer.proposerFacts : mine;
  const host = offer.mover === "proposer" ? mine : offer.proposerFacts;
  if (mine.pending) return "you are waiting on another move: answer or end it first";
  if (!host.signedHome) return "the host has no signed home: it needs a sign first";
  if (mover.member || mover.pending) return "the mover is a member, or waiting on another move: it must finish that first";
  if (!mover.partnerIsBest) return "the mover does not count the host as its closest friend: nothing to do now";
  return null;
}

/** What a proposer that moves is answered before a vote is opened, from the host's facts as the host told them; or null. */
export function proposalRefusal(offer: VillageOffer, host: VillageFacts): string | null {
  return host.pending ? "it is waiting on another move" : joinRefusal(offer, host);
}

/** A side of a move as `defaultMover` reads it; `member`: it is a member of a village. */
export type MoverSide = Pick<VillageFacts, "home" | "plots"> & { readonly member?: boolean };

/**
 * Who moves when nobody names it (spec D4 "Who moves"): a member never does; then the one without a home when only one
 * has a home; else the one with fewer plots; with equal plots, the temporary house moves before the real one; equal
 * again, the proposer.
 */
export function defaultMover(mine: MoverSide, theirs: MoverSide): "me" | "them" {
  if (mine.member === true) return "them";
  if (theirs.member === true) return "me";
  const mineHome = mine.home !== "none";
  const theirsHome = theirs.home !== "none";
  if (mineHome !== theirsHome) return mineHome ? "them" : "me";
  if (mine.plots !== theirs.plots) return mine.plots < theirs.plots ? "me" : "them";
  if (mine.home !== theirs.home) return mine.home === "temporary" ? "me" : "them";
  return "me";
}
