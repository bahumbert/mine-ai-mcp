// What the tests of `build` with `as` and of the village's warehouse share: a village of members, a builder's skill context,
// what the bot and the board hold after a build, and the states a later test starts from.
import { plotBox } from "../../../src/world/plots.ts";
import { stepSchema } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { TEMPLATES } from "../building/templates.ts";
import type { Plot } from "../land/plots.ts";
import { memoryNote, recall, type Memory, type RecallLimits } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Preferences } from "../persona.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import type { WarehouseNote } from "./places-note.ts";
import { AYLA_DOOR, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

export const BUILDER_TASTES: Preferences = { loves: ["building"], likes: [], dislikes: [], hates: [] };
export const THEO_DOOR: Position = { x: 21, y: 64, z: 0 };
export const STOCK = [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }];
export const AS_WAREHOUSE = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse" });
const LIMITS: RecallLimits = { places: 10, lately: 10, farms: 10, times: 10 };
// A new warehouse takes a design. The tests of who may build one and of what follows keep the small house's blocks by
// marking it as a design; the game's own designs are built in `building/templates-built.test.ts`. The loader would refuse
// this classic house as a design: a test of another build passes `templates: TEMPLATES`.
export const WAREHOUSE_TEMPLATES = new Map([...TEMPLATES, ["medieval-small", { ...TEMPLATES.get("medieval-small")!, warehouse: true }]]);

/** Ayla and Theo, members of one village: each holds the other's home as a village row beside its own. */
export function village(names: readonly string[] = ["Ayla", "Theo"], doors: Readonly<Record<string, Position>> = { Ayla: AYLA_DOOR, Theo: THEO_DOOR }) {
  const world = new World(names);
  const bots = Object.fromEntries(names.map((name) => [name, villager(world, name, { door: doors[name]!, tastes: BUILDER_TASTES })]));
  return { world, bots };
}

/** `of`'s home as a village row of `bot`: in its memory and its store. */
export function holdsHome(bot: Villager, regionId: number, of: string, door: Position): void {
  const row = plotRow(regionId, "home", door, of, { village: true });
  bot.memory.areas.push(row);
  bot.runtime.areas.push(row);
}

/** The pair most tests use, each a member of the other's village. */
export function pair() {
  const { world, bots } = village();
  holdsHome(bots.Ayla!, 50, "Theo", THEO_DOOR);
  holdsHome(bots.Theo!, 50, "Ayla", AYLA_DOOR);
  return { world, ayla: bots.Ayla!, theo: bots.Theo! };
}

/** A builder's skill context over its villager: a house's blocks and a sign carried, a body that writes the sign. */
export function builder(bot: Villager, extra: Partial<SkillContext> = {}) {
  const runtime = bot.runtime;
  runtime.walkOnNavigate = true;
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"], oak_door: ["doors"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: STOCK };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const places: KnownPlace[] = [];
  const homes: HomeRecord[] = [];
  const context = contextFor(runtime, {
    style: "medieval", templates: WAREHOUSE_TEMPLATES, self: bot.name, areas: bot.memory.areas, villageMove: bot.controller, home: () => bot.memory.home, building,
    body: new Body(runtime, () => undefined, INSTANT_TYPING), signLines: async () => ["Stores"],
    remember: (place) => places.push(place), setHome: (home) => homes.push(home), ...extra,
  });
  return { context, building, places, homes };
}

/** Read through a call: an earlier assert of a null note must not narrow the reads after it. */
export const noted = (bot: Villager): WarehouseNote | null => bot.memory.villagePlaces;
export const detail = (result: { readonly status: string; readonly detail?: string }): string => result.detail ?? result.status;
export const warehousePlotsOf = (bot: Villager): ProtectedArea[] => bot.runtime.areas.filter((area) => area.plot?.kind === "warehouse" && area.owner === bot.name);
export const toldTo = (world: World, reader: string, owner = "Ayla") => world.board.cardOf(reader, owner)?.warehouse;
export const buildCalls = (bot: Villager) => bot.runtime.submitted.filter((call) => call.tool === "build_structure").length;

/** The unfinished note and the places note a restart reads back, as the store keeps them. */
export function recalledAfter(bot: Villager, unfinished: UnfinishedHouse | null) {
  const contexts = [{ kind: "unfinished_house", house: unfinished } as Memory, ...[...bot.notes].reverse()].map((memory) => memoryNote(memory).context);
  return recall(contexts, LIMITS);
}

/** Time goes on for `bots`, past the bound of a builder gone for good, the status that notes the absence first. */
export async function dayPasses(world: World, bots: readonly Villager[]): Promise<void> {
  for (const ms of [0, 2 * 1_440 * 60_000, 0]) {
    world.time += ms;
    world.wall += ms;
    for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
  }
}

/** A home begun far off after a house built "as" stopped: it holds the one note slot, the other note kept in it. */
export const laterHome = (previous: UnfinishedHouse): UnfinishedHouse => {
  const { previous: _, ...kept } = previous;
  return { kind: "small medieval house", template: "medieval-small", site: { door: { x: 300, y: 64, z: 0 }, facing: "south" }, part: 1, owner: "Ayla", dimension: "minecraft:overworld", previous: kept };
};

/** Ayla's warehouse stopped mid-build, then a home begun after it: the context whose next steps a test takes. */
export async function warehouseBehindAHome() {
  const { world, ayla } = pair();
  const made = builder(ayla);
  ayla.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, made.context);
  made.building.unfinished = laterHome(made.building.unfinished!);
  world.board.endWarehouseJob("Ayla");
  return { world, ayla, ...made };
}

/** A far-off home of a member's: Ayla's one plot near the land is its own home, so a side has one plot to take. */
export const FAR_DOOR: Position = { x: -300, y: 64, z: 0 };

/**
 * Ayla alone on its land: a village member whose home is in another dimension, which is no land here (`farmLand` and the
 * places of a dimension count only its own plots), so Ayla's home is the one plot a side can name.
 */
export function alone() {
  const { world, bots } = village(["Ayla", "Theo"], { Ayla: AYLA_DOOR, Theo: FAR_DOOR });
  const theos = { ...plotRow(50, "home", FAR_DOOR, "Theo", { village: true }), dimension: "the_nether" };
  bots.Ayla!.memory.areas.push(theos);
  bots.Ayla!.runtime.areas.push(theos);
  return { world, ayla: bots.Ayla! };
}

/** Ayla's home as a plot, the centre its door: what the side of a warehouse is judged from. */
export const homePlot = (door: Position): Plot => ({ regionId: 50, kind: "home", centre: door, landId: 50, ...plotBox("home", door) });
