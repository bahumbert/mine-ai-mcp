import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationFacts, OpeningInput } from "../mind.ts";
import { testPersona } from "../testing.ts";
import { openingVillageInstructions } from "../village/prompts.ts";
import { conversationBlock, describeGist, describeOpening, gistSystemPrompt, openingSystemPrompt } from "./prompts.ts";

const facts = (overrides: Partial<ConversationFacts> = {}): ConversationFacts => ({
  kind: "chance", others: ["Theo"], opener: "Ayla", topic: "the mine", planned: "short", lines: 2, minutes: 1, iAmOpener: true, sayGoodbye: false, lastGists: [], ...overrides,
});

test("the block tells the opener its planned length", () => {
  assert.match(conversationBlock(facts()), /you meant it to be short \(2-4 lines in all\)/u);
  assert.match(conversationBlock(facts()), /This conversation:/u);
});

test("at the cap the block says goodbye now", () => {
  assert.match(conversationBlock(facts({ sayGoodbye: true })), /say goodbye now/u);
});

test("someone who did not open it has no planned length", () => {
  const block = conversationBlock(facts({ iAmOpener: false, planned: null, topic: "", opener: "Theo" }));
  assert.doesNotMatch(block, /you meant/u);
  assert.match(block, /Theo opened it/u);
});

test("the last talk with each member is shown", () => {
  assert.match(conversationBlock(facts({ lastGists: [{ with: ["Theo"], topic: "iron", gist: "I promised logs", minutesAgo: 12 }] })), /12 min ago about "iron": "I promised logs"/u);
});

test("a talk's topic and summary are printed quoted, with their quotes escaped; empty ones stay bare", () => {
  const M = 'x" \ny';
  const block = conversationBlock(facts({ topic: M, lastGists: [{ with: ["Theo"], topic: M, gist: M, minutesAgo: 3 }] }));
  assert.ok(block.includes('- You opened it about "x\\" y".'), block);
  const other = conversationBlock(facts({ iAmOpener: false, topic: M, opener: "Theo" }));
  assert.ok(other.includes('- Theo opened it about "x\\" y".'), other);
  assert.ok(block.includes('about "x\\" y": "x\\" y".'), block);
  const bare = conversationBlock(facts({ lastGists: [{ with: ["Theo"], topic: "", gist: "", minutesAgo: 3 }] }));
  assert.ok(bare.includes("- Last time with Theo: 3 min ago about nothing in particular: (no gist)."), bare);
});

test("the stored form of an old summary prints quoted and closed; a topic of 90 prints as 80, a summary of 400 as 300", () => {
  const old = conversationBlock(facts({ lastGists: [{ with: ["Theo"], topic: "iron", gist: 'Mira: "Oh, Vex', minutesAgo: 3 }] }));
  assert.ok(old.includes(`: "Mira: \\"Oh, Vex".`), old);
  const long = conversationBlock(facts({ lastGists: [{ with: ["Theo"], topic: "t".repeat(90), gist: "g".repeat(400), minutesAgo: 3 }] }));
  assert.ok(long.includes(`about "${"t".repeat(80)}": "${"g".repeat(300)}".`), long);
});

test("the opening's last talk and the gist's first line print the topic and summary quoted", () => {
  const M = 'x" \ny';
  const text = describeOpening({
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 4, lastTalk: { with: ["Theo"], topic: M, gist: M, minutesAgo: 5 } }],
    activity: "idle", lately: [], lastFailed: null, calling: false,
  });
  assert.match(text, /last talk 5 min ago about "x\\" y": "x\\" y"/u);
  const gist = describeGist({ persona: testPersona(), others: ["Theo"], topic: M, lines: [] });
  assert.ok(gist.startsWith('You talked with Theo about "x\\" y".'), gist);
});

test("the opening says who is out of sight and who it never talked with", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: null, lastTalk: null }, { username: "Bruno", distance: 7, lastTalk: { with: ["Bruno"], topic: "farm", gist: "wheat", minutesAgo: 30 } }],
    activity: "idle", lately: ["a", "b", "c", "d"], lastFailed: null, calling: true,
  };
  const text = describeOpening(input);
  assert.match(text, /Theo, out of sight; never talked/u);
  assert.match(text, /Bruno, 7 blocks away; last talk 30 min ago about "farm": "wheat"/u);
  assert.doesNotMatch(text, /- a$/mu);
});

test("a partner spoken to out of sight is not called near: the line reaches them, and nobody is said to go to them", () => {
  const unseen: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: null, lastTalk: null }], activity: "trading", lately: [], lastFailed: null, calling: false,
  };
  const text = describeOpening(unseen);
  assert.match(text, /^You want to talk to:\n- Theo, out of sight; never talked\n\nYou cannot see them; your line still reaches them\./u);
  assert.match(text, /You chose to talk with them\./u);
  assert.doesNotMatch(text, /Near you|go and talk|out of earshot/u);
  const seen = describeOpening({ ...unseen, near: [{ username: "Theo", distance: 90, lastTalk: null }] });
  assert.match(seen, /^Near you:\n- Theo, 90 blocks away/u);
  assert.match(seen, /You chose to go and talk with them\./u);
  assert.doesNotMatch(seen, /cannot see/u);
  const called = describeOpening({ ...unseen, calling: true });
  assert.match(called, /^You want to call over:/u);
  assert.doesNotMatch(called, /cannot see/u);
});

test("the block names the real opener, not the first other member", () => {
  const block = conversationBlock(facts({ iAmOpener: false, planned: null, topic: "", others: ["Theo", "Bruno"], opener: "Bruno" }));
  assert.match(block, /Bruno opened it/u);
  assert.doesNotMatch(block, /Theo opened it/u);
});

test("a call is said to be shouted only where localized chat makes it so", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: null, lastTalk: null }], activity: "idle", lately: [], lastFailed: null, calling: true,
  };
  assert.doesNotMatch(describeOpening(input), /shout/u);
  assert.doesNotMatch(openingSystemPrompt(testPersona()), /shout/u);
  assert.match(describeOpening(input, { range: 64 }), /shouted/u);
  assert.match(openingSystemPrompt(testPersona(), { range: 64 }), /shouted/u);
});

test("the opening prompt tells the model to name those it speaks to", () => {
  assert.match(openingSystemPrompt(testPersona()), /name those you speak to/iu);
});

test("with the village field the opening example holds village null before say, and the bullet stands once right before the say bullet", () => {
  const on = openingSystemPrompt(testPersona(), undefined, false, true);
  assert.match(on, /"length": "short", "village": null, "say": "\.\.\."\}/u);
  assert.equal(on.split(openingVillageInstructions()).length - 1, 1, "the bullet once");
  assert.ok(on.includes(`${openingVillageInstructions()}\n- "say":`), "right before the say bullet");
});

test("without the village field the opening prompt has no village part", () => {
  assert.doesNotMatch(openingSystemPrompt(testPersona()), /"village"/u);
});

test("the opening's village facts sit right before the reason for the talk; without them the user turn is as before", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 10, lastTalk: null }], activity: "idle", lately: [], lastFailed: null, calling: false,
    village: { facts: "Living together with Theo: their land: no home, 0 farms, 0 pens." },
  };
  assert.match(describeOpening(input), /Living together with Theo: their land: no home, 0 farms, 0 pens\.\n\nYou chose to go and talk with them\./u);
  const plain = describeOpening({ ...input, village: undefined });
  assert.equal(plain, "Near you:\n- Theo, 10 blocks away; never talked\n\nYou are doing: idle.\n\nYou chose to go and talk with them.");
});

test("the gist prompt asks for partners only when relations are given", () => {
  const input = { persona: testPersona(), others: ["Theo"], topic: "iron", lines: [] };
  assert.doesNotMatch(gistSystemPrompt(testPersona()), /partners/u);
  assert.match(gistSystemPrompt(testPersona(), true), /"partners"/u);
  assert.doesNotMatch(describeGist(input), /You and/u);
  assert.match(describeGist({ ...input, relations: [{ name: "Theo", block: "You and Theo: friend (+2)." }] }), /You and Theo: friend \(\+2\)/u);
});

test("the opening shows the relation lines of those near", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 3, lastTalk: null }], activity: "idle", lately: [], lastFailed: null, calling: false,
    relations: ["You and Theo: friend (+2)."],
  };
  assert.match(describeOpening(input), /You and Theo: friend \(\+2\)/u);
  assert.doesNotMatch(describeOpening({ ...input, relations: undefined }), /You and Theo/u);
});

test("a trade intent adds one line to the opening; without it the text is as before", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 7, lastTalk: null }], activity: "trading", lately: [], lastFailed: null, calling: false,
  };
  const plain = describeOpening(input);
  const withIntent = describeOpening({ ...input, intent: { kind: "trade", want: ["iron_ingot", "bread"], offer: [{ item: "oak_log", count: 32 }, { item: "stick", count: 4 }] } });
  assert.match(withIntent, /You came to trade: ask for iron_ingot, bread, offer some of 32 oak_log, 4 stick; say what you would give\./u);
  assert.equal(withIntent.replace(/\n\nYou came to trade[^\n]*/u, ""), plain);
  assert.doesNotMatch(plain, /trade/u);
});

test("the block with a trade intent adds one line after the opener line; without it, nothing changes", () => {
  const plain = conversationBlock(facts());
  const intent = { kind: "trade" as const, partner: "Theo", want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };
  const block = conversationBlock(facts({ intent }));
  assert.equal(block.split("\n").filter((line) => !plain.split("\n").includes(line)).join("\n"), "- You came to trade: ask Theo for iron_ingot now, offer some of 32 oak_log; say what you would give.");
  assert.equal(block.split("\n")[3], "- You came to trade: ask Theo for iron_ingot now, offer some of 32 oak_log; say what you would give.", "right after the opener line");
  assert.equal(conversationBlock(facts({})), plain);
});

test("a trade intent with nothing to offer has no offer clause in the opening or the block; with one item it has", () => {
  const input: OpeningInput = { persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 7, lastTalk: null }], activity: "trading", lately: [], lastFailed: null, calling: false };
  const opening = (offer: { item: string; count: number }[]): string => describeOpening({ ...input, intent: { kind: "trade", want: ["iron_ingot"], offer } }).split("\n").at(-1)!;
  const block = (offer: { item: string; count: number }[]): string => conversationBlock(facts({ intent: { kind: "trade", partner: "Theo", want: ["iron_ingot"], offer } })).split("\n")[3]!;
  const bread = [{ item: "bread", count: 1 }];
  assert.deepEqual([opening([]), opening(bread), block([]), block(bread)], [
    "You came to trade: ask for iron_ingot; say what you would give.",
    "You came to trade: ask for iron_ingot, offer some of 1 bread; say what you would give.",
    "- You came to trade: ask Theo for iron_ingot now; say what you would give.",
    "- You came to trade: ask Theo for iron_ingot now, offer some of 1 bread; say what you would give.",
  ]);
});

test("the gist prompt marks what was known as already counted and asks for this conversation's nudge only", () => {
  const input = { persona: testPersona(), others: ["Theo"], topic: "iron", lines: [], relations: [{ name: "Theo", block: "You and Theo: Lately -5 insulted." }] };
  assert.match(describeGist(input), /before this conversation \(already counted in how you feel; do not count it again\):\nYou and Theo: Lately -5/u);
  assert.match(gistSystemPrompt(testPersona(), true), /from what was said and done in this conversation only/u);
});

test("an offer intent reads 'offer Lena your bread', no empty ask", () => {
  const intent = { kind: "trade" as const, partner: "Lena", want: [], offer: [{ item: "bread", count: 5 }] };
  const block = conversationBlock(facts({ others: ["Lena"], intent }));
  assert.match(block, /offer Lena your bread: they said they need it/u);
  assert.doesNotMatch(block, /ask Lena for\s*(now|,)/u);
  const opening = describeOpening({ persona: testPersona(), kind: "social", near: [{ username: "Lena", distance: 3, lastTalk: null }], activity: "trading", lately: [], lastFailed: null, calling: false, intent: { kind: "trade", want: [], offer: [{ item: "bread", count: 5 }] } });
  assert.match(opening, /offer them your bread: they said they need it/u);
  assert.doesNotMatch(opening, /ask for\s*,/u);
});

// Collaboration move-in, Task 9e: a bot's own turn after a call says so and gives the lines said so far.
test("an own turn after a call says the call came, with the lines said so far before the village facts", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 3, lastTalk: null }], activity: "idle", lately: [], lastFailed: null, calling: false,
    called: true, said: [{ speaker: "Ayla", text: "Theo! Got a minute?" }, { speaker: "Theo", text: "I'm here!" }], village: { facts: "Theo's facts." },
  };
  const text = describeOpening(input);
  assert.match(text, /Said so far:\n- Ayla: "Theo! Got a minute\?"\n- Theo: "I'm here!"/u);
  assert.match(text, /You called them over and they have come\./u);
  assert.doesNotMatch(text, /You chose to go|You meet them while you work/u, "the call's line replaces the kind line");
  assert.ok(text.indexOf("Said so far:") < text.indexOf("Theo's facts."), "the lines come before the village facts");
});

test("an opening with neither a call nor said lines reads as before: no said part, the kind line by kind", () => {
  const base: OpeningInput = { persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: 3, lastTalk: null }], activity: "idle", lately: [], lastFailed: null, calling: false };
  assert.doesNotMatch(describeOpening(base), /Said so far|called them over/u);
  assert.match(describeOpening(base), /You chose to go and talk with them\./u);
  assert.match(describeOpening({ ...base, kind: "chance" }), /You meet them while you work\./u);
  assert.doesNotMatch(describeOpening({ ...base, said: [] }), /Said so far/u, "an empty said list adds no part");
  assert.match(describeOpening({ ...base, said: [] }), /You chose to go/u);
});
