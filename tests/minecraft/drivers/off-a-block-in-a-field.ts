// Walks a bot up onto a block in a farm field of another owner's region and asks it to walk out: the only ways down
// land on farmland, so the walk takes one as the last resort and says so (review 2026-12-22 l6d s13 B2).
import { z } from "zod";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import { navigateResultSchema } from "../../../src/actions/navigate/contract.ts";
import { setProtectedRegionsProvider } from "../../../src/world/protected-regions.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const paramsSchema = (arena: ArenaFrame) => z.strictObject({
  post: arenaPoint(arena),
  out: arenaPoint(arena),
  region_from: arenaPoint(arena),
  region_to: arenaPoint(arena),
});

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { post: [px, py, pz], out: [x, y, z], region_from: [ax, ay, az], region_to: [bx, by, bz] } =
    paramsSchema(context.arena).parse(context.scenario.params);
  // One scenario client can protect only as itself: the other owner's region is handed to the routes directly.
  setProtectedRegionsProvider(context.bot, () => [{ regionId: 1, dimension: context.bot.game.dimension,
    min: { x: ax, y: ay, z: az }, max: { x: bx, y: by, z: bz }, owner: "Player", label: "farm", landId: null }]);
  const postName = () => context.bot.blockAt(new Vec3(px, py, pz))?.name ?? "unloaded";
  const block = postName();

  const up = await context.call("navigate", { x: px, y: py + 1, z: pz, range: 0, dig: false, scaffold: false });
  if (up.result.status !== "succeeded") return { status: "failed", detail: `setup: the walk onto the ${block} failed; ${up.summary}` };
  // The next walk starts from a body that has settled on the block.
  if (await waitServerTicks(context.bot, 10) !== "moved") return { status: "failed", detail: `server clock stopped on the ${block}; ${up.summary}` };

  const back = await context.call("navigate", { x, y, z, range: 0 });
  const parsed = navigateResultSchema.safeParse(back.result);
  const farmland = parsed.success ? parsed.data.navigation.farmlandLandings ?? [] : [];
  const failures = [
    ...(back.result.status === "succeeded" ? [] : ["the walk out did not succeed"]),
    ...(postName() === block ? [] : [`the ${block} was broken`]),
    ...(farmland.length === 1 ? [] : [`${farmland.length} farmland landings in the result, not 1`]),
  ];
  if (failures.length > 0) return { status: "failed", detail: `${failures.join("; ")}; ${back.summary}` };
  return { status: "succeeded", detail: `${back.summary}; the ${block} stands` };
}
