// Whether the face a block would be set against is in sight of a standing eye: nothing of it goes through walls and doors.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { liveBlockReader, obstaclesOf, worldViewRaycaster } from "../navigation/index.js";
import { cellKey } from "../utils/index.js";
import { STANDING_EYE_HEIGHT } from "./block-visibility.js";

/** Whether the face of the block at `support` toward `cell` is in sight of a player standing at `body`. */
export type FaceSight = (body: Vec3, cell: Vec3, support: Vec3) => boolean;

/** A face's own block is not an obstacle on the way to it: the ray stops this far short. */
const SHORT_OF_THE_FACE = 1e-6;

/** Each cell is read once, whatever the number of rays: for one synchronous choice, in which nothing changes. */
export function faceSight(bot: Bot): FaceSight {
  const read = liveBlockReader(bot);
  const known = new Map<string, ReturnType<typeof obstaclesOf>>();
  const ray = worldViewRaycaster((x, y, z) => {
    const key = cellKey(new Vec3(x, y, z));
    let boxes = known.get(key);
    if (boxes === undefined) known.set(key, (boxes = obstaclesOf(read(x, y, z), x, z)));
    return boxes;
  });
  return (body, cell, support) => {
    const eye = body.offset(0, STANDING_EYE_HEIGHT, 0);
    // The middle of the face, where the placement looks.
    const towards = support.plus(cell).scaled(0.5).offset(0.5, 0.5, 0.5).minus(eye);
    const span = towards.norm();
    // Seen from behind, the line enters the support through another face first and is stopped by it.
    return ray.raycast(eye, towards.normalize(), span - SHORT_OF_THE_FACE) === null;
  };
}
