// The care offers of the village (collaboration S3 D8): a carer is told that a member can spare an item for a family the
// member lacks. A hold takes a member's family for one carer for `payBackMs`: another carer is not offered it meanwhile, the
// holder keeps its offer. A care given hides the offer from its carer for `forgetMs`. Durations on the monotonic clock only.
import type { MemberNeed } from "../caring-finders.ts";
import type { LandCard } from "./card.ts";

export interface CareBookOptions {
  /** How long a hold on a member's family stands (relation settings `payBackMinutes`, in ms). */
  readonly payBackMs: number;
  /** How long a care given hides its offer from its carer (relation settings `offersForgetMinutes`, in ms). */
  readonly forgetMs: number;
  /** Monotonic clock: durations only. */
  readonly now: () => number;
}

/** The carer that holds a member's family, and when it took the hold. */
interface Hold {
  readonly by: string;
  readonly at: number;
}

export class CareBook {
  private readonly payBackMs: number;
  private readonly forgetMs: number;
  private readonly now: () => number;
  private readonly holds = new Map<string, Hold>();
  private readonly gives = new Map<string, number>();

  constructor(options: CareBookOptions) {
    this.payBackMs = options.payBackMs;
    this.forgetMs = options.forgetMs;
    this.now = options.now;
  }

  /** `by` takes the hold on a member's family; false while another carer holds it. The holder takes it again at once. */
  hold(member: string, family: string, by: string): boolean {
    const holder = this.holderOf(member, family);
    if (holder !== null && !same(holder, by)) return false;
    if (holder === null) this.holds.set(holdKey(member, family), { by, at: this.now() });
    return true;
  }

  /** The carer holding a member's family now, or null when no hold stands. */
  holderOf(member: string, family: string): string | null {
    const held = this.holds.get(holdKey(member, family));
    return held !== undefined && this.now() - held.at < this.payBackMs ? held.by : null;
  }

  /** `carer` gave the member's family: its offer is hidden from `carer` for `forgetMs`. */
  given(carer: string, member: string, family: string): void {
    this.gives.set(giveKey(carer, member, family), this.now());
  }

  /** Whether the offer of a member's family is shown to `carer`: not given lately, and not held by another carer. */
  offeredTo(carer: string, member: string, family: string): boolean {
    const at = this.gives.get(giveKey(carer, member, family));
    if (at !== undefined && this.now() - at < this.forgetMs) return false;
    const holder = this.holderOf(member, family);
    return holder === null || same(holder, carer);
  }
}

/** What the care offers read from the village's land: the members of `self`'s land, each member's told card, and whether it is busy. */
export interface CareView {
  readonly care: CareBook;
  membersOf(self: string): string[];
  cardOf(reader: string, owner: string): LandCard | null;
  /** The member is on the board and in sight of `reader`'s status: an away member is offered nothing. */
  present(reader: string, member: string): boolean;
  /** The member posts an open need: none of its families is offered meanwhile. */
  postedBy(name: string): boolean;
  /** The member takes an open need: none of its families is offered meanwhile. */
  takingFor(name: string): boolean;
}

/**
 * The needs `self` may offer its members: each family a member's card tells as lacking, offered to `self` (not held by
 * another carer, not given lately). A member that posts a need or takes one is offered nothing (the board keeps no item to
 * family map, so the whole member is held back). A member not in sight is offered nothing either.
 */
export function memberNeedsFor(view: CareView, self: string): MemberNeed[] {
  return view.membersOf(self)
    .filter((member) => !same(member, self) && view.present(self, member) && !view.postedBy(member) && !view.takingFor(member))
    .flatMap((member) => (view.cardOf(self, member)?.needs ?? []).flatMap((told) => told.families
      .filter((family) => view.care.offeredTo(self, member, family))
      .map((family) => ({ member, kind: told.kind, family }))));
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function holdKey(member: string, family: string): string {
  return `${member.toLowerCase()}\u0000${family}`;
}

function giveKey(carer: string, member: string, family: string): string {
  return `${carer.toLowerCase()}\u0000${member.toLowerCase()}\u0000${family}`;
}
