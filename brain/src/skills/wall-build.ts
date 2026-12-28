// Building one claimed gate or stretch of the village wall (collaboration S5, Task 14, spec D6): walk to it, read it
// fresh, dig what stands in its cells, place the blocks, read it again, and say what stands and what was placed.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { areaKey, type BlockArea, type Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import type { BuiltCell } from "../village/notes.ts";
import { isExit, shutSides } from "../village/wall-exits.ts";
import { columnKey, shapeOf } from "../village/wall-line.ts";
import { holdsNoted } from "../village/wall-noted.ts";
import { boxOfUnit, lightForms } from "../village/wall-read.ts";
import { type GapWhy, level, surveyGate, surveyStretch } from "../village/wall-survey.ts";
import { closedClause, couldNotRead, elsewhere, failed, PICK_ANOTHER, type Refused, refusedPart, sameStep, thenNext } from "./wall-answer.ts";
import { buildCut, takeDown } from "./wall-cut.ts";
import { build, type BuildSaid, type PartJob, send, walkToPart } from "./wall-job.ts";

/** One column of the part as read now: its gap, or unread, or the cells still to clear and fill; none of these: it stands. */
interface ColumnNow {
  readonly gap?: { readonly why: GapWhy; readonly block?: string };
  readonly unread: boolean;
  readonly fill: readonly Position[];
  readonly clear: readonly Position[];
}

/** The part as read now. `read`: undefined when the call failed. `refusal`: why nothing may be sent to it. */
interface PartNow {
  readonly read?: BlockArea;
  readonly columns: readonly ColumnNow[];
  readonly refusal?: Refused;
}

const UNREAD_COLUMN: ColumnNow = { unread: true, fill: [], clear: [] };
const STANDING_COLUMN: ColumnNow = { unread: false, fill: [], clear: [] };

/** What the answer says of a gap, by the survey's reason; `occupied` names its block too. */
const GAP_WORDS: Readonly<Record<GapWhy, string>> = {
  taken: "in another's claim", steep: "too steep", roofed: "under a roof", house: "part of a house", water: "under deep water", lava: "holding lava", occupied: "occupied",
};

const stands = (column: ColumnNow): boolean => !column.unread && column.gap === undefined && column.fill.length === 0 && column.clear.length === 0;

/** A gate as read now: standing, or the one cell it goes in; a gate that may not be put there is refused. */
function gateNow(read: BlockArea, job: PartJob): PartNow {
  const { site, part } = job;
  const column = part.columns[0]!;
  const gate = surveyGate(read, column, site.land, site.line, site.houses);
  if (gate.state === "unread") return { read, columns: [UNREAD_COLUMN], refusal: { detail: couldNotRead(part.id) } };
  if (gate.state === "standing") return { read, columns: [STANDING_COLUMN] };
  if (gate.y === undefined) return { read, columns: [UNREAD_COLUMN], refusal: { detail: `the ground at ${part.id} is too steep for a gate now: ${PICK_ANOTHER}`, elsewhere: true } };
  const leads = () => isExit(column, shapeOf(site.land), new Set(site.line.map(columnKey)), new Set(), shutSides(read, column, gate.y!));
  if (!level(read, column, site.land, site.line, site.foreign, site.houses) || !leads()) {
    return { read, columns: [UNREAD_COLUMN], refusal: { detail: `${part.id} takes no gate now: the ground there is not flat, or something stands in its two cells or right before or behind it; clear it, or pick another stretch or gate`, elsewhere: true } };
  }
  return { read, columns: [{ unread: false, fill: [{ x: column.x, y: gate.y, z: column.z }], clear: [] }] };
}

/** A stretch as read now, column by column, so an unread one leaves the others judged. */
function stretchNow(read: BlockArea, job: PartJob): PartNow {
  const { site, part, read: context } = job;
  const forms = lightForms(context.lightBlock);
  const columns = part.columns.map((column): ColumnNow => {
    const state = surveyStretch(read, { id: part.id, side: part.side, columns: [column] }, site.land, site.line, site.foreign, site.houses, forms);
    const gap = state.gaps[0];
    return { unread: state.unread, fill: state.fill, clear: state.clear, ...(gap !== undefined && { gap: { why: gap.why, ...(gap.block !== undefined && { block: gap.block }) } }) };
  });
  return { read, columns };
}

/** The part read from the world now; every column unread when the read fails. */
async function surveyPart(job: PartJob): Promise<PartNow> {
  const box = boxOfUnit(job.site, job.part.columns);
  const read = await job.read.source.blocksIn(box.min, box.max).catch(() => undefined);
  if (read !== undefined) return job.part.gate ? gateNow(read, job) : stretchNow(read, job);
  const refusal = job.part.gate ? { refusal: { detail: couldNotRead(job.part.id) } } : {};
  return { columns: job.part.columns.map(() => UNREAD_COLUMN), ...refusal };
}

/** Digs what stands in the cells and picks it up, then places the blocks; true when the step ends here. */
async function dig(job: PartJob, plan: PartNow, said: BuildSaid): Promise<boolean> {
  const { context, part, material } = job;
  const clear = plan.columns.flatMap((column) => column.clear).map((cell) => ({ ...cell, block_name: DIG_CLEAR_BLOCK }));
  const facing = part.gate ? { facing: part.side } : {};
  const blocks = plan.columns.flatMap((column) => column.fill).map((cell) => ({ ...cell, block_name: material, ...facing }));
  const reserve = [{ item: material, count: blocks.length }];
  if (clear.length > 0) {
    if (await build(context, { blocks: clear, remove_wrong_blocks: true }, reserve, `Clear the wall cells of ${part.id}.`, said)) return true;
    if (await send(context, "pick_up_items", {}, `Pick up what stood in ${part.id}.`)) return true;
  }
  return build(context, { blocks, remove_wrong_blocks: false }, reserve, `Build the village wall at ${part.id}.`, said);
}

/** Notes the cells that read the block now as the bot's own, and keeps those the read cannot see. */
function keepPlaced(job: PartJob, cells: readonly Position[], after: PartNow): number {
  const seen = ({ x, y, z }: Position) => after.read?.blocks.get(areaKey(x, y, z));
  const own = (cell: Position): BuiltCell => ({ x: cell.x, y: cell.y, z: cell.z, block: job.material });
  const placed = cells.filter((cell) => holdsNoted(job.material, seen(cell))).map(own);
  if (placed.length > 0) job.note(placed);
  const unseen = cells.filter((cell) => (seen(cell) ?? "unloaded") === "unloaded").map(own);
  if (unseen.length > 0) job.unseen(unseen);
  return placed.length;
}

/** The build, and on every way out one more read of the part and the note of what it placed. */
async function lay(job: PartJob, plan: PartNow): Promise<{ readonly stopped: boolean; readonly after: PartNow; readonly placed: number; readonly said: BuildSaid }> {
  const said: BuildSaid = { reasons: [], repeats: false };
  let stopped = false;
  let after = plan;
  let placed = 0;
  try {
    stopped = await dig(job, plan, said);
  } finally {
    after = await surveyPart(job);
    placed = keepPlaced(job, plan.columns.flatMap((column) => column.fill), after);
  }
  return { stopped, after, placed, said };
}

/** Why the columns left do not stand, each cause with its count. */
function leftWhy(left: readonly ColumnNow[], reasons: readonly string[]): string {
  const causes = new Map<string, number>();
  for (const { gap, unread } of left) {
    const block = gap?.block === undefined ? "" : ` by ${gap.block}`;
    const cause = gap !== undefined ? `${GAP_WORDS[gap.why]}${block}` : unread ? "unread" : "not filled";
    causes.set(cause, (causes.get(cause) ?? 0) + 1);
  }
  const why = reasons.length === 0 ? "" : ` (${reasons.join(", ")})`;
  return [...causes].map(([cause, count]) => `${count} ${cause}${cause === "not filled" ? why : ""}`).join(", ");
}

/** What stands now: done when every column does, else failed with how many are left, why, and what to do next. */
async function answer(job: PartJob, now: PartNow, placed: number, { reasons, repeats }: BuildSaid): Promise<SkillResult> {
  const where = `the ${job.part.side} wall, ${job.part.id}`;
  const built = `built ${where}: ${placed} ${job.material} placed`;
  const left = now.columns.filter((column) => !stands(column));
  if (left.length === 0) return { status: "done", detail: await thenNext(job, `${placed === 0 ? `${where}, already stands: nothing placed` : built}${await closedClause(job)}`) };
  // Another try helps a column with no lasting gap, unless the build placed nothing for a reason that stays.
  const again = left.some((column) => column.gap === undefined) && !(placed === 0 && repeats);
  const short = `${placed === 0 ? `nothing placed in ${where}` : built}; ${left.length} column${left.length === 1 ? "" : "s"} left: ${leftWhy(left, reasons)}`;
  return failed(again ? `${short}; ${sameStep(job)}` : await elsewhere(job, `${short}; ${PICK_ANOTHER}`));
}

/** Builds the claimed part from where it stands now, or takes it down; a part with nothing to place is answered as it reads. */
export async function buildPart(job: PartJob): Promise<SkillResult> {
  if (job.part.takeDown !== undefined) return takeDown(job, job.part.takeDown);
  if (job.part.cut !== undefined) return buildCut(job, job.part.cut);
  if (await walkToPart(job)) return { status: "stopped" };
  job.context.signal.throwIfAborted();
  const plan = await surveyPart(job);
  if (plan.refusal !== undefined) return refusedPart(job, plan.refusal);
  if (plan.columns.every((column) => column.fill.length === 0)) return answer(job, plan, 0, { reasons: [], repeats: false });
  const refusal = await job.closingRefusal();
  if (refusal !== null) return failed(refusal);
  const { stopped, after, placed, said } = await lay(job, plan);
  return stopped ? { status: "stopped" } : answer(job, after, placed, said);
}
