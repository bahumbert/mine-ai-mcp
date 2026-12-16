import assert from "node:assert/strict";
import test from "node:test";
import { parseStatus } from "./runtime-status.ts";

/** A `view_status` reply with the given situation fields on top of a minimal one (an older runtime sends none of them). */
function statusReply(extra: Record<string, unknown> = {}) {
  return {
    result: {
      situation: {
        position: { x: 0, y: 64, z: 0 },
        vitals: { health: 20, food: 4 },
        inventory: { stacks: [], foods: [] },
        nearby: { players: [], mobs: [] },
        ...extra,
      },
    },
  };
}

test("parseStatus keeps the kept sighting places of the situation", () => {
  const sightings = [{ species: "pig", places: [{ x: 10, y: 64, z: 4, distance: 19, minutesAgo: 2, count: 3 }] }];
  assert.deepEqual(parseStatus(statusReply({ sightings })).sightings, sightings);
});

test("parseStatus leaves sightings unset when the runtime sends none", () => {
  assert.equal(parseStatus(statusReply()).sightings, undefined);
});
