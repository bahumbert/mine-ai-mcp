// Digging the bot's own noted wall cells (collaboration S5, spec D9): a gate cut through its old wall, and the take-down of
// an old stretch.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { areaKey, type BlockArea, type ItemCount, type Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import type { BuiltCell } from "../village/notes.ts";
import { holdsNoted } from "../village/wall-noted.ts";
import { boxOfUnit, rereadColumns, rereadUnits } from "../village/wall-read.ts";
import { closedClause, couldNotRead, elsewhere, failed, PICK_ANOTHER, type Refused, refusedPart, sameStep, staysClause, thenNext } from "./wall-answer.ts";
import { build, type BuildSaid, type PartJob, send, walkToPart } from "./wall-job.ts";

/** True when the read saw every one of the cells: the call answered and none is in an unloaded chunk. */
const sawAll = (read: BlockArea | undefined, cells: readonly Position[]): read is BlockArea =>
  cells.every((cell) => (read?.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? "unloaded") !== "unloaded");

/** Why a cut gate cannot be built now: its cells could not be read, or none of its noted cells holds its block. */
function cutRefusal(id: string, read: BlockArea | undefined, cells: readonly BuiltCell[], holding: readonly BuiltCell[], gateY: number): Refused | undefined {
  if (!sawAll(read, cells)) return { detail: couldNotRead(id) };
  if (!holding.some((cell) => cell.y === gateY)) return { detail: `there is no wall stretch or gate "${id}" now: ${PICK_ANOTHER}`, elsewhere: true };
  return undefined;
}

/** What one cut sends: the noted cells it digs, and the gate it put in once its build was sent. */
interface Cut {
  holding: readonly BuiltCell[];
  sentGate?: BuiltCell;
  readonly said: BuildSaid;
}

/** Digs the noted cells still holding their blocks and picks up what fell; true when the step ends here. */
async function digNoted(job: PartJob, cut: Cut, reserve: readonly ItemCount[]): Promise<boolean> {
  const { context, part } = job;
  const digs = cut.holding.map((cell) => ({ x: cell.x, y: cell.y, z: cell.z, block_name: DIG_CLEAR_BLOCK }));
  return (await build(context, { blocks: digs, remove_wrong_blocks: true }, reserve, `Dig the old wall cells of ${part.id}.`, cut.said))
    || (await send(context, "pick_up_items", {}, `Pick up what stood in ${part.id}.`));
}

/** Digs the noted cells, then puts the gate at its cell; true when the step ends here. */
async function digAndGate(job: PartJob, cut: Cut, gate: Position): Promise<boolean> {
  const { context, part, material } = job;
  if (await digNoted(job, cut, [{ item: material, count: 1 }])) return true;
  // A dig refused for good leaves the cells standing: the gate would be refused the same way.
  if (cut.said.repeats) return false;
  const { x, y, z } = gate;
  cut.sentGate = { x, y, z, block: material };
  return build(context, { blocks: [{ x, y, z, block_name: material, facing: part.side }], remove_wrong_blocks: false }, [], `Put a gate through the old wall at ${part.id}.`, cut.said);
}

/**
 * On every way out of a cut: one more read. The cells read dug leave the note, a gate the cut sent and that stands joins it,
 * the cells it cannot see are kept to be read later, and the dug columns' wall units are read again. Returns that read.
 */
async function settleCut(job: PartJob, { holding, sentGate }: Cut, box: { min: Position; max: Position }): Promise<BlockArea | undefined> {
  const after = await job.read.source.blocksIn(box.min, box.max).catch(() => undefined);
  const sent = sentGate === undefined ? holding : [...holding, sentGate];
  const seen = (cell: Position) => after?.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? "unloaded";
  // With no read at all, every cell dug leaves the note; the watch notes again those it then finds standing.
  const gone = after === undefined ? holding : holding.filter((cell) => seen(cell) !== "unloaded" && !holdsNoted(cell.block, seen(cell)));
  const waiting = sent.filter((cell) => seen(cell) === "unloaded");
  if (gone.length > 0) job.forget(gone);
  if (sentGate !== undefined && seen(sentGate) === sentGate.block) job.note([sentGate]);
  if (waiting.length > 0) job.unseen(waiting);
  if (holding.length > 0) await rereadColumns(job.read, { ...job.site, built: job.built() }, job.memo, holding);
  return after;
}

/** A cut's way out: why nothing was dug (`refusal`), a stop, and the read of its cells afterwards. */
interface CutDone {
  readonly refusal?: Refused;
  readonly stopped: boolean;
  readonly after?: BlockArea;
}

/**
 * Walks to the part, reads its noted cells and runs `dig` on those still holding their block, unless `refuse` says why not;
 * {@link settleCut} runs on every way out.
 */
async function cutNoted(
  job: PartJob,
  cells: readonly BuiltCell[],
  cut: Cut,
  refuse: (read: BlockArea | undefined, holding: readonly BuiltCell[]) => Refused | undefined,
  dig: () => Promise<boolean>,
): Promise<CutDone> {
  const box = boxOfUnit(job.site, job.part.columns);
  let refusal: Refused | undefined;
  let stopped = false;
  let after: BlockArea | undefined;
  try {
    stopped = await walkToPart(job);
    job.context.signal.throwIfAborted();
    if (!stopped) {
      const read = await job.read.source.blocksIn(box.min, box.max).catch(() => undefined);
      const holding = cells.filter((cell) => holdsNoted(cell.block, read?.blocks.get(areaKey(cell.x, cell.y, cell.z))));
      refusal = refuse(read, holding);
      if (refusal === undefined) {
        cut.holding = holding;
        stopped = await dig();
      }
    }
  } finally {
    after = await settleCut(job, cut, box);
  }
  return { ...(refusal !== undefined && { refusal }), stopped, ...(after !== undefined && { after }) };
}

/** Why the gate is not in, and what to do next: the same call again only while the gate is still listed and may be taken. */
async function cutFailed(job: PartJob, { reasons, repeats }: BuildSaid): Promise<SkillResult> {
  const { context, read, site, memo, part, built } = job;
  const { facts } = await rereadUnits(read, { ...site, built: built() }, memo, () => false, context.signal);
  const again = !repeats && facts.gates.some((gate) => gate.id === part.id && !gate.standing);
  const why = `could not put a gate through your old wall at ${part.id}: ${reasons.length > 0 ? reasons.join(", ") : "nothing placed"}`;
  return failed(again ? `${why}; ${sameStep(job)}` : await elsewhere(job, `${why}; ${PICK_ANOTHER}`));
}

/**
 * A cut gate (spec D9), through the bot's own old wall: walks to it, digs the noted cells that still hold their block, picks up
 * what stood there, then puts the fence gate in the lowest of them. {@link settleCut} runs on every way out.
 */
export async function buildCut(job: PartJob, cells: readonly BuiltCell[]): Promise<SkillResult> {
  const { part, material } = job;
  const column = part.columns[0]!;
  const gateCell: Position = { x: column.x, y: Math.min(...cells.map((cell) => cell.y)), z: column.z };
  const said: BuildSaid = { reasons: [], repeats: false };
  const cut: Cut = { holding: [], said };
  const { refusal, stopped, after } = await cutNoted(job, cells, cut, (read, holding) => cutRefusal(part.id, read, cells, holding, gateCell.y), () => digAndGate(job, cut, gateCell));
  if (refusal !== undefined) return refusedPart(job, refusal);
  if (stopped) return { status: "stopped" };
  if (!sawAll(after, [gateCell])) return failed(couldNotRead(part.id));
  if (after.blocks.get(areaKey(gateCell.x, gateCell.y, gateCell.z)) === material) {
    return { status: "done", detail: await thenNext(job, `put a gate through your old wall at ${part.id}, the ${part.side} side${await closedClause(job)}`) };
  }
  return cutFailed(job, said);
}

/**
 * What a done take-down says of the old wall, as read now: where this stretch's run stays standing on purpose, and how many
 * stretches are still to take down. With none, every column that stays is named: a run left whole is never offered.
 */
async function oldAfter({ read, site, memo, built, context, part }: PartJob): Promise<string> {
  const now = { ...site, built: built() };
  const { facts } = await rereadUnits(read, now, memo, () => false, context.signal);
  const left = facts.old.length;
  const stays = staysClause(now, memo.old, left === 0 ? undefined : part.id);
  const count = left === 0 ? "" : `; ${left} old ${left === 1 ? "stretch" : "stretches"} left to take down`;
  return `${stays === undefined ? "" : `; ${stays}`}${count}`;
}

/** What the take-down answers from the read after it: done when no dug cell stands, else how many do and what next. */
async function takeDownAnswer(job: PartJob, { holding, said }: Cut, after: BlockArea | undefined): Promise<SkillResult> {
  const { part } = job;
  if (!sawAll(after, holding)) return failed(couldNotRead(part.id));
  const standing = holding.filter((cell) => holdsNoted(cell.block, after.blocks.get(areaKey(cell.x, cell.y, cell.z)))).length;
  if (standing === 0) return { status: "done", detail: await thenNext(job, `took down the old wall ${part.id}: ${holding.length} blocks dug${await oldAfter(job)}`) };
  const why = said.reasons.length > 0 ? ` (${said.reasons.join(", ")})` : "";
  const short = `could not take down all of ${part.id}: ${standing} of ${holding.length} blocks still stand${why}`;
  return failed(said.repeats ? await elsewhere(job, `${short}; ${PICK_ANOTHER}`) : `${short}; ${sameStep(job)}`);
}

/**
 * An old stretch (spec D9): walks to it, digs its noted cells that still hold their block, gates included, and picks up what
 * stood there. {@link settleCut} runs on every way out.
 */
export async function takeDown(job: PartJob, cells: readonly BuiltCell[]): Promise<SkillResult> {
  const { part } = job;
  const cut: Cut = { holding: [], said: { reasons: [], repeats: false } };
  const refuse = (read: BlockArea | undefined, holding: readonly BuiltCell[]): Refused | undefined => {
    if (!sawAll(read, cells)) return { detail: couldNotRead(part.id) };
    return holding.length === 0 ? { detail: `there is no old wall stretch "${part.id}" now: ${PICK_ANOTHER}`, elsewhere: true } : undefined;
  };
  const { refusal, stopped, after } = await cutNoted(job, cells, cut, refuse, () => digNoted(job, cut, []));
  if (refusal !== undefined) return refusedPart(job, refusal);
  return stopped ? { status: "stopped" } : takeDownAnswer(job, cut, after);
}
