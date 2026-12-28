// What the kept reads say of the village wall (collaboration S5, spec D2, D5 and D9): its gates, its stretches and old or
// sealed runs, whether it is closed, and the runs the `village_wall` note writes.
import type { Position } from "../runtime-types.ts";
import type { BuiltCell } from "./notes.ts";
import { WALL_NOTE_MAX_RUNS } from "./notes.ts";
import { lineBuildable, type OldStretch, oldStretches } from "./wall-old.ts";
import { isExit } from "./wall-exits.ts";
import { type Gate, sealedParts } from "./wall-gates.ts";
import { columnKey, type Column, range, shapeOf, sideOfLine, type Stretch, stretches } from "./wall-line.ts";
import { barrierKeys, gateInputOf, isComplete, keptRunOf, newGates, runIdOf, standingColumns, type WallMemo } from "./wall-memo.ts";
import type { WallSite } from "./wall-site.ts";
import type { GapWhy } from "./wall-survey.ts";

/**
 * A gate as the wall lists it: a new one (not standing, `leadsOut` true) or a standing one. A cut gate (`cut`, spec D9) also
 * lists `cells`: the noted cells it digs, the lowest of them is `y`.
 */
export type WallGate = Gate & { readonly standing: boolean; readonly y?: number; readonly leadsOut: boolean; readonly cells?: readonly BuiltCell[] };

/** One stretch, gate or inner run of the wall, as the `village_wall` note writes it. */
export type WallRun = {
  readonly id: string;
  readonly from: { readonly x: number; readonly z: number };
  readonly to: { readonly x: number; readonly z: number };
  readonly state: "standing" | "to_build" | "gap" | "unread" | "old";
  /** `sealed`: a part of the land that no gate reaches and that the bot's old wall seals (complete walls only, spec D9). */
  readonly why?: GapWhy | "sealed";
  /** The blocks the run needs: the cells to place (a gate: its one block). Zero unless `to_build`, or a `gap` run with columns still to fill. */
  readonly fill: number;
  /** A run with blocks to place some of whose columns stand (a mend, or a natural barrier on the line): spec D10's "partly standing". */
  readonly partlyStanding: boolean;
};

/** A run as the `village_wall` note saves it: what only the fresh read says (the blocks needed, partly standing) is left out. */
export type WallNoteRun = Omit<WallRun, "fill" | "partlyStanding">;

export type WallFacts = {
  readonly gates: readonly WallGate[];
  /** The cells that stand now: every standing column's bottom to top, and the standing gates' cells. */
  readonly standing: readonly Position[];
  readonly runs: readonly WallRun[];
  /** Whether every line column and inner run has been read, so the gates are final. */
  readonly complete: boolean;
  /** Closed (spec D5): complete, and every stretch and gate run stands with no gap. Nothing else in the bots relies on it. */
  readonly closed: boolean;
  /** The bot's own cells now on an inner edge (spec D9), whether or not they may be taken down yet. */
  readonly old: readonly OldStretch[];
  /** The take-down is due (spec D9): complete, with nothing of the line left to build (a gap is nothing to build). */
  readonly takeDownDue: boolean;
};

function standingCells(site: WallSite, memo: WallMemo, gates: readonly WallGate[]): Position[] {
  const columns = site.line.flatMap((column) => {
    const kept = memo.columns.get(columnKey(column));
    return kept === undefined ? [] : kept.state.standing.flatMap((seg) => range(seg.bottom, seg.top).map((y) => ({ x: column.x, y, z: column.z })));
  });
  return [...columns, ...gates.flatMap((gate) => (gate.standing && gate.y !== undefined ? [{ x: gate.x, y: gate.y, z: gate.z }] : []))];
}

/** The gates of the wall: the standing ones always; the new ones only once the wall is complete (spec D2). */
function gatesFacts(site: WallSite, memo: WallMemo, complete: boolean): WallGate[] {
  const shape = shapeOf(site.land);
  const standing = standingColumns(site, memo);
  const standingKeys = new Set(standing.map(columnKey));
  const lineKeys = new Set(site.line.map(columnKey));
  const blocked = new Set([...barrierKeys(site, memo)].filter((key) => !standingKeys.has(key)));
  const standingGates = standing.flatMap((column): WallGate[] => {
    const side = sideOfLine(column, shape.outside);
    if (side === undefined) return [];
    const kept = memo.columns.get(columnKey(column));
    return [{ id: `gate ${side} ${columnKey(column)}`, side, x: column.x, z: column.z, standing: true, y: kept?.gate.y, leadsOut: isExit(column, shape, lineKeys, blocked, kept?.shut) }];
  });
  const missing = complete ? newGates(site, memo).map((gate): WallGate => (gate.cut === true ? cutGateOf(gate, memo) : { ...gate, standing: false, y: memo.columns.get(columnKey(gate))?.gate.y, leadsOut: true })) : [];
  return [...standingGates, ...missing];
}

/** A cut gate (spec D9): its noted cells that still hold their block, and the lowest of them as its row. */
function cutGateOf(gate: Gate, memo: WallMemo): WallGate {
  const held = memo.opens.get(columnKey(gate))?.held ?? [];
  return { ...gate, standing: false, y: held.length > 0 ? Math.min(...held.map((cell) => cell.y)) : undefined, cells: held, leadsOut: true };
}

/**
 * The sealed parts of a complete wall (spec D9): each part no gate reaches, that the bot's own old wall (its barriers and its
 * standing line columns) seals, as one gap run from its first column. A wall the bot did not place is never named here.
 */
function sealedRunsOf(site: WallSite, memo: WallMemo, gates: readonly WallGate[]): WallRun[] {
  const stood = site.line.filter((column) => (memo.columns.get(columnKey(column))?.state.standing.length ?? 0) > 0);
  const walls = new Set([...barrierKeys(site, memo), ...stood.map(columnKey)]);
  return sealedParts(gateInputOf(site, memo), gates, walls).map((column): WallRun => {
    const at = { x: column.x, z: column.z };
    return { id: `sealed ${columnKey(column)}`, from: at, to: at, state: "gap", why: "sealed", fill: 0, partlyStanding: false };
  });
}

/** The wall's facts from the reads kept; `runs`: the land's inner runs as they are now. */
export function factsOf(site: WallSite, memo: WallMemo, runs: readonly Column[][]): WallFacts {
  const complete = isComplete(site, memo, runs);
  const gates = gatesFacts(site, memo, complete);
  // The line is cut at every listed gate (`cutColumns`' columns), so the new gates are computed once here.
  const stretchRuns = stretches(site.land, site.line, gates).map((stretch) => runOfStretch(stretch, memo));
  const gateRuns = gates.map((gate): WallRun => ({ id: gate.id, from: { x: gate.x, z: gate.z }, to: { x: gate.x, z: gate.z }, state: gate.standing ? "standing" : "to_build", fill: gate.standing ? 0 : 1, partlyStanding: false }));
  const oldRuns = runs.flatMap((run): WallRun[] => {
    const kept = keptRunOf(memo, run);
    if (kept === undefined || kept.barriers.length === 0) return [];
    const first = kept.barriers[0]!;
    const last = kept.barriers[kept.barriers.length - 1]!;
    return [{ id: runIdOf(run), from: first, to: last, state: "old", fill: 0, partlyStanding: false }];
  });
  const sealedRuns = complete ? sealedRunsOf(site, memo, gates) : [];
  const allRuns = [...stretchRuns, ...gateRuns, ...oldRuns, ...sealedRuns];
  const takeDownDue = complete && !lineBuildable(site.line, (column) => memo.columns.get(columnKey(column))?.state, gates);
  return { gates, standing: standingCells(site, memo, gates), runs: allRuns, complete, closed: closedOf(complete, allRuns), old: oldStretches(site, memo.old, runs), takeDownDue };
}

/** Closed (spec D5): the wall is complete and every stretch, gate and sealed run (not an old one) stands; a wall with none is not closed. */
function closedOf(complete: boolean, runs: readonly WallRun[]): boolean {
  const walled = runs.filter((run) => run.state !== "old");
  return complete && walled.length > 0 && walled.every((run) => run.state === "standing");
}

/** One stretch as a note run: unread, a gap (its first gap's reason), to build, or standing. */
function runOfStretch(stretch: Stretch, memo: WallMemo): WallRun {
  const from = stretch.columns[0]!;
  const to = stretch.columns[stretch.columns.length - 1]!;
  const kept = stretch.columns.map((column) => memo.columns.get(columnKey(column)));
  if (kept.some((k) => k === undefined)) return { id: stretch.id, from, to, state: "unread", fill: 0, partlyStanding: false };
  const gaps = kept.flatMap((k) => k!.state.gaps);
  // A gap run keeps what its other columns take: the step builds them, so it is work like any stretch to build.
  const fills = kept.some((k) => k!.state.fill.length > 0 || k!.state.clear.length > 0);
  const fill = kept.reduce((sum, k) => sum + k!.state.fill.length, 0);
  const standing = kept.some((k) => k!.state.standing.length > 0);
  const work = { fill: fills ? fill : 0, partlyStanding: fills && standing };
  if (gaps.length > 0) return { id: stretch.id, from, to, state: "gap", why: gaps[0]!.why, ...work };
  return { id: stretch.id, from, to, state: fills ? "to_build" : "standing", ...work };
}

/**
 * The note's runs: the runs when they changed since the last note, else undefined (no write for an unchanged wall). Nothing
 * is written while no column or run has been kept: a pass whose reads all failed says nothing (spec D5).
 */
export function wallNoteRuns(memo: WallMemo, facts: WallFacts): WallNoteRun[] | undefined {
  if (memo.columns.size === 0 && memo.runs.size === 0) return undefined;
  const runs = facts.runs.map(({ fill: _fill, partlyStanding: _partlyStanding, ...run }): WallNoteRun => run);
  const json = JSON.stringify(runs);
  if (json === memo.noted) return undefined;
  memo.noted = json;
  return runs.slice(0, WALL_NOTE_MAX_RUNS);
}
