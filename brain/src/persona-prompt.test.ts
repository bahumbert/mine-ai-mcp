// The init prompt of a character: it names the character once, by its username (plan 2026-12-22-persona-third-cut Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { personaPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("the init prompt names the character once, as its username", () => {
  const prompt = personaPrompt(testPersona());
  assert.ok(prompt.startsWith("You are Ayla, a character living in a Minecraft world.\n"));
  assert.ok(!prompt.includes("playing as"));
});
