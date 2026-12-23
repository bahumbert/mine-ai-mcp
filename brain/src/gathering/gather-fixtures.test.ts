// Shared fixtures of the gathering tests: a gathering context of a fake runtime, a gather of a bill, the calls a fetch made.
import type { ItemCount } from "../runtime-client.ts";
import { contextFor, describeCall } from "../skills/skill-fixtures.test.ts";
import type { FakeRuntime } from "../testing.ts";
import { gatherMaterials, type GatherContext, type GatherResult } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";

/** A gathering context with its own interruption history and a still clock. */
export function gathering(runtime: FakeRuntime): GatherContext {
  return { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
}

/** Gathers `bill` from where the bot stands. */
export function gather(runtime: FakeRuntime, bill: readonly ItemCount[], keep: readonly ItemCount[] = []): Promise<GatherResult> {
  return gatherMaterials(gathering(runtime), bill, "supplies", runtime.snapshot.position, keep);
}

/** The tools the fetch called, in order, without where a craft stood. */
export function calledTools(runtime: FakeRuntime): string[] {
  return runtime.submitted.map(describeCall).map((call) => call.replace(/ at table$/u, ""));
}
