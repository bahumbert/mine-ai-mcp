import assert from "node:assert/strict";
import test from "node:test";
import { LAVA_SPREAD_ESCAPE_COST } from "../orchestration/escape-policy.js";
import type { PolicyDecision } from "./policy.js";
import { type BodyHarm, lavaPrice, priceLavaStep, refusesRisk } from "./step-harm.js";

const RULE = { safe: 3, multiplier: 1 };

/** A body at 20 health with a danger line of 8 (margin 12), lava hit plus burn 19, nothing accepted. */
function body(overrides: Partial<BodyHarm> = {}): BodyHarm {
  return { rule: RULE, margin: 12, lavaDamage: 19, accepted: 0, ...overrides };
}

test("a lava stretch costs 100 ticks a point below the cap", () => {
  assert.equal(lavaPrice(3), 300);
});

test("a lava stretch costs the escape's lava price at the cap and beyond it", () => {
  assert.equal(lavaPrice(4), LAVA_SPREAD_ESCAPE_COST, "4 points is the cap exactly");
  assert.equal(lavaPrice(19), LAVA_SPREAD_ESCAPE_COST, "the burn of 19 points is capped");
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
