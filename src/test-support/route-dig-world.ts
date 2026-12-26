import { Vec3 } from "vec3";
import { structureWorld } from "./structure-world.js";

/**
 * A structure world whose first route digs the listed cells and reports each break as the navigator does for a route's
 * dig (`navigation-run.ts` `#noteBreakConfirmed`): the cell is set to air first, as the server's answer does. Later routes run as the world does.
 * `routed()` tells whether that first route ran, so a test expecting a dig can assert it did not pass on no route.
 */
export function routeDigWorld(digs: { at: [number, number, number]; stateId: number }[]) {
  const world = structureWorld();
  const route = world.physics.route;
  let routed = false;
  const physics = {
    ...world.physics,
    route: async (options: Parameters<typeof route>[0]) => {
      if (!routed) {
        routed = true;
        for (const { at: [x, y, z], stateId } of digs) {
          world.harness.world.setCell(new Vec3(x, y, z), 0);
          options.onBreakConfirmed?.({ x, y, z }, stateId);
        }
      }
      return route(options);
    },
  };
  return { ...world, physics, routed: () => routed };
}
