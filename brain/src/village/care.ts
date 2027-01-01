// The care offers of the village (collaboration S3 D8): a carer is told that a member can spare an item for a family the
// member lacks. A hold takes a member's family for one carer for `payBackMs`: another carer is not offered it meanwhile, the
// holder keeps its offer. A care given hides the offer from its carer for `forgetMs`. A care on its way is kept here so
// that the member's crediting takes it as no payment of a trade. Durations on the monotonic clock only.
import type { MemberNeed } from "../caring-finders.ts";
import type { ItemCount } from "../relations/types.ts";
import type { LandCard } from "./card.ts";

/** How long a care whose give has ended may take to show in the member's bag (a slow tick, a lagging server). */
const SHOWN_MS = 60_000;

export interface CareBookOptions {
  /** How long a hold on a member's family stands (relation settings `payBackMinutes`, in ms). */
  readonly payBackMs: number;
  /** How long a care given hides its offer from its carer (relation settings `offersForgetMinutes`, in ms). */
  readonly forgetMs: number;
  /** Monotonic clock: durations only. */
  readonly now: () => number;
  /** Told once a care, when the first of its items is counted in `member`'s bag. */
  readonly counted?: (member: string, carer: string, item: string) => void;
}

/** The carer that holds a member's family, and when it last took the hold. */
interface Hold {
  readonly by: string;
  readonly at: number;
}

/** A care on its way: what of `item` the member may still gain of it (`count` less `seen`), until `until`. */
interface Coming {
  readonly carer: string;
  readonly member: string;
  readonly item: string;
  count: number;
  seen: number;
  until: number;
}

export class CareBook {
  private readonly payBackMs: number;
  private readonly forgetMs: number;
  private readonly now: () => number;
  private readonly counted: CareBookOptions["counted"];
  private readonly holds = new Map<string, Hold>();
  private readonly gives = new Map<string, number>();
  private coming: Coming[] = [];

  constructor(options: CareBookOptions) {
    this.payBackMs = options.payBackMs;
    this.forgetMs = options.forgetMs;
    this.now = options.now;
    this.counted = options.counted;
  }

  /** `by` takes the hold on a member's family; false while another carer holds it. The holder's new take renews it. */
  hold(member: string, family: string, by: string): boolean {
    const holder = this.holderOf(member, family);
    if (holder !== null && !same(holder, by)) return false;
    this.holds.set(holdKey(member, family), { by, at: this.now() });
    return true;
  }

  /** `by` gives up its hold on a member's family (its give did not make a care); another carer's hold stays. */
  release(member: string, family: string, by: string): void {
    const holder = this.holderOf(member, family);
    if (holder !== null && same(holder, by)) this.holds.delete(holdKey(member, family));
  }

  /**
   * A give of up to `count` `item` from `carer` to `member` starts. Call what is answered once, when the give has ended,
   * with how many of them are a care (no trade's): the member may still gain that many, for a short while.
   */
  sending(carer: string, member: string, item: string, count: number): (care: number) => void {
    const row: Coming = { carer, member, item, count, seen: 0, until: this.now() + this.payBackMs };
    this.coming.push(row);
    return (care) => {
      row.count = care;
      row.until = this.now() + SHOWN_MS;
    };
  }

  /**
   * What of `gains`, new in `member`'s bag, cares on their way to it account for: only of a carer in `near` (lower case),
   * and never what that carer's trades with the member still await (`awaited`), which the trades are paid first.
   */
  receive(member: string, gains: readonly ItemCount[], near: ReadonlySet<string>, awaited: (carer: string, item: string) => number): ItemCount[] {
    this.dropOver();
    const rows = this.coming.filter((row) => same(row.member, member) && near.has(row.carer.toLowerCase()));
    return gains.flatMap(({ item, count }) => {
      const carers = rows.filter((row) => row.item === item);
      const owed = [...new Set(carers.map((row) => row.carer))].reduce((sum, carer) => sum + awaited(carer, item), 0);
      let left = Math.max(0, count - owed);
      let taken = 0;
      for (const row of carers) {
        const got = Math.min(left, row.count - row.seen);
        if (got > 0 && row.seen === 0) this.counted?.(member, row.carer, item);
        row.seen += got;
        left -= got;
        taken += got;
      }
      return taken > 0 ? [{ item, count: taken }] : [];
    });
  }

  /** Whether a care is on its way to `member`: its bag is to be watched, or the care is never counted. */
  comingTo(member: string): boolean {
    this.dropOver();
    return this.coming.some((row) => same(row.member, member));
  }

  /** The cares all seen, or past their time. */
  private dropOver(): void {
    this.coming = this.coming.filter((row) => row.count > row.seen && this.now() < row.until);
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
