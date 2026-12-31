import type { ScenarioRun } from "../scenario.ts";
import { runActionSequence } from "./action-sequence-shared.ts";

/** The steps of the YAML, run in order; the body is in `action-sequence-shared.ts`. */
export const run: ScenarioRun = runActionSequence;
