// The short form of a bot's line in a talk of two (spec 2026-12-27-fix-bot-replies, Way B). `toShortForm` takes the long
// chat system prompt (`chatSystemPrompt`, llm-mind.ts) and applies the edits of the spec's "Exact texts": the form line
// and the bullets a bot's line in a talk of two does not need. `toShortMessage` drops the language words of the message
// line, and `shortReplySchema` is the JSON schema the server enforces for the short reply. Each edit names the text it
// replaces: a long prompt without that text throws `short form: missing ...`, so a change to the long prompt shows here.
// Nothing reads the short form yet: the brain takes it in a later task, after the trial's bar passes.
import { MESSAGE_TYPES, PLACES, ROUTES } from "./mind.ts";

const FORM_LINE = /^For each message you hear, reply with only a JSON object .*$/mu;
/** The bullets a bot's line in a talk of two drops: the listener is the bot itself, so the form needs no "spoken_to". */
const DROPPED_BULLETS = ["spoken_to", "asks", "language", "starts_now"];

/** Replaces the first match of `from` (a text or a pattern) with `to`; throws when `from` is not in `text`. */
function swap(text: string, from: string | RegExp, to: string): string {
  const found = typeof from === "string" ? text.includes(from) : from.test(text);
  if (!found) throw new Error(`short form: missing ${typeof from === "string" ? from : from.source}`);
  return text.replace(from, () => to);
}

/** Drops the bullet `- "name": ...` and its indented continuation lines. */
function dropBullet(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`- "${name}":`));
  if (start < 0) throw new Error(`short form: missing - "${name}":`);
  let end = start + 1;
  while (end < lines.length && lines[end]?.startsWith("  ")) end += 1;
  lines.splice(start, end - start);
  return lines.join("\n");
}

/** The form line of the short prompt: the fields of the reply, and what `"route"` of "act" or "later" adds after it. */
function formLine(preferences: boolean, tradeOn: boolean, requestFirst: boolean): string {
  const say = requestFirst ? `"say": "...", "request": "...", ` : `"say": "...", `;
  const trade = tradeOn ? `"trade": null, ` : "";
  const listed = ['"place": "..."'];
  if (preferences) listed.unshift('"work": "..."');
  if (!requestFirst) listed.push('"request": "..."');
  return `For each message you hear, reply with only a JSON object {"type": "...", ${say}${trade}"close": false, "route": "..."}; when "route" is "act" or "later", add ${listed.join(", ")} after it, and with "stop", "request": "..." when they ask more than stopping.`;
}

/**
 * The short system prompt for a bot's line in a talk of two. `requestFirst` (the trial's `order` arm only) asks for
 * `request` right after `say`. Throws when the long prompt is not the one this file was written for.
 */
export function toShortForm(system: string, o: { readonly requestFirst?: boolean } = {}): string {
  const preferences = system.includes('"work": "...", "say"');
  const tradeOn = system.includes('- "trade": optional');
  let text = swap(system, FORM_LINE, formLine(preferences, tradeOn, o.requestFirst === true));
  for (const name of DROPPED_BULLETS) text = dropBullet(text, name);
  text = swap(text, '- "type": after "asks", what the message is', '- "type": first, what the message is');
  text = swap(text, /"ignore" = "spoken_to" does not include you \([^)]*\): never take it on or answer it,\n  even when you could; "say" is ""\./u, '"ignore" = the message is not for you: never take it on or answer it, even when you could; "say" is "".');
  text = swap(text, /^- "close": optional, after "say": true/mu, tradeOn ? '- "close": after "trade": true' : '- "close": after "say": true');
  text = swap(text, 'Write it in "language", the message\'s language', "Write it in the message's language");
  text = swap(text, /\n  When "spoken_to" is "everyone"[\s\S]*?short line or silence is fine\./u, "");
  if (preferences) text = swap(text, '- "work": first, the kind of work', '- "work": with "act" or "later", the kind of work');
  if (tradeOn) {
    text = swap(text, '- "trade": optional, after "route": only when your line proposes,', '- "trade": after "say": null, or, when your line proposes,');
    text = swap(text, 'Leave "trade" out when your line is no part of a swap.', 'Write "trade": null when your line is no part of a swap.');
  }
  return text;
}

/** The message line of the short form: the language words go, the rest is as the long form has it. */
export function toShortMessage(text: string): string {
  return swap(text, ', the one you name in "language".)', ".)");
}

export interface ShortReplyOptions {
  /** "later" is offered. */
  readonly canWait: boolean;
  /** The reply may carry a `trade` (and `asks_what`). */
  readonly tradeOn: boolean;
  /** Requests of the speaker are shown: `my_request` is offered. */
  readonly requests: boolean;
  /** The bot has work preferences: `work` is offered. */
  readonly preferences: boolean;
  /** `request` comes right after `say` and is required (the trial's `order` arm). */
  readonly requestFirst?: boolean;
}

/** One side of a trade: at most 4 entries of an item and a count of 1 to 64, both fields required. */
const SIDE_ENTRY = {
  type: "object",
  additionalProperties: false,
  properties: { item: { type: "string" }, count: { type: "integer", minimum: 1, maximum: 64 } },
};
const SIDE_SCHEMA = {
  type: "array",
  maxItems: 4,
  items: { ...SIDE_ENTRY, required: Object.keys(SIDE_ENTRY.properties) },
};
const TRADE_SCHEMA = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["propose", "accept", "decline", "cancel"] },
        give: SIDE_SCHEMA,
        get: SIDE_SCHEMA,
        first: { type: "string", enum: ["me", "them"] },
        with: { type: "string" },
      },
      required: ["action"],
    },
  ],
};
const MY_REQUEST_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { n: { type: "integer", minimum: 1 }, answer: { type: "string", enum: ["agreed", "refused", "done"] } },
  required: ["n", "answer"],
};

/** The JSON schema of the short reply: properties in the order the form writes them, only those the options offer. */
export function shortReplySchema(o: ShortReplyOptions): Readonly<Record<string, unknown>> {
  const routes = ROUTES.filter((route) => o.canWait || route !== "later");
  const properties: Record<string, unknown> = {
    type: { type: "string", enum: [...MESSAGE_TYPES] },
    say: { type: "string" },
    ...(o.requestFirst === true ? { request: { type: "string" } } : {}),
    ...(o.tradeOn ? { trade: TRADE_SCHEMA } : {}),
    ...(o.tradeOn ? { asks_of: { type: "array", items: { type: "string" } }, asks_what: { type: "string" } } : {}),
    ...(o.requests ? { my_request: MY_REQUEST_SCHEMA } : {}),
    close: { type: "boolean" },
    route: { type: "string", enum: routes },
    ...(o.preferences ? { work: { type: "string" } } : {}),
    place: { type: "string", enum: [...PLACES] },
    ...(o.requestFirst === true ? {} : { request: { type: "string" } }),
  };
  const required = ["type", "say", ...(o.requestFirst === true ? ["request"] : []), ...(o.tradeOn ? ["trade"] : []), "close", "route"];
  return { type: "object", additionalProperties: false, properties, required };
}
