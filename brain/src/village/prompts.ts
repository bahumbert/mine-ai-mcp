// The village lines of the chat tier (collaboration S1, spec D4-D5): the open offer and the feeling about it, the facts
// line, the reply field `village` and its instructions; and a member's need (collaboration S2b, spec D5) with the reply
// field `help`. The code states facts and reads the fields; the model answers.
import { z } from "zod";
import type { ChatDecision, ChatInput, VillageDecision } from "../mind.ts";
import { quotedSignText } from "../prompt-parts.ts";
import { sideText } from "../relations/items.ts";
import { bandWords } from "../relations/record.ts";
import type { Band } from "../relations/types.ts";

/** The feeling line under the open offer: whether the one asked feels like accepting its proposer, in its record's words (spec D4 "Feeling"); none when neutral. */
export function acceptHint(b: Band, partner: string): string | null {
  if (b === "neutral") return null;
  const feeling = b === "like" || b === "friend" ? "You feel like accepting" : "You do not feel like accepting";
  return `${feeling}: ${bandWords(b, partner)}.`;
}

/** The line that tells the one asked what the open offer is and how to answer it (spec D5); `mover` is who moves, as the one asked sees it. */
export function openOfferLine(proposer: string, mover: "me" | "them"): string {
  const moves = mover === "me" ? "you would move" : "they would move";
  return `${proposer} proposed living together, ${moves}: answer with "village" "accept" or "refuse".`;
}

/** The system prompt's bullet for the `village` field, shown only with the village field (spec D5). */
export function villageInstructions(): string {
  return `- "village" (after "route"; only when your line proposes living together, answers an open offer, or cancels a move): {"action": "propose" | "accept" | "refuse" | "cancel", "mover": "me" | "them"}. "mover" is who moves; left out, the one named after "By default" moves.`;
}

/** A bot's land as the facts line shows it: its home (none, a temporary house or a real one), farms and pens. */
export interface VillageLand {
  readonly home: "none" | "temporary" | "real";
  readonly farms: number;
  readonly pens: number;
}

function landWords(land: VillageLand): string {
  const home = land.home === "none" ? "no home" : land.home === "temporary" ? "home (a temporary house)" : "home";
  return `${home}, ${land.farms} farms, ${land.pens} pens`;
}

/**
 * The agreement's facts line (spec D5 "chat, facts"): the partner's land with the distance, mine, and who moves by default
 * (`defaultMover`, as the one asked sees it: "me" is the one asked). The text states facts; the model answers.
 */
export function villageFactsText(partner: string, theirs: VillageLand, yours: VillageLand, blocksAway: number | null, defaultMover: "me" | "them"): string {
  const mover = defaultMover === "me" ? "you" : partner;
  const away = blocksAway === null ? "" : `, ${blocksAway} blocks away`; // unknown: no home of theirs and not seen
  return `Living together with ${partner}: their land: ${landWords(theirs)}${away}. Yours: ${landWords(yours)}. By default the one with less moves: ${mover}. Members share farms; each keeps its own house.`;
}

const villageSchema = z.object({
  action: z.enum(["propose", "accept", "refuse", "cancel"]),
  mover: z.enum(["me", "them"]).optional(),
});

/** Reads the `village` field of a chat reply; absent or malformed is no decision (the reply's line still stands). */
export function parseVillage(raw: unknown): VillageDecision | null {
  if (raw === undefined || raw === null) return null;
  const parsed = villageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { action, mover } = parsed.data;
  return mover === undefined ? { action } : { action, mover };
}

/** The village decision of a chat reply, read only when the chat input shows the village field (as `relationReplyFields` does for trades). */
export function villageReplyFields(input: Pick<ChatInput, "village">, reply: { readonly village?: unknown }): Pick<ChatDecision, "village"> {
  if (input.village === undefined) return {};
  const village = parseVillage(reply.village);
  return village === null ? {} : { village };
}

/** A feeling about the work as `who` has it ("they hate it", "you love it"); null when neutral: nothing to say. */
function feelingWords(who: "they" | "you", feeling: NonNullable<ChatInput["need"]>["mine"]): string | null {
  return feeling === "neutral" ? null : `${who} ${feeling.slice(0, -1)} it`;
}

/** The line of a member's need (spec S2b D5): who asks, what, the work and how both feel about it, the needs already held, and the "help" answer; "" when none is shown. */
export function needLine(need: ChatInput["need"]): string {
  if (need === undefined) return "";
  const feelings = [feelingWords("they", need.theirs), feelingWords("you", need.mine)].filter((words) => words !== null).join(", ");
  const work = `${need.work}${feelings === "" ? "" : `: ${feelings}`}`;
  const asks = `${quotedSignText(need.from)} asks you for ${sideText(need.list)} (${work}).`;
  return `${asks} You hold ${need.held} such request${need.held === 1 ? "" : "s"}. Say in "help": "yes" or "no".`;
}

/** The answer to a need, "yes" or "no", read only when the chat input shows one (as `villageReplyFields`); anything else is no answer. */
export function helpReplyFields(input: Pick<ChatInput, "need">, reply: { readonly help?: unknown }): Pick<ChatDecision, "help"> {
  if (input.need === undefined) return {};
  return reply.help === "yes" || reply.help === "no" ? { help: reply.help } : {};
}

/** The agreement's facts line, as the controller wrote it; none when the village field is absent or has no facts. */
export function villageFactsLine(village: ChatInput["village"]): string {
  return village === undefined ? "" : village.facts;
}

/** The open-offer line, with its feeling line right under it when there is one; none unless an offer to this one is open. */
export function villageOfferBlock(village: ChatInput["village"]): string {
  if (village === undefined || !village.offered || village.proposer === undefined || village.mover === undefined) return "";
  const offer = openOfferLine(village.proposer, village.mover);
  return village.hint === undefined ? offer : `${offer}\n${village.hint}`;
}
