// What a step's order may take of the bot's stock: the stock log, the bag reads of each order, the last death, what orders
// fetched for their requesters and the tally of what went to them (plan 2026-12-23-relation-score-range-a6 Task 23).
import type { Step } from "../actions.ts";
import { same } from "../conversation/state.ts";
import type { Stacks } from "../gathering/stacks.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { consentRefusal, isMemberBot, isTrusted, letGo, LetGoTally, shareLeft, takesFromStock, type ConsentInput, type StockStep } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { isHandOver } from "../village/errand.ts";
import { arrivalsSince, eventsOfOrder, fromChestsSince, goneBy, madeBy, madeFromStock, stockLevels, type DeathAt, type StockEvent } from "../stock-log.ts";
import { bagUnreadAfter, chargeStock } from "./stock-charge.ts";
import { inventoryTotals, type StepRun, type Work } from "./work.ts";

const MINUTE_MS = 60_000;

type Bag = ReadonlyMap<string, number>;
/** A step's run with how many of a give's items left as a care (`care-give.ts`). */
type CaredRun = StepRun & { readonly careFree?: number };
/** What the consent check reads beside the stock: who asks what of whom, and the rating it is judged on. */
export type ConsentFacts = Pick<ConsentInput, "persona" | "otherAgents" | "areas" | "hasHome" | "houseOwner" | "houseStructure" | "score" | "owed">;

/** What of one item was fetched for one requester and not handed to them, and when the last of it was fetched (monotonic). */
interface Claim {
  count: number;
  at: number;
}

/** What a death took of a claim, until a recovery of its pile gives it back. */
interface Lost {
  readonly claim: Claim;
  readonly item: string;
  count: number;
}

/**
 * What orders fetched for each requester and did not hand over: theirs in their next orders, as far as the bot still
 * holds it (memory only: a restart forgets it, as the tally).
 */
class FetchedFor {
  /** Per requester (lower case), per item. */
  private readonly claims = new Map<string, Map<string, Claim>>();
  private readonly lost = new Map<DeathAt, Lost[]>();

  /** `requester`'s claims a fetch added to at `since` or later. */
  of(requester: string, since: number): (readonly [string, number])[] {
    const items = [...this.claims.get(requester.toLowerCase()) ?? []];
    return items.flatMap(([item, claim]) => (claim.at >= since && claim.count > 0 ? [[item, claim.count] as const] : []));
  }

  /** What of `item` is kept for `requester` by a fetch at `since` or later; what the deaths `deaths` set aside of it counts too. */
  kept(requester: string, item: string, since: number, deaths: readonly DeathAt[]): number {
    const claim = this.claims.get(requester.toLowerCase())?.get(item);
    if (claim === undefined || claim.at < since) return 0;
    return this.lostTo(claim, deaths).reduce((sum, entry) => sum + entry.count, claim.count);
  }

  /** What the deaths `deaths` set aside of `claim`. */
  private lostTo(claim: Claim, deaths: readonly DeathAt[]): Lost[] {
    return deaths.flatMap((deathAt) => this.lost.get(deathAt) ?? []).filter((entry) => entry.claim === claim);
  }

  /** `count` of `item` more fetched for `requester`; a claim last added to before `since` is over, not added to. */
  add(requester: string, item: string, count: number, now: number, since: number): void {
    const key = requester.toLowerCase();
    const items = this.claims.get(key) ?? new Map<string, Claim>();
    this.claims.set(key, items);
    const claim = items.get(item);
    if (claim === undefined || claim.at < since) items.set(item, { count, at: now });
    else Object.assign(claim, { count: claim.count + count, at: now });
  }

  /**
   * `count` of `item` left what was fetched for `requester`; what a death of `deaths` already set aside of it (a give the
   * bot died in) comes off that death. Returns how many of `count` were not fetched for them.
   */
  useUp(requester: string, item: string, count: number, deaths: readonly DeathAt[] = []): number {
    const claim = this.claims.get(requester.toLowerCase())?.get(item);
    let left = Math.max(0, count);
    if (claim === undefined) return left;
    for (const from of [claim, ...this.lostTo(claim, deaths)]) {
      const used = Math.min(left, from.count);
      from.count -= used;
      left -= used;
    }
    return left;
  }

  /** What the bag no longer holds is no longer kept for anyone: the oldest fetch goes first. */
  keepHeld(bag: Bag): void {
    const byItem = new Map<string, Claim[]>();
    for (const items of this.claims.values()) for (const [item, claim] of items) byItem.set(item, [...(byItem.get(item) ?? []), claim]);
    for (const [item, claims] of byItem) {
      let excess = claims.reduce((sum, claim) => sum + claim.count, 0) - (bag.get(item) ?? 0);
      for (const claim of claims.sort((a, b) => a.at - b.at)) {
        const gone = Math.max(0, Math.min(excess, claim.count));
        claim.count -= gone;
        excess -= gone;
      }
    }
  }

  /** A death: what the bag lost is kept under it, for a recovery of its pile. */
  lose(deathAt: DeathAt, held: Bag): void {
    const before = [...this.claims.values()].flatMap((items) => [...items].map(([item, claim]) => ({ claim, item, count: claim.count })));
    this.keepHeld(held);
    this.lost.set(deathAt, before.map((entry) => ({ ...entry, count: entry.count - entry.claim.count })));
  }

  /** `count` of `item` came back from the pile of the death `deathAt`. */
  recover(item: string, count: number, deathAt: DeathAt): void {
    let left = count;
    for (const entry of this.lost.get(deathAt) ?? []) {
      if (entry.item !== item) continue;
      const back = Math.min(left, entry.count);
      entry.count -= back;
      entry.claim.count += back;
      left -= back;
    }
  }
}

/** One per bot: what its steps take from the world's stock, and what each order's requester may have of the bag. */
export class OrderStock {
  /** What the bot took from chests and death piles, what arrived, what it crafted and what its deaths set aside (stock-log.ts). */
  private readonly log: StockEvent[] = [];
  private lastDeathAt: DeathAt = undefined;
  /** The bot's last bag read, whichever order it was for, and the log's length then: what left since is logged once. */
  private lastRead: { readonly inventory: Stacks; readonly mark: number } | null = null;
  /** What untrusted requesters' orders let go lately, per requester and item (an in-memory budget). */
  private readonly tally = new LetGoTally();
  private readonly fetched = new FetchedFor();

  constructor(private readonly now: () => number = monotonicNow) {}

  /** The log's length now: a step's mark, before its events. */
  get mark(): number {
    return this.log.length;
  }

  /** What a chest gave, what a death pile brought back and what a craft made, told by the running step. */
  reports(): Pick<SkillContext, "tookStock" | "recoveredPile" | "crafted"> {
    return {
      tookStock: (taken) => this.log.push(...taken.map(({ item, count }) => ({ kind: "taken" as const, item, count }))),
      recoveredPile: (taken, deathAt) => {
        this.log.push(...taken.map(({ item, count }) => ({ kind: "recovered" as const, item, count, deathAt })));
        for (const { item, count } of taken) this.fetched.recover(item, count, deathAt);
      },
      crafted: (before, after, consumed) => this.log.push(...madeBy(before, after, consumed)),
    };
  }

  /** A death read for the first time after the respawn: what the bag lost is set aside (`stockLevels`). */
  noteReading(snapshot: BotSnapshot): void {
    const death = snapshot.lastDeath;
    if (!death || death.observedAt === this.lastDeathAt || snapshot.health <= 0) return;
    this.lastDeathAt = death.observedAt;
    const held = inventoryTotals(snapshot.inventory);
    this.log.push({ kind: "died", deathAt: death.observedAt, held });
    this.fetched.lose(death.observedAt, held);
  }

  /**
   * The bag before one of `work`'s steps: what left since the bot's last read is logged; the order's first read is its
   * start, a later one logs what arrived since its last. What is kept for its requester then counts as the order's own work.
   */
  noteBagBeforeStep(persona: Persona, work: Work, snapshot: BotSnapshot): void {
    this.noteReading(snapshot);
    // A dead bot's bag says nothing of what it keeps: the read after the respawn does.
    if (snapshot.health <= 0) return;
    this.noteLostSinceLastRead(snapshot.inventory);
    const totals = inventoryTotals(snapshot.inventory);
    if (work.startInventory === null) {
      work.startInventory = totals;
      work.stockMark = this.log.length;
    }
    if (work.seen !== null) this.log.push(...this.arrivedSince(work, work.startInventory, work.seen, totals));
    this.fetched.keepHeld(totals);
    this.takeFetched(persona, work, snapshot.inventory);
    work.seen = { totals, mark: this.log.length };
    this.keepRead(snapshot.inventory);
  }

  /** The bag after one of `work`'s steps (null or a dead bot's: unread). */
  noteBagAfterStep(work: Work, after: BotSnapshot | null): void {
    if (after === null || after.health <= 0) return;
    const totals = inventoryTotals(after.inventory);
    work.seen = { totals, mark: this.log.length };
    this.fetched.keepHeld(totals);
    this.keepRead(after.inventory);
  }

  private keepRead(inventory: Stacks): void {
    this.lastRead = { inventory, mark: this.log.length };
  }

  /**
   * Logs what left the bag since the bot's last read with no step to log it (a hand-off, food, a step with no bag after
   * it). Not across a death: its `died` event sets the loss aside.
   */
  private noteLostSinceLastRead(inventory: Stacks): void {
    if (this.lastRead === null) return;
    const since = this.log.slice(this.lastRead.mark);
    if (!since.some((event) => event.kind === "died")) this.log.push(...goneBy(this.lastRead.inventory, inventory, since));
  }

  /** What `work`'s own work fetched of an item `inventory` holds (none before its first step). `upTo`: the log's length it is read at. */
  gainedIn(work: Work, inventory: Stacks, upTo = this.log.length): (item: string) => number {
    const beyond = this.beyondStock(work, inventory, upTo);
    return (item) => Math.max(0, beyond(item));
  }

  /**
   * Why the step must not run on its requester's word, else null (`consentRefusal`). It asks only: nothing is written.
   * Whether the requester is a member is read now (`isMemberBot`); `memberShare: false` judges a member by its score too.
   */
  refusalOf(work: Work, step: Step, inventory: Stacks, facts: ConsentFacts, { memberShare = true } = {}): string | null {
    const { requester } = work.objective;
    return consentRefusal({
      ...facts, objective: work.objective, step, inventory, gained: this.gainedIn(work, inventory), tally: this.tally, now: this.now(),
      member: memberShare && requester !== null && isMemberBot(requester, facts),
      fromChests: (item) => fromChestsSince(this.log.slice(work.stockMark), item), fromCrafts: this.madeFromOwnStock(work, inventory),
    });
  }

  /**
   * After a step: what a give or drop let go is counted, what left the bag is logged, and what another step brought or used
   * up of the order's own work is noted for its requester. `snapshot`: the bag before the step; `startMark`: the log's
   * length when it started. The run's `careFree`: how many of a give's items left as a care, at no cost of the receiver's score.
   */
  noteStepEnd(relations: AgentRelations | null, persona: Persona, work: Work, step: Step, run: CaredRun, snapshot: BotSnapshot, startMark: number): void {
    if (takesFromStock(step)) {
      // The count of what was let go reads the bag before the step, so the step's own losses are logged after it.
      this.noteLetGo(relations, persona, work, step, run, snapshot, startMark);
      this.noteGone(run, snapshot, startMark);
    } else {
      this.noteGone(run, snapshot, startMark);
      // A pile brought back restores what its death set aside (`reports`): nothing of it is newly fetched.
      if (step.skill !== "recover_items") this.noteFetched(persona, work, run, snapshot, startMark);
    }
  }

  /** Logs what the step let go of the bag (`goneBy`); nothing when the bag after it no longer tells (a death, no read). */
  private noteGone(run: StepRun, snapshot: BotSnapshot, startMark: number): void {
    if (run.after === null || bagUnreadAfter(run, snapshot)) return;
    this.log.push(...goneBy(snapshot.inventory, run.after.inventory, this.log.slice(startMark)));
    // Logged: the next read measures from here, even when the step's record is cut before `noteBagAfterStep`.
    this.keepRead(run.after.inventory);
  }

  /**
   * What of `item` is still kept for `player`: fetched for them inside the window and not handed to them, so theirs, free of
   * the share and of its cost. `deaths`: what these set aside of it counts too (a give the bot died in).
   */
  keptFor(persona: Persona, player: string, item: string, deaths: readonly DeathAt[] = []): number {
    return this.fetched.kept(player, item, this.since(persona), deaths);
  }

  /** `items` were handed to `player` outside an order's step (a gift's hand-off): what was fetched for them is used up. */
  handedOver(player: string, items: readonly { readonly item: string; readonly count: number }[]): void {
    for (const { item, count } of items) this.fetched.useUp(player, item, count);
  }

  /**
   * How many of `item` a loan to `asker` may still give at `share`, `held` being what the chests hold of it: the same count
   * as its orders ({@link shareLeft}). `reopened` of the tally is of a loan the new one would replace, so it does not count.
   */
  lendLimit(persona: Persona, asker: string, item: string, { share, held, reopened = 0 }: { readonly share: number; readonly held: number; readonly reopened?: number }): number {
    const before = this.tally.inWindow(asker, item, this.now(), persona.settings.safety.untrustedWindowMinutes * MINUTE_MS);
    return shareLeft(share, held, Math.max(0, before - reopened));
  }

  /** What `loan` to `asker` counts of `item` beside its orders: all it lends while `open`, after that what its takes gave. */
  countLent(asker: string, item: string, loan: object, { count, open }: { readonly count: number; readonly open: boolean }): void {
    this.tally.countLoan(asker, item, loan, { count, open, now: this.now() });
  }

  /**
   * What a give or drop step let go: its stock is charged (`chargeStock`), an untrusted requester's share of it counts in
   * the tally for the window, whatever the step's end, and what was fetched for the receiver is used up. After a death, or
   * with the inventory after unread, the bag no longer tells: only what the recipient took of a give counts. A give of its
   * own goal takes what was fetched for the receiver as free, and what it gave as a care (`careFree`).
   */
  private noteLetGo(relations: AgentRelations | null, persona: Persona, work: Work, step: StockStep, run: CaredRun, snapshot: BotSnapshot, startMark: number): void {
    const { requester, handoff } = work.objective;
    if (handoff !== undefined) return;
    const receiver = requester ?? (step.skill === "give_item" ? step.player : null);
    if (receiver === null) return;
    const unread = bagUnreadAfter(run, snapshot);
    const deaths = this.deathsSince(startMark);
    // An errand has no requester, yet what its own work fetched is free for the one who asked, as an order's is, and so
    // is what earlier orders of theirs fetched and kept. A gift of an own goal has only the latter.
    const gained = requester !== null || isHandOver(work.objective, step) ? this.gainedIn(work, snapshot.inventory, unread ? startMark : this.log.length) : () => 0;
    const free = requester !== null ? gained : (item: string) => gained(item) + this.keptFor(persona, receiver, item, deaths);
    const cared = (item: string) => (step.skill === "give_item" && item === step.item ? run.careFree ?? 0 : 0);
    if (relations !== null) chargeStock(relations, work, step, run, snapshot, (item) => free(item) + cared(item));
    const owed = (item: string) => (step.skill === "give_item" && same(step.player, receiver) ? relations?.trades.owedTo(receiver, item) ?? 0 : 0);
    const taken = step.skill === "give_item" && run.result.status === "done" ? [{ item: step.item, count: run.result.taken ?? 0 }] : [];
    const left = unread || run.after === null ? taken : letGo(step, snapshot.inventory, run.after.inventory, () => 0);
    if (requester !== null && !isTrusted(persona, requester)) {
      const counted = unread || run.after === null
        ? taken.map(({ item, count }) => ({ item, count: count - owed(item) }))
        : letGo(step, snapshot.inventory, run.after.inventory, (item) => free(item) + owed(item));
      for (const gone of counted) this.tally.record(requester, gone.item, gone.count, this.now());
    }
    this.useUpFetched(relations, requester, step, left, deaths);
  }

  /** The deaths read since the log was `mark` long. */
  private deathsSince(mark: number): DeathAt[] {
    return this.log.slice(mark).flatMap((event) => (event.kind === "died" ? [event.deathAt] : []));
  }

  /**
   * What left the bag uses up what was fetched for the player it was given to, then for the order's requester; what
   * paid a debt (`owedTo`) uses up none. A death during the step has already set the claim aside (`deaths`).
   */
  private useUpFetched(relations: AgentRelations | null, requester: string | null, step: Step, left: readonly { readonly item: string; readonly count: number }[], deaths: readonly DeathAt[]): void {
    const to = step.skill === "give_item" ? step.player : null;
    for (const { item, count } of left) {
      let rest = count - (to === null ? 0 : relations?.trades.owedTo(to, item) ?? 0);
      if (to !== null) rest = this.fetched.useUp(to, item, rest, deaths);
      if (requester !== null && (to === null || !same(to, requester))) this.fetched.useUp(requester, item, rest, deaths);
    }
  }

  /** What a step brought of the order's own work is kept for its requester; what it used up of it (a craft, a block) no longer is. */
  private noteFetched(persona: Persona, work: Work, run: StepRun, snapshot: BotSnapshot, startMark: number): void {
    const { requester, handoff } = work.objective;
    if (requester === null || handoff !== undefined || run.after === null || bagUnreadAfter(run, snapshot)) return;
    const before = this.gainedIn(work, snapshot.inventory, startMark);
    const after = this.gainedIn(work, run.after.inventory);
    for (const item of new Set([...snapshot.inventory, ...run.after.inventory].map((stack) => stack.name))) {
      const more = after(item) - before(item);
      if (more > 0) this.fetched.add(requester, item, more, this.now(), this.since(persona));
      else if (more < 0) this.fetched.useUp(requester, item, -more);
    }
  }

  /** What is still kept for the order's requester comes off the order's stock levels, so it counts as its own work. */
  private takeFetched(persona: Persona, work: Work, inventory: Stacks): void {
    const { requester, handoff } = work.objective;
    if (requester === null || handoff !== undefined) return;
    const beyond = this.beyondStock(work, inventory, this.log.length);
    const held = inventoryTotals(inventory);
    for (const [item, count] of this.fetched.of(requester, this.since(persona))) {
      const missing = count - beyond(item);
      if (missing > 0) this.log.push({ kind: "claimed", item, count: missing, held: held.get(item) ?? 0, order: work });
    }
  }

  /** When the oldest claim still good was last added to (`untrustedWindowMinutes`). */
  private since(persona: Persona): number {
    return this.now() - persona.settings.safety.untrustedWindowMinutes * MINUTE_MS;
  }

  /**
   * How many of an item `inventory` holds above what the order started with and what arrived since, less what its stock
   * made; below 0 when it holds less than its stock (0 before its first step).
   */
  private beyondStock(work: Work, inventory: Stacks, upTo: number): (item: string) => number {
    const start = work.startInventory;
    if (start === null) return () => 0;
    const now = inventoryTotals(inventory);
    const levels = stockLevels(start, this.eventsFor(work, upTo));
    const made = this.madeFromOwnStock(work, inventory, upTo);
    return (item) => (now.get(item) ?? 0) - (levels.get(item) ?? 0) - made(item).count;
  }

  /** The log `work` counts since its start. */
  private eventsFor(work: Work, upTo = this.log.length): StockEvent[] {
    return eventsOfOrder(this.log.slice(work.stockMark, upTo), work);
  }

  /** What the order's own stock made of an item (`ConsentInput.fromCrafts`): nothing before its first step. */
  private madeFromOwnStock(work: Work, inventory: Stacks, upTo = this.log.length): (item: string) => { readonly count: number; readonly of: readonly string[] } {
    const start = work.startInventory;
    if (start === null) return () => ({ count: 0, of: [] });
    const now = inventoryTotals(inventory);
    const events = this.eventsFor(work, upTo);
    return (item) => madeFromStock(item, events, start, (kind) => now.get(kind) ?? 0);
  }

  /**
   * The arrival events for what came into the bag since the order's last read (`seen`), outside its steps: what the takes
   * and piles do not explain, less what crafts since then made of the order's own stock (counted as made stock already).
   */
  private arrivedSince(work: Work, start: Bag, seen: NonNullable<Work["seen"]>, now: Bag): StockEvent[] {
    const window = this.log.slice(seen.mark);
    const events = this.eventsFor(work);
    const without = events.filter((event) => event.kind !== "made" || !window.includes(event));
    const held = (kind: string) => now.get(kind) ?? 0;
    return [...arrivalsSince(seen.totals, now, window)].flatMap(([item, rise]) => {
      const covered = madeFromStock(item, events, start, held).count - madeFromStock(item, without, start, held).count;
      const count = rise - Math.max(0, covered);
      return count > 0 ? [{ kind: "arrived" as const, item, count, order: work }] : [];
    });
  }
}
