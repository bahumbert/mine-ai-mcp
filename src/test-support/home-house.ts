// A small closed stone house on a home plot, for the tests of what the bot puts down at home.
import { Vec3 } from "vec3";
import { plotBox } from "../world/plots.js";
import type { ProtectedRegion } from "../world/protected-regions.js";
import { cellKey } from "../utils/index.js";
import type { FakeCell } from "./fake-bot/index.js";

/** Every cell of the box becomes `name`; later calls overwrite earlier ones. */
export function fill(cells: Record<string, FakeCell>, name: string, [x0, y0, z0]: number[], [x1, y1, z1]: number[]): void {
  for (let x = x0!; x <= x1!; x += 1)
    for (let y = y0!; y <= y1!; y += 1) for (let z = z0!; z <= z1!; z += 1) cells[cellKey(new Vec3(x, y, z))] = name;
}

/** x -2..2, z 0..4 on stone ground (top y=61), roof at y=65, inside x -1..1, z 1..3; no way in. */
export function closedHouse(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-8, 50, -8], [8, 61, 8]);
  fill(cells, "stone", [-2, 62, 0], [2, 65, 4]);
  fill(cells, "air", [-1, 62, 1], [1, 64, 3]);
  return cells;
}

/** `closedHouse`, the inside floor full two high where the door's 3 x 3 does not already refuse a block. */
export function fullHouse(): Record<string, FakeCell> {
  const cells = closedHouse();
  fill(cells, "stone", [-1, 62, 2], [1, 63, 3]);
  return cells;
}

/** The home door's two cells, in the house's front wall, get nothing or a shut oak door. */
export function setDoor(cells: Record<string, FakeCell>, door: "open" | "shut"): Record<string, FakeCell> {
  for (const [y, half] of [[62, "lower"], [63, "upper"]] as const) {
    cells[cellKey(new Vec3(0, y, 0))] = door === "open" ? "air" : { name: "oak_door", properties: { half, open: false, facing: "south" } };
  }
  return cells;
}

/** `fullHouse`, its oak door shut, beside a walled room with no way in whose floor is roofed: x 5..7, z 0..3. */
export function fullHouseBesideASealedRoom(): Record<string, FakeCell> {
  const cells = setDoor(fullHouse(), "shut");
  fill(cells, "stone", [4, 62, -1], [8, 65, 4]);
  fill(cells, "air", [5, 62, 0], [7, 63, 3]);
  return cells;
}

export const insideHouse = ({ x, z }: { readonly x: number; readonly z: number }) => Math.abs(x) <= 1 && z >= 1 && z <= 3;

/** A home plot whose centre, its door, is `centre`. */
export function homePlot(centre: Vec3 = new Vec3(0, 62, 0), owner = "Ayla"): ProtectedRegion {
  const box = plotBox("home", centre);
  return {
    regionId: 9, dimension: "overworld", owner, label: `${owner}'s home`, min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: centre.x, y: centre.y, z: centre.z } }, landId: null,
  };
}
