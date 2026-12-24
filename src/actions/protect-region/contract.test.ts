import assert from "node:assert/strict";
import test from "node:test";
import { parseProtectRegionRequest } from "./contract.js";

const homeAt = (extra: Record<string, unknown> = {}) => ({
  plot: { kind: "home", center: { x: 0, y: 64, z: 0 }, ...extra },
  label: "small home",
  reason: "My first house.",
});

test("a small home plot is parsed to its 9 x 9 box, and the plot carries small", () => {
  assert.deepEqual(parseProtectRegionRequest(homeAt({ small: true })), {
    min: { x: -4, y: 60, z: -4 },
    max: { x: 4, y: 74, z: 4 },
    owner: null,
    label: "small home",
    reason: "My first house.",
    plot: { kind: "home", centre: { x: 0, y: 64, z: 0 }, small: true },
  });
});

test("small is for a home only: a small farm or pen is refused, and small false is refused", () => {
  for (const kind of ["farm", "pen"]) {
    assert.throws(() => parseProtectRegionRequest(homeAt({ kind, small: true })), /takes kind home only/, kind);
  }
  assert.throws(() => parseProtectRegionRequest(homeAt({ small: false })), /small/);
});
