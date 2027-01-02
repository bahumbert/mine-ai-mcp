// The catalogue weighs the fall a missed jump or drop could end in, against the body's margin over its danger line.
import assert from "node:assert/strict";
import test from "node:test";
import { type Cell, type GenerateOptions, generateFrom } from "../../test-support/generate-movements.js";
import { riskRefusedAt } from "../execution/refused-takeoff.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { GeneratedMovement, RefusedRisk } from "./catalogue.js";
import type { BodyHarm } from "./step-harm.js";

const ORIGIN: Cell = { x: 0, y: 63, z: 0 };
const SOLID = { stateId: 1 } as const;
const TREAD = { stateId: 1, traits: { safeToBreak: true } } as const;
const AIR = { stateId: 0 } as const;
const LAVA = { stateId: 10, collisionShapes: [], traits: { empty: true, liquid: "lava" as const, safeToBreak: false } };
const WATER = { stateId: 11, collisionShapes: [], traits: { empty: true, liquid: "water" as const, liquidSource: true, safeToBreak: false } };
const BOTTOM = 35;

/** A body with lava hit plus burn 19 and 20 health at most, nothing accepted; `margin` is health over the danger line. */
function body(margin: number, accepted = 0): BodyHarm {
  return { rule: { safe: 3, multiplier: 1 }, margin, lavaDamage: 19, maxHealth: 20, accepted };
}
/** Health 1 against a danger line of 8, and health 20 against it. */
const HURT = body(-7);
const WELL = body(12);

/** Ground whose top block is `depth(x)` below the takeoff floor (y 62), open above it. */
function ground(depth: (x: number) => number): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -3; x <= 8; x += 1)
    for (let z = -2; z <= 2; z += 1)
      for (let y = BOTTOM; y <= 67; y += 1) world.load({ x, y, z }, y <= 62 - depth(x) ? SOLID : AIR);
  return world;
}
/** Ground with the depth of each named column, level elsewhere. */
const pits = (depths: Record<number, number>) => ground((x) => depths[x] ?? 0);
/** Puts `block` in the top cells of column x under the takeoff floor, from depth `from` down `cells` cells. */
function pool(world: MemoryWorld, x: number, from: number, cells: number, block: typeof LAVA | typeof WATER): MemoryWorld {
  for (let z = -2; z <= 2; z += 1) for (let i = 0; i < cells; i += 1) world.load({ x, y: 62 - from - i, z }, block);
  return world;
}

interface Offer { readonly movement: GeneratedMovement | undefined; readonly refused: readonly RefusedRisk[] }

/** The movement of `kind` to `to`, and what the catalogue refused there. */
function offer(world: MemoryWorld, kind: string, to: Cell, harm: BodyHarm | null, policy: GenerateOptions["policy"] = {}): Offer {
  const refused: RefusedRisk[] = [];
  const movements = generateFrom(world, ORIGIN, {
    policy: { ...(harm && { bodyHarm: harm }), ...policy },
    refusedRisk: (risk) => refused.push(risk),
  });
  const at = (cell: Cell) => cell.x === to.x && cell.y === to.y && cell.z === to.z;
  return {
    movement: movements.find((movement) => movement.step.kind === kind && at(movement.step.to)),
    refused: refused.filter((risk) => at(risk.landing)),
  };
}
const JUMP = { x: 2, y: 63, z: 0 };
const jumpOver = (depth: number, harm: BodyHarm | null) => offer(pits({ 1: depth }), "jump", JUMP, harm);

const LAVA_PRICE = 100;
/** The price of the jump or drop to `to`, with lava touching the body in column `touching` only. */
function lavaMissPrice(world: MemoryWorld, kind: string, to: Cell, touching: number | null) {
  return offer(world, kind, to, WELL, { touchesLava: (x) => x === touching, riskLavaPrice: () => LAVA_PRICE })
    .movement?.step.cost.hazardPenalty;
}

test("a miss into lava pays no price of its own where the takeoff or the landing already touches lava", () => {
  const gap = () => pool(pits({ 1: 2 }), 1, 1, 1, LAVA);
  assert.equal(lavaMissPrice(gap(), "jump", JUMP, null), LAVA_PRICE);
  for (const touching of [0, 2]) assert.equal(lavaMissPrice(gap(), "jump", JUMP, touching), 0, `jump, x ${touching}`);
  const shore = () => pool(ground((x) => (x >= 1 ? 1 : 0)), 2, 1, 1, LAVA);
  const landing = { x: 1, y: 62, z: 0 };
  // A drop carries its own hazard tick beside any lava price.
  assert.equal(lavaMissPrice(shore(), "drop", landing, null), LAVA_PRICE + 1);
  for (const touching of [0, 1]) assert.equal(lavaMissPrice(shore(), "drop", landing, touching), 1, `drop, x ${touching}`);
});

test("a hurt body takes a one-deep jump free, and is refused a two-deep and a three-deep one", () => {
  const one = jumpOver(1, HURT);
  assert.ok(one.movement);
  assert.equal(one.movement.step.risk, undefined);
  assert.deepEqual(one.refused, []);
  const two = jumpOver(2, HURT);
  assert.equal(two.movement, undefined);
  assert.deepEqual(two.refused, [{ blocks: 3, damage: 1, landing: JUMP, kind: "fall" }]);
  assert.equal(jumpOver(3, HURT).refused[0]?.damage, 2);
});

test("a full body takes a twelve-deep jump with its risk and no price, and is refused a thirteen-deep one", () => {
  const twelve = jumpOver(12, WELL).movement;
  assert.ok(twelve);
  assert.deepEqual(twelve.step.risk, { blocks: 13, damage: 11, kind: "fall" });
  assert.equal(twelve.step.cost.hazardPenalty, 0);
  const thirteen = jumpOver(13, WELL);
  assert.equal(thirteen.movement, undefined);
  assert.equal(thirteen.refused[0]?.damage, 12);
  const unweighed = jumpOver(13, null).movement;
  assert.ok(unweighed, "with no body harm weighed the jump is offered as before");
  assert.equal(unweighed.step.risk, undefined);
});

test("a lava gap is priced for a full body and refused for one at its line", () => {
  const lavaGap = () => pool(pits({ 1: 3 }), 1, 2, 1, LAVA);
  const well = offer(lavaGap(), "jump", JUMP, WELL).movement;
  assert.ok(well);
  assert.equal(well.step.risk?.kind, "lava");
  assert.equal(well.step.cost.hazardPenalty, 100);
  const hurt = offer(lavaGap(), "jump", JUMP, body(-5));
  assert.equal(hurt.movement, undefined);
  assert.deepEqual(hurt.refused.map(({ kind, damage }) => ({ kind, damage })), [{ kind: "lava", damage: 19 }]);
  const waived = offer(lavaGap(), "jump", JUMP, WELL, { riskLavaPrice: () => 0 }).movement;
  assert.equal(waived?.step.cost.hazardPenalty, 0, "a search whose lava price is waived adds none");
});

test("a lava miss keeps the fall the same jump could also end in, from another column or beside its landing", () => {
  // Lava three deep under the gap, and a twelve-deep dry column past the landing.
  const column = offer(pool(pits({ 1: 3, 3: 10 }), 1, 2, 1, LAVA), "jump", JUMP, WELL).movement;
  assert.equal(column?.step.risk?.kind, "lava");
  assert.equal(column?.step.risk?.fall, 9);
  const beside = offer(pits({ 1: 6 }), "jump", JUMP, WELL, { touchesLava: (x) => x === 2 }).movement;
  assert.deepEqual([beside?.step.risk?.kind, beside?.step.risk?.fall], ["lava", 5]);
  // No second fall, no second number.
  assert.equal(offer(pool(pits({ 1: 3 }), 1, 2, 1, LAVA), "jump", JUMP, WELL).movement?.step.risk?.fall, undefined);
});

test("a fall that needs the consent, beside a lava miss, is named and accepted at the larger of the two numbers", () => {
  // Two over the line: the nine-point fall needs the consent and the lava (19) is only priced. Lava under the gap and the
  // deep column past the landing, then the other way round.
  const worlds = [pool(pits({ 1: 3, 3: 10 }), 1, 2, 1, LAVA), pool(pits({ 1: 10, 3: 3 }), 3, 2, 1, LAVA)];
  const live = { health: 10, criticalHealth: 8, budget: 2, rule: { safe: 3, multiplier: 1 }, maxHealth: 20 };
  for (const world of worlds) {
    const refused = offer(world, "jump", JUMP, body(2, 9));
    assert.equal(refused.movement, undefined, "a consent for the fall does not cover the lava");
    assert.equal(refused.refused[0]?.damage, 19);
    const risk = offer(world, "jump", JUMP, body(2, 19)).movement?.step.risk;
    assert.deepEqual([risk?.kind, risk?.damage, risk?.needsAccepted], ["fall", 19, true]);
    assert.equal(riskRefusedAt(live, risk, 9), true);
    assert.equal(riskRefusedAt(live, risk, 19), false);
  }
  // A fall that needs no consent stays beside a lava miss as before.
  assert.equal(offer(worlds[0]!, "jump", JUMP, WELL).movement?.step.risk?.damage, 19);
});

test("a landing beside lava counts as lava for a body at its line, and adds no second price", () => {
  const touchesLava = (x: number) => x === 2;
  const policy = { touchesLava };
  assert.deepEqual(offer(pits({ 1: 1 }), "jump", JUMP, body(0), policy).refused.map((risk) => risk.kind), ["lava"]);
  assert.equal(offer(pits({ 1: 1 }), "jump", JUMP, WELL, policy).movement?.step.cost.hazardPenalty, 0);
});

test("a consent for the fall does not cover the lava beside the landing", () => {
  const byLava = { touchesLava: (x: number) => x === 2 };
  for (const accepted of [0, 2]) {
    const got = offer(pits({ 1: 3 }), "jump", JUMP, body(-7, accepted), byLava);
    assert.equal(got.movement, undefined);
    assert.deepEqual(got.refused.map(({ kind, damage }) => ({ kind, damage })), [{ kind: "lava", damage: 19 }]);
  }
});

test("an accepted jump over lava pays the lava price and 100 a point", () => {
  const movement = offer(pool(pits({ 1: 3 }), 1, 2, 1, LAVA), "jump", JUMP, body(-5, 19)).movement;
  assert.equal(movement?.step.risk?.needsAccepted, true);
  assert.equal(movement?.step.cost.hazardPenalty, 2000);
});

test("a certain drop is not weighed again: a bucket drop onto flat ground with the next column one lower is offered", () => {
  const got = offer(pits({ 1: 14, 2: 15, 3: 15 }), "bucket_drop", { x: 1, y: 49, z: 0 }, WELL, { maximumBucketDrop: 80 });
  assert.ok(got.movement);
  assert.deepEqual(got.refused, []);
});

test("water under a gap breaks the fall", () => {
  const movement = offer(pool(pits({ 1: 10 }), 1, 8, 2, WATER), "jump", JUMP, HURT).movement;
  assert.ok(movement);
  assert.equal(movement.step.risk, undefined);
});

test("an accepted jump is offered at its price and says it needed the consent", () => {
  const movement = jumpOver(3, body(-7, 2)).movement;
  assert.deepEqual(movement?.step.risk, { blocks: 4, damage: 2, kind: "fall", needsAccepted: true });
  assert.equal(movement?.step.cost.hazardPenalty, 200);
  assert.equal(jumpOver(4, body(-7, 2)).movement, undefined, "three points are past the two accepted");
});

test("the worst column of a jump is weighed, the open one past its landing included and a walled one not", () => {
  assert.equal(offer(pits({ 1: 2, 2: 6 }), "sprint_jump", { x: 3, y: 63, z: 0 }, HURT).refused[0]?.damage, 5);
  assert.equal(offer(pits({ 1: 1, 3: 6 }), "jump", JUMP, HURT).refused[0]?.damage, 5);
  const walled = pits({ 1: 1, 3: 6 });
  walled.load({ x: 3, y: 63, z: 0 }, SOLID);
  assert.ok(offer(walled, "jump", JUMP, HURT).movement);
});

const DROP = { x: 1, y: 60, z: 0 };
const TREAD_CELL = { x: 1, y: 62, z: 0 };
/** A tread to be dug east of the takeoff, with a deep column past it. */
function dugTread(): MemoryWorld {
  const world = pits({ 2: 8, 3: 8 });
  for (let z = -2; z <= 2; z += 1) world.load({ x: 1, y: 62, z }, TREAD);
  return world;
}

test("each form of drop is weighed by the open column past its landing", () => {
  const forms = [
    { form: "a dry drop", world: pits({ 1: 3, 2: 6, 3: 6 }), to: DROP, harm: HURT, damage: 3 },
    { form: "into water", world: pool(pits({ 1: 5, 2: 8 }), 1, 2, 2, WATER), to: DROP, harm: HURT, damage: 5 },
    { form: "into deep water past the dry reach", world: pool(pits({ 1: 10, 2: 15 }), 1, 7, 2, WATER), to: { x: 1, y: 55, z: 0 }, harm: WELL, damage: 12 },
    { form: "onto a dug tread", world: dugTread(), to: TREAD_CELL, harm: HURT, damage: 5 },
  ];
  for (const { form, world, to, harm, damage } of forms) {
    const got = offer(world, "drop", to, harm);
    assert.equal(got.movement, undefined, form);
    assert.deepEqual(got.refused.map((risk) => risk.damage), [damage], form);
  }
  assert.ok(offer(pits({ 1: 3, 2: 3 }), "drop", DROP, HURT).movement, "level ground past the drop");
  assert.ok(offer(dugTread(), "drop", TREAD_CELL, null).movement, "the tread is a move at all");
});
