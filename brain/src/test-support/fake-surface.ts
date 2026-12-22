// The fake's answer to a surface read (`view_blocks` surface), as the runtime's column walk gives it (`walkSkyCell` and
// `columnGroundReader`, src/world/chunk-sky.ts): from the top, tree parts, liquids and blocks without collision are passed
// and the first other block is the ground.
import { columnKey, type SurfaceArea, type SurfaceColumn } from "../runtime-types.ts";

const AIR = new Set(["air", "cave_air", "void_air"]);
/** The overworld's floor: the `groundY` of a column nothing stops. */
const FLOOR = -64;

/** The parts of the fake's world a column is read from. */
export interface FakeColumns {
  readonly world: ReadonlyMap<string, string>;
  readonly unloadedCells: ReadonlySet<string>;
  readonly waterCells: ReadonlySet<string>;
  /** Unlisted cells are dirt up to this row, air above. */
  readonly groundTop: number;
  readonly blockTags: Readonly<Record<string, readonly string[]>>;
  /** Blocks without collision: the walk passes them. */
  readonly passable: ReadonlySet<string>;
}

/** One column: `cells` holds the world's entries of the column by height. */
function columnAt(x: number, z: number, cells: ReadonlyMap<number, string>, fake: FakeColumns): SurfaceColumn {
  const nameAt = (y: number) => cells.get(y) ?? (y <= fake.groundTop ? "dirt" : "air");
  let topY = Math.max(fake.groundTop, ...cells.keys());
  while (topY > FLOOR && AIR.has(nameAt(topY))) topY -= 1;
  let groundY = FLOOR;
  let surface: number | null = null;
  const flags = { wet: false, lava: false, tree: false };
  for (let y = topY; y >= FLOOR; y -= 1) {
    const name = nameAt(y);
    const wet = name === "water" || fake.waterCells.has(`${x},${y},${z}`);
    if (wet || name === "lava") {
      surface ??= y + 1;
      flags[wet ? "wet" : "lava"] = true;
    } else if ((fake.blockTags[name] ?? []).some((tag) => tag === "logs" || tag === "leaves")) {
      flags.tree = true;
    } else if (!AIR.has(name) && !fake.passable.has(name)) {
      groundY = y + 1;
      break;
    }
  }
  return { groundY, surfaceY: surface ?? groundY, topY, ...flags };
}

/** Every column between two corners (x and z, both included); null for a column with an unloaded cell. */
export function fakeSurface(min: { readonly x: number; readonly z: number }, max: { readonly x: number; readonly z: number }, fake: FakeColumns): SurfaceArea {
  const cellsOf = new Map<string, Map<number, string>>();
  const unloaded = new Set<string>();
  const columnOf = (key: string) => {
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    return { column: columnKey(x, z), y };
  };
  for (const key of fake.unloadedCells) unloaded.add(columnOf(key).column);
  for (const [key, name] of fake.world) {
    const { column, y } = columnOf(key);
    const cells = cellsOf.get(column) ?? new Map<number, string>();
    cellsOf.set(column, cells.set(y, name));
  }
  const columns = new Map<string, SurfaceColumn | null>();
  for (let x = min.x; x <= max.x; x += 1) for (let z = min.z; z <= max.z; z += 1) {
    const key = columnKey(x, z);
    columns.set(key, unloaded.has(key) ? null : columnAt(x, z, cellsOf.get(key) ?? new Map(), fake));
  }
  return columns;
}
