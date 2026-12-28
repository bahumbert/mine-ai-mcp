// One table of box asks, answered by the real region store and by the fake runtime: the fake's `protectRegion` must decide
// as `decideBox` does (review scenes S1).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ProtectedRegionStore } from "#src/bot-data/protected-regions.js";
import { temporaryBotData } from "#src/test-support/bot-data.js";
import { plotBox, type PlotKind } from "#src/world/plots.js";
import type { AreaRequest, ProtectedArea } from "./runtime-client.ts";
import { FakeRuntime } from "./testing.ts";

const SELF = "self";
/** A box on the ground from `minX` to `maxX`, nine blocks deep. */
const span = (minX: number, maxX: number) => ({ min: { x: minX, y: 60, z: -4 }, max: { x: maxX, y: 70, z: 4 } });
const WRITTEN = { dimension: "overworld", label: "house", reason: "test", createdBy: SELF };

type Seed = (store: ProtectedRegionStore) => Promise<unknown>;
const seenBox = (owner: string, minX: number, maxX: number): Seed => (store) => store.protect({ ...WRITTEN, ...span(minX, maxX), owner, seen: true, door: { x: minX, y: 64, z: 0 } });
const toldBox = (owner: string, minX: number, maxX: number): Seed => (store) => store.protect({ ...WRITTEN, ...span(minX, maxX), owner });
const seenPlot = (owner: string, kind: PlotKind, x: number): Seed => (store) => store.protectPlot({ ...WRITTEN, kind, centre: { x, y: 64, z: 0 }, owner, seen: true });

/** What both answer: whether a row was made, found or refused. */
type Answer = "created" | "existing" | "refused";

interface Case {
  readonly what: string;
  readonly rows: readonly Seed[];
  /** The id is the row's place in `rows`, from 1. */
  readonly ask: Omit<AreaRequest, "label" | "reason">;
  readonly answer: Answer;
  /** The rows left, as `owner minX..maxX`, then `seen` and `village` where set. */
  readonly after: readonly string[];
}

const PLOT = plotBox("home", { x: 0, y: 64, z: 0 });

const CASES: readonly Case[] = [
  { what: "a told box over the same seen box loses seen and takes the village flag", rows: [seenBox("Dirk", 20, 24)], ask: { ...span(20, 24), owner: "Dirk", village: true }, answer: "existing", after: ["Dirk 20..24 village"] },
  { what: "the same with no village asked only loses seen", rows: [seenBox("Dirk", 20, 24)], ask: { ...span(20, 24), owner: "Dirk" }, answer: "existing", after: ["Dirk 20..24"] },
  { what: "a box already told takes no village flag", rows: [toldBox("Dirk", 20, 24)], ask: { ...span(20, 24), owner: "Dirk", village: true }, answer: "existing", after: ["Dirk 20..24"] },
  { what: "a told box of another owner removes the seen box it shares a block with", rows: [seenBox("Ayla", 20, 24)], ask: { ...span(24, 28), owner: "Dirk" }, answer: "created", after: ["Dirk 24..28"] },
  { what: "a told box removes its owner's own seen box it overlaps", rows: [seenBox("Dirk", 20, 24)], ask: { ...span(22, 26), owner: "Dirk", village: true }, answer: "created", after: ["Dirk 22..26 village"] },
  { what: "it leaves the seen box it only touches", rows: [seenBox("Ayla", 20, 24)], ask: { ...span(25, 28), owner: "Dirk" }, answer: "created", after: ["Ayla 20..24 seen", "Dirk 25..28"] },
  { what: "a told box of another owner removes the seen home plot it overlaps", rows: [seenPlot("Ayla", "home", 0)], ask: { ...span(5, 8), owner: "Dirk" }, answer: "created", after: ["Dirk 5..8"] },
  { what: "it leaves a seen farm plot, which stands beside a house", rows: [seenPlot("Ayla", "farm", 0)], ask: { ...span(2, 5), owner: "Dirk" }, answer: "created", after: [`Ayla ${plotBox("farm", { x: 0, y: 64, z: 0 }).min.x}..${plotBox("farm", { x: 0, y: 64, z: 0 }).max.x} seen`, "Dirk 2..5"] },
  { what: "the bot's own box leaves the seen rows", rows: [seenBox("Ayla", 20, 24)], ask: span(22, 26), answer: "created", after: ["Ayla 20..24 seen", "self 22..26"] },
  { what: "a box built in a seen plot tells that plot", rows: [seenPlot("Ayla", "home", 0)], ask: { ...span(0, 3), owner: "Ayla", land: 1 }, answer: "created", after: [`Ayla ${PLOT.min.x}..${PLOT.max.x}`, "Ayla 0..3"] },
  { what: "a refused box removes nothing", rows: [seenBox("Ayla", 20, 24)], ask: { ...span(20, 26), owner: "Dirk", land: 9 }, answer: "refused", after: ["Ayla 20..24 seen"] },
];

const told = (areas: readonly Pick<ProtectedArea, "owner" | "min" | "max" | "seen" | "village">[]): string[] => areas
  .map(({ owner, min, max, seen, village }) => [`${owner} ${min.x}..${max.x}`, ...(seen === true ? ["seen"] : []), ...(village === true ? ["village"] : [])].join(" "))
  .sort();

/** The real store's rows and its answer. */
async function real(t: TestContext, { rows, ask }: Case) {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), SELF);
  for (const row of rows) await row(store);
  const before = store.list();
  const outcome = await store.protect({ ...WRITTEN, ...ask, owner: ask.owner ?? SELF });
  const answer: Answer = outcome.kind === "created" || outcome.kind === "existing" ? outcome.kind : "refused";
  return { before, answer, after: told(store.list()) };
}

for (const one of CASES) {
  test(`a box ask, on the store and on the fake: ${one.what}`, async (t) => {
    const store = await real(t, one);
    assert.deepEqual([store.answer, store.after], [one.answer, [...one.after].sort()], "the store");
    const fake = new FakeRuntime();
    // Takes ids past the copied rows', which the store gave from 1.
    fake.seedLand({ home: { x: 500, y: 64, z: 500 }, farms: Array.from({ length: 4 }, (_, index) => ({ x: 600 + 40 * index, y: 64, z: 500 })) });
    fake.areas = store.before.map(({ heldBy: _heldBy, peer: _peer, ...row }) => row);
    const outcome = await fake.protectRegion({ label: "house", reason: "test", ...one.ask });
    const answer: Answer = outcome.status === "failed" ? "refused" : outcome.created === false ? "existing" : "created";
    assert.deepEqual([answer, told(fake.areas)], [one.answer, [...one.after].sort()], "the fake");
  });
}
