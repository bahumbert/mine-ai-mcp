// The small home's first build: which carried or standing full blocks its cells above the ground take, and what the home is made of.
import { isCanopy } from "../block-kinds.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import { areaKey, type BlockArea } from "../runtime-types.ts";
import { DIG_ROLE, type BlockRole, type WorldCell } from "./blueprint.ts";

/** The tags the fill takes last: a home's wood is for its door and sign, so the earth and stone go first. */
const WOOD_TAGS: readonly string[] = ["logs", "planks"];

/** What the fill has to say about a starter: the block of each cell above the ground, the cells no block covers, the blocks it may use, the home's makeup. */
export interface StarterFill {
  /** The block of each cell the fill sets, by `areaKey`: a standing block kept, or one taken from the carried counts; the ground only when a standing block is kept on it. */
  readonly blocks: ReadonlyMap<string, string>;
  /** The cells above the ground that no carried block covers. */
  readonly short: number;
  /** The carried blocks the fill may use, counted in all (spare counts of the qualifying blocks). */
  readonly usable: number;
  /** Per part but the floor: the most used block among its cells that differ from the palette, which marks the part temporary. */
  readonly summary: Partial<Record<BlockRole, string>>;
}

/** The runtime's kind of a block name, undefined when it is not known. */
type KindOf = (name: string) => BlockKind | null | undefined;

/** A block the fill may keep or use: a full cube that does not fall, no tree canopy, and not an item the fill leaves out. */
function qualifies(name: string, kindOf: KindOf, excluded: ReadonlySet<string>): boolean {
  const kind = kindOf(name) ?? undefined;
  return kind?.fullCube === true && kind.falls !== true && !isCanopy(kind) && !excluded.has(name);
}

/** The carried names the fill takes in order: the most carried first, the wood last, then by name. */
function fillOrder(carried: ReadonlyMap<string, number>, kindOf: KindOf, excluded: ReadonlySet<string>): string[] {
  const isWood = (name: string) => (kindOf(name)?.tags ?? []).some((tag) => WOOD_TAGS.includes(tag));
  return [...carried]
    .filter(([name, count]) => count > 0 && qualifies(name, kindOf, excluded))
    .sort(([left, leftCount], [right, rightCount]) => Number(isWood(left)) - Number(isWood(right)) || rightCount - leftCount || left.localeCompare(right))
    .map(([name]) => name);
}

/** A solid block that does not fall, is no replaceable one and no tree canopy: a table or a fence of the player's, which no wall keeps but which is not dug. */
function isHeld(kind: BlockKind | null | undefined): boolean {
  return kind?.solid === true && kind.falls !== true && !(kind.tags ?? []).includes("replaceable") && !isCanopy(kind);
}

/** The level of the door's cell: the ground lies below it, the house from it up. */
function doorLevelOf(cells: readonly WorldCell[]): number {
  const door = cells.find((cell) => cell.role === "door");
  if (door === undefined) throw new Error("[SMALL_HOME_NO_DOOR] a starter plan has a door cell: its fill starts at the door's level.");
  return door.y;
}

/** The next carried block in fill order that still has one, counted down by one; undefined when none is left. */
function takeCarried(remaining: Map<string, number>): string | undefined {
  const name = [...remaining].find(([, count]) => count > 0)?.[0];
  if (name !== undefined) remaining.set(name, remaining.get(name)! - 1);
  return name;
}

/** The most used block of each part among the cells that took a block other than the palette's (the floor is left out). */
function summaryOf(replaced: readonly { readonly role: BlockRole; readonly name: string }[]): Partial<Record<BlockRole, string>> {
  const counts = new Map<BlockRole, Map<string, number>>();
  for (const { role, name } of replaced) {
    const byName = counts.get(role) ?? new Map<string, number>();
    byName.set(name, (byName.get(name) ?? 0) + 1);
    counts.set(role, byName);
  }
  const summary: Partial<Record<BlockRole, string>> = {};
  for (const [role, byName] of counts) {
    summary[role] = [...byName].sort(([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right))[0]![0];
  }
  return summary;
}

/**
 * Fills a starter's cells. A standing qualifying block is kept (`world` null: none stands); every other cell above the
 * ground takes the next carried block. The ground keeps a standing qualifying block and takes nothing from the carried
 * counts. `cells` are the planned cells of the starter with the palette's blocks; `excluded` names the station and storage
 * items the fill never uses.
 */
export function fillStarter(cells: readonly WorldCell[], world: BlockArea | null, carried: ReadonlyMap<string, number>, kindOf: KindOf, excluded: ReadonlySet<string>): StarterFill {
  const doorLevel = doorLevelOf(cells);
  const remaining = new Map(fillOrder(carried, kindOf, excluded).map((name): [string, number] => [name, carried.get(name)!]));
  const usable = [...remaining.values()].reduce((sum, count) => sum + count, 0);
  const blocks = new Map<string, string>();
  const replaced: { role: BlockRole; name: string }[] = [];
  let short = 0;
  for (const cell of cells) {
    if (cell.role === DIG_ROLE || cell.role === "door") continue;
    const key = areaKey(cell.x, cell.y, cell.z);
    const standing = world?.blocks.get(key);
    const kept = standing !== undefined && qualifies(standing, kindOf, excluded) ? standing : undefined;
    // A held block stands as it is: it is neither dug nor billed, and no block is short for its cell.
    const held = kept === undefined && standing !== undefined && isHeld(kindOf(standing)) ? standing : undefined;
    if (cell.y < doorLevel) {
      const under = kept ?? held;
      if (under !== undefined) blocks.set(key, under);
      continue;
    }
    if (held !== undefined) {
      blocks.set(key, held);
      continue;
    }
    const name = kept ?? takeCarried(remaining);
    if (name === undefined) {
      short += 1;
      continue;
    }
    blocks.set(key, name);
    if (name !== cell.block) replaced.push({ role: cell.role as BlockRole, name });
  }
  return { blocks, short, usable, summary: summaryOf(replaced) };
}
