// The work prompt's chest lines (spec 2026-12-23-collab-s2a-chests D6): the offer of a house near, what is lent to this bot and
// what became of each ask it made, one fact a line. They say what is so and what can be done, and rank nothing.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { grantRow, grantSql } from "../bot-data-sql.ts";
import type { WorkInput } from "../mind.ts";
import { namesWords } from "../names-words.ts";
import { shownAt, type PromptPart } from "../prompt-budget.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { ChestOffer } from "./chest-asks.ts";
import { leftToTake, opOf, type ChestAsk, type ChestBoard, type ChestLoan, type ChestOp, type LendNo } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";

const MINUTE_MS = 60_000;

/**
 * A grant row ending this much before its loan still shows that grant: 2.5 times the about 2 s step of the WSL wall clock
 * (`monotonic-clock.ts`), between the write and the read. A wider margin only loses grant.
 */
const WRITTEN_SLACK_MS = 5_000;

/** How an ask is made: `askChest` whispers and does not walk. */
export const ASK_HOW = "by whisper, at any distance (no walk there)";

/** How an ask to take works, after "their chest": `get_items` takes from the chests of a yes. */
export const ASK_FACTS = `${ASK_HOW}; after their yes, get_items takes them from that chest`;

/** How an ask to put works, after "their chest": `store_items` puts what a yes allows there. */
export const PUT_FACTS = `${ASK_HOW}; after their yes, store_items puts them there`;

/** Chest lines kept per shrink level, from the first: the offer is the first. */
const CHEST_LINES_SHOWN = [Infinity, 4, 2];

export const itemsText = (items: readonly ItemCount[]): string => items.map((entry) => `${entry.count} ${entry.item}`).join(" and ");

interface LendNoWords {
  /** What the owner's chat call reads after what was asked. */
  readonly owner: string;
  /** Why the asker was refused, as its ledger and its line end. */
  readonly because: string;
  /** The asker's line where "refused to lend you" would not say it. */
  readonly line?: (owner: string, what: string) => string;
  /** The asker's chest offer of that owner, where it says this and offers no ask. */
  readonly offer?: (owner: string) => string;
  /** How that offer notes the ask ended, where "they refused" would be untrue. */
  readonly ended?: string;
}

/** The one place of what each side reads of a no the code gave ({@link LendNo}). */
const LEND_NO: Readonly<Record<LendNo, LendNoWords>> = {
  stranger: {
    owner: "They are no member of your village and not your friend: you do not lend to them. You may offer them a trade.",
    because: "they lend only to their village and friends",
    line: (owner, what) => `${owner} lends from their chests only to their village and friends: you can trade with them for ${what}`,
    offer: (owner) => `${owner} lends only to their village and friends: you can trade with them`,
  },
  // Nothing may have been lent before (a share of a few items is none), so it says no "more".
  limit: {
    owner: "You may lend them none of it for now.",
    because: "they may lend you none of it for now",
    line: (owner, what) => `${owner} may lend you none of ${what} for now: you can trade with them for it`,
  },
  "none-known": {
    owner: "You know of none of it in your chests, so you have none to lend them.",
    because: "they know of none in their chests",
    line: (owner, what) => `you asked ${owner} for ${what}: they know of none in their chests`,
    ended: "they knew of none",
  },
  "none-free": {
    owner: "Your chests hold some, but all of it is owed in a trade or already lent, so you cannot lend it.",
    because: "none of it is free any more: it is owed in a trade, lent or already taken",
  },
};

/** The owner's chat line for an ask it may not lend for; `asker` is its name as the prompt quotes it. */
export const barredLine = (asker: string, items: readonly ItemCount[], why: LendNo): string => `${asker} asks for ${itemsText(items)} from your chests. ${LEND_NO[why].owner}`;

/** The code's reason of a no to `ask`; undefined for the owner's own no, or no no at all. */
export const whyRefused = ({ answer }: ChestAsk): LendNo | undefined => (answer?.lend === "no" ? answer.why : undefined);

/** What a refusal of `ask` adds for the asker: why, when the code gave the no. */
export function refusalBecause(ask: ChestAsk): string {
  const why = whyRefused(ask);
  return why === undefined ? "" : `: ${LEND_NO[why].because}`;
}

/** What `ask` asked for, after "your ask": goods out of their chest, the asker's own back, or to keep the asker's in it. */
export function askedFor(ask: ChestAsk): string {
  if (opOf(ask) === "put") return `to keep ${itemsText(ask.items)} in their chest`;
  return ask.back === true ? `for your ${itemsText(ask.items)} back` : `for ${itemsText(ask.items)}`;
}

/** What the ledger keeps of a no, or of a silence, to `ask`. */
export function deniedWhy(ask: ChestAsk): { readonly refused: string; readonly ignored: string } {
  const what = itemsText(ask.items);
  if (opOf(ask) === "put") return { refused: `refused to keep ${what} in their chest for you`, ignored: `did not answer when you asked to keep ${what} in their chest` };
  if (ask.back === true) return { refused: `refused to give you back ${what} that you put in their chest`, ignored: `did not answer when you asked for your ${what} back` };
  return { refused: `refused to lend you ${what}${refusalBecause(ask)}`, ignored: `did not answer when you asked for ${what} from their chest` };
}

/** The asker's line for a refused ask; a put and an ask of one's own goods back have no code's reason to say (no share bounds them). */
function refusedLine(ask: ChestAsk, owner: string, what: string): string {
  if (opOf(ask) === "put") return `${owner} refused to keep ${what} for you`;
  if (ask.back === true) return `${owner} refused to give your ${what} back`;
  const why = whyRefused(ask);
  return (why === undefined ? undefined : LEND_NO[why].line?.(owner, what)) ?? `${owner} refused to lend you ${what}${refusalBecause(ask)}`;
}

/** The work prompt's chest lines: the offers (with them, the `ask_chest` usage line), then what is lent and what became of the asks. */
export interface ChestWorkLines {
  /** The offer of goods out of a house near. */
  readonly offer?: string;
  /** Whom can be asked for goods, on an order with no offer of goods (with it, the `ask_chest` usage line): {@link askableText}. */
  readonly askable?: string;
  /** The offer of room in a house near, after a store that found none. */
  readonly putOffer?: string;
  readonly states: readonly string[];
  /** What this bot put in others' chests and can ask back (with it, the `ask_chest` usage line): its own part ({@link leftPart}). */
  readonly left?: string;
}

/** What the lines read: the chest board, this bot's grant rows and the clocks. */
export interface ChestLinesDeps {
  readonly self: string;
  readonly board: ChestBoard;
  readonly runtime: Pick<BotRuntime, "queryBotData">;
  readonly grantMinutes: number;
  /** The monotonic clock the board's times run on. */
  readonly now: () => number;
  /** The wall clock a grant's end is written on; `Date.now` when absent. */
  readonly wallNow?: () => number;
  readonly isOnline: (name: string) => boolean;
  readonly log: (line: string) => void;
}

/** How an ask that ended is put after the offer. */
const ENDED_WORDS = { refused: "they refused", "no answer": "no answer", unread: "they had not read it in time" } as const;

/**
 * Whether an ask that ran out was never read by its owner: that is not their silence. A late answer shows they read it. A
 * player was whispered it, with no chat call of this brain to show it was read: it reads as not answered.
 */
export const neverRead = ({ player, heard, late }: ChestAsk): boolean => player !== true && heard !== true && late === undefined;

/** What the offer says in place of an ask, for an owner that lends me nothing: a fact, so no ask goes with it. */
export const closedOffer = ({ owner, ended }: ChestOffer): string | undefined => (ended?.why === undefined ? undefined : LEND_NO[ended.why].offer?.(quotedName(owner)));

/** Whom an order's work call with no offer of goods says can be asked (plan 2026-12-29-ask-on-order), and how the ask works. */
export const askableText = (owners: readonly string[]): string => `you can ask ${namesWords(owners.map(quotedName), "or")} for items from their chest ${ASK_FACTS}`;

/**
 * The chest offer (spec D6), as the goal hint and the work line say it alike: the items lacked (three named, the rest
 * counted), whose house is near, how the ask works ({@link ASK_FACTS}) and how my last ask of that owner ended. It says
 * whose house, never what the chest holds. For an owner that lends me nothing it says that instead ({@link closedOffer}).
 */
export function chestOfferText(offer: ChestOffer): string {
  const closed = closedOffer(offer);
  if (closed !== undefined) return closed;
  const { owner, lacked, ended, op } = offer;
  const named = lacked.slice(0, 3).join(", ");
  const more = lacked.length > 3 ? ` and ${lacked.length - 3} more` : "";
  const note = ended === undefined ? "" : ` (you asked ${ended.minutesAgo} min ago: ${(ended.why && LEND_NO[ended.why].ended) ?? ENDED_WORDS[ended.state]})`;
  const [why, ask] = op === "put" ? ["your store found no room", `to keep items in their chest ${PUT_FACTS}`] : [`you lack ${named}${more}`, `for items from their chest ${ASK_FACTS}`];
  return `${why}: ${quotedName(owner)} has a house near: you can ask them ${ask}${note}`;
}

/**
 * The grant rows of the loan's op the runtime holds from its owner (null for a row that is none), each with whether its grant
 * is this loan's: one that ends before the loan does, less {@link WRITTEN_SLACK_MS}, is an earlier grant's. Empty for a name
 * that could break the SQL.
 */
export async function loanRows({ self, runtime, now, grantMinutes, wallNow = Date.now }: ChestLinesDeps, loan: ChestLoan) {
  const sql = grantSql(self, loan.ask.owner, opOf(loan.ask));
  if (sql === null) return [];
  const rows = (await runtime.queryBotData(sql)).map(grantRow);
  const end = wallNow() + loan.lentAt + grantMinutes * MINUTE_MS - now();
  return rows.map((row) => (row === null ? null : { ...row, ofLoan: Date.parse(row.expiresAt) >= end - WRITTEN_SLACK_MS }));
}

/** A loan's line, and whether its grant rows are there to be read: until then nothing can be taken or put by it. */
interface LentLine {
  readonly text: string;
  readonly recorded: boolean;
}

/**
 * What an open loan lets the bot take: each asked item the grant rows still allow, nothing once all are at 0. Rows that cannot
 * be read give the items without counts (logged once a loan, in `unread`); a body that is away is thrown.
 */
async function lentLine(deps: ChestLinesDeps, loan: ChestLoan, unread: WeakSet<ChestLoan>): Promise<LentLine | undefined> {
  // A loan with nothing left waits for its revoke: there is nothing to say of it.
  if (leftToTake(loan).length === 0) return undefined;
  const { items, ask: { owner } } = loan;
  const name = quotedName(owner);
  const put = opOf(loan.ask) === "put";
  try {
    const rows = (await loanRows(deps, loan)).flatMap((row) => (row?.ofLoan === true ? [row] : []));
    if (rows.length === 0) return { text: `${name} said yes to ${put ? "keeping " : ""}${itemsText(items)}: not recorded yet, you cannot ${put ? "put it there" : "take it"}`, recorded: false };
    // The rows may still show the grant from before the lender moved it: the loan says no more than it holds.
    const held = new Map(leftToTake(loan).map(({ item, count }) => [item, count]));
    const left = items.flatMap(({ item }) => rows.filter((row) => row.item === item).map((row) => ({ item, count: Math.min(row.remaining, held.get(item) ?? 0) }))).filter(({ count }) => count > 0);
    return left.length === 0 ? undefined : { text: openLine(name, loan, left), recorded: true };
  } catch (error) {
    if (bodyAway(error)) throw error;
    if (!unread.has(loan)) deps.log(`could not read what ${owner} lent me, so its line names no counts: ${String(error)}`);
    unread.add(loan);
    const stillLent = leftToTake(loan).map(({ item }) => item);
    return stillLent.length === 0 ? undefined : { text: `${name} said yes to ${put ? "keeping " : ""}${stillLent.join(" and ")}`, recorded: false };
  }
}

/**
 * What `left` of an open loan says can be done. A player's yes names no chest: the step looks for them in their claim
 * (`gathering/claim-chests.ts`). A bot's yes that named none says so, since nothing can be taken or put. It says that nothing
 * is moved yet: the order check read "lends you 8 slime_ball" as had, and closed the order (live 2026-12-29).
 */
function openLine(name: string, { ask }: ChestLoan, left: readonly ItemCount[]): string {
  const none = ask.answer?.lend === "yes" && ask.answer.places.length === 0;
  const looks = (step: string): string => `${step} looks for the chests of their claim`;
  if (opOf(ask) === "put") {
    const how = none && ask.player !== true ? ", but you know no chest of theirs with room" : `, not put there yet: ${ask.player === true ? looks("store_items") : "store_items puts them there"}`;
    return `${name} lets you put ${itemsText(left)} in their chests${how}`;
  }
  const how = none && ask.player !== true ? ", but you know no chest of theirs that holds it" : `, not taken yet: ${ask.player === true ? looks("get_items") : "get_items takes them"}`;
  return `${name} ${ask.back === true ? "gives you back" : "lends you"} ${itemsText(left)} from their chests${how}`;
}

/** The line of an ask that ended with nothing lent: refused, its owner gone, or not answered in time. */
function endedLine(ask: ChestAsk, state: "refused" | "left" | "no answer", name: string): string {
  if (state === "refused") return refusedLine(ask, name, itemsText(ask.items));
  const asked = askedFor(ask);
  if (state === "left") return `${name} left the game: your ask ${asked} is over`;
  if (neverRead(ask)) return `${name} had not read your ask ${asked} in time`;
  const late = opOf(ask) === "put" ? "you may not put it there" : "nothing is lent";
  return `${name} did not answer your ask ${asked}${ask.late === "yes" ? `; their yes came too late: ${late}` : ""}`;
}

/**
 * What became of one ask of mine: waiting, or for the grant's minutes after it was made, how it ended. Nothing for one that
 * was lent (the loan's line says that) or whose owner left and is in the game again.
 */
function askLine({ self, board, now, grantMinutes, isOnline }: ChestLinesDeps, ask: ChestAsk): string | undefined {
  const state = board.state(ask.owner, self, now());
  const name = quotedName(ask.owner);
  if (state === "waiting") return `you asked ${name} ${askedFor(ask)}: no answer yet`;
  if (state === null || state === "lent" || now() - ask.postedAt >= grantMinutes * MINUTE_MS) return undefined;
  if (state === "left" && isOnline(ask.owner)) return undefined;
  return endedLine(ask, state, name);
}

/** My ask as a wait for its owner reads it: `answered` once there is nothing more to wait for, with the chest lines' words. */
export interface AskNews {
  readonly answered: boolean;
  readonly words: string;
  /** The owner has given no answer at all: a yes still waited on for its grant is one, and is not this. */
  readonly silent?: true;
}

/**
 * What `ask`, waiting when a wait for its owner began, reads as now. A yes is answered once its grant rows are there: until
 * then nothing can be taken. A player who left the game is the wait's to see: the board keeps their ask.
 */
export async function askNews(deps: ChestLinesDeps, ask: ChestAsk, unread: WeakSet<ChestLoan>): Promise<AskNews> {
  const { board, self, now, grantMinutes } = deps;
  const name = quotedName(ask.owner);
  const put = opOf(ask) === "put";
  const state = board.state(ask.owner, self, now());
  // While a wait runs, only the owner's stop takes its ask off the board.
  if (board.ask(ask.owner, self) !== ask || state === null) return { answered: true, words: `${name} took back their yes: ${put ? "you may not put it there" : "nothing is lent"}` };
  if (state === "waiting") return { answered: false, words: `${name} has not answered yet`, silent: true };
  if (state !== "lent") return { answered: true, words: endedLine(ask, state, name) };
  const loan = board.loan(ask.owner, self, now(), grantMinutes * MINUTE_MS, opOf(ask));
  const lent = loan === undefined ? undefined : await lentLine(deps, loan, unread);
  return lent === undefined ? { answered: true, words: `${name} said yes, with nothing left to ${put ? "put" : "take"}` } : { answered: lent.recorded, words: lent.text };
}

/** The chest lines of one work call: `offer` and `putOffer` in words, a line for each open loan, then one for each ask of mine. */
export async function chestWorkLines(deps: ChestLinesDeps, offer: ChestOffer | undefined, unread: WeakSet<ChestLoan>, putOffer?: ChestOffer): Promise<ChestWorkLines> {
  const { board, self, now, grantMinutes } = deps;
  const lent: string[] = [];
  for (const loan of board.loansTo(self)) {
    if (board.loan(loan.ask.owner, self, now(), grantMinutes * MINUTE_MS, opOf(loan.ask)) !== loan) continue;
    const line = await lentLine(deps, loan, unread);
    if (line !== undefined) lent.push(line.text);
  }
  const asked = board.asksBy(self).flatMap((ask) => askLine(deps, ask) ?? []);
  const states = [...lent, ...asked];
  const put = putOffer === undefined ? {} : { putOffer: chestOfferText(putOffer) };
  if (offer === undefined) return { ...put, states };
  // `ChestWorkLines.offer` is what brings the `ask_chest` usage line, so an owner that lends me nothing is said as a state.
  const closed = closedOffer(offer);
  return closed !== undefined ? { ...put, states: [closed, ...states] } : { offer: chestOfferText(offer), ...put, states };
}

/** The ops the work prompt of this input offers `ask_chest` for: those whose offer it shows (and take, with an owner to name or goods of its own to ask back), none while a situation event decides. */
export function askedOps({ chestLines, situation }: Pick<WorkInput, "chestLines" | "situation">): readonly ChestOp[] {
  if (situation !== undefined) return [];
  const takes = chestLines?.offer !== undefined || chestLines?.askable !== undefined || chestLines?.left !== undefined;
  return [...(takes ? ["take" as const] : []), ...(chestLines?.putOffer === undefined ? [] : ["put" as const])];
}

/** The line of what this bot can ask back as its own part of the work message, shed whole and before any other; none while a situation event decides. */
export function leftPart({ chestLines, situation }: Pick<WorkInput, "chestLines" | "situation">): PromptPart {
  const line = situation === undefined ? chestLines?.left : undefined;
  return { key: "chest_left", render: (level) => (level === 0 && line !== undefined ? `- ${line}.` : ""), maxLevel: 1, before: "\n" };
}

/** Whether the work prompt of this input offers the `ask_chest` step ({@link askedOps}). */
export function offersAskChest(input: Pick<WorkInput, "chestLines" | "situation">): boolean {
  return askedOps(input).length > 0;
}

/** The chest lines as a part of the work message: none while a situation event decides; the last lines are shed first. */
export function chestPart({ chestLines, situation }: Pick<WorkInput, "chestLines" | "situation">): PromptPart {
  const offers = [chestLines?.offer, chestLines?.askable, chestLines?.putOffer].filter((offer) => offer !== undefined);
  const lines = chestLines === undefined || situation !== undefined ? [] : [...offers, ...chestLines.states];
  const render = (level: number): string => {
    const shown = lines.slice(0, shownAt(CHEST_LINES_SHOWN, level));
    const left = lines.length - shown.length;
    return [...shown.map((line) => `- ${line}.`), ...(left > 0 ? [`- and ${left} more about chests.`] : [])].join("\n");
  };
  const label = (level: number) => `chests: ${Math.min(lines.length, shownAt(CHEST_LINES_SHOWN, level))} of ${lines.length} lines`;
  return { key: "chests", render, maxLevel: CHEST_LINES_SHOWN.length - 1, label, before: "\n" };
}
