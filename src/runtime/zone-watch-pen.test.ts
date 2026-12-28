/**
 * Village run Z5, through the bot's own store: the pen beside a free house is stored by the zone watch, its animals are
 * no quarry, its fence is not dug, and a hunt already under way takes the row before its next blow.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { huntMob, type HuntMobDependencies } from "../actions/hunt-mob/hunt-mob.js";
import { dependencies, huntOf, mob, outcome } from "../actions/hunt-mob/hunt-mob-fixtures.test.js";
import { zoneScene, type Zone } from "../test-support/zone-watch-scene.js";
import { Z5 } from "../test-support/zone-z5.js";

const COW = minecraftData("1.21.4").entitiesByName.cow!.id;
const AT = new Date("2026-12-28T00:47:35.000Z");
/** The run's two cows in the pen, and one that stands free, farther off. */
const PENNED = [new Vec3(258.5, 64, 402.5), new Vec3(257.5, 64, 402.5)].map((position, index) => ({ ...mob(7 + index, COW, "cow", 0), position }));
const FREE = { ...mob(9, COW, "cow", 0), position: new Vec3(225.5, 64, 420.5) };
const ROWS = ["newcomer box 241 395 seen", "Ayla pen 256 402 seen", "Ayla farm 252 367 seen", "Ayla farm 273 383 seen"];

/** The bot's sign memory as the run had it, one claim for each of the three houses. */
async function readSigns(zone: Zone): Promise<void> {
  for (const { dimension, owner, door, sign, min, max } of Z5.claims) {
    const reading = { dimension, position: sign, block: "oak_sign", front: [owner, "", "", ""], back: ["", "", "", ""] };
    zone.signs.record(reading, { owner, kind: "structure", pending: false, min, max, door: door! }, AT);
  }
  await zone.signs.settled();
}

const scene = (t: TestContext, cows = [...PENNED, FREE]) =>
  zoneScene(t, { cells: Z5.cells, feet: new Vec3(Z5.feet.x + 0.5, Z5.feet.y, Z5.feet.z + 0.5), entities: cows });

test("village run Z5: the pen is stored beside the free house and stays so, and its fence is not dug", async (t) => {
  const zone = await scene(t);
  await readSigns(zone);
  await zone.zones.passNow();
  const stored = zone.rows();
  for (const row of ROWS) assert.ok(stored.includes(row), `${row} in ${stored.join(", ")}`);
  await zone.zones.passNow();
  assert.deepEqual(zone.rows(), stored, "the next pass");
  assert.match(zone.refusal(Z5.DUG_FENCE) ?? "", /pen/u);
});

/** A hunt for beef on the scene's bot, its fights answered by `engageTarget`. */
function hunt(zone: Zone, engageTarget: HuntMobDependencies["engageTarget"]) {
  const { bot } = zone.harness;
  return huntMob(bot, huntOf("cow", "beef"), {}, { ...dependencies(bot, { count: 0 }, []), engageTarget });
}

test("after the pass, a hunt takes the free cow and leaves the penned ones", async (t) => {
  const zone = await scene(t);
  await readSigns(zone);
  await zone.zones.passNow();
  const engaged: number[] = [];
  await hunt(zone, async (target) => {
    engaged.push(target.id);
    return { outcome: outcome("target_lost", 1), deathPosition: null };
  });
  assert.deepEqual(engaged, [FREE.id]);
});

test("with only penned cows loaded, the hunt engages none and says they are in a protected area", async (t) => {
  const zone = await scene(t, PENNED);
  await readSigns(zone);
  await zone.zones.passNow();
  const result = await hunt(zone, async () => assert.fail("no penned cow is engaged"));
  assert.equal(result.status, "failed");
  assert.match(result.error, /\(2 more inside protected areas\)/u);
});

test("a hunt under way is told to stop at its next decision once the pass has stored the pen", async (t) => {
  const zone = await scene(t, PENNED);
  const asked: boolean[] = [];
  const result = await hunt(zone, async (_target, _context, stop) => {
    asked.push(stop!());
    await readSigns(zone);
    await zone.zones.passNow();
    asked.push(stop!());
    return { outcome: outcome("target_lost", 1), deathPosition: null };
  });
  assert.deepEqual(asked, [false, true]);
  assert.equal(result.status, "failed");
  assert.match(result.error, /\(2 more inside protected areas\)/u);
});
