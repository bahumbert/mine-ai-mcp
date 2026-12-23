/**
 * The receipt of a bring says who walked in without being a follower (`joined`) and who of the kind stands outside the pen (`others`), plan
 * 2026-12-21-ranching-r3-fixes-a3 Task a3-3. The count of followers inside keeps its meaning (`inside`). `joined` and `others` are read against the animals
 * noted inside the pen's fence line just before the first gate opens: a stop before that point reads neither. The fake's walk is the real physics engine
 * (`penYard`), so an animal moved into the box while the call walks is an animal that walked in, as the game shows it to the bot.
 */
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { COW_A, RATES, TO, cow, cowAt, lead } from "./lead-fixtures.test.js";
import { formatLeadAnimalsResult } from "./lead-animals.js";
import { penRequest, penYard } from "./lead-pen-fixtures.test.js";
import { leadIntoPen } from "./lead-pen.js";

const COW_OUTSIDE = 30;
const COW_PROTECTED = 31;
const COW_INSIDE = 32;
const COW_B_OUTSIDE = 33;
const CHICKEN_TYPE = minecraftData("1.21.4").entitiesByName.chicken!.id;

/** A cow `id` moves to the cell's centre at the box's height: an animal that walks into the box while the call walks. */
const moveCow = (f: ReturnType<typeof lead>, id: number, x: number, z: number) => cow(f, id).position.set(x, 64, z);

/** Steps the call until its phase is `phase` (the checkpoint of the walk the test reads): the call is still running there. */
async function untilPhase(f: ReturnType<typeof lead>, phase: string): Promise<void> {
  for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== phase; step += 1) await f.advance(1);
  assert.equal(f.progress()?.checkpoint.phase, phase);
}

/** A protected region on the pasture beside the pen (cells x -12..-8): a cow there is protected (not in others, not a follower). */
const protectPasture = (f: ReturnType<typeof lead>) => setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -12, y: 60, z: -2 }, max: { x: -8, y: 70, z: 2 }, owner: "me", label: "pen" }]);

/** A protected region over the pen itself (the fence cells included): the live case, where every animal inside the pen is protected by it. */
const protectPen = (f: ReturnType<typeof lead>) => setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 2, dimension: f.harness.bot.game.dimension, min: { x: -1, y: 63, z: 9 }, max: { x: 5, y: 66, z: 15 }, owner: "me", label: "pen" }]);

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`a cow that walks into the pen with the follower is joined: joined 1, not a follower, and the answer says it walked in ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5) } });
    protectPen(f);
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "waiting in the pen");
    moveCow(f, COW_OUTSIDE, 2.5, 12.5);
    const result = await pending;
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.joined, 1, "the pen's own protection does not stop a walk-in from counting");
    assert.equal(result.inside, 1, "the count of followers inside keeps its meaning");
    assert.equal(result.followed, 1);
    assert.equal(result.others, null, "the cow that walked in is no outside animal");
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow into the pen (0 lost), 1 more walked in; the gates read shut");
  });

  test(`an animal that walks into the fence line's wall cell is joined, not outside: the line is the box grown by half a cell ${rate}`, async () => {
    // Moved once the food is away: while it is held the fake's tempting walks the cow back into the box before the read.
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "settling before the walk out");
    moveCow(f, COW_OUTSIDE, 5.3, 12.5);
    const result = await pending;
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.joined, 1, "x 5.3 is inside the fence line (cell 5 is its wall)");
    assert.equal(result.others, null);
  });

  test(`a follower left outside the fence line once the food is away is no outside animal: followed 2, inside 1, not in others ${rate}`, async () => {
    // While the food is held the fake's tempting pulls a moved follower back in, so the move waits for the food to be put away.
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B_OUTSIDE]: cowAt(-1.5, 2.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "settling before the walk out");
    cow(f, COW_B_OUTSIDE).position.set(7.5, 64, 12.5);
    const result = await pending;
    assert.equal(result.followed, 2);
    assert.equal(result.inside, 1, "only the first follower came in");
    assert.equal(result.joined, 0);
    assert.equal(result.others, null, "a follower is never an outside animal of the kind");
  });

  test(`a cow of the kind outside that is no follower is in others by its cell; a protected one is not ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5), [COW_PROTECTED]: cowAt(-9.5, 0.5) } });
    protectPasture(f);
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.joined, 0);
    assert.deepEqual(result.others, [{ x: 20, y: 64, z: 0 }]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow into the pen (0 lost); the gates read shut");
  });

  // Review 2026-12-22-p4-level6-d s7 S3: a follower the lead dropped is the nearest one a second bring would take.
  test(`a follower lost on the way that stands outside is in others, as any cow of the kind there ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_B_OUTSIDE]: cowAt(-1.5, 2.5), [COW_OUTSIDE]: cowAt(40.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "walking");
    cow(f, COW_B_OUTSIDE).position.set(-13.5, 64, 2.5);
    const result = await pending;
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual([result.followed, result.inside, result.lost, result.joined], [1, 1, 1, 0]);
    assert.deepEqual([...result.others ?? []].sort((a, b) => a.x - b.x), [{ x: -14, y: 64, z: 2 }, { x: 40, y: 64, z: 0 }]);
  });

  test(`an animal that loads or walks inside before the gates open is noted as inside, not joined ${rate}`, async () => {
    using f = penYard(tps, { entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_INSIDE]: cowAt(20.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "waiting");
    moveCow(f, COW_INSIDE, 2.5, 12.5);
    const result = await pending;
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.joined, 0, "it was inside when the gates opened");
  });

  // The fence-line cases above (the wall cell, noted before the gates) pin the line this call reads. A chicken pressed on the fence from inside is not held here: the
  // fake's tempting walks it out of the line during the walk in (measured: z 12.5 to 8.7 at the gates). The unit rule is `src/world/pen-inside.test.ts`. This guard reads the kind.
  test(`a cow that walks into the pen during a chicken bring is not joined: the count is of the kind led ${rate}`, async () => {
    const chicken = (x: number, z: number) => ({ name: "chicken", entityType: CHICKEN_TYPE, position: new Vec3(x, 64, z) });
    using f = penYard(tps, { carried: { wheat_seeds: 4 }, entities: { [COW_A]: chicken(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5) } });
    const pending = f.runWith(leadIntoPen, penRequest({ animal: "chicken" }));
    await untilPhase(f, "waiting in the pen");
    moveCow(f, COW_OUTSIDE, 2.5, 12.5);
    const result = await pending;
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.joined, 0);
    assert.equal(result.others, null, "a cow is no animal of a chicken bring");
  });

  test(`a stop before the gates open reads joined 0 and others null, whatever stands outside ${rate}`, async () => {
    // The stop comes on the first leg, before the block-use step attaches its `entity_status` listener: the dispose must not expect one (measured: 0 listeners, not a leak).
    using f = penYard(tps, { blockUses: false, entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5) } });
    f.routes.set(0, async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }));
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed");
    assert.equal(result.joined, 0);
    assert.equal(result.others, null);
  });

  test(`a lead with no pen reads joined 0 and others null ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-1.5, 0.5), [COW_OUTSIDE]: cowAt(20.5, 0.5) } });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual([result.joined, result.others], [0, null]);
  });
}
