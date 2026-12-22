import type { Position } from "../runtime-client.ts";
import type { FakeRuntime } from "../testing.ts";

/** Sets every cell of the box (inclusive) to a block in the fake's world. */
export function fill(runtime: FakeRuntime, from: Position, to: Position, block: string): void {
  for (let x = from.x; x <= to.x; x += 1) for (let y = from.y; y <= to.y; y += 1) for (let z = from.z; z <= to.z; z += 1) runtime.world.set(`${x},${y},${z}`, block);
}
