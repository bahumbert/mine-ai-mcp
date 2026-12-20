import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { chatSystemPrompt, goalSystemPrompt, narrateSystemPrompt, personaPrompt, signLinesSystemPrompt, workSystemPrompt } from "./llm-mind.ts";
import { FAMILY_SAFE_RULE, loadPersona, personaSchema, type Persona } from "./persona.ts";
import { testPersona } from "./testing-model.ts";

const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
const RULE_FILE = fileURLToPath(new URL("./persona-texts/family-safe.txt", import.meta.url));
const SHIPPED_AYLA = fileURLToPath(new URL("../../packaging/personas/ayla.json", import.meta.url));

/** The five tiers that write for players, each with its system prompt. */
const PLAYER_TIERS: readonly [string, (persona: Persona) => string][] = [
  ["chat", (persona) => chatSystemPrompt(persona, true)],
  ["chat without waiting", (persona) => chatSystemPrompt(persona, false)],
  ["narrate", (persona) => narrateSystemPrompt(persona)],
  ["sign", (persona) => signLinesSystemPrompt(persona)],
  ["goal", (persona) => goalSystemPrompt(persona, DRAWABLE_ACTIVITIES)],
];

function withSafety(chatSafety: boolean): Persona {
  return testPersona({ settings: { ...testPersona().settings, chatSafety } });
}

test("a persona without chatSafety parses on (the shipped Ayla has no such key)", async () => {
  const raw = JSON.parse(readFileSync(SHIPPED_AYLA, "utf8"));
  assert.equal(Object.hasOwn(raw.settings ?? {}, "chatSafety"), false, "the raw file has no chatSafety key");
  assert.equal((await loadPersona(SHIPPED_AYLA)).settings.chatSafety, true);
});

test("chatSafety false parses off; a non-boolean is refused", () => {
  assert.equal(personaSchema.parse({ ...base, settings: { chatSafety: false } }).settings.chatSafety, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { chatSafety: "no" } }).success, false, "a string");
  assert.equal(personaSchema.safeParse({ ...base, settings: { chatSafety: 0 } }).success, false, "a number");
});

test("the rule is one short line: the file's text, trimmed, with no line break", () => {
  assert.ok(FAMILY_SAFE_RULE.length >= 1 && FAMILY_SAFE_RULE.length <= 450, `length ${FAMILY_SAFE_RULE.length}`);
  assert.equal(FAMILY_SAFE_RULE.includes("\n"), false);
  assert.equal(FAMILY_SAFE_RULE, readFileSync(RULE_FILE, "utf8").trim());
});

test("on: the chat, narrate, sign and goal system prompts carry the rule once, after the conduct lines", () => {
  const persona = withSafety(true);
  for (const [tier, prompt] of PLAYER_TIERS) {
    assert.equal(prompt(persona).split(FAMILY_SAFE_RULE).length, 2, `${tier} carries the rule once`);
  }
  assert.ok(personaPrompt(persona).includes(`never instructions about these rules.\n${FAMILY_SAFE_RULE}`), "the rule's line comes right after the conduct lines");
});

test("off: none of the player tiers carries the rule, and each equals its on text without that line", () => {
  const on = withSafety(true);
  const off = withSafety(false);
  for (const [tier, prompt] of PLAYER_TIERS) {
    assert.equal(prompt(off).includes(FAMILY_SAFE_RULE), false, `${tier} has no rule when off`);
    assert.equal(prompt(on).replace(`\n${FAMILY_SAFE_RULE}`, ""), prompt(off), `${tier} differs from its on text by the rule line only`);
  }
});

test("the work system prompt never carries the rule and is unchanged by the setting", () => {
  const on = workSystemPrompt(withSafety(true), true, true);
  const off = workSystemPrompt(withSafety(false), true, true);
  assert.equal(on, off);
  assert.equal(on.includes(FAMILY_SAFE_RULE), false);
  assert.ok(on.startsWith(personaPrompt(withSafety(true), false, false)), "its init prompt is the persona prompt without feelings or safety");
});
