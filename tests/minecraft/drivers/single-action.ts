import type { ScenarioRun } from "../scenario.ts";
import { runSingleAction } from "./single-action-shared.ts";

/** One action of the YAML and its expected result; the body is in `single-action-shared.ts`. */
export const run: ScenarioRun = runSingleAction;
