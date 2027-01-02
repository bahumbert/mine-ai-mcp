/**
 * The health one touch of a lava cell costs a body that stands in it for one server tick (Mine Labs 1.21.4; the value is
 * `LAVA_HIT_DAMAGE` in `src/survival/perception/burn.ts`, read by the route planner's lava price). The body stands in the feet cell
 * of a flat arena with natural regeneration off, so nothing heals it during the burn. The lava is in that cell for one tick, then air.
 * The burn that follows (`BURN_AFTER_LAVA_TICKS`, contract check `fire-block-burn`) is taken out of the loss: each `on_fire` hurt costs
 * 1 health, so the health left over after the last hurt is the lava hit alone. One `lava` damage event is expected.
 */
import assert from "node:assert/strict";
import { LAVA_HIT_DAMAGE } from "../../../../src/survival/perception/burn.ts";
import type { ContractCheck } from "../checks.ts";
import type { ContractSubject } from "../subject.ts";
import { burning, damageTypeId } from "./combat-scene.ts";
import { logPackets } from "./packet-log.ts";
import { markNow, restTicksSince } from "./server-tick-marks.ts";

/** The body's feet cell, arena-local. */
const FEET: readonly [number, number, number] = [0, -60, 0];
/** The body starts at full health: a loss is read against it. */
const FULL_HEALTH = 20;
/** The lava stays one server tick: a tick is the least the server gives a contact. */
const TOUCH_TICKS = 1;
/** Ticks rested after the burn clears, so the health packets land before the read. */
const SETTLE_TICKS = 20;
/** A burn is called not ending after this many ticks (lava's burn is 300). */
const BURN_LIMIT_TICKS = 600;

/** Rest server ticks, `SETTLE_TICKS` at a time, until the body is not burning (a wait the server's ticks bound). */
async function restUntilNotBurning(subject: ContractSubject): Promise<void> {
  for (let rested = 0; burning(subject.bot); rested += SETTLE_TICKS) {
    assert.ok(rested < BURN_LIMIT_TICKS, `the burn did not end within ${BURN_LIMIT_TICKS} server ticks (health ${subject.bot.health})`);
    await restTicksSince(subject, markNow(subject), SETTLE_TICKS, "the burn of the lava touch");
  }
}

export const lavaTouchDamage: ContractCheck = {
  name: "lava-touch-damage",
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5], naturalRegeneration: false },
  exclusive: "the natural regeneration rule is server-wide: another lane's regeneration would refill the health this check counts",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  async run(subject) {
    const { bot } = subject;
    const feet = subject.world(FEET);
    const onFire = damageTypeId(bot.registry, "on_fire");
    const lava = damageTypeId(bot.registry, "lava");
    const log = logPackets(subject, ["damage_event"]);
    try {
      assert.equal(bot.health, FULL_HEALTH, "the body starts at full health");
      const eventsFrom = log.packets.length;

      await subject.setBlock(feet, "lava");
      await restTicksSince(subject, markNow(subject), TOUCH_TICKS, "one tick in lava");
      await subject.setBlock(feet, "air");
      await restUntilNotBurning(subject);
      await restTicksSince(subject, markNow(subject), SETTLE_TICKS, "the health packets after the burn");

      const own = log.packets.slice(eventsFrom).filter(({ packet }) => packet.entityId === bot.entity.id);
      const lavaHits = own.filter(({ packet }) => packet.sourceTypeId === lava).length;
      const fireHurts = own.filter(({ packet }) => packet.sourceTypeId === onFire).length;
      assert.equal(lavaHits, 1, "one lava damage event for one tick in lava");
      const loss = FULL_HEALTH - bot.health;
      assert.equal(loss - fireHurts, LAVA_HIT_DAMAGE, `the lava hit is ${loss - fireHurts} health after ${fireHurts} on_fire hurts of 1 (${loss} lost), not LAVA_HIT_DAMAGE`);
    } finally {
      log.stop();
    }
  },
};
