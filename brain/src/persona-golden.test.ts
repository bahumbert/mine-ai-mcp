// Records the unchanged draw, caring weight and chat prompt for shipped personas.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { activityChances, DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { caringWeight } from "./caring.ts";
import { chatSystemPrompt } from "./llm-mind.ts";
import { loadPersona } from "./persona.ts";

const fixture = new URL("./fixtures/persona-chances.json", import.meta.url);
const catalogs = {
  private: new URL("../../.agent/personas/", import.meta.url),
  packaging: new URL("../../packaging/personas/", import.meta.url),
};

function loadCatalogPersona(name: string, folder: URL) {
  return loadPersona(fileURLToPath(new URL(name, folder)));
}

test("catalog personas load from a path containing spaces", async () => {
  const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "persona catalog "));
  try {
    writeFileSync(join(folder, "ayla.json"), readFileSync(new URL("ayla.json", catalogs.packaging)));
    const persona = await loadCatalogPersona("ayla.json", pathToFileURL(`${folder}/`));
    assert.equal(persona.id, "ayla");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("shipped personas preserve their draw chances, caring weights and chat prompts", async () => {
  const actual: Record<string, unknown> = {};
  for (const [catalog, folder] of Object.entries(catalogs)) {
    if (catalog === "private" && !existsSync(folder)) continue;
    for (const name of readdirSync(folder).filter((entry) => entry.endsWith(".json")).sort()) {
      const persona = await loadCatalogPersona(name, folder);
      actual[`${catalog}/${name}`] = {
        chances: activityChances(DRAWABLE_ACTIVITIES, persona.preferences, persona.settings.feelingMultipliers, () => 0),
        caring: caringWeight(persona),
        chat: createHash("sha256").update(chatSystemPrompt(persona)).digest("hex"),
      };
    }
  }
  const expected = JSON.parse(readFileSync(fixture, "utf8")) as Record<string, unknown>;
  const expectedNames = Object.keys(expected).filter((name) => !name.startsWith("private/") || existsSync(catalogs.private));
  assert.deepEqual(Object.keys(actual).sort(), expectedNames.sort());
  for (const [name, values] of Object.entries(actual)) assert.deepEqual(values, expected[name], name);
  assert.ok(Object.keys(actual).length > 0);
});
