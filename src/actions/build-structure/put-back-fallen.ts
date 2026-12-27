// Putting back the blocks a build's own digs took down, and saying which are not back and what puts each back.
import type { Bot } from "mineflayer";
import { packKey } from "../../navigation/index.js";
import { build, BuildProgress, keptWith, type BuildCell, type BuildCellState, type BuildRequest } from "../../navigation/processes/building/build-process.js";
import { pickUpDugDrops } from "../../navigation/processes/building/dug-drops.js";
import { snapshotEntityIds } from "../../world/item-pickup.js";
import { likeliestOrdinaryDrop } from "../../world/block-drops.js";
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
  /** The cells put back so far, packed. */
  readonly restored: Set<number>;
}

/** Start the record of one build request; the caller closes `watch` when the request ends. */
export function recordFallenBlocks(bot: Bot): FallenRecord {
  return { watch: watchFallenBlocks(bot), lying: snapshotEntityIds(bot), restored: new Set() };
}

const keyOf = ({ position }: Pick<FallenBlock, "position">): number => packKey(position.x, position.y, position.z);

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find((candidate) => candidate === value);

/** The item that puts `block` back, or why none does. */
function itemFor(bot: Bot, block: FallenBlock): { readonly item: string } | { readonly reason: "sign_text_lost" | "drops_nothing" } {
  if (inAnyVersionTag(block.name, SIGNS_TAG)) return { reason: "sign_text_lost" };
  // A wall variant (a wall torch) has no loot table of its own: the registry's drop names its standing item.
  const item = likeliestOrdinaryDrop(block.name, bot.version) ?? bot.registry.items[bot.registry.blocksByName[block.name]?.drops?.[0] as number]?.name;
  return item === undefined ? { reason: "drops_nothing" } : { item };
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

/** The cell that puts `block` back as it stood: its facing, hinge, half and axis, with the item that places it. */
function cellOf(bot: Bot, block: FallenBlock, item: string): BuildCell {
  const facing = oneOf(HORIZONTAL_FACINGS, block.properties.facing);
  const half = oneOf(BLOCK_HALVES, block.properties.half);
  const axis = oneOf(BLOCK_AXES, block.properties.axis);
  const hinge = oneOf(DOOR_HINGES, block.properties.hinge);
  return {
    position: { x: block.position.x, y: block.position.y, z: block.position.z },
    blockName: block.name,
    item,
    face: faceOf(bot, block, item),
    ...(facing !== undefined && { facing }),
    ...(half !== undefined && { half }),
    ...(axis !== undefined && { axis }),
    ...(hinge !== undefined && { hinge }),
  };
}

/** The words for what puts `block` back: the call, or why no call can. */
function stepFor(bot: Bot, block: FallenBlock): string {
  const made = itemFor(bot, block);
  if ("reason" in made) {
    return made.reason === "sign_text_lost" ? "write it again with place_sign at that cell" : "breaking it dropped nothing to place back";
  }
  const { x, y, z } = block.position;
  const facing = oneOf(HORIZONTAL_FACINGS, block.properties.facing);
  const hinge = oneOf(DOOR_HINGES, block.properties.hinge);
  // `place_block` takes no facing: a block that has one, placed by its own name, is asked through `build_structure`.
  if (facing !== undefined && made.item === block.name) {
    return `put it back with build_structure ${JSON.stringify({ blocks: [{ x, y, z, block_name: block.name, facing, ...(hinge !== undefined && { hinge }) }] })}`;
  }
  return `put it back with place_block ${JSON.stringify({ block_name: made.item, x, y, z })}`;
}

/** Walk to the drops of the blocks whose item is not carried, then build them as they stood; each cell's last state. */
async function buildAsItStood(bot: Bot, request: BuildRequest, record: FallenRecord, blocks: readonly FallenBlock[]): Promise<Map<number, BuildCellState>> {
  const cells = blocks.flatMap((block) => {
    const made = itemFor(bot, block);
    return "reason" in made ? [] : [cellOf(bot, block, made.item)];
  });
  if (cells.length === 0) return new Map();
  const again: BuildRequest = { ...request, cells, removeWrongBlocks: false };
  const carried = new Set(bot.inventory.items().map((item) => item.name));
  const wanted = cells.filter((cell) => !carried.has(cell.item!)).map((cell) => cell.position);
  const progress = new BuildProgress();
  await pickUpDugDrops(bot, again, progress, wanted, record.lying, new Set());
  const result = await build(bot, again, false, progress);
  return new Map(result.cells.map(({ cell, state }) => [packKey(cell.position.x, cell.position.y, cell.position.z), state]));
}

/** What the audit says of one block that is not back. */
function notBack(bot: Bot, block: FallenBlock, state: BuildCellState | undefined): FallenAudit["left"][number] {
  const made = itemFor(bot, block);
  const reason = "reason" in made ? made.reason : (state && leftReason(state)) ?? "not_reached";
  const { x, y, z } = block.position;
  return { x, y, z, block: block.name, reason, ...(state?.kind === "refused" && { detail: state.reason }), step: stepFor(bot, block) };
}

/**
 * Put back what came down beside the request's digs and is none of its own cells (`requestKeys`: those the build answers
 * for), with the request's own routes and protection (`work`). Waits first for the server to answer the last dig. Null when
 * nothing came down.
 */
export async function putBackFallen(bot: Bot, work: BuildRequest, requestKeys: ReadonlySet<number>, record: FallenRecord): Promise<FallenAudit | null> {
  const digAge = record.watch.unansweredDigAge();
  if (digAge !== null) {
    await waitForServerAnswer(bot, digAge, { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, ...(work.signal && { signal: work.signal }) });
  }
  const fallen = () => record.watch.fallen().filter((block) => !requestKeys.has(keyOf(block)));
  const down = fallen();
  const { stopSignal: _lostTool, ...rest } = work;
  const request: BuildRequest = { ...rest, movements: (protectedCells) => work.movements(keptWith(protectedCells, requestKeys)) };
  const states = await buildAsItStood(bot, request, record, down);
  const left = fallen();
  const stillDown = new Set(left.map(keyOf));
  for (const block of down) if (!stillDown.has(keyOf(block))) record.restored.add(keyOf(block));
  if (record.restored.size === 0 && left.length === 0) return null;
  return { restored: record.restored.size, left: left.slice(0, NAMED_CELLS_PER_REASON).map((block) => notBack(bot, block, states.get(keyOf(block)))), leftCount: left.length };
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
