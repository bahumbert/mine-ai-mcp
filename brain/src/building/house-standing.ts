// Whether a spot still holds a house: the walls and the room of the plans a house may have, read from the world now.
import { BodyDown } from "../body-down.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { DOORS_TAG } from "../skills/house-parts.ts";
import { DIG_ROLE, FACINGS } from "./blueprint.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "./plan.ts";
import { TEMPLATES, type Template } from "./templates.ts";

/** The tag of the leaves blocks: a wall of leaves is no wall. */
const LEAVES_TAG = "leaves";

/** The spots a house has been seen at, per runtime: a key is a dimension and a door cell. */
const seen = new WeakMap<object, Set<string>>();
/** How many spots each runtime has had added to `seen`; only grows. */
const marks = new WeakMap<object, number>();

/** How many spots this runtime has marked as holding a house (only grows). */
export function takenMarks(runtime: object): number {
  return marks.get(runtime) ?? 0;
}

/** The cells of one plan at the door's two heights: its walls and its room (the dig cells beside the door's column). */
function judgedCells(plan: HousePlan, door: Position): { readonly walls: Position[]; readonly room: Position[] } {
  const heights = plan.cells.filter((cell) => cell.y === door.y || cell.y === door.y + 1);
  return {
    walls: heights.filter((cell) => cell.role !== DIG_ROLE),
    room: heights.filter((cell) => cell.role === DIG_ROLE && !(cell.x === door.x && cell.z === door.z)),
  };
}

/** The blocks of one read: a cell's block name, and each name's kind. */
type Area = Awaited<ReturnType<BotRuntime["blocksIn"]>>;

/** Whether a block cell of the read is known, and the kind it has. */
function kindOf(area: { readonly blocks: ReadonlyMap<string, string>; readonly kinds: Readonly<Record<string, BlockKind>> }, cell: Position): BlockKind | null {
  const name = area.blocks.get(`${cell.x},${cell.y},${cell.z}`);
  const kind = name === undefined ? undefined : area.kinds[name];
  return kind === undefined || kind.known !== true ? null : kind;
}

/** Whether one plan's walls (per height, over half full) and its room (over half open) stand in the read area. */
function shows(area: Area, plan: HousePlan, door: Position): boolean {
  const { walls, room } = judgedCells(plan, door);
  const full = (cell: Position): boolean => {
    const kind = kindOf(area, cell);
    return kind !== null && kind.fullCube === true && kind.tags?.includes(LEAVES_TAG) !== true;
  };
  const open = (cell: Position): boolean => {
    const kind = kindOf(area, cell);
    return kind !== null && kind.fullCube !== true;
  };
  const wallsStand = [door.y, door.y + 1].every((y) => {
    const atY = walls.filter((cell) => cell.y === y);
    return atY.filter(full).length * 2 > atY.length;
  });
  const roomOpen = room.length > 0 && room.filter(open).length * 2 > room.length;
  return wallsStand && roomOpen;
}

/**
 * Whether a spot holds a house. A house is judged by the starter of each facing (the first template of the list with
 * `starter` set) and by `asked`, when given: its walls at both heights and its room must be built. A doorway block with
 * the doors tag is a house too. An unknown cell (not loaded) answers the spot's last answer; a loaded spot without the
 * house is no house any more and is forgotten. A read that throws gives the last answer, but a body loss is rethrown.
 */
export async function houseStands(runtime: Pick<BotRuntime, "blocksIn">, dimension: string, door: Position,
  asked?: { readonly template: Template; readonly site: Site }): Promise<boolean> {
  const key = `${dimension} ${door.x},${door.y},${door.z}`;
  const remembered = (): boolean => seen.get(runtime)?.has(key) ?? false;
  const starter = [...TEMPLATES.values()].find((template) => template.starter === true);
  const plans: HousePlan[] = [];
  if (starter !== undefined) for (const facing of FACINGS) plans.push(planTemplate(starter, siteAt(door, null, facing), {}, {}, [], { door: false, sign: false }));
  if (asked !== undefined) plans.push(planTemplate(asked.template, asked.site, {}, {}, [], { door: false, sign: false }));

  const doorway = [door, { x: door.x, y: door.y + 1, z: door.z }];
  const everyCell = [...doorway, ...plans.flatMap((plan) => { const cells = judgedCells(plan, door); return [...cells.walls, ...cells.room]; })];
  const min = { x: Math.min(...everyCell.map((cell) => cell.x)), y: Math.min(...everyCell.map((cell) => cell.y)), z: Math.min(...everyCell.map((cell) => cell.z)) };
  const max = { x: Math.max(...everyCell.map((cell) => cell.x)), y: Math.max(...everyCell.map((cell) => cell.y)), z: Math.max(...everyCell.map((cell) => cell.z)) };

  let area: Area;
  try {
    area = await runtime.blocksIn(min, max);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return remembered();
  }

  const unknown = everyCell.some((cell) => kindOf(area, cell) === null);
  const doorwayTagged = doorway.some((cell) => kindOf(area, cell)?.tags?.includes(DOORS_TAG) === true);
  const planShows = plans.map((plan) => shows(area, plan, door));
  const stands = doorwayTagged || planShows.some((yes) => yes);
  if (stands) {
    const set = seen.get(runtime) ?? new Set<string>();
    seen.set(runtime, set);
    if (!set.has(key)) {
      set.add(key);
      marks.set(runtime, takenMarks(runtime) + 1);
    }
    return true;
  }
  if (unknown) return remembered();
  seen.get(runtime)?.delete(key);
  return false;
}
