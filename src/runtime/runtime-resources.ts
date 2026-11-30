// The runtime disposal stack releases lazy burn observation after its other facilities stop.
import type { Bot } from "mineflayer";
import { releaseBurnObservation } from "../survival/perception/burn.js";

/** Defer burn release first so it runs last, even when construction or another disposer throws. */
export function createRuntimeResources(bot: Bot): AsyncDisposableStack {
  const resources = new AsyncDisposableStack();
  resources.defer(() => releaseBurnObservation(bot));
  return resources;
}
