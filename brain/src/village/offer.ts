// The village offer rules (collaboration S1, spec D4): when a bot may offer a move beside its best friend, what the other
// side refuses on accept, and who moves by default. Each side judges only the facts it owns: a bot's own state, its own
// score, the signs and cards it has read. No relation band refuses an accept (a model answers that, spec D4). A village
// of three or more takes a newcomer only through an offer its members' vote passed (collaboration S4). And when a bot is
// offered a free house to claim (collaboration S3 D6), whether a claim waits on the members' vote (S4), or a member that
// knows one may invite a friend to it (S3 D5).
import { placeText } from "../../../src/world/place-text.ts";
import { sameCentre } from "../land/plots.ts";
import type { Band } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import type { FreeSign } from "./free-signs.ts";
import { claimRefusedText, DOOR_CLAIMED_TEXT, needsVote } from "./vote.ts";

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
  /** A member that knows a free house and has a signed home: it may invite a friend. */
  readonly invites?: boolean;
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

/**
 * The partner to offer a move to, or the reason none is offered (spec D4 "Offered to P about Q"). A member is offered
 * one only as an invitation: it knows a free house (S3 D5); the other side then moves. A village of three or more is
 * offered it too: its members vote before the friend hears of it (collaboration S4).
 */
export function offerFor(facts: OfferFacts): { partner: string } | { no: string } {
  if ((facts.member && facts.invites !== true) || facts.pending) return { no: "a member, or waiting on a move" };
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

/**
 * Why a member's invitation is not put to its village, or not posted once it passed, or null (spec S4 D1: the checks a
 * vote does not waive). The inviter is the host, its facts are `proposerFacts`; `invited` are the friend's, as it tells them.
 */
export function invitationRefusal(offer: VillageOffer, invited: VillageFacts): string | null {
  if (offer.proposerFacts.pending) return "you are waiting on another move";
  if (!offer.proposerFacts.signedHome) return "your home has no sign yet";
  if (invited.member) return "it is a member of a village";
  if (invited.pending) return "it is waiting on another move";
  return invited.partnerIsBest ? null : "it does not count you as its closest friend";
}

/** What a claim of a free house is offered on (S3 D6), from what the bot keeps and reads (`claim-facts.ts`). */
export interface ClaimFacts {
  /** A move it agreed as the mover and has not made. */
  readonly pendingMover: boolean;
  /** A member of a village. */
  readonly member: boolean;
  /** The doors of the free houses of others it knows, in its dimension. */
  readonly freeDoors: readonly Position[];
  /** A house of its own that is not temporary stands on the village land. */
  readonly realHouseOnLand: boolean;
  /** The door of the claim it began and has not finished, null with none. */
  readonly claimDoor: Position | null;
  /** The doors on the village land where a sign names it and that are no house it knows. */
  readonly namedDoors: readonly Position[];
  /** The free houses a sign offers on the village land (`free-signs.ts`); absent: none read. */
  readonly freeSigns?: readonly FreeSign[];
  /** What the village's votes say of a claim (collaboration S4); absent with no village board: no vote. */
  readonly votes?: ClaimVotes;
}

/** What the village's votes say of a claim of the house at one door by this bot (collaboration S4, spec D1-D6). */
export interface DoorVote {
  /** Another bot holds the door: a claim its village passed, or its open vote. */
  readonly held: boolean;
  /** A claim of this bot's passed its vote. */
  readonly passed: boolean;
  /** A member refused this bot's claim of this door lately, with the numbers of that vote. */
  readonly refused?: { readonly yes: number; readonly no: number };
}

/** The village as a claim of this bot reads it: who decides, and what each door's vote says. */
export interface ClaimVotes {
  /** The members of its village, this bot not counted. */
  readonly size: number;
  /** One of them is a bot of this process: there is someone to ask. */
  readonly askable: boolean;
  of(door: Position): DoorVote;
}

/** The facts that decide a claim of the house at one door. */
export interface ClaimRuleFacts extends DoorVote {
  /** The claim note stands for this door: it was decided before the note was written. */
  readonly begun: boolean;
  readonly pendingMover: boolean;
  /** A sign names this bot at this door, which is not its home. */
  readonly named: boolean;
  readonly member: boolean;
  readonly size: number;
  readonly askable: boolean;
}

/** `voted`: the no is the members' vote. */
export type ClaimRule = "allowed" | "vote" | { readonly no: string; readonly voted?: true };

/**
 * Whether this bot may claim the free house at a door (spec S3 D6, S4 D1): allowed, only by a vote of its village, or
 * not, with why. A newcomer whose move was agreed was accepted by that agreement, and a village of two has none to ask.
 */
export function claimRule(facts: ClaimRuleFacts): ClaimRule {
  if (facts.begun) return "allowed";
  if (facts.held) return { no: DOOR_CLAIMED_TEXT };
  if (facts.pendingMover || facts.named) return "allowed";
  if (!facts.member) return { no: "you are no member of a village and agreed no move: a free house is for its newcomer; do something else" };
  if (!needsVote(facts.size) || !facts.askable || facts.passed) return "allowed";
  return facts.refused === undefined ? "vote" : { no: claimRefusedText(facts.refused), voted: true };
}

/** {@link claimRule} of the house at `door`, from what the bot knows of a claim. */
export function doorRule(facts: ClaimFacts, door: Position): ClaimRule {
  const vote = facts.votes?.of(door) ?? { held: false, passed: false };
  return claimRule({
    ...vote,
    begun: facts.claimDoor !== null && sameCentre(facts.claimDoor, door),
    pendingMover: facts.pendingMover,
    named: facts.namedDoors.some((named) => sameCentre(named, door)),
    member: facts.member,
    size: facts.votes?.size ?? 0,
    askable: facts.votes?.askable === true,
  });
}

/**
 * The doors `claim_house` is offered for, none when it is not offered: a claim begun, to be finished; else the doors a
 * sign names it at; else the free houses, to one that may claim and has no real house on the village land. A door held by
 * another or refused is left out ({@link claimRule}); one a vote decides stays, to ask for it.
 */
export function claimOffered(facts: ClaimFacts): readonly Position[] {
  if (facts.claimDoor !== null) return [facts.claimDoor];
  const signed = (facts.freeSigns ?? []).map((sign) => sign.door);
  const free = facts.realHouseOnLand ? [] : [...facts.freeDoors, ...signed];
  // An old sign with the bot's name must hide no free house: both are offered.
  const doors = [...facts.namedDoors, ...free.filter((door) => !facts.namedDoors.some((named) => sameCentre(named, door)))];
  return doors.filter((door) => typeof doorRule(facts, door) === "string");
}

/**
 * Whether a claim of the first of `doors`, the one the `claim_house` line shows, waits on a vote of the village: the line
 * then asks for the words. Another such door says it needs them when it is sent.
 */
export function claimNeedsVote(facts: ClaimFacts, doors: readonly Position[]): boolean {
  const [first] = doors;
  return first !== undefined && doorRule(facts, first) === "vote";
}

/**
 * The `claim_house` usage line: the first of the doors offered to send, the others beside it; with none, the form.
 * `vote`: the members decide first, and the step carries the words that ask them. The step walks to the door itself
 * (`claim-house.ts`), in the words `build` uses for it.
 */
export function claimUsage(doors: readonly Position[], vote = false): string {
  const [first, ...others] = doors;
  const step = first === undefined ? `"x":<x>,"y":<y>,"z":<z>` : `"x":${first.x},"y":${first.y},"z":${first.z}`;
  const say = vote ? `,"say":"<ask the members>"` : "";
  const more = others.length === 0 ? "" : ` (other such doors: ${others.map(placeText).join("; ")})`;
  const how = vote ? "; the members vote first; it walks there itself" : ": it walks there itself";
  return `{"skill":"claim_house",${step}${say}}  make the house with that door your home${how}${more}`;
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
