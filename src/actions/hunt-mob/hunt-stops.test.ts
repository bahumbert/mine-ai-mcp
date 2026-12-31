import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { CombatOutcome } from "../../survival/index.js";
import type { HuntResult } from "../../navigation/processes/hunting/hunt-process.js";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { fightStop, huntWaterWords, pursuitStop } from "./hunt-stops.js";
import { parseHuntMobRequest } from "./contract.js";

/** A time-out of a hunt's route, as its target's stop reports it (`process-events.ts`), the target last seen at `at`. */
const TIMED_OUT_REASON = "search timed out after 2000 ms compute (limit 2000 ms); no path or usable partial route found; closest node was 11,62,0; the target was last observed at 39,62,0, 28.0 blocks away";
const AT = { x: 39, y: 62, z: 0 };

/**
 * A sea from x 10 to 40 with its surface at y 62 (deep: water down to y 50 over stone), dry ground west of it. The bot
 * stands at `feet`, carrying `carried`.
 */
function seaBot(feet: Vec3, carried: Record<string, number> = {}, canopy = false) {
  const cells: Record<string, FakeCell> = {};
  for (let x = 10; x <= 40; x += 1) for (let z = -8; z <= 8; z += 1) for (let y = 50; y <= 62; y += 1) cells[`${x},${y},${z}`] = "water";
  // Leaves over the shore's first columns (the Rosa spot): the search must look past them to the water.
  if (canopy) for (let x = 9; x <= 13; x += 1) for (let z = -2; z <= 2; z += 1) cells[`${x},69,${z}`] = "oak_leaves";
  return createFakeBot({ position: feet, groundY: 62, cells, carried }).bot;
}

/** A hunt that ended unreachable on a time-out, with the target's last position `at` (none when `at` is null). */
const timedOut = (at: { x: number; y: number; z: number } | null = AT): HuntResult =>
  ({ status: "unreachable", reason: TIMED_OUT_REASON, ...(at && { at }) }) as HuntResult;

const NO_BOAT_WORDS = "; deep open water lies on the straight way from about 11, 0: carry a boat to cross by boat, or choose a way over land";

test("a hunt that timed out 8 above the sea, with deep open water on its way, says the water and the way to cross it", () => {
  assert.equal(huntWaterWords(seaBot(new Vec3(11.5, 70, 0.5)), timedOut()), NO_BOAT_WORDS);
});

test("a hunt that timed out 8 above the sea under leaves says the water past the leaves", () => {
  assert.equal(huntWaterWords(seaBot(new Vec3(11.5, 70, 0.5), {}, true), timedOut()),
    "; deep open water lies on the straight way from about 14, 0: carry a boat to cross by boat, or choose a way over land");
});

test("a hunt that timed out with a boat carried says the go_to words that cross the water by boat", () => {
  const bot = seaBot(new Vec3(11.5, 70, 0.5), { oak_boat: 1 });
  assert.equal(huntWaterWords(bot, timedOut()),
    "; deep open water lies on the straight way from about 11, 0: go_to 39 0 crosses it by boat");
});

test("a hunt that timed out over dry ground with no deep water on its way says no water", () => {
  assert.equal(huntWaterWords(seaBot(new Vec3(-5.5, 70, 0.5)), timedOut({ x: -40, y: 62, z: 0 })), "");
});

test("a stop that is no time-out (no path found) says no water, though the water lies on the way", () => {
  const result = { status: "unreachable", reason: "no path found after 3 ms compute; closest node was 11,62,0", at: AT } as HuntResult;
  assert.equal(huntWaterWords(seaBot(new Vec3(11.5, 70, 0.5)), result), "");
});

test("a hunt stopped on its own, not unreachable, says no water", () => {
  const result = { status: "stopped", reason: TIMED_OUT_REASON, at: AT } as HuntResult;
  assert.equal(huntWaterWords(seaBot(new Vec3(11.5, 70, 0.5)), result), "");
});

test("a time-out with no target position says no water", () => {
  assert.equal(huntWaterWords(seaBot(new Vec3(11.5, 70, 0.5)), timedOut(null)), "");
});

// Both callers (`hunt-mob.ts`, `cull-hunt.ts`) reach pursuitStop with a kill-count or a drop request: the same words for each.
const PURSUIT_REQUESTS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["a kill count", { mob_name: "cow", max_kills: 3 }],
  ["a drop", { mob_name: "cow", drop_name: "beef", count: 3 }],
];
for (const [name, raw] of PURSUIT_REQUESTS) {
  test(`pursuitStop says the water words after the approach's stop, for ${name}`, () => {
    const request = parseHuntMobRequest(raw);
    const bot = seaBot(new Vec3(11.5, 70, 0.5));
    assert.equal(pursuitStop(bot, request, timedOut(), 0), `[HUNT_APPROACH_STOPPED] Could not complete an engagement with the selected cow: ${TIMED_OUT_REASON}${NO_BOAT_WORDS}`);
  });
}

// A hunt engages "pursue" (`engage-target.ts`), so a contact-defence handover cannot reach it today: the case exists so
// the exhaustive switch stays closed if a hunt ever engages "hold".
test("a fight that handed over for health stops the hunt as defence required, with the observation", () => {
  const outcome: CombatOutcome = {
    kind: "handed_over", targetId: 7, attacks: 1, stylesUsed: [], weaponsUsed: [], shieldRaisedSwings: 0,
    projectileGuards: 0, explosions: 0, observation: "Health 7.0 is under critical_health 8: the reflex's evade takes over.",
  };
  assert.equal(fightStop("zombie", outcome),
    "[HUNT_DEFENCE_REQUIRED] Health 7.0 is under critical_health 8: the reflex's evade takes over.");
});
