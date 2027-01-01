/** Shared fixtures of the zone pass tests (zone-plots, zone-row-evidence and zone-plot-owner .test.ts): cells, claims, signs and rows. */
import type { TestContext } from "node:test";
import { Vec3 } from "vec3";
import type { ProtectedRegion } from "../world/protected-regions.js";
import type { StoredClaim, StoredSign } from "../bot-data/sign-claims.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { plotBox, type PlotKind } from "../world/plots.js";
import { zonePass, type ZonePassInput, type ZonePassResult } from "../world/zone-plots.js";

export const SELF = "TestBot";
export const DIMENSION = "overworld";
export const NOTHING: ZonePassResult = { add: [], drop: [], village: [] };

export const p = (x: number, y: number, z: number) => ({ x, y, z });
export type Point = ReturnType<typeof p>;

/** A door with its foot on each of the given cells. */
export function doors(...feet: Point[]): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  return Object.fromEntries(feet.flatMap(({ x, y, z }) => [[`${x},${y},${z}`, half("lower")], [`${x},${y + 1},${z}`, half("upper")]]));
}

export function botIn(cells: Record<string, FakeCell> = {}, feet = new Vec3(0, 64, -20)) {
  return createFakeBot({ position: feet, groundY: 0, cells }).bot;
}

/** A sign claim on a door: its box is the room behind, x -2..2, y -1..3 and z -2..4 around the door's foot. */
export function claim(owner: string, door: Point, placedBy: string | null = null, dimension = DIMENSION): StoredClaim {
  const { x, y, z } = door;
  return {
    dimension, owner, kind: "structure", pending: false, min: p(x - 2, y - 1, z - 2), max: p(x + 2, y + 3, z + 4),
    door, sign: p(x + 1, y, z), placedBy, claimedAt: "2026-12-24T00:00:00Z", checkedAt: "2026-12-24T00:00:00Z",
  };
}

export function sign(position: Point, front: string[]): StoredSign {
  const key = `${position.x},${position.y},${position.z}`;
  return { key, dimension: DIMENSION, position, block: "oak_sign", front, back: ["", "", "", ""], placedBy: null, observedAt: "2026-12-24T00:00:00Z" };
}

/** The sign of a free house, east of its door: line 1 empty. */
export const freeSign = ({ x, y, z }: Point) => sign(p(x + 1, y, z), ["", "free house", "", ""]);

/** The remembered sign a claim was read from: line 1 names its owner. */
export const signOf = ({ sign: position, owner }: StoredClaim) => sign(position, [owner, "", "", ""]);

/** A stored plot row. */
export function stored(regionId: number, owner: string, centre: Point, extra: Partial<ProtectedRegion> = {}, kind: PlotKind = "home"): ProtectedRegion {
  const { min, max } = plotBox(kind, centre);
  return { regionId, dimension: DIMENSION, min, max, owner, label: "stored", plot: { kind, centre }, landId: regionId, ...extra };
}

/** A stored row with no plot. */
export function storedBox(regionId: number, owner: string, min: Point, max: Point, extra: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return { regionId, dimension: DIMENSION, min, max, owner, label: "stored", landId: null, ...extra };
}

/** A seen row as the pass stored it: a plot labelled by its kind. */
export function seen(regionId: number, owner: string, centre: Point, kind: PlotKind = "home", extra: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return stored(regionId, owner, centre, { seen: true, label: kind, ...extra }, kind);
}

/** A seen free house. */
export const seenHouse = (regionId: number, owner: string, centre: Point) => seen(regionId, owner, centre, "home", { label: "house" });
/** A seen plain box: a claimed home that could not be a plot, with its sign's door. */
export const seenBox = (regionId: number, owner: string, min: Point, max: Point, door: Point) =>
  storedBox(regionId, owner, min, max, { seen: true, door, label: "home" });

export const SEEN = { dimension: DIMENSION, reason: "a signed home seen here", createdBy: SELF, seen: true as const };
export const VILLAGE = { village: true };
/** The expected row of a claimed home plot. */
export const home = (owner: string, centre: Point, extra: object = {}) => ({ ...SEEN, kind: "home", centre, owner, label: "home", ...extra });
/** The expected row of a free house. */
export const house = (owner: string, centre: Point, extra: object = {}) => ({ ...home(owner, centre, extra), label: "house" });
/** The expected row of a claimed home that cannot be a plot: the claim's box, with its door. */
export const box = (owner: string, min: Point, max: Point, door: Point, extra: object = {}) => ({ ...SEEN, min, max, door, owner, label: "home", ...extra });

export const pass = (bot: ReturnType<typeof botIn>, input: Partial<ZonePassInput>) =>
  zonePass(bot, { self: SELF, regions: [], claims: [], signs: [], released: [], ...input });

/** The rows a store would hold after a pass's adds, each still seen. */
export function asStored(rows: ZonePassResult["add"], first = 1): ProtectedRegion[] {
  return rows.map((row, index) => {
    const extra = { seen: true as const, label: row.label, ...(row.village === true && { village: true }) };
    return "kind" in row
      ? stored(first + index, row.owner, row.centre, extra, row.kind)
      : storedBox(first + index, row.owner, row.min, row.max, { ...extra, door: row.door! });
  });
}

/** Every block or column the pass read: the door search and any block search. */
export function watchReads(t: TestContext, bot: ReturnType<typeof botIn>): () => number {
  const cells = t.mock.method(bot, "blockAt");
  const columns = t.mock.method(bot.world, "getColumns");
  return () => cells.mock.callCount() + columns.mock.callCount();
}

/** A water cell with tilled soil on its four sides: the middle of a farm. */
export function farmAt({ x, y, z }: Point): Record<string, FakeCell> {
  const soil: FakeCell = { name: "farmland", properties: { moisture: 7 } };
  return {
    [`${x},${y},${z}`]: "water",
    ...Object.fromEntries([[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]].map(([atX, atZ]) => [`${atX},${y},${atZ}`, soil])),
  };
}

/** A closed fence ring from `min` to `max` on the row of `min`, with a gate in the middle of its first z side. */
export function ringAt(min: Point, maxX: number, maxZ: number, post = "oak_fence"): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = min.x; x <= maxX; x++) {
    for (let z = min.z; z <= maxZ; z++) if (x === min.x || x === maxX || z === min.z || z === maxZ) cells[`${x},${min.y},${z}`] = post;
  }
  cells[`${Math.floor((min.x + maxX) / 2)},${min.y},${min.z}`] = "oak_fence_gate";
  return cells;
}

/** The expected row of a farm or pen. */
export const field = (kind: "farm" | "pen", owner: string, centre: Point, extra: object = {}) => ({ ...SEEN, kind, centre, owner, label: kind, ...extra });

export const AYLA = claim("Ayla", p(0, 64, 0));
export const AYLA_HOME = home("Ayla", p(0, 64, 0));
