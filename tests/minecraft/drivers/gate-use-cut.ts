// A walk cancelled on the tick it sends the use of a fence gate, twice.
// Phase 1 (plan 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s5 B1): the server still opens the gate, after the run has
// ended. Run 2 walks away on the same side and must shut it. Witnesses: the walk sent the use (the case occurred), A the server reads the gate open
// after the cancel, B it reads shut after run 2 (also the scenario's blockAt goal), C run 2 succeeds.
// Phase 2 (plan 2026-12-22-level6-leftovers-runtime-w2 Task T3): run 3 is cut the same way and run 4 walks through at once, while the client has
// not read the server's answer. A real server answers within a tick, so the scene makes the answer slow: it holds the client's block updates from
// the cut's write for 20 to 40 server ticks. Run 4 must send no second use (the server would shut the gate under it). Witnesses: D run 4 succeeds,
// E the gate's uses of runs 3 and 4 are two in all (run 3 opens, run 4 closes behind it), F the gate reads shut.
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

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { gate, through, away } = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const client = (context.bot as unknown as { _client: Client })._client;
  const walk = (target: Cell, signal?: AbortSignal) => context.call("navigate", { ...target, range: 0, dig: false, scaffold: false }, { signal });
  const gateOpen = async (): Promise<boolean | undefined> => {
    const output = await context.call("view_blocks", { cells: [gate] });
    return viewBlocksResultSchema.parse(output.result).blocks.cells[0]?.open;
  };
  const reads = (open: boolean | undefined) => (open === undefined ? "no state" : open ? "open" : "shut");
  const answered = () => waitServerTicks(context.bot, STATE_TICKS);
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
  let laterUses = 0;
  let fourth: Awaited<ReturnType<typeof walk>>;
  {
    using _count = watchUses(client, gate, () => { laterUses += 1; });
    const released = answered().then((waited) => ({ waited, held: updates.release() }));
    fourth = await walk(through);
    const { waited, held } = await released;
    if (waited !== "moved") return { status: "failed", detail: `run 4: the server clock stood still while the answer was held; ${fourth.summary}` };
    if (held === 0) return { status: "failed", detail: `run 4 met no held answer: the case did not occur; ${fourth.summary}` };
  }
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
  return { status: "succeeded", detail: `both cuts opened the gate; run 2 ${second.summary}; run 4 ${fourth.summary} with one use; the gate reads shut` };
}
