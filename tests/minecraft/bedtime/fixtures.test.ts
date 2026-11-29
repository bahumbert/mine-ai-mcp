// The exclusive bedtime suite is explicitly submitted outside the shared scenario census.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { loadScenario } from "mine-labs";
// check-reads: tests/minecraft/bedtime/scenarios/carried-bed.yaml, tests/minecraft/bedtime/scenarios/shelter-to-bed.yaml, tests/minecraft/bedtime/scenarios/sealed-bed.yaml

test("the three bedtime scenes are exclusive; the two Agent scenes use the real-Agent driver, the sealed-bed scene the single-action driver", async () => {
  const directory = "tests/minecraft/bedtime/scenarios";
  const files = (await readdir(directory)).filter(name => name.endsWith(".yaml")).sort();
  assert.deepEqual(files, ["carried-bed.yaml", "sealed-bed.yaml", "shelter-to-bed.yaml"]);
  const scenes = await Promise.all(files.map(file => loadScenario(`${directory}/${file}`)));
  const sources = await Promise.all(files.map(file => readFile(`${directory}/${file}`, "utf8")));
  assert.ok(sources.every(source => source.startsWith("template: ../../templates/flat-single-action.yaml\n")));
  const sceneOf = (file: string) => {
    const index = files.indexOf(file);
    assert.notEqual(index, -1, file);
    return scenes[index];
  };
  const carried = sceneOf("carried-bed.yaml");
  const shelter = sceneOf("shelter-to-bed.yaml");
  assert.deepEqual([carried.params.mode, shelter.params.mode], ["carried", "shelter"]);
  assert.deepEqual([carried.name, shelter.name], ["bedtime-carried-bed", "bedtime-shelter-to-bed"]);
  for (const [scene, time] of [[carried, "time set 12541"], [shelter, "time set 12099"]] as const) {
    assert.ok(scene.tags.includes("exclusive"));
    assert.deepEqual(scene.client.args, ["client-host.ts", "bedtime/driver.ts", "--without-runtime"]);
    assert.ok(scene.setup.includes(time));
    assert.ok(scene.setup.includes("gamerule doDaylightCycle false"));
    assert.equal(scene.client.env?.MINE_AI_ARENA, undefined);
  }
  const sealed = sceneOf("sealed-bed.yaml");
  assert.equal(sealed.name, "bedtime-sealed-bed");
  assert.ok(sealed.tags.includes("exclusive"));
  assert.deepEqual(sealed.client.args, ["client-host.ts", "drivers/single-action.ts"]);
  assert.equal(sealed.client.env?.MINE_AI_ARENA, undefined);
});
