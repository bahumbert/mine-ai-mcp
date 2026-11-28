// Crystal scheduling preserves outstanding work and retries only changed named cloud observations.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { endCombatActionResult } from "../../src/actions/end-combat-result.ts";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { clearCrystals, type EndActionCall } from "./ender-dragon.ts";
import * as driver from "./ender-dragon.ts";

const refusal = '[CRYSTAL_STAIRCASE_INCOMPLETE] 26 cells remain; refused at {"x":-31,"y":63,"z":-22}: no path found after 2 ms compute; visited 132 nodes, generated 162; closest node was -32,63,-27; tried again when the clouds near the build, its cells or the bot\'s feet change. Dragon breath #433 at -27.3, 63.0, -20.4 (radius 7.0) meets the staircase\'s work box. Inspect or clear the blocked way to the named cell, or choose a different approach.';
/** Retain t00797's action receipt without inventing a bot or native pathfinding answer. */
function receipt(error?: string): Awaited<ReturnType<EndActionCall>> {
  return { action: "destroy_end_crystal", durationMs: 0, result: endCombatActionResult({ outcome: error ? "stopped" : "crystal_destroyed",
    reason: error ?? null, attacks: error ? 0 : 1, healthBefore: null, healthAfter: null }) };
}
/** The pre-existing call-gap override isolates ordering; cloud packets match crystal-staircase-routes.test.ts. */
function scene(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, dimension: "the_end", server: { startAge: 1_000, ticksPerSecond: rate }, overrides: { waitForTicks: async () => {} } });
  const crystals = Array.from({ length: 10 }, (_, i) => h.entities.spawn({ id: 100 + i, name: "end_crystal", position: { x: i * 10, y: 70 + i, z: 0 } }));
  const cloud = (id = 433, x = 1.01, y = 2.01, z = 3.01, radius = 7) => {
    const keys = h.bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
    const metadata: unknown[] = [];
    metadata[keys.indexOf("particle")] = { type: "dragon_breath" }; metadata[keys.indexOf("radius")] = radius;
    const observed = h.bot.entities[id];
    if (!observed) h.entities.spawn({ id, name: "area_effect_cloud", position: { x, y, z }, metadata });
    else { observed.position.set(x, y, z); Object.assign(observed.metadata, metadata); h.bot.emit("entityUpdate", observed); }
  };
  cloud();
  const seen: number[] = [], destroyed: number[] = [];
  const added = listenersAddedSince(h.bot);
  const call = (respond: (id: number) => ReturnType<EndActionCall>): EndActionCall => async (_name, input) => {
    const id = (input as { entity_id: number }).entity_id; seen.push(id); return await respond(id);
  };
  const destroy = (id: number) => { destroyed.push(id); h.entities.remove(id); return receipt(); };
  return { ...h, cloud, seen, destroyed, crystals, call, destroy, clean() {
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
    for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0);
  } };
}
for (const rate of [20, 10]) test(`cloud refusal chooses another remaining crystal at ${rate} tps`, async () => {
  const h = scene(rate); using _timers = h.clock.install();
  await clearCrystals(h.bot, h.call(async id => {
    if (h.seen.length === 2) assert.equal(id, 101, "after a named cloud refusal the next crystal request must choose another remaining target");
    if (h.seen.length === 1) return receipt(refusal);
    if (h.bot.entities[433]) h.entities.remove(433); return h.destroy(id);
  }), "melee");
  assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
  assert.deepEqual(h.destroyed, [101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
  assert.equal(Object.values(h.bot.entities).filter(e => e.isValid && e.name === "end_crystal").length, 0); h.clean();
});

test("only complete staircase route cloud clauses qualify, with sorted unique IDs", () => {
  const two = refusal + " Dragon breath #9 at 1.0, 2.0, 3.0 (radius 5.0) meets the staircase's work box. " + refusal;
  assert.deepEqual(driver.parseCrystalRouteClouds(two), [9, 433]);
  for (const text of ["no path", refusal.replace("INCOMPLETE", "SHORTFALL"), refusal.replace("refused at", "corner at"),
    refusal.replace("radius 7.0", "radius nope"), refusal.replace("work box.", "work box"), refusal.replace("#433", "#-1"),
    refusal.replace('{"x":-31,"y":63,"z":-22}', "malformed-cell"), refusal + " Dragon breath #bad at unknown"])
    assert.equal(driver.parseCrystalRouteClouds(text), null, text);
});

for (const rate of [20, 10]) {
  for (const all of [true, false]) test(`stable blocked work fails with every retained receipt (${all}, ${rate} tps)`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); h.server.stop();
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 10, "unchanged cloud must never be retried");
      return all || id === 109 ? receipt(refusal + ` target ${id}`) : h.destroy(id);
    }), "melee"), error => {
      for (const id of all ? h.crystals.map(c => c.id) : [109]) {
        assert.ok(String(error).includes(`target ${id}`)); assert.ok(String(error).includes(`\"x\":${(id - 100) * 10}`));
      }
      return true;
    });
    assert.equal(h.seen.length, 10); assert.equal(h.destroyed.length, all ? 0 : 9); assert.equal(h.bot.time.age, 1_000); h.clean();
  });
  test(`named geometry boundaries admit only changed observations at ${rate} tps`, async () => {
    for (const [axis, end, retry] of [["x", 1.04, false], ["x", 1.06, true], ["y", 2.04, false], ["y", 2.06, true],
    ["z", 3.04, false], ["z", 3.06, true], ["radius", 3.1, false], ["radius", 5, true],
    ["missing", 0, false], ["remove", 0, true], ["unrelated", 0, false]] as const) {
      const h = scene(rate); using _timers = h.clock.install();
      if (retry && axis !== "radius" && axis !== "remove") h.cloud(433, axis === "x" ? 1.04 : 1.01, axis === "y" ? 2.04 : 2.01, axis === "z" ? 3.04 : 3.01);
      if (axis === "radius") h.cloud(433, 1.01, 2.01, 3.01, 3);
      if (axis === "missing") h.entities.remove(433);
      await assert.rejects(clearCrystals(h.bot, h.call(async id => {
        assert.ok(h.seen.length <= 11, "a renewed refusal needs a new named observation");
        if (id === 100) return receipt(refusal);
        if (id === 101) {
          if (axis === "remove") h.entities.remove(433);
          else if (axis !== "missing") h.cloud(433, axis === "x" ? end : 1.01, axis === "y" ? end : 2.01,
            axis === "z" ? end : 3.01, axis === "radius" ? end : 7);
          h.cloud(999); h.bot.entity.position.x++; h.world.setCell(new Vec3(0, 63, 0), "stone");
          h.inventory.updateSlot(9, itemOf(h.bot.registry, "end_stone", 64));
          h.entities.spawn({ name: "ender_dragon", position: { x: 50, y: 90, z: 50 } });
          await h.clock.advance(2_000); // State input: world-age packets cannot reopen an unchanged named stamp.
        }
        return h.destroy(id);
      }), "melee"), /433/u);
      assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, ...(retry ? [100] : [])], `${axis}=${end}`); h.clean();
    }
  });
  test(`two named blockers keep FIFO fairness, missing and reappearing observations at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); h.cloud(9);
    const error = refusal + " Dragon breath #9 at 1.0, 2.0, 3.0 (radius 7.0) meets the staircase's work box.";
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 15, "stable missing observations cannot reopen");
      if (id > 102) { if (id === 109) h.cloud(433, 2); return h.destroy(id); }
      if (h.seen.length === 11) h.entities.remove(9);
      if (h.seen.length === 12) { h.cloud(9); h.cloud(433, 3); }
      return receipt(h.seen.length % 2 ? error : error.replace(/Dragon breath #433.*?box\. /u, "") + " " + refusal);
    }), "melee"), /433/u);
    assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100, 101, 102, 100]); h.clean();
  });
  test(`original successful methods preserve request order at ${rate} tps`, async () => {
    for (const strategy of ["melee", "mixed", "bow"] as const) for (const approach of ["staircase", "pillar"] as const) {
      const h = scene(rate); using _timers = h.clock.install(); h.world.setCell(new Vec3(2, 70, 0), "iron_bars");
      const calls: unknown[] = [];
      await clearCrystals(h.bot, async (_name, input) => {
        calls.push(input); return h.destroy((input as { entity_id: number }).entity_id);
      }, strategy, undefined, undefined, approach);
      const ids = strategy === "mixed" ? [101, 102, 103, 104, 105, 106, 107, 108, 109, 100] : h.crystals.map(c => c.id);
      assert.deepEqual(calls, ids.map(id => ({ entity_id: id,
        weapon: strategy === "mixed" ? id === 100 ? "melee" : "bow" : strategy, approach }))); h.clean();
    }
  });
  test(`nonqualifying refusals stop at the original receipt at ${rate} tps`, async () => {
    for (const [strategy, approach, error] of [["bow", "staircase", refusal], ["melee", "pillar", refusal],
      ["melee", "staircase", "no path"], ["melee", "staircase", refusal.replace("refused at", "corner at")]] as const) {
      const h = scene(rate); using _timers = h.clock.install();
      await assert.rejects(clearCrystals(h.bot, h.call(async id => h.seen.length === 1 ? receipt(error) : h.destroy(id)), strategy,
        undefined, undefined, approach), cause => String(cause).includes(error));
      assert.deepEqual(h.seen, [100]); assert.deepEqual(h.destroyed, []); h.clean();
    }
  });
  test(`shortfall no-gain survives deferral; each visit stages once at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); const callbacks: unknown[] = [];
    const shortfall = "[CRYSTAL_STAIRCASE_SHORTFALL] Tower: 70 end_stone blocks still needed; carrying 64.";
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 12); if (id !== 100) { if (h.bot.entities[433]) h.entities.remove(433); return h.destroy(id); }
      return receipt(h.seen.length === 2 ? refusal : shortfall);
    }), "melee", async value => { callbacks.push(value); }), error => String(error).includes(shortfall));
    assert.deepEqual(h.seen, [100, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
    assert.deepEqual(callbacks, [null, { name: "end_stone", needed: 70, carried: 64 }, ...Array(10).fill(null)]); h.clean();
  });
  test(`abort and missing deferred entity stop selection at ${rate} tps`, async () => {
    for (const end of ["abort", "callback", "missing", "missing-callback"] as const) {
      const h = scene(rate); using _timers = h.clock.install(); const stop = new AbortController(); let visits = 0;
      await assert.rejects(clearCrystals(h.bot, h.call(async id => {
        assert.ok(h.seen.length <= 10);
        if (id === 100) { if (end === "abort") stop.abort(new Error("cancel selection")); return receipt(refusal); }
        if (h.bot.entities[433]) h.entities.remove(433); if (end === "missing" && h.bot.entities[100]) h.entities.remove(100); return h.destroy(id);
      }), "melee", async () => {
        if (++visits === 2 && end === "callback") stop.abort(new Error("cancel callback"));
        if (visits === 11 && end === "missing-callback") h.entities.remove(100);
      }, stop.signal), end.startsWith("missing") ? /100.*(missing|observ)/u : /cancel/u);
      assert.equal(h.seen.length, end.startsWith("missing") ? 10 : 1); h.clean();
    }
  });
}
