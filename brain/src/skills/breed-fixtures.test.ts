// Fixtures of the breed visit tests: a bot by its two-gate pen whose ring stands in the fake, and a breed call that leaves its gates open (moved from breed.test.ts).
import { breedAnimalsResultSchema } from "#src/actions/breed-animals/contract.ts";
import type { CensusAnswer } from "../agent/pen-census.ts";
import { stepSchema } from "../actions.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

export const breedCows = stepSchema.parse({ skill: "breed", animal: "cow" });
export const breedInPen = stepSchema.parse({ skill: "breed", animal: "cow", in: "pen" });
export const penBuild = stepSchema.parse({ skill: "pen", do: "build", size: 5 });
export const penBring = stepSchema.parse({ skill: "pen", do: "bring", animal: "cow" });

/** What `breed_animals` settles with when two cows were fed wheat and a young stood by them (`BreedAnimalsReceipt`). */
export const twoCowsBred = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};
export const FOOD_PUT_AWAY = { ...twoCowsBred, foodHeld: false };
export const FOOD_HELD = { ...twoCowsBred, foodHeld: true };
export const NOTHING_FED = { ...twoCowsBred, fed: 0, young: null, parents: [], adultsNear: 0, youngNear: 0 };
export const COW_PAIR = [{ name: "cow", adults: 2, young: 0 }];

export function runtimeAnswering(result: Readonly<Record<string, unknown>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result };
  return runtime;
}

export const PEN_GATE = { x: 0, y: 64, z: 10 };
/** The bot 16 blocks from the gate, horizontally: the edge of the range, inside it. */
export const NEAR_PEN = { x: 0, y: 64, z: 26 };

/** A ready pen note whose last (saved) census holds these animals. */
export function penHolding(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): KnownPen {
  const plan = planPen(PEN_GATE, "north", 5);
  return {
    state: "ready", box: plan.box, gate: PEN_GATE, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-19T10:00:00.000Z",
    homeDoor: PEN_GATE, gates: 2, animal: "cow",
    census: { seenAt: "2026-12-19T10:05:00.000Z", changedAt: "2026-12-19T10:05:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 },
  };
}

/** A fresh read of the pen that names these animals: a whole census answer (`penCensus`). */
export function freshRead(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): CensusAnswer {
  return { kind: "census", census: { seenAt: "2026-12-19T10:06:00.000Z", changedAt: "2026-12-19T10:06:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 } };
}

/** The runtime standing at this spot in the overworld, answering a breed with two cows bred. */
export function runtimeStandingAt(position: { readonly x: number; readonly y: number; readonly z: number }, runtime: FakeRuntime = runtimeAnswering(twoCowsBred)): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

export const PEN_PLAN = planPen(PEN_GATE, "north", 5, 2);
export const cellKey = ({ x, y, z }: { readonly x: number; readonly y: number; readonly z: number }): string => `${x},${y},${z}`;
/** The cell behind the first gate, outside the pen: where the walk out of the pen goes (`shutGates`). */
export const BEHIND_GATE = { x: PEN_PLAN.gates[0]!.x, y: PEN_PLAN.gates[0]!.y, z: PEN_PLAN.gates[0]!.z + 1 };
export const OWN_HOME: HomeRecord = {
  name: "home", door: PEN_GATE, facing: "north", dimension: "overworld",
  min: { x: -2, y: 63, z: 10 }, max: { x: 2, y: 68, z: 14 },
  house: { size: "small", style: "medieval", door: PEN_GATE, facing: "north", materials: {} },
};
export const DONE_LINE = "fed 2 cow wheat: a young cow at 4 64 -3";
export const GATES_SHUT = "the gates of your cow pen read shut";
export const inputsOf = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
export const shutInputs = PEN_PLAN.gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open: false }));
/** The gates of {@link PEN_PLAN} as the fake reads them now (true: open). */
export const gatesOf = (runtime: FakeRuntime) => PEN_PLAN.gates.map((gate) => runtime.openCells.get(cellKey(gate)));

/**
 * What the runtime settles a failed or cancelled `breed_animals` with: the whole action result, `status` and `error` included
 * (`breed-animals.ts:322-324` returns `{ ...receipt, status, error }`); built by the action's own schema so a field it refuses fails here.
 * The receipt of a call that fed nobody is `NOTHING_FED`; `foodHeld` is absent on a refusal before the run (`breed-animals.ts:297,310`).
 */
export function failedResult(receipt: Readonly<Record<string, unknown>>, error: string, status: "failed" | "cancelled" = "failed"): Readonly<Record<string, unknown>> {
  return breedAnimalsResultSchema.parse({ ...receipt, status, error });
}

export interface Visit {
  readonly runtime: FakeRuntime;
  readonly controller: AbortController;
  readonly context: SkillContext;
  run(step?: typeof breedInPen): Promise<SkillResult>;
}

/** Puts the pen's ring and gates into the fake's world, every gate read shut; a `use_gate` leaves the gate in the state asked. */
export function withPenRing(runtime: FakeRuntime, plan: typeof PEN_PLAN = PEN_PLAN): FakeRuntime {
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of plan.ring) runtime.world.set(cellKey(cell), plan.gates.some((gate) => cellKey(gate) === cellKey(cell)) ? "oak_fence_gate" : "oak_fence");
  for (const gate of plan.gates) runtime.openCells.set(cellKey(gate), false);
  runtime.succeedEffects.use_gate = (input) => runtime.openCells.set(cellKey(input as { x: number; y: number; z: number }), input.open === true);
  return runtime;
}

/**
 * A bot 16 blocks from a ready two-gate pen whose ring stands and whose two gates read shut; the breed's call answers `answer` and leaves both
 * gates open (a walk in opens the gate it passes and does not close it: `opened-passages.ts`, facts `animal-pen-and-gate.md` "Walking in is the weak moment"),
 * a `use_gate` leaves the gate in the state asked, a navigate reaches its cell. The pen read answers `reads.before` the first time (the step's own
 * read before the call: two cows), `reads.after` after that. A done answer carries `status: "succeeded"` as the runtime's result does; a failed one is the
 * runtime's whole result, built by `failedResult` (`status`, `error`, the receipt). `walkedIn: false` is a call that ended before the bot went in: it opens no gate.
 * `endsAt` is where the call leaves the bot (its walk to the animals): unset, where it started.
 */
export function visiting(
  answer: { readonly result?: Readonly<Record<string, unknown>>; readonly error?: string; readonly walkedIn?: boolean; readonly runtime?: FakeRuntime; readonly endsAt?: { readonly x: number; readonly y: number; readonly z: number } },
  reads: { readonly before?: CensusAnswer; readonly after?: CensusAnswer } = {},
  pen: KnownPen = penHolding(COW_PAIR),
): Visit {
  const runtime = withPenRing(runtimeStandingAt(NEAR_PEN, answer.runtime));
  runtime.walkOnNavigate = true;
  const opensGates = () => {
    if (answer.walkedIn !== false) for (const gate of PEN_PLAN.gates) runtime.openCells.set(cellKey(gate), true);
    if (answer.endsAt !== undefined) runtime.snapshot = { ...runtime.snapshot, position: answer.endsAt };
  };
  if (answer.error === undefined) runtime.succeedNext.breed_animals = { result: { status: "succeeded", ...answer.result }, effect: opensGates };
  else runtime.failNext.breed_animals = { error: answer.error, ...(answer.result !== undefined && { result: answer.result }), effect: opensGates };
  const controller = new AbortController();
  let read = 0;
  const penCensus = async (): Promise<CensusAnswer> => (read++ === 0 ? reads.before ?? freshRead(COW_PAIR) : reads.after ?? freshRead(COW_PAIR));
  const context = contextFor(runtime, { self: "self", signal: controller.signal, home: () => OWN_HOME, pen: () => pen, pens: () => [pen], penCensus, rememberPen: async () => true });
  return { runtime, controller, context, run: (step = breedInPen) => runStep(step, context) };
}
