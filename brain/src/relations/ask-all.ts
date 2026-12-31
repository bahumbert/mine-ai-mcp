// The ask to anyone (plan 2026-12-24-wild-trade Tasks 15a to 15c): a line in code's words, said to all and put on the
// board, the answer of each bot that reads it, and the asker's pick among the yeses.
import { manhattan } from "../conversation/state.ts";
import { monotonicClock, positionOf, type Clock } from "../conversation/socialise.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { AskAnswer, AskAnswerInput, Mind } from "../mind.ts";
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import type { BoardAsk, BoardOffer, TradeBoard } from "./board.ts";
import type { RelationBook } from "./book.ts";
import type { TradeController } from "./controller.ts";
import { carriedOf, freeInventory, freeStacks, heldTotal, sideText, type OwedItem } from "./items.ts";
import { pickLine } from "./prompts.ts";
import { withStored } from "./own-chests.ts";
import { acquaintance } from "./record.ts";
import { flipped } from "./trade.ts";
import { agreedDetail, offerFor, type TradeAsks } from "./trading.ts";
import type { ItemCount, Relation } from "./types.ts";

/** How long an ask takes answers, the same for every ask: three answers queued on one model slot, and a slow one. */
export const ASK_OPEN_MS = 90_000;

/** What the goal tier can do about an ask to anyone that got nothing: true however it failed. */
const NEXT_STEP = "get the items yourself, or ask again later";

/** The words of an ask, without the place the line ends with. */
export function askLine(want: readonly string[], offer: readonly ItemCount[]): string {
  const give = offer.length === 0 ? "" : `; I can give ${sideText(offer)}`;
  return `Does anyone want to trade? I need ${want.join(", ")}${give}.`;
}

/** What an ask to anyone runs on. */
export interface AskAnyoneDeps {
  readonly runtime: Pick<BotRuntime, "status">;
  readonly signal: AbortSignal;
  readonly persona: Persona;
  readonly board: TradeBoard;
  readonly asks: TradeAsks;
  readonly want: readonly string[];
  /** The items the offer leaves out (`offerFor`): a house under construction's bill, and the needs still open. */
  readonly bill: readonly string[];
  /** Says `line` to all, ending with `place`. */
  readonly say: (line: string, place: Position) => Promise<void>;
  readonly log: (line: string) => void;
  readonly clock?: Clock;
  readonly mind: Pick<Mind, "pickOffer">;
  readonly book: Pick<RelationBook, "summaries">;
  readonly trades: Pick<TradeController, "freeOf" | "checkDecision" | "onDecision" | "owed">;
  /** What my own near chests hold: the offer counts them with the bag. */
  readonly stored: (snapshot: BotSnapshot) => Promise<readonly HeldStock[]>;
  /** Keeps the place a yes carries. */
  readonly told: (name: string, place: Position) => void;
  /** The bot whose yes is about to be taken: its deal is this ask's. */
  readonly picked: (partner: string) => void;
  /** The bot just asked by name, left out: its yes is none of this ask's. */
  readonly except?: string;
  /** The deal its late yes made meanwhile, else null: one deal comes of one step, so it ends this ask. */
  readonly dealt?: () => SkillResult | null;
  /** What a failure ends with ({@link NEXT_STEP}); "" where the caller says it itself. */
  readonly next?: string;
}

/**
 * Says the ask and keeps it on the board for {@link ASK_OPEN_MS}, then picks among the yeses. It fails when none is
 * agreed, and stamps the items so the goal's hint stops offering to ask anyone for them a while; an abort takes it off the
 * board and records nothing.
 */
export async function askAnyone(deps: AskAnyoneDeps): Promise<SkillResult> {
  const { signal, persona, board, asks, want, except, next = NEXT_STEP, clock = monotonicClock } = deps;
  const self = persona.username;
  const snapshot = await deps.runtime.status();
  if (signal.aborted) return { status: "stopped" };
  // Read before the deal check: nothing is awaited between that check and the ask's post.
  const near = await deps.stored(snapshot);
  if (signal.aborted) return { status: "stopped" };
  const early = deps.dealt?.();
  if (early) return early;
  const offer = offerFor(withStored(snapshot.inventory, near), want, deps.bill, deps.trades.owed());
  board.postAsk({ from: self, want, offer, place: snapshot.position, ...(except !== undefined && { except }) });
  try {
    deps.log(`trade: ask anyone ${want.join(", ")}`);
    asks.resume();
    // Not waited for: the time for answers does not wait for the chat, and a failed say is logged where it is said.
    void deps.say(askLine(want, offer), snapshot.position).catch(() => undefined);
    await clock.sleep(ASK_OPEN_MS, signal);
    if (signal.aborted) return { status: "stopped" };
    // The time for answers is over: a yes from now on is ignored.
    board.withdrawAsk(self);
    const yeses = yesesTo(board, self).filter((yes) => !leftOut(yes.proposer, except));
    const nobody = `nobody ${except === undefined ? "" : "else "}wants to trade ${want.join(", ")} now`;
    const result = deps.dealt?.() ?? (yeses.length === 0 ? { status: "failed" as const, detail: nobody } : await pickYes(deps, yeses));
    if (result.status !== "failed") return result;
    asks.toAnyone.add(want, clock.now());
    return { ...result, detail: [result.detail, next].filter((part) => part !== "").join("; ") };
  } finally {
    board.withdrawAsk(self);
    // The yeses not taken are turned down: their proposals are cancelled, and no score moves.
    for (const yes of yesesTo(board, self)) board.decline(yes.id, self, "not picked");
  }
}

/** Whether `name` is the bot an ask leaves out. */
const leftOut = (name: string, except: string | undefined): boolean => except !== undefined && name.toLowerCase() === except.toLowerCase();

/**
 * What stands open with a bot just asked in vain is closed, with no score: its offer to me is turned down and my proposal to
 * it taken back. A trade agreed with it stands.
 */
export async function closeAsked(on: { readonly board: TradeBoard; readonly trades: Pick<TradeController, "openWith" | "onDecision"> }, self: string, partner: string, snapshot: BotSnapshot): Promise<void> {
  const theirs = on.board.offerFrom(partner, self);
  if (theirs !== undefined) on.board.decline(theirs.id, self, "declined");
  if (on.trades.openWith(partner)?.state === "proposed") await on.trades.onDecision({ action: "cancel", give: [], get: [], first: "me" }, partner, snapshot);
}

/** The yeses to `asker`'s ask still on the board: the only offers that carry a place. */
const yesesTo = (board: TradeBoard, asker: string): BoardOffer[] => board.offersTo(asker).filter((offer) => offer.place !== undefined);

/** How far `name` is from where I stand: by sight, else by the place it gave. */
const whereIs = (snapshot: BotSnapshot, name: string, place: Position): string => `${name} is ${Math.ceil(manhattan(snapshot.position, positionOf(snapshot, name) ?? place))} blocks away.`;

/** One call picks a yes or none; the picked one is accepted as an `accept` in a talk is. */
async function pickYes(deps: AskAnyoneDeps, yeses: readonly BoardOffer[]): Promise<SkillResult> {
  const { signal, persona, board, book, trades, want } = deps;
  const snapshot = await deps.runtime.status();
  if (signal.aborted) return { status: "stopped" };
  // Each place is kept while its offer stands, so a trade walks to where the bot said it is.
  for (const yes of yeses) deps.told(yes.proposer, yes.place!);
  const offers = yeses.map((yes) => ({ name: yes.proposer, line: pickLine(yes.proposer, yes, trades.freeOf(yes.proposer, snapshot)), opinion: book.summaries([yes.proposer]).join(""), where: whereIs(snapshot, yes.proposer, yes.place!) }));
  let pick = "";
  try {
    ({ pick } = await deps.mind.pickOffer({ persona, want, offers }, signal));
  } catch (error) {
    if (!signal.aborted) {
      if (deps.except === undefined) throw error;
      // After a named bot's no, a model that does not answer must not take that no's place in what is said.
      deps.log(`trade: the pick among the yeses failed: ${String(error)}`);
      return { status: "failed", detail: `could not pick among the trades offered for ${want.join(", ")}` };
    }
  }
  const fresh = await deps.runtime.status();
  if (signal.aborted) return { status: "stopped" };
  const dealt = deps.dealt?.();
  if (dealt) return dealt;
  const yes = yeses.find((offer) => offer.proposer === pick);
  // None picked, or its bot took it back meanwhile.
  if (yes === undefined || board.offerFrom(yes.proposer, persona.username)?.id !== yes.id) return { status: "failed", detail: `took none of the trades offered for ${want.join(", ")}` };
  const deal = { action: "accept" as const, give: [...yes.get], get: [...yes.give], first: flipped(yes.first) };
  // Checked as a proposal of the same terms: the same rules, without the chat tier's advice to counter-offer.
  const refused = trades.checkDecision({ ...deal, action: "propose" }, yes.proposer, fresh);
  if (refused !== null) return { status: "failed", detail: `could not take ${yes.proposer}'s trade: ${refused}` };
  deps.picked(yes.proposer);
  const id = await trades.onDecision(deal, yes.proposer, fresh, { heardAt: Date.now(), seenOfferId: yes.id });
  return id === null ? { status: "failed", detail: `the trade with ${yes.proposer} was not agreed` } : { status: "done", detail: agreedDetail(yes.proposer, deal) };
}

/**
 * Whether to ask my model at all, from my record of the asker and my free bag and near chests (the `inventory` it is given
 * counts both): someone I talked with, and I hold a wanted item my running objective is not short of, or lack an offered one.
 */
export function mayAnswer(ask: BoardAsk, record: Relation | null, inventory: BotSnapshot["inventory"], short: readonly string[]): boolean {
  return acquaintance(record) && (ask.want.some((item) => !short.includes(item) && carriedOf(inventory, item) > 0) || ask.offer.some(({ item }) => carriedOf(inventory, item) === 0));
}

/** The first item of `give` my running objective is `short` of: it is not given, as my own offers never hold a need. */
export const findShortGive = (give: readonly { readonly item: string }[], short: readonly string[]): string | undefined => give.find(({ item }) => short.includes(item))?.item;

/** What an answer to another's ask runs on. */
export interface AnswerDeps {
  readonly persona: Persona;
  readonly runtime: Pick<BotRuntime, "status">;
  readonly signal: AbortSignal;
  readonly board: TradeBoard;
  readonly book: Pick<RelationBook, "get" | "summaries">;
  readonly trades: Pick<TradeController, "openWith" | "checkDecision" | "onDecision" | "owed">;
  readonly mind: Pick<Mind, "answerAsk">;
  /** What my own near chests hold (the bag's counts and the chests' are read together by {@link storedFree}). */
  readonly stored: (snapshot: BotSnapshot) => Promise<readonly HeldStock[]>;
  readonly lacks: (inventory: BotSnapshot["inventory"]) => readonly string[];
  /** The items my running objective is short of its count: none of them is given. */
  readonly short: (inventory: BotSnapshot["inventory"]) => readonly string[];
  /** Whether trading can be taken on now. */
  readonly open: (snapshot: BotSnapshot) => boolean;
  /** Keeps the place the asker's ask carries. */
  readonly told: (name: string, place: Position) => void;
  /** Says `line` to all, ending with `place`. */
  readonly say: (line: string, place: Position) => Promise<void>;
  readonly log: (line: string) => void;
}

/**
 * The near chest rows less what the agreed trades keep of them: per item, the owed count the bag cannot cover (`heldTotal`
 * less the carried count), taken off the rows as {@link freeStacks} takes a bag's held counts.
 */
function storedFree(rows: readonly HeldStock[], inventory: BotSnapshot["inventory"], owed: readonly OwedItem[]): HeldStock[] {
  const kept = new Map<string, number>();
  for (const item of new Set(rows.map((row) => row.item))) {
    const count = Math.max(0, heldTotal(owed, item) - carriedOf(inventory, item));
    if (count > 0) kept.set(item, count);
  }
  // `freeStacks` keys its stacks by `name`; a chest row keys its item by `item`.
  return freeStacks(rows.map((row) => ({ ...row, name: row.item })), kept).map(({ name: _name, ...row }) => row);
}

/** The model's answer to `ask`, or null when the ask ended first: its call ends with it, queued or running. */
async function replyTo({ board, signal, mind }: AnswerDeps, ask: BoardAsk, input: AskAnswerInput): Promise<AskAnswer | null> {
  const ended = board.askEndSignal(ask);
  try {
    return await mind.answerAsk(input, AbortSignal.any([signal, ended]));
  } catch (error) {
    if (ended.aborted && !signal.aborted) return null;
    throw error;
  }
}

/**
 * My answer to `ask`. A yes whose terms pass the trade checks goes on the board as my proposal to the asker, with my
 * place, and is said aloud; anything else says nothing. Nothing is done with the talk I am in.
 */
export async function answerAsk(deps: AnswerDeps, ask: BoardAsk): Promise<void> {
  const { persona, signal, board, book, trades, log } = deps;
  const self = persona.username;
  const from = ask.from;
  if (leftOut(self, ask.except)) return;
  const snapshot = await deps.runtime.status();
  // With a trade or an offer already open between us, the answer would replace or cross it.
  const busy = () => trades.openWith(from) !== undefined || board.offerFrom(from, self) !== undefined;
  // What agreed or held trades keep back is not mine to give or to read as carried, in the bag or the chests near.
  const owed = trades.owed();
  const near = await deps.stored(snapshot);
  const bag = freeInventory(snapshot.inventory, owed);
  const held = freeInventory(withStored(snapshot.inventory, near), owed);
  if (signal.aborted || busy() || !mayAnswer(ask, book.get(from), held, deps.short(held)) || !deps.open(snapshot)) return;
  const reply = await replyTo(deps, ask, {
    persona, asker: from, want: ask.want, offer: ask.offer, bag, stored: storedFree(near, snapshot.inventory, owed), lacks: deps.lacks(held),
    opinion: book.summaries([from]).join(""), where: whereIs(snapshot, from, ask.place),
  });
  const over = () => signal.aborted || board.askFrom(from) !== ask;
  if (reply === null || !reply.yes || over()) return;
  if (reply.give.length === 0 && reply.get.length === 0) return log(`trade: yes to ${from} dropped: it names no item`);
  deps.told(from, ask.place);
  const now = await deps.runtime.status();
  const nowNear = await deps.stored(now);
  const kept = findShortGive(reply.give, deps.short(freeInventory(withStored(now.inventory, nowNear), trades.owed())));
  if (kept !== undefined) return log(`trade: yes to ${from} dropped: my objective lacks ${kept}`);
  const deal = { action: "propose" as const, give: [...reply.give], get: [...reply.get], first: reply.first };
  const refused = trades.checkDecision(deal, from, now);
  if (refused !== null) return log(`trade: yes to ${from} dropped: ${refused}`);
  // A talk may have opened a trade between us while the model thought: it stands.
  if (over() || busy()) return;
  const id = await trades.onDecision(deal, from, now);
  const posted = board.offerFrom(self, from);
  if (id === null || posted?.id !== id) return;
  // The ask ended while the proposal was written: it is taken back, as the yeses of an ended ask are.
  if (over()) return board.decline(id, from, "not picked");
  board.post({ ...posted, place: now.position });
  log(`trade: yes to ${from}`);
  await deps.say(`I can: ${sideText(posted.give) || "nothing"} for ${sideText(posted.get) || "nothing"}.`, now.position);
}
