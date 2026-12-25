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
import { fitsWallPart, otherHolder } from "../village/wall-facts.ts";
import { columnKey, stretches } from "../village/wall-line.ts";
import { takeGoneCells } from "../village/wall-old.ts";
import { rereadForTakeDown, rereadUnits, rereadWall, type WallContext, type WallFacts, type WallMemo, type WallSite, wallSite } from "../village/wall-read.ts";
import { buildPart, type Part, type PartJob } from "./wall-build.ts";

/** What a `wall` step needs of the brain: the board its claim goes on, the wall watch's memo and the bot's own wall cells. */
export interface WallStepHost {
  readonly board: VillageBoard;
  memo(home: HomeRecord): WallMemo;
  /** The step changed the wall: the watch reads it again at its next pass. */
  stale(): void;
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

/** The most open ids a refusal lists: a village line has dozens of stretches. */
const SHOWN_IDS = 8;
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

/**
 * The refusal of a `stretch` that names no gate or stretch of the line: the open ids, and the old ones while they are due
 * to be taken down, as the model may have meant one of them.
 */
function unknownRefusal(id: string, facts: WallFacts, parts: readonly Part[], at: BotSnapshot["position"]): string {
  const unknown = `there is no wall stretch or gate "${id}"`;
  if (!facts.takeDownDue || facts.old.length === 0) return `${unknown}; ${openList(parts, at)}`;
  const open = parts.some((part) => part.needs > 0) ? `${openList(parts, at)}; ` : "";
  return `${unknown}; ${open}old: ${idList(facts.old)}, taken down with "take_down": true alone`;
}

/**
 * Why a stretch may not be built now, null when it may: its gates go in first, and a line no gate leads out of is never
 * closed (spec D3), a stretch another member holds or one not read now counting as closed.
 */
function trapRefusal({ facts, parts, part, staysOpen }: Judged): string | null {
  const missing = facts.gates.filter((gate) => !gate.standing);
  if (missing.length > 0) return `put the gates in first: ${idList(missing)}`;
  const otherOpen = parts.some((other) => other.id !== part.id && staysOpen(other));
  if (facts.gates.some((gate) => gate.leadsOut) || part.needs === 0 || otherOpen) return null;
  return "not built: no gate leads out and this is the last open stretch, closing it would shut members in; do something else";
}

/** Why the step's block or gate item does not fit what it names, or is not carried in the count it takes; null when it does. */
function materialRefusal(step: WallStep, part: Part, kind: BlockKind | undefined, inventory: BotSnapshot["inventory"]): string | null {
  const [field, other] = part.gate ? ["gate", "block"] : ["block", "gate"];
  const name = part.gate ? step.gate : step.block;
  if (name === undefined) return `a ${part.gate ? "gate" : "stretch"} takes "${field}", not "${other}": send it again with "${field}"`;
  if (!fitsWallPart(part.gate, kind)) return part.gate ? `"${name}" is no fence gate: name a fence gate in "gate"` : `"${name}" is no full block: name a full block in "block"`;
  const has = carried(inventory, name);
  return has < part.needs ? `needs ${part.needs} ${name}, you carry ${has}: fetch the rest with get_items, then send it again` : null;
}

/** Who else holds a column of the part now; undefined when none does (the bot's own hold is none). */
function holderOf(board: VillageBoard, { dimension, self }: WallContext, part: Part): string | undefined {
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
async function closingRefusal({ context, read, site, memo, part }: Omit<PartJob, "closingRefusal">, board: VillageBoard): Promise<string | null> {
  if (part.gate) return null;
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
  return trapRefusal({ facts, parts: partsOf(site, facts, memo), part: { ...part, needs: Math.max(part.needs, 1) }, staysOpen: () => false });
}

/** Claims the part's columns for as long as it is built; on every way out the wall is marked stale and they are freed. */
async function buildClaimed(host: WallStepHost, job: Omit<PartJob, "closingRefusal">): Promise<SkillResult> {
  const { read, part } = job;
  const claim = host.board.claimColumns(read.dimension, part.columns, read.self);
  if ("holder" in claim) return failed(`"${claim.holder}" is building it: pick another stretch or gate, or do something else`);
  try {
    return await buildPart({ ...job, closingRefusal: () => closingRefusal(job, host.board) });
  } finally {
    host.stale();
    host.board.releaseColumns(read.self);
  }
}

/** What the build of a claimed part takes, its note writes going to the host. */
function jobOf(context: SkillContext, { read, site, host }: Member, memo: WallMemo, part: Part, material: string): Omit<PartJob, "closingRefusal"> {
  return { context, read, site, memo, part, material, note: (cells) => host.noteBuilt(cells), unseen: (cells) => host.unseen(cells), forget: (cells) => host.forget(cells), built: () => host.built() };
}

/** Why the old stretch named may not be taken down now, null when it may: there is none, the id is unknown, or the new line is not built. */
function oldRefusal(id: string, facts: WallFacts, parts: readonly Part[], at: BotSnapshot["position"]): string | null {
  if (facts.old.length === 0) return `there is no old wall to take down; ${openList(parts, at)}`;
  if (!facts.old.some((stretch) => stretch.id === id)) return `there is no old wall stretch "${id}"; old: ${idList(facts.old)}`;
  return facts.takeDownDue ? null : `old stretches are taken down once the new wall is built; ${openList(parts, at)}`;
}

/** A take-down (spec D9): the noted cells of one old stretch, read fresh, checked, claimed and dug. */
async function takeDownOld(context: SkillContext, id: string, member: Member, status: BotSnapshot): Promise<SkillResult> {
  const { read, site, home, host } = member;
  const memo = host.memo(home);
  const { facts, missed } = await rereadForTakeDown(read, site, memo, context.signal);
  const gone = takeGoneCells(memo.old, host.built());
  if (gone.length > 0) host.forget(gone);
  context.signal.throwIfAborted();
  const tooFar = landOutOfReach(site.plots, status, WALL_WORKS);
  if (!facts.complete || [...missed].some((unit) => unit.startsWith("gate ") || unit.startsWith("inner "))) return failed(tooFar ?? UNREAD);
  const refusal = oldRefusal(id, facts, partsOf(site, facts, memo), status.position);
  if (refusal !== null) return failed(refusal);
  const { columns, cells } = facts.old.find((stretch) => stretch.id === id)!;
  // An old stretch faces no side: it lies inside the land.
  const part: Part = { id, gate: false, side: "north", columns, needs: 0, takeDown: cells };
  const holder = holderOf(host.board, read, part);
  if (holder !== undefined) return failed(`"${holder}" is working on it: pick another stretch, or do something else`);
  if (tooFar !== null) return failed(tooFar);
  return buildClaimed(host, jobOf(context, member, memo, part, ""));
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
  const kinds = await context.runtime.blockKinds([material]);
  const { facts, missed } = await rereadWall(read, site, memo, step.stretch, context.signal);
  context.signal.throwIfAborted();
  const tooFar = landOutOfReach(site.plots, status, WALL_WORKS);
  const stale = [...missed].some((id) => id === step.stretch || id.startsWith("gate "));
  if (!facts.complete || stale) return failed(tooFar ?? UNREAD);
  const parts = partsOf(site, facts, memo);
  const part = parts.find((candidate) => candidate.id === step.stretch);
  if (part === undefined && facts.old.some((stretch) => stretch.id === step.stretch)) return failed(`"${step.stretch}" is an old stretch: send it with "take_down": true alone`);
  if (part === undefined) return failed(unknownRefusal(step.stretch, facts, parts, status.position));
  const holder = holderOf(host.board, read, part);
  if (holder !== undefined) return failed(`"${holder}" is building it: pick another stretch or gate, or do something else`);
  const staysOpen = keepsOpen(host.board, read, missed);
  const refusal = (part.gate ? null : trapRefusal({ facts, parts, part, staysOpen })) ?? materialRefusal(step, part, kinds[material], status.inventory) ?? tooFar;
  if (refusal !== null) return failed(refusal);
  return buildClaimed(host, jobOf(context, member, memo, part, material));
}
