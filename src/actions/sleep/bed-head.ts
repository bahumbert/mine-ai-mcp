/** Which cell is the head of a bed block, from the half the lookup returned (shared by the bed choice and the day use). */
import type { Vec3 } from "vec3";
import type { WorldBlock } from "../../world/index.js";

/** The head cell of a bed block: the block itself when it is the head, else the cell its facing points at (`bed.js`). */
export function bedHead(block: WorldBlock): Vec3 {
  const { part, facing } = block.getProperties();
  if (part === "head") return block.position;
  switch (facing) {
    case "east":
      return block.position.offset(1, 0, 0);
    case "west":
      return block.position.offset(-1, 0, 0);
    case "north":
      return block.position.offset(0, 0, -1);
    default:
      return block.position.offset(0, 0, 1);
  }
}
