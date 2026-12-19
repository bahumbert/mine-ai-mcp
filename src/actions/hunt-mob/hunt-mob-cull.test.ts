// Plan 2026-12-14-animal-farm-herd Task e2: the cull form of the hunt (`region_id`, `max_kills`, `keep_adults`, no `drop_name`).
// The ordinary hunt's skip of protected animals is b2a's (hunt-mob.test.ts); this file is what the cull adds: the quarry is
// the grown animals of one own region, the goal is kills, and the floor is read before each engagement and each attack.
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { RequestEvidence } from "../../session/request.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { huntCheckpointSchema } from "../checkpoint-schemas.js";
import { huntMobInputSchema, parseHuntMobRequest } from "./contract.js";
import { createCollectMobDropAction, formatHuntMobResult, huntMob, type HuntMobDependencies } from "./hunt-mob.js";
import { died, dependencies, fakeCombat, fakeNavigation, harnesses, huntBot, huntOf, mob, outcome, protectedStore, young, type EntitySpec } from "./hunt-mob-fixtures.test.js";

const registry = minecraftData("1.21.4");
const COW = registry.entitiesByName.cow!.id;
/** x 1..4 are inside; the bot stands at x 0. */
const PEN = { min: { x: 1, y: 64, z: -1 }, max: { x: 6, y: 65, z: 1 } } as const;

const cows = (xs: readonly number[], firstId = 10): EntitySpec[] => xs.map((x, index) => mob(firstId + index, COW, "cow", x));

/** The request `parseHuntMobRequest` builds for a cull: no drop, `count` the kill bound. */
const cullOf = (regionId: number | undefined, maxKills: number, keepAdults?: number) => ({
  ...huntOf("cow", ""),
  count: maxKills,
  cull: {
    maxKills,
    ...(regionId !== undefined && { regionId }),
    ...(keepAdults !== undefined && { keepAdults }),
  },
});

/** The bot's own pen region, `label` its name; the id the brain would send. */
function ownPen(bot: Bot, t: { after(fn: () => void): void }, label = "pen") {
  const pens = protectedStore(bot, t);
  pens.box(PEN.min, PEN.max, label);
  return { pens, id: pens.store.list()[0]!.regionId };
}

/**
 * An engagement that kills its target the way the server does (the fake's `combat.kill`: `entity_status` 3, `entityDead`, the
 * entity still listed and valid for 19 ticks of death animation, then `entityGone`; contract check `attack-hurts-and-kills`).
 */
function killing(bot: Bot, killed: number[], after: (target: { id: number }) => void = () => {}): HuntMobDependencies["engageTarget"] {
  return async (target) => {
    killed.push(target.id);
    harnesses.get(bot)!.combat.kill(target.id);
    after(target);
    return died(1, target.position.x);
  };
}

/** Another actor kills this animal: the same server answer, no outcome for the bot. */
const killedByAnother = (bot: Bot, id: number) => harnesses.get(bot)!.combat.kill(id);

/** Every free slot of the main inventory and the hotbar holds a stick: no free slot is left. */
function fillInventory(bot: Bot): void {
  const { inventory } = harnesses.get(bot)!;
  for (let slot = bot.inventory.inventoryStart; slot < bot.inventory.inventoryEnd; slot++) {
    if (bot.inventory.slots[slot] == null) inventory.updateSlot(slot, itemOf(bot.registry, "stick"));
  }
}

const moveOut = (bot: Bot, ...ids: number[]) => { for (const id of ids) bot.entities[id]!.position.x = 20; };

// Where a cull ends: the kill bound, the floor, nothing left to take, a floor already met, young not counted as grown.
// Cows stand at x 2..6 (ids 10..), young ones at x 4..6 (ids 20..); the nearest dies first.
interface CullRow {
  readonly name: string;
  readonly grown: readonly number[];
  readonly young: readonly number[];
  readonly max: number;
  readonly keep: number | undefined;
  readonly killed: readonly number[];
  readonly status: "succeeded" | "partial";
  readonly end: "max_kills" | "keep_adults" | null;
  readonly grownLeft: number;
  readonly termination?: string;
  readonly text?: RegExp;
  readonly error?: RegExp;
  readonly standing?: readonly number[];
}
const cullRows: readonly CullRow[] = [
  { name: "5 cows keep 2 kills 3: the nearest three die, two grown are left", grown: [2, 3, 4, 5, 6], young: [], max: 5, keep: 2,
    killed: [10, 11, 12], status: "succeeded", end: "keep_adults", grownLeft: 2, standing: [13, 14] },
  { name: "max_kills ends the cull before the floor", grown: [2, 3, 4, 5, 6], young: [], max: 2, keep: 0,
    killed: [10, 11], status: "succeeded", end: "max_kills", grownLeft: 3, text: /after 2 kills \(max_kills\)/u },
  { name: "keep 0 culls all the grown ones, only because the number says so", grown: [2, 3, 4], young: [], max: 10, keep: 0,
    killed: [10, 11, 12], status: "succeeded", end: "keep_adults", grownLeft: 0 },
  { name: "no keep_adults: only max_kills bounds it, so the whole region may be emptied", grown: [2, 3], young: [], max: 5, keep: undefined,
    killed: [10, 11], status: "partial", end: null, grownLeft: 0, termination: "no_loaded_targets",
    error: /^\[HUNT_TARGET_NOT_LOADED\] No loaded cow remained in region #\d+ after 2 kills of 5\./u },
  { name: "the floor is met before the first engagement: nothing is attacked", grown: [2, 3], young: [], max: 3, keep: 2,
    killed: [], status: "succeeded", end: "keep_adults", grownLeft: 2 },
  { name: "young animals are not grown: 2 grown and 3 young keep 2 culls none", grown: [2, 3], young: [4, 5, 6], max: 3, keep: 2,
    killed: [], status: "succeeded", end: "keep_adults", grownLeft: 2 },
];
for (const row of cullRows) test(`a cull: ${row.name}`, async (t) => {
  const inventory = { count: 0 };
  const youngCows = row.young.map((x, index) => young(mob(20 + index, COW, "cow", x)));
  const bot = huntBot([...cows(row.grown), ...youngCows], inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, row.max, row.keep), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });

  assert.equal(result.status, row.status);
  assert.deepEqual(killed, row.killed);
  assert.equal(result.hunt.kills, row.killed.length);
  assert.equal(result.hunt.cull?.end, row.end);
  assert.equal(result.hunt.cull?.grownLeft, row.grownLeft);
  assert.equal(result.termination, row.termination ?? "quantity_collected");
  if (row.text) assert.match(formatHuntMobResult(result), row.text);
  if (row.error) assert.match(result.status === "succeeded" ? "" : result.error, row.error);
  if (row.standing) {
    // Cows only: a kill through the fake now also spawns the measured loot as item entities (`fake-bot-animals.ts` GROWN_LOOT, ids from 1000).
    const standing = Object.values(bot.entities).filter((entity) => entity.name === "cow" && !killed.includes(entity.id)).map((entity) => entity.id).sort();
    assert.deepEqual(standing, row.standing, "the grown ones the floor protects are untouched");
  }
});

test("two cows leave during the approach: kills stop at the floor", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4, 5, 6]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 4, 2), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, killed, () => moveOut(bot, 13, 14)),
  });

  assert.deepEqual(killed, [10], "5 grown, the first dies, two walk out: 2 are left");
  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.kills, 1);
  assert.equal(result.hunt.cull?.grownLeft, 2);
});

test("another actor kills one mid-cull: the floor holds", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4, 5, 6]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 3, 2), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, killed, ({ id: target }) => { if (target === 10) killedByAnother(bot, 14); }),
  });

  assert.deepEqual(killed, [10, 11], "5 grown, one killed by another actor: the bot's second kill reaches the floor");
  assert.equal(result.hunt.kills, 2);
  assert.equal(result.hunt.cull?.grownLeft, 2);
});

test("a cow the bot killed that still stands in the entity list is not counted as grown", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4, 5, 6]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  // The server removes the entity a second after the death: until then it is in `bot.entities`, valid.
  const lingering: HuntMobDependencies["engageTarget"] = async (target) => { killed.push(target.id); return died(1, target.position.x); };
  const result = await huntMob(bot, cullOf(id, 5, 3), {}, { ...dependencies(bot, inventory, []), engageTarget: lingering });

  assert.deepEqual(killed, [10, 11], "5 grown, keep 3: two kills; a corpse counted as grown would allow a third");
  assert.equal(result.hunt.cull?.grownLeft, 3);
});

test("an animal that dies while the bot fights another (entityDead) is not counted as grown", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4, 5]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 4, 2), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: async (target) => {
      killed.push(target.id);
      killedByAnother(bot, 13);
      return died(1, target.position.x);
    },
  });

  assert.deepEqual(killed, [10], "4 grown, one bot kill and one other death still lying in the list: 2 left");
  assert.equal(result.hunt.cull?.grownLeft, 2);
});

test("a cow walking out of the region is not attacked", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const engaged: number[] = [];
  const outcomes: string[] = [];
  const result = await huntMob(bot, cullOf(id, 2, 0), {}, {
    ...dependencies(bot, inventory, []),
    pursue: async (request) => {
      moveOut(bot, 10);
      assert.equal(request.matches(bot.entities[10]!), false, "the choice reads the cow's cell now");
      outcomes.push((await request.engage(10)).kind);
      return { status: "no_targets", reason: null };
    },
    engageTarget: async (target) => { engaged.push(target.id); return died(1, 3); },
  });

  assert.deepEqual(outcomes, ["target_lost"], "the recheck before the engagement refuses it");
  assert.deepEqual(engaged, []);
  assert.equal(result.hunt.kills, 0);
});

test("a cow that leaves the region during the fight ends the engagement at combat's next boundary", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const reads: boolean[] = [];
  await huntMob(bot, cullOf(id, 2, 0), {}, {
    ...dependencies(bot, inventory, []),
    pursue: async (request) => {
      await request.engage(10);
      return { status: "no_targets", reason: null };
    },
    engageTarget: async (target, _context, satisfied) => {
      reads.push(satisfied?.() ?? false);
      moveOut(bot, 10);
      reads.push(satisfied?.() ?? false);
      return { outcome: { kind: "target_lost", targetId: target.id, attacks: 1, stylesUsed: ["melee"], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0, observation: "" }, deathPosition: null };
    },
  });

  assert.deepEqual(reads, [false, true]);
});

test("the fight's end predicate reads the floor: grown at keep_adults ends the engagement, a dead target does not", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const reads: boolean[] = [];
  await huntMob(bot, cullOf(id, 3, 2), {}, {
    ...dependencies(bot, inventory, []),
    pursue: async (request) => {
      await request.engage(10);
      return { status: "no_targets", reason: null };
    },
    engageTarget: async (target, _context, satisfied) => {
      reads.push(satisfied?.() ?? false);
      moveOut(bot, 11);
      reads.push(satisfied?.() ?? false);
      return died(1, target.position.x);
    },
  });

  assert.deepEqual(reads, [false, true], "3 grown above keep 2, then one walks out: the fight stops before the next swing");
});

test("a foreign region_id is refused before the body", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const pens = protectedStore(bot, t);
  const created = pens.store.protect({ dimension: bot.game.dimension, min: PEN.min, max: PEN.max, owner: "Other", label: "their pen", reason: "test", createdBy: "Other" });
  assert.equal(created.kind, "created");
  const regionId = created.kind === "created" ? created.region.regionId : -1;
  const engaged: number[] = [];
  const result = await huntMob(bot, cullOf(regionId, 2, 0), {}, { ...dependencies(bot, inventory, []), engageTarget: async (target) => { engaged.push(target.id); return died(1, 2); } });

  assert.equal(result.status, "failed");
  assert.equal(result.termination, "invalid_request");
  assert.match(result.error, /^\[HUNT_REGION_NOT_OWN\] Region #\d+ is not one of your protected areas/u);
  assert.deepEqual(engaged, []);
});

test("a released region_id and an id that never existed are refused", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const { pens, id } = ownPen(bot, t);
  pens.store.unprotect(id);
  for (const regionId of [id, 999]) {
    const result = await huntMob(bot, cullOf(regionId, 2, 0), {}, dependencies(bot, inventory, []));
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[HUNT_REGION_NOT_OWN\]/u);
  }
});

test("a region in another dimension is not an own region here", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const pens = protectedStore(bot, t);
  const created = pens.store.protect({ dimension: "minecraft:the_nether", min: PEN.min, max: PEN.max, owner: bot.username, label: "far pen", reason: "test", createdBy: bot.username });
  assert.equal(created.kind, "created");
  const result = await huntMob(bot, cullOf(created.kind === "created" ? created.region.regionId : -1, 2, 0), {}, dependencies(bot, inventory, []));
  assert.match(result.status === "succeeded" ? "" : result.error, /^\[HUNT_REGION_NOT_OWN\]/u);
});

test("a non-pen own region (the house) works the same: the runtime knows no pen", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t, "house");
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 3, 1), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(killed, [10, 11]);
});

test("a foreign pen beside the own is never a target, and its animals are counted as skipped", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot([...cows([2, 3]), mob(30, COW, "cow", 9), mob(31, COW, "cow", 10)], inventory, 20, { dropName: "beef" });
  const { pens, id } = ownPen(bot, t);
  assert.equal(pens.store.protect({ dimension: bot.game.dimension, min: { x: 8, y: 64, z: -1 }, max: { x: 11, y: 65, z: 1 }, owner: "Other", label: "their pen", reason: "test", createdBy: "Other" }).kind, "created");
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 5, 0), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });

  assert.deepEqual(killed, [10, 11]);
  assert.equal(result.hunt.skippedInRegions, 2);
});

test("an own pen cow is never a target of the ordinary hunt, and the answer counts it as skipped", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, COW, "cow", 3), mob(8, COW, "cow", 8)], inventory, 20, { dropName: "beef" });
  protectedStore(bot, t).box(PEN.min, PEN.max);
  const engaged: number[] = [];
  const result = await huntMob(bot, huntOf("cow", "beef"), {}, { ...dependencies(bot, inventory, []), engageTarget: async (target) => { engaged.push(target.id); return died(1, 8); } });

  assert.deepEqual(engaged, [8]);
  assert.equal(result.hunt.skippedInRegions, 1);
  assert.equal(result.hunt.kills, 1);
});

test("max_kills without region_id hunts the unprotected cows only", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, COW, "cow", 3), mob(8, COW, "cow", 8), mob(9, COW, "cow", 9)], inventory, 20, { dropName: "beef" });
  protectedStore(bot, t).box(PEN.min, PEN.max);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(undefined, 2), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });

  assert.deepEqual(killed, [8, 9]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.skippedInRegions, 1);
});

test("loot already lying there is gained, not counted as kills", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 1, 0), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, killed),
    sweepDropsAfterDeath: async () => { inventory.count += 3; return 3; },
  });

  assert.equal(result.hunt.kills, 1);
  assert.deepEqual(result.hunt.cull?.gains, [{ item: "beef", count: 3 }]);
  assert.match(formatHuntMobResult(result), /beef ×3/u);
});

test("a kill with no pickup still counts", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 2, 0), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed), sweepDropsAfterDeath: async () => 0 });

  assert.equal(result.hunt.kills, 2);
  assert.deepEqual(result.hunt.cull?.gains, []);
  assert.equal(result.status, "succeeded");
});

test("a full inventory at the start ends with the kills so far, none: failed, nothing was done", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  fillInventory(bot);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 3, 0), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });

  assert.deepEqual(killed, []);
  assert.equal(result.status, "failed");
  assert.equal(result.termination, "inventory_full");
  assert.match(result.error, /inventory full after 0 kills/u);
});

test("a full inventory after some kills ends done: the kills are the result", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4, 5]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 4, 0), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, killed),
    sweepDropsAfterDeath: async () => { fillInventory(bot); return 0; },
  });

  assert.deepEqual(killed, [10]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.termination, "inventory_full");
  assert.equal(result.hunt.cull?.end, "inventory_full");
  assert.match(formatHuntMobResult(result), /inventory full after 1 kills/u);
});

test("cancel mid-cull: the kills so far are in the result", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const stop = new AbortController();
  const killed: number[] = [];
  const kill = killing(bot, killed);
  const result = await huntMob(bot, cullOf(id, 3, 0), { signal: stop.signal }, {
    ...dependencies(bot, inventory, []),
    engageTarget: async (target, context, satisfied, pursuit) => {
      if (killed.length === 1) {
        stop.abort(new Error("cancelled by the test"));
        context.signal?.throwIfAborted();
      }
      return kill(target, context, satisfied, pursuit);
    },
  });

  assert.deepEqual(killed, [10]);
  assert.equal(result.hunt.kills, 1);
  assert.equal(result.termination, "interrupted");
  assert.notEqual(result.status, "succeeded");
});

// T6: the hunt's `entityDead` listener lives as long as the request's lifetime and is gone after it, whichever way the hunt ended.
for (const row of [
  { exit: "completion", cancel: false },
  { exit: "a cancel in the second engagement", cancel: true },
] as const) test(`no entityDead listener is left after ${row.exit}`, async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const added = listenersAddedSince(bot);
  const stop = new AbortController();
  const kill = killing(bot, []);
  await huntMob(bot, cullOf(id, 2, 0), { signal: stop.signal }, {
    ...dependencies(bot, inventory, []),
    engageTarget: async (target, context, satisfied, pursuit) => {
      if (row.cancel && bot.entities[10]?.isValid === true && target.id === 11) { stop.abort(new Error("cancelled")); context.signal?.throwIfAborted(); }
      return kill(target, context, satisfied, pursuit);
    },
  });
  assert.equal(added("entityDead"), 0);
});

test("no entityDead listener is left when the lifetime was already over at begin", (t) => {
  const bot = huntBot(cows([2]), { count: 0 }, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const added = listenersAddedSince(bot);
  const lifetime = new AbortController();
  lifetime.abort();
  const action = createCollectMobDropAction(bot, fakeNavigation, fakeCombat, createDiscardedItems(), dependencies(bot, { count: 0 }, []));
  action.begin(action.parse({ mob_name: "cow", max_kills: 1, region_id: id }), lifetime.signal, () => {});
  assert.equal(added("entityDead"), 0);
});

// The fight reads the caller's goal at the top of each loop (`run.ts:93`), after `entity_status` 3 told the client of the death and before combat's own
// `died` verdict (`turn.ts:29`): the kill that reaches the floor must still be counted and swept, not lost as `target_lost`.
test("the kill that reaches the floor is a kill: satisfied is read after entityDead and before combat says died", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  let swept = 0;
  const result = await huntMob(bot, cullOf(id, 5, 2), {}, {
    ...dependencies(bot, inventory, []),
    sweepDropsAfterDeath: async () => { swept += 1; return 0; },
    engageTarget: async (target, _context, satisfied) => {
      killedByAnother(bot, target.id);
      if (satisfied?.()) return { outcome: outcome("target_lost", 1), deathPosition: null };
      return died(1, target.position.x);
    },
  });

  assert.equal(result.hunt.kills, 1);
  assert.equal(swept, 1);
  assert.equal(result.hunt.cull?.end, "keep_adults");
});

test("corpses still listed are not animals left alone", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const result = await huntMob(bot, cullOf(id, 3, 0), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, []) });

  assert.equal(result.hunt.kills, 3);
  assert.equal(result.hunt.skippedInRegions, 0);
  assert.doesNotMatch(formatHuntMobResult(result), /Left alone/u);
});

test("only young left in the area: the answer says what is left and never sends the model elsewhere", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot([...cows([2]), young(mob(20, COW, "cow", 5))], inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const result = await huntMob(bot, cullOf(id, 3), {}, { ...dependencies(bot, inventory, []), engageTarget: killing(bot, []) });

  assert.equal(result.status, "partial");
  assert.match(result.error, /^\[HUNT_TARGET_NOT_LOADED\] No loaded cow remained in region #\d+ after 1 kills of 3\. Only grown animals standing inside the area are culled \(young ones never are\)/u);
  assert.doesNotMatch(result.error, /never hunted|elsewhere/u);
  assert.equal(result.hunt.skippedInRegions, 1, "the young one stands in the area and was left");
});

test("the region is released during the hunt: the kills so far stand and the text says the area is gone", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { pens, id } = ownPen(bot, t);
  const killed: number[] = [];
  const result = await huntMob(bot, cullOf(id, 3, 0), {}, {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, killed, () => { pens.store.unprotect(id); }),
  });

  assert.deepEqual(killed, [10]);
  assert.equal(result.status, "partial");
  assert.equal(result.termination, "no_loaded_targets");
  assert.match(result.error, /^\[HUNT_REGION_NOT_OWN\] Region #\d+ stopped being one of your protected areas during the hunt \(released\), after 1 kills/u);
  assert.equal(result.hunt.kills, 1);
});

// The input: the cull form is `{mob_name, max_kills}` (+ `region_id`, `keep_adults`), the ordinary form keeps its `drop_name`.
for (const row of [
  { name: "the ordinary form", input: { mob_name: "cow", drop_name: "beef" }, ok: true },
  { name: "a cull with no drop", input: { mob_name: "cow", max_kills: 3, region_id: 2, keep_adults: 2 }, ok: true },
  { name: "kills only, no region", input: { mob_name: "cow", max_kills: 1 }, ok: true },
  { name: "max_kills 64 and keep_adults 0 are the bounds", input: { mob_name: "cow", max_kills: 64, region_id: 1, keep_adults: 0 }, ok: true },
  { name: "keep_adults 64", input: { mob_name: "cow", max_kills: 1, region_id: 1, keep_adults: 64 }, ok: true },
  { name: "no drop and no max_kills", input: { mob_name: "cow" }, ok: false },
  { name: "no drop, region_id and no max_kills", input: { mob_name: "cow", region_id: 1 }, ok: false },
  { name: "a drop with max_kills", input: { mob_name: "cow", drop_name: "beef", max_kills: 2 }, ok: false },
  { name: "a drop with region_id", input: { mob_name: "cow", drop_name: "beef", region_id: 2 }, ok: false },
  { name: "keep_adults without region_id", input: { mob_name: "cow", max_kills: 2, keep_adults: 1 }, ok: false },
  { name: "max_kills 0", input: { mob_name: "cow", max_kills: 0 }, ok: false },
  { name: "max_kills 65", input: { mob_name: "cow", max_kills: 65 }, ok: false },
  { name: "keep_adults 65", input: { mob_name: "cow", max_kills: 1, region_id: 1, keep_adults: 65 }, ok: false },
  { name: "keep_adults -1", input: { mob_name: "cow", max_kills: 1, region_id: 1, keep_adults: -1 }, ok: false },
  { name: "region_id 0", input: { mob_name: "cow", max_kills: 1, region_id: 0 }, ok: false },
  { name: "a cull that camps a spawner", input: { mob_name: "cow", max_kills: 1, camp_spawner: true, observe_for_ms: 1000 }, ok: false },
  { name: "a cull with an observation window", input: { mob_name: "cow", max_kills: 1, observe_for_ms: 1000 }, ok: false },
] as const) test(`the input schema: ${row.name} is ${row.ok ? "accepted" : "refused"}`, () => {
  assert.equal(huntMobInputSchema.safeParse(row.input).success, row.ok);
});

test("through the action: the cull form parses, runs and publishes a checkpoint the hunt schema accepts", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const action = createCollectMobDropAction(bot, fakeNavigation, fakeCombat, createDiscardedItems(),
    { ...dependencies(bot, inventory, []), engageTarget: killing(bot, killed) });
  const lifetime = new AbortController();
  const observed: { read: (() => RequestEvidence) | null } = { read: null };
  const result = await action.begin(action.parse({ mob_name: "cow", max_kills: 2, region_id: id, keep_adults: 1 }), lifetime.signal, (read) => { observed.read = read; })({});
  lifetime.abort();

  assert.equal(result.status, "succeeded");
  assert.deepEqual(killed, [10, 11]);
  const evidence = observed.read!();
  assert.equal(huntCheckpointSchema.safeParse(evidence.checkpoint).success, true);
  assert.equal(evidence.goalMet, true);
});

test("a reflex takes the body mid-cull and the same run is called again: the kills so far carry over", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const killed: number[] = [];
  const kill = killing(bot, killed);
  const stop = new AbortController();
  const action = createCollectMobDropAction(bot, fakeNavigation, fakeCombat, createDiscardedItems(), {
    ...dependencies(bot, inventory, []),
    engageTarget: async (target, context, satisfied, pursuit) => {
      if (killed.length === 1 && !stop.signal.aborted) { stop.abort(new Error("a reflex took the body")); context.signal?.throwIfAborted(); }
      return kill(target, context, satisfied, pursuit);
    },
  });
  const added = listenersAddedSince(bot);
  const lifetime = new AbortController();
  const run = action.begin(action.parse({ mob_name: "cow", max_kills: 3, region_id: id, keep_adults: 0 }), lifetime.signal, () => {});
  const first = await run({ signal: stop.signal });
  assert.equal(first.status, "partial");
  assert.equal(first.hunt.kills, 1);
  assert.equal(added("entityDead"), 1, "the lifetime is still open: the listener stays for the resumed run");
  const second = await run({});
  lifetime.abort();

  assert.equal(second.status, "succeeded");
  assert.equal(second.hunt.kills, 3, "kills and the dead ones carry over");
  assert.deepEqual(killed, [10, 11, 12]);
  assert.equal(added("entityDead"), 0);
});

test("a full inventory ends a cull done and its checkpoint says the goal is met", async (t) => {
  const inventory = { count: 0 };
  const bot = huntBot(cows([2, 3, 4]), inventory, 20, { dropName: "beef" });
  const { id } = ownPen(bot, t);
  const action = createCollectMobDropAction(bot, fakeNavigation, fakeCombat, createDiscardedItems(), {
    ...dependencies(bot, inventory, []),
    engageTarget: killing(bot, []),
    sweepDropsAfterDeath: async () => { fillInventory(bot); return 0; },
  });
  const lifetime = new AbortController();
  const observed: { read: (() => RequestEvidence) | null } = { read: null };
  const result = await action.begin(action.parse({ mob_name: "cow", max_kills: 3, region_id: id, keep_adults: 0 }), lifetime.signal, (read) => { observed.read = read; })({});
  lifetime.abort();

  assert.equal(result.hunt.cull?.end, "inventory_full");
  const evidence = observed.read!();
  assert.equal(huntCheckpointSchema.safeParse(evidence.checkpoint).success, true);
  assert.equal(evidence.goalMet, true);
});

test("parse: the cull request carries the region, the kill bound and the floor, and no drop", () => {
  const request = parseHuntMobRequest({ mob_name: "cow", max_kills: 3, region_id: 2, keep_adults: 2 });
  assert.deepEqual(request.cull, { maxKills: 3, regionId: 2, keepAdults: 2 });
  assert.equal(request.dropName, "");
  assert.equal(parseHuntMobRequest({ mob_name: "cow", drop_name: "beef" }).cull, undefined);
  assert.deepEqual(parseHuntMobRequest({ mob_name: "cow", max_kills: 3 }).cull, { maxKills: 3 });
});
