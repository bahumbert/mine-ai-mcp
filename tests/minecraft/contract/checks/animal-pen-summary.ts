// The pen exit's per-arm summary (plan 2026-12-14-animal-farm-capture-a2 task b1e, "Rows per arm per rate"): the master reads the pass line from these counts, not from a pass or a fail.

/** Which task rests on each arm's rows (plan, task b1e). */
export const RESTS_ON: Readonly<Record<string, string>> = {
  Q1: "b5",
  Q2: "b5, b7",
  Q9: "b5 (admission: the largest size that passes, O12 (c))",
  J: "b5's one-gate text",
  D3: "b1c's arm D, the control",
};

export interface Range { readonly min: number; readonly max: number }
interface Crossing { readonly dir: string; readonly phase: string }
type Stop = { readonly x: number; readonly z: number };
/** What a row may carry: a Q row has all of it, J has no exit stops, D3 (b1c's row) has few; a row that threw has `threw`. */
interface SummaryRow {
  readonly outcome?: string;
  readonly threw?: string;
  readonly allInTicks?: number;
  readonly ticks?: number;
  readonly feet?: Readonly<Record<string, Stop>>;
  readonly crossings?: readonly Crossing[];
}

const LOSSES = new Set(["cow outside", "gate open"]);
const rangeOf = (values: readonly number[]): Range | null => values.length === 0 ? null : { min: Math.min(...values), max: Math.max(...values) };
const numbers = (values: readonly (number | undefined)[]): number[] => values.filter((value): value is number => typeof value === "number");

/** One arm's summary: trials, those kept, each loss with where the cows crossed the gate, the ranges of the all-inside ticks, the ticks and each stop. */
function summarizeArm(trials: readonly [string, SummaryRow][], arm: string) {
  const done = trials.filter(([, row]) => row.threw === undefined);
  const outcomes: Record<string, number> = {};
  for (const [, row] of done) if (row.outcome !== undefined) outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
  const stopNames = [...new Set(done.flatMap(([, row]) => Object.keys(row.feet ?? {})))];
  const stops: Record<string, { x: Range; z: Range }> = {};
  for (const name of stopNames) {
    const at = numbers(done.map(([, row]) => row.feet?.[name]?.x));
    const zs = numbers(done.map(([, row]) => row.feet?.[name]?.z));
    stops[name] = { x: rangeOf(at)!, z: rangeOf(zs)! };
  }
  return {
    n: trials.length,
    threw: trials.length - done.length,
    kept: outcomes.kept ?? 0,
    outcomes,
    losses: done.filter(([, row]) => LOSSES.has(row.outcome ?? "")).map(([trial, row]) => ({ trial, outcome: row.outcome!, crossings: (row.crossings ?? []).map(({ dir, phase }) => `${dir} at ${phase}`) })),
    allInTicks: rangeOf(numbers(done.map(([, row]) => row.allInTicks))),
    ticks: rangeOf(numbers(done.map(([, row]) => row.ticks))),
    stops,
    restsOn: RESTS_ON[arm] ?? "",
  };
}

/** The rows of a run by trial name (`Q9#2`) grouped by arm. */
export function summarizeArms(results: Record<string, unknown>) {
  const byArm: Record<string, [string, SummaryRow][]> = {};
  for (const [trial, row] of Object.entries(results)) (byArm[trial.split("#")[0]!] ??= []).push([trial, row as SummaryRow]);
  return Object.fromEntries(Object.entries(byArm).map(([arm, trials]) => [arm, summarizeArm(trials, arm)]));
}
