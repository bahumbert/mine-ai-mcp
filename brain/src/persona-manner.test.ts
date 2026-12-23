/**
 * Plan 2026-12-22-persona-fourth-cut, Task 2: a persona file needs no `voice` and no `stance`. The description says how
 * the character talks and treats others; a file that still carries either keeps its line in the prompt as before, and
 * a file that carries neither prints nothing for it (no empty line).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { journaledAgent } from "./agent/agent-fixtures.test.ts";
import { personaPrompt } from "./llm-mind.ts";
import { loadPersona, personaSchema } from "./persona.ts";
import { FakeRuntime, testPersona, until } from "./testing.ts";

const PACKAGED = fileURLToPath(new URL("../../packaging/personas/", import.meta.url));

test("a persona with a username and a description needs no voice and no stance", () => {
  const persona = personaSchema.parse({ username: "Xena", description: "d" });
  assert.equal(persona.voice, undefined);
  assert.equal(persona.stance, undefined);
});

test("without voice or stance the prompt has neither line and no empty line", () => {
  const prompt = personaPrompt(personaSchema.parse({ username: "Xena", description: "d" }));
  assert.ok(!prompt.includes("How you talk:"));
  assert.ok(!prompt.includes("You are the players' companion"));
  assert.ok(!prompt.includes("You are neutral"));
  assert.ok(!prompt.includes("You are a rival"));
  assert.ok(!prompt.includes("\n\n"));
  assert.match(prompt, /\nd\nYou have no goal of your own/u);
});

test("a style and no voice or stance: the style follows the description; a voice, a stance and a style keep their order", () => {
  const styled = personaPrompt(personaSchema.parse({ username: "Xena", description: "d", style: "medieval" }));
  assert.match(styled, /\nd\nYou like building in the europe way/u);
  assert.ok(!styled.includes("\n\n"));
  const full = personaPrompt(personaSchema.parse({ username: "Xena", description: "d", voice: "v", stance: "companion", style: "medieval" }));
  assert.match(full, /\nd\nHow you talk: v\nYou are the players' companion: loyal and helpful\.\nYou like building/u);
});

test("a voice alone is printed after the description", () => {
  const prompt = personaPrompt(personaSchema.parse({ username: "Xena", description: "d", voice: "v" }));
  assert.match(prompt, /\nd\nHow you talk: v\nYou have no goal/u);
});

test("a stance alone is printed after the description", () => {
  const prompt = personaPrompt(personaSchema.parse({ username: "Xena", description: "d", stance: "rival" }));
  assert.match(prompt, /\nd\nYou are a rival: [^\n]*\nYou have no goal/u);
});

test("a character with no stance: the journal records an empty stance and the start line has no parenthesis", async (t) => {
  const logs: string[] = [];
  const runtime = new FakeRuntime();
  const { events } = journaledAgent(t, runtime, { stance: undefined }, { log: (line: string) => logs.push(line) });
  await until(() => logs.some((line) => line.startsWith("listening as")));
  assert.deepEqual(logs.filter((line) => line.startsWith("listening as")), [`listening as ${testPersona().username}`]);
  const persona = events.find((event) => event.kind === "persona");
  assert.equal(persona?.kind === "persona" ? persona.stance : undefined, "");
});

test("a character with a stance: the journal and the start line carry it", async (t) => {
  const logs: string[] = [];
  const runtime = new FakeRuntime();
  const { events } = journaledAgent(t, runtime, { stance: "rival" }, { log: (line: string) => logs.push(line) });
  await until(() => logs.some((line) => line.startsWith("listening as")));
  assert.deepEqual(logs.filter((line) => line.startsWith("listening as")), [`listening as ${testPersona().username} (rival)`]);
  const persona = events.find((event) => event.kind === "persona");
  assert.equal(persona?.kind === "persona" ? persona.stance : undefined, "rival");
});

test("every packaged persona file carries neither voice nor stance and parses with both undefined", async () => {
  const files = readdirSync(PACKAGED).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 15);
  for (const file of files) {
    const raw = JSON.parse(readFileSync(`${PACKAGED}${file}`, "utf8")) as Record<string, unknown>;
    assert.ok(!("voice" in raw), `${file} still has voice`);
    assert.ok(!("stance" in raw), `${file} still has stance`);
    assert.ok(!("authority" in raw), `${file} still has authority`);
    const persona = await loadPersona(`${PACKAGED}${file}`);
    assert.equal(persona.voice, undefined, file);
    assert.equal(persona.stance, undefined, file);
  }
});
