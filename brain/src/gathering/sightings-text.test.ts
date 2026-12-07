// The brain's wording of kept sighting places is the runtime's (src/world/mob-sightings.ts describePlaces), word for word.
import assert from "node:assert/strict";
import test from "node:test";
import { describeSightings, type SightingPlace } from "./sightings-text.ts";

test("describeSightings words each place: one count, a count above 1 with a second place, none", () => {
  const near: SightingPlace = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
  const herd: SightingPlace = { ...near, count: 3 };
  const far: SightingPlace = { x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 };
  assert.equal(describeSightings("sheep", [near]), "a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you");
  assert.equal(describeSightings("sheep", [herd, far]), "3 sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; a sheep went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you");
  assert.equal(describeSightings("sheep", []), "");
  assert.equal(describeSightings("axolotl", [{ ...near, minutesAgo: 1 }]), "an axolotl went out of sight 1 minute ago at 1158 -2335, 128 blocks from you");
});
