// The refused takeoff's brake under a reflex's cancel, and what counts as a floor beside the takeoff cell.
import assert from "node:assert/strict";
import test from "node:test";
import { assertNothingLeft, brokenCancelRows, hurtingExecutor, shoveSidewaysAtTakeoff } from "../../test-support/hurting-executor.js";
import { movementStep } from "../../test-support/navigation.js";

const JUMP = { ...movementStep("jump", { x: 0, y: 63, z: 0 }, { x: 3, y: 63, z: 0 }), risk: { kind: "fall" as const, blocks: 6, damage: 3 } };
const ICE_RUN_UP = { "-1,62,0": "ice", "0,62,0": "ice" };

/** `cells` beside the takeoff cell (z 1 and 2), along the last two cells of the run-up, at height `y`. */
const beside = (name: string, y: number) => Object.fromEntries([1, 2].flatMap(z => [-1, 0].map(x => [`${x},${y},${z}`, name])));

/** A refused jump whose body, at `z`, is shoved sideways at `vz` as the step looks at it. */
async function shovedTakeoff(rate: number, cells: Record<string, string>, z: number, vz: number) {
  const f = hurtingExecutor(rate, cells);
  f.bot.entity.position.z = z;
  f.setLive({ health: 9 });
  await f.clock.advance(500);
  shoveSidewaysAtTakeoff(f, vz);
  return f;
}

test("a cancel of a moving brake is answered within 20 ticks (30 from a start on magma beside ice) and never leaves the body lower than letting it go", () => {
  const { broken, longest } = brokenCancelRows();
  assert.equal(broken.length, 0, `${broken.length} rows, longest ${longest}, first:\n${broken.slice(0, 15).join("\n")}`);
});

test("on ice with another floor beside it, a cancel at the first brake tick is answered within 20 ticks", async () => {
  for (const rate of [20, 10]) for (const side of ["stone", "stone_slab", "chest", "magma_block"]) for (const vz of [0.2, 0.3]) {
    const row = `${rate} tps, ${side}, shove ${vz}`;
    const f = await shovedTakeoff(rate, { ...ICE_RUN_UP, ...beside(side, 62) }, 0.5, vz);
    using _timers = f.clock.install();
    let ticks = 0, cancelled: number | undefined, ended = 0;
    const watch = () => {
      ticks++;
      if (cancelled === undefined && f.bot.getControlState("sneak")) { cancelled = ticks; f.control.abort("a reflex"); }
    };
    f.bot.on("physicsTick", watch);
    const result = await f.clock.settle(f.start([JUMP]).pending.then(outcome => { ended = ticks; return outcome; }), 30_000);
    f.bot.off("physicsTick", watch);
    assert.ok(cancelled !== undefined && ended - cancelled <= 20, `${row}: cancelled at ${cancelled}, ended ${ended}`);
    assert.equal(result.kind, "cancelled", row);
    await f.clock.advance(5_000);
    assert.ok(f.bot.entity.position.y >= 62.4, `${row}: y ${f.bot.entity.position.y}`);
    assertNothingLeft(f);
    f.world.close();
  }
});

test("a magma takeoff cell is a floor: a body shoved sideways on it is walked back", async () => {
  for (const rate of [20, 10]) for (const vz of [0.4, 0.5]) {
    const row = `${rate} tps, shove ${vz}`;
    const f = await shovedTakeoff(rate, { "0,62,0": "magma_block" }, 0.7, vz);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.start([JUMP]).pending, 30_000);
    assert.equal(result.kind, "failed", row);
    await f.clock.advance(3_000);
    assert.equal(f.bot.entity.position.y, 63, row);
    assertNothingLeft(f);
    f.world.close();
  }
});

test("a harmful block beside the takeoff cell is no floor: the shoved body is walked back", async () => {
  for (const rate of [20, 10]) for (const name of ["magma_block", "cactus", "campfire"]) for (const y of [61, 62]) {
    const row = `${rate} tps, ${name} at y ${y}`;
    const f = await shovedTakeoff(rate, beside(name, y), 0.7, 0.4);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.start([JUMP]).pending, 30_000);
    assert.equal(result.kind, "failed", row);
    await f.clock.advance(3_000);
    const { position } = f.bot.entity;
    assert.equal(position.y, 63, `${row}: z ${position.z}`);
    assert.ok(position.z < 1, `${row}: centre off the harmful block, z ${position.z}`);
    assertNothingLeft(f);
    f.world.close();
  }
});
