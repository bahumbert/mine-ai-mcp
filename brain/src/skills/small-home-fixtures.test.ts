// Fixtures of the small-home build tests: a bot on flat dirt with a given bag, its brain wired as the step runner wires it, and homes standing or left half built.
import assert from "node:assert/strict";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { ownHousesOf } from "./set-home.ts";
import { refusedBuild } from "./skill-fixtures.test.ts";
import { brain, detailOf } from "./unfinished-note-fixtures.test.ts";

export const STEP = { skill: "build", structure: "house", template: "small-home-europe", own: true } as const;
/** The step that names the door, as a resume or a distant order does. */
export const AT_DOOR = { ...STEP, x: 0, y: 64, z: 2 } as const;
/** A normal house of the bot's own, asked where it stands. */
export const NORMAL = { skill: "build", structure: "house", template: "medieval-small", own: true } as const;
/** The small home a refused own house ends with. */
export const OFFER = /; or now, a small home from the blocks you carry: (\{[^}]*\})$/u;
/** The bot stands at the origin, so its starter's door is two blocks south, on the ground cell below it. */
export const DOOR: Position = { x: 0, y: 64, z: 2 };
export const GROUND_UNDER_DOOR = "0,63,2";

/** A standing bot with the given inventory on flat dirt, grass under the door of the home it will build. */
export function site(inventory: readonly { readonly name: string; readonly count: number; readonly families?: readonly string[] }[], ground = "grass_block"): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: inventory.map((stack) => ({ ...stack, ...(stack.families !== undefined && { families: [...stack.families] }) })) };
  runtime.world.set(GROUND_UNDER_DOOR, ground);
  runtime.blockTags = { air: ["air"], oak_planks: ["planks"], oak_log: ["logs"], oak_door: ["doors", "mob_interactable_doors"], birch_door: ["doors", "mob_interactable_doors"], oak_sign: ["standing_signs"] };
  runtime.itemFamilies = { station: ["crafting_table", "furnace"], storage: ["chest", "barrel"], sign: ["oak_sign"] };
  // The fake's default kind is a full cube: a tool is no block at all, and a sign no full one.
  runtime.notBlocks = new Set(["wooden_shovel"]);
  runtime.blockKindOverrides = { oak_sign: { fullCube: false } };
  return runtime;
}

/** One brain run over `runtime`, its home and known houses wired to the memory as the step runner wires them. */
export function agent(runtime: FakeRuntime, extra: Partial<SkillContext> = {}) {
  const { memory, context } = brain(runtime, extra);
  const wired: SkillContext = {
    ...context, remember: (place) => memory.learnPlace(place), setHome: (home) => memory.setHome(home), home: () => memory.home,
    ownHouses: () => ownHousesOf(memory.places, memory.home), ownHouse: () => memory.houseToImprove(), places: () => memory.places,
  };
  return { memory, context: wired };
}

/** Fails the `nth` part call (a call with a block of the house) with a refused cell, so the build stops with its earlier parts standing. */
export function refusePart(runtime: FakeRuntime, nth: number): void {
  const submit = runtime.submit.bind(runtime);
  let parts = 0;
  runtime.submit = (tool, input) => {
    const blocks = (input.blocks ?? []) as { block_name: string }[];
    if (tool === "build_structure" && blocks.some((cell) => cell.block_name !== "air") && (parts += 1) === nth) {
      runtime.failNext.build_structure = refusedBuild([{ x: 0, y: 66, z: 3, detail: "refused" }]);
    }
    return submit(tool, input);
  };
}

/** A bot whose small home stands at {@link DOOR}, carrying dirt again. */
export async function builtHome(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext }> {
  const runtime = site([{ name: "dirt", count: 25 }]);
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "done");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count: 25 }] };
  return { runtime, context };
}

/** A home left with walls standing after a refused part. */
export async function partlyBuilt(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext }> {
  const runtime = site([{ name: "dirt", count: 25 }]);
  refusePart(runtime, 3);
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "failed");
  return { runtime, context };
}

/** The result's detail, which must be a failure's. */
export const failed = (result: SkillResult) => {
  assert.equal(result.status, "failed", JSON.stringify(result));
  return detailOf(result);
};
