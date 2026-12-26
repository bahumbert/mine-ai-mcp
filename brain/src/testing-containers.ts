// What the runtime answers a `use_container` call with, for the fake runtime and for tests that script how a withdrawal ends.
import type { ForegroundTool } from "./runtime-client.ts";

/** One item of a transfer: what was asked, and what the chest itself was seen to lose or gain. */
interface Moved {
  readonly item: string;
  readonly requested: number;
  readonly transferred: number;
}

/** `container.transfers` of a finished deposit or withdrawal, a partial one included (`settleTransfers`, src/actions/use-container/use-container.ts); a cut one, or one that found no way, answers none. */
export function transfersOf(moved: readonly Moved[]): Readonly<Record<string, unknown>> {
  return { container: { transfers: moved.map((m) => ({ ...m, status: m.transferred === m.requested ? "succeeded" : m.transferred > 0 ? "partial" : "failed" })) } };
}

/** What a `use_container` that succeeded answers: every item asked for moved (else the runtime says partial), and an inspect moves none. Undefined for another tool. */
export function containerSuccess(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  if (tool !== "use_container") return undefined;
  if (input.operation === "inspect") return { container: { operation: "inspect" } };
  return transfersOf((input.items as { item_name: string; count: number }[]).map(({ item_name: item, count }) => ({ item, requested: count, transferred: count })));
}