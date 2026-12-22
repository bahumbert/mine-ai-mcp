// A walk cancelled on the tick it sends the use of a fence gate, twice.
// Phase 1 (plan 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s5 B1): the server still opens the gate, after the run has
// ended. Run 2 walks away on the same side and must shut it. Witnesses: the walk sent the use (the case occurred), A the server reads the gate open
// after the cancel, B it reads shut after run 2 (also the scenario's blockAt goal), C run 2 succeeds.
// Phase 2 (plan 2026-12-22-level6-leftovers-runtime-w2 Task T3): run 3 is cut the same way and run 4 walks through at once, while the client has
// not read the server's answer. A real server answers within a tick, so the scene makes the answer slow: it holds the client's block updates from
// the cut's write for 20 to 40 server ticks. Run 4 must send no second use (the server would shut the gate under it). Witnesses: D run 4 succeeds,
// E the gate's uses of runs 3 and 4 are two in all (run 3 opens, run 4 closes behind it), F the gate reads shut.
// Phase 3 (plan 2026-12-22-level6-e-fixes Task T1, review 2026-12-22-p4-level6-e s2 F1): from beside the gate, `use_gate` opens it, a `use_gate`
// shut is cut on the write of its use, and a second shut is asked at once while the answer is held back as in phase 2. It must send no use of
// its own (the server would open the gate again). Witnesses: G the cut shut sent its use and ended cancelled, H the second shut succeeds,
// I it sent no use, J the gate reads shut.
// Phase 4 (plan 2026-12-22-gate-owed Task T2, review 2026-12-22-p4-level6-e s11 F5): from the same cell, a `use_gate` opening cut on its use, the
// answer held as before. K: a shut asked at once succeeds with one use of its own and the gate reads shut. L: cut again, a walk to `away` through
// the gate succeeds with no use and leaves the gate open. Then a walk back with no use, and a shut from there with one use.
import { z } from "zod";
import { viewBlocksResultSchema } from "@aibengineering/mine-ai-mcp";
import type { ClientCompletion } from "mine-labs/client";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks for the server to send a gate's state change before the scene reads it (the pen scene's answer margin). */
const STATE_TICKS = 20;

const paramsSchemaIn = (arena: ArenaFrame) => z.strictObject({
  gate: arenaCell(arena),
  through: arenaCell(arena),
  away: arenaCell(arena),
  beside: arenaCell(arena),
});

type Cell = { readonly x: number; readonly y: number; readonly z: number };
type Client = { write(name: string, data: unknown): void; emit(event: string, ...args: unknown[]): boolean };

/** Calls `onUse` as soon as the client has written each use of the block at `cell`; disposing gives the client its own write back. */
function watchUses(client: Client, cell: Cell, onUse: () => void): Disposable {
  const write = client.write;
  client.write = function (this: Client, name: string, data: unknown): void {
    write.call(this, name, data);
    const at = (data as { readonly location?: Cell }).location;
    if (name === "block_place" && at !== undefined && at.x === cell.x && at.y === cell.y && at.z === cell.z) onUse();
  };
  return { [Symbol.dispose]: () => { client.write = write; } };
}

/** The client's block updates, held from `start` and delivered in their order at `release` (disposing releases): a slow answer to a use. */
function slowBlockUpdates(client: Client) {
  const emit = client.emit;
  const held: Array<[string, unknown[]]> = [];
  let holding = false;
  client.emit = function (this: Client, event: string, ...args: unknown[]): boolean {
    if (!holding || (event !== "block_change" && event !== "multi_block_change")) return emit.call(this, event, ...args);
    held.push([event, args]);
    return true;
  };
  /** How many updates were still held when this delivered them: zero means the answer was never held back. */
  const release = (): number => {
    holding = false;
    const delivered = held.splice(0);
    for (const [event, args] of delivered) emit.call(client, event, ...args);
    return delivered.length;
  };
  return {
    start: () => { holding = true; },
    release,
    [Symbol.dispose]: () => { release(); client.emit = emit; },
  };
}

const reads = (open: boolean | undefined) => (open === undefined ? "no state" : open ? "open" : "shut");

/** What every phase does with the one gate: walk, read it, wait for the server, and see the client's uses of it. */
function sceneOf(context: ScenarioContext, gate: Cell) {
  return {
    context,
    gate,
    client: (context.bot as unknown as { _client: Client })._client,
    walk: (target: Cell, signal?: AbortSignal) => context.call("navigate", { ...target, range: 0, dig: false, scaffold: false }, { signal }),
    useGate: (open: boolean, signal?: AbortSignal) => context.call("use_gate", { ...gate, open }, { signal }),
    gateOpen: async (): Promise<boolean | undefined> => {
      const output = await context.call("view_blocks", { cells: [gate] });
      return viewBlocksResultSchema.parse(output.result).blocks.cells[0]?.open;
    },
    answered: () => waitServerTicks(context.bot, STATE_TICKS),
  };
}

type Scene = ReturnType<typeof sceneOf>;

/** Runs `act`: what it gave, and the uses of the gate the client sent meanwhile. */
async function runCountingUses<Output>(scene: Scene, act: () => Promise<Output>) {
  let uses = 0;
  using _count = watchUses(scene.client, scene.gate, () => { uses += 1; });
  return { output: await act(), uses };
}

/**
 * Runs `act` while the client has not read the answer to a cut use, released `STATE_TICKS` later: what `act` gave, the uses of the gate sent
 * meanwhile, how the wait ended and how many updates it had held.
 */
async function whileAnswerHeld<Output>(scene: Scene, updates: ReturnType<typeof slowBlockUpdates>, act: () => Promise<Output>) {
  const released = scene.answered().then((waited) => ({ waited, held: updates.release() }));
  const counted = await runCountingUses(scene, act);
  return { ...counted, ...(await released) };
}

/** A `use_gate` cut on the write of its use, the answer held from that write: whether it sent one and ended cancelled, and its summary. */
async function cutUseGate(scene: Scene, updates: ReturnType<typeof slowBlockUpdates>, open: boolean) {
  const cut = new AbortController();
  using _cut = watchUses(scene.client, scene.gate, () => { updates.start(); cut.abort("cut at the use_gate's use"); });
  const { result, summary } = await scene.useGate(open, cut.signal);
  return { summary, cut: cut.signal.aborted && result.status === "cancelled" };
}

/** Phase 3: `use_gate` from beside the gate opens it, a shut is cut on its use, and a second shut is asked at once (witnesses G to J). */
async function cutShutThenShutAgain(scene: Scene, updates: ReturnType<typeof slowBlockUpdates>, beside: Cell): Promise<ClientCompletion> {
  const near = await scene.walk(beside);
  if (near.result.status !== "succeeded") return { status: "failed", detail: `phase 3: the walk beside the gate failed; ${near.summary}` };
  const opened = await scene.useGate(true);
  if (opened.result.status !== "succeeded") return { status: "failed", detail: `phase 3: the gate did not open; ${opened.summary}` };
  const cutShut = await cutUseGate(scene, updates, false);
  if (!cutShut.cut) return { status: "failed", detail: `witness G: expected a use and a cancel; ${cutShut.summary}` };
  const { output: again, uses, waited, held } = await whileAnswerHeld(scene, updates, () => scene.useGate(false));
  if (waited !== "moved") return { status: "failed", detail: `phase 3: the server clock stood still while the answer was held; ${again.summary}` };
  if (held === 0) return { status: "failed", detail: `phase 3 met no held answer: the case did not occur; ${again.summary}` };
  if (again.result.status !== "succeeded") return { status: "failed", detail: `witness H: the second shut expected succeeded after ${uses} uses of its own; ${again.summary}` };
  if (uses !== 0) return { status: "failed", detail: `witness I: the second shut sent ${uses} uses of the gate, expected none; ${again.summary}` };
  if (await scene.answered() !== "moved") return { status: "failed", detail: `phase 3: the server clock stood still before the gate read; ${again.summary}` };
  const openAtEnd = await scene.gateOpen();
  if (openAtEnd !== false) {
    return { status: "failed", detail: `witness J: the gate reads ${reads(openAtEnd)} after the second shut, expected shut; ${again.summary}` };
  }
  return { status: "succeeded", detail: again.summary };
}

type Held = Awaited<ReturnType<typeof whileAnswerHeld<{ readonly result: { readonly status: string }; readonly summary: string }>>>;

/** Judges a phase 4 step: it succeeded with `uses` uses of its own and the gate then reads `open`; the failure, or null. */
async function judgeStep(scene: Scene, step: string, { output, uses }: Pick<Held, "output" | "uses">, expected: { readonly uses: number; readonly open: boolean }): Promise<ClientCompletion | null> {
  const fail = (what: string): ClientCompletion => ({ status: "failed", detail: `${step}: ${what}; ${output.summary}` });
  if (output.result.status !== "succeeded") return fail(`expected succeeded after ${uses} uses of its own`);
  if (uses !== expected.uses) return fail(`used the gate ${uses} times, expected ${expected.uses}`);
  if (await scene.answered() !== "moved") return fail("the server clock stood still before the gate read");
  const open = await scene.gateOpen();
  return open === expected.open ? null : fail(`the gate reads ${reads(open)}, expected ${reads(expected.open)}`);
}

/** Cuts an opening, runs `act` while its answer is held and judges it (`judgeStep`); a run that held no answer is no case. */
async function judgeStepAfterCutOpening(scene: Scene, updates: ReturnType<typeof slowBlockUpdates>, step: string, act: () => Promise<Held["output"]>, expected: { readonly uses: number; readonly open: boolean }) {
  const opening = await cutUseGate(scene, updates, true);
  if (!opening.cut) return { status: "failed", detail: `${step}: expected a use and a cancel of the opening; ${opening.summary}` } satisfies ClientCompletion;
  const after = await whileAnswerHeld(scene, updates, act);
  if (after.waited !== "moved" || after.held === 0) {
    return { status: "failed", detail: `${step}: no answer was held while the server's clock moved (${after.waited}, ${after.held} updates); ${after.output.summary}` } satisfies ClientCompletion;
  }
  return await judgeStep(scene, step, after, expected);
}

/**
 * Phase 4 (plan 2026-12-22-gate-owed Task T2, review 2026-12-22-p4-level6-e s11 F5), from beside the shut gate: a `use_gate` opening cut on its use
 * is known and not owed. A shut asked at once waits for it and shuts the gate (witness K). Cut again, a walk through at once uses no gate and
 * leaves it open (witness L); so does the walk back, and a shut from there sends its one use.
 */
async function cutOpenThenShutOrWalk(scene: Scene, updates: ReturnType<typeof slowBlockUpdates>, beside: Cell, away: Cell): Promise<ClientCompletion> {
  const shutAtOnce = await judgeStepAfterCutOpening(scene, updates, "witness K", () => scene.useGate(false), { uses: 1, open: false });
  if (shutAtOnce !== null) return shutAtOnce;
  const walkThrough = await judgeStepAfterCutOpening(scene, updates, "witness L", () => scene.walk(away), { uses: 0, open: true });
  if (walkThrough !== null) return walkThrough;
  const back = await judgeStep(scene, "phase 4: the walk back", await runCountingUses(scene, () => scene.walk(beside)), { uses: 0, open: true });
  if (back !== null) return back;
  const shut = await runCountingUses(scene, () => scene.useGate(false));
  return (await judgeStep(scene, "phase 4: the shut after the walk back", shut, { uses: 1, open: false })) ?? { status: "succeeded", detail: shut.output.summary };
}

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { gate, through, away, beside } = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const scene = sceneOf(context, gate);
  const { client, walk, gateOpen, answered } = scene;
  /** A walk through the gate, cancelled on the write of its use of it; `onUse` runs first. */
  const cutWalk = async (onUse: () => void = () => {}) => {
    const cut = new AbortController();
    using _cut = watchUses(client, gate, () => { onUse(); cut.abort("cut at the gate's use"); });
    const output = await walk(through, cut.signal);
    return { ...output, used: cut.signal.aborted };
  };

  const first = await cutWalk();
  if (!first.used) return { status: "failed", detail: `run 1 never used the gate ${gate.x},${gate.y},${gate.z}; ${first.summary}` };
  if (first.result.status !== "cancelled") return { status: "failed", detail: `run 1: expected cancelled; ${first.summary}` };
  if (await answered() !== "moved") return { status: "failed", detail: `run 1: the server clock stood still before the gate read; ${first.summary}` };
  // Witness A: the server opened the gate for the use the cancelled walk had sent.
  const openAfterFirst = await gateOpen();
  if (openAfterFirst !== true) {
    return { status: "failed", detail: `witness A: the gate reads ${reads(openAfterFirst)} after run 1, expected open; ${first.summary}` };
  }
  const second = await walk(away);
  if (second.result.status !== "succeeded") return { status: "failed", detail: `witness C: run 2 expected succeeded; ${second.summary}` };
  if (await answered() !== "moved") return { status: "failed", detail: `run 2: the server clock stood still before the gate read; ${second.summary}` };
  // Witness B: the next walk shut the gate the cancelled one had opened.
  const openAfterSecond = await gateOpen();
  if (openAfterSecond !== false) {
    return { status: "failed", detail: `witness B: the gate reads ${reads(openAfterSecond)} after run 2, expected shut; ${second.summary}` };
  }

  using updates = slowBlockUpdates(client);
  const third = await cutWalk(updates.start);
  if (!third.used || third.result.status !== "cancelled") return { status: "failed", detail: `run 3: expected a use and a cancel; ${third.summary}` };
  const { output: fourth, uses: laterUses, waited, held } = await whileAnswerHeld(scene, updates, () => walk(through));
  if (waited !== "moved") return { status: "failed", detail: `run 4: the server clock stood still while the answer was held; ${fourth.summary}` };
  if (held === 0) return { status: "failed", detail: `run 4 met no held answer: the case did not occur; ${fourth.summary}` };
  // Witness D: the walk through the gate whose use was still unanswered crossed it.
  if (fourth.result.status !== "succeeded") {
    return { status: "failed", detail: `witness D: run 4 expected succeeded after ${laterUses} uses of its own; ${fourth.summary}` };
  }
  // Witness E: one use opened the gate (run 3's) and run 4 sent the one that shut it behind.
  if (laterUses !== 1) return { status: "failed", detail: `witness E: run 4 used the gate ${laterUses} times, expected 1 (its close); ${fourth.summary}` };
  if (await answered() !== "moved") return { status: "failed", detail: `run 4: the server clock stood still before the gate read; ${fourth.summary}` };
  const openAfterFourth = await gateOpen();
  if (openAfterFourth !== false) {
    return { status: "failed", detail: `witness F: the gate reads ${reads(openAfterFourth)} after run 4, expected shut; ${fourth.summary}` };
  }

  const phaseThree = await cutShutThenShutAgain(scene, updates, beside);
  if (phaseThree.status !== "succeeded") return phaseThree;
  const phaseFour = await cutOpenThenShutOrWalk(scene, updates, beside, away);
  if (phaseFour.status !== "succeeded") return phaseFour;
  return { status: "succeeded", detail: `both cuts opened the gate; run 2 ${second.summary}; run 4 ${fourth.summary} with one use; a cut shut, then ${phaseThree.detail} with no use; cut openings, then ${phaseFour.detail}; the gate reads shut` };
}
