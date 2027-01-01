// The chat tier's reply: its JSON schema, who it speaks to, the decision a checked reply stands for, and the prompt's "type" bullet.
import { z } from "zod";
import { MESSAGE_TYPES, PLACES, ROUTES, type ChatDecision, type ChatInput, type MessageType, type Place } from "./mind.ts";
import { othersNamed, saidToAnother } from "./chat-addressing.ts";
import { ADDRESSEE_WORDS } from "./persona.ts";
import { chestReplyFields } from "./relations/chest-chat-lines.ts";
import { relationReplyFields } from "./relations/prompts.ts";
import { placeAt } from "./relations/places.ts";
import { answerInstructions, asksJoin, helpReplyFields, joinReplyFields, villageInstructions, villageReplyFields, voteReplyFields } from "./village/prompts.ts";

export const chatReplySchema = z.object({
  // Asked first in every reply; one without it is read as saying nothing about who (the check below then passes).
  spoken_to: z.union([z.string(), z.array(z.string())]).default([]),
  // What the message asks of its listeners, "" for a remark: a line to everyone that asks nothing is not answered when
  // it does not name her (owner 2026-10-09; bench: "pareil, je vois plus les skins" amid others' chat read as to everyone).
  asks: z.string().default(""),
  // What the message is (spec 2026-11-18-complaint-not-order, live run 13: "you're destroying someone else's house" was
  // taken on as a levelling order): "act" and "later" are held to a "request"; a missing one is sent back, never read as one.
  type: z.enum(MESSAGE_TYPES).optional(),
  // Named before "say" is written: told only to answer in the player's language, French lines got English answers
  // (live 2026-10-07, real world and local).
  language: z.string().default(""),
  work: z.string().default(""),
  say: z.string().default(""),
  // The model's own judgment of its line, in its own language: true when the line says she starts right now (spec
  // 2026-10-09-chat-handling, B: replaces an English regex over the line).
  starts_now: z.boolean().optional(),
  // Only offered when the server limits how far talk carries (Localized Chat): the line is shouted to everyone.
  shout: z.boolean().optional(),
  // Only offered inside a conversation: the line is a goodbye that ends it for her.
  close: z.boolean().optional(),
  // Only offered when relations are on: read by `relationReplyFields`, a malformed one is dropped.
  trade: z.unknown().optional(),
  // Only offered when the village field is (a move beside a friend, spec 2026-12-23-collab-s1-move-in D5): read by `villageReplyFields`, a malformed one is dropped.
  village: z.unknown().optional(),
  // Only offered when a chest ask or grant of the speaker is shown (spec 2026-12-23-collab-s2a-chests D4): read by `chestReplyFields`, a malformed one is dropped.
  lend: z.unknown().optional(),
  // Only offered when this bot's chest ask to a player, or their grant, is shown (D10): read by `chestReplyFields` too.
  lent: z.unknown().optional(),
  // Only offered when a member's need is shown (spec 2026-12-23-collab-s2b-needs D5): read by `helpReplyFields`, a malformed one is dropped.
  help: z.unknown().optional(),
  // Only offered when a village vote of the speaker is shown (spec 2026-12-23-collab-s4-votes D3): read by `voteReplyFields`, a malformed one is dropped.
  vote: z.unknown().optional(),
  // Only offered when a player speaker may be taken in (spec 2026-12-29-players-in-villages D4): read by `joinReplyFields`, a malformed one is dropped.
  join: z.unknown().optional(),
  // Only offered when relations are on: read by `relationReplyFields` (`parseAsks` / `parseMyRequest`), a malformed one is dropped.
  asks_of: z.unknown().optional(),
  asks_what: z.unknown().optional(),
  my_request: z.unknown().optional(),
  route: z.enum(ROUTES),
  // Where the request happens; the code writes the coordinates itself.
  place: z.enum(PLACES).optional(),
  request: z.string().default(""),
});

export type ChatReply = z.infer<typeof chatReplySchema>;

/** Who a line speaks to, as the chat tier read it: names, "everyone" or "unclear", trimmed, without "@". */
export function addressees(to: string | readonly string[]): string[] {
  return (typeof to === "string" ? to.split(",") : [...to]).map((name) => name.trim().replace(/^@/u, "")).filter((name) => name !== "");
}

/** Whether a line read as speaking to `to` is for this character: its name, everyone, or nobody in particular. */
export function speaksTo(to: readonly string[], username: string): boolean {
  return to.length === 0 || to.some((name) => ADDRESSEE_WORDS.includes(name.toLowerCase()) || name.toLowerCase() === username.toLowerCase());
}

/**
 * Who a reply says the line speaks to. Whoever says a line is not one it speaks to (live 2026-10-03: in a conversation
 * with her, "no stop harvesting, this is important" was read as spoken to StarOr1, who said it, and ignored). Listed
 * alone, nobody is left: no one in particular, so it may be for her.
 */
export function readListeners(spokenTo: string | readonly string[], speaker: string): { given: string[]; listeners: string[]; to: string[] } {
  const given = addressees(spokenTo);
  const listeners = given.filter((name) => name.toLowerCase() !== speaker.toLowerCase());
  return { given, listeners, to: given.length > 0 && listeners.length === 0 ? ["unclear"] : listeners };
}

/** Whether the reply carries a trade the code accepts (relations on, a well-formed one): a `trade` key holding null, "none" or {} is none (task review 2026-11-19), so no exemption from the checks of an order. */
export function carriesTrade(input: ChatInput, reply: ChatReply): boolean {
  return relationReplyFields(input, reply).trade !== undefined;
}

/** What a reply answers, and whether its "lent" or "join" was read from a line said to another ({@link countedAnswers}). */
type Answers = Pick<ChatDecision, "village" | "lend" | "lent" | "lendCounts" | "lentCounts" | "help" | "vote" | "join" | "saidToAnother">;

/** The village, chest, need, vote and join answers a reply carries, on every decision path (one helper, so no return path leaves one out). */
export function answerFields(input: ChatInput, reply: ChatReply): Answers {
  const answers = { ...villageReplyFields(input, reply), ...chestReplyFields(input, reply), ...helpReplyFields(input, reply), ...voteReplyFields(input, reply), ...joinReplyFields(input, reply) };
  return (answers.lent !== undefined || answers.join !== undefined) && saidToAnother(input) ? { ...answers, saidToAnother: true } : answers;
}

/**
 * The answers of a decision that count, read where they are applied: what a player says to someone else gives no leave and
 * asks nothing of this bot, so its "join" is dropped, and of its "lent" only a "stop" counts, which only takes back. Until
 * then such a reply is an answer like any other, so it still takes on no order or trade and is not sent back. "lend",
 * "help" and "vote" are the bot's own answers to an ask the code holds with its terms, and the asker's line often names a
 * third one in passing: they count whomever it names.
 */
export function countedAnswers<T extends Answers>(decision: T): T {
  if (decision.saidToAnother !== true) return decision;
  const { join: _join, ...kept } = decision;
  if (kept.lent === "stop") return kept as T;
  const { lent: _lent, lentCounts: _lentCounts, ...rest } = kept;
  return rest as T;
}

/**
 * The answers of a reply whose line is left alone as not this bot's: a "join" is none of them (players-in-villages D4),
 * since no word would reach the player, and the line stays free for the bot it is for.
 */
export function leftAloneAnswers(input: ChatInput, reply: ChatReply): Answers {
  const { join: _join, ...answers } = answerFields(input, reply);
  return answers;
}

/** The "join" of a reply that counts: one read from a line said to another is none. */
function countedJoin({ join, saidToAnother: elsewhere }: Answers): ChatDecision["join"] {
  return elsewhere === true ? undefined : join;
}

/**
 * Whether the reply carries a "help", "vote", "lent" or "join" answer: such a line is no order (specs
 * 2026-12-23-collab-s2b-needs D5, -s4-votes D3, -s2a-chests D10, 2026-12-29-players-in-villages D4), so no order check
 * sends it back or drops it.
 */
export function answersNoOrder(input: ChatInput, reply: ChatReply): boolean {
  const answers = answerFields(input, reply);
  const { help, vote, lent } = answers;
  return help !== undefined || vote !== undefined || lent !== undefined || countedJoin(answers) !== undefined;
}

/** A reply field that answers a question shown in the message. */
export type AnswerField = "help" | "vote" | "lend" | "lent" | "join";

/**
 * The answer fields the message asks for: a member's need, a village vote, a chest ask of the speaker's ("lend"), this
 * bot's own to a player ("lent"), or a player who may ask to live there ("join"). The system prompt names them only then.
 * An open grant asks nothing (its "stop" is offered by the user line), and an offer to live together has its own `village`
 * bullet.
 */
export function answersAsked(input: ChatInput): AnswerField[] {
  const [lend, lent] = [input.chest?.asked !== undefined, input.chest?.iAsked !== undefined];
  return [...(input.need !== undefined ? ["help" as const] : []), ...(input.vote !== undefined ? ["vote" as const] : []), ...(lend ? ["lend" as const] : []), ...(lent ? ["lent" as const] : []), ...(asksJoin(input) ? ["join" as const] : [])];
}

/**
 * The reply example of the chat system prompt: every key the model is to write, in the order it writes them. The model
 * writes a key reliably only when the example lists it (bench 2026-12-25: a field named by a bullet alone was left out);
 * an asked field and `village` stand before "say", so the choice is made first and the words follow it. `work`: a persona
 * with preferences names the work first; `talkFields`: the keys a conversation or a server that limits talk adds.
 */
export function replyExample(work: boolean, talkFields: string, asked: readonly AnswerField[], villageOn: boolean): string {
  const answers = [...asked, ...(villageOn ? ["village"] : [])].map((field) => ` "${field}": null,`).join("");
  return `{"spoken_to": [...], "asks": "...", "type": "...", "language": "...",${work ? ` "work": "...",` : ""}${answers} "say": "...",${talkFields} "starts_now": true, "route": "...", "place": "...", "request": "..."}`;
}

/**
 * Whether the reply answers a question the call showed: a village vote, a member's need, a chest ask or grant, or an offer
 * to live together (its accept or refuse). Such a line is hers to answer though it may name another bot. What an answer
 * does (what may be lent) is decided elsewhere. A "join" is not one: the player's line is for whom it reads as.
 */
export function answersShownQuestion(input: ChatInput, reply: ChatReply): boolean {
  const { village, lend, lent, help, vote } = answerFields(input, reply);
  const offerAnswered = input.village?.offered === true && (village?.action === "accept" || village?.action === "refuse");
  return offerAnswered || lend !== undefined || lent !== undefined || help !== undefined || vote !== undefined;
}

/** The decision of a reply that passed every check; `type` is the one held for the line, else the reply's; `mayShout`: a server that limits talk, outside a conversation. */
export function chatDecisionOf(input: ChatInput, reply: ChatReply, to: readonly string[], type: MessageType | undefined, mayShout: boolean): ChatDecision {
  const acts = reply.route === "act" || reply.route === "later";
  const restated = reply.request.trim();
  // A stop that is not a request carries none: the agent would take it on as an order (spec 2026-11-18-complaint-not-order C4).
  const noRequest = reply.route === "stop" && type !== undefined && type !== "request";
  const inTalk = input.conversation !== undefined;
  return {
    ...(to.length > 0 && { to }),
    say: reply.say,
    route: reply.route,
    request: noRequest ? "" : acts ? withPlace(restated, reply.place, input) : restated,
    ...(type !== undefined && { type }),
    ...(input.persona.preferences !== undefined && { work: reply.work.trim() }),
    // Shouting is for calling someone over, never inside a conversation (spec 2026-10-18).
    ...(mayShout && reply.shout === true && { shout: true }),
    ...(inTalk && reply.close === true && { close: true }),
    ...(acts && reply.place !== undefined && { place: reply.place }),
    ...(acts && reply.starts_now !== undefined && { startsNow: reply.starts_now }), ...relationReplyFields(input, reply), ...answerFields(input, reply),
  };
}

/**
 * A request with where it happens written by the code, not the model: where the speaker stands (or that she cannot see
 * them), or where she stands. Any other place is the request's own words. An order that names another player ("give Steve 2
 * oak_log") is told where "here" is instead: "where Tom stands" sent the gift to Tom (live 2026-12-19, 2 of 6); without "not
 * where Steve is", a wall asked for "here" went to Steve.
 */
function withPlace(request: string, place: Place | undefined, input: ChatInput): string {
  const { x, y, z } = input.snapshot.position;
  if (place === "you") return `${request} (at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}, where you stand)`;
  if (place !== "speaker") return request;
  const speaker = input.snapshot.players.find((player) => player.username.toLowerCase() === input.message.username.toLowerCase());
  const at = speaker?.position;
  if (at === undefined || at === null) {
    // A bot that said where it is in its line, when it cannot be seen from here (task 8a2): the place it said, not a guess.
    const told = input.heardPlace;
    if (told !== undefined) return `${request} (at ${placeAt(told)}, where ${input.message.username} said they are)`;
    return `${request} (where ${input.message.username} is; you cannot see them from here)`;
  }
  const spot = placeAt(at);
  const others = othersNamed(input, request);
  if (others.length === 0) return `${request} (at ${spot}, where ${input.message.username} stands)`;
  return `${request} (${input.message.username} said this at ${spot}: "here" is there, not where ${others.join(" or ")} is)`;
}

/** The chat system prompt's bullets for the fields only some calls show: `village`, then the asked answer fields; "" when neither. */
export function optionalFieldBullets(villageOn: boolean, asked: readonly AnswerField[]): string {
  return `${villageOn ? `${villageInstructions()}\n` : ""}${asked.length > 0 ? `${answerInstructions(asked)}\n` : ""}`;
}

/** The chat prompt's "type" bullet: the four kinds of message, so only a request is taken on (spec 2026-11-18-complaint-not-order A). */
export function messageTypeInstructions(username: string): string {
  return `- "type": after "asks", what the message is, one of:
  "request" = it asks its listeners to do something or to hand something over, in any form: an order, a question whose
  answer is an act or a give ("can you get me wood?", "anyone got bread?"), a wish said to you ("${username}, I'd
  love a wall here"), a deal or an offer proposed to you or accepting one, saying yes to something you offered to do
  ("yes please" after "Want me to fetch logs?"), or asking you to stop;
  "question" = it asks for an answer only (what you carry, where you are, how you feel);
  "complaint" = it objects to something you or someone did or does, without asking for anything to be done;
  "remark" = anything else: news, a greeting, thanks, agreeing with what someone said, an answer, chit-chat.`;
}
