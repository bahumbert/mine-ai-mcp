/** The model prompts of a conversation: its opening call and the gist call that sums it up. */
import type { LocalizedChat } from "../llm-mind.ts";
import { personaPrompt } from "../llm-mind.ts";
import type { ConversationFacts, GistInput, Nearby, OpeningInput, PastTalk } from "../mind.ts";
import type { Persona } from "../persona.ts";
import { sideText } from "../relations/items.ts";
import { askFieldsInstructions } from "../relations/prompts.ts";
import { PLANNED_LINES } from "./state.ts";

/**
 * The conversation prompts (spec 2026-10-18-conversations-design). The code states facts; the model decides whether to
 * talk, about what, for how long, and writes every line (Rule #0).
 */
export function openingSystemPrompt(persona: Persona, localizedChat?: LocalizedChat, withRequests = false): string {
  const lengths = (["short", "medium", "long"] as const).map((length) => `"${length}" = ${PLANNED_LINES[length].join("-")} lines in all, every speaker counted`).join("; ");
  return `${personaPrompt(persona)}

You may start a conversation with someone near you, or not: "open" is false when you have nothing to say, and then nothing is said.
Reply with only a JSON object {"open": true, "to": ["Name"], "topic": "...", "length": "short", "say": "..."}.
- "open": true to start a conversation now, false to let this moment pass.
- "to": who you speak to, by name, from those near you; ["everyone"] to speak to all of them.
- "topic": what you want to talk about, in a few words.
- "length": how long you mean it to be: ${lengths}. A chance meeting while you work leans short; when you went to see someone, medium or long.
- "say": your first line, in your own words, one or two sentences, under 200 characters; name those you speak to in it, for they hear it as spoken to them only when it names them (a line naming nobody is heard by nobody).
${withRequests ? `${askFieldsInstructions()}\n` : ""}${localizedChat === undefined ? "" : `Talk carries about ${localizedChat.range} blocks: only those within that distance hear you.\n`}When "calling" is given, the people you want are out of earshot: ${localizedChat === undefined ? "your line is plain talk, so they hear it only if they come close; say where you are or what you want" : "your line is shouted to call them over; say where you are or what you want"}.
Stay in character. Never mention being an AI, a model, a prompt, JSON or tools.`;
}

function describeNearby(near: Nearby): string {
  const where = near.distance === null ? "out of sight" : `${Math.round(near.distance)} blocks away`;
  const talk = near.lastTalk === null ? "never talked" : `last talk ${describeTalk(near.lastTalk)}`;
  return `- ${near.username}, ${where}; ${talk}`;
}

function describeTalk(talk: PastTalk): string {
  return `${talk.minutesAgo} min ago about ${talk.topic === "" ? "nothing in particular" : talk.topic}: ${talk.gist === "" ? "(no gist)" : talk.gist}`;
}

/** A trade intent's offer clause; none when there is nothing to offer (only needs and a house's blocks carried). */
function offerClause(offer: readonly { readonly item: string; readonly count: number }[]): string {
  return offer.length === 0 ? "" : `, offer some of ${offer.map((o) => `${o.count} ${o.item}`).join(", ")}`;
}

/** What a routine came to trade, told to the opening and to the talk's replies. With nothing to ask for, the partner said it needs what the bot carries. */
function intentText(partner: string, { want, offer, terms }: NonNullable<OpeningInput["intent"]>, ask: string): string {
  if (terms !== undefined) return `You came to propose a swap to ${partner}, as you were asked to: you give ${sideText(terms.give)}, you get ${sideText(terms.get)}. Say what you give and what you want for it.`;
  if (want.length === 0) return `You came to offer ${partner} your ${offer.map((o) => o.item).join(", ")}: they said they need it; say what you would want for it.`;
  return `You came to trade: ${ask}${offerClause(offer)}; say what you would give.`;
}

export function describeOpening(input: OpeningInput, localizedChat?: LocalizedChat): string {
  // Out of sight and not called over: a partner words carry to (a bot, on a server with no chat distance).
  const unseen = !input.calling && input.near.every((near) => near.distance === null);
  const heading = input.calling ? "You want to call over" : unseen ? "You want to talk to" : "Near you";
  const parts = [
    `${heading}:\n${input.near.map(describeNearby).join("\n")}`,
    ...(unseen ? ["You cannot see them; your line still reaches them."] : []),
    `You are doing: ${input.activity}.`,
    ...(input.lately.length === 0 ? [] : [`Lately:\n${input.lately.slice(-3).map((line) => `- ${line}`).join("\n")}`]),
    ...(input.relations === undefined || input.relations.length === 0 ? [] : [`What you know of them:\n${input.relations.map((line) => `- ${line}`).join("\n")}`]),
    ...(input.lastFailed === null ? [] : [`Your last objective "${input.lastFailed.objective}" failed: ${input.lastFailed.reason}.`]),
    ...(input.calling ? [localizedChat === undefined ? "calling: they are out of earshot, your line is plain talk and may not reach them." : "calling: they are out of earshot, your line is shouted to call them over."] : []),
    input.kind === "social" ? (unseen || input.fromHere === true ? "You chose to talk with them." : "You chose to go and talk with them.") : "You meet them while you work.",
    ...(input.intent === undefined ? [] : [intentText("them", input.intent, `ask for ${input.intent.want.join(", ")}`)]),
  ];
  return parts.join("\n\n");
}

/** Reply fields a bot's line in a talk is never asked for: nothing reads them there (spec 2026-12-26-l7-talk-cost D5). */
const BOT_LINE_NEVER = ["language", "asks"];
/** Reply fields it is asked for only when it takes something on or stops: only the orders read them. */
const BOT_LINE_ACT_ONLY = ["work", "place", "request", "starts_now"];

const quoted = (fields: readonly string[]): string => fields.map((field) => `"${field}"`).join(", ");

/** Whether a line of the bot `speaker` is asked for the shorter reply: the bot is in this talk. */
export function asksShortReply(facts: ConversationFacts | undefined, speaker: string | undefined): boolean {
  return speaker !== undefined && facts?.others.some((name) => name.toLowerCase() === speaker.toLowerCase()) === true;
}

/** The "This conversation" block of a chat request; `speaker`: the bot whose line is answered, absent for a player's. */
export function conversationBlock(facts: ConversationFacts, speaker?: string): string {
  const lines = [`- With ${facts.others.join(", ")}.`];
  lines.push(facts.iAmOpener
    ? `- You opened it${facts.topic === "" ? "" : ` about ${facts.topic}`}.`
    : `- ${facts.opener} opened it${facts.topic === "" ? "" : ` about ${facts.topic}`}.`);
  if (facts.intent !== undefined) {
    const { partner, want } = facts.intent;
    lines.push(`- ${intentText(partner, facts.intent, `ask ${partner} for ${want.join(", ")} now`)}`);
  }
  lines.push(`- ${facts.lines} lines so far, ${facts.minutes} min.`);
  if (facts.iAmOpener && facts.planned !== null) {
    lines.push(`- As its opener, you meant it to be ${facts.planned} (${PLANNED_LINES[facts.planned].join("-")} lines in all).`);
  }
  lines.push(facts.bothPaid ? `- Both paid, nothing left to bring: say goodbye, set close true.` : facts.sayGoodbye
    ? `- It has gone on long enough: say goodbye now and set close true.`
    : `- Once it has run its course, say goodbye and set close true.`);
  for (const talk of facts.lastGists) lines.push(`- Last time with ${talk.with.join(", ")}: ${describeTalk(talk)}.`);
  if (asksShortReply(facts, speaker)) lines.push(`- Leave out ${quoted(BOT_LINE_NEVER)}; ${quoted(BOT_LINE_ACT_ONLY)} only with act, later or stop.`);
  return `This conversation:\n${lines.join("\n")}`;
}

export function gistSystemPrompt(persona: Persona, withPartners = false): string {
  return `${personaPrompt(persona)}

A conversation you were in has ended. Sum it up for your memory in one sentence, first person: what was talked about and anything agreed (who does what for whom).
${withPartners ? `Then say how this conversation changed what you think of each of the others, from what you know of them and what they said and did, and note what they said they have or need.
Reply with only a JSON object {"gist": "...", "partners": [{"name": "...", "nudge": 0, "why": "...", "has": ["item_id"], "needs": ["item_id"]}]}.
- "nudge": a whole number from -${persona.settings.relations.score.nudgeMax} to +${persona.settings.relations.score.nudgeMax}: how much this conversation changed what you think of them, from what was said and done in this conversation only and from your traits; 0 when it did not. "why": one sentence in your own words.
- "has" and "needs": Minecraft item ids they said they have or need in this conversation; [] when they said none.` : `Reply with only a JSON object {"gist": "..."}.`}`;
}

export function describeGist(input: GistInput): string {
  const lines = input.lines.map((line) => `${line.speaker}: ${JSON.stringify(line.text)}`).join("\n");
  const known = (input.relations ?? []).map((r) => r.block).join("\n");
  return `You talked with ${input.others.join(", ")}${input.topic === "" ? "" : ` about ${input.topic}`}.\n\n${known === "" ? "" : `What you knew of them before this conversation (already counted in how you feel; do not count it again):\n${known}\n\n`}What was said:\n${lines === "" ? "(nothing)" : lines}`;
}
