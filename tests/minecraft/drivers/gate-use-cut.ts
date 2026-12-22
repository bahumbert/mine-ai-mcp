// A walk cancelled on the tick it sends the use of a fence gate (plan 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s5 B1):
// the server still opens the gate, after the run has ended. Run 2 walks away on the same side and must shut it. Witnesses: the walk sent the use
// (the case occurred), A the server reads the gate open after the cancel, B it reads shut after run 2 (also the scenario's blockAt goal), C run 2
// succeeds.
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
type Writer = { write(name: string, data: unknown): void };

/** Aborts `cut` as soon as the client has written a use of the block at `cell`; disposing gives the client its own write back. */
function cutAtUse(client: Writer, cell: Cell, cut: AbortController): Disposable {
  const write = client.write;
  client.write = function (this: Writer, name: string, data: unknown): void {
    write.call(this, name, data);
    const at = (data as { readonly location?: Cell }).location;
    if (name === "block_place" && at !== undefined && at.x === cell.x && at.y === cell.y && at.z === cell.z) cut.abort("cut at the gate's use");
  };
  return { [Symbol.dispose]: () => { client.write = write; } };
}

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { gate, through, away } = paramsSchemaIn(context.arena).parse(context.scenario.params);
  const walk = (target: Cell, signal?: AbortSignal) => context.call("navigate", { ...target, range: 0, dig: false, scaffold: false }, { signal });
  const gateOpen = async (): Promise<boolean | undefined> => {
    const output = await context.call("view_blocks", { cells: [gate] });
    return viewBlocksResultSchema.parse(output.result).blocks.cells[0]?.open;
  };
  const reads = (open: boolean | undefined) => (open === undefined ? "no state" : open ? "open" : "shut");

  const cut = new AbortController();
  let first: Awaited<ReturnType<typeof walk>>;
  {
    using _cut = cutAtUse((context.bot as unknown as { _client: Writer })._client, gate, cut);
    first = await walk(through, cut.signal);
  }
  if (!cut.signal.aborted) return { status: "failed", detail: `run 1 never used the gate ${gate.x},${gate.y},${gate.z}; ${first.summary}` };
  if (first.result.status !== "cancelled") return { status: "failed", detail: `run 1: expected cancelled; ${first.summary}` };
  if (await waitServerTicks(context.bot, STATE_TICKS) !== "moved") {
    return { status: "failed", detail: `run 1: the server clock stood still before the gate read; ${first.summary}` };
  }
  // Witness A: the server opened the gate for the use the cancelled walk had sent.
  const openAfterFirst = await gateOpen();
  if (openAfterFirst !== true) {
    return { status: "failed", detail: `witness A: the gate reads ${reads(openAfterFirst)} after run 1, expected open; ${first.summary}` };
  }
  const second = await walk(away);
  if (second.result.status !== "succeeded") return { status: "failed", detail: `witness C: run 2 expected succeeded; ${second.summary}` };
  if (await waitServerTicks(context.bot, STATE_TICKS) !== "moved") {
    return { status: "failed", detail: `run 2: the server clock stood still before the gate read; ${second.summary}` };
  }
  // Witness B: the next walk shut the gate the cancelled one had opened.
  const openAfterSecond = await gateOpen();
  if (openAfterSecond !== false) {
    return { status: "failed", detail: `witness B: the gate reads ${reads(openAfterSecond)} after run 2, expected shut; ${second.summary}` };
  }
  return { status: "succeeded", detail: `run 1 was cut at the gate's use and the gate opened; run 2 ${second.summary}; the gate reads shut` };
}
