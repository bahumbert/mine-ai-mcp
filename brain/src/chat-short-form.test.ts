import assert from "node:assert/strict";
import { test } from "node:test";
import { shortReplySchema, toShortForm, toShortMessage } from "./chat-short-form.ts";
import { chatSystemPrompt, type LocalizedChat } from "./llm-mind.ts";
import { testPersona } from "./testing-model.ts";

const PREFERENCES = { loves: "ranching", likes: "building", dislikes: "mob_combat", hates: "mining" } as const;
const LOCALIZED: LocalizedChat = { range: 8 };
const FORM_WITH_WORK_AND_TRADE = `For each message you hear, reply with only a JSON object {"type": "...", "say": "...", "trade": null, "close": false, "route": "..."}; when "route" is "act" or "later", add "work": "...", "place": "...", "request": "..." after it, and with "stop", "request": "..." when they ask more than stopping.`;

const longPrompt = (preferences: boolean, tradeOn: boolean, canWait: boolean, localized?: LocalizedChat) =>
  chatSystemPrompt(testPersona(preferences ? { preferences: PREFERENCES } : {}), canWait, localized, true, tradeOn);

test("the short form of every preference, trade, wait and localized-chat combination keeps the decision fields and drops the four bullets", () => {
  for (const preferences of [true, false]) {
    for (const tradeOn of [true, false]) {
      for (const canWait of [true, false]) {
        for (const localized of [undefined, LOCALIZED]) {
          const long = longPrompt(preferences, tradeOn, canWait, localized);
          const short = toShortForm(long);
          const label = `preferences ${preferences}, trade ${tradeOn}, later ${canWait}, localized ${localized !== undefined}`;
          for (const dropped of ['"spoken_to"', '"asks"', '"language"', "starts_now"]) assert.ok(!short.includes(dropped), `${label}: holds ${dropped}`);
          assert.ok(short.includes('"route": "..."}'), `${label}: holds no form line`);
          assert.equal(short.includes('Write "trade": null when your line is no part of a swap.'), tradeOn, label);
          assert.equal(short.includes('"work": "..."'), preferences, label);
          assert.equal(short.includes('"trade": null, "close"'), tradeOn, label);
          assert.ok(short.includes(tradeOn ? '- "close": after "trade": true' : '- "close": after "say": true'), label);
          assert.equal(short.includes('- "trade": after "say": null'), tradeOn, label);
          assert.equal(short.includes('- "work": with "act" or "later", the kind of work'), preferences, label);
          assert.ok(short.includes('- "type": first, what the message is'), label);
          assert.ok(short.includes('"ignore" = the message is not for you'), label);
          assert.ok(short.length < long.length, `${label}: not shorter`);
        }
      }
    }
  }
});

test("the form line of a talk with preferences and trading is written in full", () => {
  const short = toShortForm(longPrompt(true, true, true));
  assert.ok(short.includes(FORM_WITH_WORK_AND_TRADE), short.slice(0, 400));
});

test("the short form asks for the request right after say when requestFirst is set", () => {
  const short = toShortForm(longPrompt(true, true, true), { requestFirst: true });
  assert.ok(short.includes('{"type": "...", "say": "...", "request": "...", "trade": null, "close": false, "route": "..."}'));
  assert.ok(short.includes('add "work": "...", "place": "..." after it, and with "stop"'), "the place list drops request");
  assert.ok(!short.includes('"place": "...", "request": "..." after it'));
});

test("toShortForm throws when a long prompt lacks an edit's marker", () => {
  assert.throws(() => toShortForm("x"), /short form: missing /u);
});

test("toShortMessage drops the language words of the message line and throws without them", () => {
  const line = `New message: Vex: "Ayla, hi"\n("say" is written in this message's language, the one you name in "language".)`;
  assert.equal(toShortMessage(line), `New message: Vex: "Ayla, hi"\n("say" is written in this message's language.)`);
  assert.throws(() => toShortMessage("no such line"), /short form: missing /u);
});

test("the schema lists properties in order, with trade and asks only when trading is on", () => {
  const schema = shortReplySchema({ canWait: true, tradeOn: true, requests: true, preferences: true });
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  assert.deepEqual(Object.keys(properties), ["type", "say", "trade", "asks_of", "asks_what", "my_request", "close", "route", "work", "place", "request"]);
  assert.deepEqual(schema.required, ["type", "say", "trade", "close", "route"]);
  assert.equal(schema.additionalProperties, false);
  const bare = shortReplySchema({ canWait: true, tradeOn: false, requests: false, preferences: false });
  assert.deepEqual(Object.keys((bare.properties ?? {}) as Record<string, unknown>), ["type", "say", "close", "route", "place", "request"]);
  assert.deepEqual(bare.required, ["type", "say", "close", "route"]);
});

test("the schema drops later from the route when waiting is not offered, and holds the four message types", () => {
  const schema = shortReplySchema({ canWait: false, tradeOn: false, requests: false, preferences: false });
  const route = (schema.properties as Record<string, { enum: string[] }>).route;
  assert.deepEqual(route?.enum, ["ignore", "talk", "stop", "act"]);
  const type = (schema.properties as Record<string, { enum: string[] }>).type;
  assert.deepEqual(type?.enum, ["request", "question", "complaint", "remark"]);
});

test("the trade and my_request parts keep their bounds, words and required fields, and later is offered when waiting is", () => {
  const schema = shortReplySchema({ canWait: true, tradeOn: true, requests: true, preferences: false });
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const entry = { type: "object", additionalProperties: false, properties: { item: { type: "string" }, count: { type: "integer", minimum: 1, maximum: 64 } }, required: ["item", "count"] };
  const side = { type: "array", maxItems: 4, items: entry };
  const trade = {
    type: "object",
    additionalProperties: false,
    properties: { action: { type: "string", enum: ["propose", "accept", "decline", "cancel"] }, give: side, get: side, first: { type: "string", enum: ["me", "them"] }, with: { type: "string" } },
    required: ["action"],
  };
  assert.deepEqual(properties.trade, { anyOf: [{ type: "null" }, trade] });
  assert.deepEqual(properties.my_request, { type: "object", additionalProperties: false, properties: { n: { type: "integer", minimum: 1 }, answer: { type: "string", enum: ["agreed", "refused", "done"] } }, required: ["n", "answer"] });
  assert.deepEqual(properties.route?.enum, ["ignore", "talk", "stop", "act", "later"]);
});

test("requestFirst moves request right after say and makes it required", () => {
  const schema = shortReplySchema({ canWait: true, tradeOn: true, requests: false, preferences: false, requestFirst: true });
  assert.deepEqual(Object.keys((schema.properties ?? {}) as Record<string, unknown>), ["type", "say", "request", "trade", "asks_of", "asks_what", "close", "route", "place"]);
  assert.deepEqual(schema.required, ["type", "say", "request", "trade", "close", "route"]);
});
