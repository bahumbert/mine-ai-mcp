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
  const yes = refuses ? "" : `"lend": "yes" to let them put it there, `;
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
  const yes = refuses || kept === "all" ? "" : `"lend": "yes" to lend it out of your chests, `;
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
  const asked = iAsked === undefined ? "" : `You asked ${name} ${iAsked.put === true ? `to let you put ${sideText(iAsked.list)} in their chest` : `for ${sideText(iAsked.list)} from their chests${own}`}. "lent": "yes" when their message says you may, "lent": "no" when it refuses; leave "lent" out when it says neither.`;
  const leaves = [
    ...(lentToMe === undefined ? [] : [`${lentToMe.back === true ? "gives you back" : "lends you"} ${sideText(lentToMe.list)} from their chests`]),
    ...(putToMe === undefined ? [] : [`lets you put ${sideText(putToMe.list)} ${lentToMe === undefined ? "in their chests" : "there"}`]),
  ];
  const open = leaves.length === 0 ? "" : `${name} ${leaves.join(" and ")}. "lent": "stop" when their message takes that back; else leave "lent" out.`;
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

/**
 * Reads the reply's `lend` and `lent`: "yes" or "no" only when an ask is shown (the speaker's for `lend`, this bot's for
 * `lent`), "stop" only when a grant or a leave to put is open that way; anything else is dropped.
 */
export function chestReplyFields(input: Pick<ChatInput, "chest">, reply: { readonly lend?: unknown; readonly lent?: unknown }): Pick<ChatDecision, "lend" | "lent"> {
  const { asked, lentOpen, putOpen, iAsked, lentToMe, putToMe } = input.chest ?? {};
  const answered = (value: unknown, ask: object | undefined, open: boolean) => {
    const answer = LEND_ANSWERS.find((known) => known === value);
    return answer !== undefined && (answer === "stop" ? open : ask !== undefined) ? answer : undefined;
  };
  const lend = answered(reply.lend, asked, lentOpen !== undefined || putOpen !== undefined);
  const lent = answered(reply.lent, iAsked, lentToMe !== undefined || putToMe !== undefined);
  return { ...(lend !== undefined && !(lend === "yes" && asked?.kept === "all") && { lend }), ...(lent !== undefined && { lent }) };
}
