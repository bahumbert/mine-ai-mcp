// Sending a planned house to the runtime part by part, shared by build and improve_house.
import { billOfMaterials, type MaterialCount } from "../building/blueprint.ts";
import type { HousePlan } from "../building/plan.ts";
import { ToolLosses } from "../building/tool-loss.ts";
import { BUILD_REACH } from "../../../src/navigation/index.ts";
import { isAir } from "../../../src/world/block-classification.ts";
import { inAnyVersionTag } from "../../../src/world/block-tags.ts";
import type { Release } from "../gathering/gather-materials.ts";
import { carried } from "../gathering/stacks.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import { getItems } from "./get-items.ts";
import { auditSuffix, bodyRefusalDetail, refusedCells, sameCell, wantsFooting, type Cell } from "./structure-audit.ts";

/** The game's door blocks, every wood and metal (iron doors included). */
export const DOORS_TAG = "doors";

/** The game's blocks a placement replaces (air, water, lava, fire, grass): a light block in it is built over, not kept. */
const REPLACEABLE_TAG = "replaceable";

/** What stops {@link buildParts} short, and what it tells the model. */
interface PartsOptions {
  /** Blocks a remade tool must not use up: the house's bill. */
  readonly reserved: readonly MaterialCount[];
  /** Claim cells stay protected during construction and the final audit alike. */
  readonly keepAlways?: readonly Position[];
  /** Told the part (batch index) to start again from when the work stops before the end, and the cells the runtime refused (none given: the stop was not a refusal). */
  readonly leave: (part: number, refused?: readonly Cell[]) => void;
  /** Told how many parts stand each time a part settles as built (the house's record follows it, so a throw later keeps it). */
  readonly settled?: (parts: number) => void;
  /** The cells refused when the house was last left: refused again, the house is given up. */
  readonly refusedBefore?: readonly Cell[];
  /** Ends the failure sentence: how the house is asked again. */
  readonly again: string;
  /** Forgets the unfinished house, when resuming it keeps meeting the same refused cell. */
  readonly abandon?: () => void;
  /** Cells of the bot's own chests inside the house: an air cell there is left out of every part and the final check, so the chest is never dug out (spec D1c). The light cells read by {@link buildParts} join them. */
  readonly spare?: readonly Position[];
  /** Before each part, the house's bill blocks the bot carries spare come back on the scaffold list (see `withMaterialsKept`). */
  readonly release?: Release;
  /** The progress wording of the parts and the final check, "my" form when the house is the bot's own; the answers keep `what`. */
  readonly told?: string;
}

/** The chests of the bot's own within this many blocks of a house's door are read for its spare cells (as the home's chests, `agent-memory.ts`). */
const SPARE_CHEST_REACH = 16;

/**
 * The cells of the bot's own chests inside a house's box, read once before its parts are sent; [] when the bot has no
 * name or the house no dimension, and when the read fails (the house is built as it was before, the read is not fatal).
 */
export async function spareCells(context: SkillContext, box: { readonly min: Position; readonly max: Position }, door: Position, dimension: string | undefined): Promise<Position[]> {
  if (context.self === undefined || dimension === undefined) return [];
  const chests = await context.runtime.knownContainers(context.self, door, SPARE_CHEST_REACH, dimension).catch(() => []);
  return chests
    .filter((chest) => chest.x >= box.min.x && chest.x <= box.max.x && chest.y >= box.min.y && chest.y <= box.max.y && chest.z >= box.min.z && chest.z <= box.max.z)
    .map((chest) => ({ x: chest.x, y: chest.y, z: chest.z }));
}

/**
 * The plan's cells whose world block is a light the game does not replace (`emitLight` > 0 and not in the `replaceable`
 * tag of any shipped version, `inAnyVersionTag`: 1.19.4's data has no such tag, 1.20.1 and later have it; spec D2): a
 * torch the bot placed, joined to the spared chest cells, so no part digs the light out (spec D7). Lava and fire give
 * light too but are replaceable: a placement builds over them. One box read over the plan's cells; [] when the read
 * fails (the parts are sent as before).
 */
async function placedLightCells(context: SkillContext, plan: HousePlan): Promise<Position[]> {
  const cells = plan.batches.flat();
  if (cells.length === 0) return [];
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  const read = await context.runtime.blocksIn({ x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) }, { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) }).catch(() => null);
  if (read === null) return [];
  // A planned cell that is not air is never spared (`buildParts` checks the plan's block too), so only the light matters here.
  return cells
    .filter((cell) => {
      const block = read.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? "";
      return (read.kinds[block]?.emitLight ?? 0) > 0 && !inAnyVersionTag(block, REPLACEABLE_TAG);
    })
    .map((cell) => ({ x: cell.x, y: cell.y, z: cell.z }));
}

/**
 * Sends a planned house to the runtime part by part, twice over: null when every part is built and checked, else the
 * result that ends the step. Shared by `build` and `improve_house`, which send the same cells (the second with other
 * blocks in some roles) and rely on `remove_wrong_blocks` to skip what is right and swap what is not.
 */
export async function buildParts(context: SkillContext, plan: HousePlan, what: string, options: PartsOptions): Promise<SkillResult | null> {
  const conflict = await claimSupportConflict(context, plan, options.keepAlways ?? []);
  if (context.signal.aborted || conflict !== null) {
    options.leave(0);
    return context.signal.aborted ? { status: "stopped" } : { status: "failed", detail: `${what}: ${conflict}; keep the claim sign and its support; choose other parts to improve or resolve its support before resuming` };
  }
  // Each cell is built with its final intent only: the doorway is listed as air in an early part and as the door in
  // the last one, and checking the parts again must not dig the hung door out (live 2026-10-02).
  const lastPart = new Map<string, number>();
  plan.batches.forEach((batch, part) => batch.forEach((cell) => {
    lastPart.set(`${cell.x},${cell.y},${cell.z}`, part);
    // A door fills the cell above its own too.
    if (inAnyVersionTag(cell.block, DOORS_TAG)) lastPart.set(`${cell.x},${cell.y + 1},${cell.z}`, part);
  }));
  // A tool worn out mid-build is made again once per kind, and the part is built again (live 2026-10-09: Tom's house
  // stopped at part 1/9, "stone_pickaxe was lost").
  const toolLosses = new ToolLosses();
  const spare = [...(options.spare ?? []), ...(await placedLightCells(context, plan))];
  const spared = (cell: { readonly x: number; readonly y: number; readonly z: number; readonly block: string }) => cell.block === "air" && spare.some((at) => sameCell(at, cell));
  // The cells each part sends.
  const sent = plan.batches.map((batch, part) => batch.filter((cell) => lastPart.get(`${cell.x},${cell.y},${cell.z}`) === part && !spared(cell)));
  // A resumed house is checked again from its first part: `build_structure` skips the cells already right, and anything
  // dug out since (the doorstep under the door, by the gathering next to it: live 2026-10-01) is put back. The second
  // pass is the final check: anything a later part disturbed is put back before the house counts as built.
  for (let index = 0; index < sent.length * 2; index += 1) {
    const partIndex = index % plan.batches.length;
    const blocks = (sent[partIndex] ?? []).map(({ x, y, z, block, facing, half, axis }) => ({
      x, y, z, block_name: block,
      ...(facing !== undefined && { facing }),
      ...(half !== undefined && { half }),
      ...(axis !== undefined && { axis }),
    }));
    if (blocks.length === 0) continue;
    const auditing = index >= plan.batches.length;
    const part = auditing ? `final check ${index - plan.batches.length + 1}/${plan.batches.length}` : `part ${index + 1}/${plan.batches.length}`;
    context.progress?.(auditing ? `checking every block of ${options.told ?? what} is right` : `building ${options.told ?? what}, ${part}`);
    // A bill block is spare to climb with when the bot carries what this part and the later ones place of it and, on top,
    // this part's climb (one at least): climbing does not eat what the house still needs. The final check counts as the last part.
    const toPlace = new Map(billOfMaterials(sent.slice(Math.min(index, plan.batches.length - 1)).flat()).map(({ item, count }) => [item, count]));
    const stock = Math.max(climbStock(sent[partIndex] ?? [], plan.site.door.y), 1);
    const withheld = await options.release?.(new Map([...toPlace].map(([block, count]) => [block, count + stock])));
    // What earlier parts built stays: a route to this part may not dig through it (live 2026-10-01: 11 cells dug).
    const keep = [...(options.keepAlways ?? []), ...(auditing ? [] : builtBefore(plan.batches, index, lastPart))];
    const input = { blocks, remove_wrong_blocks: true, refill_route_digs: true, ...(keep.length > 0 && { keep }) };
    const outcome = await context.body.act("build_structure", input, `Build ${what}, ${part}.`, { signal: context.signal });
    if (context.signal.aborted) {
      // A part that settled before the stop stands: the house is left after it, not before it (a plot is kept for it).
      options.leave(Math.min(outcome.status === "succeeded" ? index + 1 : index, plan.batches.length - 1));
      return { status: "stopped" };
    }
    if (outcome.status !== "succeeded") {
      const lost = await toolLosses.handle(outcome.error, { reserved: options.reserved, inventory: async () => (await context.runtime.status()).inventory, getItems: (items, purpose) => getItems(context, items, purpose) });
      if (lost.status === "remade") {
        index -= 1;
        continue;
      }
      if (lost.status === "stopped" || context.signal.aborted) {
        options.leave(Math.min(index, plan.batches.length - 1));
        return { status: "stopped" };
      }
      const why = lost.status === "refused" || lost.status === "failed" ? `; ${lost.note}` : "";
      // A refusal is read from the audit's structured groups, not from the error text. One refusal may be transient
      // (an animal in the cell, a route that timed out): the house is kept with the refused cells; the same cell
      // refused again on a resume is the one that would be refused for good, so the site is given up.
      // A stop that is no refusal keeps the cells an earlier one named (refusal A, a tool failure, refusal A again is a repeat).
      const refused = refusedCells(outcome.result);
      // A body in a cell stops the part: the players hear it now, not only at the end of the build. Not when a lost tool
      // stopped it (the body is then no more than a cell in the audit).
      const blocked = lost.status === "none" ? bodyRefusalDetail(outcome.result) : null;
      if (blocked !== null) context.progress?.(`I stopped building ${options.told ?? what}: ${blocked}`, true);
      options.leave(Math.min(index, plan.batches.length - 1), refused.length > 0 ? refused : undefined);
      const repeated = options.again !== "" && refused.some((cell) => options.refusedBefore?.some((before) => sameCell(before, cell)) === true);
      if (repeated) options.abandon?.();
      const again = repeated ? "; building here again would be refused at the same cell: build somewhere else, or clear that cell first" : `${why === "" ? await climbClause(context, plan, outcome.result, { withheld, toPlace }) : ""}${options.again}`;
      return { status: "failed", detail: `${what} stopped at ${part}: ${outcome.error ?? outcome.status}${auditSuffix(outcome.error, outcome.result)}${why}${again}` };
    }
    options.settled?.(Math.min(index + 1, plan.batches.length));
  }
  return null;
}

/** A planned cell as the climb reads it. */
interface ClimbCell { readonly x: number; readonly y: number; readonly z: number; readonly block: string }

/**
 * The blocks a builder needs to climb from the door's level to the house's top, when every block it builds stands on
 * what is below it (the runtime builder reaches {@link BUILD_REACH} blocks, the top cell is the reach's last). A staircase
 * of `stairs` steps, each one block higher than the last, carries `rise * (rise + 1) / 2` blocks per step on its way up:
 * `stairs = ceil(2 * (spanX + spanZ) / (2 * BUILD_REACH))`, spans in cells. Medieval small and medium at door y 64: 12.
 * 0 when the top is within reach of the door's level, and for no solid cell.
 */
export function climbStock(cells: readonly ClimbCell[], doorY: number): number {
  const solid = cells.filter((cell) => !isAir({ name: cell.block }));
  if (solid.length === 0) return 0;
  const rise = Math.max(...solid.map((cell) => cell.y)) - doorY - (BUILD_REACH - 1);
  if (rise <= 0) return 0;
  const span = (values: readonly number[]) => Math.max(...values) - Math.min(...values) + 1;
  const stairs = Math.ceil((2 * (span(solid.map((cell) => cell.x)) + span(solid.map((cell) => cell.z)))) / (2 * BUILD_REACH));
  return stairs * rise * (rise + 1) / 2;
}

/**
 * What a part that stopped for want of a block to stand on ({@link wantsFooting}) says about the climb (plan 2026-12-22
 * house-climb-and-bill, Task 2), when the scaffold list in force names no block the bot carries. It names what to fetch: the first block of the list setting,
 * which is the first of the list in force unless the house withholds it (`withheld`); then with what the house still
 * places of it (`toPlace`) on top, less what is carried. "" when that does not hold, when the read fails, when the climb
 * needs no stock, or when no policy is set.
 */
async function climbClause(context: SkillContext, plan: HousePlan, result: Readonly<Record<string, unknown>> | undefined, { withheld, toPlace }: { readonly withheld: string | undefined; readonly toPlace: ReadonlyMap<string, number> }): Promise<string> {
  if (!wantsFooting(result)) return "";
  const status = await context.runtime.status().catch(() => null);
  const listed = status?.policy?.scaffoldBlocks;
  if (status === null || listed === undefined) return "";
  if (status.inventory.some((stack) => stack.count > 0 && listed.includes(stack.name))) return "";
  const climb = climbStock(plan.cells, plan.site.door.y);
  if (climb === 0) return "";
  const block = withheld ?? listed[0];
  if (block === undefined) return "; no block to climb with: scaffold_blocks names none outside the materials still to place";
  const count = withheld === undefined ? climb : Math.max(1, (toPlace.get(block) ?? 0) + climb - carried(status.inventory, block));
  return `; you carry too few spare blocks to climb with: get_items ${count} ${block}`;
}

/** The runtime cannot replace a kept support: refuse before it reports an impossible build as progress. */
async function claimSupportConflict(context: SkillContext, plan: HousePlan, keep: readonly Position[]): Promise<string | null> {
  const targets = plan.cells.filter((cell) => keep.some((kept) => sameCell(kept, cell)));
  if (targets.length === 0) return null;
  const observed = await context.runtime.cellsAt(targets);
  const conflict = targets.find((target, index) => {
    const cell = observed[index];
    return cell?.loaded !== true || cell.name !== target.block;
  });
  if (conflict === undefined) return null;
  const cell = observed[targets.indexOf(conflict)];
  const why = cell?.loaded === true ? `would need replacement by ${conflict.block}` : "is not loaded; move closer to inspect it";
  return `the claim sign's support at ${conflict.x} ${conflict.y} ${conflict.z} ${why}`;
}

/** The non-air cells of the parts before `index`: what a later part's routes must keep. */
function builtBefore(batches: readonly (readonly { x: number; y: number; z: number; block: string }[])[], index: number, lastPart: ReadonlyMap<string, number>): { x: number; y: number; z: number }[] {
  const seen = new Set<string>();
  const cells: { x: number; y: number; z: number }[] = [];
  for (const cell of batches.slice(0, index).flat()) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    // Only what stays as built: a cell a later part changes again (the doorway) is not kept.
    if (cell.block === "air" || seen.has(key) || (lastPart.get(key) ?? -1) >= index) continue;
    seen.add(key);
    cells.push({ x: cell.x, y: cell.y, z: cell.z });
  }
  return cells;
}
