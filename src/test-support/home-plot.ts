import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { plotBox } from "../world/plots.js";
import { type ProtectedRegion, setProtectedRegionsProvider } from "../world/protected-regions.js";

/** Gives `bot` one home plot centred on `centre`, the only region it has: its box is the one `plotBox` gives for it. */
export function setHomePlot(bot: Bot, centre: Vec3, regionId = 9): ProtectedRegion {
  const box = plotBox("home", centre);
  const home: ProtectedRegion = {
    regionId,
    dimension: "overworld",
    owner: bot.username,
    label: "home",
    min: box.min,
    max: box.max,
    plot: { kind: "home", centre: { x: centre.x, y: centre.y, z: centre.z } },
    landId: null,
  };
  setProtectedRegionsProvider(bot, () => [home]);
  return home;
}
