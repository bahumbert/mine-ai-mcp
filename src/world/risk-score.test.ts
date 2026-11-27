import test from "node:test";
import assert from "node:assert/strict";
import { BOLDNESS, boldnessLevel, inheritedCaveCaution, riskScore } from "./risk-score.js";

test("boldness levels retain their persona order", () => {
  assert.deepEqual(BOLDNESS, ["cautious", "steady", "bold"]);
  assert.deepEqual(BOLDNESS.map(boldnessLevel), [1, 2, 3]);
});

test("risk and inherited cave caution share the rounded night score", () => {
  const rows = [
    [1, [0, 0, 0], [1, 1, 1]],
    [0.52, [0.48, 0.96, 1.44], [0.84, 0.68, 0.52]],
    [0, [1, 2, 3], [2 / 3, 1 / 3, 0]],
  ] as const;
  for (const [exposure, scores, cautions] of rows) {
    BOLDNESS.forEach((boldness, i) => {
      assert.equal(riskScore(boldness, exposure), scores[i]);
      assert.ok(Math.abs(inheritedCaveCaution(boldness, exposure) - cautions[i]!) < 1e-12);
    });
  }
  for (const boldness of BOLDNESS) {
    assert.equal(riskScore(boldness), 0);
    assert.equal(inheritedCaveCaution(boldness), 1);
  }
  assert.equal(riskScore("steady", 0.7526), 0.49);
  assert.equal(riskScore("steady", 0.7524), 0.5);
  assert.equal(riskScore("bold", 0.15), 2.55);
  assert.ok(Math.abs(inheritedCaveCaution("bold", 0.15) - 0.15) < 1e-12);
});
