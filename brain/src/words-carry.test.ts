import assert from "node:assert/strict";
import test from "node:test";
import { isListedAgent, wordsCarryAnyDistance } from "./words-carry.ts";

const otherAgents = { names: () => ["Theo"] };
const isAgent = (name: string) => isListedAgent(otherAgents, name);

test("a listed name is one of our bots in any case; a player is none", () => {
  assert.equal(isListedAgent(otherAgents, "tHEO"), true);
  assert.equal(isListedAgent(otherAgents, "Steve"), false);
});

test("words carry at any distance to our bots on a server with no chat distance only", () => {
  assert.equal(wordsCarryAnyDistance({ isAgent }, "Theo"), true);
  assert.equal(wordsCarryAnyDistance({ isAgent, localized: false }, "Theo"), true);
  assert.equal(wordsCarryAnyDistance({ isAgent, localized: true }, "Theo"), false, "a chat distance");
  assert.equal(wordsCarryAnyDistance({ isAgent }, "Steve"), false, "a player");
  assert.equal(wordsCarryAnyDistance({}, "Theo"), false, "nobody is known to be a bot");
});
