// Plan 2026-12-23-collab-s5-walls, Task 3: no hostile spawns on lit village land. The torches are the ones planLight gives
// for the two plots (the same grid a member places); the sample counts the hostiles the client first sees inside a plot.
// Hostile means mineflayer's entity type "hostile" (zombies, skeletons, creepers, spiders). Slimes, magma cubes, phantoms
// and ghasts are type "mob" in minecraft-data 1.21.4 and are not counted.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { boxCells, lightSpacing, planLight, type LightBox } from "../../../brain/src/skills/light-plan.ts";
import { waitServerTicks } from "./server-ticks.ts";
import type { ScenarioContext } from "../scenario.ts";

const paramsSchema = z.strictObject({ lit: z.boolean(), sampleTicks: z.number().int().positive() });

/** How many server ticks one chunk of the sample waits before it reports progress (well inside the stall bound). */
const CHUNK_TICKS = 100;
/** The light a torch emits (the game's torch). */
const TORCH_LIGHT = 14;
/** How many in-plot positions the reading names (the first ones the client saw). */
const REPORTED_POSITIONS = 3;

/** Plot A: x 0..20, z 0..20, standing row y -60; its 9 by 9 farmland field takes no torch. */
const PLOT_A: LightBox = { min: { x: 0, y: -60, z: 0 }, max: { x: 20, y: -60, z: 20 }, height: -60,
  field: { min: { x: 6, y: -60, z: 6 }, max: { x: 14, y: -60, z: 14 } } };
/** Plot B: x 21..41, z 0..20, one block higher (standing row y -59). */
const PLOT_B: LightBox = { min: { x: 21, y: -59, z: 0 }, max: { x: 41, y: -59, z: 20 }, height: -59 };
const PLOTS = [PLOT_A, PLOT_B];
const PLOT_NAMES = ["A", "B"];

interface Cell { readonly x: number; readonly y: number; readonly z: number }
interface Hostile { readonly at: Cell; readonly age: number; readonly plot: number }

/** True when the cell's x and z lie in the box (the box's height is not checked: the callers use standing rows). */
const inBox = (box: LightBox, cell: Cell) => cell.x >= box.min.x && cell.x <= box.max.x && cell.z >= box.min.z && cell.z <= box.max.z;
/** The index of the plot holding the cell's column, or -1 outside both plots. */
const plotOf = (cell: Cell) => PLOTS.findIndex((box) => inBox(box, cell));

/** The standing cells of both plots that take no field (a torch never goes on the farm), as the spots planLight picks from. */
const spots = () => boxCells(PLOTS).filter((cell) => !PLOTS.some((box) => box.field !== undefined && inBox(box.field, cell)));

/** The torches the lit arm places: planLight's uncovered spots for both plots, spaced by the home light's spacing. */
function litTorches() {
  return planLight(spots(), [], lightSpacing(TORCH_LIGHT), TORCH_LIGHT, -60, PLOTS).uncovered;
}

/**
 * Lit arm: no hostile first seen inside a plot. Unlit arm: at least one. Mob spawning is off while the torches go up, so a
 * spawn before the first torch cannot count against the lit arm.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { lit, sampleTicks } = paramsSchema.parse(context.scenario.params);
  const { bot } = context;
  const torches = lit ? litTorches() : [];
  for (const cell of torches) bot.chat(`/setblock ${cell.x} ${cell.y} ${cell.z} torch`);
  const allPlaced = () => torches.every((cell) => bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.name === "torch");
  await waitServerTicks(bot, 200, { signal: context.signal, until: allPlaced });
  if (!allPlaced()) return { status: "failed", detail: `${torches.length} torches asked, not all placed by the server` };

  const hostiles = new Map<number, Hostile>();
  const onSpawn = (entity: Entity) => {
    if (entity.type !== "hostile" || hostiles.has(entity.id)) return;
    const at = { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) };
    hostiles.set(entity.id, { at, age: bot.time.age, plot: plotOf(at) });
  };
  bot.on("entitySpawn", onSpawn);
  try {
    const start = bot.time.age;
    bot.chat("/gamerule doMobSpawning true");
    for (let done = 0; done < sampleTicks; done += CHUNK_TICKS) {
      const wait = await waitServerTicks(bot, Math.min(CHUNK_TICKS, sampleTicks - done), { signal: context.signal });
      if (wait !== "moved") return { status: "failed", detail: `the server's clock did not move during the sample (${wait})` };
      context.progress(`village sample at ${bot.time.age - start} ticks`);
    }
    const inside = [...hostiles.values()].filter((hostile) => hostile.plot >= 0).sort((a, b) => a.age - b.age);
    const perPlot = PLOTS.map((_, index) => inside.filter((hostile) => hostile.plot === index).length);
    const reading = {
      lit,
      sampleTicks,
      sampleAgeTicks: bot.time.age - start,
      torches: torches.length,
      hostiles: hostiles.size,
      inPlots: inside.length,
      inPlotA: perPlot[0],
      inPlotB: perPlot[1],
      firstInPlotTicks: inside[0] ? inside[0].age - start : null,
      firstInPlot: inside.slice(0, REPORTED_POSITIONS).map((hostile) => `${PLOT_NAMES[hostile.plot]} ${hostile.at.x},${hostile.at.y},${hostile.at.z} @${hostile.age - start}`),
    };
    context.log?.(`village_no_spawn ${JSON.stringify(reading)}`);
    const passes = lit ? inside.length === 0 : inside.length >= 1;
    return { status: passes ? "succeeded" : "failed", detail: JSON.stringify(reading) };
  } finally {
    bot.off("entitySpawn", onSpawn);
  }
}
