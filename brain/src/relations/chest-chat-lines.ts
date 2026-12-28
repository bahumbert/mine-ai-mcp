// The chat call's chest lines and the reading of its reply's "lend" and "lent" (spec 2026-12-23-collab-s2a-chests D4, D10).
import { quotedSignText } from "../claim-text.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import { barredLine } from "./chest-lines.ts";
import { sideText } from "./items.ts";
import type { ItemCount } from "./types.ts";

const LEND_ANSWERS = ["yes", "no", "stop"] as const;

/** What this bot's chests hold of the asked items, as the line says it: "none of it" when they hold none. */
function heldText(held: readonly ItemCount[]): string {
  return held.length === 0 ? "none of it" : sideText(held);
}

/** An ask of `name` to put items in this bot's chest, with how many of its chests have room; `refuses`: only "no" is offered. */
function putAskLine(name: string, { list, rooms = 0 }: NonNullable<NonNullable<ChatInput["chest"]>["asked"]>, refuses: boolean): string {
  const room = rooms === 0 ? "you know of no chest of yours with room" : `${rooms} of your chests that you know ${rooms === 1 ? "has" : "have"} room`;
  const yes = refuses ? "" : `"lend": "yes" to let them put it there, "lend": ${countsShape(list)} to take fewer, `;
  return `${name} asks to put ${sideText(list)} in your chest; ${room}. Answer ${yes}"lend": "no" to refuse; leave "lend" out to say nothing about it.`;
}

/** An ask of `name` for items out of this bot's chests, with what they hold of it; no "yes" for a speaker the roll turned down or with nothing free. */
function takeAskLine(name: string, { list, held, kept, most, back }: NonNullable<NonNullable<ChatInput["chest"]>["asked"]>, refuses: boolean): string {
  // Their own goods: what the chests hold and the roll say nothing about giving them back. The turned-down line stands
  // beside this one, so it is said that that line does not cover them.
  if (back === true) {
    const own = refuses ? ` These are ${name}'s own goods: what you were told about turning ${name} down does not cover them.` : "";
    return `${name} asks for ${sideText(list)} from your chests, which ${name} put there on your yes. Answer "lend": "yes" to give it back, "lend": "no" to refuse; leave "lend" out to say nothing about it.${own}`;
  }
  const yes = refuses || kept === "all" ? "" : `"lend": "yes" to lend it out of your chests, "lend": ${countsShape(list)} to lend fewer, `;
  const holding = kept === "all" ? "your chests hold some, but all of it is owed in a trade or already lent, so you cannot lend it"
    : kept === "part" ? `${heldText(held)} free to lend; the rest in your chests is owed in a trade or already lent`
    : `your chests hold ${heldText(held)}`;
  const limit = most === undefined ? "" : ` You may lend at most ${sideText(most)}.`;
  return `${name} asks you for ${sideText(list)}; ${holding}.${limit} Answer ${yes}"lend": "no" to refuse; leave "lend" out to say nothing about it.`;
}

/** The grant open to `name`, not yet taken: a loan, or their own goods given back. */
function lentLine(name: string, { list, back }: NonNullable<NonNullable<ChatInput["chest"]>["lentOpen"]>): string {
  const [what, stops] = back === true ? [`let ${name} take back ${sideText(list)}`, "stops that"] : [`lent ${name} ${sideText(list)}`, "takes the grant back"];
  return `You ${what} from your chests, not yet taken: "lend": "stop" ${stops}; leave "lend" out to keep it as it is.`;
}

/**
 * This bot's lines for a player it asked (spec D10): its pending ask, and what they lend it or let it put, each read in
 * "lent". One "stop" ends both leaves, so they are one line.
 */
function playerLines(name: string, chest: ChatInput["chest"]): readonly string[] {
  const { iAsked, lentToMe, putToMe } = chest ?? {};
  const own = iAsked?.back === true ? ", which you put there on their yes" : "";
  const asked = iAsked === undefined ? "" : `You asked ${name} ${iAsked.put === true ? `to let you put ${sideText(iAsked.list)} in their chest` : `for ${sideText(iAsked.list)} from their chests${own}`}. "lent": "yes" when their message says you may, ${countsShape(iAsked.list)} if only that many, "lent": "no" when it refuses; leave "lent" out when it says neither.`;
  const leaves = [
    ...(lentToMe === undefined ? [] : [`${lentToMe.back === true ? "gives you back" : "lends you"} ${sideText(lentToMe.list)} from their chests`]),
    ...(putToMe === undefined ? [] : [`lets you put ${sideText(putToMe.list)} ${lentToMe === undefined ? "in their chests" : "there"}`]),
  ];
  const shape = countsShape([...(lentToMe?.list ?? []), ...(putToMe?.list ?? [])]);
  // A new total is in all, what already moved included, while the list shown is what is left: the line says so.
  const moved = [...(lentToMe?.moved ?? []), ...(putToMe?.moved ?? [])];
  const counted = moved.length === 0 ? "" : ` (${sideText(moved)} already moved count in it)`;
  const open = leaves.length === 0 ? "" : `${name} ${leaves.join(" and ")}. "lent": "stop" when their message takes that back, ${shape} when it sets a new total${counted}; else leave "lent" out.`;
  return [asked, open];
}

/**
 * The owner's chest lines for the speaker (spec 2026-12-23-collab-s2a-chests D4, D11): the ask pending from it, what this
 * bot's chests hold of it (or how many have room), and the "lend" answer, or why this bot may not lend for it, with no answer
 * to give; and a grant or a leave to put open to it, with its "stop". Then this bot's own lines for a player it asked
 * ({@link playerLines}). "" when none is open, so a prompt without chest facts is unchanged. `refuses`: the roll turned the
 * speaker down, so only "no" is offered to lend; a player's words on my ask are read all the same.
 */
export function chestLines(speaker: string, chest: ChatInput["chest"], refuses = false): string {
  const name = quotedSignText(speaker);
  const barred = chest?.barred === undefined ? "" : barredLine(name, chest.barred.list, chest.barred.why);
  const asked = chest?.asked === undefined ? "" : (chest.asked.rooms === undefined ? takeAskLine : putAskLine)(name, chest.asked, refuses);
  const lent = chest?.lentOpen === undefined ? "" : lentLine(name, chest.lentOpen);
  // One "stop" ends both, so beside a loan the put leave says so.
  const stop = lent === "" ? `"lend": "stop" takes that back; leave "lend" out to keep it as it is` : `that "stop" takes this back too`;
  const put = chest?.putOpen === undefined ? "" : `You let ${name} put ${sideText(chest.putOpen.list)} in your chests, not yet there: ${stop}.`;
  return [barred, asked, lent, put, ...playerLines(name, chest)].filter((line) => line !== "").join("\n");
}

/** What a reply may answer in one field: the ask shown, the open leave a count may change, and whether a "stop" takes one back. */
interface Answerable {
  readonly asked?: readonly ItemCount[] | undefined;
  readonly changeable?: readonly ItemCount[];
  readonly open: boolean;
}

function answerable({ chest }: Pick<ChatInput, "chest">): Readonly<Record<"lend" | "lent", Answerable>> {
  const { asked, lentOpen, putOpen, iAsked, lentToMe, putToMe } = chest ?? {};
  return {
    lend: { asked: asked?.list, open: lentOpen !== undefined || putOpen !== undefined },
    lent: { asked: iAsked?.list, changeable: [...(lentToMe?.list ?? []), ...(putToMe?.list ?? [])], open: lentToMe !== undefined || putToMe !== undefined },
  };
}

/** A count as a reply writes it, a whole number from 0, as a number or in digits; else undefined. */
function wholeCount(value: unknown): number | undefined {
  const count = typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? Number(value) : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/**
 * The counts a value gives of the `kinds` shown, as `{item: count}` or as one number where `bare` is a single kind.
 * "unreadable" when it gives a count that cannot be read or names no kind shown; null when it is no count at all.
 */
function countsGiven(value: unknown, kinds: readonly string[], bare: readonly string[]): readonly ItemCount[] | "unreadable" | null {
  const alone = wholeCount(value);
  // A string with a digit in it ("2 bread") gives a count too, one that cannot be read.
  if (typeof value === "number" || (typeof value === "string" && /\d/u.test(value))) return alone !== undefined && bare.length === 1 ? [{ item: bare[0]!, count: alone }] : "unreadable";
  if (typeof value !== "object" || value === null || Object.keys(value).length === 0) return null;
  const named = Object.entries(value).flatMap(([name, given]) => {
    const item = name.trim().toLowerCase().replace(/^minecraft:/u, "");
    return kinds.includes(item) ? [{ item, count: wholeCount(given) }] : [];
  });
  const read = named.flatMap(({ item, count }) => (count === undefined ? [] : [{ item, count }]));
  return read.length === 0 || read.length < named.length ? "unreadable" : read;
}

/** What a reply's field says: a word, with the counts it allows where it gave some; or a count of `unreadable` kinds. */
type LeaveRead = { readonly answer: (typeof LEND_ANSWERS)[number]; readonly counts?: readonly ItemCount[] } | { readonly unreadable: readonly string[] };

/**
 * Reads one field: "yes" or "no" only with an ask shown, "stop" only with a leave open. Counts of an asked kind answer the
 * ask (all 0 is a "no"); counts of the open leave's kinds only change that leave. Undefined for anything else.
 */
function readLeave(value: unknown, { asked, changeable = [], open }: Answerable): LeaveRead | undefined {
  const word = LEND_ANSWERS.find((known) => known === value);
  if (word !== undefined) return (word === "stop" ? open : asked !== undefined) ? { answer: word } : undefined;
  const ask = (asked ?? []).map(({ item }) => item);
  const kinds = [...new Set([...ask, ...changeable.map(({ item }) => item)])];
  if (kinds.length === 0) return undefined;
  const counts = countsGiven(value, kinds, ask.length > 0 ? ask : kinds);
  if (counts === null) return undefined;
  if (counts === "unreadable") return { unreadable: kinds };
  const answering = counts.filter(({ item }) => ask.includes(item));
  if (answering.length === 0) return { answer: "yes", counts };
  return answering.every(({ count }) => count === 0) ? { answer: "no" } : { answer: "yes", counts: answering };
}

/** The counts a reply is to write of `list`, as the lines show them. */
const countsShape = (list: readonly ItemCount[]): string => `{${[...new Set(list.map(({ item }) => item))].map((item) => `"${item}": n`).join(", ")}}`;

/** The field's word and counts, when `read` answers anything; a "yes" is dropped where none is offered. */
function answerOf(read: LeaveRead | undefined, noYes = false): { readonly answer: (typeof LEND_ANSWERS)[number]; readonly counts?: readonly ItemCount[] } | undefined {
  return read === undefined || !("answer" in read) || (noYes && read.answer === "yes") ? undefined : read;
}

/** Whether no "lend" yes is offered: all the chests hold of the ask is owed or lent. */
const nothingFree = ({ chest }: Pick<ChatInput, "chest">): boolean => chest?.asked?.kept === "all";

/** Reads the reply's `lend` and `lent` ({@link readLeave}); a count it cannot read gives neither word nor counts. */
export function chestReplyFields(input: Pick<ChatInput, "chest">, reply: { readonly lend?: unknown; readonly lent?: unknown }): Pick<ChatDecision, "lend" | "lent" | "lendCounts" | "lentCounts"> {
  const sides = answerable(input);
  const lend = answerOf(readLeave(reply.lend, sides.lend), nothingFree(input));
  const lent = answerOf(readLeave(reply.lent, sides.lent));
  return {
    ...(lend !== undefined && { lend: lend.answer, ...(lend.counts !== undefined && { lendCounts: lend.counts }) }),
    ...(lent !== undefined && { lent: lent.answer, ...(lent.counts !== undefined && { lentCounts: lent.counts }) }),
  };
}

/**
 * What a reply whose "lend" or "lent" count cannot be read goes back with: the facts, and to ask in words. Null when none,
 * and for a "lend" where no yes is offered: nothing free, or the roll turned the speaker down (their own goods excepted).
 */
export function unreadableLeave(input: Pick<ChatInput, "chest" | "message" | "relations">, reply: { readonly lend?: unknown; readonly lent?: unknown }): string | null {
  const sides = answerable(input);
  const noLend = nothingFree(input) || (input.relations?.refuses === true && input.chest?.asked?.back !== true);
  for (const field of noLend ? (["lent"] as const) : (["lend", "lent"] as const)) {
    const read = readLeave(reply[field], sides[field]);
    if (read === undefined || !("unreadable" in read)) continue;
    const shape = countsShape(read.unreadable.map((item) => ({ item, count: 0 })));
    return `"${field}" gives no whole number of ${read.unreadable.join(", ")} that can be read, so it is not taken: write ${shape} only when the number is clear, else leave "${field}" out and ask ${quotedSignText(input.message.username)} in "say" how many`;
  }
  return null;
}
