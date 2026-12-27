// Putting back the blocks a build's own digs took down, and saying which are not back and what puts each back.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { packKey } from "../../navigation/index.js";
import { holdsCell } from "../../navigation/processes/building/build-cell.js";
import { build, BuildProgress, keptWith, type BuildCell, type BuildCellState, type BuildRequest, type BuildResult } from "../../navigation/processes/building/build-process.js";
import { pickUpDugDrops } from "../../navigation/processes/building/dug-drops.js";
import { snapshotEntityIds } from "../../world/item-pickup.js";
import { blockDropsData, ordinaryDrops } from "../../world/block-drops.js";
import { BLOCK_AXES, BLOCK_HALVES, clingsBehindFacing, DOOR_HINGES } from "../../world/block-states.js";
import { inAnyVersionTag } from "../../world/block-tags.js";
import { facingVector, HORIZONTAL_FACINGS } from "../../world/facing.js";
import { SERVER_CLOCK_STOPPED_MS, waitForServerAnswer } from "../../world/world-age.js";
import { NAMED_CELLS_PER_REASON, type FallenAudit } from "./contract.js";
import { watchFallenBlocks, type FallenBlock, type FallenWatch } from "./fallen-blocks.js";
import { leftReason } from "./left-reason.js";

/** The game's tag of every sign: one put back would stand blank, its text lost with the block. */
const SIGNS_TAG = "all_signs";

/** What one build request keeps of the blocks its digs take down, across the attempts a reflex cuts it into. */
export interface FallenRecord {
  readonly watch: FallenWatch;
  /** The entities lying before the request began: no drop of its digs. */
  readonly lying: ReadonlySet<number>;
}

/** What came down and what became of it; `built`: the pass that placed blocks again, null when none ran. */
export interface PutBack {
  readonly audit: FallenAudit;
  readonly built: BuildResult | null;
}

/** Start the record of one build request; the caller closes `watch` when the request ends. */
export function recordFallenBlocks(bot: Bot): FallenRecord {
  return { watch: watchFallenBlocks(bot), lying: snapshotEntityIds(bot) };
}

type NotBackReason = FallenAudit["left"][number]["reason"];

const keyOf = ({ position }: Pick<BuildCell, "position">): number => packKey(position.x, position.y, position.z);

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find((candidate) => candidate === value);

/**
 * The item breaking `block` is sure to leave (a chance drop, a sapling of leaves, is not one), if it places that block
 * again: the game gives the two one name (a wall torch and a torch), and not a crop and what it drops. A wall variant has
 * no loot table of its own: the registry's drop is read for it.
 */
function placingItem(bot: Bot, block: FallenBlock): string | undefined {
  const sure = ordinaryDrops(block.name, bot.version).find((drop) => drop.chance >= 1
    && Object.entries(drop.state ?? {}).every(([property, value]) => String(block.properties[property]) === value));
  const registered = bot.registry.blocksByName[block.name];
  const tabled = blockDropsData(bot.version)?.blocks[block.name] !== undefined;
  const item = tabled ? sure?.item : bot.registry.items[registered?.drops?.[0] as number]?.name;
  if (item === undefined || bot.registry.itemsByName[item]?.displayName !== registered?.displayName) return undefined;
  return item;
}

/** The item that puts `block` back, or why none does. */
function itemFor(bot: Bot, block: FallenBlock): { readonly item: string } | { readonly reason: "sign_text_lost" | "no_item_places_it" } {
  if (inAnyVersionTag(block.name, SIGNS_TAG)) return { reason: "sign_text_lost" };
  const item = placingItem(bot, block);
  return item === undefined ? { reason: "no_item_places_it" } : { item };
}

/**
 * The face the block is put back against, from its states: under it for one that hangs, behind its facing for one on a wall
 * (a wall torch, a ladder, a button on a wall), else the block it stands on.
 */
function faceOf(bot: Bot, block: FallenBlock, item: string): { x: number; y: number; z: number } {
  const { face, hanging } = block.properties;
  if (face === "ceiling" || hanging === true) return { x: 0, y: -1, z: 0 };
  const facing = oneOf(HORIZONTAL_FACINGS, block.properties.facing);
  if (facing !== undefined && (face === "wall" || item !== block.name || clingsBehindFacing(bot.registry, block.name))) return facingVector(facing);
  return { x: 0, y: 1, z: 0 };
}

/** `block` as a cell: its name, facing, hinge, half and axis. */
function asItStood(block: FallenBlock): BuildCell {
  const facing = oneOf(HORIZONTAL_FACINGS, block.properties.facing);
  const half = oneOf(BLOCK_HALVES, block.properties.half);
  const axis = oneOf(BLOCK_AXES, block.properties.axis);
  const hinge = oneOf(DOOR_HINGES, block.properties.hinge);
  return {
    position: { x: block.position.x, y: block.position.y, z: block.position.z },
    blockName: block.name,
    ...(facing !== undefined && { facing }),
    ...(half !== undefined && { half }),
    ...(axis !== undefined && { axis }),
    ...(hinge !== undefined && { hinge }),
  };
}

/** Whether the block stands in its cell again, as it did. */
function stands(bot: Bot, block: FallenBlock): boolean {
  const now = bot.blockAt(block.position);
  return now !== null && holdsCell(now, asItStood(block));
}

/** The call that places `block` again with `item`. */
function callFor(block: FallenBlock, item: string): string {
  const { x, y, z } = block.position;
  const facing = oneOf(HORIZONTAL_FACINGS, block.properties.facing);
  const hinge = oneOf(DOOR_HINGES, block.properties.hinge);
  // `place_block` takes no facing: a block that has one, placed by its own name, is asked through `build_structure`.
  if (facing !== undefined && item === block.name) {
    return `put it back with build_structure ${JSON.stringify({ blocks: [{ x, y, z, block_name: block.name, facing, ...(hinge !== undefined && { hinge }) }] })}`;
  }
  return `put it back with place_block ${JSON.stringify({ block_name: item, x, y, z })}`;
}

/** The words for what puts `block` back from where it was left for `reason`, or why no call can. */
function stepFor(bot: Bot, block: FallenBlock, reason: NotBackReason): string {
  const made = itemFor(bot, block);
  if ("reason" in made) {
    return made.reason === "sign_text_lost" ? "write it again with place_sign at that cell" : "no item it drops places it again";
  }
  const call = callFor(block, made.item);
  if (reason === "block_not_carried") return `first get ${made.item}, then ${call}`;
  if (reason === "holds_another_block") return `clear that cell, then ${call}`;
  if (reason !== "nothing_to_place_against") return call;
  const { x, y, z } = block.position.minus(new Vec3(...Object.values(faceOf(bot, block, made.item)) as [number, number, number]));
  return `first place a block at ${x} ${y} ${z} (it stood against it), then ${call}`;
}

/** Walk to what the blocks dropped (a second torch too, though one is carried), then build them as they stood. */
async function buildAsItStood(bot: Bot, request: BuildRequest, record: FallenRecord, blocks: readonly FallenBlock[]): Promise<BuildResult | null> {
  const cells = blocks.flatMap((block) => {
    const made = itemFor(bot, block);
    return "reason" in made ? [] : [{ ...asItStood(block), item: made.item, face: faceOf(bot, block, made.item) }];
  });
  if (cells.length === 0) return null;
  const again: BuildRequest = { ...request, cells, removeWrongBlocks: false };
  const progress = new BuildProgress();
  await pickUpDugDrops(bot, again, progress, cells.map((cell) => cell.position), record.lying, new Set());
  return build(bot, again, false, progress);
}

/** `result` with what the routes of the pass `again` placed and dug, so that none of it goes unsaid. */
export function withRoutesOf(result: BuildResult, again: BuildResult | null): BuildResult {
  if (again === null) return result;
  const { scaffold, holes } = again;
  return {
    ...result,
    scaffold: { placed: result.scaffold.placed + scaffold.placed, removed: result.scaffold.removed + scaffold.removed, left: [...result.scaffold.left, ...scaffold.left] },
    holes: { dug: result.holes.dug + holes.dug, filled: result.holes.filled + holes.filled, left: [...result.holes.left, ...holes.left] },
  };
}

/** What the audit says of one block that is not back. */
function notBack(bot: Bot, block: FallenBlock, state: BuildCellState | undefined): FallenAudit["left"][number] {
  const made = itemFor(bot, block);
  const reason = "reason" in made ? made.reason : (state && leftReason(state)) ?? "not_reached";
  const { x, y, z } = block.position;
  return { x, y, z, block: block.name, reason, ...(state?.kind === "refused" && { detail: state.reason }), step: stepFor(bot, block, reason) };
}

/**
 * Put back what came down beside the request's digs and is none of its own cells (`requestKeys`: those the build answers
 * for), with the request's own routes and protection (`work`). Waits first for the server to answer the last dig. Null when
 * nothing came down.
 */
export async function putBackFallen(bot: Bot, work: BuildRequest, requestKeys: ReadonlySet<number>, record: FallenRecord): Promise<PutBack | null> {
  const digAge = record.watch.unansweredDigAge();
  if (digAge !== null) {
    await waitForServerAnswer(bot, digAge, { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, ...(work.signal && { signal: work.signal }) });
  }
  const down = record.watch.fallen().filter((block) => !requestKeys.has(keyOf(block)));
  if (down.length === 0) return null;
  const { stopSignal: _lostTool, ...rest } = work;
  const request: BuildRequest = { ...rest, movements: (protectedCells) => work.movements(keptWith(protectedCells, requestKeys)) };
  const built = await buildAsItStood(bot, request, record, down.filter((block) => !stands(bot, block)));
  const states = new Map(built?.cells.map(({ cell, state }) => [keyOf(cell), state]));
  const left = down.filter((block) => !stands(bot, block));
  const named = left.slice(0, NAMED_CELLS_PER_REASON).map((block) => notBack(bot, block, states.get(keyOf(block))));
  return { audit: { restored: down.length - left.length, left: named, leftCount: left.length }, built };
}

/** The result's lines on what came down: how many were put back, and each one that is not, with what puts it back. */
export function describeFallen({ restored, left, leftCount }: FallenAudit): string[] {
  const lines: string[] = [];
  if (restored > 0) lines.push(`- Put back ${restored} block${restored === 1 ? "" : "s"} that came down when its support was dug`);
  if (leftCount === 0) return lines;
  const named = left.map(({ x, y, z, block, reason, detail, step }) => `${block} at ${x},${y},${z} (${reason}${detail === undefined ? "" : `: ${detail}`}): ${step}`).join("; ");
  lines.push(`- Came down and not back: ${named}${leftCount > left.length ? `, and ${leftCount - left.length} more` : ""}`);
  return lines;
}
