// Shelter test helpers: the clock fields and the dig world the shelter tests share (no test in this file).
import { dayPhase, ticksToMinutes, ticksUntilDay, ticksUntilNight } from "../../../src/world/daylight.ts";
import { FakeRuntime } from "../testing.ts";

/** The same clock fields view_status derives through world/daylight.ts. Shared by the shelter tests (not a test file). */
export function setShelterTime(runtime: FakeRuntime, timeOfDay: number): void {
  const phase = dayPhase(timeOfDay);
  const minutesUntilChange = ticksToMinutes(phase === "night" ? ticksUntilDay(timeOfDay) : ticksUntilNight(timeOfDay));
  runtime.snapshot = { ...runtime.snapshot, clock: { phase, timeOfDay, minutesUntilChange } };
}

/** Reuse the runtime's world; shelter/dig-in-and-climb-out measured the range-1 exit at y=63. */
export function shelterRuntime(timeOfDay: number): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count: 4 }] };
  setShelterTime(runtime, timeOfDay);
  runtime.succeedEffects.raw_action = (input) => {
    if (input.operation === "place") runtime.world.set("0,63,0", String(input.block_name));
    if (input.operation !== "dig") return;
    runtime.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, "air");
    if (Number(input.y) < runtime.snapshot.position.y) runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: Number(input.y), z: 0.5 } };
  };
  runtime.succeedEffects.navigate = (input) => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: Number(input.x) + 0.5, y: Number(input.y) - (input.range === 1 ? 1 : 0), z: Number(input.z) + 0.5 } };
  };
  return runtime;
}
