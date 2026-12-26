// What the runtime answers a `use_container` call with, for the fake runtime and for tests that script how a withdrawal ends.
import { useContainerOutcomes, type ContainerTransferResult } from "../../src/actions/use-container/contract.ts";
import type { ForegroundTool } from "./runtime-client.ts";
import type { FakeRuntime } from "./testing.ts";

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

/** A transfer that did not move everything, as `settleTransfers` (src/actions/use-container/use-container.ts:216) reports a chest that took only a part. */
function shortTransfer({ item, requested, transferred }: Moved): ContainerTransferResult {
  const status = transferred > 0 ? "partial" : "failed";
  return { status, item, requested, transferred, error: useContainerOutcomes.transferIncomplete("deposit", transferred, requested) } as ContainerTransferResult;
}

/**
 * Every deposit into a chest from now on takes `took` of each item, fewer than asked, and settles as the runtime does for a
 * part (`transferResult`, src/actions/use-container/use-container.ts:317-321): `partial` with its transfers, and the text of
 * `useContainerOutcomes.batchIncomplete` (src/actions/use-container/contract.ts:266). It is the next settle of the deposit
 * (`failNext`, set when it is submitted); what the chest took leaves the bag then, as the effect of the answer.
 */
export function partialDeposits(runtime: FakeRuntime, took: number): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === "deposit") {
      const transfers = (input.items as { item_name: string; count: number }[]).map(({ item_name: item, count }) => shortTransfer({ item, requested: count, transferred: Math.min(count, took) }));
      runtime.failNext.use_container = { error: useContainerOutcomes.batchIncomplete(transfers), status: "partial", result: { container: { transfers } }, effect: () => { for (const { item, transferred } of transfers) runtime.addItem(item, -transferred); } };
    }
    return submit(tool, input);
  };
}

/** What a `use_container` that succeeded answers: every item asked for moved (else the runtime says partial), and an inspect moves none. Undefined for another tool. */
export function containerSuccess(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  if (tool !== "use_container") return undefined;
  if (input.operation === "inspect") return { container: { operation: "inspect" } };
  return transfersOf((input.items as { item_name: string; count: number }[]).map(({ item_name: item, count }) => ({ item, requested: count, transferred: count })));
}