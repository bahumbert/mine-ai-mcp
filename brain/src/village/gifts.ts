// What this bot scores as a member's gift (collaboration S3 D9), the receiver alone: the builder of the free house it
// claimed (once, kept in its places note), a member whose stored items it takes from the warehouse (once a storer each
// window), and a member that cared for it (once a care, told by the board's care book). What a member stored is tallied
// here as it is told, since its next card replaces the word; the tally and the windows are lost at a restart.
import { sameOwner } from "../../../src/world/plots.ts";
import type { ItemCount, Position } from "../runtime-client.ts";
import type { FreeHouses } from "./places-note.ts";

export interface GiftsDeps {
  readonly self: string;
  /** How long a storer just scored is not scored again (relation settings `offersForgetMinutes`, in ms). */
  readonly windowMs: number;
  /** Monotonic clock: durations only. */
  readonly now: () => number;
  /** The bot's free houses as kept, which hold the claims already scored. */
  readonly free: () => FreeHouses;
  readonly keepFree: (free: FreeHouses) => void;
  /** Scores `partner` a gift received, `why` in words that follow its name. */
  readonly gifted: (partner: string, why: string) => void;
  /** Goods of these items reached this bot from `partner`: they pay its requests to them. */
  readonly paid: (partner: string, items: readonly string[]) => void;
}

/** What one member has stored in the warehouse and this bot has not yet taken. */
interface Stored {
  readonly storer: string;
  readonly left: Map<string, number>;
}

export class VillageGifts {
  private readonly tally = new Map<string, Stored>();
  /** When each storer was last scored for what this bot took (monotonic). */
  private readonly scoredAt = new Map<string, number>();

  constructor(private readonly deps: GiftsDeps) {}

  /** The claim of the free house `builder` built at `door` is done. */
  claimed(builder: string, door: Position): void {
    const free = this.deps.free();
    const scored = free.scored ?? [];
    const claim = `${builder.toLowerCase()} ${door.x} ${door.y} ${door.z}`;
    if (sameOwner(builder, this.deps.self) || scored.includes(claim)) return;
    // Kept first: a claim offered again after a restart must find it scored.
    this.deps.keepFree({ ...free, scored: [...scored, claim] });
    this.deps.gifted(builder, "built the free house you claimed");
  }

  /** A member's card told what it put in the warehouse. */
  stored(storer: string, items: readonly ItemCount[]): void {
    if (sameOwner(storer, this.deps.self)) return;
    const key = storer.toLowerCase();
    const kept = this.tally.get(key) ?? { storer, left: new Map<string, number>() };
    for (const { item, count } of items) kept.left.set(item, (kept.left.get(item) ?? 0) + count);
    this.tally.set(key, kept);
  }

  /** This bot took `items` from the warehouse: each storer whose tally they come out of gave them. */
  took(items: readonly ItemCount[]): void {
    for (const { item, count } of items) {
      let wanted = count;
      for (const { storer, left } of this.tally.values()) {
        const used = Math.min(wanted, left.get(item) ?? 0);
        if (used === 0) continue;
        wanted -= used;
        left.set(item, left.get(item)! - used);
        this.deps.paid(storer, [item]);
        this.scoreStorer(storer, item);
      }
    }
  }

  /** A care of `carer`'s reached this bot's bag: told once for each care. */
  cared(carer: string, item: string): void {
    this.deps.paid(carer, [item]);
    this.deps.gifted(carer, `gave you ${item}, which you lacked`);
  }

  private scoreStorer(storer: string, item: string): void {
    const key = storer.toLowerCase();
    const last = this.scoredAt.get(key);
    if (last !== undefined && this.deps.now() - last < this.deps.windowMs) return;
    this.scoredAt.set(key, this.deps.now());
    this.deps.gifted(storer, `stored the ${item} you took from the warehouse`);
  }
}
