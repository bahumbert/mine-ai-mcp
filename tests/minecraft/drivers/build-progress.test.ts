/** What `drivers/build-progress.ts` reports to the trial's stall rule: a build's new blocks, and nothing else. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { houseBox } from "#brain/building/house-site.ts";
import { planTemplate } from "#brain/building/plan.ts";
import { templateFor } from "#brain/building/templates.ts";
import { BUILD_REACH } from "#src/navigation/processes/building/build-process.ts";
import { createFakeBot, listenersAddedSince } from "#src/test-support/fake-bot/index.ts";
import { reportBuildProgress } from "./build-progress.ts";

/** A medieval-small house (door at y 0, so reach below it stays in the world), a bot beside it, and the progress reported of its blocks. */
function watchedBuild() {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 0, z: 6 }, facing: "north" });
  const { bot, world } = createFakeBot({ position: { x: 0.5, y: 0, z: 0.5 } });
  const added = listenersAddedSince(bot);
  const reports: string[] = [];
  const stop = reportBuildProgress(bot, plan, (reason) => reports.push(reason));
  const [at, beside] = plan.cells.filter((one) => one.y === 0 && one.role !== "air" && !one.block.endsWith("_door")).map((one) => new Vec3(one.x, one.y, one.z));
  return { plan, world, added, reports, stop, at: at!, beside: beside! };
}

test("each house cell that takes a new block is reported, one for one, and again when it is dug", () => {
  const { world, reports, stop, at, beside } = watchedBuild();
  world.setCell(at, "dirt");
  assert.equal(reports.length, 1, "a block placed in the house");
  world.setCell(beside, "dirt");
  assert.equal(reports.length, 2, "the same block in another cell");
  world.setCell(at, "air");
  assert.equal(reports.length, 3, "a block dug from it");
  stop();
});

test("a new block within the build's reach of the house is reported and one a block further is not, on all six sides", () => {
  const { plan, world, reports, stop } = watchedBuild();
  const { min, max } = houseBox(plan.batches.flat());
  for (const axis of ["x", "y", "z"] as const) {
    for (const [edge, outward] of [[min[axis] - BUILD_REACH, -1], [max[axis] + BUILD_REACH, 1]] as const) {
      const within = new Vec3(min.x, min.y, min.z);
      within[axis] = edge;
      const beyond = within.clone();
      beyond[axis] = edge + outward;
      const before = reports.length;
      world.setCell(within, "cobblestone");
      assert.equal(reports.length, before + 1, `${axis} ${edge}`);
      world.setCell(beyond, "cobblestone");
      assert.equal(world.blockAt(beyond)?.name, "cobblestone", "the block is there to be heard");
      assert.equal(reports.length, before + 1, `${axis} ${edge + outward}`);
    }
  }
  stop();
});

test("nothing is reported for a block sent again, the same block laid again or a change after the stop, which leaves no listener", () => {
  const { world, added, reports, stop, at } = watchedBuild();
  world.resend(at.offset(0, -1, 0));
  assert.deepEqual(reports, [], "the ground under the house, sent again as it was, is the same block");
  world.setCell(at, { name: "oak_door", properties: { open: false } });
  world.setCell(at, "air");
  const placed = reports.length;
  world.setCell(at, { name: "oak_door", properties: { open: false } });
  world.setCell(at, "air");
  world.setCell(at, "air");
  assert.equal(reports.length, placed, "a cell dug and laid again and again is no progress, so such a build still ends");
  stop();
  world.setCell(at, "cobblestone");
  assert.equal(reports.length, placed, "after the stop");
  assert.equal(added("blockUpdate"), 0);
});
