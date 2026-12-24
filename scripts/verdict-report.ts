/** The gate report of `verdicts report`: the counts of the run records against the spec's "Gate to `skip`" and their detail lines. Read-only. */
import { join } from "node:path";
import { AUDIT_MS, readJson, readRuns, type RunFile, type RunRecord } from "./verdict-store.ts";

const MIN_SHADOW_RUNS = 30;
const MIN_COMMITS = 10;
const MIN_SKIP_FILES = 5000;

const GATE_RULE = (text: string, met: boolean): string => `${text}: ${met ? "met" : "NOT met"}`;

interface SkipFile {
  run: RunRecord;
  file: RunFile;
}

function loadStored(run: RunRecord): boolean {
  return Number.isFinite(run.loadStart) && Number.isFinite(run.loadEnd);
}

function overCores(run: RunRecord): boolean {
  return run.loadStart > run.cores || run.loadEnd > run.cores;
}

/** The would-skips whose pass came from another commit than the run's. */
function wouldSkips(runs: RunRecord[]): SkipFile[] {
  return runs.flatMap((run) =>
    run.files.filter((file) => file.wouldSkip && file.passCommit !== run.commit).map((file) => ({ run, file })),
  );
}

function auditFresh(dir: string, now: number): boolean {
  const stale = readJson<{ at: number }>(join(dir, "stale-audit.json"));
  return stale !== null && typeof stale.at === "number" && now - stale.at >= 0 && now - stale.at <= AUDIT_MS;
}

/** The gate of the spec's "Gate to `skip`", one line per condition, then the named reds and unknowns and the detail. */
export function reportLines(dir: string, format: string, now: number): string[] {
  const runs = readRuns(dir).filter((run) => run.format === format);
  const counted = runs.filter((run) => loadStored(run) && !overCores(run));
  const shadow = counted.filter((run) => run.mode === "shadow");
  const skips = wouldSkips(shadow);
  const reds = skips.filter((skip) => skip.file.red === true);
  const unknown = skips.filter((skip) => skip.file.red === "unknown");
  const commits = new Set(shadow.map((run) => run.commit)).size;
  return [
    GATE_RULE(`shadow runs: ${shadow.length} (at least ${MIN_SHADOW_RUNS})`, shadow.length >= MIN_SHADOW_RUNS),
    GATE_RULE(`commits: ${commits} (at least ${MIN_COMMITS})`, commits >= MIN_COMMITS),
    GATE_RULE(`would-skip file runs: ${skips.length} (at least ${MIN_SKIP_FILES})`, skips.length >= MIN_SKIP_FILES),
    GATE_RULE(`would-skip red: ${reds.length} (0 allowed)`, reds.length === 0),
    ...reds.map((skip) => `  red would-skip: ${skip.file.file} ${skip.run.commit}`),
    GATE_RULE(`would-skip unknown: ${unknown.length} (0 allowed)`, unknown.length === 0),
    ...unknown.map((skip) => `  unknown would-skip: ${skip.file.file} ${skip.run.commit}`),
    GATE_RULE("audit --stale within 7 days", auditFresh(dir, now)),
    ...detailLines(runs, counted),
  ];
}

function detailLines(runs: RunRecord[], counted: RunRecord[]): string[] {
  const above = runs.filter((run) => loadStored(run) && overCores(run));
  const aboveReds = above.flatMap((run) =>
    run.files.filter((file) => file.red === true).map((file) => `above cores red: ${file.file} ${run.commit}`),
  );
  return [
    `runs above cores (not counted): ${above.length}`,
    ...aboveReds,
    ...whyLines(counted),
    ...storedLines(counted),
    ...partLines(counted),
  ];
}

function whyLines(runs: RunRecord[]): string[] {
  return countLines(runs, (file) => file.why, "why");
}

/** One line per `stored` value of the files (a record of an older format has none: not listed). */
function storedLines(runs: RunRecord[]): string[] {
  return countLines(runs, (file) => file.stored, "stored");
}

function countLines(runs: RunRecord[], value: (file: RunFile) => string | undefined, label: string): string[] {
  const counts = new Map<string, number>();
  for (const file of runs.flatMap((run) => run.files)) {
    const name = value(file);
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, n]) => `${label} ${name}: ${n}`);
}

/** Adds the file to each part name whose value differs between the two records. */
function recordChangedParts(changed: Map<string, Set<string>>, before: RunFile, after: RunFile): void {
  const previous = before.parts ?? {};
  const current = after.parts ?? {};
  for (const name of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    if (previous[name] === current[name]) continue;
    changed.set(name, (changed.get(name) ?? new Set<string>()).add(after.file));
  }
}

/** Per part name, the files whose part value differs between two consecutive counted runs. */
function partLines(runs: RunRecord[]): string[] {
  const changed = new Map<string, Set<string>>();
  for (let i = 1; i < runs.length; i++) {
    const before = new Map(runs[i - 1].files.map((file) => [file.file, file] as const));
    for (const file of runs[i].files) {
      const previous = before.get(file.file);
      if (previous?.parts && file.parts) recordChangedParts(changed, previous, file);
    }
  }
  return [...changed].map(([name, files]) => `part ${name} changed: ${files.size} (${[...files].join(", ")})`);
}
