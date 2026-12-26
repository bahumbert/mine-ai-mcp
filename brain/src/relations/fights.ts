// What hits, deaths and fights with a partner do to its record: the cost of a hit or a kill, who struck first, and what getting back at them settles.
import type { HurtBy } from "../runtime-client.ts";
import type { CombatEvent, FightEnd } from "../runtime-events.ts";
import type { RelationBook } from "./book.ts";
import { hitCount, hitRow, isHit, killerOf, killRow, settleRow, withHit, withKill, withSettle, withStrike } from "./score.ts";
import type { Relation, RelationEvent } from "./types.ts";

export interface FightsDeps {
  readonly book: RelationBook;
  readonly journal: (e: RelationEvent) => void;
  readonly log: (line: string) => void;
  /** Wall time, as the book's. */
  readonly now: () => number;
}

export class Fights {
  /** My latest death read (wall ms): an older hit did not kill me again, and a fight that ended around it settles nothing. */
  private diedAt = -Infinity;
  /** The fights that ended with something owed, per partner (lower case), until no death can still have cut them; lost on a restart (the grudge is not). */
  private readonly pendingSettles = new Map<string, { readonly partner: string; readonly endedAt: number; readonly owed: number }>();
  /** When the combat events of the previous read were applied (wall ms). */
  private readAt = -Infinity;
  /** Per partner (lower case), `struckAt` as it stood before the latest fight with them began. */
  private readonly struckBefore = new Map<string, number | null>();

  constructor(private readonly deps: FightsDeps) {}

  /** A player hit me: it costs by the health it took, and each hit is journaled with its own amount, 0 included. A thorns hit writes nothing. */
  hurt(h: HurtBy): Promise<void> {
    if (!isHit(h)) return Promise.resolve();
    const { book, now } = this.deps;
    const at = now();
    // The claim before my latest one (kept by struckFirst): a hit that came before that claim may still answer it. Read
    // inside the update, as `strikeMissed` does: a strike queued before this hit has moved it by then.
    return this.scoreFight(h.attacker, `the hit by ${h.attacker}`, (r) => withHit(r, h, at, book.scoring, this.struckBefore.get(h.attacker.toLowerCase()) ?? null), (next, delta) => hitRow(next, h, delta));
  }

  /**
   * The hits, deaths and fight ends of one read, applied in their order, then the settlings that are due; called at
   * every read, with no event too. It never rejects.
   */
  async combat(events: readonly CombatEvent[]): Promise<void> {
    const previousReadAt = this.readAt;
    this.readAt = this.deps.now();
    for (const event of events) {
      if (event.kind === "hurt") await this.hurt(event.hurt);
      else if (event.kind === "death") await this.died(event.at);
      else await this.fought(event);
    }
    await this.settleDue(previousReadAt);
  }

  /** Whether a death at `diedAt` cut the fight that ended at `endedAt`: the kill window, either side of the end. */
  private cutByDeath(endedAt: number, diedAt: number): boolean {
    return Math.abs(diedAt - endedAt) <= this.deps.book.scoring.score.hit.killerSeconds * 1000;
  }

  /** My death: a fight it cut settles nothing, and whoever hit me last within the kill window, and since my death before it, pays for it. */
  private async died(at: number): Promise<void> {
    const { book } = this.deps;
    const since = this.diedAt;
    this.diedAt = at;
    for (const [key, settling] of this.pendingSettles) {
      if (this.cutByDeath(settling.endedAt, at)) this.pendingSettles.delete(key);
    }
    const thisLife = book.records().filter((r) => r.lastHurt !== null && r.lastHurt > since);
    const killer = killerOf(thisLife, at, book.scoring);
    if (killer === null) return;
    await this.scoreFight(killer, `that ${killer} killed me`, (r) => withKill(r, at, book.scoring), killRow);
  }

  /**
   * The end of a fight of mine: with no hit landed and a living target, the first strike it claimed is taken back. With
   * one, or the target dead, what they owe now is to be settled, unless my death ended it (one read later says so too).
   */
  private async fought(end: FightEnd): Promise<void> {
    if (end.hitsLanded === 0 && end.outcome !== "target_died") return this.strikeMissed(end.target, end.at);
    if (end.outcome === "bot_died" || this.cutByDeath(end.at, this.diedAt)) return;
    const owed = this.deps.book.get(end.target)?.grudge ?? 0;
    if (owed > 0) this.pendingSettles.set(end.target.toLowerCase(), { partner: end.target, endedAt: end.at, owed });
  }

  /** Settles the fights whose window for a death had closed by the previous read: this one holds every death inside it. */
  private async settleDue(previousReadAt: number): Promise<void> {
    const { book, now } = this.deps;
    for (const [key, { partner, endedAt, owed }] of this.pendingSettles) {
      if (previousReadAt - endedAt <= book.scoring.score.hit.killerSeconds * 1000) continue;
      this.pendingSettles.delete(key);
      const at = now();
      await this.scoreFight(partner, `that I got back at ${partner}`, (r) => withSettle(r, at, book.scoring, owed), settleRow);
    }
  }

  /** One change a fight makes to the score, saved and journaled with the row `row` makes of it; a failure is logged. */
  private scoreFight(partner: string, what: string, change: (r: Relation) => { readonly relation: Relation; readonly delta: number }, row: (next: Relation, delta: number) => RelationEvent): Promise<void> {
    let delta = 0;
    return this.deps.book.update(partner, (r) => {
      const scored = change(r);
      delta = scored.delta;
      return scored.relation;
    })
      .then((next) => this.deps.journal(row(next, delta)))
      .catch((error: unknown) => this.deps.log(`could not note ${what}: ${String(error)}`));
  }

  /** My fight with this partner begins: I struck first unless they hit me lately. What stood before is kept for `strikeMissed`. */
  async struckFirst(partner: string): Promise<void> {
    const { book, log, now } = this.deps;
    const at = now();
    await book.update(partner, (r) => {
      this.struckBefore.set(partner.toLowerCase(), r.struckAt);
      return withStrike(r, at, book.scoring);
    }).catch((error: unknown) => log(`could not note that I struck ${partner}: ${String(error)}`));
  }

  /** A fight with them ended with no hit landed: the strike it claimed is taken back, a claim made after `endedAt` stays. */
  async strikeMissed(partner: string, endedAt: number = this.deps.now()): Promise<void> {
    const key = partner.toLowerCase();
    if (!this.struckBefore.has(key)) return;
    await this.deps.book.update(partner, (r) => {
      const before = this.struckBefore.get(key) ?? null;
      // A null claim here was cleared by their hit (score.ts withHit): a cleared claim is never brought back.
      return r.struckAt === before || r.struckAt === null || r.struckAt > endedAt ? r : { ...r, struckAt: before };
    }).catch((error: unknown) => this.deps.log(`could not take back my strike on ${partner}: ${String(error)}`));
  }

  /** How many times this partner hit me inside the count window, now. */
  recentHits(partner: string): number {
    const { book, now } = this.deps;
    const r = book.get(partner);
    return r === null ? 0 : hitCount(r, now(), book.scoring);
  }
}
