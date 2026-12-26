import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SIGN_SETTINGS } from "../../../src/runtime/sign-watch.ts";
import { chooseSite, planTemplate } from "./plan.ts";
import { housesOf, TEMPLATES } from "./templates.ts";

const site = chooseSite({ x: 0, y: 64, z: 0 }, null);

test("an open claim around a house's sign covers every built cell of the house", () => {
  const radius = DEFAULT_SIGN_SETTINGS.claim.radius;
  for (const template of housesOf(TEMPLATES)) {
    const plan = planTemplate(template, site);
    const sign = plan.sign!.position;
    for (const cell of plan.cells.filter((cell) => cell.block !== "air")) {
      for (const axis of ["x", "y", "z"] as const) {
        assert.ok(Math.abs(cell[axis] - sign[axis]) <= radius, `${template.id}: ${axis} of ${cell.role} at ${JSON.stringify(cell)} is past the claim radius ${radius} from the sign`);
      }
    }
  }
});
