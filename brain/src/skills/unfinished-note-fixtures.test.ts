// Helpers of the unfinished-note tests and of build-house-plot: a walking fake with a small house's materials, one brain run, aborts at a build, the shared first-and-second scene.
import assert from "node:assert/strict";
import { AgentMemory } from "../agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, testPersona } from "../testing.ts";
import { contextFor, refusedBuild } from "./skill-fixtures.test.ts";

/** The bot at the origin with a small house's materials. */
export function builder(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "wooden_shovel", count: 1 }] };
  return runtime;
}

/** One brain run: its memory and its skills share one body, and the unfinished note is saved through the memory. */
export function brain(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): { readonly memory: AgentMemory; readonly context: SkillContext } {
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, body);
  const context = contextFor(runtime, { body, style: "medieval", self: "Ayla", building: memory.building, saveUnfinished: () => memory.memorizeUnfinishedHouse(), ...extra });
  return { memory, context };
}

/** What the next brain remembers of the unfinished house: recalled from the notes the runtime kept. */
export async function recalledUnfinished(runtime: FakeRuntime): Promise<UnfinishedHouse | null> {
  const { memory } = brain(runtime);
  await memory.recallMemory();
  return memory.building.unfinished;
}

/** The bot's inventory refilled with a small house's materials. */
export function refill(runtime: FakeRuntime): void {
  runtime.snapshot = { ...runtime.snapshot, inventory: builder().snapshot.inventory };
}

/** Aborts the build at its `count`-th `build_structure` submit: the house stays noted where it stopped. */
export function abortAtBuild(runtime: FakeRuntime, controller: AbortController, count: number): void {
  const submit = runtime.submit.bind(runtime);
  let calls = 0;
  runtime.submit = (tool, input) => {
    if (tool === "build_structure" && (calls += 1) === count) controller.abort();
    return submit(tool, input);
  };
}

/** The first house's door (the bot builds standing at the origin); the bump on its site: the one cell leveling has to dig. */
export const DOOR = { x: 0, y: 64, z: 2 };
export const BUILD = { skill: "build", structure: "house", size: "small" } as const;
export const BUMP = "-4,64,0";
/** Where the second house (Tom's) goes: its door at x 40, and the cell a refusal names, one inside its box. */
export const TOM = { ...BUILD, x: 40, y: 64, z: 2 } as const;
export const TOM_REFUSED = { x: 41, y: 64, z: 1, detail: "refused", cause: "policy" } as const;

export const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);

/** An unfinished house noted before a build, its door at `x`, `DOOR.z`, owned by Ayla. */
export const noted = (x: number, size = "small"): UnfinishedHouse => ({ kind: `${size} medieval house`, site: { door: { ...DOOR, x }, facing: "north" }, owner: "Ayla", dimension: "overworld", part: 1 });

/** The same context with a signal no earlier abort reached, and the given overrides. */
export const fresh = (context: SkillContext, extra: Partial<SkillContext> = {}): SkillContext => ({ ...context, signal: new AbortController().signal, ...extra });

/**
 * The first house stopped with parts standing and noted, then Tom's house refused at its first part, so it is noted over
 * the first: the slot holds Tom's house, and its `previous` is the first house's note.
 */
export async function firstThenRefusedSecond(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext; readonly first: UnfinishedHouse; readonly second: UnfinishedHouse }> {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  const first = structuredClone(context.building!.unfinished!);
  refill(runtime);
  runtime.failNext.build_structure = refusedBuild([TOM_REFUSED]);
  assert.notEqual((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
  const second = structuredClone(context.building!.unfinished!);
  assert.equal(second.site.door.x, TOM.x);
  assert.deepEqual(second.previous, first);
  refill(runtime);
  return { runtime, context, first, second };
}
