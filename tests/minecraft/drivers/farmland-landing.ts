// The farmland-landing driver: one navigate past a farmland field, failing when a planned move lands on the field from above.
import { z } from "zod";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import type { MovementKind } from "../../../src/navigation/movements/movement.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const paramsSchema = (arena: ArenaFrame) => z.strictObject({
  target: arenaPoint(arena),
  range: z.number().nonnegative(),
  field: z.array(arenaPoint(arena)).min(1),
});

/** The moves that come down on their cell from above or by a jump. A walk or a step up onto farmland tramples nothing. */
const LANDS_FROM_ABOVE: ReadonlySet<MovementKind> = new Set(["jump", "sprint_jump", "parkour", "drop", "bucket_drop", "downward"]);

/**
 * One navigate to a target past a farmland field. What is judged is the route itself: no planned move may come down on a
 * field cell from above or by a jump. Whether such a landing turns the cell to dirt is the server's chance (vanilla
 * FarmBlock.fallOn), so the field's final state alone would pass a bad route some of the time.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { target: [x, y, z], range, field } = paramsSchema(context.arena).parse(context.scenario.params);
  if (!context.onNavigationEvent) throw new Error("Missing navigation event observer");
  const notFarmland = () => field.flatMap(([fx, fy, fz]) => {
    const name = context.bot.blockAt(new Vec3(fx, fy, fz))?.name ?? "unloaded";
    return name === "farmland" ? [] : [`${fx},${fy},${fz} is ${name}`];
  });
  const missing = notFarmland();
  if (missing.length > 0) return { status: "failed", detail: `setup: the field is not farmland before the walk (${missing.join("; ")})` };

  /** A grounded body on farmland stands in the cell above it. */
  const fieldFeet = new Set(field.map(([fx, fy, fz]) => `${fx},${fy + 1},${fz}`));
  const landings: string[] = [];
  const moves: string[] = [];
  const unsubscribe = context.onNavigationEvent((event) => {
    if (event.kind !== "route_committed") return;
    for (const { kind, from, to, validArrivals } of event.plan.steps) {
      const move = `${kind} ${from.x},${from.y},${from.z}>${to.x},${to.y},${to.z}`;
      moves.push(move);
      // A movement that carries past its destination may end on any of its arrivals.
      if (LANDS_FROM_ABOVE.has(kind) && [to, ...validArrivals].some((cell) => fieldFeet.has(`${cell.x},${cell.y},${cell.z}`))) landings.push(move);
    }
  });
  let output: ScenarioCall;
  try {
    output = await context.call("navigate", { x, y, z, range, dig: false, scaffold: false });
    // A landing can settle a tick after the route reports arrival: observe the field after that.
    if (await waitServerTicks(context.bot, 10) !== "moved") {
      return { status: "failed", detail: `${output.summary}; server clock stopped during the arrival wait` };
    }
  } finally {
    unsubscribe();
    context.log?.(`FARMLAND_ROUTE ${JSON.stringify(moves)}`);
  }
  const changed = notFarmland();
  const failures = [
    ...(moves.length === 0 ? ["no planned route was observed"] : []),
    ...(landings.length > 0 ? [`planned landing on farmland (${landings.join("; ")})`] : []),
    ...(changed.length > 0 ? [`farmland trampled (${changed.join("; ")})`] : []),
    ...(output.result.status !== "succeeded" ? ["navigate did not succeed"] : []),
  ];
  if (failures.length > 0) return { status: "failed", detail: `${failures.join("; ")}; ${output.summary}` };
  return { status: "succeeded", detail: `${output.summary}; ${moves.length} planned moves, none lands on farmland; the field is still farmland` };
}
