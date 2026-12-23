// The cells a bot's box reads did not get: the cells the game names unloaded, and the cells of a box the runtime read nothing of.
import type { BotRuntime } from "../runtime-client.ts";

/**
 * `runtime` whose box reads count the cells they did not get: a cell the game names `unloaded`
 * (`src/actions/view-blocks/view-blocks.ts:46`) and the cells of a box the runtime read nothing of (a chunk not loaded).
 */
export function countingUnreadCells(runtime: BotRuntime): { readonly runtime: BotRuntime; readonly unread: () => number } {
  let unread = 0;
  const blocksIn: BotRuntime["blocksIn"] = async (min, max) => {
    const read = await runtime.blocksIn(min, max);
    const volume = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    unread += Math.max(0, volume - [...read.blocks.values()].filter((name) => name !== "unloaded").length);
    return read;
  };
  // Every other member is the runtime's own, called on the runtime: a stand-in `this` would take the state a call writes (a reconnect's client and `lost`).
  const watching = new Proxy(runtime, {
    get(target, key) {
      if (key === "blocksIn") return blocksIn;
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { runtime: watching, unread: () => unread };
}
