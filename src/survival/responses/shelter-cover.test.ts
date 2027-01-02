// The walls toward the shooters are built before the shaft is dug (plan 2026-12-28-fix-hide-danger-recover-a1 Task 3, D1).
// A skeleton with a bow sees the bot from a side: the two cells of that side are placed from the bot's own column, feet
// first, before the first dig, and the shaft and the lid follow as today. The log below is the order the server receives
// the placements and the dig starts, so "before the first dig" is read from it.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { itemOf } from "../../test-support/fake-bot/index.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { CombatItemUse } from "../weapons/item-use.js";
import { diedHideResult, noHideProgress } from "./hide.js";
import { FACES, knockedHide, knockedReflexes, leave, refusePlacements, type KnockedHide } from "./hide-knock-fixture.test.js";
import type { ShelterBuild, StepEnd, StepFailure } from "./shelter-build.js";
import { coverShooters } from "./shelter-cover.js";

/** Server ticks the navigate out of the covered pit may take: the bound of an open or capped shaft (`hide-cap-next-a3.test.ts`). */
const LEAVE_COVERED_TICKS = 76;
/** The cells of a side of the bot's column (feet at 0,64,0): its feet cell, then its head cell. */
const EAST_FEET = new Vec3(1, 64, 0);
const EAST_HEAD = new Vec3(1, 65, 0);
const EAST_SIDE = [EAST_FEET, EAST_HEAD];
const WEST_SIDE = [new Vec3(-1, 64, 0), new Vec3(-1, 65, 0)];
const SOUTH_SIDE = [new Vec3(0, 64, 1), new Vec3(0, 65, 1)];
const NORTH_SIDE = [new Vec3(0, 64, -1), new Vec3(0, 65, -1)];
/** Where a shooter stands: far east, far west, and east but nearer than the western one. */
const EAST = new Vec3(7.5, 64, 0.5);
const WEST = new Vec3(-6.5, 64, 0.5);
const NEAR_EAST = new Vec3(5.5, 64, 0.5);
const SKELETON = 7;
const SECOND = 8;

const label = (cell: Vec3) => `${cell.x},${cell.y},${cell.z}`;
const places = (cells: readonly Vec3[]) => cells.map((cell) => `place ${label(cell)}`);

/** Each placement (`place x,y,z`) and each dig start (`dig x,y,z`) in the order the server receives it. */
function logWork(f: KnockedHide): string[] {
  const log: string[] = [];
  f.server.onPacket("block_place", (data) => {
    const { location, direction } = data as { location: Vec3; direction: number };
    log.push(`place ${label(location.plus(FACES[direction]!))}`);
  });
  f.server.onPacket("block_dig", (data) => {
    const { location, status } = data as { location: Vec3; status: number };
    if (status === 0) log.push(`dig ${label(location)}`);
  });
  return log;
}

/** The work before the first dig: the cover placements, which the shaft's own placements never precede. */
function beforeFirstDig(log: readonly string[]): string[] {
  const first = log.findIndex((entry) => entry.startsWith("dig "));
  return first < 0 ? [...log] : log.slice(0, first);
}

/** A skeleton drawing its bow at the bot, from `at` (its feet position). */
function bowShooter(f: KnockedHide, id: number, at: Vec3) {
  const shooter = f.entities.spawn({ id, name: "skeleton", position: at.clone(), metadata: { 8: 1 }, headYaw: 0, yaw: 0 });
  shooter.setEquipment(0, itemOf(f.bot.registry, "bow"));
  return shooter;
}

function zombie(f: KnockedHide, id: number, at: Vec3) {
  return f.entities.spawn({ id, name: "zombie", kind: "Hostile mobs", position: at, metadata: {}, headYaw: 0, yaw: 0 });
}

const carried = (f: KnockedHide, name: string) =>
  f.bot.inventory.items().reduce((sum, item) => sum + (item.name === name ? item.count : 0), 0);

/** Run `then` once, `afterMs` of clock after a block update leaves a solid block in `cell`: the server's answer to a placement. */
function afterBlockAt(f: KnockedHide, cell: Vec3, then: () => void, afterMs = 0): void {
  const watch = (_old: unknown, now: { position: Vec3; boundingBox: string } | null) => {
    if (!now?.position.equals(cell) || now.boundingBox !== "block") return;
    f.bot.off("blockUpdate", watch);
    if (afterMs === 0) then();
    else f.clock.after(afterMs, then);
  };
  f.bot.on("blockUpdate", watch);
}

/**
 * The cover step alone over a build that has done nothing, with a budget of one side: `cover` runs it with the caller's
 * centring and stop steps, `clean` checks that it left nothing.
 */
async function coverStep(f: KnockedHide) {
  const build: ShelterBuild = { bot: f.bot, options: f.hideOptions(), itemUse: new CombatItemUse(f.bot, async () => {}),
    enclosed: false, constructionDeadline: Infinity, dug: 0, walled: 0, capped: false, ate: null, swings: 0, recovery: null,
    refusal: null, pass: 0, blockedCells: new Map() };
  // The body has ticked, so it stands on the ground as a hide's body does.
  await f.clock.advance(100);
  const clean = f.leavesNothing();
  const cover = (center: () => Promise<StepEnd | null>, stopped: () => StepEnd | null) =>
    f.clock.settle(coverShooters(build, new Vec3(0, 64, 0), 2, center, stopped), 10_000);
  return { build, clean, cover };
}

/** Let the knocked body land and the reflex work settle before the next hide. */
async function reflexesIdle(f: KnockedHide): Promise<void> {
  for (let waited = 0; waited < 200 && !(f.bot.entity.onGround && !f.footingRecovery.needed); waited++) await f.clock.advance(50);
  assert.equal(f.bot.entity.onGround && !f.footingRecovery.needed, true, "the body landed");
}

/** One arrangement and the cover it gets. */
interface CoverCase {
  readonly name: string;
  /** The cover placements expected before the first dig; `covered` in the result is their count. */
  readonly cover: readonly Vec3[];
  /** The hide walls in (a ring) instead of digging. */
  readonly ring?: boolean;
  /** Shaft cells dug: three when absent, none for a ring. */
  readonly dug?: number;
  /** Cobblestone carried beside the pickaxe; eight when absent. */
  readonly cobblestone?: number;
  readonly cells?: Record<string, string>;
  /** Skeletons, the nearest first; one to the east when absent. */
  readonly shooters?: readonly Vec3[];
  readonly zombie?: Vec3;
  readonly region?: ProtectedRegion;
  /** The hide may spend only dirt, and eight are carried beside the cobblestone. */
  readonly dirtOnly?: boolean;
}

const coverCases: readonly CoverCase[] = [
  { name: "no visible shooter: no cover", shooters: [], cover: [] },
  // The carried blocks: the lid keeps one, a side takes two, ten start a ring.
  { name: "two carried: no cover", cobblestone: 2, cover: [] },
  { name: "three carried: one side", cobblestone: 3, cover: EAST_SIDE },
  { name: "nine carried: the side is covered", cobblestone: 9, cover: EAST_SIDE },
  { name: "ten carried: the ring goes up, no cover", cobblestone: 10, ring: true, cover: [] },
  { name: "shooters east (nearer) and west, five carried: two sides, nearest first", cobblestone: 5,
    shooters: [NEAR_EAST, WEST], cover: [...EAST_SIDE, ...WEST_SIDE] },
  { name: "shooters east (nearer) and west, four carried: one side", cobblestone: 4, shooters: [NEAR_EAST, WEST], cover: EAST_SIDE },
  // The cells of the side and of the shaft.
  { name: "an east feet cell already stone: only the head cell, three carried do it", cobblestone: 3,
    cells: { [label(EAST_FEET)]: "stone" }, cover: [EAST_HEAD] },
  { name: "a slab in the east feet cell: the side is skipped", cells: { [label(EAST_FEET)]: "oak_slab" }, cover: [] },
  { name: "a carpet underfoot: no floor to centre on, no cover", cells: { "0,63,0": "white_carpet" }, cover: [], dug: 1 },
  { name: "one diggable shaft cell: no cover", cells: { "0,62,0": "bedrock" }, cover: [], dug: 1 },
  { name: "two diggable shaft cells: covered", cells: { "0,61,0": "bedrock" }, cover: EAST_SIDE, dug: 2 },
  { name: "an open pit side and three carried: its block is kept, no cover", cobblestone: 3, cells: { "-1,62,0": "air" }, cover: [] },
  { name: "an open pit side and four carried: covered", cobblestone: 4, cells: { "-1,62,0": "air" }, cover: EAST_SIDE },
  { name: "another owner's region on the third shaft cell: no cover", cover: [], dug: 2,
    region: protectedRegion({ regionId: 4, dimension: "overworld", owner: "Tom", label: "Tom's cellar", min: { x: -1, y: 58, z: -1 }, max: { x: 1, y: 61, z: 1 } }) },
  { name: "the nearer shooter's side has no floor: the farther one's side is built", cells: { "1,63,0": "air" },
    shooters: [NEAR_EAST, WEST], cover: WEST_SIDE },
  // The height the line from the shooter's eye crosses the side's face at: the two wall cells span it from 0 to 2.
  { name: "a shooter 4 higher at 4 blocks gets its side", shooters: [new Vec3(4.5, 68, 0.5)], cover: EAST_SIDE },
  { name: "a shooter 6 higher at 1.4 blocks gets none", shooters: [new Vec3(1.9, 70, 0.5)], cover: [] },
  { name: "a shooter 4 lower at 1.4 blocks gets none", shooters: [new Vec3(1.9, 60, 0.5)], cover: [] },
  { name: "a shooter 3 higher at 8 blocks gets its side", shooters: [new Vec3(8.5, 67, 0.5)], cover: EAST_SIDE },
  // At 5 blocks out the line's height is 0.9 + (eye - 64.9) / 10: 1.989 just under the head, 2.019 just over it.
  { name: "a shooter just under the head height at 5 blocks gets its side", shooters: [new Vec3(5.5, 74.1, 0.5)], cover: EAST_SIDE },
  { name: "a shooter just over the head height at 5 blocks gets none", shooters: [new Vec3(5.5, 74.4, 0.5)], cover: [] },
  // Both horizontal axes.
  { name: "a diagonal shooter at (5, 5.1): +z, then +x while it still sees the body", shooters: [new Vec3(5.5, 64, 5.6)],
    cover: [...SOUTH_SIDE, ...EAST_SIDE] },
  { name: "a shooter 6 up at 1.4 blocks with a stone +z side: neither side is built", shooters: [new Vec3(1.8, 70, 1.9)],
    cells: { "0,64,1": "stone", "0,65,1": "stone" }, cover: [] },
  { name: "a diagonal shooter behind a +z side of blocks outside the passed names: that side does not stand, no cover",
    shooters: [new Vec3(5.5, 64, 5.6)], cells: { "0,64,1": "stone", "0,65,1": "stone" }, dirtOnly: true, cover: [] },
  // The +z wall hides this shooter from the eye: the step's own reading of who is in view must still give it the +x side.
  { name: "a diagonal shooter at (4, 5): +z, then +x", shooters: [new Vec3(4.5, 64, 5.5)], cover: [...SOUTH_SIDE, ...EAST_SIDE] },
  // Melee contact. A zombie's box starts 0.3 short of its middle, so contact ends 3.8 east of the bot's cell corner.
  { name: "a zombie just inside melee contact: no cover", zombie: new Vec3(3.75, 64, 0.5), cover: [] },
  { name: "a zombie just outside melee contact: covered", zombie: new Vec3(3.85, 64, 0.5), cover: EAST_SIDE },
  // A hide limited to some block names.
  { name: "passed block names: only those are spent", dirtOnly: true, cover: EAST_SIDE },
  { name: "a wall block outside the passed names does not count: the side is skipped", dirtOnly: true,
    cells: { [label(EAST_FEET)]: "stone" }, cover: [] },
];

for (const rate of [20, 10]) {
  for (const row of coverCases) {
    test(`${row.name}, at ${rate} tps`, async () => {
      const cobblestone = row.cobblestone ?? 8;
      await using f = knockedHide({ carried: { cobblestone, iron_pickaxe: 1, ...(row.dirtOnly && { dirt: 8 }) }, cells: row.cells, rate });
      if (row.region) setProtectedRegionsProvider(f.bot, () => [row.region!]);
      for (const [index, at] of (row.shooters ?? [EAST]).entries()) bowShooter(f, index === 0 ? SKELETON : SECOND, at);
      if (row.zombie) zombie(f, SECOND, row.zombie);
      const clean = f.leavesNothing();
      const log = logWork(f);
      const result = await f.run(row.dirtOnly ? { blockNames: ["dirt"] } : {});
      // A ring digs nothing, so its own placements would read as cover: only the count tells them apart.
      if (!row.ring) assert.deepEqual(beforeFirstDig(log), places(row.cover), log.join(" | "));
      else assert.ok(result.walled > 0, "the ring went up");
      assert.equal(result.dug, row.dug ?? (row.ring ? 0 : 3), log.join(" | "));
      assert.equal(result.covered, row.cover.length || undefined, log.join(" | "));
      if (row.dirtOnly) assert.equal(carried(f, "cobblestone"), cobblestone, "only the passed blocks are spent");
      await clean();
    });
  }

  test(`a skeleton to the east at 7: the east side is built feet first, then the shaft is dug and capped, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    const result = await f.run();
    assert.deepEqual(beforeFirstDig(log), places(EAST_SIDE), log.join(" | "));
    assert.equal(result.covered, 2, "two cover blocks");
    assert.equal(result.dug, 3, "the shaft is dug");
    assert.equal(result.capped, true, "the shaft is capped");
    assert.equal(result.swings, 0, "no swing from the cover step");
    await clean();
  });

  test(`a refused east cell ends the cover: the shaft is dug and the first refusal is not the cover's, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    const clean = f.leavesNothing();
    const seen = refusePlacements(f, EAST_FEET, 1);
    bowShooter(f, SKELETON, EAST);
    const log = logWork(f);
    const result = await f.run();
    assert.equal(seen.refused, 1, "the east feet cell was refused once");
    assert.deepEqual(beforeFirstDig(log), places([EAST_FEET]), log.join(" | "));
    assert.equal(result.dug, 3, "the shaft is dug");
    assert.equal(result.firstPlacementRefusal, undefined, "the cover's refusal is not the hide's first refusal");
    await clean();
  });

  test(`a hazard that starts after the east feet cell: no head cell and no dig, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    let placed = 0;
    f.server.onPacket("block_place", () => { placed += 1; });
    const result = await f.run({ unsafe: () => (placed >= 1 ? "lava" : null) });
    assert.equal(result.error, "lava", "the hazard is the hide's end");
    assert.deepEqual(log, places([EAST_FEET]), log.join(" | "));
    await clean();
  });

  // The hide's own swings at the start of a later pass kill the mob; until then neither the cover nor a later pass places.
  test(`a mob that enters the shelter's cells after the feet block: no head block while it lives, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    const besideMob: string[] = [];
    f.server.onPacket("block_place", () => { if (f.bot.entities[SECOND]) besideMob.push(log.at(-1)!); });
    afterBlockAt(f, EAST_FEET, () => zombie(f, SECOND, new Vec3(-0.5, 64, 0.5)), 25);
    const result = await f.run();
    assert.ok(result.swings > 0, "the mob was fought");
    assert.deepEqual(besideMob, [], log.join(" | "));
    await clean();
  });

  test(`a shooter that moved north between the sides: the second side is north, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    const shooter = bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    afterBlockAt(f, EAST_HEAD, () => { shooter.position.set(0.5, 64, -6.5); });
    await f.run();
    assert.deepEqual(beforeFirstDig(log), places([...EAST_SIDE, ...NORTH_SIDE]), log.join(" | "));
    await clean();
  });

  test(`placing turned off after the first side: no second side, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    bowShooter(f, SECOND, WEST);
    const policy = structuredClone(f.context.policy);
    const clean = f.leavesNothing();
    const log = logWork(f);
    afterBlockAt(f, EAST_HEAD, () => { (policy.terrain as { place: boolean }).place = false; });
    const result = await f.run({ threatContext: { ...f.context, policy } });
    assert.equal(result.covered, 2);
    assert.deepEqual(log.filter((entry) => entry.startsWith("place ")), places(EAST_SIDE), log.join(" | "));
    await clean();
  });

  test(`a deadline that passes during the feet block: the hide ends with the head cell open, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    // The first placement is answered 50 ms of clock after it is sent, the head's is sent 100 ms after the start.
    const result = await f.run({ maximumMs: 40 });
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /not finished within/);
    assert.equal(result.covered, 1);
    assert.deepEqual(log, places([EAST_FEET]), log.join(" | "));
    await clean();
  });

  for (const end of ["a cancel", "a death"] as const) {
    test(`${end} between the two cells: no head block, at ${rate} tps`, async () => {
      await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
      bowShooter(f, SKELETON, EAST);
      const controller = new AbortController();
      const progress = noHideProgress();
      const clean = f.leavesNothing();
      const log = logWork(f);
      // 25 ms after the feet block stands, before the head block is sent.
      afterBlockAt(f, EAST_FEET, () => {
        if (end === "a death") f.bot.health = 0;
        controller.abort(end);
      }, 25);
      await assert.rejects(f.run({ signal: controller.signal, progress }));
      assert.deepEqual(log, places([EAST_FEET]), log.join(" | "));
      assert.equal(diedHideResult(progress, 0, 0).covered, 1, "the receipt of a fatal hide keeps the cover");
      await clean();
    });
  }

  test(`the server stops during the feet block: the hide ends at the placement's stall bound and places no more, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    f.server.onPacket("block_place", () => { f.server.stop(); });
    const age = f.server.gameTime;
    const started = f.clock.now();
    const result = await f.run({ maximumMs: 10_000 });
    const elapsed = f.clock.now() - started;
    assert.equal(result.kind, "failed");
    // Measured 25,050 ms at both rates: the 5 s block-update wait, then the 20 s bound of a stopped world age (`placeBlock`).
    assert.ok(elapsed >= 25_000 && elapsed <= 27_000, `ended after ${elapsed} ms`);
    assert.equal(f.server.gameTime, age, "the world age stood still");
    assert.deepEqual(log, places([EAST_FEET]), log.join(" | "));
    await clean();
  });

  test(`cover, one cell dug, the second blocked: no lid and the pit is reported open, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    afterBlockAt(f, EAST_HEAD, () => { f.world.setCell(new Vec3(0, 62, 0), "bedrock"); });
    const result = await f.run();
    assert.equal(result.dug, 1);
    assert.equal(result.covered, 2);
    assert.equal(result.capped, false, "no lid over a one-cell shaft");
    assert.match(result.error ?? "", /still open/);
    assert.equal(log.filter((entry) => entry.startsWith("place ")).length, 2, log.join(" | "));
    await clean();
  });

  // A shaft the ground stops after the cover, in a cell already walled west, north and south with the eave over each:
  // only the cap is left, and something in its cell keeps it open.
  for (const cap of ["a bat in the cap cell", "stone over the head"] as const) {
    test(`cover in a walled alcove with no shaft and ${cap}, at ${rate} tps`, async () => {
      const cells: Record<string, string> = { "1,66,0": "stone" };
      for (const [x, z] of [[-1, 0], [0, -1], [0, 1]] as const) for (const y of [64, 65, 66]) cells[`${x},${y},${z}`] = "stone";
      if (cap === "stone over the head") cells["0,66,0"] = "stone";
      await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, cells, rate });
      bowShooter(f, SKELETON, EAST);
      if (cap === "a bat in the cap cell")
        f.entities.spawn({ id: SECOND, name: "bat", kind: "Passive mobs", position: new Vec3(0.5, 66, 0.5), metadata: {}, headYaw: 0, yaw: 0 });
      const clean = f.leavesNothing();
      afterBlockAt(f, EAST_HEAD, () => { f.world.setCell(new Vec3(0, 63, 0), "bedrock"); });
      const result = await f.run();
      assert.equal(result.covered, 2);
      assert.equal(result.dug, 0);
      if (cap === "stone over the head") assert.equal(result.kind, "recovered", result.error ?? "");
      else assert.equal(result.error,
        "Nothing below the bot could be dug and no block beyond the cover toward the shooters could be placed around it: move to another spot or evade");
      await clean();
    });
  }

  // Ten blocks start a ring. A later pass has fewer, and its walls or its cap keep it a ring: no cover is added to it.
  test(`a ring that lost a block of ten and was nudged off centre gets no cover, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 10, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    afterBlockAt(f, EAST_FEET, () => { f.bot.entity.position.x = 0.8; }, 25);
    const result = await f.run();
    assert.equal(result.covered, undefined);
    await clean();
  });

  test(`a ring that only holds its cap and was nudged off centre gets no cover, at ${rate} tps`, async () => {
    const cells = { [label(EAST_FEET)]: "stone", [label(EAST_HEAD)]: "stone", "1,66,0": "stone" };
    await using f = knockedHide({ carried: { cobblestone: 10, iron_pickaxe: 1 }, cells, rate });
    bowShooter(f, SKELETON, WEST);
    const clean = f.leavesNothing();
    const log = logWork(f);
    afterBlockAt(f, new Vec3(0, 66, 0), () => { f.bot.entity.position.x = 0.8; }, 25);
    const result = await f.run({ firstWallDirection: new Vec3(1, 0, 0) });
    assert.equal(log[0], "place 0,66,0", log.join(" | "));
    assert.equal(result.covered, undefined, log.join(" | "));
    await clean();
  });

  test(`a knock during the head block: the hide is cancelled, the next hide places no cover again and digs a shaft, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, health: 6, food: 4, slots: { 45: { name: "shield" } }, rate });
    bowShooter(f, SKELETON, EAST);
    const log = logWork(f);
    {
      await using reflexes = await knockedReflexes(f);
      let placements = 0;
      const release = f.server.onPacket("block_place", () => { if (++placements === 2) f.clock.after(1, f.knock); });
      await reflexes.until(() => reflexes.outcomes().length > 0, "the hide must settle");
      release();
      assert.equal(reflexes.footingTakeovers(), 1, "the footing reflex takes the knock of an unclaimed placement");
      assert.equal(reflexes.outcomes()[0]!.outcome, "cancelled", JSON.stringify(reflexes.outcomes()));
    }
    await reflexesIdle(f);
    assert.deepEqual(EAST_SIDE.map((cell) => f.bot.blockAt(cell)?.name), ["cobblestone", "cobblestone"], "the cover stands");
    assert.equal(label(f.bot.entity.position.floored()), "0,64,0", "the body kept its column");
    const clean = f.leavesNothing();
    const before = log.length;
    // The hurt hide is over with the mob still there: the next one is admitted as cover (`permitsProtectiveHide`).
    const result = await f.run({ reason: "cover" });
    const next = log.slice(before);
    assert.equal(next.some((entry) => places(EAST_SIDE).includes(entry)), false, next.join(" | "));
    assert.equal(result.covered, undefined);
    assert.equal(result.dug, 3, "a shaft, not a ring");
    await clean();
  });

  // The cover step alone, with its own centring and stop steps: a threat at hand before the centring means no steering, one
  // that arrives while the body steers means no block, and the construction's stop between two cells ends the step with it.
  const directCases = [
    ["mob before", "a melee mob in contact before the centring: no steering, no block"],
    ["mob during", "a melee mob that comes into contact during the centring: no block"],
    ["shooter inside", "a shooter inside the shelter's cells: no steering, no block"],
    ["stop", "the construction stops after the feet block: the step ends with that stop"],
  ] as const;
  for (const [when, name] of directCases) {
    test(`${name}, at ${rate} tps`, async () => {
      await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
      bowShooter(f, SKELETON, EAST);
      const log = logWork(f);
      let steered = 0;
      const arrive = () => zombie(f, SECOND, new Vec3(2.5, 64, 0.5));
      if (when === "mob before") arrive();
      if (when === "shooter inside") bowShooter(f, SECOND, new Vec3(-0.5, 64, 0.5));
      const hazard: StepFailure = { kind: "failed", error: "lava" };
      const { build, clean, cover } = await coverStep(f);
      const end = await cover(async () => {
        steered += 1;
        if (when === "mob during") arrive();
        return null;
      }, () => when === "stop" && build.covered ? hazard : null);
      assert.equal(end, when === "stop" ? hazard : null);
      assert.equal(steered, when === "mob before" || when === "shooter inside" ? 0 : 1);
      assert.deepEqual(log, when === "stop" ? places([EAST_FEET]) : [], log.join(" | "));
      await clean();
    });
  }

  // The fake sends the block before it takes the item: putting the count back leaves a placement whose consumption was
  // never seen (`placeBlock`), with the block standing.
  test(`a head block that stands though its consumption was not seen: counted, its refusal not the hide's, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    let before = 0;
    f.server.onPacket("block_place", () => { before = carried(f, "cobblestone"); });
    afterBlockAt(f, EAST_HEAD, () => queueMicrotask(() =>
      setCarriedCount(f.inventory, f.bot.registry, f.bot.registry.itemsByName.cobblestone!.id, before)));
    const { build, clean, cover } = await coverStep(f);
    assert.equal(await cover(async () => null, () => null), null);
    assert.equal(build.covered, 2, "both cells stand");
    assert.equal(build.walled, 2);
    assert.equal(build.refusal, null);
    assert.equal(build.firstPlacementRefusal, undefined);
    await clean();
  });

  // The next action from the covered pit: the navigate out, the same bound the capped shaft has (`hide-cap-next-a3.test.ts`).
  test(`a navigate out of the covered and capped pit completes within ${LEAVE_COVERED_TICKS} server ticks, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 8, iron_pickaxe: 1 }, rate });
    bowShooter(f, SKELETON, EAST);
    const clean = f.leavesNothing();
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_COVERED_TICKS, `left the covered pit in ${ticks} server ticks`);
    await clean();
  });
}
