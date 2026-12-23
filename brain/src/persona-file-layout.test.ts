// The flat layout of a persona file: sociability, temperament, trusted and lightBlock at the top level, their old nested places still parsing (plan 2026-12-22-persona-third-cut Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPersona, personaSchema } from "./persona.ts";

const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };

// `trusted` is gone (2026-12-22): a name in it is also in `authority`, and the parsed persona sets no trusted key.
const flat = { ...base, authority: ["Mia"], sociability: 0.6, temperament: { firstImpression: -30 }, trusted: ["Mia"], lightBlock: "torch" };
const nested = {
  ...base,
  authority: ["Mia"],
  settings: {
    conversation: { sociability: 0.6 },
    relations: { temperament: { firstImpression: -30 } },
    safety: { trusted: ["Mia"] },
    light: { block: "torch" },
  },
};

test("flat values reach the places the nested form reaches, with or without empty nested containers beside them", () => {
  const emptyContainers = { settings: { conversation: {}, relations: {}, safety: {}, light: {} } };
  for (const file of [flat, { ...flat, ...emptyContainers }]) {
    const parsed = personaSchema.parse(file);
    assert.equal(parsed.settings.conversation.sociability, 0.6);
    assert.deepEqual(parsed.settings.relations.temperament, { firstImpression: -30, sensitivity: 1, forgiveness: 5 });
    assert.equal(parsed.settings.safety.trusted, undefined, "the trusted list is dropped: its names are the authority");
    assert.deepEqual(parsed.settings.light, { block: "torch" });
    for (const key of ["sociability", "temperament", "trusted", "lightBlock"]) {
      assert.equal(key in parsed, false, `${key} is not a top-level key of the parsed persona`);
    }
  }
});

test("the nested file with the same values parses to the same persona as the flat one", () => {
  assert.deepEqual(personaSchema.parse(nested), personaSchema.parse(flat));
});

test("a value given at both places is refused with one issue at the old path, the old place named", () => {
  const cases: Array<[Record<string, unknown>, string[], string]> = [
    [
      { sociability: 0.6, settings: { conversation: { sociability: 0.6 } } },
      ["settings", "conversation", "sociability"],
      "sociability is set twice: delete settings.conversation.sociability",
    ],
    [
      { temperament: { firstImpression: -30 }, settings: { relations: { temperament: { firstImpression: 10 } } } },
      ["settings", "relations", "temperament"],
      "temperament is set twice: delete settings.relations.temperament",
    ],
    [
      { trusted: ["Mia"], settings: { safety: { trusted: ["Mia"] } } },
      ["settings", "safety", "trusted"],
      "trusted is set twice: delete settings.safety.trusted",
    ],
  ];
  for (const [extra, path, message] of cases) {
    const parsed = personaSchema.safeParse({ ...base, ...extra });
    assert.equal(parsed.success, false, `${message}: refused`);
    assert.equal(parsed.error?.issues.length, 1, `${message}: one issue`);
    assert.deepEqual(parsed.error?.issues[0]?.path, path, `${message}: at the old path`);
    assert.equal(parsed.error?.issues[0]?.message, message);
  }
});

test("a value given at both places is refused through loadPersona: lightBlock", async () => {
  const folder = await mkdtemp(join(tmpdir(), "persona-layout-"));
  try {
    const path = join(folder, "xena.json");
    await writeFile(path, JSON.stringify({ ...base, lightBlock: "torch", settings: { light: { block: "torch" } } }));
    await assert.rejects(loadPersona(path), (error: Error) => {
      assert.match(error.message, /\[PERSONA_INVALID\]/u);
      assert.match(error.message, /lightBlock is set twice: delete settings\.light\.block/u);
      return true;
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the bounds hold at the top level", () => {
  const refused: Array<[Record<string, unknown>, string]> = [
    [{ sociability: 1.5 }, "sociability"],
    [{ sociability: -0.1 }, "sociability"],
    [{ temperament: { sensitivity: 4 } }, "temperament"],
    [{ temperament: { sensitivity: 0.1 } }, "temperament"],
    [{ temperament: { mood: 1 } }, "temperament"],
    [{ lightBlock: "" }, "lightBlock"],
    [{ lightBlock: "lantern" }, "lightBlock"],
    [{ trusted: Array.from({ length: 17 }, (_, index) => `Name${index % 10}`) }, "trusted"],
    [{ temperament: { firstImpression: 101 } }, "temperament"],
    [{ temperament: { firstImpression: -101 } }, "temperament"],
    [{ temperament: { forgiveness: 51 } }, "temperament"],
    [{ temperament: { forgiveness: -1 } }, "temperament"],
  ];
  for (const [extra, key] of refused) {
    const parsed = personaSchema.safeParse({ ...base, ...extra });
    assert.equal(parsed.success, false, `${JSON.stringify(extra)} is refused`);
    assert.equal(parsed.error?.issues[0]?.path[0], key, `${JSON.stringify(extra)} fails at its top-level key ${key}`);
  }
});

test("the bounds include their edges at the top level", () => {
  for (const sociability of [0, 1]) {
    assert.equal(personaSchema.safeParse({ ...base, sociability }).success, true, `sociability ${sociability} parses`);
  }
  const sixteen = Array.from({ length: 16 }, (_, index) => `Name${index % 10}`);
  assert.equal(personaSchema.safeParse({ ...base, authority: sixteen, trusted: sixteen }).success, true, "16 trusted names (all in authority) parse");
  const seventeen = Array.from({ length: 17 }, (_, index) => `Name${index % 10}`);
  assert.equal(personaSchema.safeParse({ ...base, trusted: seventeen }).error?.issues[0]?.code, "too_big", "17 trusted names fail the bound first, not the custom refusal");
  for (const firstImpression of [-100, 100]) {
    const edges = { firstImpression, sensitivity: 0.2, forgiveness: 50 };
    assert.equal(personaSchema.safeParse({ ...base, temperament: edges }).success, true, `temperament edges parse at firstImpression ${firstImpression}`);
  }
});

test("a flat value and an old value of another key mix", () => {
  const parsed = personaSchema.parse({ ...base, sociability: 0.9, settings: { relations: { temperament: { firstImpression: 10 } } } });
  assert.equal(parsed.settings.conversation.sociability, 0.9);
  assert.equal(parsed.settings.relations.temperament.firstImpression, 10);
});
