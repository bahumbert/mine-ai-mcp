// The protected areas of the prompt fixtures: one box, and the worst case's mix of the bot's own plots and others' areas.
// Test-only, as `prompt-fixtures.ts`.
import type { ProtectedArea } from "./runtime-client.ts";

/** A protected area, `size` blocks wide, whose corner is `east` blocks east of the origin. */
export function area(regionId: number, east: number, size = 8): ProtectedArea {
  return { regionId, label: `area ${regionId}`, owner: "Steve", min: { x: east, y: 60, z: 0 }, max: { x: east + size, y: 80, z: size } };
}

/**
 * 30 areas, 50 blocks apart (spec s9 SF3). The nearest are Ayla's three home plots, each with the box built on it at the
 * same place; then Steve's 24 areas. So the areas shown hold both the own-land line and the protected line.
 */
export function crowdedAreas(): ProtectedArea[] {
  const own = [0, 1, 2].flatMap((index): ProtectedArea[] => {
    const east = 30 + index * 50;
    const plot = { kind: "home" as const, centre: { x: east + 4, y: 64, z: 4 } };
    return [
      { ...area(index + 1, east), owner: "Ayla", label: "home", plot },
      { ...area(index + 31, east), owner: "Ayla", label: "house" },
    ];
  });
  const others = Array.from({ length: 24 }, (_, index) => area(index + 7, 30 + (index + 3) * 50));
  return [...own, ...others];
}
