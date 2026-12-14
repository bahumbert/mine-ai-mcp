import assert from "node:assert/strict";
import test from "node:test";
import * as growth from "./growth.ts";
import type { KnownFarm } from "../memory.ts";
const { cropStage, describeStage, describeTend } = growth;

// Keys are `tend_crops` evidence: `<block> age <n>`, ` ripe` appended when ripe (src/actions/tend-crops/contract.ts).

test("stage averages the farm's crop without mixing crop-name prefixes", () => {
  for (const [crops, ripeAge, block, stage] of [
    [{ "wheat age 3": 6, "wheat age 7 ripe": 2 }, 7, "wheat", 4],
    [{ "beetroots age 1": 2, "beet age 7": 5 }, 3, "beetroots", 1],
  ] as const) assert.deepEqual(cropStage(crops, ripeAge, block), { stage, ripeAge });
});

test("no crop standing gives no stage", () => {
  assert.equal(cropStage({}, 7, "wheat"), null);
  assert.equal(cropStage({ "carrots age 1": 3 }, 7, "wheat"), null);
});

test("describeStage wording", () => {
  assert.equal(describeStage({ planted: 24, ripe: 0, empty: 0, stage: 3, ripeAge: 7 }), "at stage 3.0 of 7");
  assert.equal(
    describeStage({ planted: 24, ripe: 0, empty: 0, stage: 3, ripeAge: 7, dry: 2 }),
    "at stage 3.0 of 7, 2 dry farmland (grows slower; water within 4 blocks hydrates it)",
  );
  assert.equal(
    describeStage({ planted: 0, ripe: 0, empty: 5, dry: 5 }),
    "5 dry farmland (grows slower; water within 4 blocks hydrates it)",
  );
  assert.equal(describeStage({ planted: 24, ripe: 0, empty: 0, dry: 0 }), "");
  assert.equal(describeStage({ planted: 24, ripe: 0, empty: 0 }), "");
});

const growing: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0, stage: 2, ripeAge: 7 } };

test("the tend description shows the observed stage or just the tend time", () => {
  assert.equal(describeTend(growing, 30), "stage 2.0/7; tend 30 min ago");
  assert.equal(describeTend({ ...growing, state: { planted: 8, ripe: 0, empty: 0 } }, 30), "tend 30 min ago");
});
