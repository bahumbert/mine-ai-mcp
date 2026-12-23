// A scene that checks a rate written in `params.rate` must pin it in `setup`, or `--tick-rate` changes the rate it checks.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadScenario } from "mine-labs";
import { yamlFilesUnder } from "../arena/all-scenarios.ts";
import { settingsOf } from "../arena/settings.ts";
import { withTickRate } from "./tick-rate-variant.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FOLDERS = ["scenarios", "held", "contract", "bedtime"];

test("every exclusive scene that checks a params rate pins it in setup, so --tick-rate keeps it", async () => {
  const files = FOLDERS.flatMap((folder) => yamlFilesUnder(path.join(ROOT, folder))).sort();
  let pinned = 0;
  for (const file of files) {
    const scenario = await loadScenario(file);
    const rate = scenario.params.rate;
    if (!scenario.tags.includes("exclusive") || typeof rate !== "number") continue;
    pinned += 1;
    assert.deepEqual(withTickRate(scenario, 10), { scenario, changed: false, reason: "sets its own tick rate" }, file);
    assert.equal(settingsOf(scenario, {}).settings.tickRate, rate, file);
  }
  assert.ok(pinned >= 7, `only ${pinned} exclusive scenes check a params rate; the census must find at least 7`);
});
