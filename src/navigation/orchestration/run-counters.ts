/** What a navigation run counts as it goes, and which counter each world-change classification lands in. */
import type { MutationClassification } from "../execution/mutations.js";
import type { MovementKind, PlannedStep } from "../movements/movement.js";

/** The evidence fields the run counts as it goes: mutable here, copied into every outcome. */
export interface Counters {
  searches: number;
  searchSlices: number;
  plans: number;
  continuations: number;
  replans: number;
  movementAttempts: Partial<Record<MovementKind, number>>;
  breaks: number;
  placements: number;
  activations: number;
  expectedMutations: number;
  conflictingMutations: number;
  invalidatingChanges: number;
  irrelevantChanges: number;
  /** Steps completed onto a cell beside lava at rest. */
  besideLavaSteps: number;
}

/** Count a completed step that passed beside lava; the step is handed back for the caller to judge. */
export function countPassed(counters: Counters, step: PlannedStep): PlannedStep {
  if (step.besideLava) counters.besideLavaSteps += 1;
  return step;
}

/** Which counter each world-change classification lands in. */
export const CHANGE_COUNTER = {
  expected: "expectedMutations",
  conflicting: "conflictingMutations",
  invalidating: "invalidatingChanges",
  irrelevant: "irrelevantChanges",
} as const satisfies Record<MutationClassification, keyof Counters>;
