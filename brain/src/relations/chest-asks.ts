// The chest board's asks as one bot handles them (spec 2026-12-23-collab-s2a-chests D3-D5, D8): as owner, what its chat
// call is told and the answer its reply gives; as asker, the grant, the revoke and the score an answer brings.
import type { ChatDecision, ChatInput } from "../mind.ts";
import type { ChestAccess } from "../runtime-side-calls.ts";
import type { BotRuntime, BotSnapshot, KnownContainer, Position } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { ChestAsk, ChestBoard, ChestLoan } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";

/** A grant or a revoke the body cannot take is tried again this long after. */
const RETRY_MS = 5_000;

/** A `knownContainers` reach that takes every chest known in a dimension (the world border is 30 000 000 blocks out). */
const EVERY_CHEST = 30_000_000;

export interface ChestAsksDeps {
  readonly self: string;
  readonly board: ChestBoard;
  readonly runtime: Pick<BotRuntime, "knownContainers" | "chestAccess">;
  readonly grantMinutes: number;
  /** The monotonic clock the board's times run on. */
  readonly now: () => number;
  readonly isOnline: (name: string) => boolean;
  /** Scores one event on this bot's record of `partner`. */
  readonly score: (partner: string, kind: "request_refused" | "request_ignored", why: string) => Promise<void>;
  readonly log: (line: string) => void;
}

/** What a chat call is told of the asks between this bot and its speaker, and the ask it showed: only that one may be answered. */
export interface ShownChest {
  readonly facts?: NonNullable<ChatInput["chest"]>;
  readonly ask?: ChestAsk;
}

const itemsText = (items: readonly ItemCount[]): string => items.map((entry) => `${entry.count} ${entry.item}`).join(" and ");

/**
 * A reply with `lend` is an answer about chests, not an order (spec D4): its trade and the request it would take as an
 * order are dropped (logged), so the asker is not served twice. Its words are sent as any line's.
 */
export function lendOnly(decision: ChatDecision, speaker: string, log: (line: string) => void): ChatDecision {
  if (decision.lend === undefined) return decision;
  const order = decision.route === "act" || decision.route === "later";
  if (!order && decision.trade === undefined && decision.request === "") return decision;
  log(`the line answers ${speaker}'s chest ask (lend ${decision.lend}): its request and trade are not taken${decision.request === "" ? "" : ` (${JSON.stringify(decision.request)})`}`);
  const { trade: _trade, ...rest } = decision;
  return { ...rest, route: order ? "talk" : decision.route, request: "" };
}

/** One bot's side of the chest board, as owner and as asker. */
export class ChestAsks {
  private settling = false;
  private readonly scored = new WeakSet<ChestAsk>();
  private readonly written = new WeakSet<ChestLoan>();
  private readonly retryAt = new WeakMap<ChestLoan, number>();

  constructor(private readonly deps: ChestAsksDeps) {}

  /** Whether `speaker` has an ask this bot can still answer. */
  awaits(speaker: string): boolean {
    return this.deps.board.pending(this.deps.self, speaker, this.deps.now()) !== undefined;
  }

  /** As owner: the pending ask of `speaker` with what my chests hold of it, and the grant of mine that is open for them. */
  async shown(speaker: string, snapshot: BotSnapshot): Promise<ShownChest> {
    const { board, self, now, grantMinutes } = this.deps;
    const ask = board.pending(self, speaker, now());
    const loan = board.loan(self, speaker, now(), grantMinutes * 60_000);
    const asked = ask === undefined ? undefined : await this.asked(ask, snapshot.position);
    if (asked === undefined && loan === undefined) return {};
    return {
      facts: { ...(asked !== undefined && { asked }), ...(loan !== undefined && { lentOpen: { list: loan.ask.items } }) },
      ...(asked !== undefined && { ask }),
    };
  }

  /** As owner: the reply's `lend`. A yes or a no answers the ask that was shown; a stop takes back the open grant. */
  async answer(speaker: string, lend: NonNullable<ChatDecision["lend"]>, shown: ChestAsk | undefined, snapshot: BotSnapshot): Promise<void> {
    const { board, self, now, log } = this.deps;
    if (lend === "stop") {
      if (board.stop(self, speaker)) log(`took back what I lent ${speaker} from my chests`);
      return;
    }
    if (shown === undefined || board.ask(self, speaker) !== shown) return log(`${speaker}'s chest ask is gone: my ${lend} is not taken`);
    const places = lend === "yes" ? await this.places(shown, snapshot.position) : [];
    const taken = board.answer(self, speaker, lend === "yes" ? { lend, places } : { lend }, now());
    log(taken ? `answered ${speaker}'s chest ask: ${lend}` : `${speaker}'s chest ask had ended: my ${lend} is not taken`);
  }

  /** As asker: scores a no or a silence once, and writes or revokes the grants of the owners' answers. One run at a time. */
  async settle(): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    try {
      for (const ask of this.deps.board.asksBy(this.deps.self)) await this.settleAsk(ask);
      for (const loan of this.deps.board.loansTo(this.deps.self)) await this.settleLoan(loan);
    } finally {
      this.settling = false;
    }
  }

  /** The asker's side of one ask: an owner that left the brain ends it; a refusal or no answer in time scores once. */
  private async settleAsk(ask: ChestAsk): Promise<void> {
    const { board, self, now, log } = this.deps;
    const what = itemsText(ask.items);
    if (ask.ownerLeft === true) {
      log(`${ask.owner} left the game: my ask for ${what} is over`);
      return board.withdraw(ask.owner, self);
    }
    const state = board.state(ask.owner, self, now());
    if (this.scored.has(ask) || (state !== "refused" && state !== "no answer")) return;
    this.scored.add(ask);
    if (state === "refused") return this.deps.score(ask.owner, "request_refused", `refused to lend you ${what}`);
    if (!this.deps.isOnline(ask.owner)) return log(`no answer to my ask for ${what}: ${ask.owner} is not in the game, so it is not held against them`);
    return this.deps.score(ask.owner, "request_ignored", `did not answer when you asked for ${what} from their chest`);
  }

  /** Writes the grant of an owner's yes, or revokes it after the owner's stop; an ended grant leaves the board. */
  private async settleLoan(loan: ChestLoan): Promise<void> {
    const { board, now, grantMinutes } = this.deps;
    const at = now();
    const left = loan.lentAt + grantMinutes * 60_000 - at;
    if (left <= 0) return board.endLoan(loan);
    if (!loan.stopped && this.written.has(loan)) return;
    if (at < (this.retryAt.get(loan) ?? 0)) return;
    const { owner, items } = loan.ask;
    // The grant ends with the loan, so one written late gets only what is left of it (whole minutes, as the tool takes).
    const access: ChestAccess = loan.stopped ? { operation: "revoke", owner } : { operation: "grant", owner, items, minutes: Math.ceil(left / 60_000) };
    if (!(await this.send(access, loan, at))) return;
    if (access.operation === "revoke") board.endLoan(loan);
    else this.written.add(loan);
  }

  /** Sends one grant or revoke; false when the body could not take it, to be tried again (logged once a loan). A refusal is logged and final. */
  private async send(access: ChestAccess, loan: ChestLoan, at: number): Promise<boolean> {
    try {
      const { status, error } = await this.deps.runtime.chestAccess(access);
      if (status !== "succeeded") this.deps.log(`the chest ${access.operation} for ${access.owner} ${status}: ${error ?? "no reason given"}`);
      return true;
    } catch (error) {
      if (!this.retryAt.has(loan)) this.deps.log(`could not ${access.operation} ${access.owner}'s chest grant, will try again: ${String(error)}`);
      this.retryAt.set(loan, at + RETRY_MS);
      return false;
    }
  }

  /** My chests of the asker's dimension that hold any item of the ask. */
  private async holding(ask: ChestAsk, near: Position): Promise<readonly KnownContainer[]> {
    const chests = await this.deps.runtime.knownContainers(this.deps.self, near, EVERY_CHEST, ask.dimension);
    return chests.filter((chest) => chest.items?.some(({ item }) => ask.items.some((wanted) => wanted.item === item)) === true);
  }

  /** The ask as the chat call shows it, with what my chests hold of each item; undefined when they cannot be read. A body that is away is thrown, so the line waits for it. */
  private async asked(ask: ChestAsk, near: Position): Promise<NonNullable<ChatInput["chest"]>["asked"]> {
    try {
      const stacks = (await this.holding(ask, near)).flatMap((chest) => chest.items ?? []);
      const held = ask.items.map(({ item }) => ({ item, count: stacks.filter((stack) => stack.item === item).reduce((sum, stack) => sum + stack.count, 0) }));
      return { list: ask.items, held };
    } catch (error) {
      if (bodyAway(error)) throw error;
      this.deps.log(`could not read my chests for ${ask.asker}'s ask, so it is not shown: ${String(error)}`);
      return undefined;
    }
  }

  /** Where the chests a yes lends stand; none when they cannot be read (the grant still covers every chest of mine). */
  private async places(ask: ChestAsk, near: Position): Promise<readonly Position[]> {
    try {
      return (await this.holding(ask, near)).map(({ x, y, z }) => ({ x, y, z }));
    } catch (error) {
      this.deps.log(`could not read my chests for ${ask.asker}'s yes: ${String(error)}`);
      return [];
    }
  }
}
