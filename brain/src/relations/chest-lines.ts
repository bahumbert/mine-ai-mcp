// The work prompt's chest lines (spec 2026-12-23-collab-s2a-chests D6): the offer of a house near, what is lent to this bot and
// what became of each ask it made, one fact a line. They say what is so and what can be done, and rank nothing.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { grantRow, takeGrantSql } from "../bot-data-sql.ts";
import type { WorkInput } from "../mind.ts";
import { shownAt, type PromptPart } from "../prompt-budget.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { ChestOffer } from "./chest-asks.ts";
import { leftToTake, type ChestAsk, type ChestBoard, type ChestLoan, type LendNo } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";

const MINUTE_MS = 60_000;

/**
 * A grant row ending this much before its loan still shows that grant: 2.5 times the about 2 s step of the WSL wall clock
 * (`monotonic-clock.ts`), between the write and the read. A wider margin only loses grant.
 */
const WRITTEN_SLACK_MS = 5_000;

/** How an ask works, after "their chest": `askChest` whispers and does not walk; `get_items` takes from the chests of a yes. */
export const ASK_FACTS = "by whisper, at any distance (no walk there); after their yes, get_items takes them from that chest";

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

/** The asker's line for a refused ask. */
function refusedLine(ask: ChestAsk, owner: string, what: string): string {
  const why = whyRefused(ask);
  return (why === undefined ? undefined : LEND_NO[why].line?.(owner, what)) ?? `${owner} refused to lend you ${what}${refusalBecause(ask)}`;
}

/** The work prompt's chest lines: the offer (with it, the `ask_chest` usage line), then what is lent and what became of the asks. */
export interface ChestWorkLines {
  readonly offer?: string;
  readonly states: readonly string[];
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

/** Whether an ask that ran out was never read by its owner: that is not their silence. A late answer shows they read it. */
export const neverRead = ({ heard, late }: ChestAsk): boolean => heard !== true && late === undefined;

/** What the offer says in place of an ask, for an owner that lends me nothing: a fact, so no ask goes with it. */
const closedOffer = ({ owner, ended }: ChestOffer): string | undefined => (ended?.why === undefined ? undefined : LEND_NO[ended.why].offer?.(quotedName(owner)));

/**
 * The chest offer (spec D6), as the goal hint and the work line say it alike: the items lacked (three named, the rest
 * counted), whose house is near, how the ask works ({@link ASK_FACTS}) and how my last ask of that owner ended. It says
 * whose house, never what the chest holds. For an owner that lends me nothing it says that instead ({@link closedOffer}).
 */
export function chestOfferText(offer: ChestOffer): string {
  const closed = closedOffer(offer);
  if (closed !== undefined) return closed;
  const { owner, lacked, ended } = offer;
  const named = lacked.slice(0, 3).join(", ");
  const more = lacked.length > 3 ? ` and ${lacked.length - 3} more` : "";
  const note = ended === undefined ? "" : ` (you asked ${ended.minutesAgo} min ago: ${(ended.why && LEND_NO[ended.why].ended) ?? ENDED_WORDS[ended.state]})`;
  return `you lack ${named}${more}: ${quotedName(owner)} has a house near: you can ask them for items from their chest ${ASK_FACTS}${note}`;
}

/**
 * The take rows the runtime holds from the loan's owner (null for a row that is none), each with whether its grant is this
 * loan's: one that ends before the loan does, less {@link WRITTEN_SLACK_MS}, is an earlier grant's. Empty for a name that
 * could break the SQL.
 */
export async function loanRows({ self, runtime, now, grantMinutes, wallNow = Date.now }: ChestLinesDeps, loan: ChestLoan) {
  const sql = takeGrantSql(self, loan.ask.owner);
  if (sql === null) return [];
  const rows = (await runtime.queryBotData(sql)).map(grantRow);
  const end = wallNow() + loan.lentAt + grantMinutes * MINUTE_MS - now();
  return rows.map((row) => (row === null ? null : { ...row, ofLoan: Date.parse(row.expiresAt) >= end - WRITTEN_SLACK_MS }));
}

/**
 * What an open loan lets the bot take: each asked item the grant rows still allow, nothing once all are at 0. Rows that cannot
 * be read give the items without counts (logged once a loan, in `unread`); a body that is away is thrown.
 */
async function lentLine(deps: ChestLinesDeps, loan: ChestLoan, unread: WeakSet<ChestLoan>): Promise<string | undefined> {
  const { items, ask: { owner, answer } } = loan;
  const name = quotedName(owner);
  try {
    const rows = (await loanRows(deps, loan)).flatMap((row) => (row?.ofLoan === true ? [row] : []));
    if (rows.length === 0) return `${name} said yes to ${itemsText(items)}: not recorded yet, you cannot take it`;
    const left = items.flatMap(({ item }) => rows.filter((row) => row.item === item && row.remaining > 0).map((row) => ({ item, count: row.remaining })));
    if (left.length === 0) return undefined;
    const unknown = answer?.lend === "yes" && answer.places.length === 0 ? ", but you know no chest of theirs that holds it" : "";
    return `${name} lends you ${itemsText(left)} from their chests${unknown}`;
  } catch (error) {
    if (bodyAway(error)) throw error;
    if (!unread.has(loan)) deps.log(`could not read what ${owner} lent me, so its line names no counts: ${String(error)}`);
    unread.add(loan);
    const stillLent = leftToTake(loan).map(({ item }) => item);
    return stillLent.length === 0 ? undefined : `${name} said yes to ${stillLent.join(" and ")}`;
  }
}

/**
 * What became of one ask of mine: waiting, or for the grant's minutes after it was made, how it ended. Nothing for one that
 * was lent (the loan's line says that) or whose owner left and is in the game again.
 */
function askLine({ self, board, now, grantMinutes, isOnline }: ChestLinesDeps, ask: ChestAsk): string | undefined {
  const state = board.state(ask.owner, self, now());
  const name = quotedName(ask.owner);
  const what = itemsText(ask.items);
  if (state === "waiting") return `you asked ${name} for ${what}: no answer yet`;
  if (state === null || state === "lent" || now() - ask.postedAt >= grantMinutes * MINUTE_MS) return undefined;
  if (state === "refused") return refusedLine(ask, name, what);
  if (state === "left") return isOnline(ask.owner) ? undefined : `${name} left the game: your ask for ${what} is over`;
  if (neverRead(ask)) return `${name} had not read your ask for ${what} in time`;
  return `${name} did not answer your ask for ${what}${ask.late === "yes" ? "; their yes came too late: nothing is lent" : ""}`;
}

/** The chest lines of one work call: `offer` in words, a line for each open loan, then one for each ask of mine. */
export async function chestWorkLines(deps: ChestLinesDeps, offer: ChestOffer | undefined, unread: WeakSet<ChestLoan>): Promise<ChestWorkLines> {
  const { board, self, now, grantMinutes } = deps;
  const lent: string[] = [];
  for (const loan of board.loansTo(self)) {
    if (board.loan(loan.ask.owner, self, now(), grantMinutes * MINUTE_MS) !== loan) continue;
    const line = await lentLine(deps, loan, unread);
    if (line !== undefined) lent.push(line);
  }
  const asked = board.asksBy(self).flatMap((ask) => askLine(deps, ask) ?? []);
  const states = [...lent, ...asked];
  if (offer === undefined) return { states };
  // `ChestWorkLines.offer` is what brings the `ask_chest` usage line, so an owner that lends me nothing is said as a state.
  const closed = closedOffer(offer);
  return closed !== undefined ? { states: [closed, ...states] } : { offer: chestOfferText(offer), states };
}

/** Whether the work prompt of this input offers the `ask_chest` step: it shows the offer, and no situation event decides. */
export function offersAskChest(input: Pick<WorkInput, "chestLines" | "situation">): boolean {
  return input.situation === undefined && input.chestLines?.offer !== undefined;
}

/** The chest lines as a part of the work message: none while a situation event decides; the last lines are shed first. */
export function chestPart({ chestLines, situation }: Pick<WorkInput, "chestLines" | "situation">): PromptPart {
  const offer = chestLines?.offer;
  const lines = chestLines === undefined || situation !== undefined ? [] : [...(offer === undefined ? [] : [offer]), ...chestLines.states];
  const render = (level: number): string => {
    const shown = lines.slice(0, shownAt(CHEST_LINES_SHOWN, level));
    const left = lines.length - shown.length;
    return [...shown.map((line) => `- ${line}.`), ...(left > 0 ? [`- and ${left} more about chests.`] : [])].join("\n");
  };
  const label = (level: number) => `chests: ${Math.min(lines.length, shownAt(CHEST_LINES_SHOWN, level))} of ${lines.length} lines`;
  return { key: "chests", render, maxLevel: CHEST_LINES_SHOWN.length - 1, label, before: "\n" };
}
