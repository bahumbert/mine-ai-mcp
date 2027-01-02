import assert from "node:assert/strict";
import test from "node:test";
import { MemoryWorld } from "../world/memory-world.js";
import type { PolicyDecision } from "./policy.js";
import { type BodyHarm, lavaPrice, missHarm, priceLavaStep, refusesRisk } from "./step-harm.js";

const RULE = { safe: 3, multiplier: 1 };

/** A body at 20 health with a danger line of 8 (margin 12), lava hit plus burn 19, nothing accepted. */
function body(overrides: Partial<BodyHarm> = {}): BodyHarm {
  return { rule: RULE, margin: 12, lavaDamage: 19, maxHealth: 20, accepted: 0, ...overrides };
}

const STONE = { stateId: 1 };
const LAVA = { stateId: 10, collisionShapes: [], traits: { empty: true, liquid: "lava" as const, safeToBreak: false } };
const WATER = { stateId: 11, collisionShapes: [], traits: { empty: true, liquid: "water" as const, liquidSource: true, safeToBreak: false } };
const SLAB = { stateId: 12, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.5, maxZ: 1 }] };

/** A takeoff floor at y 62 (feet 63): column x holds the named blocks, air elsewhere down to `bottom`; below it nothing is loaded. */
function shafts(columns: Record<number, Record<number, Parameters<MemoryWorld["load"]>[1]>>, bottom = 30): MemoryWorld {
  const world = new MemoryWorld();
  for (const [x, blocks] of Object.entries(columns))
    for (let y = bottom; y <= 66; y += 1) world.load({ x: Number(x), y, z: 0 }, blocks[y] ?? { stateId: 0 });
  return world;
}
const miss = (world: MemoryWorld, x: readonly number[], harm = body(), originY = 63) =>
  missHarm(world.blockAt.bind(world), x.map((column) => ({ x: column, z: 0, floor: 63 })), originY, harm);

test("a fall is measured from where it starts to the top of what stops it", () => {
  const world = shafts({ 0: { 56: STONE }, 1: { 56: SLAB } });
  assert.deepEqual(miss(world, [0]), { damage: 3, blocks: 6, kind: "fall" });
  assert.deepEqual(miss(world, [0], body(), 64.25), { damage: 5, blocks: 7, kind: "fall" }, "from the top of a jump");
  assert.equal(miss(world, [1]).damage, 4, "a slab top is half a block lower than a full one");
});

test("a column that holds the body at the level it moves at is no miss", () => {
  assert.equal(miss(shafts({ 0: { 62: STONE } }), [0], body(), 64.25).damage, 0);
});

test("water and an unloaded cell end a fall unharmed", () => {
  assert.equal(miss(shafts({ 0: { 50: WATER, 49: STONE } }), [0]).damage, 0);
  assert.equal(miss(shafts({ 0: {} }, 55), [0]).damage, 0);
});

test("the first thing under a column decides: a ledge over lava is a fall, lava over a ledge is lava", () => {
  assert.equal(miss(shafts({ 0: { 58: STONE, 50: LAVA } }), [0]).kind, "fall");
  assert.deepEqual(miss(shafts({ 0: { 58: LAVA, 50: STONE } }), [0]), { damage: 19, blocks: 4, kind: "lava" });
});

test("the scan ends once the fall would take the body's whole health", () => {
  assert.equal(miss(shafts({ 0: { 31: STONE } }), [0]).damage, 20);
  assert.equal(miss(shafts({ 0: { 31: STONE } }), [0], body({ rule: { safe: 3, multiplier: 0 } })).damage, 0, "a body that takes no fall damage");
});

test("the worst column is the one refused, then the one needing consent, then lava, then the deepest", () => {
  const world = shafts({ 0: { 49: STONE }, 1: { 60: LAVA }, 2: { 54: STONE } });
  assert.equal(miss(world, [0, 1, 2], body({ margin: 12 })).kind, "lava", "10 points are free under a margin of 12, lava is priced");
  assert.equal(miss(world, [0, 1, 2], body({ margin: 5 })).damage, 19, "refused: the fall of 10, named with the larger lava beside it");
  assert.equal(miss(world, [0, 2], body({ margin: 5 })).damage, 10, "refused");
  assert.deepEqual(miss(world, [1, 2], body({ margin: 5, accepted: 5 })), { damage: 19, blocks: 8, kind: "fall" },
    "the fall that needs consent outweighs the priced lava, and takes its larger number");
  assert.equal(miss(world, [2], body({ margin: 5, accepted: 5 })).damage, 5, "no lava beside it: its own number");
  assert.equal(miss(world, [0, 1], body({ margin: 12, lavaDamage: 4 })).kind, "lava", "a priced lava miss over a deeper free fall");
});

test("a refused column outweighs one the consent covers, whichever is read first", () => {
  const world = shafts({ 0: { 60: LAVA }, 1: { 31: STONE } });
  const accepted = body({ margin: 0, accepted: 19 });
  for (const columns of [[0, 1], [1, 0]]) assert.deepEqual(miss(world, columns, accepted), { damage: 20, blocks: 23, kind: "fall" });
});

test("a lava stretch costs 100 ticks a point below the cap", () => {
  assert.equal(lavaPrice(0.5), 50);
});

test("a lava stretch costs 100 ticks at the cap and beyond it", () => {
  assert.equal(lavaPrice(1), 100, "1 point is the cap exactly");
  assert.equal(lavaPrice(19), 100, "the burn of 19 points is capped");
});

test("a fall that could miss is refused when its damage reaches the margin", () => {
  const margined = body({ margin: 5 });
  assert.equal(refusesRisk("fall", 4, margined), false, "one point under the margin is free");
  assert.equal(refusesRisk("fall", 5, margined), true, "damage equal to the margin is refused");
});

test("a fall of no damage is never refused", () => {
  assert.equal(refusesRisk("fall", 0, body({ margin: 0 })), false);
});

test("a fall accepted by the caller is allowed: its damage must exceed what was accepted", () => {
  assert.equal(refusesRisk("fall", 5, body({ margin: 5, accepted: 5 })), false, "damage equal to the accepted amount");
  assert.equal(refusesRisk("fall", 5, body({ margin: 5, accepted: 4 })), true, "one point past the accepted amount");
});

test("lava is refused only when the body has no margin left and the hit exceeds what was accepted", () => {
  assert.equal(refusesRisk("lava", 19, body({ margin: 0 })), true, "margin at zero");
  assert.equal(refusesRisk("lava", 19, body({ margin: -2 })), true, "margin below zero");
  assert.equal(refusesRisk("lava", 19, body({ margin: 1 })), false, "one point of margin left: priced, not refused");
  assert.equal(refusesRisk("lava", 19, body({ margin: 0, accepted: 19 })), false, "the accepted amount covers the hit");
});

const ALLOWED: PolicyDecision = { kind: "allowed" };
const PRICE = 300;

test("a step from a cell clear of lava into one beside it pays the price once, as a penalty", () => {
  assert.deepEqual(priceLavaStep(ALLOWED, false, true, PRICE), { kind: "penalized", reason: "lava beside this cell", cost: PRICE });
});

test("a walk along ten cells beside lava pays one price in all: a step within the stretch is free, leaving it is free, a step clear of lava is unchanged", () => {
  // The first cell is clear of lava; the ten after it are all beside it.
  const walk = [false, ...Array.from({ length: 10 }, () => true)];
  let total = 0;
  for (let i = 1; i < walk.length; i += 1) {
    const decision = priceLavaStep(ALLOWED, walk[i - 1], walk[i], PRICE);
    total += decision.kind === "penalized" ? decision.cost : 0;
  }
  assert.equal(total, PRICE);
  assert.deepEqual(priceLavaStep(ALLOWED, true, true, PRICE), ALLOWED, "within the stretch");
  assert.deepEqual(priceLavaStep(ALLOWED, true, false, PRICE), ALLOWED, "leaving the stretch");
  assert.deepEqual(priceLavaStep(ALLOWED, false, false, PRICE), ALLOWED, "a step clear of lava");
});

test("a penalty the policy already set keeps its reason and adds the lava price; a prohibited step stays refused", () => {
  const penalized: PolicyDecision = { kind: "penalized", reason: "a climb", cost: 7 };
  assert.deepEqual(priceLavaStep(penalized, false, true, PRICE), { kind: "penalized", reason: "a climb", cost: 7 + PRICE });
  const refused: PolicyDecision = { kind: "prohibited", reason: "no" };
  assert.deepEqual(priceLavaStep(refused, false, true, PRICE), refused);
});
