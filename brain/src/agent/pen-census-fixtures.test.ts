// The pen read's fake runtime and fixtures, shared by the census tests and the caring call-site tests (plan 2026-12-14-animal-farm-herd e3).
import { VIEW_ANIMALS_REACH } from "#src/actions/view-animals/contract.js";
import { planPen } from "../building/pen.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import { areaKey, type AnimalsRead, type Position } from "../runtime-client.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import type { PenGateWatch } from "./pen-gate-watch.ts";

/** The use of `use_gate` shuts the cell it is sent to. */
export function shutOnUse(runtime: PenReadRuntime): PenReadRuntime {
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
  return runtime;
}

/** The watch at a step's end with the bot at `position` (in `dimension`, the overworld by default): its answer and the lines it logged. */
export async function shutAt(runtime: PenReadRuntime, watch: PenGateWatch, pens: readonly KnownPen[], position: Position, options: { dimension?: string; signal?: AbortSignal } = {}) {
  runtime.snapshot = { ...runtime.snapshot, position, dimension: options.dimension ?? "minecraft:overworld" };
  const after = await runtime.status();
  const lines: string[] = [];
  const context = contextFor(runtime, { signal: options.signal ?? new AbortController().signal });
  const result = await watch.shut(context, pens, after, (line) => { lines.push(line); });
  return { result, lines };
}

/**
 * A fake runtime whose animals are the test's (`animalsRead.groups`), every call counted; `failAnimals` makes the read fail.
 * `loaded` follows the tool's own rule (`boxIsLoaded`, `src/actions/view-animals/view-animals.ts:46-52`): false when the
 * farthest corner of the box plus margin lies over 32 from the snapshot's position, in 3D (chunks are always loaded here).
 * STOPGAP: `view_animals` has no contract check yet (`tests/minecraft/contract/` has none), so its answer is built here from
 * the tool's source until one measures it on the real server (`code-changes.md`; plan 2026-12-14-animal-farm-herd e3 review F3).
 * The groups' `inside` counts follow the tool's rule: the box grown by half a block on x and z (a fence's centre line, both
 * ends inclusive; `insideFenceLine`, `src/actions/view-animals/view-animals.ts`). The fake takes the counts as given, so a test sets them.
 */
export class PenReadRuntime extends FakeRuntime {
  animalsRead: AnimalsRead = { loaded: true, groups: [] };
  /** The animals of one box, by the `x y z` of its minimum corner: a test with two pens gives each its own; a box not listed gets `animalsRead`. */
  animalsAt = new Map<string, AnimalsRead>();
  animalCalls: { readonly min: Position; readonly max: Position; readonly margin: number }[] = [];
  failAnimals: string | null = null;

  async viewAnimals(min: Position, max: Position, margin: number): Promise<AnimalsRead> {
    this.animalCalls.push({ min, max, margin });
    if (this.failAnimals !== null) throw new Error(this.failAnimals);
    const read = this.animalsAt.get(`${min.x} ${min.y} ${min.z}`) ?? this.animalsRead;
    const feet = this.snapshot.position;
    const farthest = (axis: "x" | "y" | "z") => Math.max(Math.abs(min[axis] - margin - feet[axis]), Math.abs(max[axis] + margin + 1 - feet[axis]));
    const reach = farthest("x") ** 2 + farthest("y") ** 2 + farthest("z") ** 2;
    return { ...read, loaded: read.loaded && reach <= VIEW_ANIMALS_REACH ** 2 };
  }
}

export const PEN_GATE: Position = { x: 0, y: 64, z: -1 };
export const PEN_PLAN = planPen(PEN_GATE, "north", 3, 1);
export const FENCED: KnownPen = { state: "ready", box: PEN_PLAN.box, gate: PEN_GATE, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 7 };

/** A runtime whose pen ring is fences, the gate shut (open with `open`): the fake's blocks and open states, as `blocksIn` and `cellsAt` read them. */
export function fencedRuntime(open = false): PenReadRuntime {
  const runtime = new PenReadRuntime();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of PEN_PLAN.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of PEN_PLAN.gates) {
    runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate");
    runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), open);
  }
  return runtime;
}

/** A second size-3 pen, 10 blocks east of the first, for the tests of several pens: its ring stands once `withSecondRing` ran. */
export const SECOND_GATE: Position = { x: 10, y: 64, z: -1 };
export const SECOND_PLAN = planPen(SECOND_GATE, "north", 3, 1);
export const SECOND_PEN: KnownPen = { ...FENCED, box: SECOND_PLAN.box, gate: SECOND_GATE, regionId: 8, madeAt: "t1" };

/** Puts the second pen's ring and gate into the runtime's world, as `fencedRuntime` does for the first. */
export function withSecondRing(runtime: PenReadRuntime): PenReadRuntime {
  for (const cell of SECOND_PLAN.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of SECOND_PLAN.gates) {
    runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate");
    runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false);
  }
  return runtime;
}

/** A runtime with two fenced pens, the nearer holding `near` cows and the other `far` cows, kept in the memory with the farther one first (so the list order is not the distance order). */
export async function twoPens(near: number, far: number) {
  const runtime = withSecondRing(fencedRuntime());
  runtime.animalsAt.set(`${PEN_PLAN.inside.min.x} ${PEN_PLAN.inside.min.y} ${PEN_PLAN.inside.min.z}`, cowsRead(near));
  runtime.animalsAt.set(`${SECOND_PLAN.inside.min.x} ${SECOND_PLAN.inside.min.y} ${SECOND_PLAN.inside.min.z}`, cowsRead(far));
  const made = penMemory(runtime);
  if (!await made.memory.savePen(SECOND_PEN) || !await made.memory.savePen(FENCED)) throw new Error("the two pens were not saved");
  return { runtime, ...made };
}

/** Adult cows and young ones inside the pen, as `view_animals` reports them. */
export function cowsRead(adults: number, young = 0): AnimalsRead {
  const groups: AnimalsRead["groups"][number][] = [];
  if (adults > 0) groups.push({ name: "cow", age: "adult", inside: adults, near: 0 });
  if (young > 0) groups.push({ name: "cow", age: "young", inside: young, near: 0 });
  return { loaded: true, groups };
}

/** The census without its wall-clock stamps, which differ between two reads of the same state. */
export function shape(census: PenCensus | undefined): Omit<PenCensus, "seenAt" | "changedAt"> | undefined {
  if (census === undefined) return undefined;
  return { animals: census.animals, gateOpen: census.gateOpen, gateMissing: census.gateMissing, gone: census.gone };
}

export function penMemory(runtime: PenReadRuntime): { memory: AgentMemory; logs: string[]; body: Body } {
  const logs: string[] = [];
  const log = (line: string): void => { logs.push(line); };
  const body = new Body(runtime, log, INSTANT_TYPING);
  return { memory: new AgentMemory({ runtime, log, persona: testPersona() }, body), logs, body };
}

/**
 * Holds the body's queue: a running action (a collect that lasts 100 000 waits) takes the body until the returned `release`
 * stops it, so a note saved now waits behind it. Resolves once the action is on the runtime (an awaited state).
 */
export async function holdQueue(runtime: PenReadRuntime, body: Body): Promise<() => Promise<void>> {
  runtime.durations.collect_block = 100_000;
  const controller = new AbortController();
  const held = body.act("collect_block", { block_name: "oak_log", count: 10 }, "hold the body's queue", { signal: controller.signal });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  return async () => {
    controller.abort();
    await held;
  };
}

/** Starts `work` and returns a getter of its answer: undefined until it answers, so a test waits for the answer by state. */
export function started<T>(work: Promise<T>): () => T | undefined {
  let value: T | undefined;
  void work.then((answer) => { value = answer; });
  return () => value;
}

/** The runtime's snapshot with the bot standing at (x, z) on the pen's level; the fake's `view_animals` reach reads it. */
export function standAt(runtime: PenReadRuntime, x: number, z: number, dimension = "minecraft:overworld") {
  runtime.snapshot = { ...runtime.snapshot, dimension, position: { x, y: 64, z } };
  return runtime.snapshot;
}
