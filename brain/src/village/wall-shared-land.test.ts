// Every member of a village holds the same land (walls amendment a1, Task 32; village run H5): a member's farm told over the
// storing bot's own loose wall is stored, so both plan one wall.
import assert from "node:assert/strict";
import test from "node:test";
import { sameOwner } from "../../../src/world/plots.ts";
import { carry, run, village, wallStep, watched } from "../skills/wall-step-fixtures.test.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { FakeRuntime } from "../testing.ts";
import { writeCard } from "./card.ts";
import type { LandWriter } from "./land.ts";
import { cardOf, DIM } from "./village-fixtures.test.ts";
import { HOME, HOME_ROW, keys, plotRow, readWhole, SELF, wallUp, world } from "./wall-fixtures.test.ts";
import { range } from "./wall-line.ts";
import { newWallMemo } from "./wall-memo.ts";
import { readWall, rereadWall } from "./wall-read.ts";
import { type WallContext, wallSite } from "./wall-site.ts";

/** Dirk's home is the wall fixtures' own door; Ayla's stands against its east side, and her farm against the north of hers. */
const DIRK = HOME.door;
const AYLA: Position = { x: 21, y: 64, z: -3 };
const FARM: Position = { x: 25, y: 64, z: -20 };
/** The loose wall Dirk built and protected (a box with no plot), 3 deep, on the farm's north edge and one column past its east one. */
const LOOSE = { min: { x: 22, y: 64, z: -26 }, max: { x: 32, y: 66, z: -24 } };

/** A flat world with Dirk's loose wall standing. */
function h5World(): FakeRuntime {
  const runtime = world();
  wallUp(runtime, range(LOOSE.min.x, LOOSE.max.x).map((x) => ({ x, z: -25 })));
  return runtime;
}

/** The card writer of the bot over `runtime` (the fake's own name is "self"). */
const writerOf = (runtime: FakeRuntime, lines: string[] = []): LandWriter => ({ runtime, areas: [...runtime.areas], self: "self", dimension: DIM, log: (line) => lines.push(line) });

const aylaCard = () => cardOf("Ayla", { door: AYLA, plots: [{ kind: "farm", centre: FARM, owner: "Ayla" }] });

/** Dirk's store as it was when Ayla's farm was told: his home, her home, and the wall he built. */
async function dirkStore(): Promise<FakeRuntime> {
  const runtime = h5World();
  runtime.seedLand({ home: DIRK });
  await writeCard(writerOf(runtime), cardOf("Ayla", { door: AYLA }));
  await runtime.protectRegion({ ...LOOSE, label: "stone wall", reason: "my wall" });
  return runtime;
}

/** Ayla's store: her home and farm her own, Dirk's home told. */
async function aylaStore(): Promise<FakeRuntime> {
  const runtime = h5World();
  runtime.seedLand({ home: AYLA, farms: [FARM] });
  await writeCard(writerOf(runtime), cardOf("Dirk", { door: DIRK }));
  return runtime;
}

/** The wall a bot of `runtime` plans from its home at `door`: its columns, its doors, its gates and its runs. */
async function plan(runtime: FakeRuntime, door: Position) {
  const home: HomeRecord = { ...HOME, door };
  const context: WallContext = { source: runtime, self: "self", dimension: HOME.dimension, at: door, home, areas: await runtime.protectedRegions(), claims: [], lightBlock: "torch" };
  const facts = await readWhole(context);
  const site = wallSite(context)!;
  return {
    line: keys(site.line), doors: keys(site.doors),
    gates: facts.gates.map((gate) => `${gate.id} ${gate.standing}`).sort(),
    runs: facts.runs.map((run) => `${run.id} ${run.state} ${run.fill}`).sort(),
  };
}

test("a member's farm told over the bot's own loose wall is stored, and both members plan the same wall", async () => {
  const dirk = await dirkStore();
  const lines: string[] = [];
  assert.equal(await writeCard(writerOf(dirk, lines), aylaCard()), "written", lines.join("\n"));
  const rows = await dirk.protectedRegions();
  assert.deepEqual(rows.map((row) => `${row.owner} ${row.plot?.kind ?? row.label}`), ["self home", "Ayla home", "self stone wall", "Ayla farm"]);
  const theirs = await plan(await aylaStore(), AYLA);
  const mine = await plan(dirk, DIRK);
  assert.deepEqual(mine, theirs);
  assert.ok(mine.line.includes("25,-26"), "the farm's north edge is part of the wall");
});

/** The rows as the bot of the name the wall fixtures give it holds them after a restart: read again from its store. */
const reloaded = async (runtime: FakeRuntime): Promise<ProtectedArea[]> =>
  (await runtime.protectedRegions()).map((row) => (sameOwner(row.owner, "self") ? { ...row, owner: SELF } : row));

test("after a member moves in, an inner run that grew under the same id is read again, as by a member with no memo", async () => {
  // An old wall on the bot's east edge. Ana's home holds its north part; Bob's home then makes that inner run longer.
  const runtime = world();
  wallUp(runtime, range(-10, 10).map((z) => ({ x: 10, z })));
  const two = [HOME_ROW, plotRow("ana", "home", { x: 21, y: 64, z: -11 }, 90, 2)];
  const memo = newWallMemo();
  const contextOf = (areas: readonly ProtectedArea[]): WallContext => ({ source: runtime, self: SELF, dimension: HOME.dimension, at: HOME.door, home: HOME, areas, claims: [], lightBlock: "torch" });
  await readWhole(contextOf(two), memo);
  const joined = contextOf([...two, plotRow("bob", "home", { x: 21, y: 64, z: 10 }, 91, 3)]);
  const site = wallSite(joined)!;
  const { facts } = await rereadWall(joined, site, memo, "", new AbortController().signal);
  const fresh = await readWhole(joined);
  assert.deepEqual(facts.gates, fresh.gates);
  assert.deepEqual(facts.runs, fresh.runs);
});

test("a column read on the line and now an inner run of its own is read before anything read already", async () => {
  // Cal's home on the west leaves the bot's east edge on the line; Ana's home then makes its column 10,-2 a run of one.
  const runtime = world();
  const boxes: string[] = [];
  const source: WallContext["source"] = { blocksIn: (min, max) => { boxes.push(JSON.stringify([min.x, min.z, max.x, max.z])); return runtime.blocksIn(min, max); } };
  const contextOf = (areas: readonly ProtectedArea[]): WallContext => ({ source, self: SELF, dimension: HOME.dimension, at: HOME.door, home: HOME, areas, claims: [], lightBlock: "torch" });
  const west = [HOME_ROW, plotRow("cal", "home", { x: -21, y: 64, z: 0 }, 92, 4)];
  const memo = newWallMemo();
  await readWhole(contextOf(west), memo);
  const before = new Set(boxes.splice(0));
  await readWall(contextOf([...west, plotRow("ana", "home", { x: 21, y: 64, z: -11 }, 90, 2)]), memo, 99);
  const run = boxes.indexOf(JSON.stringify([9, -3, 11, -1]));
  const readAgain = boxes.findIndex((box) => before.has(box));
  assert.ok(run >= 0 && (readAgain < 0 || run < readAgain), `the run of 10,-2 is read ${run}th, a unit read before ${readAgain}th`);
});

test("after a restart the bot walls the stretch beside the told farm, through its own loose wall's ground", async () => {
  const dirk = await dirkStore();
  await writeCard(writerOf(dirk), aylaCard());
  const w = village({ areas: await reloaded(dirk) }, dirk);
  const facts = await watched(w);
  const beside = facts.runs.find((run) => run.from.z === -26 && run.to.z === -26 && run.from.x >= 19 && run.state === "to_build");
  assert.ok(beside, facts.runs.map((run) => `${run.id} ${run.state}`).join("; "));
  carry(dirk, { name: "cobblestone", count: 64 }, { name: "oak_fence_gate", count: 8 });
  // The step takes a stretch only once the gates stand.
  for (const gate of facts.gates.filter((found) => !found.standing)) {
    const put = await run(w, wallStep({ stretch: gate.id, gate: "oak_fence_gate" }));
    assert.equal(put.status, "done", JSON.stringify(put));
  }
  dirk.snapshot = { ...dirk.snapshot, position: { x: beside.from.x, y: 64, z: -22 } };
  const result = await run(w, wallStep({ stretch: beside.id, block: "cobblestone" }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const after = await watched(w);
  assert.equal(after.runs.find((read) => read.id === beside.id)?.state, "standing");
});
