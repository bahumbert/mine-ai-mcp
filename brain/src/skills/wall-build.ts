// Building one claimed gate or stretch of the village wall (collaboration S5, Task 14, spec D6): walk to it, read it
// fresh, dig what stands in its cells, place the blocks, read it again, and say what stands and what was placed. A cut gate
// and a take-down of an old stretch (spec D9) dig the bot's own noted cells the same way.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { BUILD_REACH } from "../../../src/navigation/index.ts";
import type { ActOutcome } from "../body.ts";
import { areaKey, type BlockArea, type BotSnapshot, errorCode, type ForegroundTool, type ItemCount, type Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { BuiltCell } from "../village/notes.ts";
import { isExit, shutSides } from "../village/wall-exits.ts";
import { type Column, columnKey, type EdgeSide, shapeOf, step } from "../village/wall-line.ts";
import { holdsNoted } from "../village/wall-noted.ts";
import { boxOfUnit, lightForms, rereadColumns, rereadUnits, type WallContext, type WallFacts, type WallMemo, type WallSite } from "../village/wall-read.ts";
import { type GapWhy, level, surveyGate, surveyStretch } from "../village/wall-survey.ts";
import { walkKeepInput } from "../walk-keep.ts";
import { sendPart } from "./house-parts.ts";
import { GO_TO_RANGE } from "./positions.ts";
import { leftReasons, onlyRefused } from "./structure-audit.ts";

/** A gate or a stretch of the line a `wall` step may name: its columns, and the blocks it still takes (0: none to place). */
export interface Part {
  readonly id: string;
  readonly gate: boolean;
  readonly side: EdgeSide;
  readonly columns: readonly Column[];
  readonly needs: number;
  /** A cut gate (spec D9): the noted cells of the old wall it digs, the fence gate goes in the lowest of them. */
  readonly cut?: readonly BuiltCell[];
  /** An old stretch to take down (spec D9): its noted cells, dug and not replaced. */
  readonly takeDown?: readonly BuiltCell[];
}

/** One claimed part and what building it takes. */
export interface PartJob {
  readonly context: SkillContext;
  readonly read: WallContext;
  readonly site: WallSite;
  readonly memo: WallMemo;
  readonly part: Part;
  /** The full block (a stretch) or fence gate (a gate) to place. */
  readonly material: string;
  /** Why the part may not be closed now, asked before the first block goes in; null when it may. */
  readonly closingRefusal: () => Promise<string | null>;
  /** Keeps the cells the step placed as the bot's own. */
  readonly note: (cells: readonly BuiltCell[]) => void;
  /** Keeps the cells blocks were sent to that the last read could not see, to be read later. */
  readonly unseen: (cells: readonly BuiltCell[]) => void;
  /** Drops the cells dug out of the wall from the note. */
  readonly forget: (cells: readonly BuiltCell[]) => void;
  /** The note's cells as they are now: `site.built` is the list the step started with. */
  readonly built: () => readonly BuiltCell[];
  /** What the answer says to send next, read after the work (`not`: a part it sets aside); none once nothing is left. */
  readonly next: (not?: string) => Promise<string | undefined>;
}

/** Why nothing was sent to a part; `elsewhere`: the same step would be refused again, so the answer names another. */
interface Refused {
  readonly detail: string;
  readonly elsewhere?: true;
}

/** What `build_structure` left unbuilt, in its own words; `repeats`: the same call would be refused again. */
interface BuildSaid {
  readonly reasons: string[];
  repeats: boolean;
}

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

const failed = (detail: string): SkillResult => ({ status: "failed", detail });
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

/** True when the step ends with this action: stopped, or the action cancelled under it (a death). */
const ended = (context: SkillContext, outcome: ActOutcome): boolean => context.signal.aborted || outcome.status === "cancelled";

/** Sends one action of the build; true when the step ends here. */
async function send(context: SkillContext, tool: ForegroundTool, input: Record<string, unknown>, why: string): Promise<boolean> {
  return ended(context, await context.body.act(tool, input, why, { signal: context.signal }));
}

/**
 * Sends one `build_structure` call of the wall, its routes spending none of the `reserve` the part still takes (see
 * {@link sendPart}), and keeps what it left unbuilt in `said`; true when the step ends here.
 */
async function build(context: SkillContext, input: Record<string, unknown>, reserve: readonly ItemCount[], why: string, said: BuildSaid): Promise<boolean> {
  const outcome = await sendPart(context, { ...input, village_wall: true }, reserve, why);
  if (outcome.status !== "succeeded") {
    const left = leftReasons(outcome.result);
    said.reasons.push(...(left.length > 0 ? left : [outcome.error ?? `build_structure ${outcome.status}`]));
    said.repeats ||= onlyRefused(outcome.result) > 0 || errorCode(outcome.error ?? null) === "BUILD_PROTECTED_REGION";
  }
  return ended(context, outcome);
}

/** The column next to `middle` on the land and off the line, else `middle` itself. */
function insideOf(site: WallSite, middle: Column): Column {
  const line = new Set(site.line.map(columnKey));
  const land = shapeOf(site.land).landKeys;
  const beside = ([[0, 1], [0, -1], [1, 0], [-1, 0]] as const).map((delta) => step(middle, delta));
  return beside.find((column) => land.has(columnKey(column)) && !line.has(columnKey(column))) ?? middle;
}

/**
 * Walks to the floor just inside the part's middle unless a column of it is already in reach, placing none of the blocks
 * the part takes on the way; `build_structure` walks on from there. True when the step ends here.
 */
async function walkToPart(job: PartJob): Promise<boolean> {
  const { context, site, part, material } = job;
  const { position } = await context.runtime.status();
  if (part.columns.some((column) => Math.hypot(column.x + 0.5 - position.x, column.z + 0.5 - position.z) <= BUILD_REACH)) return false;
  const target = insideOf(site, part.columns[Math.floor(part.columns.length / 2)]!);
  const keep = walkKeepInput({ items: [], reserve: part.needs > 0 ? [{ item: material, count: part.needs }] : [], scaffold: [] });
  return send(context, "navigate", { x: target.x, z: target.z, near_y: Math.floor(position.y), open_floor: true, range: GO_TO_RANGE, ...keep }, `Walk to the wall at ${part.id}.`);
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

/** The gates and stretches not read standing, by the note's runs (the old inner runs are no part of the line). */
const openRuns = (facts: WallFacts): Set<string> => new Set(facts.runs.filter((run) => run.state !== "old" && run.state !== "standing").map((run) => run.id));

/**
 * Every gate and stretch reads standing now. The ones kept as open are read first, one at a time (the step's own first),
 * so an open wall costs two reads; a missing gate is read with the other gates, its run id naming a side its unit's has not.
 */
async function wallClosed({ context, read, site, memo, part }: PartJob): Promise<boolean> {
  const reread = (wants: (id: string, inner: boolean) => boolean) => rereadUnits(read, site, memo, wants, context.signal);
  const open = [...openRuns((await reread(() => false)).facts)].sort((a, b) => Number(b === part.id) - Number(a === part.id));
  for (const id of open) {
    const wants = id.startsWith("gate ") ? (other: string) => other.startsWith("gate ") : (other: string) => other === id;
    if (openRuns((await reread(wants)).facts).has(id)) return false;
  }
  const all = await reread((_id, inner) => !inner);
  return all.facts.complete && all.missed.size === 0 && openRuns(all.facts).size === 0;
}

/** The hostile kinds whose nearest mob stands inside the wall: the status gives one place a kind, so at least so many. */
function hostileInside(site: WallSite, mobs: BotSnapshot["mobs"]): number {
  const line = new Set(site.line.map(columnKey));
  return mobs.filter(({ hostile, position }) => {
    if (!hostile || position === undefined) return false;
    const [x, y, z] = [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)];
    return !line.has(columnKey({ x, z })) && site.land.some(({ min, max }) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z);
  }).length;
}

/** That the wall is closed, and the hostile mobs inside it, when both are so now; else nothing. */
async function closedClause(job: PartJob): Promise<string> {
  if (!(await wallClosed(job))) return "";
  const inside = hostileInside(job.site, (await job.context.runtime.status()).mobs);
  const mobs = inside === 0 ? "" : `; at least ${inside} hostile mob${inside === 1 ? " is" : "s are"} inside it`;
  return `; the wall is closed${mobs}`;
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

const PICK_ANOTHER = "pick another stretch or gate, or do something else";
const couldNotRead = (id: string): string => `could not read ${id}: go closer to it, then send wall again`;

/** The answer with what to send next, when the wall has something to say. */
async function thenNext(job: PartJob, detail: string, not?: string): Promise<string> {
  const next = await job.next(not);
  return next === undefined ? detail : `${detail}; ${next}`;
}

/** This part set aside for good, and another named. */
const elsewhere = (job: PartJob, detail: string): Promise<string> => thenNext(job, detail, job.part.id);

/** The step that goes on with this part, written whole. */
function sameStep({ part, material }: PartJob): string {
  const does = part.takeDown !== undefined ? { take_down: true } : part.gate ? { gate: material } : { block: material };
  return `send ${JSON.stringify({ skill: "wall", stretch: part.id, ...does })} to go on`;
}

const refusedPart = async (job: PartJob, refusal: Refused): Promise<SkillResult> => failed(refusal.elsewhere === true ? await elsewhere(job, refusal.detail) : refusal.detail);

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
async function buildCut(job: PartJob, cells: readonly BuiltCell[]): Promise<SkillResult> {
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

/** How many old stretches are still to take down, as read now; "" when none. */
async function oldLeft({ read, site, memo, built, context }: PartJob): Promise<string> {
  const { facts } = await rereadUnits(read, { ...site, built: built() }, memo, () => false, context.signal);
  const left = facts.old.length;
  return left === 0 ? "" : `; ${left} old ${left === 1 ? "stretch" : "stretches"} left to take down`;
}

/** What the take-down answers from the read after it: done when no dug cell stands, else how many do and what next. */
async function takeDownAnswer(job: PartJob, { holding, said }: Cut, after: BlockArea | undefined): Promise<SkillResult> {
  const { part } = job;
  if (!sawAll(after, holding)) return failed(couldNotRead(part.id));
  const standing = holding.filter((cell) => holdsNoted(cell.block, after.blocks.get(areaKey(cell.x, cell.y, cell.z)))).length;
  if (standing === 0) return { status: "done", detail: await thenNext(job, `took down the old wall ${part.id}: ${holding.length} blocks dug${await oldLeft(job)}`) };
  const why = said.reasons.length > 0 ? ` (${said.reasons.join(", ")})` : "";
  const short = `could not take down all of ${part.id}: ${standing} of ${holding.length} blocks still stand${why}`;
  return failed(said.repeats ? await elsewhere(job, `${short}; ${PICK_ANOTHER}`) : `${short}; ${sameStep(job)}`);
}

/**
 * An old stretch (spec D9): walks to it, digs its noted cells that still hold their block, gates included, and picks up what
 * stood there. {@link settleCut} runs on every way out.
 */
async function takeDown(job: PartJob, cells: readonly BuiltCell[]): Promise<SkillResult> {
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
