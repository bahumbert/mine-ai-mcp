// A farm step's `beside` that names the bot's own pen or home by its area ("#<n>", a label or a box) is read as that plot, as a
// pen step reads it; a farm plot named the same way stays refused (plan 2026-12-27-fix-building-places Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { findPlot } from "./places.ts";

const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const PEN: Position = { x: 0, y: 64, z: 14 };
const FARM: Position = { x: -17, y: 64, z: 0 };

/** A home on the origin with a pen north of it (and a farm to the west when `farm`): the bot stands at the origin. */
function land(options: { readonly farm?: boolean } = {}) {
  const runtime = new FakeRuntime();
  const seeded = runtime.seedLand({ home: ORIGIN, pens: [PEN], ...(options.farm === true && { farms: [FARM] }) });
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self" };
  return { context, seeded };
}

/** Takes the first spot the place offers. */
const first = async (spots: readonly Position[]) => ({ centre: spots[0]! });

for (const kind of ["pen", "home"] as const) {
  test(`a farm beside the bot's ${kind} named by its number is the farm beside the ${kind} named by its name, not refused as an unknown name`, async () => {
    const { context, seeded } = land();
    const plot = seeded.find((one) => one.kind === kind)!;
    const byName = await findPlot(context, "farm", { beside: kind }, first);
    assert.ok("centre" in byName, `a farm beside the ${kind} is made by its name`);
    assert.deepEqual(await findPlot(context, "farm", { beside: `#${plot.regionId}` }, first), byName);
  });
}

test("a farm named by the number of a farm plot of the bot's own stays refused as an unknown name", async () => {
  const { context, seeded } = land({ farm: true });
  const farm = seeded.find((plot) => plot.kind === "farm")!;
  const result = await findPlot(context, "farm", { beside: `#${farm.regionId}` }, first);
  assert.ok("refused" in result, "a farm plot is not a place a farm goes beside");
  assert.ok(result.refused.startsWith(`you have no "#${farm.regionId}" on this land`), result.refused);
});
