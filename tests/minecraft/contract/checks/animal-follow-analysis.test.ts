// Each test plants what the review of b1 showed the first assay accepting (task-review B3-B7), and the boundary on each side of a limit.
import assert from "node:assert/strict";
import test from "node:test";
import { PEN_CENTRE, PEN_GATE } from "./animal-pen-geometry.ts";
import {
  NEAR, closingBy, cornerRoute, gatePassage, leftFloor, legOutcome, longestStill, paceWindow, rangeOutcome, sinceAge, stopAfterSwitch, summarise, summariseLegs, walkRoute,
  type Reading, type Sample,
} from "./animal-follow-analysis.ts";

const sample = (age: number, x: number, z: number, bot = { x: 0, z: 0 }): Sample =>
  ({ age, mob: { x, y: -60, z }, bot: { x: bot.x, y: -60, z: bot.z } });
const point = (x: number, z: number, y = -60) => ({ x, y, z });
const reading = (tick: number, bot: [number, number], mob: [number, number]): Reading => ({ tick, bot: point(...bot), mob: point(...mob) });

test("range: a follower that was near before it had the food is not the food's", () => {
  const outcome = rangeOutcome({ requested: 6, startGap: 6, control: [sample(0, 2, 0), sample(20, 1, 0)], trial: [sample(40, 1, 0)], foodAge: 30 });
  assert.equal(outcome.came, true);
  assert.equal(outcome.attributed, false);
  assert.match(outcome.invalid!, /before it had the food/);
});

test("range: a start gap that is not the requested one is invalid, within 0.6 it is not", () => {
  const trial = [sample(60, 2, 0)];
  assert.match(rangeOutcome({ requested: 12, startGap: 8, control: [], trial, foodAge: 20 }).invalid!, /start gap 8\.00/);
  assert.equal(rangeOutcome({ requested: 12, startGap: 12.6, control: [], trial, foodAge: 20 }).invalid, undefined);
  assert.match(rangeOutcome({ requested: 12, startGap: 12.61, control: [], trial, foodAge: 20 }).invalid!, /start gap/);
});

test("range: coming within 3 is counted at the boundary, with the age window of the food, not a sharp cutoff", () => {
  const near = rangeOutcome({ requested: 9, startGap: 9, control: [sample(10, 9, 0)], trial: [sample(100, NEAR, 0)], foodAge: 20 });
  assert.equal(near.attributed, true);
  assert.deepEqual(near.ticks, { min: 61, max: 99 });
  const far = rangeOutcome({ requested: 9, startGap: 9, control: [], trial: [sample(100, NEAR + 0.001, 0)], foodAge: 20 });
  assert.equal(far.came, false);
  assert.equal(far.ticks, null);
  assert.equal(far.attributed, false);
});

const closing = [sample(0, 6, 0), sample(20, 5.5, 0), sample(40, 5, 0), sample(60, 4.5, 0)];

test("stop: a follower that was already standing at its distance is no stop (the first assay passed it)", () => {
  const still = [sample(0, 2.8, 0), sample(30, 2.8, 0.01), sample(60, 2.8, 0.01)];
  assert.match(stopAfterSwitch(still, 60, 100).invalid!, /not closing/);
});

test("stop: the follower that goes on closing after the switch is told by its shrink and a delay, a later wander is not the delay", () => {
  const after = [sample(70, 4.2, 0), sample(80, 4, 0), sample(90, 4, 0.5), sample(100, 4, 1)];
  const outcome = stopAfterSwitch([...closing, ...after], 60, 100);
  assert.equal(outcome.invalid, undefined);
  assert.equal(outcome.distanceAtSwitch, 4.5);
  assert.equal(outcome.shrink, 0.5);
  assert.deepEqual(outcome.delay, { min: 1, max: 39 });
  assert.equal(outcome.stopDistance, 4);
  assert.equal(outcome.laterMoves, 2);
  assert.equal(outcome.censored, false);
});

test("stop: a follower still coming at the end of the window is censored, not stopped", () => {
  const outcome = stopAfterSwitch([...closing, sample(100, 4, 0), sample(150, 3.6, 0), sample(158, 3.3, 0)], 60, 100);
  assert.equal(outcome.censored, true);
  assert.equal(outcome.stopDistance, null);
});

test("stop: a follower that never moves toward the bot again stopped at once, a look packet is no movement", () => {
  const outcome = stopAfterSwitch([...closing, sample(80, 4.5, 0), sample(90, 4.5, 0)], 60, 100);
  assert.equal(outcome.shrink, 0);
  assert.deepEqual(outcome.delay, { min: 0, max: 19 });
  assert.equal(outcome.stopDistance, 4.5);
});

test("stop: the shrink is how much nearer than at the switch, from either side of 1 block", () => {
  const stops = (x: number) => stopAfterSwitch([...closing, sample(70, x, 0)], 60, 100).shrink;
  assert.ok(Math.abs(stops(3.5) - 1) < 1e-9);
  assert.ok(stops(3.49) > 1);
  assert.ok(stops(3.51) < 1);
});

const route = (from: [number, number], to: [number, number], steps: number) => Array.from({ length: steps + 1 }, (_, i) =>
  point(from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps));

test("walk: a walk of 8 blocks in 37 client ticks along the route is a walk", () => {
  const verdict = walkRoute(route([-3.5, 0.5], [4.5, 0.5], 37), point(-3.5, 0.5), point(4.5, 0.5));
  assert.equal(verdict.valid, true);
});

test("walk: a jump to the end, a route one block off and a forced step are not walks", () => {
  const jump = walkRoute([point(-3.5, 0.5), point(4.5, 0.5)], point(-3.5, 0.5), point(4.5, 0.5));
  assert.match(jump.reasons.join(), /no walk/);
  const off = walkRoute(route([-3.5, 1.5], [4.5, 1.5], 37), point(-3.5, 0.5), point(4.5, 0.5));
  assert.match(off.reasons.join(), /left the route by 1\.00/);
  const forced = [...route([-3.5, 0.5], [0.5, 0.5], 18), ...route([4.5, 0.5], [4.5, 0.5], 1)];
  assert.match(walkRoute(forced, point(-3.5, 0.5), point(4.5, 0.5)).reasons.join(), /step of 4\.00/);
});

test("walk: stopping short of the end and walking back are not the leg", () => {
  assert.match(walkRoute(route([-3.5, 0.5], [3, 0.5], 30), point(-3.5, 0.5), point(4.5, 0.5)).reasons.join(), /did not reach/);
  const back = [...route([-3.5, 0.5], [4.5, 0.5], 37), ...route([4.5, 0.5], [4.3, 0.5], 2)];
  assert.match(walkRoute(back, point(-3.5, 0.5), point(4.5, 0.5)).reasons.join(), /went back/);
});

const goodRoute = walkRoute(route([-3.5, 0.5], [4.5, 0.5], 37), point(-3.5, 0.5), point(4.5, 0.5));

test("leg: a follower already near at the arrival is a witnessed zero catch-up, not a missing value", () => {
  const leg = legOutcome({
    start: reading(100, [-3.5, 0.5], [-5.5, 0.5]), arrival: reading(137, [4.5, 0.5], [2.5, 0.5]), near: null,
    settled: reading(177, [4.5, 0.5], [2.4, 0.5]), route: goodRoute, length: 8,
  });
  assert.equal(leg.invalid, undefined);
  assert.deepEqual(leg.catchUp, { kind: "already-near", ticks: 0 });
  assert.equal(leg.walkTicks, 37);
  assert.ok(Math.abs(leg.standOff! - 2.1) < 1e-9);
  assert.ok(Math.abs(leg.cowMoved - 8) < 1e-9);
  assert.ok(leg.cowPace!.min < 8 / 37 && leg.cowPace!.max > 8 / 37);
});

test("leg: a lagging follower is caught up by the server's ticks from the arrival, one that never comes is censored", () => {
  const input = {
    start: reading(100, [-3.5, 0.5], [-5.5, 0.5]), arrival: reading(137, [4.5, 0.5], [-1.5, 0.5]), settled: null, route: goodRoute, length: 8,
  };
  assert.deepEqual(legOutcome({ ...input, near: reading(152, [4.5, 0.5], [1.6, 0.5]) }).catchUp, { kind: "ticks", ticks: 15 });
  assert.deepEqual(legOutcome({ ...input, near: null }).catchUp, { kind: "censored", ticks: null });
  assert.equal(legOutcome({ ...input, near: null }).standOff, null);
});

test("leg: the bot the server finds one block off its route, or a walk that is not the route, is no leg", () => {
  const input = { start: reading(100, [-3.5, 0.5], [-5.5, 0.5]), near: null, settled: null, length: 8 };
  assert.match(legOutcome({ ...input, arrival: reading(137, [3.5, 0.5], [2, 0.5]), route: goodRoute }).invalid!, /7\.00 blocks/);
  const jumped = walkRoute([point(-3.5, 0.5), point(4.5, 0.5)], point(-3.5, 0.5), point(4.5, 0.5));
  assert.match(legOutcome({ ...input, arrival: reading(137, [4.5, 0.5], [2, 0.5]), route: jumped }).invalid!, /not the route/);
});

const wall = { minX: 0, maxX: 1, minZ: -3, maxZ: 2 };

test("corner: the follower that goes round the north end of the wall crosses the line beyond it, with its path and pace", () => {
  const samples = [sample(0, -3.5, -0.5), sample(40, -3.5, -2.5), sample(60, -2, -3.5), sample(90, 0.5, -3.8), sample(120, 2, -3.5), sample(160, 3, -1)];
  const outcome = cornerRoute(samples, wall);
  assert.equal(outcome.invalid, undefined);
  assert.equal(outcome.passedAt?.end, "north");
  assert.ok(outcome.passedAt!.z < wall.minZ);
  assert.ok(outcome.detour > 1);
  assert.ok(outcome.movingPace!.min < outcome.movingPace!.max);
});

test("corner: a straight chase through the wall, and one that stands in it, are not a corner", () => {
  const through = cornerRoute([sample(0, -3.5, -0.5), sample(40, 3.5, -0.5)], wall);
  assert.match(through.invalid!, /inside the wall/);
  const stood = cornerRoute([sample(0, -3.5, -0.5), sample(20, 0.5, -0.5), sample(40, 3.5, -0.5)], wall);
  assert.match(stood.invalid!, /stood in the wall/);
  assert.match(cornerRoute([sample(0, -3.5, -0.5), sample(40, -2, -3.5)], wall).invalid!, /never crossed/);
});

test("corner: crossing the line at the wall's end is a pass on the cell side, the wall's ends are the boundary", () => {
  assert.equal(cornerRoute([sample(0, -1, -3.01), sample(20, 2, -3.01)], wall).passedAt?.end, "north");
  assert.match(cornerRoute([sample(0, -1, -2.99), sample(20, 2, -2.99)], wall).invalid!, /inside the wall/);
  assert.equal(cornerRoute([sample(0, -1, 2.01), sample(20, 2, 2.01)], wall).passedAt?.end, "south");
});

const centre = point(PEN_CENTRE[0], PEN_CENTRE[2], PEN_CENTRE[1]);
const gate = point(PEN_GATE[0], PEN_GATE[2], PEN_GATE[1]);
const pen = { gate, centre };

test("gate: the cow that crosses the doorway plane in the aperture and ends inside the centre line passed, timed from the food", () => {
  const samples = [sample(100, 0.5, -6.5), sample(140, 0.5, -3.5), sample(160, 0.5, -1.2), sample(170, 0.5, 0.2)];
  const outcome = gatePassage(samples, pen, 90);
  assert.equal(outcome.passed, true);
  assert.equal(outcome.crossedAge, 160);
  assert.deepEqual(outcome.ticks, { min: 51, max: 89 }, "the first sample inside the centre line (z -1.2) is at age 160");
});

test("gate: an animal that is inside without a doorway crossing, or that jumped there, did not pass (the first assay passed both)", () => {
  const overTheFence = [sample(100, 0.5, -6.5), sample(120, 2.5, -4.5), sample(140, 3.5, -2.5), sample(150, 2.4, -0.5)];
  assert.match(gatePassage(overTheFence, pen, 90).invalid!, /without crossing the doorway/);
  assert.match(gatePassage([sample(100, 0.5, -6.5), sample(120, 0.5, 0.5)], pen, 90).invalid!, /moved 7\.0 blocks/);
  assert.match(gatePassage([sample(100, 0.5, 0.5)], pen, 90).invalid!, /started inside/);
});

test("gate: crossing beside the aperture or ending on the outer side is not a passage", () => {
  assert.equal(gatePassage([sample(100, 1.6, -2.5), sample(120, 1.6, -0.5)], pen, 90).crossedAge, null);
  const stops = gatePassage([sample(100, 0.5, -3), sample(120, 0.5, -1.6)], pen, 90);
  assert.equal(stops.passed, false);
  assert.equal(stops.invalid, undefined);
});

test("summary: zeros, missing values and valid values stay apart", () => {
  const summary = summarise([0, 15, null, 7, 0, null]);
  assert.deepEqual({ n: summary.n, valid: summary.valid, zeros: summary.zeros, censored: summary.censored, min: summary.min, max: summary.max }, { n: 6, valid: 4, zeros: 2, censored: 2, min: 0, max: 15 });
  assert.deepEqual(summary.values, [0, 0, 7, 15]);
  assert.deepEqual(summarise([null]), { n: 1, valid: 0, zeros: 0, censored: 1, min: null, max: null, values: [] });
});

test("still span: holds in one block add up, a new block starts again", () => {
  assert.equal(longestStill([{ block: "a", ticks: 100 }, { block: "a", ticks: 200 }, { block: "b", ticks: 250 }]), 300);
  assert.equal(longestStill([{ block: "a", ticks: 100 }, { block: "b", ticks: 100 }, { block: "a", ticks: 100 }]), 100);
});

test("floor: a follower on the floor's last block is on it, one past its edge or its far side is not", () => {
  const floor = { minX: -6, maxX: 7, minZ: -6, maxZ: 7 };
  assert.equal(leftFloor([sample(0, 6.99, 6.99), sample(1, -6, -6)], floor), undefined);
  assert.match(leftFloor([sample(0, 0, 0), sample(1, 7, 0)], floor)!, /left the prepared floor at 7\.00,0\.00/);
  assert.match(leftFloor([sample(0, 0, -6.01)], floor)!, /left the prepared floor/);
});

test("closing: a follower closing by a block with its last step toward the bot is on its way, one standing at its distance is not", () => {
  assert.equal(closingBy([sample(0, 6, 0), sample(20, 5, 0)], 1), true);
  assert.equal(closingBy([sample(0, 6, 0), sample(20, 5.01, 0)], 1), false);
  assert.equal(closingBy([sample(0, 6, 0), sample(20, 4.5, 0), sample(30, 4.5, 0.5)], 1), false, "the last step went round");
  assert.equal(closingBy([sample(0, 6, 0)], 1), false);
});

const legInput = { start: reading(100, [-3.5, 0.5], [-5.5, 0.5]), arrival: reading(137, [4.5, 0.5], [-1.5, 0.5]), settled: reading(177, [4.5, 0.5], [2.4, 0.5]), length: 8 };

test("summary of legs: an invalid leg's values stay out of every series, and are counted", () => {
  const good = legOutcome({ ...legInput, near: reading(152, [4.5, 0.5], [1.6, 0.5]), route: goodRoute });
  const jumped = walkRoute([point(-3.5, 0.5), point(4.5, 0.5)], point(-3.5, 0.5), point(4.5, 0.5));
  const bad = legOutcome({ ...legInput, near: reading(130, [4.5, 0.5], [1.6, 0.5]), route: jumped });
  assert.ok(bad.invalid !== undefined);
  const summary = summariseLegs([good, bad, { threw: "the server stalled" }]);
  assert.deepEqual(summary.legs, { n: 3, valid: 1, invalid: 2, threw: 1 });
  assert.deepEqual(summary.catchUpTicks.values, [15]);
  assert.equal(summary.catchUpTicks.valid, 1);
  assert.equal(summary.catchUpTicks.censored, 2);
  assert.equal(summary.standOff.valid, 1);
  assert.equal(summary.cowPaceMax.valid, 1);
});

test("samples since an age start at the follower's last position before it", () => {
  const all = [sample(0, 1, 0), sample(20, 2, 0), sample(40, 3, 0)];
  assert.deepEqual(sinceAge(all, 30).map(({ age }) => age), [20, 40]);
  assert.deepEqual(sinceAge(all, 20).map(({ age }) => age), [0, 20, 40]);
  assert.deepEqual(sinceAge(all, 0).map(({ age }) => age), [0, 20, 40]);
});

// each limit of the analysis, a case on each side of it (T10): flipping a limit turns one of the two red
const walkAlong = (step: number) => Array.from({ length: Math.ceil(8 / step) + 1 }, (_, i) => point(-3.5 + i * step, 0.5));
const legFrom = point(-3.5, 0.5);
const legTo = point(4.5, 0.5);
const bounds: { limit: string; inside: () => unknown; outside: () => unknown }[] = [
  { limit: "WALK_STEP_MAX 0.35", inside: () => walkRoute(walkAlong(0.349), legFrom, legTo).valid, outside: () => !walkRoute(walkAlong(0.351), legFrom, legTo).valid },
  { limit: "ROUTE_OFF_MAX 0.6", inside: () => walkRoute(route([-3.5, 1.09], [4.5, 1.09], 37), legFrom, legTo).valid, outside: () => !walkRoute(route([-3.5, 1.11], [4.5, 1.11], 37), legFrom, legTo).valid },
  { limit: "ARRIVAL_SHORT_MAX 0.4", inside: () => walkRoute(route([-3.5, 0.5], [4.11, 0.5], 37), legFrom, legTo).valid, outside: () => !walkRoute(route([-3.5, 0.5], [4.09, 0.5], 37), legFrom, legTo).valid },
  { limit: "LEG_TOLERANCE 0.5", inside: () => legOutcome({ ...legInput, arrival: reading(137, [4.01, 0.5], [2, 0.5]), near: null, route: goodRoute }).invalid === undefined,
    outside: () => legOutcome({ ...legInput, arrival: reading(137, [3.99, 0.5], [2, 0.5]), near: null, route: goodRoute }).invalid !== undefined },
  { limit: "JUMP 3", inside: () => gatePassage([sample(100, 0.5, -6.5), sample(120, 0.5, -3.51)], pen, 90).invalid === undefined,
    outside: () => /moved 3\.0/.test(gatePassage([sample(100, 0.5, -6.5), sample(120, 0.5, -3.49)], pen, 90).invalid ?? "") },
  { limit: "CLOSING_MIN 0.3", inside: () => stopAfterSwitch([sample(0, 6, 0), sample(60, 5.69, 0)], 60, 100).invalid === undefined,
    outside: () => stopAfterSwitch([sample(0, 6, 0), sample(60, 5.71, 0)], 60, 100).invalid !== undefined },
  { limit: "CLOSING_LOOK_BACK 60", inside: () => stopAfterSwitch([sample(40, 6, 0), sample(100, 5.5, 0)], 100, 100).invalid === undefined,
    outside: () => stopAfterSwitch([sample(39, 6, 0), sample(100, 5.5, 0)], 100, 100).invalid !== undefined },
  { limit: "DIRECTED_STEP 0.05", inside: () => stopAfterSwitch([...closing, sample(70, 4.449, 0)], 60, 100).stopDistance === 4.449,
    outside: () => stopAfterSwitch([...closing, sample(70, 4.451, 0)], 60, 100).stopDistance === 4.5 },
  { limit: "censoring at the window less 20", inside: () => !stopAfterSwitch([...closing, sample(139, 4, 0)], 60, 100).censored, outside: () => stopAfterSwitch([...closing, sample(140, 4, 0)], 60, 100).censored },
  { limit: "pace span over the resolution", inside: () => paceWindow(1, 0, 20, 19) !== null, outside: () => paceWindow(1, 0, 19, 19) === null },
  { limit: "pace span over two readings", inside: () => legOutcome({ ...legInput, arrival: reading(105, [4.5, 0.5], [2, 0.5]), near: null, route: goodRoute }).cowPace !== null,
    outside: () => legOutcome({ ...legInput, arrival: reading(104, [4.5, 0.5], [2, 0.5]), near: null, route: goodRoute }).cowPace === null },
];
for (const { limit, inside, outside } of bounds) {
  test(`bound ${limit}: a case on each side`, () => {
    assert.ok(inside(), "the case inside the limit is accepted");
    assert.ok(outside(), "the case beyond the limit is refused");
  });
}
