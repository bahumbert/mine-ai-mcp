// pen-choice: which pen a step means, picked once at the step's start (plan 2026-12-21-several-pens Task 3, spec D3).
import type { Step } from "../actions.ts";
import { PEN_READ_RANGE } from "../agent/pen-census.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { KnownPen } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { PEN_REACH } from "./pen-box.ts";

/** Where the bot stands at the step's start: its position and dimension. */
export interface StepPlace {
  readonly position: Position;
  readonly dimension: string;
}

/** One rung of an order: the pens it takes, sorted by `order`; the first rung with a pen gives the pick. */
interface Rung {
  readonly match: (pen: KnownPen) => boolean;
  readonly order: (a: KnownPen, b: KnownPen) => number;
}

type PenStep = Extract<Step, { skill: "pen" }>;

/**
 * The pen a step means (spec D3). Pens of other dimensions are left out, except for build and release (this dimension
 * first). A breed in the pen, a use_on and a cull take the pens in reach of the bot when there are any. `null` when no
 * rung takes a pen (a build or release with no pen for its kind).
 */
export function penForStep(pens: readonly KnownPen[], step: Step, at: StepPlace): KnownPen | null {
  const here = pens.filter((pen) => sameDimension(pen.dimension, at.dimension));
  switch (step.skill) {
    case "pen":
      return penStepPick(pens, here, step, at);
    case "breed":
      if (step.in === "pen") return pickInReach(here, feedRungs(step.animal, at, BREED_GROWN), at, PEN_REACH);
      return pick(here, nearestRungs(at));
    case "use_on":
      return pickInReach(here, feedRungs(step.animal, at, USE_GROWN), at, PEN_REACH);
    default:
      return pick(here, nearestRungs(at));
  }
}

/** The `pen` step's pick: bring and cull within the dimension; build and release by the kind they name. */
function penStepPick(all: readonly KnownPen[], here: readonly KnownPen[], step: PenStep, at: StepPlace): KnownPen | null {
  switch (step.do) {
    case "bring":
      return step.animal === undefined ? null : pick(here, bringRungs(step.animal, at));
    case "cull":
      return step.animal === undefined ? null : pickInReach(here, cullRungs(step.animal, at), at, PEN_READ_RANGE);
    case "build":
    case "release":
      return pick(all, namedRungs(step.animal, at));
  }
}

/** The first rung with a pen gives the pen: that rung's pens sorted, the first one taken. */
function pick(pens: readonly KnownPen[], rungs: readonly Rung[]): KnownPen | null {
  for (const rung of rungs) {
    const hit = pens.filter(rung.match).sort(rung.order).at(0);
    if (hit !== undefined) return hit;
  }
  return null;
}

/** The pens within `range` of the bot when there are any, else all of them. */
function pickInReach(pens: readonly KnownPen[], rungs: readonly Rung[], at: StepPlace, range: number): KnownPen | null {
  const inReach = pens.filter((pen) => horizontalReach(pen, at) <= range);
  return pick(inReach.length > 0 ? inReach : pens, rungs);
}

/** Grown animals a breed needs in its pen (a pair), and a use_on needs (the runtime takes grown animals only). */
const BREED_GROWN = 2;
const USE_GROWN = 1;

/** bring: the pen for the kind, a pen for any kind holding it, a pen for any kind, a pen holding it, any. */
function bringRungs(kind: string, at: StepPlace): readonly Rung[] {
  const order = nearestTo(at);
  return [
    { match: (pen) => pen.animal === kind, order },
    { match: (pen) => pen.animal === undefined && holds(pen, kind), order },
    { match: (pen) => pen.animal === undefined, order },
    { match: (pen) => holds(pen, kind), order },
    { match: () => true, order },
  ];
}

/**
 * breed in the pen and use_on: first a pen in reach holding `grown` grown animals of the kind (most grown first, a tie to the
 * pen of the kind), then bring's order. The animals are already inside, so an empty pen of the kind does not win them.
 */
function feedRungs(kind: string, at: StepPlace, grown: number): readonly Rung[] {
  const order = nearestTo(at);
  const ofKind = (pen: KnownPen) => (pen.animal === kind ? 1 : 0);
  return [
    {
      match: (pen) => pen.state === "ready" && horizontalReach(pen, at) <= PEN_REACH && adults(pen, kind) >= grown,
      order: (a, b) => adults(b, kind) - adults(a, kind) || ofKind(b) - ofKind(a) || order(a, b),
    },
    ...bringRungs(kind, at),
  ];
}

/** cull: the pen holding the most grown animals of the kind, then the pen for the kind, a pen for any kind, then any. */
function cullRungs(kind: string, at: StepPlace): readonly Rung[] {
  const order = nearestTo(at);
  return [
    { match: (pen) => adults(pen, kind) > 0, order: (a, b) => adults(b, kind) - adults(a, kind) || order(a, b) },
    { match: (pen) => pen.animal === kind, order },
    { match: (pen) => pen.animal === undefined, order },
    { match: () => true, order },
  ];
}

/** A step that names no pen kind takes the nearest pen of its dimension. */
function nearestRungs(at: StepPlace): readonly Rung[] {
  return [{ match: () => true, order: nearestTo(at) }];
}

/** build and release: the pen for the kind named (a pen for any kind when none is named), this dimension first. */
function namedRungs(kind: string | undefined, at: StepPlace): readonly Rung[] {
  const order = nearestTo(at);
  const forKind = (pen: KnownPen) => (kind === undefined ? pen.animal === undefined : pen.animal === kind);
  return [
    { match: (pen) => forKind(pen) && sameDimension(pen.dimension, at.dimension), order },
    { match: forKind, order },
  ];
}

/** The census holds the kind: adults and young together above zero. */
export function holds(pen: KnownPen, kind: string): boolean {
  const entry = pen.census?.animals.find((animal) => animal.name === kind);
  return entry !== undefined && entry.adults + entry.young > 0;
}

/** The grown (adult) animals of the kind in the pen's census. */
function adults(pen: KnownPen, kind: string): number {
  return pen.census?.animals.find((animal) => animal.name === kind)?.adults ?? 0;
}

/** The gate's horizontal distance from the bot. */
function horizontalReach(pen: KnownPen, at: StepPlace): number {
  return Math.hypot(at.position.x - pen.gate.x, at.position.z - pen.gate.z);
}

/** Nearest to the bot first, then the older pen (`madeAt` is ISO text, which sorts as time). */
function nearestTo(at: StepPlace): (a: KnownPen, b: KnownPen) => number {
  return (a, b) => horizontalReach(a, at) - horizontalReach(b, at) || (a.madeAt < b.madeAt ? -1 : a.madeAt > b.madeAt ? 1 : 0);
}
