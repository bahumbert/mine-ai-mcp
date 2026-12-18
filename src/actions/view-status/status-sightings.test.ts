import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createMobSightings, mobSightingsOf } from "../../world/mob-sightings.js";
import { isHostileSpecies } from "../../survival/perception/combat/threats.js";
import { unloadedSightings } from "./status-sightings.js";

test("unloadedSightings lists only the animal species of the kept places; the memory keeps every mob", () => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  try {
    const registry = h.bot.registry.entitiesByName;
    assert.equal(isHostileSpecies(h.bot, "hoglin"), true, "the fake registry marks a hoglin hostile");
    const gone = (name: string, x: number) => {
      const entity = h.entities.spawn({ name, entityType: registry[name]!.id, position: new Vec3(x, 64, 0) });
      h.entities.remove(entity.id);
    };
    gone("cow", 100.5);
    gone("sheep", 105.5);
    gone("cod", 110.5);
    gone("dolphin", 115.5);
    gone("hoglin", 120.5);
    gone("villager", 125.5);
    const species = unloadedSightings(h.bot).map(({ species }) => species).sort();
    assert.deepEqual(species, ["cow", "sheep"]);
    const now = h.bot.time.age ?? null;
    assert.equal(mobSightingsOf(h.bot)!.places("cod", now).length, 1);
    assert.equal(mobSightingsOf(h.bot)!.places("dolphin", now).length, 1);
  } finally { sightings.dispose(); }
});
