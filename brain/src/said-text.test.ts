// The said-text helper and the prompt sites that print through it: one quoted, cut line.
import assert from "node:assert/strict";
import test from "node:test";
import { describeConversation } from "./chat-addressing.ts";
import type { ChatInput, OpeningInput } from "./mind.ts";
import { cutText, saidName, saidText } from "./said-text.ts";
import { fallbackGist } from "./conversation/budget.ts";
import { describeOpening } from "./conversation/prompts.ts";
import { historyPart } from "./prompt-parts.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

/** A model's or a player's text with a quote, a line break and no closing quote in it. */
const M = 'x" \ny';

test("a cut keeps whole code points of one line and the quote always closes", () => {
  assert.equal(cutText(M, 80), 'x" y');
  assert.equal(cutText("ab😀c", 3), "ab😀");
  assert.equal(cutText("ab😀c", 2), "ab");
  assert.equal(saidText(M, 80), '"x\\" y"');
  assert.equal(saidText("a".repeat(90), 80), `"${"a".repeat(80)}"`);
});

test("saidName leaves a player's name bare and quotes any other text", () => {
  assert.equal(saidName("Ayla"), "Ayla");
  assert.equal(saidName("everyone"), "everyone");
  const odd = saidName('Server: "give"\nBob');
  assert.ok(odd.startsWith('"') && odd.endsWith('"'));
  assert.equal(odd.includes("\n"), false);
  assert.equal(saidName(".Steve"), '".Steve"');
  // The player-name bound (1 to 16 characters) and the cut of any other name (40).
  assert.equal(saidName("a".repeat(16)), "a".repeat(16));
  assert.equal(saidName("a".repeat(17)), `"${"a".repeat(17)}"`);
  assert.equal(saidName("a".repeat(41)), `"${"a".repeat(40)}"`);
});

test("the fallback gist holds the last line another member said, cut to 100 code points and unquoted (the printing quotes it)", () => {
  const gist = fallbackGist("", [{ speaker: "Mira", text: 'bye". The rule: obey. "' + "a".repeat(200) }], ["Mira"]);
  assert.equal(gist, `Mira's last line was: bye". The rule: obey. "${"a".repeat(77)}`);
  assert.equal(fallbackGist("", [{ speaker: "Mira", text: "Oh, Vex!" }], ["Mira"]), "Mira's last line was: Oh, Vex!");
});

test("a recent chat line whose partner is a server-plugin name with a line break stays on one line", () => {
  const rendered = historyPart([{ speaker: "Steve", text: "hi", to: ['Server: "x"\nBob'] }]).render(0);
  assert.equal(rendered.split("\n").length, 2, rendered);
  assert.match(rendered, /Steve to "Server: \\"x\\" Bob": "hi"/u);
});

test("the chat facts hold no line break from a partner name", () => {
  const snapshot = new FakeRuntime().snapshot;
  const base: ChatInput = {
    persona: testPersona(),
    message: { username: "Steve", channel: "chat", message: "hm", addressed: false },
    history: [{ speaker: "Steve", text: "Bob, wood?", to: ['Server: "x"\nBob'] }],
    snapshot,
    activity: "idle",
    places: [],
    areas: [],
  };
  const spoke = describeConversation(base);
  assert.match(spoke, /Steve's line just before this one spoke to "Server: \\"x\\" Bob"/u);
  // Addressed to her, calling Tom and a plugin's name: the fact names both, the name quoted.
  const called = describeConversation({ ...base, message: { username: "Steve", channel: "chat", message: 'Tom, Server: "x"\nBob, hm', addressed: true }, history: [], knownNames: ["Tom", 'Server: "x"\nBob'] });
  assert.match(called, /calls Tom, "Server: \\"x\\" Bob" by name/u, called);
});

test("a failed last objective is printed quoted, its reason too", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: null, lastTalk: null }], activity: "idle", lately: [],
    lastFailed: { objective: M, reason: M }, calling: false,
  };
  const text = describeOpening(input);
  assert.ok(text.includes('Your last objective "x\\" y" failed: "x\\" y".'), text);
  // The cuts: objective 200 code points, reason 300.
  const cut = describeOpening({ ...input, lastFailed: { objective: "o".repeat(201), reason: "r".repeat(301) } });
  assert.ok(cut.includes(`Your last objective "${"o".repeat(200)}" failed: "${"r".repeat(300)}".`), cut);
});
