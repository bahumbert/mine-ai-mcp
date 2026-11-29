/** What the sleep test files share: a bed in the fake world, a bot at night on the mocked clock, and a navigation that is never asked. */
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { type FakeBotOptions, type FakeCell, type FakeHarness, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";

export const NIGHT = 14_000;
export const DAY = 6_000;
/** The bed's head lies one block from its foot toward the way it faces (`bed.js` `parseBedMetadata`). */
export const HEAD_OFFSETS = { east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1) };
export type Facing = keyof typeof HEAD_OFFSETS;

/** Both halves of a bed as the game stores them: the foot at `foot`, the head one block toward `facing`. */
export function bedCells(name: string, foot: Vec3, { facing = "east", occupied = false }: { facing?: Facing; occupied?: boolean } = {}): Record<string, FakeCell> {
  const half = (part: string, at: Vec3): [string, FakeCell] => [at.toArray().join(","), { name, properties: { facing, occupied: String(occupied), part } }];
  return Object.fromEntries([half("foot", foot), half("head", foot.plus(HEAD_OFFSETS[facing]))]);
}

/** Put a bed in the world after the start (a bed placed, taken, or occupied by another player). */
export function setBed(harness: FakeHarness, name: string, foot: Vec3, options: { facing?: Facing; occupied?: boolean } = {}): void {
  for (const [key, cell] of Object.entries(bedCells(name, foot, options))) harness.world.setCell(new Vec3(...key.split(",").map(Number) as [number, number, number]), cell);
}

/** A bot at night on the fake's mocked clock, standing at the origin of the old tests. */
export function sleeper(options: FakeBotOptions = {}): FakeHarness {
  const clock = options.clock ?? createFakeClock({ mode: "mocked" });
  return createFakeBot({ position: { x: 0, y: 64, z: 0 }, ...options, clock, server: { timeOfDay: NIGHT, ...options.server } });
}

export const fakeNavigation = { cancel: () => undefined } as unknown as NavigationRuntime;
