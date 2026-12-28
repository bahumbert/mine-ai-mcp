/** A signed land for the zone watch's tests: doors and farms in the fake world, and a watch over the bot's real store. */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Vec3 } from "vec3";
import { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import { recordOwnSign } from "../bot-data/sign-observations.js";
import type { SqlBotData } from "../bot-data/sql-bot-data.js";
import { attachZoneWatch, type ZoneWatch } from "../runtime/zone-watch.js";
import type { PlotKind } from "../world/plots.js";
import { regionChangeRefusal, setProtectedRegionsProvider } from "../world/protected-regions.js";
import { temporaryBotData } from "./bot-data.js";
import { createFakeBot, type FakeBotOptions, type FakeHarness } from "./fake-bot/index.js";
import type { FakeCell } from "./fake-bot/fake-world.js";

const AT = new Date("2026-12-25T10:00:00.000Z");
export const DIMENSION = "overworld";
export const BOT = "TestBot";
export const p = (x: number, y: number, z: number) => ({ x, y, z });
export type Point = ReturnType<typeof p>;

/** A door with its foot on each of the given cells. */
export function doors(...feet: Point[]): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  return Object.fromEntries(feet.flatMap(({ x, y, z }) => [[`${x},${y},${z}`, half("lower")], [`${x},${y + 1},${z}`, half("upper")]]));
}

/** A water cell with tilled soil on its four sides: the middle of a farm. */
export function farmAt({ x, y, z }: Point): Record<string, FakeCell> {
  const soil: FakeCell = { name: "farmland", properties: { moisture: 7 } };
  const sides = [p(x - 1, y, z), p(x + 1, y, z), p(x, y, z - 1), p(x, y, z + 1)];
  return { [`${x},${y},${z}`]: "water", ...Object.fromEntries(sides.map((side) => [`${side.x},${side.y},${side.z}`, soil])) };
}

/** Ayla's signed door at (0,64,0) and a farm sharing a side with its home plot (water at x 17), with the rows of both. */
export const AYLA_DOOR = p(0, 64, 0);
export const FARM = p(17, 63, 0);
const LAND: Readonly<Record<string, FakeCell>> = { ...doors(AYLA_DOOR), ...farmAt(FARM) };
export const HOME_ROW = "Ayla home 0 0 seen";
export const FARM_ROW = "Ayla farm 17 0 seen";

export interface Zone {
  readonly harness: FakeHarness;
  readonly data: SqlBotData;
  readonly signs: SignMemory;
  readonly store: ProtectedRegionStore;
  readonly zones: ZoneWatch;
  readonly logs: string[];
  /** The watch's monotonic clock: each reading moves it `step` ms on. */
  readonly mono: { ms: number; step: number };
  /** A claim of `owner` on `door`, its sign one block east of it and remembered, as the sign watch writes them. */
  sign(owner: string, door: Point, placedBy?: string | null): Promise<void>;
  forgetSign(door: Point): Promise<void>;
  /** The stored rows, as `owner kind x z`, with `seen` and `village` when set, in row order. */
  rows(): string[];
  /** Advance the clock in 50 ms slices until `done` answers true; fails after 20 s of clock. */
  until(done: () => boolean, what: string): Promise<void>;
  refusal(cell: Point): string | null;
}

export interface ZoneOptions extends Partial<Pick<FakeBotOptions, "clock" | "simulatePhysics" | "carried">> {
  /** The mobs loaded around the bot. */
  readonly entities?: readonly (NonNullable<FakeBotOptions["entities"]>[number] & { readonly id: number })[];
  readonly cells?: Readonly<Record<string, FakeCell>>;
  readonly feet?: Vec3;
  readonly ticksPerSecond?: number;
  readonly signs?: (data: SqlBotData) => SignMemory;
  /** An earlier scene's data: the bot started again over the rows and signs it kept. */
  readonly data?: SqlBotData;
}

/** A village card's word of a member's plot, as the bot's own store is asked it. */
export function tellPlot(store: ProtectedRegionStore, owner: string, kind: PlotKind, centre: Point) {
  return store.protectPlot({ dimension: DIMENSION, kind, centre, owner, label: `${owner}'s ${kind}`, reason: "told by the village", createdBy: BOT, village: true });
}

/** A bot near the land (LAND unless given), its zone watch on the real store and sign memory, closed with the test. */
export async function zoneScene(t: TestContext, options: ZoneOptions = {}): Promise<Zone> {
  const { cells = LAND, feet = new Vec3(0.5, 64, -20.5), ticksPerSecond = 20, clock, simulatePhysics, carried } = options;
  const entities = Object.fromEntries((options.entities ?? []).map((entity) => [entity.id, entity]));
  const harness = createFakeBot({ position: feet, groundY: 63, cells: { ...cells }, server: { ticksPerSecond }, clock, simulatePhysics, entities, carried });
  const data = options.data ?? temporaryBotData({ closeAfter: t });
  const signs = options.signs?.(data) ?? new SignMemory(data, BOT);
  const store = await ProtectedRegionStore.open(data, BOT);
  await signs.settled();
  setProtectedRegionsProvider(harness.bot, () => store.list());
  const logs: string[] = [];
  const mono = { ms: 0, step: 0 };
  const zones = attachZoneWatch(harness.bot, store, signs, { now: () => (mono.ms += mono.step) }, (line) => logs.push(line));
  t.after(() => zones[Symbol.dispose]());
  const signCell = (door: Point) => p(door.x + 1, door.y, door.z);
  return {
    harness, data, signs, store, zones, logs, mono,
    sign: async (owner, door, placedBy = null) => {
      const room = { min: p(door.x - 2, door.y - 1, door.z - 2), max: p(door.x + 2, door.y + 3, door.z + 4) };
      const sign = { dimension: DIMENSION, position: signCell(door), block: "oak_sign", front: [owner, "", "", ""], back: ["", "", "", ""] };
      if (placedBy !== null) recordOwnSign(data, placedBy, sign);
      signs.record(sign, { owner, kind: "structure", pending: false, ...room, door }, AT);
      await signs.settled();
    },
    forgetSign: async (door) => {
      signs.forget(DIMENSION, signCell(door));
      await signs.settled();
    },
    rows: () => store.list().map((row) => [
      row.owner, row.plot?.kind ?? "box", row.plot?.centre.x ?? row.min.x, row.plot?.centre.z ?? row.min.z,
      ...(row.seen === true ? ["seen"] : []), ...(row.village === true ? ["village"] : []),
    ].join(" ")),
    until: async (done, what) => {
      for (let slice = 0; !done(); slice++) {
        assert.ok(slice < 400, `${what}: not reached after ${slice} slices (${store.list().length} rows)`);
        await harness.clock.advance(50);
      }
    },
    refusal: (cell) => regionChangeRefusal(harness.bot, cell, "dig"),
  };
}
