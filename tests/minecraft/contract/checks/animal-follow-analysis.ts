// What the animal-follow assay concludes from what it saw: pure functions on plain observations, so each false positive
// of the review (a look-only packet, a jump to the end, a straight chase past a fence) has a unit test.
import { ageWindow } from "./animal-feed-love.ts";
import { gatePlaneCrossing, insidePenCentreLine, type Point } from "./animal-pen-geometry.ts";
import { READING_TICKS } from "./server-tick-marks.ts";

/** The follower's own reach, in blocks: "comes" means within this of the bot (plan task b1). */
export const NEAR = 3;
/** The client's world age comes one packet per 20 ticks, so an age it holds is up to this many ticks old: every window of ages is wider by it on each side (`ageWindow`, `afterServerTicks`). */
export const AGE_STALE = 19;
/** A start gap may differ from the requested one by this much (the server nudges a summoned mob a tick later). */
const START_GAP_TOLERANCE = 0.6;
/** The distance a tempted follower keeps from the bot, and how far a stop may differ from it and still be that stand-off (facts `animal-farm.md` "Tempt and follow": 2.11 in 60 of 60 readings; the band is plan b1c item 5's). */
export const STAND_OFF = 2.11;
export const STAND_OFF_BAND = 0.15;
/** A cow that closed on the bot by this much in a gate trial was tempted (plan b1c item 2); one that did not is an invalid trial, never a gate miss. */
const TEMPTED_BY = 1;
/** Whether a measured start gap is the requested one (retaken otherwise, plan b1c item 4). */
export const startGapOk = (gapBlocks: number, requested: number): boolean => Math.abs(gapBlocks - requested) <= START_GAP_TOLERANCE;
/** A follower has to have closed by this much before the food leaves the hand, or the stop is not a stop of a following: 1 block (plan b1d's "1-block limit"; the b1c closing was 0.3, too loose to tell a stroll from a following). */
const CLOSING_MIN = 1;
/**
 * The control strolls' 90th percentile of how much nearer a food-gone cow came, at 10 tps (facts `animal-farm.md`, "Tempt and follow": 1.26; 5.03 at 20 tps). A dirt row
 * nearer than this and stopped in the band was following. **Open (unverified):** the rule is rate-blind (no rate reaches `stopProblems`), so at 20 tps it uses the 10-tps
 * value; and the shrink is measured from the switch (about 4.5 blocks out) while the control's nearerBy is from its 6.0 start, so the two are not one quantity.
 */
export const STROLL_NEARER_P90 = 1.26;
/** A position change that brings the follower this much nearer is directed at the bot, a smaller one is a wobble. */
const DIRECTED_STEP = 0.05;
/** A step of the follower this long between two position packets is no walking (a teleport or a missed run of packets). */
const JUMP = 3;
/** The bot walks 0.22 blocks a client tick; a step past this is a forced position update, not a walk. */
const WALK_STEP_MAX = 0.35;
const ROUTE_OFF_MAX = 0.6;
/** The bot lifts the key a little before the end (it glides on), so a walk that ends this far short of the end still reached it. */
const ARRIVAL_SHORT_MAX = 0.4;
/** The longest leg length the bot may walk and be a leg of 8 blocks (server positions). */
const LEG_TOLERANCE = 0.5;

/** The follower and the bot as the client saw them at one position packet of the follower, `age` the world age the client held then (up to 19 ticks stale). */
export interface Sample { readonly age: number; readonly mob: Point; readonly bot: Point }
/** What the server said at one tick: its game time, the bot's feet and the follower's position, asked in one batch. */
export interface Reading { readonly tick: number; readonly bot: Point; readonly mob: Point }
export interface Window { readonly min: number; readonly max: number }

export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const gap = (sample: Sample): number => distance(sample.mob, sample.bot);

export function firstWithin(samples: readonly Sample[], radius: number): Sample | undefined {
  return samples.find((sample) => gap(sample) <= radius);
}

export function closestGap(samples: readonly Sample[]): number {
  return samples.reduce((least, sample) => Math.min(least, gap(sample)), Number.POSITIVE_INFINITY);
}

/** The samples from the last one held before `age` on: where the follower stood when the food came, then what it did after. */
export function sinceAge(samples: readonly Sample[], age: number): Sample[] {
  let start = 0;
  samples.forEach((sample, index) => { if (sample.age < age) start = index; });
  return samples.slice(start);
}

/** Where the follower left the prepared floor (it may fall, or wander off the course), or undefined when every sample is on it. */
export function leftFloor(samples: readonly Sample[], floor: Box): string | undefined {
  const off = samples.find(({ mob }) => mob.x < floor.minX || mob.x >= floor.maxX || mob.z < floor.minZ || mob.z >= floor.maxZ);
  return off === undefined ? undefined : `the animal left the prepared floor at ${off.mob.x.toFixed(2)},${off.mob.z.toFixed(2)}`;
}

/** The follower has closed on the bot by `blocks` since its first sample and its last step was toward the bot: it is on its way, not standing at its distance. */
export function closingBy(samples: readonly Sample[], blocks: number): boolean {
  const first = samples[0], previous = samples.at(-2), last = samples.at(-1);
  return first !== undefined && previous !== undefined && last !== undefined &&
    gap(first) - gap(last) >= blocks && gap(previous) - gap(last) >= DIRECTED_STEP;
}

/** The follower's path: the sum of its steps (a step of a look-only packet is zero). */
export function pathLength(samples: readonly Sample[]): number {
  let length = 0;
  for (let i = 1; i < samples.length; i += 1) length += distance(samples[i - 1]!.mob, samples[i]!.mob);
  return length;
}

/** `distance / ticks`, bracketed by the age's resolution; null when the span is too short to say anything. */
export function paceWindow(travelled: number, startAge: number, endAge: number, resolution: number): Window | null {
  const span = endAge - startAge;
  if (span <= resolution) return null;
  return { min: travelled / (span + resolution), max: travelled / (span - resolution) };
}

export interface RangeOutcome {
  readonly requested: number;
  readonly startGap: number;
  readonly controlClosest: number;
  readonly closest: number;
  readonly came: boolean;
  /** Within `NEAR` after the food came, from a start as asked and with none of it before the food: the only result that counts as the food's. */
  readonly attributed: boolean;
  readonly ticks: Window | null;
  readonly invalid?: string;
}

/** One range trial: `control` is what the follower did with no food held, `trial` what it did after. */
export function rangeOutcome(input: { requested: number; startGap: number; control: readonly Sample[]; trial: readonly Sample[]; foodAge: number }): RangeOutcome {
  const { requested, startGap, control, trial, foodAge } = input;
  const controlClosest = Math.min(startGap, closestGap(control));
  const closest = Math.min(controlClosest, closestGap(trial));
  const reached = firstWithin(trial, NEAR);
  const invalid = !startGapOk(startGap, requested) ? `start gap ${startGap.toFixed(2)} is not the requested ${requested}`
    : controlClosest <= NEAR ? `the follower was within ${NEAR} before it had the food` : undefined;
  const came = reached !== undefined;
  return {
    requested, startGap, controlClosest, closest, came, attributed: came && invalid === undefined,
    ticks: reached === undefined ? null : ageWindow(foodAge, reached.age), ...(invalid !== undefined && { invalid }),
  };
}

export interface StopOutcome {
  readonly distanceAtSwitch: number;
  readonly closingBefore: number;
  /** How far nearer than at the switch it came afterwards. */
  readonly shrink: number;
  /** Ticks between the switch and the last position change toward the bot; null when it was still coming at the end of the window. */
  readonly delay: Window | null;
  readonly censored: boolean;
  readonly stopDistance: number | null;
  /** Position changes after the last directed one: a follower wandering off, which is not the stop. */
  readonly laterMoves: number;
  readonly invalid?: string;
}

/** The follower's last 60 ticks before `switchAge` show it closing, or the experiment is no stop of a following. */
const CLOSING_LOOK_BACK = 60;

/**
 * What the follower did after the food left the hand (`switchAge`), judged from the changes of its position only (a look packet is no sample).
 * `closingRequired` false is for a follower that settled at its stand-off before the switch (plan b1c item 5, second switch): it is no longer closing.
 */
export function stopAfterSwitch(samples: readonly Sample[], switchAge: number, windowTicks: number, { closingRequired = true } = {}): StopOutcome {
  const before = samples.filter((sample) => sample.age <= switchAge);
  const after = samples.filter((sample) => sample.age > switchAge);
  const last = before.at(-1);
  if (last === undefined) return { distanceAtSwitch: Number.NaN, closingBefore: 0, shrink: 0, delay: null, censored: false, stopDistance: null, laterMoves: 0, invalid: "no position seen before the switch" };
  const recent = before.filter((sample) => sample.age >= switchAge - CLOSING_LOOK_BACK);
  const closingBefore = gap(recent[0]!) - gap(last);
  let lastDirected: Sample | undefined;
  let previous = last;
  let laterMoves = 0;
  for (const sample of after) {
    if (gap(previous) - gap(sample) >= DIRECTED_STEP) { lastDirected = sample; laterMoves = 0; } else laterMoves += 1;
    previous = sample;
  }
  const censored = lastDirected !== undefined && lastDirected.age - switchAge >= windowTicks - 20;
  const stoppedAt = lastDirected ?? last;
  return {
    distanceAtSwitch: gap(last), closingBefore, shrink: Math.max(0, gap(last) - Math.min(gap(last), ...after.map(gap))),
    delay: ageWindow(switchAge, stoppedAt.age), censored, stopDistance: censored ? null : gap(stoppedAt), laterMoves,
    ...(closingRequired && closingBefore < CLOSING_MIN && { invalid: `the follower was not closing at the switch (${closingBefore.toFixed(2)} in the last ${CLOSING_LOOK_BACK} ticks)` }),
  };
}

/** Where a food-gone follower stopped against the stand-off: in its band it stopped as a follower does; nearer than the band it strolled up to the bot. A censored stop has no distance, so neither (plan b1c item 5). */
export function afterFoodReading(stop: StopOutcome): { readonly inBand: boolean; readonly nearerThanStandOff: boolean } {
  if (stop.stopDistance === null) return { inBand: false, nearerThanStandOff: false };
  const off = stop.stopDistance - STAND_OFF;
  return { inBand: Math.abs(off) <= STAND_OFF_BAND, nearerThanStandOff: off < -STAND_OFF_BAND };
}

/**
 * The problems of one stop row: an experiment that was no stop, and the floor while the food is in the hand (a cow that keeps its food and leaves the floor is not following).
 * How far nearer the cow came after the food was gone, and where it strolled to (4 of 6 first runs had a food-gone cow leave the 13-block floor), are rows to read
 * against the control that never saw food, never a problem (plan b1c item 5; the first assay asserted a shrink of 1 and failed on a stroll).
 */
export function stopProblems(mode: string, stop: StopOutcome, off: string | undefined, foodInHand: boolean): string[] {
  const following = mode === "dirt" && !foodInHand && stop.shrink > STROLL_NEARER_P90 && afterFoodReading(stop).inBand
    ? [`${mode}: the food-gone cow came ${stop.shrink.toFixed(2)} nearer and stopped at the stand-off: it is following, not strolling`] : [];
  return [...(off === undefined || !foodInHand ? [] : [off]), ...(stop.invalid === undefined ? [] : [`${mode}: ${stop.invalid}`]), ...following];
}

export interface StrollOutcome { readonly startGap: number; readonly closest: number; readonly nearerBy: number }

/** What a follower that never saw food did on its own: how much nearer than its first sample it came (the control of plan b1c item 5). */
export function controlStroll(samples: readonly Sample[]): StrollOutcome {
  const startGap = samples.length === 0 ? Number.NaN : gap(samples[0]!);
  const closest = closestGap(samples);
  return { startGap, closest, nearerBy: Math.max(0, startGap - closest) };
}

export interface RouteVerdict { readonly valid: boolean; readonly reasons: readonly string[]; readonly maxStep: number; readonly maxOffRoute: number }

/** The bot's own positions at each client tick of a leg from `from` to `to`: a walk along the route, never a jump (a forced move, a correction) nor a detour. */
export function walkRoute(trace: readonly Point[], from: Point, to: Point): RouteVerdict {
  const axis = Math.abs(to.x - from.x) >= Math.abs(to.z - from.z) ? "x" : "z";
  const other = axis === "x" ? "z" : "x";
  const sign = Math.sign(to[axis] - from[axis]);
  const reasons: string[] = [];
  if (trace.length < 2) return { valid: false, reasons: ["no walk observed"], maxStep: 0, maxOffRoute: 0 };
  let maxStep = 0;
  let maxOffRoute = 0;
  let backwards = false;
  for (let i = 0; i < trace.length; i += 1) {
    maxOffRoute = Math.max(maxOffRoute, Math.abs(trace[i]![other] - from[other]));
    if (i > 0) {
      maxStep = Math.max(maxStep, distance(trace[i - 1]!, trace[i]!));
      backwards ||= sign * (trace[i]![axis] - trace[i - 1]![axis]) < -0.02;
    }
  }
  if (distance(trace[0]!, from) > ROUTE_OFF_MAX) reasons.push("did not start at the leg's start");
  if (sign * (trace.at(-1)![axis] - to[axis]) < -ARRIVAL_SHORT_MAX) reasons.push("did not reach the leg's end");
  if (maxStep > WALK_STEP_MAX) reasons.push(`a step of ${maxStep.toFixed(2)} blocks is no walk`);
  if (maxOffRoute > ROUTE_OFF_MAX) reasons.push(`left the route by ${maxOffRoute.toFixed(2)} blocks`);
  if (backwards) reasons.push("went back along the route");
  return { valid: reasons.length === 0, reasons, maxStep, maxOffRoute };
}

export interface CatchUp { readonly kind: "already-near" | "ticks" | "censored"; readonly ticks: number | null }
export interface LegOutcome {
  readonly walked: number;
  readonly walkTicks: number;
  readonly cowMoved: number;
  readonly cowPace: Window | null;
  readonly lagAtArrival: number;
  readonly catchUp: CatchUp;
  readonly standOff: number | null;
  readonly invalid?: string;
}

/** One 8-block leg from the server's readings: at the start, at the bot's arrival, when the follower first counted near, after it settled with the food still in hand. */
export function legOutcome(input: { start: Reading; arrival: Reading; near: Reading | null; settled: Reading | null; route: RouteVerdict; length: number }): LegOutcome {
  const { start, arrival, near, settled, route, length } = input;
  const walked = distance(start.bot, arrival.bot);
  const walkTicks = arrival.tick - start.tick;
  const cowMoved = distance(start.mob, arrival.mob);
  const lagAtArrival = distance(arrival.bot, arrival.mob);
  const invalid = !route.valid ? `the bot's walk is not the route: ${route.reasons.join("; ")}`
    : Math.abs(walked - length) > LEG_TOLERANCE ? `the server has the bot ${walked.toFixed(2)} blocks from where it started, not ${length}` : undefined;
  const catchUp: CatchUp = lagAtArrival <= NEAR ? { kind: "already-near", ticks: 0 }
    : near === null ? { kind: "censored", ticks: null } : { kind: "ticks", ticks: near.tick - arrival.tick };
  const span = 2 * READING_TICKS;
  return {
    walked, walkTicks, cowMoved, lagAtArrival, catchUp,
    cowPace: walkTicks > span ? { min: cowMoved / (walkTicks + span), max: cowMoved / (walkTicks - span) } : null,
    standOff: settled === null ? null : distance(settled.bot, settled.mob),
    ...(invalid !== undefined && { invalid }),
  };
}

/** The wall's cells as a box: from the west face of its first cell to the east face of its last, likewise in z. */
export interface Box { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number }
export interface CornerOutcome {
  readonly passedAt: { readonly x: number; readonly z: number; readonly end: "north" | "south" } | null;
  readonly pathLength: number;
  readonly straight: number;
  readonly detour: number;
  readonly movingPace: Window | null;
  readonly invalid?: string;
}

/** A follower that has to get round the end of a wall: it never stands in the wall, and it crosses the wall's centre line beyond one end. */
export function cornerRoute(samples: readonly Sample[], wall: Box): CornerOutcome {
  const total = pathLength(samples);
  const straight = samples.length < 2 ? 0 : distance(samples[0]!.mob, samples.at(-1)!.mob);
  const base = { pathLength: total, straight, detour: straight > 0 ? total / straight : 0 };
  const centreLine = (wall.minX + wall.maxX) / 2;
  const inside = samples.find((sample) => sample.mob.x > wall.minX && sample.mob.x < wall.maxX && sample.mob.z > wall.minZ && sample.mob.z < wall.maxZ);
  if (inside !== undefined) return { ...base, passedAt: null, movingPace: null, invalid: `the follower stood in the wall at ${inside.mob.x.toFixed(2)},${inside.mob.z.toFixed(2)}` };
  for (let i = 1; i < samples.length; i += 1) {
    const before = samples[i - 1]!.mob, after = samples[i]!.mob;
    if ((before.x - centreLine) * (after.x - centreLine) > 0 || before.x === after.x) continue;
    const z = before.z + (centreLine - before.x) / (after.x - before.x) * (after.z - before.z);
    if (z > wall.minZ && z < wall.maxZ) return { ...base, passedAt: null, movingPace: null, invalid: `the follower crossed the wall's line at z=${z.toFixed(2)}, inside the wall` };
    const moving = samples.slice(1);
    return {
      ...base, passedAt: { x: centreLine, z, end: z <= wall.minZ ? "north" : "south" },
      movingPace: paceWindow(pathLength(moving), moving[0]!.age, samples.at(-1)!.age, AGE_STALE),
    };
  }
  return { ...base, passedAt: null, movingPace: null, invalid: "the follower never crossed the wall's line" };
}

export interface GateOutcome {
  readonly passed: boolean;
  readonly ticks: Window | null;
  readonly crossedAge: number | null;
  readonly invalid?: string;
}

/** An animal outside the pen enters only by the doorway: a step across the gate plane in the aperture, then a position inside the fence's centre line. */
export function gatePassage(samples: readonly Sample[], pen: { gate: Point; centre: Point }, foodAge: number): GateOutcome {
  const none = { passed: false, ticks: null, crossedAge: null };
  if (samples.length === 0) return { ...none, invalid: "no position seen" };
  if (insidePenCentreLine(pen.centre, samples[0]!.mob)) return { ...none, invalid: "the follower started inside the pen" };
  let crossedAge: number | null = null;
  for (let i = 1; i < samples.length; i += 1) {
    const before = samples[i - 1]!.mob, after = samples[i]!.mob;
    if (distance(before, after) > JUMP) return { ...none, invalid: `the follower moved ${distance(before, after).toFixed(1)} blocks in one update` };
    if (crossedAge === null && gatePlaneCrossing(pen.gate, before, after) === "in") crossedAge = samples[i]!.age;
    if (insidePenCentreLine(pen.centre, after)) {
      if (crossedAge === null) return { ...none, invalid: `the follower is inside at ${after.x.toFixed(2)},${after.z.toFixed(2)} without crossing the doorway` };
      return { passed: true, ticks: ageWindow(foodAge, samples[i]!.age), crossedAge };
    }
  }
  return { ...none, crossedAge };
}

export interface GateApproach {
  /** The sample's distance from the gate's centre plane (the middle of the gate cell, across the doorway axis). */
  readonly planeGap: number;
  readonly x: number;
  readonly z: number;
  /** That sample's z and x against the gate cell's corner: z below 0 is outside the cell on the cow's side, x within 0..1 is the aperture. */
  readonly zInGateCell: number;
  readonly xInGateCell: number;
}
export interface GateRow extends GateOutcome {
  readonly tempted: boolean;
  readonly closestGap: number;
  /** The server's last reading of the cow, kept whatever else went wrong. */
  readonly endMob: Point;
  readonly insideOnServer: boolean;
  readonly approach: GateApproach | null;
  readonly outcome: "entered" | "missed" | "invalid";
  readonly problems: string[];
}

/**
 * One gate trial as a row (plan b1c item 2): whether the cow was tempted, where the server last had it, how near the gate plane it came and where, and its
 * problems. A cow that never closed on the bot is an invalid trial (`not tempted`), never a miss; a miss is named beside any other problem, the floor included.
 */
export function gateRow(input: { samples: readonly Sample[]; pen: { gate: Point; centre: Point }; foodAge: number; floor: Box; end: Reading; limit: number }): GateRow {
  const { samples, pen, foodAge, floor, end, limit } = input;
  const gate = gatePassage(samples, pen, foodAge);
  const closest = closestGap(samples);
  const tempted = samples.length > 0 && gap(samples[0]!) - closest >= TEMPTED_BY;
  const planeZ = pen.gate.z + 0.5;
  const nearest = samples.reduce<Sample | undefined>((best, next) => best === undefined || Math.abs(next.mob.z - planeZ) < Math.abs(best.mob.z - planeZ) ? next : best, undefined);
  const approach = nearest === undefined ? null : {
    planeGap: Math.abs(nearest.mob.z - planeZ), x: nearest.mob.x, z: nearest.mob.z, zInGateCell: nearest.mob.z - pen.gate.z, xInGateCell: nearest.mob.x - pen.gate.x,
  };
  const off = leftFloor(samples, floor);
  const invalid = !tempted ? `not tempted: the cow came no closer than ${closest.toFixed(2)} blocks to the bot` : gate.invalid;
  const outcome = invalid !== undefined ? "invalid" : gate.passed ? "entered" : "missed";
  const problems = [
    ...(off === undefined ? [] : [off]),
    ...(invalid === undefined ? [] : [invalid]),
    ...(outcome === "missed" ? [`the cow did not enter by the doorway within ${limit} ticks`] : []),
  ];
  return {
    ...gate, ...(invalid !== undefined && { invalid }), tempted, closestGap: closest, endMob: { x: end.mob.x, y: end.mob.y, z: end.mob.z },
    insideOnServer: insidePenCentreLine(pen.centre, end.mob), approach, outcome, problems,
  };
}

export interface Summary {
  readonly n: number;
  readonly valid: number;
  readonly zeros: number;
  readonly censored: number;
  readonly min: number | null;
  readonly max: number | null;
  /** The valid values in order, so the master can take a percentile. */
  readonly values: readonly number[];
}

/** Values of many trials; `null` is a trial with no value (it never arrived, it was invalid): kept apart from a genuine zero. */
export function summarise(values: readonly (number | null)[]): Summary {
  const valid = values.filter((value): value is number => value !== null && Number.isFinite(value)).sort((a, b) => a - b);
  return {
    n: values.length, valid: valid.length, zeros: valid.filter((value) => value === 0).length, censored: values.length - valid.length,
    min: valid[0] ?? null, max: valid.at(-1) ?? null, values: valid,
  };
}

/** A leg's result as the matrix keeps it: its outcome, or the error that ended it. */
export type LegResult = Partial<LegOutcome> & { readonly threw?: string };

/**
 * The legs' series the master takes the constants from. A leg that threw or that `legOutcome` marked invalid (the bot was not walking the
 * route, the server has it elsewhere) gives no value to any series: it is counted as invalid, never as a measurement.
 */
export function summariseLegs(legs: readonly LegResult[]) {
  const usable = (leg: LegResult): leg is LegOutcome => leg.threw === undefined && leg.invalid === undefined && leg.walked !== undefined;
  const valid = legs.filter(usable);
  const series = (value: (leg: LegOutcome) => number | null | undefined) => summarise(legs.map((leg) => usable(leg) ? value(leg) ?? null : null));
  return {
    legs: { n: legs.length, valid: valid.length, invalid: legs.length - valid.length, threw: legs.filter((leg) => leg.threw !== undefined).length },
    catchUpTicks: series((leg) => leg.catchUp.ticks),
    standOff: series((leg) => leg.standOff),
    walkTicks: series((leg) => leg.walkTicks),
    cowPaceMin: series((leg) => leg.cowPace?.min),
    cowPaceMax: series((leg) => leg.cowPace?.max),
  };
}

/** The longest stretch the bot stays in one block, from the trials' holds in order: the scene's stillness guard counts this. */
export function longestStill(holds: readonly { block: string; ticks: number }[]): number {
  let longest = 0;
  let run = 0;
  let block: string | undefined;
  for (const hold of holds) {
    run = hold.block === block ? run + hold.ticks : hold.ticks;
    block = hold.block;
    longest = Math.max(longest, run);
  }
  return longest;
}
