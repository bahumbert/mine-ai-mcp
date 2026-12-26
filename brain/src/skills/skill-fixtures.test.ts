// Helpers shared by the skill tests of this folder: the skill context, recipes and call descriptions.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { collectBlockResultSchema, parseCollectBlockRequest } from "#src/actions/collect-block/contract.ts";
import { settle } from "#src/actions/collect-block/collect-block.ts";
import type { MineResult } from "#src/navigation/processes/mining/mine-process.ts";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { harvestToolsOf } from "#src/world/block-kind.ts";
import { stepSchema } from "../actions.ts";
import { Body } from "../body.ts";
import { buildStepIn } from "../carried-now-note.ts";
import type { NameFacts } from "../gathering/mob-source.ts";
import { planTemplate } from "../building/plan.ts";
import { TEMPLATES, templateFor, templateOfHouse, type Template } from "../building/templates.ts";
import type { KnownPlace } from "../mind.ts";
import { type SkillContext } from "../skills.ts";
import { neededItems } from "../inventory-room.ts";
import { BodyDown, type BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { UNKNOWN_BOX_KIND } from "../testing-block-facts.ts";

/**
 * A word's facts as the runtime answers them on 1.21.4: copied from the answers measured by
 * `src/actions/view-block-drops/view-block-drops.test.ts` ("names classifies a word by every registry" and "names gives
 * the closest names measured on 1.21.4"). The words that test does not ask (apple, blaze_rod, white_wool, unicorn,
 * arrow) copy the same read of the 1.21.4 registry, run once on 2026-12-07; alpine_grove is its test's added biome.
 */
export const facts = (name: string, kinds: Partial<NameFacts> = {}): NameFacts =>
  ({ name, block: false, item: false, mob: false, creature: false, biome: false, biomeDimension: null, biomeCategory: null, closest: [], ...kinds });

/** A walking fake at the origin that knows these words. */
export function knowing(words: readonly NameFacts[], runtime = new FakeRuntime()): FakeRuntime {
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.names = Object.fromEntries(words.map((word) => [word.name, word]));
  return runtime;
}

/** A fake whose snapshot lists these mobs once the bot stands at or past `fromX` (what loads as she walks on). */
export class MobsLoadAt extends FakeRuntime {
  constructor(private readonly fromX: number, private readonly mobs: BotSnapshot["mobs"]) { super(); }

  override async status(): Promise<BotSnapshot> {
    return { ...this.snapshot, mobs: this.snapshot.position.x >= this.fromX ? this.mobs : [] };
  }
}

export function contextFor(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, ...extra };
}

/** The start of a build's answer at a pen that stands whole (pen.ts `mendPen`): the pen by its words, at its gate. */
export const penWhole = (gate = "x=0 y=64 z=-1", pen = "your pen"): string => `pen whole: ${pen} stands at gate ${gate}`;
/** The part a bare pen build's done answer at a standing pen gets (`mendPen`, NO_OTHER_PEN): the way to build a kind's pen. */
export const NO_OTHER_PEN = '; no other pen was built: a pen for one kind is pen do:"build" with a "size" and "animal":"<id>"';

/** A fetch whose first collect can miss, then travel to a known dry place with changed equipment. */
export function caveFetchRuntime(farther: boolean): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } };
  if (farther) {
    runtime.seen = { oak_log: { dimension: "overworld", x: 300, z: 8 } };
    runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.", effect: () => {
      runtime.snapshot = { ...runtime.snapshot, armour: { worn: [{ slot: "torso", item: "iron_chestplate" }], carried: [] },
        combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.96 } };
    } };
  }
  return runtime;
}

export function builds(runtime: FakeRuntime) {
  return runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string; facing?: string }[]; remove_wrong_blocks: boolean });
}

/** The step a refusal or a stop tells the model to repeat, as the model would send it. */
export const repeatedStep = (detail: string) => stepSchema.parse(JSON.parse(buildStepIn(detail) ?? `"no step in: ${detail}"`));

/** A flat world (dirt up to y 63), the bot and Tom at 0.5 64 0.5 with a shovel: every 33 x 33 zone around Tom is level until a test adds a block. */
export function levelingWorld(inventory: readonly { name: string; count: number }[] = [{ name: "wooden_shovel", count: 1 }]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory, players: [{ username: "Tom", position: { x: 0.5, y: 64, z: 0.5 } }] };
  return runtime;
}

/** The fake's `build_structure` leaves its world as it was: every cell sent so far is set in it, in order, as the game would; `refused` cells keep their block. */
export function applyBuilds(runtime: FakeRuntime, refused: ReadonlySet<string> = new Set()): void {
  for (const cell of builds(runtime).flatMap((call) => call.blocks)) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (!refused.has(key)) runtime.world.set(key, cell.block_name);
  }
}

/** Enough of Minecraft's recipes for a small medieval house. */
export const HOUSE_RECIPES = {
  oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
  spruce_planks: { makes: 4, needs: [{ item: "spruce_log", count: 1 }] },
  spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] },
  spruce_slab: { makes: 6, needs: [{ item: "spruce_planks", count: 3 }] },
  stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] },
  crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] },
  wooden_pickaxe: { makes: 1, needs: [{ item: "oak_planks", count: 3 }, { item: "stick", count: 2 }] },
  oak_fence: { makes: 3, needs: [{ item: "oak_planks", count: 4 }, { item: "stick", count: 2 }] },
  oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] },
};

export function describeCall(call: { readonly tool: string; readonly input: Readonly<Record<string, unknown>> }): string {
  if (call.tool === "collect_block") return `collect ${String(call.input.block_name)}`;
  if (call.tool === "craft_item") {
    const items = (call.input.items as { item_name: string }[]).map((item) => item.item_name).join("+");
    return `craft ${items}${call.input.temporary_workstation === true ? " at table" : ""}`;
  }
  return call.tool;
}

/** House recipes plus what glass windows take: a furnace, and panes from glass. */
export const GLASS_RECIPES = {
  ...HOUSE_RECIPES,
  furnace: { makes: 1, needs: [{ item: "cobblestone", count: 8 }] },
  glass_pane: { makes: 16, needs: [{ item: "glass", count: 6 }] },
};

/** A failed `build_structure` whose audit names these cells as refused (the runtime's structured `left` groups). */
export function refusedBuild(cells: readonly { x: number; y: number; z: number; detail: string; cause?: string }[]): { readonly error: string; readonly result: Record<string, unknown> } {
  return {
    error: `[BUILD_INCOMPLETE] ${cells.length} cell still wrong: ${cells.length} were refused.`,
    result: {
      status: "failed",
      error: "refused",
      structure: { placed: 0, dug: 0, wrong: cells.length, left: [{ reason: "refused", count: cells.length, named: cells.map((cell) => ({ cause: "policy", ...cell })) }], missing: [] },
    },
  };
}

export const needsOnlyTools = (snapshot: BotSnapshot) => neededItems(snapshot, {});

/** The small medieval template: every shipped template declares its claim sign cell (`templates.ts`), so its plans carry a sign spot. */
export const SIGNED_MEDIEVAL: Template = templateFor("medieval-small")!;

/** The shipped registry: kept under this name for the tests that pass it as the skill's templates. */
export const SIGNED_TEMPLATES: ReadonlyMap<string, Template> = TEMPLATES;

/** The record of an unfinished small medieval house before its stage and part change. */
export const MEDIEVAL_SMALL_RECORD = { kind: "small medieval house", template: "medieval-small", family: "europe", stage: 0, stages: 4, stageName: "floor" };

/** Who the house is for and where: the identity a build for the requester Steve records (the claim sign reads it). */
export const STEVE_IN_OVERWORLD = { owner: "steve", dimension: "minecraft:overworld" };

export const owedToAyla = [{ item: "crafting_table", count: 1, partner: "Ayla", tradeId: "t1" }];

export const owing = (item: string, count: number, partner = "Ayla", tradeId = "t1") => ({ item, count, partner, tradeId });

export const count = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);

export const bodyDownError = () => new BodyDown({ at: new Date(Date.now() + 30_000).toISOString(), attempt: 2, of: 6 }, new Error("[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent"));

/**
 * A temporary house stands in the fake's world, as the build left it: every planned block, its temporary parts in their
 * temporary blocks. A swap sends the cells whose world block is not the target and not air (spec D3), so a house with no
 * blocks in the world has nothing to swap; a part sent with a block neither standing nor carried fails the build call, as in
 * the game. A house no template of the registry knows any more stands nothing.
 */
export function standsAsTemporary(runtime: FakeRuntime, house: NonNullable<KnownPlace["house"]>): void {
  const template = templateOfHouse(house);
  if (template === undefined) return;
  const plan = planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes ?? {}, house.plainRoles ?? []);
  for (const cell of plan.cells) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
}

/** A box read from more than 160 blocks away answers as the runtime does for chunks not loaded: every cell "unloaded", its kind unknown (`view-blocks.ts`). */
export function unloadedWhenFar(runtime: FakeRuntime): void {
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    const area = await read(min, max);
    if (Math.abs(runtime.snapshot.position.x - min.x) <= 160) return area;
    return { blocks: new Map([...area.blocks.keys()].map((cell) => [cell, "unloaded"])), kinds: { unloaded: UNKNOWN_BOX_KIND } };
  };
}

/** Puts the bot 400 blocks from the house, with `inventory`. */
export function farAway(runtime: FakeRuntime, inventory = runtime.snapshot.inventory): void {
  runtime.snapshot = { ...runtime.snapshot, position: { x: 400.5, y: 64, z: 0.5 }, inventory };
}

/** An own area of the house `label` around `door`, as the runtime keeps it across a restart. */
export function ownAreaAround(runtime: FakeRuntime, regionId: number, label: string, door: { x: number; y: number; z: number }): void {
  runtime.areas.push({ regionId, owner: "self", label, min: { x: door.x - 3, y: door.y - 1, z: door.z - 3 }, max: { x: door.x + 3, y: door.y + 8, z: door.z + 3 } });
}

/**
 * A failed `collect_block` as the runtime's own `settle` states it: the failure text and the receipt, never hand-typed
 * (R5a review N1). `tool` says whether the refusal names a boundary no carried tool can harvest, the one fact the
 * receipt's `sealed.toolRefused` carries for the brain (plan 2026-12-06-p4-level4-review-fixes-a2 R5b).
 */
export const COLLECT_REFUSAL_SHAPES = {
  /** D2: routing searches made no progress. */
  "routing refusal": { tool: true },
  /** D1: every loaded target is walled in by a block a carried tool could harvest. */
  "all sealed, tool": { tool: true },
  /** D1 with no tool class (protected or unbreakable only): the text carries no tool clause. */
  "all sealed, no tool": { tool: false },
  /** The mixed rejection summary, one boundary a tool could harvest. */
  "mixed rejection, tool": { tool: true },
  /** The mixed rejection summary with no tool boundary. */
  "mixed rejection, no tool": { tool: false },
} as const;
export type CollectRefusalShape = keyof typeof COLLECT_REFUSAL_SHAPES;

export function collectRefusal(shape: CollectRefusalShape, block = "gravel"): { readonly error: string; readonly result: Record<string, unknown> } {
  const { bot } = createFakeBot();
  const tools = harvestToolsOf(bot, "stone");
  const stone = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools, faceCount: 6 }], toolClass: "pickaxe" as const, tools };
  const bedrock = { blocks: [{ name: "bedrock", cause: "protected", toolClass: null, tools: [], faceCount: 6 }], toolClass: null, tools: [] };
  const sealed = COLLECT_REFUSAL_SHAPES[shape].tool ? stone : bedrock;
  const mined: MineResult = shape === "routing refusal" ? { status: "unreachable", broken: [], reason: null, sealed: [stone], routingRefusal: { unproductiveSearches: 4, limit: 4, walked: 0 } }
    : shape.startsWith("all sealed") ? { status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [sealed] }
      : { status: "unreachable", broken: [], attempted: true, sealed: [sealed], reason: `1 loaded matching block(s) cannot be mined: walled in by ${sealed.blocks[0]!.name}` };
  const result = collectBlockResultSchema.parse(settle(bot, parseCollectBlockRequest({ block_name: block }), {}, new Set([block]), new Vec3(0, 64, 0), mined));
  assert.equal(result.status, "failed", shape);
  return { error: result.error ?? "", result };
}
