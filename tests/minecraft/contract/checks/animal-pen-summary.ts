// The pen exit's per-arm summary (plan 2026-12-14-animal-farm-capture-a3, task c1b, from b1e; arms renamed by plan 2026-12-14-animal-farm-capture-a4, task d1a): the master reads the pass line from these counts, not from a pass or a fail.

/** Which task rests on each arm's rows (plan 2026-12-14-animal-farm-capture-a4, task d1a). */
export const RESTS_ON: Readonly<Record<string, string>> = {
  A2: "-a4 (control)",
  N1: "b5b (exit N)",
  N1o: "b5b (exit N)",
  N2: "b5b (exit N), b7",
  N9: "b5b (admission: the largest size kept)",
};

export interface Range { readonly min: number; readonly max: number }
interface Crossing { readonly dir: string; readonly phase: string }
type Stop = { readonly x: number; readonly z: number };
interface Leg { readonly farthestGap: number }
/** What a row may carry: a P row has all of it; a row that threw has `threw`, and a row without some field (a stop) leaves it out of its range. */
interface SummaryRow {
  readonly outcome?: string;
  readonly threw?: string;
  readonly allInTicks?: number;
  readonly ticks?: number;
  readonly feet?: Readonly<Record<string, Stop>>;
  readonly crossings?: readonly Crossing[];
  readonly legs?: Readonly<Record<string, readonly Leg[]>>;
  /** The gap of each cow at the swap, at +20 and at +40. */
  readonly settle?: readonly (readonly number[])[];
  readonly openGaps?: { readonly toDoor: readonly number[]; readonly between: number | null };
}

const LOSSES = new Set(["cow outside", "gate open"]);
const rangeOf = (values: readonly number[]): Range | null => values.length === 0 ? null : { min: Math.min(...values), max: Math.max(...values) };
const numbers = (values: readonly unknown[]): number[] => values.filter((value): value is number => typeof value === "number");

/**
 * One arm's summary: trials, those kept, each loss with where the cows crossed the gate, the ranges of the all-inside ticks, the ticks and each stop, the range of
 * the legs' farthest gaps, of the three settle reads (swap, +20, +40) and of the gaps at the open (each cow to the doorway, and between two cows).
 */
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
    legGap: rangeOf(done.flatMap(([, row]) => Object.values(row.legs ?? {}).flatMap((legs) => legs.map((leg) => leg.farthestGap)))),
    settleGap: [0, 1, 2].map((read) => rangeOf(done.flatMap(([, row]) => row.settle?.[read] ?? []))),
    openToDoor: rangeOf(done.flatMap(([, row]) => row.openGaps?.toDoor ?? [])),
    openBetween: rangeOf(numbers(done.map(([, row]) => row.openGaps?.between))),
    restsOn: RESTS_ON[arm] ?? "",
  };
}

/** The rows of a run by trial name (`P9#2`) grouped by arm. */
export function summarizeArms(results: Record<string, unknown>) {
  const byArm: Record<string, [string, SummaryRow][]> = {};
  for (const [trial, row] of Object.entries(results)) (byArm[trial.split("#")[0]!] ??= []).push([trial, row as SummaryRow]);
  return Object.fromEntries(Object.entries(byArm).map(([arm, trials]) => [arm, summarizeArm(trials, arm)]));
}
