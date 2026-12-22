/** The record of the farmland one navigate call came down on, across the routes of its legs and resumed attempts. */
import type { BlockPosition, Navigate } from "../../navigation/index.js";

/** The farmland each navigate call came down on, by the call's lifetime and then by block. */
const landedByCall = new WeakMap<AbortSignal, Map<string, BlockPosition>>();

/** `navigate` recording the farmland its routes come down on for this call: every later leg's evidence then holds it. */
export function recordingFarmlandLandings(navigate: Navigate, call: AbortSignal): Navigate {
  return async (options) => {
    const route = await navigate(options);
    if (route.farmlandLanding) {
      const { x, y, z } = route.farmlandLanding;
      const landed = landedByCall.get(call) ?? new Map<string, BlockPosition>();
      landedByCall.set(call, landed.set(`${x},${y},${z}`, { x, y, z }));
    }
    return route;
  };
}

/** The call's farmland landings as evidence; nothing when it made none. */
export function farmlandLandingsOf(call: AbortSignal): { farmlandLandings?: BlockPosition[] } {
  const landed = landedByCall.get(call);
  return landed ? { farmlandLandings: [...landed.values()] } : {};
}
