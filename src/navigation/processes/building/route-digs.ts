// The cells a house build's routes dug outside its request, kept once each with the state of their first break.
import { packKey, type BlockPosition } from "../../index.js";

/** A cell a route of the build dug outside its request: where, and the state its break was confirmed at (`holes`). */
export interface RouteDig {
  readonly position: BlockPosition;
  readonly stateId: number;
}

/**
 * The `onBreakConfirmed` of a build's routes: keeps each cell a route dug outside the request once, with its first state.
 * A cell holding the build's own `scaffold` is no hole: it was open before the build. The navigator reports a route's dig
 * here (`navigation-run.ts` `#noteBreakConfirmed`: a route step's break, a dig out of a part-filled cell, the pinned body's
 * ceiling).
 */
export function routeDigRecorder(
  routeDigs: Map<number, RouteDig>,
  requestCells: readonly { readonly position: BlockPosition }[],
  scaffold: { has(key: number): boolean },
) {
  const requestKeys = new Set(requestCells.map((c) => packKey(c.position.x, c.position.y, c.position.z)));
  return (cell: BlockPosition, stateId: number): void => {
    const key = packKey(cell.x, cell.y, cell.z);
    if (!requestKeys.has(key) && !scaffold.has(key) && !routeDigs.has(key)) routeDigs.set(key, { position: { x: cell.x, y: cell.y, z: cell.z }, stateId });
  };
}
