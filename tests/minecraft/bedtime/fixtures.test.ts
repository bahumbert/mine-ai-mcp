// The exclusive bedtime suite is explicitly submitted outside the shared scenario census.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { loadScenario } from "mine-labs";
// check-reads: tests/minecraft/bedtime/scenarios/carried-bed.yaml, tests/minecraft/bedtime/scenarios/shelter-to-bed.yaml

test("both bedtime scenes are exclusive and use the real-Agent driver", async () => {
  const directory = "tests/minecraft/bedtime/scenarios";
  const files = (await readdir(directory)).filter(name => name.endsWith(".yaml")).sort();
  assert.deepEqual(files, ["carried-bed.yaml", "shelter-to-bed.yaml"]);
  const scenes = await Promise.all(files.map(file => loadScenario(`${directory}/${file}`)));
  const sources = await Promise.all(files.map(file => readFile(`${directory}/${file}`, "utf8")));
  assert.ok(sources.every(source => source.startsWith("template: ../../templates/flat-single-action.yaml\n")));
  assert.deepEqual(scenes.map(scene => scene.params.mode), ["carried", "shelter"]);
  assert.deepEqual(scenes.map(scene => scene.name), ["bedtime-carried-bed", "bedtime-shelter-to-bed"]);
  for (const [index, scene] of scenes.entries()) {
    assert.ok(scene.tags.includes("exclusive"));
    assert.deepEqual(scene.client.args, ["client-host.ts", "bedtime/driver.ts", "--without-runtime"]);
    assert.ok(scene.setup.includes(index === 0 ? "time set 12541" : "time set 12099"));
    assert.ok(scene.setup.includes("gamerule doDaylightCycle false"));
    assert.equal(scene.client.env?.MINE_AI_ARENA, undefined);
  }
});
