/** The count of steps one navigate call walked beside lava, across the routes of its legs, retries and resumed attempts. */
import type { Navigate, NavigationResult } from "../../navigation/index.js";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import { farmlandLandingsOf, recordingFarmlandLandings } from "./farmland-landings.js";

const stepsByCall = new WeakMap<AbortSignal, number>();
/** A further leg wraps `navigate` again, so a route passes through more than one recorder: it counts once. */
const counted = new WeakSet<NavigationResult>();

/** `navigate` adding what each of its routes walked beside lava to this call's count. */
export function recordingLavaSteps(navigate: Navigate, call: AbortSignal): Navigate {
  return async (options) => {
    const route = await navigate(options);
    if (route.besideLavaSteps && !counted.has(route)) {
      counted.add(route);
      stepsByCall.set(call, (stepsByCall.get(call) ?? 0) + route.besideLavaSteps);
    }
    return route;
  };
}

/** The call's walk beside lava as evidence; nothing when it passed none. */
export function besideLavaOf(call: AbortSignal): { besideLava?: { steps: number; damage: number } } {
  const steps = stepsByCall.get(call);
  return steps ? { besideLava: { steps, damage: LAVA_TOUCH_DAMAGE } } : {};
}

/** `navigate` recording what this call's routes leave to report: the farmland they came down on and the lava they passed. */
export function recordingRouteTraces(navigate: Navigate, call: AbortSignal): Navigate {
  return recordingLavaSteps(recordingFarmlandLandings(navigate, call), call);
}

/** Those traces as evidence. */
export function routeTracesOf(call: AbortSignal) {
  return { ...farmlandLandingsOf(call), ...besideLavaOf(call) };
}
