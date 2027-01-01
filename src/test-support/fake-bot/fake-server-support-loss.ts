// What a dug cell takes down with it, as the server answers: only the blocks contract check `support-lost` measured.
import { Vec3 } from "vec3";
import { facingVector, type HorizontalFacing } from "../../world/facing.js";
import type { MineflayerBlock } from "../../navigation/mineflayer/world.js";
import type { FakeWorld } from "./fake-world.js";

/** The measured blocks that rest on the block below them, and those that hang on the block behind their facing. */
const STANDING = new Set(["torch"]);
const HANGING = new Map([["wall_torch", "torch"], ["ladder", "ladder"], ["oak_wall_sign", "oak_sign"]]);
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/** One block that came down: the cells it empties and the item it drops. */
export interface LostBlock {
  readonly cells: readonly Vec3[];
  readonly drop: { readonly position: Vec3; readonly item: string };
}

/** A door's lower half, read from its states (every door has `hinge`). */
const isLowerDoor = (block: MineflayerBlock): boolean => {
  const { hinge, half } = block.getProperties();
  return hinge !== undefined && half === "lower";
};

/** The blocks that rested on `dug`: a door (both halves) or a torch on top, a wall torch or a ladder on a side face. */
export function blocksLosingSupport(world: FakeWorld, dug: Vec3): LostBlock[] {
  const lost: LostBlock[] = [];
  const above = dug.offset(0, 1, 0);
  const top = world.blockAt(above);
  const one = (cells: Vec3[], item: string): void => void lost.push({ cells, drop: { position: cells[0]!.offset(0.5, 0.5, 0.5), item } });
  if (top !== null && isLowerDoor(top)) one([above, above.offset(0, 1, 0)], top.name);
  else if (top !== null && STANDING.has(top.name)) one([above], top.name);
  for (const side of SIDES) {
    const beside = dug.plus(side);
    const block = world.blockAt(beside);
    const item = block === null ? undefined : HANGING.get(block.name);
    if (block === null || item === undefined) continue;
    const way = facingVector(block.getProperties().facing as HorizontalFacing);
    if (way.x === side.x && way.z === side.z) one([beside], item);
  }
  return lost;
}
