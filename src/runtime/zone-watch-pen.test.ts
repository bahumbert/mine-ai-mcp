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
import { doors, farmAt, p, tellPlot, zoneScene, type Zone } from "../test-support/zone-watch-scene.js";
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
  zoneScene(t, { cells: Z5.cells, feet: Z5.feet.offset(0.5, 0, 0.5), entities: cows });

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

/**
 * Plan 2026-12-27-collab-live-finds Task 9: Ayla's pen touches Ayla's home and lies under Bo's square, 30 blocks east.
 * Both homes are told by card; the farm and pen by the card too, or by the pass alone.
 */
const HOMES = [["Ayla", p(0, 64, 0)], ["Bo", p(30, 64, 12)]] as const;
const AYLA_FARM = p(-17, 63, 0);
const AYLA_PEN = p(18, 64, 0);
const PEN_RING: Record<string, string> = {};
for (let x = 16; x <= 20; x++) {
  for (let z = -2; z <= 2; z++) if (x === 16 || x === 20 || Math.abs(z) === 2) PEN_RING[`${x},64,${z}`] = "oak_fence";
}
PEN_RING["18,64,-2"] = "oak_fence_gate";
const VILLAGE_CELLS = { ...doors(...HOMES.map(([, door]) => door)), ...farmAt(AYLA_FARM), ...PEN_RING };

/** One card of the village, homes first as the brain writes it. */
async function card(zone: Zone, fields: boolean): Promise<void> {
  for (const [owner, door] of HOMES) await tellPlot(zone.store, owner, "home", door);
  if (!fields) return;
  await tellPlot(zone.store, "Ayla", "farm", AYLA_FARM);
  await tellPlot(zone.store, "Ayla", "pen", AYLA_PEN);
}

test("a card and a pass in either order, a restart between them, end with the same rows", async (t) => {
  const EXPECTED = {
    "homes": ["Ayla farm -17 0 seen village", "Ayla home 0 0 village", "Ayla pen 18 0 seen village", "Bo home 30 12 village"],
    "homes, farm and pen": ["Ayla farm -17 0 village", "Ayla home 0 0 village", "Ayla pen 18 0 village", "Bo home 30 12 village"],
  };
  for (const [told, expected] of Object.entries(EXPECTED)) {
    for (const order of [["card", "pass"], ["pass", "card"]] as const) {
      let zone = await zoneScene(t, { cells: VILLAGE_CELLS });
      for (const [owner, door] of HOMES) await zone.sign(owner, door);
      for (const step of order) {
        await (step === "pass" ? zone.zones.passNow() : card(zone, told !== "homes"));
        zone = await zoneScene(t, { cells: VILLAGE_CELLS, data: zone.data });
      }
      await zone.zones.passNow();
      const rows = zone.rows().sort();
      assert.deepEqual(rows, expected, `${told}, ${order[0]} first`);
      await zone.zones.passNow();
      assert.deepEqual(zone.rows().sort(), rows, "the next pass");
    }
  }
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
