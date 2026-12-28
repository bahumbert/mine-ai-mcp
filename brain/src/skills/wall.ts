// The `wall` step (collaboration S5, spec D6 and D9): a member builds one stretch of its village's wall, puts one gate in or
// takes one of its own old stretches down. The step is checked and its columns claimed here; wall-build.ts does it.
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { carried } from "../gathering/stacks.ts";
import { landOutOfReach } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { VillageBoard } from "../village/board.ts";
import type { BuiltCell } from "../village/notes.ts";
import { carriedForWall, enoughFor, fitsWallPart, nextOpenRun, nextWallPart, otherHolder, readCarried, type WallCarried, wallListHost, type WallListHost, wallStepOf } from "../village/wall-facts.ts";
import { columnKey, stretches } from "../village/wall-line.ts";
import { takeGoneCells } from "../village/wall-old.ts";
import type { WallMemo } from "../village/wall-memo.ts";
import { rereadForTakeDown, rereadUnits, rereadWall } from "../village/wall-read.ts";
import type { WallFacts, WallRun } from "../village/wall-runs.ts";
import { type WallContext, type WallSite, wallSite } from "../village/wall-site.ts";
import { SHOWN_IDS, staysClause } from "./wall-answer.ts";
import { buildPart } from "./wall-build.ts";
import type { Part, PartJob } from "./wall-job.ts";

/** What a `wall` step needs of the brain: the board its claim goes on, the wall watch's memo and the bot's own wall cells. */
export interface WallStepHost {
  readonly board: VillageBoard;
  memo(home: HomeRecord): WallMemo;
  /** The step changed the wall: the watch reads it again at its next pass. */
  stale(): void;
  /** The wall as the step just read it: what the prompt's list and the hint say from now. */
  keepRead(facts: WallFacts): void;
  /** The cells the bot placed for the wall (the `village_built` note as kept): a cut gate's cells are read from them. */
  built(): readonly BuiltCell[];
  /** Keeps the cells the step placed as the bot's own (the `village_built` note). */
  noteBuilt(cells: readonly BuiltCell[]): void;
  /** Drops the cells the step dug out of the wall from the note: they are no longer the bot's own (spec D9). */
  forget(cells: readonly BuiltCell[]): void;
  /** Cells the step sent blocks to and could not see afterwards (a death): the watch reads them later. */
  unseen(cells: readonly BuiltCell[]): void;
}

type WallStep = Extract<Step, { skill: "wall" }>;

/** What a step is judged by: the wall as just read, the part it names and the others. */
interface Judged {
  readonly facts: WallFacts;
  readonly parts: readonly Part[];
  readonly part: Part;
  /** Another stretch the line still stays open by: it takes blocks, was read now, and no other bot holds it. */
  readonly staysOpen: (part: Part) => boolean;
}

const WALL_WORKS = "the wall is built on your village's land";
const NOT_MEMBER = "you have no village wall here: only a member of a village builds its wall, in the world of its home; do something else";
const UNREAD = "could not read all of your village's wall: go closer to it, then send wall again";

const failed = (detail: string): SkillResult => ({ status: "failed", detail });

/** A member's wall as a step takes it: what it is read with, the land, the home and the step's host. */
type Member = { readonly read: WallContext; readonly site: WallSite; readonly home: HomeRecord; readonly host: WallStepHost };

/** What the wall is read with for this bot; undefined when it builds none (no home, another world, not a member). */
function memberRead(context: SkillContext, status: BotSnapshot): Member | undefined {
  const { wall: host, self } = context;
  const home = context.home?.() ?? null;
  if (host === undefined || self === undefined || home === null || !sameDimension(status.dimension, home.dimension)) return undefined;
  const read: WallContext = { source: context.runtime, self, dimension: home.dimension, at: status.position, home, areas: context.areas ?? [], claims: context.claims ?? [], lightBlock: context.lightBlock ?? "", built: host.built() };
  const site = wallSite(read);
  return site === undefined ? undefined : { read, site, home, host };
}

/** The gates, then the stretches between them, each with what it takes now. */
function partsOf(site: WallSite, facts: WallFacts, memo: WallMemo): Part[] {
  const gates = facts.gates.map((gate): Part => ({ id: gate.id, gate: true, side: gate.side, columns: [{ x: gate.x, z: gate.z }], needs: gate.standing ? 0 : 1, ...(gate.cells !== undefined && gate.cells.length > 0 && { cut: gate.cells }) }));
  const runs = stretches(site.land, site.line, facts.gates).map((stretch): Part => ({
    id: stretch.id,
    gate: false,
    side: stretch.side,
    columns: stretch.columns,
    needs: stretch.columns.reduce((sum, column) => sum + (memo.columns.get(columnKey(column))?.state.fill.length ?? 0), 0),
  }));
  return [...gates, ...runs];
}

/** Ids as a refusal lists them, at most {@link SHOWN_IDS}: each in quotes, as an id holds spaces and a comma of its own. */
function idList(named: readonly { readonly id: string }[]): string {
  const left = named.length - SHOWN_IDS;
  return `${named.slice(0, SHOWN_IDS).map(({ id }) => `"${id}"`).join(", ")}${left > 0 ? ` and ${left} more` : ""}`;
}

/** The parts with something to build as a refusal lists them: the gates first, then the stretches nearest first. */
function openList(parts: readonly Part[], at: BotSnapshot["position"]): string {
  const away = (part: Part) => Math.min(...part.columns.map((column) => Math.hypot(column.x - at.x, column.z - at.z)));
  const open = parts.filter((part) => part.needs > 0).sort((a, b) => Number(b.gate) - Number(a.gate) || away(a) - away(b));
  if (open.length === 0) return "nothing of the wall is left to build; do something else";
  return `open: ${idList(open)}`;
}

/** A refusal with what it says next, when it has something to say. */
const andNext = (refusal: string, next: string | undefined): string => (next === undefined ? refusal : `${refusal}; ${next}`);

/** The next part a refusal names while the wall has work: a line with nothing to build or take down says so itself. */
function nextIfOpen(facts: WallFacts, parts: readonly Part[], listed: WallListHost): string | undefined {
  const due = facts.takeDownDue && facts.old.length > 0;
  return due || parts.some((part) => part.needs > 0) ? nextWallPart(facts, listed) : undefined;
}

/**
 * The refusal of a `stretch` that names no gate or stretch of the line: the nearest open part, the open ids, and the old
 * ones while they are due to be taken down, as the model may have meant one of them.
 */
function unknownRefusal(id: string, facts: WallFacts, parts: readonly Part[], at: BotSnapshot["position"], listed: WallListHost): string {
  // A gate id the list named earlier may be needed no more: said, so it is not asked for again.
  const standing = id.startsWith("gate ") && facts.complete && facts.gates.every((gate) => gate.standing) ? "; every gate stands" : "";
  const head = andNext(`there is no wall stretch or gate "${id}"${standing}`, nextIfOpen(facts, parts, listed));
  if (!facts.takeDownDue || facts.old.length === 0) return `${head}; ${openList(parts, at)}`;
  const open = parts.some((part) => part.needs > 0) ? `${openList(parts, at)}; ` : "";
  return `${head}; ${open}old: ${idList(facts.old)}, taken down with "take_down": true alone`;
}

/** The answer about an old stretch another member holds: their name and the nearest other part. */
const oldHeld = (holder: string, id: string, facts: WallFacts, listed: WallListHost): string =>
  andNext(`"${holder}" is working on it: pick another stretch, or do something else`, nextWallPart(facts, listed, id));

/** The answer to a build of an old stretch: the step that takes it down once that is due, else what there is to build. */
function oldSentRefusal(id: string, facts: WallFacts, listed: WallListHost, holder: string | undefined): string {
  if (!facts.takeDownDue) return andNext(`"${id}" is an old stretch: send it with "take_down": true alone once the new wall is built`, nextWallPart(facts, listed));
  const says = holder === undefined ? `send ${JSON.stringify({ skill: "wall", stretch: id, take_down: true })}` : oldHeld(holder, id, facts, listed);
  return `"${id}" is an old stretch: ${says}`;
}

/**
 * Why a stretch may not be built now, null when it may: its gates go in first (`gatesFirst`: the refusal then names the
 * nearest), and a line no gate leads out of is never closed (spec D3), a stretch another member holds or one not read now
 * counting as closed.
 */
function trapRefusal({ facts, parts, part, staysOpen }: Judged): { readonly detail: string; readonly gatesFirst?: true } | null {
  const missing = facts.gates.filter((gate) => !gate.standing);
  if (missing.length > 0) return { detail: `put the gates in first: ${idList(missing)}`, gatesFirst: true };
  const otherOpen = parts.some((other) => other.id !== part.id && staysOpen(other));
  if (facts.gates.some((gate) => gate.leadsOut) || part.needs === 0 || otherOpen) return null;
  return { detail: "not built: no gate leads out and this is the last open stretch, closing it would shut members in; do something else" };
}

/** {@link trapRefusal} as the answer says it. */
function trapDetail(judged: Judged, listed: WallListHost): string | null {
  const trap = trapRefusal(judged);
  if (trap === null) return null;
  return trap.gatesFirst === true ? andNext(trap.detail, nextWallPart(judged.facts, listed)) : trap.detail;
}

/**
 * Why the step's block or gate item does not fit what it names, or is not carried in the count it takes; null when it does.
 * Each says the step to send, and a short count which other carried kinds are enough: the choice stays the model's.
 */
function materialRefusal(step: WallStep, run: WallRun, part: Part, kinds: Readonly<Record<string, BlockKind | null>>, inventory: BotSnapshot["inventory"], carries: WallCarried): string | null {
  const [field, other, what] = part.gate ? ["gate", "block", "gate"] : ["block", "gate", "stretch"];
  const name = part.gate ? step.gate : step.block;
  const stepWith = (named?: string) => JSON.stringify(wallStepOf(run, part.gate, carries, named));
  /** What an item carried short of its count is told, null when enough of it is carried. */
  const short = (item: string, then: string): string | null => {
    const has = carried(inventory, item);
    if (has >= part.needs) return null;
    const enough = enoughFor(run, part.gate, carries).map((kind) => `${kind.name} (${kind.count})`);
    const others = enough.length === 0 ? "" : `; carried and enough for this ${what}: ${enough.join(", ")}, as in ${stepWith()}`;
    return `needs ${part.needs} ${item}, you carry ${has}: fetch the rest with get_items, then ${then}${others}`;
  };
  if (name === undefined) {
    const given = (part.gate ? step.block : step.gate)!;
    const wrong = `a ${what} takes "${field}", not "${other}"`;
    if (!fitsWallPart(part.gate, kinds[given])) return `${wrong}: send ${stepWith()}`;
    const lacking = short(given, `send ${stepWith(given)}`);
    return lacking === null ? `${wrong}: send ${stepWith(given)}` : `${wrong}; ${lacking}`;
  }
  if (!fitsWallPart(part.gate, kinds[name])) return `"${name}" is no ${part.gate ? "fence gate" : "full block"}: name a ${part.gate ? "fence gate" : "full block"} in "${field}", as in ${stepWith()}`;
  return short(name, "send it again");
}

/** What an answer's next part is written for: the bot where it stands, who holds what, and what it carries. */
function listHost({ read, host }: Member, at: BotSnapshot["position"], carries: WallCarried | undefined): WallListHost {
  const list = wallListHost({ at, self: read.self, claims: host.board.heldColumns(read.dimension), members: [], tastesOf: () => undefined });
  return { ...list, ...(carries !== undefined && { carries }) };
}

const carriedNow = (context: SkillContext, inventory: BotSnapshot["inventory"]): Promise<WallCarried | undefined> =>
  readCarried(inventory, async (names) => new Map(Object.entries(await context.runtime.blockKinds(names))));

/** {@link listHost} of the bot as it is now: a step has walked and placed blocks since it began. */
async function listHostNow(context: SkillContext, member: Member): Promise<WallListHost> {
  const { position, inventory } = await context.runtime.status();
  return listHost(member, position, await carriedNow(context, inventory));
}

/** What `wants` takes read again now, the whole read then given to the prompt's list. */
async function rereadKept({ read, site, host }: Member, memo: WallMemo, wants: (id: string) => boolean, signal: AbortSignal): Promise<WallFacts> {
  const { facts } = await rereadUnits(read, { ...site, built: host.built() }, memo, wants, signal);
  host.keepRead(facts);
  return facts;
}

/** A gate is read as the unit of its column, a stretch as its own. */
const unitOf = (gate: boolean, id: string, column: WallRun["from"]): string => (gate ? `gate ${columnKey(column)}` : id);

/**
 * The read after a build or a dig: the part is read again while the wall's last read still gives it blocks to place (the
 * close check has read a part that stands).
 */
async function keepAfter(context: SkillContext, member: Member, memo: WallMemo, part: Part): Promise<WallFacts> {
  const facts = await rereadKept(member, memo, () => false, context.signal);
  if (!facts.runs.some((run) => run.id === part.id && run.fill > 0)) return facts;
  const unit = unitOf(part.gate, part.id, part.columns[0]!);
  return rereadKept(member, memo, (id) => id === unit, context.signal);
}

/** The nearest open part read again before it is named, till the nearest is one read now: another member may have built it since. */
async function freshened(context: SkillContext, member: Member, memo: WallMemo, facts: WallFacts, listed: WallListHost, not?: string): Promise<WallFacts> {
  const seen = new Set<string>();
  let now = facts;
  for (let run = nextOpenRun(now, listed, not); run !== undefined && !seen.has(run.id); run = nextOpenRun(now, listed, not)) {
    seen.add(run.id);
    const unit = unitOf(run.id.startsWith("gate "), run.id, run.from);
    now = await rereadKept(member, memo, (id) => id === unit, context.signal);
  }
  return now;
}

/** A read that only words the answer of work already done: one that fails leaves the answer as it is; an abort still stops. */
async function forWords<T>(context: SkillContext, read: () => Promise<T>): Promise<T | undefined> {
  if (context.signal.aborted) return undefined;
  try {
    return await read();
  } catch (error) {
    if (context.signal.aborted) throw error;
    return undefined;
  }
}

/** The next part after a build or a dig, what was read going to the prompt's list. */
const nextAfter = (context: SkillContext, member: Member, memo: WallMemo, part: Part, not?: string): Promise<string | undefined> =>
  forWords(context, async () => {
    const facts = await keepAfter(context, member, memo, part);
    const listed = await listHostNow(context, member);
    return nextWallPart(await freshened(context, member, memo, facts, listed, not), listed, not);
  });

/** Who else holds a column of the part now; undefined when none does (the bot's own hold is none). */
function holderOf(board: VillageBoard, { dimension, self }: WallContext, part: Pick<Part, "columns">): string | undefined {
  return otherHolder(board.heldColumns(dimension), self, (claim) => part.columns.some((column) => columnKey(column) === columnKey(claim)));
}

/** Whether the line stays open by a part: a stretch that takes blocks, was read, and no other bot holds. */
function keepsOpen(board: VillageBoard, read: WallContext, missed: ReadonlySet<string>): (part: Part) => boolean {
  return (part) => !part.gate && part.needs > 0 && !missed.has(part.id) && holderOf(board, read, part) === undefined;
}

/**
 * Asked just before the first block goes in: a stretch the line stays open by is read again, and with none left the gates
 * and inner runs too, so a stretch or an old wall built since the watch read them never shuts members in (spec D3).
 */
async function closingRefusal({ context, read, site, memo, part }: Omit<PartJob, "closingRefusal" | "next">, member: Member): Promise<string | null> {
  if (part.gate) return null;
  const { board } = member.host;
  const reread = (wants: (id: string, inner: boolean) => boolean) => rereadUnits(read, site, memo, wants, context.signal);
  const stays = keepsOpen(board, read, new Set());
  const known = partsOf(site, (await reread(() => false)).facts, memo);
  for (const other of known.filter((candidate) => candidate.id !== part.id && stays(candidate))) {
    const { facts, missed } = await reread((id) => id === other.id);
    const open = keepsOpen(board, read, missed);
    if (partsOf(site, facts, memo).some((candidate) => candidate.id === other.id && open(candidate))) return null;
  }
  const { facts, missed } = await reread((id, inner) => inner || id.startsWith("gate "));
  if (missed.size > 0) return UNREAD;
  // Blocks are about to go in, whatever the part needed when it was claimed.
  const judged: Judged = { facts, parts: partsOf(site, facts, memo), part: { ...part, needs: Math.max(part.needs, 1) }, staysOpen: () => false };
  return trapRefusal(judged) === null ? null : trapDetail(judged, await listHostNow(context, member));
}

const HELD = "is building it: pick another stretch or gate, or do something else";

/** Claims the part's columns for as long as it is built; on every way out the wall is marked stale and they are freed. */
async function buildClaimed(member: Member, job: Omit<PartJob, "closingRefusal">): Promise<SkillResult> {
  const { host } = member;
  const { read, part } = job;
  const claim = host.board.claimColumns(read.dimension, part.columns, read.self);
  if ("holder" in claim) return failed(andNext(`"${claim.holder}" ${HELD}`, await job.next(part.id)));
  try {
    const result = await buildPart({ ...job, closingRefusal: () => closingRefusal(job, member) });
    // A step that ends short has moved blocks too: the prompt's list takes the read (a done one took it for its next part).
    if (result.status === "failed") await forWords(job.context, () => keepAfter(job.context, member, job.memo, part));
    return result;
  } finally {
    host.stale();
    host.board.releaseColumns(read.self);
  }
}

/** What the build of a claimed part takes, its note writes going to the host. */
function jobOf(context: SkillContext, member: Member, memo: WallMemo, part: Part, material: string): Omit<PartJob, "closingRefusal"> {
  const { read, site, host } = member;
  return { context, read, site, memo, part, material, note: (cells) => host.noteBuilt(cells), unseen: (cells) => host.unseen(cells), forget: (cells) => host.forget(cells), built: () => host.built(), next: (not) => nextAfter(context, member, memo, part, not) };
}

/**
 * Why the old stretch named may not be taken down now, null when it may: there is none, the id is unknown, or the new line is
 * not built. `stays`: {@link staysClause} of the wall just read.
 */
function oldRefusal(id: string, facts: WallFacts, parts: readonly Part[], at: BotSnapshot["position"], listed: WallListHost, stays: (id?: string) => string | undefined): string | null {
  const next = () => nextIfOpen(facts, parts, listed);
  if (facts.old.length === 0) return `${andNext(andNext("there is no old wall to take down", stays()), next())}; ${openList(parts, at)}`;
  if (!facts.old.some((stretch) => stretch.id === id)) return andNext(`${andNext(`there is no old wall stretch "${id}"`, next())}; old: ${idList(facts.old)}`, stays(id));
  return facts.takeDownDue ? null : `${andNext("old stretches are taken down once the new wall is built", next())}; ${openList(parts, at)}`;
}

/** A take-down (spec D9): the noted cells of one old stretch, read fresh, checked, claimed and dug. */
async function takeDownOld(context: SkillContext, id: string, member: Member, status: BotSnapshot): Promise<SkillResult> {
  const { read, site, home, host } = member;
  const memo = host.memo(home);
  const { facts, missed } = await rereadForTakeDown(read, site, memo, context.signal);
  const gone = takeGoneCells(memo.old, host.built());
  if (gone.length > 0) host.forget(gone);
  context.signal.throwIfAborted();
  host.keepRead(facts);
  const tooFar = landOutOfReach(site.plots, status, WALL_WORKS);
  if (!facts.complete || [...missed].some((unit) => unit.startsWith("gate ") || unit.startsWith("inner "))) return failed(tooFar ?? UNREAD);
  // Before any answer that quotes a step: the skill takes none from there.
  if (tooFar !== null) return failed(tooFar);
  const listed = listHost(member, status.position, await carriedNow(context, status.inventory));
  const stays = (named?: string) => staysClause({ ...site, built: host.built() }, memo.old, named);
  const refusal = oldRefusal(id, facts, partsOf(site, facts, memo), status.position, listed, stays);
  if (refusal !== null) return failed(refusal);
  const { columns, cells } = facts.old.find((stretch) => stretch.id === id)!;
  // An old stretch faces no side: it lies inside the land.
  const part: Part = { id, gate: false, side: "north", columns, needs: 0, takeDown: cells };
  const holder = holderOf(host.board, read, part);
  if (holder !== undefined) return failed(oldHeld(holder, id, facts, listed));
  return buildClaimed(member, jobOf(context, member, memo, part, ""));
}

/** The named part checked in the plan's order, then claimed; every read happens before the first check. */
export async function wall(context: SkillContext, step: WallStep): Promise<SkillResult> {
  const status = await context.runtime.status();
  const member = memberRead(context, status);
  if (member === undefined) return failed(NOT_MEMBER);
  if (step.take_down === true) return takeDownOld(context, step.stretch, member, status);
  const { read, site, home, host } = member;
  const memo = host.memo(home);
  const material = step.gate ?? step.block!;
  const kinds = await context.runtime.blockKinds([material, ...status.inventory.map((stack) => stack.name)]);
  const { facts, missed } = await rereadWall(read, site, memo, step.stretch, context.signal);
  context.signal.throwIfAborted();
  host.keepRead(facts);
  const tooFar = landOutOfReach(site.plots, status, WALL_WORKS);
  const stale = [...missed].some((id) => id === step.stretch || id.startsWith("gate "));
  if (!facts.complete || stale) return failed(tooFar ?? UNREAD);
  // Before any answer that quotes a step: the skill takes none from there.
  if (tooFar !== null) return failed(tooFar);
  const parts = partsOf(site, facts, memo);
  const part = parts.find((candidate) => candidate.id === step.stretch);
  const carries = carriedForWall(status.inventory, new Map(Object.entries(kinds)));
  const listed = listHost(member, status.position, carries);
  const fresh = (not?: string) => freshened(context, member, memo, facts, listed, not);
  if (part === undefined) {
    const now = await fresh();
    const old = now.old.find((stretch) => stretch.id === step.stretch);
    if (old !== undefined) return failed(oldSentRefusal(old.id, now, listed, holderOf(host.board, read, old)));
    return failed(unknownRefusal(step.stretch, now, partsOf(site, now, memo), status.position, listed));
  }
  const holder = holderOf(host.board, read, part);
  if (holder !== undefined) return failed(andNext(`"${holder}" ${HELD}`, nextWallPart(await fresh(part.id), listed, part.id)));
  const staysOpen = keepsOpen(host.board, read, missed);
  // Every part the line is cut into is a run of the read, gates included.
  const run = facts.runs.find((candidate) => candidate.id === part.id)!;
  const refusal = (part.gate ? null : trapDetail({ facts, parts, part, staysOpen }, listed)) ?? materialRefusal(step, run, part, kinds, status.inventory, carries);
  if (refusal !== null) return failed(refusal);
  return buildClaimed(member, jobOf(context, member, memo, part, material));
}
