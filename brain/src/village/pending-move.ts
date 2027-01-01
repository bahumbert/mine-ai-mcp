// One bot's pending move of a village agreement (collaboration S1, spec D3-D4): the note of it, from the yes to the
// claim of the new house or its cancel, and what the goal tier and the skills are shown of it. The controller owns the
// village note and passes it in; the change of home itself is move.ts.
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import type { Position } from "../runtime-client.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import type { VillageDeps } from "./controller.ts";
import type { JoinVotes } from "./join-vote.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import { villageMembers } from "./land.ts";
import type { VillageMove, VillageNote } from "./memory-note.ts";
import { moveDoorStep, moveHouse } from "./move-house.ts";
import type { PendingVillageMove } from "./move.ts";
import type { VillageOffer } from "./offer.ts";
import type { VillageRows } from "./rows.ts";
import { needsVote } from "./vote.ts";

/** What the pending move reads and calls of the controller it is a part of. */
export interface PendingMoveParts {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  readonly rows: VillageRows;
  readonly joins: JoinVotes;
  readonly note: () => VillageNote;
  readonly save: (note: VillageNote) => void;
  /** The players the last status listed (lower case). */
  readonly online: () => ReadonlySet<string>;
  /** The dimension of the last status. */
  readonly dimension: () => string;
  readonly told: (names: readonly string[]) => void;
  readonly journal: (event: "accepted" | "cancelled" | "lapsed" | "moved", partner: string, detail?: string) => void;
}

export class PendingMove {
  /** The move the mover made last, with its partner and the door it made at, until a new move is noted (plan 2026-12-23-collab-s1-move-in Task 9m). */
  private madeMove: { readonly partner: string; readonly door: Position } | null = null;
  /** When the pending move was noted (`monotonicNow`); null for a note kept across a restart. */
  private notedAt: number | null = null;

  constructor(private readonly parts: PendingMoveParts) {}

  /** The offer is agreed: its card is told first and the move noted before the proposer is told. */
  agree(offer: VillageOffer): void {
    const { deps } = this.parts;
    this.parts.told([offer.proposer]);
    this.notePending(offer.mover === "partner" ? "mover" : "host", offer.proposer, offer.voteId !== undefined);
    this.parts.journal("accepted", offer.proposer);
    deps.board.accept(offer.id, deps.self);
  }

  /** My offer was accepted: my own facts are checked again before anything is noted; a fact that changed lapses the move. */
  acceptedByPartner(offer: VillageOffer): void {
    const { deps, knows } = this.parts;
    const role = offer.mover === "proposer" ? "mover" : "host";
    const mine = knows.facts(offer.partner);
    const problem = mine.pending ? "waiting on another move"
      : role === "mover" ? (mine.member ? "a member of a village" : mine.partnerIsBest ? null : "not its closest friend any more")
        : !mine.signedHome ? "no signed home" : needsVote(mine.members) && offer.voteId === undefined ? "its village decides by a vote now" : null;
    if (problem !== null) {
      deps.log(`village: ${offer.partner} accepted, but the move lapses: ${problem}`);
      this.parts.journal("lapsed", offer.partner, problem);
      deps.board.endMove(deps.self, offer.partner);
      return;
    }
    this.notePending(role, offer.partner, offer.voteId !== undefined);
    this.parts.journal("accepted", offer.partner);
    this.parts.told([offer.partner]);
  }

  private notePending(role: VillageMove["role"], partner: string, voted: boolean): void {
    const { deps, knows } = this.parts;
    this.madeMove = null;
    this.notedAt = monotonicNow();
    const own = deps.memory.home?.door ?? null;
    const door = role === "mover" ? knows.homeOf(partner) : own;
    // A move agreed again ends what was given up on that partner.
    const { gaveUp = [], ...state } = this.parts.note();
    const still = gaveUp.filter((name) => !sameOwner(name, partner));
    // A mover's words of players were about the land it leaves: emptied, not dropped, which would read them anew.
    const players = role === "mover" && state.players !== undefined ? { players: [] } : {};
    this.parts.save({ ...state, ...players, ...(still.length > 0 && { gaveUp: still }), pending: { partner, role, door, at: new Date(knows.wall()).toISOString(), ...(role === "mover" && { from: own }), ...(voted && { voted: true as const }) } });
    this.parts.joins.agreed(role, partner);
  }

  /** What a status ends: the host's note once the mover's home row is here, the mover's once it no longer counts the host a friend. */
  atStatus(): void {
    const { deps, knows, rows, joins } = this.parts;
    const state = this.parts.note();
    const pending = state.pending;
    if (pending?.role === "host" && villageMembers(deps.memory.areas, deps.self).some((member) => sameOwner(member, pending.partner))) {
      this.parts.save({ ...state, pending: null });
      joins.ended(pending);
      deps.log(`village: ${pending.partner}'s house is on the land: the move is done`);
    }
    if (pending?.role === "mover" && knows.bandOf(pending.partner) !== "friend" && !rows.homePlotReserved(this.parts.dimension(), pending.from ?? null)) {
      this.end(`I no longer count ${pending.partner} a friend`);
      deps.board.endMove(deps.self, pending.partner);
    }
  }

  /** Ends the pending move. Before its home plot is reserved the mover releases the rows written for it that no claim keeps. */
  end(why: string): void {
    const { rows, joins } = this.parts;
    const state = this.parts.note();
    const pending = state.pending;
    if (pending === null) return;
    const reserved = pending.role === "mover" && rows.homePlotReserved(this.parts.dimension(), pending.from ?? null);
    this.parts.save({ ...state, pending: null });
    joins.ended(pending);
    rows.forget();
    this.parts.journal("cancelled", pending.partner, reserved ? `${why}; the house is finished as an ordinary house` : why);
    if (pending.role === "mover" && !reserved) rows.releaseMove(this.parts.dimension());
  }

  /** Ends the mover's note: the claim of its new house is written (the host ends its own from the sign it sees). */
  done(door: Position): void {
    const state = this.parts.note();
    const pending = state.pending;
    if (pending?.role !== "mover") return;
    this.parts.save({ ...state, pending: null });
    this.parts.joins.ended(pending);
    this.madeMove = { partner: pending.partner, door };
    this.parts.journal("moved", pending.partner, placeText(door));
  }

  /** The door of the move made for `partner` (names without case), until a new move is noted; null when none was made for them. */
  made(partner: string): Position | null {
    const made = this.madeMove;
    return made !== null && sameOwner(made.partner, partner) ? made.door : null;
  }

  /**
   * Whom the mover agreed to move beside and when this process noted it; null for the host, with no move, after a
   * restart, and while the partner is offline (no goal call is told of the move then, `shown`).
   */
  agreed(): { readonly partner: string; readonly at: number } | null {
    const pending = this.parts.note().pending;
    if (pending?.role !== "mover" || this.notedAt === null || !this.parts.online().has(pending.partner.toLowerCase())) return null;
    return { partner: pending.partner, at: this.notedAt };
  }

  /** The mover's pending move, partner online or not; null for the host and with no move. `dimension` is the door's, when known. */
  ofMover(): PendingVillageMove | null {
    const { knows } = this.parts;
    const pending = this.parts.note().pending;
    if (pending?.role !== "mover") return null;
    const door = pending.door ?? knows.homeOf(pending.partner);
    const dimension = door === null ? undefined : knows.dimensionOf(pending.partner, door);
    return { partner: pending.partner, door, ...(dimension !== undefined && { dimension }), partnerOnline: this.parts.online().has(pending.partner.toLowerCase()) };
  }

  /** What the goal tier is shown of the move agreed, seen from `dimension`; nothing while the partner is offline. */
  shown(dimension: string): OpportunityFacts["village"] {
    const pending = this.parts.note().pending;
    if (pending === null || !this.parts.online().has(pending.partner.toLowerCase())) return undefined;
    const house = this.houseForMove(dimension);
    const doorStep = house === null ? null : moveDoorStep(house);
    return { pending: { partner: pending.partner, role: pending.role, ...(house !== null && { built: true }), ...(doorStep !== null && { doorStep }) } };
  }

  /** The mover's house for the move when it stands: only its door, if none hangs, and its claim sign are left. Null for the host. */
  private houseForMove(dimension: string): ReturnType<typeof moveHouse> {
    const move = this.ofMover();
    const { areas, claims, places, home } = this.parts.deps.memory;
    return move === null ? null : moveHouse(move, { areas, claims, self: this.parts.deps.self, dimension }, ownHousesOf(places, home));
  }
}
