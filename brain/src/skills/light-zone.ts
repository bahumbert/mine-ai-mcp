// light_zone: put the light blocks the bot carries on a grid over its home's room or over the ground around its home (spec 2026-12-11-l6-light-at-home D4).
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { carried } from "../gathering/stacks.ts";
import { placeText } from "#src/world/place-text.js";
import { sameOwner } from "../../../src/world/plots.ts";
import { landOutOfReach } from "../land/plots.ts";
import { litPlots } from "../village/land.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockArea, BotRuntime, BotSnapshot, CarriedStack, Position } from "../runtime-client.ts";
import type { LightOutcome, SkillContext, SkillResult } from "../skills.ts";
import { areaGrid, AREA_ROWS_BELOW, boxCells, footprintOf, lightSpacing, planLight, roomBox, roomCells, zoneLights, zoneSpots, type LightBox, type LightPlan, type LightZone } from "./light-plan.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";

/** The most cells one `cellsAt` read answers (src/actions/view-blocks/contract.ts). */
const CELLS_PER_READ = 32;

/** The block a zone is lit with: its id and the light it gives (game data). */
export interface LightBlock {
  readonly name: string;
  readonly emitLight: number;
}

/** One read of the boxes, merged: every box one row lower than its lowest cell, so the block under the lowest cells is read too (a cell whose below block was not read is no spot). */
async function readBoxes(runtime: BotRuntime, boxes: readonly LightBox[], rowsBelow: number): Promise<BlockArea> {
  const blocks = new Map<string, string>();
  const kinds: Record<string, BlockArea["kinds"][string]> = {};
  for (const { min, max } of boxes) {
    const read = await runtime.blocksIn({ x: min.x, y: min.y - rowsBelow, z: min.z }, max);
    for (const [key, name] of read.blocks) blocks.set(key, name);
    Object.assign(kinds, read.kinds);
  }
  return { blocks, kinds };
}

/**
 * What a zone of the home still needs for light: the reads of spec D2 (one `blocksIn` per box, kinds and game tags from
 * it), the spots, the lights already there, and {@link planLight} with the one spacing. Shared with the caring hint.
 */
export async function readZone(runtime: BotRuntime, home: HomeRecord, zone: LightZone, self: string, block: LightBlock, spacing: number, standing: Position): Promise<LightPlan> {
  const areas = await runtime.protectedRegions();
  const boxes = zone === "interior" ? [roomBox(home)] : areaGrid(home, areas, self, standing);
  // The room's box starts at its floor row, the support of its cells; the area's boxes start at the lowest cell.
  const read = await readBoxes(runtime, boxes, zone === "interior" ? 0 : AREA_ROWS_BELOW);
  const fields = boxes.flatMap((box) => box.field === undefined ? [] : [box.field]);
  const spots = zoneSpots(read, zone === "interior" ? roomCells(home) : boxCells(boxes), home, zone, areas.filter((area) => !sameOwner(area.owner, self)), fields);
  return planLight(spots, zoneLights(read, home, zone), spacing, block.emitLight, home.door.y, boxes, zone === "interior" ? [] : [footprintOf(home)]);
}

/** The block to place and its light, or why none: the step's, else the one every character uses (`light.block`); it must be carried, give light for a spacing and not be solid. */
async function chooseBlock(context: SkillContext, step: Extract<Step, { skill: "light_zone" }>, inventory: readonly CarriedStack[]): Promise<LightBlock | SkillResult> {
  const name = step.block ?? context.lightBlock;
  if (name === undefined) return { status: "failed", detail: 'you have no light block of your own: name one you carry with "block"' };
  if (carried(inventory, name) === 0) return { status: "failed", detail: `you carry no ${name}` };
  const kind = (await context.runtime.blockKinds([name]))[name];
  const emitLight = kind?.emitLight ?? 0;
  if (lightSpacing(emitLight) < 1) return { status: "failed", detail: `${name} gives light ${emitLight}: too little to light a zone` };
  if (kind?.solid === true) return { status: "failed", detail: `${name} is a solid block: it would block the way` };
  return { name, emitLight };
}

/** The cells that now hold `block`, and how many answered unloaded (unknown: neither placed nor left), read in chunks of {@link CELLS_PER_READ}. */
async function reread(runtime: BotRuntime, cells: readonly Position[], block: string): Promise<{ placed: Position[]; unknown: number }> {
  const placed: Position[] = [];
  let unknown = 0;
  for (let from = 0; from < cells.length; from += CELLS_PER_READ) {
    const chunk = cells.slice(from, from + CELLS_PER_READ);
    const answers = await runtime.cellsAt(chunk);
    chunk.forEach((cell, index) => {
      const answer = answers[index];
      if (answer === undefined || !answer.loaded) unknown += 1;
      else if (answer.name === block) placed.push(cell);
    });
  }
  return { placed, unknown };
}

/** Whether the bot's body (feet and head) is in the cell: `build_structure` would first walk out of the whole request box. */
const bodyIn = (feet: Position, cell: Position): boolean => cell.x === feet.x && cell.z === feet.z && (cell.y === feet.y || cell.y === feet.y + 1);

/** The `light_zone` clause of {@link homeOutOfReach}: what the skill does at the home. */
const LIGHT_ZONE_WORKS = "light_zone lights your home, never elsewhere";

/**
 * Why the bot cannot work at its home from where it stands, in the texts `light_zone` and `pen` share: no home, a home in
 * another dimension, or a door farther than {@link HOME_LIGHT_RANGE}; null when it is in reach. `works` is the caller's one
 * clause saying what its skill does at the home: the far texts state a fact of the skill, not a route.
 */
export function homeOutOfReach(home: HomeRecord | null, status: Pick<BotSnapshot, "position" | "dimension">, works: string): string | null {
  if (home === null) return "you have no home: build one or set_home first";
  if (!sameDimension(home.dimension, status.dimension)) return `your home is in another dimension (door ${placeText(home.door)}): ${works}; go there and send it there`;
  const away = Math.round(Math.hypot(status.position.x - home.door.x, status.position.z - home.door.z));
  return away > HOME_LIGHT_RANGE ? `your home is ${away} blocks away (door ${placeText(home.door)}): ${works}; go there and send it there` : null;
}

/**
 * Why the bot cannot light a zone from where it stands: the interior is the home's own reach ({@link homeOutOfReach}); the
 * area is the land's reach (`landOutOfReach`) when the home has a land plot, so a pen on its own plot is lit from there.
 * A home with no plot keeps the home's reach.
 */
export async function zoneOutOfReach(runtime: BotRuntime, home: HomeRecord, zone: LightZone, self: string, status: Pick<BotSnapshot, "position" | "dimension">): Promise<string | null> {
  if (zone === "interior" || !sameDimension(home.dimension, status.dimension)) return homeOutOfReach(home, status, LIGHT_ZONE_WORKS);
  const land = litPlots(await runtime.protectedRegions(), self, home.dimension, home.door);
  return land.length === 0 ? homeOutOfReach(home, status, LIGHT_ZONE_WORKS) : landOutOfReach(land, status, LIGHT_ZONE_WORKS);
}

/**
 * Lights a zone of the home: reads it, plans the torch grid, sends as many uncovered spots as the bot carries (nearest
 * first, never the cell it stands in) in one `build_structure` call, then reads the cells again for what was placed.
 * Resuming needs no state: the placed torches cover their points in the next read.
 */
export async function lightZone(context: SkillContext, step: Extract<Step, { skill: "light_zone" }>): Promise<SkillResult> {
  const { runtime } = context;
  const home = context.home?.() ?? null;
  const status = await runtime.status();
  if (home === null) return { status: "failed", detail: homeOutOfReach(home, status, LIGHT_ZONE_WORKS) ?? "" };
  const outOfReach = await zoneOutOfReach(runtime, home, step.zone, context.self ?? "", status);
  if (outOfReach !== null) return { status: "failed", detail: outOfReach };
  const block = await chooseBlock(context, step, status.inventory);
  if ("status" in block) return block;
  const plan = await readZone(runtime, home, step.zone, context.self ?? "", block, lightSpacing(block.emitLight), status.position);
  if (context.signal.aborted) return { status: "stopped" };
  const whole = step.zone === "interior" ? "your home's inside" : "your home's area";
  const noSpot = plan.noSpot === 0 ? [] : [`${plan.noSpot} spots with no place to stand a ${block.name}`];
  const light = (placed: readonly Position[], left: number): { light: LightOutcome } => ({ light: { zone: step.zone, block: block.name, placed, left } });
  if (plan.uncovered.length === 0) return { status: "done", detail: [`${whole} already has light`, ...noSpot].join("; "), ...light([], 0) };
  const feet = { x: Math.floor(status.position.x), y: Math.floor(status.position.y), z: Math.floor(status.position.z) };
  const distance = (cell: Position) => (cell.x - status.position.x) ** 2 + (cell.z - status.position.z) ** 2;
  const free = plan.uncovered.filter((cell) => !bodyIn(feet, cell)).sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z || a.y - b.y);
  const before = carried(status.inventory, block.name);
  const sent = free.slice(0, before);
  if (sent.length === 0) {
    return { status: "failed", detail: "the only spot left to light is where you stand: step aside and send light_zone again", ...light([], plan.uncovered.length) };
  }
  const outcome = await context.body.act("build_structure", { blocks: sent.map(({ x, y, z }) => ({ x, y, z, block_name: block.name })), remove_wrong_blocks: false }, `Put ${block.name} in ${whole}.`, { signal: context.signal });
  // Whatever the status (a cancel included) the world says what stands now.
  const { placed, unknown } = await reread(runtime, sent, block.name);
  const left = plan.uncovered.length - placed.length - unknown;
  if (placed.length > 0) context.homeLightStale?.();
  if (context.signal.aborted) return { status: "stopped", ...light(placed, left) };
  if (placed.length === 0 && unknown === 0) {
    const cause = outcome.error ?? (outcome.status === "succeeded" ? `build_structure reported success but no ${block.name} stands in the cells chosen` : `build_structure ${outcome.status}`);
    return { status: "failed", detail: `${cause}; nothing was placed in ${whole}`, ...light([], left) };
  }
  const still = left === 0 ? [] : [`${left} spots still without light${before - placed.length - unknown <= 0 ? ` (no ${block.name} left)` : ""}`];
  return { status: "done", detail: [`lit ${whole}: placed ${placed.length} ${block.name}`, ...still, ...noSpot].join("; "), ...light(placed, left) };
}
