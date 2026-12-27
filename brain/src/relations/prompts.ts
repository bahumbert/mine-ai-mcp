// What the model is told about relations and trades, and how its answers are read; the code states facts, the model decides.
import { z } from "zod";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { AskAnswer, AskAnswerInput, ChatDecision, ChatInput, GistPartner, PickOfferInput, TradeDecision } from "../mind.ts";
import { quotedSignText } from "../claim-text.ts";
import type { LineFacts } from "../model-lanes.ts";
import type { Persona } from "../persona.ts";
import { cut, type PromptPart } from "../prompt-budget.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { BoardOffer } from "./board.ts";
import { barredLine } from "./chest-lines.ts";
import { sideText } from "./items.ts";
import { storedText, TRADE_CHEST_REACH } from "./own-chests.ts";
import type { Giver } from "./places.ts";
import { describeRelation } from "./record.ts";
import { giverFirst } from "./trade.ts";
import type { ItemCount, Relation, Scoring } from "./types.ts";

const MAX_SIDE_ENTRIES = 4;
const MAX_COUNT = 64;

/** The chat system prompt's trade paragraph: the field and its mechanics, no rule on whom to trust or what to accept. */
export function tradeInstructions(): string {
  return `- "trade": optional, after "route": only when your line proposes, accepts, declines or cancels a swap of items with someone: {"action": "propose" | "accept" | "decline" | "cancel", "give": [{"item": "oak_log", "count": 5}], "get": [{"item": "bread", "count": 3}], "first": "me" | "them", "with": "<name>"}.
  "with" is who you swap with: the one whose line you answer, or someone else when you are asked to go and trade with them; then "route" is "act" or "later", the terms are the ones you are asked to offer, and nothing is agreed with the one who asks. What you get comes from the one you swap with: you need not carry any of it.
  "give" is what you hand over and "get" what you receive: item ids (as in "Inventory") with counts of 1 to 64, at most ${MAX_SIDE_ENTRIES} entries each. "first" says who hands over first, you or them. A gift is "get": []. Taking a gift offered to you: route "talk", "accept", "give": [], "get" it, "first": "them". Say your offer in "say", in your own words: a trade exists only once both of you agreed in talk. If you agree to an offer you heard in someone's line, answer "accept" with the terms from your side: "give" is what they ask of you and "get" is what they offer you. When someone agrees in words to a proposal of yours that your "Open:" line shows with no answer yet, answer "accept" with its terms from your side: "give" is what you offered, "get" what you asked for; a trade already agreed needs no new "accept". "propose" is only for an offer of your own, or a counter-offer with different terms.
  You may refuse, ask for something else back, or ask them to give first; that is your choice, from what you know of them ("You and <name>" tells what you have been through together). Trade what you can spare: what your current objective lacks is listed, and you cannot hand over what you neither carry nor have in your own near chests (listed when you have some). Items are handed over by the one who gives; the other's side is seen arriving in their inventory. What was agreed and not paid is a broken promise you will remember. Your line is said before anything is handed over: never say you gave, dropped or handed over items unless your "Open:" line says you gave them; say what happens next instead. When your line accepts or proposes, nothing is handed over yet: whoever gives first hands over after your line is said, by itself, and the other side sees it arrive; say what will happen, not that it happened.
  Leave "trade" out when your line is no part of a swap.`;
}

/** What the model is told about a score: it shows in talk and in deeds, how much is the character's own. No threshold, no rule. */
export const FEELING_SHOWS = "How you feel about someone shows in how you talk to them and in what you do for them; how much is yours, from your traits.";

/** The record text of the speaker and the other members, and what the current objective lacks. */
export function relationsBlock(summaries: readonly string[], lacks: readonly string[]): string {
  if (summaries.length === 0 && lacks.length === 0) return "";
  const lacking = lacks.length === 0 ? [] : [`Your current objective lacks: ${lacks.join(", ")}.`];
  return [...(summaries.length === 0 ? [] : ["Your relations:", FEELING_SHOWS, ...summaries]), ...lacking].join("\n");
}

/** A swap the character is about to say yes to, and what it knows when it judges it. */
export interface SwapInput {
  readonly persona: Persona;
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  readonly snapshot: BotSnapshot;
  /** What its own near chests hold. */
  readonly near: readonly HeldStock[];
  readonly lacks: readonly string[];
  /** Whose line is answered: the judgement waits in the queue as that line's reply does. */
  readonly line: LineFacts;
}

/** The character's own view of a swap: what each side is to it, in its words, and whether it is worth it. */
export interface SwapJudgement {
  readonly handOver: string;
  readonly receive: string;
  readonly verdict: "good" | "fair" | "bad";
}

const JUDGEMENT_CHARS = 160;
const swapSchema = z.object({ hand_over: z.string(), receive: z.string(), verdict: z.enum(["good", "fair", "bad"]) });

/**
 * The judging of a swap as a call of its own: asked inside the chat reply, the model took 6 diamonds for 2 dirt whatever
 * the text told it to weigh, while asked this alone it judged 30 of 30 swaps right (ticket #27, 2026-12-22, gemma4:12b).
 * It names no item and no price: what an item is worth is the model's knowledge of the game and the character's need.
 */
export function swapSystemPrompt(personaText: string): string {
  return `${personaText}

You are about to agree to a swap of items. Judge it before you do. Reply with only a JSON object {"hand_over": "...", "receive": "...", "verdict": "good" | "fair" | "bad"}.
- "hand_over": in a few words, what you would lose: how hard that many of it are to get again in Minecraft.
- "receive": in a few words, what you would gain: how hard that many of it are to get by yourself, and whether you need them now.
- "verdict": for you: "good" when you gain more than you lose, "fair" when the two sides are about worth each other or you need what you get, "bad" when you give away far more than you get.`;
}

/** The swap to judge, with what the character carries and needs. */
export function swapParts(input: SwapInput): PromptPart[] {
  const { inventory, food } = input.snapshot;
  const text = [
    `You carry: ${sideText(inventory.map(({ name, count }) => ({ item: name, count }))) || "nothing"}. Food ${food}/20.`,
    ...(input.near.length === 0 ? [] : [`Your own chests within ${TRADE_CHEST_REACH} blocks hold ${storedText(input.near)}: in a trade these count as carried.`]),
    ...(input.lacks.length === 0 ? [] : [`Your current objective lacks: ${input.lacks.join(", ")}.`]),
    `The swap: you give ${sideText(input.give)}, you get ${sideText(input.get)}.`,
  ].join("\n");
  return [{ key: "swap", maxLevel: 0, render: () => text }];
}

/** Reads the judgement; another shape throws a `ZodError` (the caller asks for a repair). */
export function readSwap(json: unknown): SwapJudgement {
  const { hand_over: handOver, receive, verdict } = swapSchema.parse(json);
  return { handOver: cut(handOver.trim(), JUDGEMENT_CHARS), receive: cut(receive.trim(), JUDGEMENT_CHARS), verdict };
}

/** What the reply that took a bad swap is sent back with: the character's own judgement; what it does with it is its choice. */
export function badSwapNote(terms: Pick<TradeDecision, "give" | "get">, judged: SwapJudgement): string {
  return `Your last reply agreed to this swap: you give ${sideText(terms.give)} (${judged.handOver}), you get ${sideText(terms.get)} (${judged.receive}). Thinking it over, you judged it a bad deal for you. Nothing is agreed yet. Answer again: "decline" it, or "propose" terms where what you get is worth what you give, and say so in your line; take it as it is only if you mean to give them a present.`;
}

/** The same for an order to go and make a swap with someone else than who gives it. */
export function badErrandNote(speaker: string, terms: Pick<TradeDecision, "give" | "get"> & { readonly partner: string }, judged: SwapJudgement): string {
  return `Your last reply took on ${speaker}'s order to propose this swap to ${terms.partner}: you give ${sideText(terms.give)} (${JSON.stringify(judged.handOver)}), you get ${sideText(terms.get)} (${JSON.stringify(judged.receive)}). Thinking it over, you judged it a bad deal for you. Nothing is taken on yet. Answer again: turn it down with "route" "talk" and say why, or take it on with "trade" terms where what you get is worth what you give; take it as it is only if you mean to do them that favour.`;
}

/** A line the character is about to say to someone whose offer waits for its answer, and that offer in the character's own terms. */
export interface SpokenAnswerInput {
  readonly partner: string;
  /** The partner's line it answers: "On it." is a yes to what was asked, which need not be the swap. */
  readonly heard: string;
  readonly say: string;
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  /** Whose line is answered: the reading waits in the queue as that line's reply does. */
  readonly line: LineFacts;
}

export type SpokenAnswer = "yes" | "no" | "other terms" | "none";
const spokenAnswerSchema = z.object({ answer: z.enum(["yes", "no", "other terms", "none"]) });

/**
 * What the character's own line answers to a waiting offer, as a call of its own: the chat reply said yes in words with no
 * "trade" (live t27w, 8 times over one offer), and sent back for it, it left it out again or accepted what its line refused.
 * Asked this alone the model read 10 of the 11 such recorded yeses to a swap it could pay (2026-12-23, gemma4:12b, 3 times
 * each); without the partner's line it read "On it." to another request as a yes too.
 */
export function spokenAnswerSystemPrompt({ partner, give, get }: SpokenAnswerInput): string {
  return `You just said a line to ${partner}, whose offer of a swap waits for your answer: you give ${sideText(give) || "nothing"}, you get ${sideText(get) || "nothing"}. Read your own line and say which answer it gives. Reply with only a JSON object {"answer": "yes" | "no" | "other terms" | "none"}.
- "yes": the line takes the swap, or says you are ready for it, are getting your side ready or wait for theirs.
- "no": the line turns the swap down, or says you do not have what is asked.
- "other terms": the line asks for something else or more.
- "none": the line is about something else or about other items than these (another request of ${partner}'s, for one), or you have not decided yet.`;
}

/** The line to read, as it will be said, after the one it answers. */
export function spokenAnswerParts({ partner, heard, say }: SpokenAnswerInput): PromptPart[] {
  return [{ key: "line", maxLevel: 0, render: () => `${partner} said: ${JSON.stringify(heard)}\nYour line: ${JSON.stringify(say)}` }];
}

/** Reads the answer; another shape throws a `ZodError` (the caller asks for a repair). */
export const readSpokenAnswer = (json: unknown): SpokenAnswer => spokenAnswerSchema.parse(json).answer;

/** The chat input's line for a speaker who is another agent out of trading reach: the model must not offer to walk to them. */
export function tooFarLine(speaker: string, away: number | null): string {
  return `${speaker} is too far away to trade with (${away === null ? "out of sight" : `${away} blocks away`}): do not offer to go to them; they can come to you.`;
}

/**
 * What I hold of one item for a deal with the speaker (`holdsOf`): `bag` what I carry, `given` what I already handed to the
 * speaker outside a hand-off, `stored` what my own near chests hold, `free` what I may hand over now.
 */
export interface OfferHold {
  readonly bag: number;
  readonly given: number;
  readonly stored?: number;
  readonly free: number;
}

/** The bracket after an item I would give: what I carry and store near, how much of it is free, and whether it falls short of the count. */
function youCarry(hold: OfferHold, count: number): string {
  const free = Math.max(0, hold.free);
  const stored = hold.stored ?? 0;
  const short = free < count ? ", not enough" : "";
  const carried = `you carry ${hold.bag}${stored > 0 ? ` and have ${stored} in your own chests near` : ""}`;
  if (free === hold.bag + stored) return `${carried}${short}`;
  if (free > hold.bag + stored) return `${carried}, ${hold.given} already given${short}`;
  return `${carried}, ${free} of them free${short}`;
}

/**
 * The chat input's line for an offer a speaker made me on the board, still waiting for my answer: what each side gives and who
 * goes first. `hold` is what I hold of an item now (the decision check's count, `holdsOf`): each item I would give says what I
 * carry of it, and when something is short it says I cannot pay this now. Without the last sentences the model only has their
 * words, answers yes in words, and the trade is never agreed (run 49 set, 2026-11-25). `away` (task 8b) is the sentence that
 * says how far the speaker is by the place it told, when it told one: it goes at the end.
 */
export function offerLine(speaker: string, offer: BoardOffer, hold: (item: string) => OfferHold, away?: string): string {
  const { terms, short } = offerTerms(offer, hold);
  const last = short ? 'You cannot pay this now. Put your answer in "trade": decline, or propose your own.' : 'Put your answer in "trade": accept, decline, or propose your own.';
  return `${speaker} has offered you a trade that waits for your answer: ${terms}. ${last} A yes in words alone agrees nothing.${away === undefined ? "" : ` ${away}`}`;
}

/** The line of one yes to my ask, for the pick: an offer's terms, with no "trade" field to answer in. */
export function pickLine(speaker: string, offer: BoardOffer, hold: (item: string) => OfferHold): string {
  const { terms, short } = offerTerms(offer, hold);
  return `${speaker}: ${terms}.${short ? " You cannot pay this now." : ""}`;
}

/** Each side of an offer made to me and who gives first; `short`: I cannot pay my side now. */
function offerTerms(offer: BoardOffer, hold: (item: string) => OfferHold): { readonly terms: string; readonly short: boolean } {
  const youGive = offer.get.length === 0 ? "nothing" : offer.get.map(({ item, count }) => `${count} ${item} (${youCarry(hold(item), count)})`).join(", ");
  const short = offer.get.some(({ item, count }) => hold(item).free < count);
  return { terms: `they give ${sideText(offer.give) || "nothing"}, you give ${youGive}, ${offerGiver(offer)} first`, short };
}

/** Who gives first in an offer on the board: its `first` is from the proposer's view, so `me` is the speaker; a gift has one giver, whatever it says. */
export function offerGiver(offer: BoardOffer): Giver {
  return giverFirst(offer.give, offer.get, offer.first) === "me" ? "they" : "you";
}

/** Who gives first in my trade: its `first` is from my view, so `me` is me, the reader. */
export function tradeGiver(first: "me" | "them"): Giver {
  return first === "me" ? "you" : "they";
}

const entry = z.object({ item: z.string().min(1), count: z.number().int().min(1).max(MAX_COUNT) });
const side = z.array(entry).max(MAX_SIDE_ENTRIES);
const tradeSchema = z.object({
  action: z.enum(["propose", "accept", "decline", "cancel"]),
  give: side.default([]),
  get: side.default([]),
  first: z.enum(["me", "them"]).optional(),
});

/** Reads the `trade` field of a chat reply; absent or malformed is no trade (the reply's line still stands). */
export function parseTrade(raw: unknown): TradeDecision | null {
  if (raw === undefined || raw === null) return null;
  const parsed = tradeSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { action, give, get, first } = parsed.data;
  const swaps = action === "propose" || action === "accept";
  if (swaps && (first === undefined || (give.length === 0 && get.length === 0))) return null;
  return { action, give, get, first: first ?? "me" };
}

/** The system prompt of an answer to an ask to anyone: the character's own prompt (`persona`), then the call's own few lines. */
export function askAnswerPrompt(persona: string): string {
  return `${persona}

Someone asks everyone for a trade, and you are asked whether you want it. Answer yes only if you want this trade; otherwise you say nothing.
Reply with only a JSON object {"yes": true, "give": [{"item": "oak_log", "count": 5}], "get": [{"item": "bread", "count": 3}], "first": "me" | "them"}, or {"yes": false}.
"give" is what you hand over and "get" what you receive, from your side: item ids (as in "Inventory") with counts of 1 to ${MAX_COUNT}, at most ${MAX_SIDE_ENTRIES} entries each. You cannot hand over what you do not carry. "first" says who hands over first, you or them.`;
}

/** The request of that call: the ask, how far the asker is, the record of them, the bag and what the objective lacks. */
export function describeAsk(input: Pick<AskAnswerInput, "asker" | "want" | "offer" | "bag" | "lacks" | "opinion" | "where">): string {
  const totals = new Map<string, number>();
  for (const stack of input.bag) totals.set(stack.name, (totals.get(stack.name) ?? 0) + stack.count);
  const offer = input.offer.length === 0 ? "" : `; I can give ${sideText(input.offer)}`;
  return [
    `${input.asker} asks everyone: I need ${input.want.join(", ")}${offer}.`,
    input.where,
    input.opinion,
    `Inventory: ${totals.size === 0 ? "empty" : sideText([...totals].map(([item, count]) => ({ item, count })))}.`,
    ...(input.lacks.length === 0 ? [] : [`Your current objective lacks: ${input.lacks.join(", ")}.`]),
  ].join("\n");
}

const askAnswerSchema = z.object({ yes: z.boolean(), give: side.default([]), get: side.default([]), first: z.enum(["me", "them"]).default("me") });

/** Reads the answer to an ask; anything else is sent back by the caller. */
export const readAskAnswer = (json: unknown): AskAnswer => askAnswerSchema.parse(json);

/** The system prompt of the asker's pick among the yeses: the character's own prompt, then the call's own few lines. */
export function pickOfferPrompt(persona: string): string {
  return `${persona}

You asked everyone for a trade, and those below said yes. Pick the one offer you want to accept, or none of them.
Reply with only a JSON object {"pick": "<name>"}, or {"pick": ""} to accept none.`;
}

/** The request of that call: what was asked for, then each yes with its terms, the record of its bot and how far it is. */
export function describeOffers({ want, offers }: Pick<PickOfferInput, "want" | "offers">): string {
  return [`You asked for: ${want.join(", ")}.`, ...offers.map(({ line, opinion, where }) => `${line}\n${opinion}\n${where}`)].join("\n\n");
}

const pickSchema = z.object({ pick: z.string() });

/** Reads the pick's reply: the name it wrote, "" for none. */
export const readPick = (json: unknown): string => pickSchema.parse(json).pick.trim();

/**
 * The question asked after a talk reply that carries no trade, as the chat prompt's last part. Its wording is measured
 * (plan 2026-12-23-relation-score-range-a7 Task 41): keep it letter for letter.
 */
export function giftQuestion(speaker: string, say: string, self: string): string {
  return `You have answered ${speaker}: ${JSON.stringify(say)}
Before your answer goes out: does ${speaker} say in that message that they give you, ${self}, items of theirs for nothing, and do you take them? Telling you what they have, or where things are, gives you nothing. Answer with JSON only: {"gift": [{"item": "<item id>", "count": <number>}]} with what they hand you, or {"gift": null}.`;
}

const giftSchema = z.object({ gift: z.array(entry).min(1).max(MAX_SIDE_ENTRIES) });

/** Reads the answer to {@link giftQuestion}: the gift as the trade that takes it; no gift, or one out of the trade field's bounds, is null. */
export function parseGift(raw: unknown): TradeDecision | null {
  const parsed = giftSchema.safeParse(raw);
  return parsed.success ? { action: "accept", give: [], get: parsed.data.gift, first: "them" } : null;
}

type SwapReader = Partial<Pick<ChatInput, "message" | "persona" | "snapshot">>;

/**
 * Who else than the speaker the reply's trade is "with": a player it knows of, as the game spells the name; null when it is
 * the speaker (nobody named or itself included). `here` false: nobody of that name is online, so it is a trade with nobody.
 */
export function otherPartner(raw: unknown, { message, persona, snapshot }: SwapReader): { readonly name: string; readonly here: boolean } | null {
  const named = typeof raw === "object" && raw !== null ? text((raw as Record<string, unknown>).with, 64) : "";
  const same = (name: string | undefined): boolean => name?.toLowerCase() === named.toLowerCase();
  if (named === "" || same(message?.username) || same(persona?.username)) return null;
  const known = snapshot?.players.find(({ username }) => same(username));
  return known === undefined ? { name: named, here: false } : { name: known.username, here: true };
}

/**
 * The swap of a reply: a trade with the speaker, or the errand of an order to trade with someone else (ticket #27: "go and
 * offer Theo 8 logs for 2 iron" became a trade with who said it). A gift for someone else is no errand: the order gives it.
 */
function readSwapOf(raw: unknown, reader: SwapReader, route: unknown): Pick<ChatDecision, "trade" | "errand"> {
  const trade = parseTrade(raw);
  if (trade === null) return {};
  const partner = otherPartner(raw, reader);
  if (partner === null) return { trade };
  const { action, give, get, first } = trade;
  const sent = partner.here && action === "propose" && give.length > 0 && get.length > 0 && (route === "act" || route === "later");
  return sent ? { errand: { partner: partner.name, give, get, first } } : {};
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");
const words = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : []);

/** Reads the gist's `partners`: each good entry kept (its nudge only when it is a number), bad ones dropped. */
export function parseGistPartners(raw: unknown): GistPartner[] {
  if (!Array.isArray(raw)) return [];
  const out: GistPartner[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const e = item as Record<string, unknown>;
    const name = text(e.name, 64);
    if (name === "") continue;
    const nudge = typeof e.nudge === "number" && Number.isFinite(e.nudge) ? { value: e.nudge, why: text(e.why, 200) || "the conversation" } : null;
    out.push({ name, nudge, has: words(e.has), needs: words(e.needs) });
  }
  return out;
}

const MAX_ASKED = 5;
const ANSWERS = ["agreed", "refused", "done"] as const;

/** The reply fields that open a request: whom my own line asks for items or help, and for what. */
export function askFieldsInstructions(): string {
  return `- "asks_of": the names your own line asks for items or for help (a request, an order; not a question); [] when it asks for nothing. "asks_what": what you ask, in a few words.`;
}

/** The numbered requests I made of the speaker, and the field that says which one their new line answers. */
export function requestsBlock(speaker: string, lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `Your requests to ${speaker}:\n${lines.join("\n")}\n- "my_request": only when the new message answers one of them: {"n": <its number>, "answer": "agreed" | "refused" | "done"} ("done": they say it is done or hand it over); leave it out otherwise.`;
}

/** Reads "asks_of" and "asks_what": the names that are strings (at most a few), and what; anything else asks nothing. */
export function parseAsks(askOf: unknown, askWhat: unknown): { asksOf?: string[]; asksWhat?: string } {
  const names = [...new Set(words(askOf).map((name) => name.slice(0, 64)))].slice(0, MAX_ASKED);
  if (names.length === 0) return {};
  return { asksOf: names, asksWhat: text(askWhat, 200) || "something" };
}

/** Reads "my_request": a whole number n >= 1 and one of the three answers; anything else answers nothing. */
function parseMyRequest(raw: unknown): { n: number; answer: (typeof ANSWERS)[number] } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { n, answer } = raw as Record<string, unknown>;
  const known = ANSWERS.find((a) => a === answer);
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && known !== undefined ? { n, answer: known } : undefined;
}

/**
 * The relation fields of a chat reply (`trade`, `asks_of`, `asks_what`, `my_request`), read only when the trade field was
 * offered (`tradeOn`); the request answer only when a request was shown to be answered. Malformed fields are dropped and the line stands.
 */
export function relationReplyFields(input: Pick<ChatInput, "relations"> & SwapReader, reply: { readonly route?: unknown; readonly trade?: unknown; readonly asks_of?: unknown; readonly asks_what?: unknown; readonly my_request?: unknown }): Pick<ChatDecision, "trade" | "errand" | "asksOf" | "asksWhat" | "myRequest"> {
  const { relations } = input;
  if (relations?.tradeOn !== true) return {};
  const myRequest = (relations.requests?.length ?? 0) > 0 ? parseMyRequest(reply.my_request) : undefined;
  return { ...readSwapOf(reply.trade, input, reply.route), ...parseAsks(reply.asks_of, reply.asks_what), ...(myRequest !== undefined && { myRequest }) };
}

/** One line per nearby partner for the opening request: their record, and what they said they have that the objective lacks. */
export function openingRelationLines(entries: readonly { readonly partner: string; readonly relation: Relation | null }[], lacks: readonly string[], now: number, scoring: Scoring): string[] {
  return entries.map(({ partner, relation }) => {
    const wanted = relation === null ? [] : relation.saidHas.map((s) => s.item).filter((item) => lacks.some((lack) => lack.includes(item)));
    return `${describeRelation(relation, partner, now, scoring)}${wanted.length === 0 ? "" : ` You lack ${wanted.join(", ")}.`}`;
  });
}

/** The chat input's line for a speaker whose order the character's roll turned down: what to answer, the words of the refusal the model's own. */
export function notObeyingLine(speaker: string, score: number): string {
  return `You don't feel like doing what ${speaker} asks right now (you rate them ${Math.round(score)}). Your answer to anything new they ask you to do or hand over is "talk": say no in your own words (you may offer a trade when they want items). Answer a question or small talk as usual. A stop is still "stop".`;
}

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
function takeAskLine(name: string, { list, held, kept, most }: NonNullable<NonNullable<ChatInput["chest"]>["asked"]>, refuses: boolean): string {
  const yes = refuses || kept === "all" ? "" : `"lend": "yes" to lend it out of your chests, `;
  const holding = kept === "all" ? "your chests hold some, but all of it is owed in a trade or already lent, so you cannot lend it"
    : kept === "part" ? `${heldText(held)} free to lend; the rest in your chests is owed in a trade or already lent`
    : `your chests hold ${heldText(held)}`;
  const limit = most === undefined ? "" : ` You may lend at most ${sideText(most)}.`;
  return `${name} asks you for ${sideText(list)}; ${holding}.${limit} Answer ${yes}"lend": "no" to refuse; leave "lend" out to say nothing about it.`;
}

/**
 * This bot's lines for a player it asked (spec D10): its pending ask, and what they lend it or let it put, each read in
 * "lent". One "stop" ends both leaves, so they are one line.
 */
function playerLines(name: string, chest: ChatInput["chest"]): readonly string[] {
  const { iAsked, lentToMe, putToMe } = chest ?? {};
  const asked = iAsked === undefined ? "" : `You asked ${name} ${iAsked.put === true ? `to let you put ${sideText(iAsked.list)} in their chest` : `for ${sideText(iAsked.list)} from their chests`}. "lent": "yes" when their message says you may, "lent": "no" when it refuses; leave "lent" out when it says neither.`;
  const leaves = [
    ...(lentToMe === undefined ? [] : [`lends you ${sideText(lentToMe.list)} from their chests`]),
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
  const lent = chest?.lentOpen === undefined ? "" : `You lent ${name} ${sideText(chest.lentOpen.list)} from your chests, not yet taken: "lend": "stop" takes the grant back; leave "lend" out to keep it as it is.`;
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
