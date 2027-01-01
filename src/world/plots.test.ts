import assert from "node:assert/strict";
import test from "node:test";
import {
  blocksPlot,
  boxClearOf,
  decidePlot,
  landCount,
  liesBeside,
  MAX_LANDS,
  PLOT_SIDE,
  plotBox,
  plotGap,
  plotHalf,
  plotHalfOf,
  SMALL_HOME_PLOT_SIDE,
  sharedSide,
  type LandRow,
  type PlotCentre,
  type PlotKind,
} from "./plots.js";

const DIMENSION = "overworld";

/** A stored plot row of `kind` on `centre`, as the store reads it (box from the plot rule). */
function plotRow(regionId: number, kind: PlotKind, centre: PlotCentre, owner: string, landId: number | null): LandRow {
  const box = plotBox(kind, centre);
  return { regionId, dimension: DIMENSION, owner, min: box.min, max: box.max, plot: { kind, centre }, landId };
}

/** A stored row that is no plot (a built box, an old box, a margin) over the given corners. */
function boxRow(regionId: number, owner: string, min: PlotCentre, max: PlotCentre, landId: number | null): LandRow {
  return { regionId, dimension: DIMENSION, owner, min, max, landId };
}

test("every plot side is odd, so a plot has a middle block; a warehouse is 13 wide with the same rows", () => {
  assert.deepEqual(PLOT_SIDE, { home: 21, farm: 13, pen: 15, warehouse: 13 });
  assert.equal(plotHalf("home"), 10);
  assert.equal(plotHalf("farm"), 6);
  assert.equal(plotHalf("pen"), 7);
  assert.equal(plotHalf("warehouse"), 6);
  assert.deepEqual(plotBox("warehouse", { x: 0, y: 64, z: 0 }), {
    min: { x: -6, y: 60, z: -6 },
    max: { x: 6, y: 74, z: 6 },
  });
});

test("a plot's box spans its side on x and z, and rows below and above its centre", () => {
  assert.deepEqual(plotBox("home", { x: 0, y: 64, z: 0 }), {
    min: { x: -10, y: 60, z: -10 },
    max: { x: 10, y: 74, z: 10 },
  });
  assert.deepEqual(plotBox("farm", { x: 5, y: 62, z: -3 }), {
    min: { x: -1, y: 58, z: -9 },
    max: { x: 11, y: 72, z: 3 },
  });
});

test("the gap between a home at 0 0 and a farm, on each side and at a corner", () => {
  const home = plotBox("home", { x: 0, y: 64, z: 0 });
  const farmAt = (x: number, z: number) => plotBox("farm", { x, y: 64, z });
  assert.equal(plotGap(home, farmAt(17, 0)), 0, "touching on x");
  assert.equal(plotGap(home, farmAt(16, 0)), -1, "columns overlap on both axes");
  assert.equal(plotGap(home, farmAt(25, 0)), 8, "eight free blocks");
  assert.equal(plotGap(home, farmAt(26, 0)), 9, "nine free blocks");
  assert.equal(plotGap(home, farmAt(17, 17)), 0, "diagonal corner");
  assert.equal(plotGap(home, farmAt(0, 40)), 23, "far on z");
  assert.equal(plotGap(home, plotBox("farm", { x: 0, y: 79, z: 0 })), -1, "a farm 15 rows above the home's columns");
  assert.equal(plotGap(home, farmAt(-17, 0)), 0, "touching on the west side");
});

test("the shared side between a home at 0 0 and a farm, by length and at corners", () => {
  const home = plotBox("home", { x: 0, y: 64, z: 0 });
  const farmAt = (x: number, z: number) => plotBox("farm", { x, y: 64, z });
  assert.equal(sharedSide(home, farmAt(17, 0)), 13, "the whole farm side");
  assert.equal(sharedSide(home, farmAt(17, 13)), 4, "four blocks");
  assert.equal(sharedSide(home, farmAt(17, 14)), 3, "three blocks");
  assert.equal(sharedSide(home, farmAt(17, 17)), 0, "a corner alone");
  assert.equal(sharedSide(home, farmAt(18, 0)), 0, "a gap of one");
  assert.equal(sharedSide(home, farmAt(0, 17)), 13, "the north side, the z axis");
});

test("a farm beside the home: 4 shared blocks join its land; a corner, a gap of 1 or 3 blocks do not touch", () => {
  const rows = [plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null)];
  const askAt = (x: number, z: number) => ({ dimension: DIMENSION, owner: "Ann", kind: "farm" as const, centre: { x, y: 64, z } });
  assert.deepEqual(decidePlot(rows, askAt(17, 13)), { kind: "create", box: plotBox("farm", { x: 17, y: 64, z: 13 }), landId: 1 });
  assert.deepEqual(decidePlot(rows, askAt(17, 14)), { kind: "not_touching" }, "3 blocks");
  assert.deepEqual(decidePlot(rows, askAt(17, 17)), { kind: "not_touching" }, "a corner alone");
  assert.deepEqual(decidePlot(rows, askAt(18, 0)), { kind: "not_touching" }, "a gap of 1");
});

test("an old farm box is no plot to touch", () => {
  const oldFarmBox = boxRow(2, "Ann", { x: 11, y: 58, z: -6 }, { x: 23, y: 72, z: 6 }, null);
  assert.deepEqual(decidePlot([oldFarmBox], { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 17, y: 64, z: 0 } }), {
    kind: "not_touching",
  });
});

test("a home far away starts a land", () => {
  const rows = [plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null)];
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 100, y: 64, z: 100 } }), {
    kind: "create",
    box: plotBox("home", { x: 100, y: 64, z: 100 }),
    landId: null,
  });
});

test("a plot over a plot of any owner, or over Tom's box, is plot_overlap", () => {
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null);
  assert.deepEqual(decidePlot([home], { dimension: DIMENSION, owner: "Tom", kind: "home", centre: { x: 0, y: 64, z: 0 } }), {
    kind: "plot_overlap",
    row: home,
  });
  const tomBox = boxRow(3, "Tom", { x: 10, y: 60, z: 0 }, { x: 14, y: 70, z: 4 }, null);
  assert.deepEqual(decidePlot([tomBox], { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 0, y: 64, z: 0 } }), {
    kind: "plot_overlap",
    row: tomBox,
  });
});

test("a plot over its own old box or built box is created", () => {
  const oldBox = boxRow(4, "Ann", { x: -10, y: 60, z: -10 }, { x: 10, y: 74, z: 10 }, null);
  assert.deepEqual(decidePlot([oldBox], { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 0, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("home", { x: 0, y: 64, z: 0 }),
    landId: null,
  });
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null);
  const builtBox = boxRow(2, "Ann", { x: 15, y: 60, z: -3 }, { x: 19, y: 70, z: 3 }, 1);
  assert.deepEqual(decidePlot([home, builtBox], { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 17, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("farm", { x: 17, y: 64, z: 0 }),
    landId: 1,
  });
});

test("a farm stacked over the home's columns is plot_overlap", () => {
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null);
  assert.deepEqual(decidePlot([home], { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 0, y: 79, z: 0 } }), {
    kind: "plot_overlap",
    row: home,
  });
});

test("the same plot again is existing", () => {
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null);
  assert.deepEqual(decidePlot([home], { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 0, y: 64, z: 0 } }), {
    kind: "existing",
    row: home,
  });
});

test("64 lands: a new land is limit_reached, a 5th plot on land 1 is created", () => {
  assert.equal(MAX_LANDS, 64);
  // Land 1: a home and three farms and a pen, four plots that share its columns' rule.
  const rows: LandRow[] = [
    plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null),
    plotRow(2, "farm", { x: 17, y: 64, z: 0 }, "Ann", 1),
    plotRow(3, "farm", { x: -17, y: 64, z: 0 }, "Ann", 1),
    plotRow(4, "farm", { x: 0, y: 64, z: 17 }, "Ann", 1),
  ];
  // Sixty-three more lands, each one home, far apart.
  for (let land = 2; land <= MAX_LANDS; land++) {
    rows.push(plotRow(land + 3, "home", { x: 200 * land, y: 64, z: 0 }, "Ann", null));
  }
  assert.equal(landCount(rows), 64);
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 20000, y: 64, z: 0 } }), {
    kind: "limit_reached",
  });
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "pen", centre: { x: 0, y: 64, z: -18 } }), {
    kind: "create",
    box: plotBox("pen", { x: 0, y: 64, z: -18 }),
    landId: 1,
  });
  // Sixty-three lands leave room for a new one: the limit is the 64th land, not the 63rd.
  assert.deepEqual(decidePlot(rows.slice(0, -1), { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 20000, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("home", { x: 20000, y: 64, z: 0 }),
    landId: null,
  });
});

test("a farm touching a farm of land 1 joins land 1, not that farm's own id", () => {
  const rows = [plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null), plotRow(2, "farm", { x: 17, y: 64, z: 0 }, "Ann", 1)];
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 30, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("farm", { x: 30, y: 64, z: 0 }),
    landId: 1,
  });
});

test("a plot touching two own plots of two lands joins the lower regionId's land", () => {
  // The higher regionId comes first in the rows: the land must come from the sort by regionId, not the row order.
  const rows = [
    plotRow(12, "farm", { x: 17, y: 64, z: 13 }, "Ann", 3),
    plotRow(9, "home", { x: 0, y: 64, z: 0 }, "Ann", null),
  ];
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 17, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("farm", { x: 17, y: 64, z: 0 }),
    landId: 9,
  });
});

test("a plot, its built box and a margin count two lands", () => {
  const rows: LandRow[] = [
    plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null),
    boxRow(2, "Ann", { x: 2, y: 60, z: 2 }, { x: 6, y: 70, z: 6 }, 1),
    boxRow(3, "Ann", { x: 30, y: 60, z: 30 }, { x: 40, y: 70, z: 40 }, null),
  ];
  assert.equal(landCount(rows), 2);
});

test("blocksPlot: a plot blocks any owner, a box blocks another owner, an own box does not", () => {
  const home = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null);
  const tomBox = boxRow(2, "Tom", { x: 30, y: 60, z: 30 }, { x: 40, y: 70, z: 40 }, null);
  const ownBox = boxRow(3, "Ann", { x: 50, y: 60, z: 50 }, { x: 60, y: 70, z: 60 }, null);
  assert.equal(blocksPlot(home, "Tom"), true);
  assert.equal(blocksPlot(tomBox, "Ann"), true);
  assert.equal(blocksPlot(ownBox, "Ann"), false);
});

/** A village plot: a plot of another member's land, flagged `village` (shared with the village). */
function villagePlotRow(regionId: number, kind: "home" | "farm" | "pen", centre: PlotCentre, owner: string, landId: number | null): LandRow {
  return { ...plotRow(regionId, kind, centre, owner, landId), village: true };
}

test("an own ask of Dirk and a village ask of Dirk each touch his own plot and a village plot beside it", () => {
  const dirkHome = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Dirk", null);
  const aylaVillageHome = villagePlotRow(2, "home", { x: 40, y: 64, z: 0 }, "Ayla", null);
  const farm = { x: 17, y: 64, z: 0 };
  const aylaFarm = { x: 57, y: 64, z: 0 };
  assert.deepEqual(decidePlot([dirkHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", kind: "farm", centre: farm }), {
    kind: "create", box: plotBox("farm", farm), landId: 1,
  }, "own ask, own plot");
  assert.deepEqual(decidePlot([dirkHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: farm }), {
    kind: "create", box: plotBox("farm", farm), landId: 1,
  }, "village ask, own plot");
  assert.deepEqual(decidePlot([aylaVillageHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", kind: "farm", centre: aylaFarm }), {
    kind: "create", box: plotBox("farm", aylaFarm), landId: 2,
  }, "own ask, village plot of another owner");
  assert.deepEqual(decidePlot([aylaVillageHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: aylaFarm }), {
    kind: "create", box: plotBox("farm", aylaFarm), landId: 2,
  }, "village ask, village plot of another owner");
});

test("an unflagged plot of a third party is never touched, a village plot of one is, and overlap is still plot_overlap", () => {
  const farm = { x: 17, y: 64, z: 0 };
  const tomHome = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Tom", null);
  assert.deepEqual(decidePlot([tomHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: farm }), {
    kind: "not_touching",
  });
  const tomVillageHome = villagePlotRow(1, "home", { x: 0, y: 64, z: 0 }, "Tom", null);
  assert.deepEqual(decidePlot([tomVillageHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: farm }), {
    kind: "create", box: plotBox("farm", farm), landId: 1,
  });
  // A village ask overlapping a village plot, or another owner's box, is still plot_overlap.
  const aylaVillageHome = villagePlotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla", null);
  assert.deepEqual(decidePlot([aylaVillageHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: { x: 0, y: 79, z: 0 } }), {
    kind: "plot_overlap", row: aylaVillageHome,
  });
  const tomBox = boxRow(2, "Tom", { x: 10, y: 60, z: -2 }, { x: 14, y: 70, z: 2 }, null);
  assert.deepEqual(decidePlot([tomBox], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", village: true, kind: "farm", centre: farm }), {
    kind: "plot_overlap", row: tomBox,
  });
  // A plain ask for another owner does not touch the storing bot's own plots (the `village` condition of isTouchablePlot).
  const aylaHome = plotRow(3, "home", { x: 0, y: 64, z: 0 }, "Ayla", null);
  assert.deepEqual(decidePlot([aylaHome], { dimension: DIMENSION, owner: "Dirk", self: "Ayla", kind: "farm", centre: farm }), {
    kind: "not_touching",
  }, "a plain ask for another owner does not touch the storing bot's plots");
});

test("beside a small village home: in contact with its 21 x 21 and off the columns of its 9 x 9", () => {
  const door = { x: 0, y: 64, z: 0 };
  const row = { ...plotBox("home", door, true), plot: { kind: "home" as const, centre: door } };
  const farm = (x: number) => plotBox("farm", { x, y: 64, z: 0 });
  assert.equal(liesBeside(row, farm(13)), true, "2 blocks off the 9 x 9, inside the 21 x 21");
  assert.equal(liesBeside(row, farm(10)), false, "over the 9 x 9's east column");
  assert.equal(liesBeside(row, farm(18)), false, "one block past the 21 x 21");
});

test("a village plot joins a small home's land by the full 21 x 21 round its door, and overlaps it by its 9 x 9 only", () => {
  const door = { x: 0, y: 64, z: 0 };
  const small: LandRow = { regionId: 1, dimension: DIMENSION, owner: "Ayla", ...plotBox("home", door, true), plot: { kind: "home", centre: door }, landId: null };
  const beside = { x: 21, y: 64, z: 0 };
  const ask = { dimension: DIMENSION, owner: "Dirk", self: "Dirk", kind: "home" as const, centre: beside };
  const landOf = (row: LandRow, village?: true) => {
    const decision = decidePlot([row], { ...ask, ...(village && { village }) });
    return decision.kind === "create" ? decision.landId : decision.kind;
  };
  assert.equal(landOf({ ...small, village: true }), 1, "a small village row");
  assert.equal(landOf({ ...small, owner: "Dirk" }, true), 1, "a village ask beside a small plot of its owner");
  assert.equal(landOf({ ...small, owner: "Dirk" }), null, "no village: the stored boxes, 6 blocks apart");
  // 8 blocks from the door: inside the 21 x 21, clear of the 9 x 9, so it is taken and joins.
  assert.equal(decidePlot([{ ...small, village: true }], { ...ask, centre: { x: 15, y: 64, z: 0 } }).kind, "create");
});

/** Sixty-four lands, each one home, far apart; `seen` marks them as the zone pass's rows (not counted for the limit). */
function sixtyFourHomes(owner: string, seen: boolean): LandRow[] {
  return Array.from({ length: MAX_LANDS }, (_, index) => ({
    ...plotRow(index + 1, "home", { x: 200 * (index + 1), y: 64, z: 0 }, owner, null),
    seen: seen || undefined,
  }));
}

test("a seen land is not counted: 64 own lands plus a seen ask is created", () => {
  const rows = sixtyFourHomes("Ann", false);
  assert.equal(landCount(rows), MAX_LANDS);
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Tom", kind: "home", centre: { x: 20000, y: 64, z: 0 }, seen: true }), {
    kind: "create",
    box: plotBox("home", { x: 20000, y: 64, z: 0 }),
    landId: null,
  });
});

test("64 seen lands are not counted: one own ask is created", () => {
  const rows = sixtyFourHomes("Tom", true);
  assert.equal(landCount(rows), 0, "seen rows are no land of the limit");
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 20000, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("home", { x: 20000, y: 64, z: 0 }),
    landId: null,
  });
});

test("a seen farm or pen touching no plot of its owner is a land of its own; a told one is not_touching", () => {
  const boHome = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Bo", null);
  const ask = (kind: "farm" | "pen", x: number, seen: boolean) => ({ dimension: DIMENSION, owner: "Ayla", kind, centre: { x, y: 64, z: 0 }, seen });
  for (const [kind, x] of [["farm", 17], ["pen", 18]] as const) {
    assert.deepEqual(decidePlot([boHome], ask(kind, x, true)), { kind: "create", box: plotBox(kind, { x, y: 64, z: 0 }), landId: null }, kind);
    assert.deepEqual(decidePlot([boHome], ask(kind, x, false)), { kind: "not_touching" }, kind);
  }
  assert.equal(decidePlot([], ask("farm", 17, true)).kind, "create", "no row at all");
  const aylaHome = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla", null);
  assert.deepEqual(decidePlot([aylaHome], ask("farm", 17, true)), { kind: "create", box: plotBox("farm", { x: 17, y: 64, z: 0 }), landId: 1 });
  assert.deepEqual(decidePlot([boHome], ask("farm", 12, true)), { kind: "plot_overlap", row: boHome }, "contact is skipped, overlap is not");
});

test("a warehouse ask: touching its land or a village plot is created, apart is not_touching, overlap is plot_overlap; a farm joins a warehouse of its land", () => {
  const rows = [plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ann", null)];
  const askAt = (x: number, z: number) => ({ dimension: DIMENSION, owner: "Ann", kind: "warehouse" as const, centre: { x, y: 64, z } });
  // The home's east side is at x 10: a warehouse at x 17 touches it (its west side at x 11), along its whole length.
  assert.deepEqual(decidePlot(rows, askAt(17, 0)), { kind: "create", box: plotBox("warehouse", { x: 17, y: 64, z: 0 }), landId: 1 });
  assert.deepEqual(decidePlot(rows, askAt(17, 13)), { kind: "create", box: plotBox("warehouse", { x: 17, y: 64, z: 13 }), landId: 1 }, "4 blocks");
  assert.deepEqual(decidePlot(rows, askAt(17, 14)), { kind: "not_touching" }, "3 blocks");
  assert.deepEqual(decidePlot(rows, askAt(18, 0)), { kind: "not_touching" }, "a gap of 1");
  assert.deepEqual(decidePlot(rows, askAt(12, 0)), { kind: "plot_overlap", row: rows[0] }, "overlapping the home");
  // Dirk's warehouse touches a village plot of Ayla's (flagged village) and not a plot of Tom's, which nobody flagged.
  const farm = { x: 17, y: 64, z: 0 };
  const village = { ...plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla", null), village: true };
  assert.deepEqual(decidePlot([village], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", kind: "warehouse", centre: farm }), {
    kind: "create",
    box: plotBox("warehouse", farm),
    landId: 1,
  });
  const tomHome = plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Tom", null);
  assert.deepEqual(decidePlot([tomHome], { dimension: DIMENSION, owner: "Dirk", self: "Dirk", kind: "warehouse", centre: farm }), {
    kind: "not_touching",
  });
  // A farm touching the warehouse joins its land, as it joins a farm.
  const withWarehouse = [rows[0], plotRow(2, "warehouse", { x: 17, y: 64, z: 0 }, "Ann", 1)];
  assert.deepEqual(decidePlot(withWarehouse, { dimension: DIMENSION, owner: "Ann", kind: "farm", centre: { x: 30, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("farm", { x: 30, y: 64, z: 0 }),
    landId: 1,
  });
});

/** A stored small home plot: its 9 x 9 box, as the store writes it (`small` is the ask's flag, not a column). */
function smallHomeRow(regionId: number, centre: PlotCentre, owner: string, landId: number | null): LandRow {
  const box = plotBox("home", centre, true);
  return { regionId, dimension: DIMENSION, owner, min: box.min, max: box.max, plot: { kind: "home", centre }, landId };
}

test("a small home plot is 9 x 9 round its centre, 4 rows below and 10 above; a normal home is unchanged", () => {
  assert.equal(SMALL_HOME_PLOT_SIDE, 9);
  assert.deepEqual(plotBox("home", { x: 0, y: 64, z: 0 }, true), {
    min: { x: -4, y: 60, z: -4 },
    max: { x: 4, y: 74, z: 4 },
  });
  assert.deepEqual(plotBox("home", { x: 0, y: 64, z: 0 }), {
    min: { x: -10, y: 60, z: -10 },
    max: { x: 10, y: 74, z: 10 },
  });
});

test("plotHalfOf reads a stored plot's own reach: 4 for a small home, 10 for a normal one", () => {
  const centre = { x: 0, y: 64, z: 0 };
  assert.equal(plotHalfOf(plotBox("home", centre, true)), 4);
  assert.equal(plotHalfOf(plotBox("home", centre)), 10);
});

test("only a home can be small: a small farm has no box", () => {
  assert.throws(() => plotBox("farm", { x: 0, y: 64, z: 0 }, true), /Only a home plot can be small/);
});

test("a normal home 14 blocks from a small home overlaps it; 15 blocks touch it and join its land", () => {
  const rows = [smallHomeRow(1, { x: 0, y: 64, z: 0 }, "Ann", null)];
  const normalAt = (x: number) => ({ dimension: DIMENSION, owner: "Ann", kind: "home" as const, centre: { x, y: 64, z: 0 } });
  assert.deepEqual(decidePlot(rows, normalAt(14)), { kind: "plot_overlap", row: rows[0] }, "14 blocks: the columns overlap");
  assert.deepEqual(decidePlot(rows, normalAt(15)), { kind: "create", box: plotBox("home", { x: 15, y: 64, z: 0 }), landId: 1 }, "15 blocks: they touch");
});

test("a normal home one block beyond touching a small home starts a land of its own", () => {
  const rows = [smallHomeRow(1, { x: 0, y: 64, z: 0 }, "Ann", null)];
  assert.deepEqual(decidePlot(rows, { dimension: DIMENSION, owner: "Ann", kind: "home", centre: { x: 16, y: 64, z: 0 } }), {
    kind: "create",
    box: plotBox("home", { x: 16, y: 64, z: 0 }),
    landId: null,
  });
});

test("a farm sharing 4 blocks of a side with a small home joins its land; 3 blocks do not", () => {
  const rows = [smallHomeRow(1, { x: 0, y: 64, z: 0 }, "Ann", null)];
  const farmAt = (x: number, z: number) => ({ dimension: DIMENSION, owner: "Ann", kind: "farm" as const, centre: { x, y: 64, z } });
  // The farm's west side lies on the small home's east side (x 5 and up); its z span -13..-1 shares z -4..-1: 4 blocks.
  assert.deepEqual(decidePlot(rows, farmAt(11, -7)), { kind: "create", box: plotBox("farm", { x: 11, y: 64, z: -7 }), landId: 1 }, "4 blocks");
  assert.deepEqual(decidePlot(rows, farmAt(11, -8)), { kind: "not_touching" }, "3 blocks");
});

/** Dirk's store in village run H5: Ayla's home, and a loose box of Dirk's own (a wall he built: no plot) on the ground north of it. */
const H5_ROWS: readonly LandRow[] = [
  villagePlotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla", null),
  boxRow(2, "Dirk", { x: -2, y: 64, z: -23 }, { x: 8, y: 66, z: -11 }, null),
];
/** A plot of each kind, placed against Ayla's home and over Dirk's box. */
const OVER_THE_BOX: Readonly<Record<PlotKind, PlotCentre>> = {
  home: { x: 0, y: 64, z: -21 }, farm: { x: 4, y: 64, z: -17 }, pen: { x: 3, y: 64, z: -18 }, warehouse: { x: 4, y: 64, z: -17 },
};
/** The ask Dirk's store gets when the village tells him Ayla's plot. */
const toldToDirk = (kind: PlotKind) => ({ dimension: DIMENSION, owner: "Ayla", self: "Dirk", kind, centre: OVER_THE_BOX[kind], village: true as const });

test("a plot the village told of another member is not blocked by the storing bot's own loose box", () => {
  for (const kind of ["home", "farm", "pen", "warehouse"] as const) {
    assert.deepEqual(decidePlot(H5_ROWS, toldToDirk(kind)), { kind: "create", box: plotBox(kind, OVER_THE_BOX[kind]), landId: 1 }, kind);
  }
  assert.equal(decidePlot(H5_ROWS, { ...toldToDirk("farm"), self: "DIRK" }).kind, "create", "owners are compared without case");
});

test("the storing bot's own loose box still blocks an ask the village did not tell: an ordinary one, a seen one, one naming no storing bot", () => {
  const { village: _, ...ordinary } = toldToDirk("farm");
  const { self: __, ...unnamed } = toldToDirk("farm");
  for (const [name, ask] of [["ordinary", ordinary], ["seen", { ...toldToDirk("farm"), seen: true }], ["no storing bot", unnamed]] as const) {
    assert.deepEqual(decidePlot(H5_ROWS, ask), { kind: "plot_overlap", row: H5_ROWS[1] }, name);
  }
});

/** The zone pass's ask of another's plot, over one stored row (village run Z5: a pen over a square read off a sign). */
const seenAsk = (kind: PlotKind) => ({ dimension: DIMENSION, owner: "Ayla", self: "Vex", kind, centre: { x: 7, y: 64, z: 0 }, seen: true as const });
const OVER_X0 = { x: 0, y: 64, z: 0 };
/** A seen house row of another: its home plot, and a claim's box (no plot). */
const SEEN_HOMES: readonly LandRow[] = [
  { ...plotRow(1, "home", OVER_X0, "newcomer", null), seen: true },
  { ...boxRow(1, "newcomer", { x: -4, y: 60, z: -4 }, { x: 4, y: 74, z: 4 }, null), seen: true },
];

test("a seen farm or pen is stored over a seen house row, and a seen house over a seen farm or pen", () => {
  for (const kind of ["farm", "pen"] as const) {
    for (const row of SEEN_HOMES) {
      assert.deepEqual(decidePlot([row], seenAsk(kind)), { kind: "create", box: plotBox(kind, seenAsk(kind).centre), landId: null }, `${kind} ${row.plot?.kind ?? "box"}`);
    }
    const ground = { ...plotRow(1, kind, OVER_X0, "newcomer", null), seen: true };
    assert.equal(decidePlot([ground], seenAsk("home")).kind, "create", `home over ${kind}`);
  }
});

test("a seen plot is still blocked by its own sort, and a seen farm or pen keeps off no other seen one", () => {
  const seenFarm = { ...plotRow(1, "farm", OVER_X0, "newcomer", null), seen: true };
  for (const [name, row, kind] of [
    ["seen farm, pen", seenFarm, "pen"], ["seen home, home", SEEN_HOMES[0]!, "home"], ["seen box, home", SEEN_HOMES[1]!, "home"],
  ] as const) {
    assert.deepEqual(decidePlot([row], seenAsk(kind)), { kind: "plot_overlap", row }, name);
  }
});

/** A house row of another member, told or asked (not seen): a home plot, a claim's box, a warehouse. */
const HOUSES: readonly LandRow[] = [
  { ...plotRow(1, "home", OVER_X0, "newcomer", null), village: true },
  boxRow(1, "newcomer", { x: 3, y: 64, z: 0 }, { x: 4, y: 66, z: 1 }, null),
  plotRow(1, "warehouse", OVER_X0, "newcomer", null),
];

test("a farm or pen and a house of other members stand side by side, told, asked or seen", () => {
  const { seen: _, ...asked } = seenAsk("pen");
  const asks = [["seen", seenAsk("pen")], ["asked", asked], ["told", { ...asked, village: true as const }]] as const;
  for (const row of [...HOUSES, ...SEEN_HOMES]) {
    for (const [name, ask] of asks) {
      // A told or asked plot still needs contact, which a claim's box gives none of: the overlap alone is not the refusal.
      assert.notEqual(decidePlot([row], ask).kind, "plot_overlap", `${name} pen, ${row.plot?.kind ?? "box"}${row.seen ? " seen" : ""}`);
    }
  }
  for (const kind of ["farm", "pen"] as const) {
    const ground = plotRow(1, kind, OVER_X0, "newcomer", null);
    for (const row of [ground, { ...ground, village: true }, { ...ground, seen: true }]) {
      const { seen: __, ...home } = seenAsk("home");
      assert.equal(decidePlot([row], home).kind, "create", `home over ${kind}`);
      assert.equal(decidePlot([row], seenAsk("home")).kind, "create", `seen home over ${kind}`);
    }
  }
});

test("the storing bot's own plots keep a farm or pen and a house off each other (D6)", () => {
  const { seen: _, ...asked } = seenAsk("pen");
  const ownHome = plotRow(1, "home", OVER_X0, "vex", null);
  for (const [name, ask] of [["asked", asked], ["seen", seenAsk("pen")]] as const) {
    assert.deepEqual(decidePlot([ownHome], ask), { kind: "plot_overlap", row: ownHome }, `${name} pen over the own home`);
  }
  // The bot's own pen ask (owner "Vex", however typed) over another's house, seen or told.
  for (const row of [HOUSES[0]!, SEEN_HOMES[0]!]) {
    assert.deepEqual(decidePlot([row], { ...asked, owner: "VEX" }), { kind: "plot_overlap", row }, `own ask, ${row.seen ? "seen" : "told"}`);
    const { self: __, ...unnamed } = asked;
    assert.deepEqual(decidePlot([row], unnamed), { kind: "plot_overlap", row }, "no storing bot named");
  }
});

test("a told plot is still blocked by the storing bot's own plot, and a told house by another owner's loose box", () => {
  const onTheSpot = (row: LandRow, kind: "farm" | "home") => decidePlot([H5_ROWS[0]!, row], toldToDirk(kind));
  const ownFarm = plotRow(2, "farm", OVER_THE_BOX.farm, "Dirk", null);
  const inFarm = { x: 4, y: 64, z: -17 };
  const tomBox = boxRow(2, "Tom", inFarm, inFarm, null);
  assert.deepEqual(onTheSpot(ownFarm, "farm"), { kind: "plot_overlap", row: ownFarm }, ownFarm.owner);
  assert.deepEqual(onTheSpot(tomBox, "home"), { kind: "plot_overlap", row: tomBox }, tomBox.owner);
});

test("a box is cut clear of each row it shares blocks with, on the side of the block it keeps, the larger part first", () => {
  const box = { min: { x: 0, y: 60, z: 0 }, max: { x: 20, y: 70, z: 10 } };
  const keep = { x: 10, y: 64, z: 5 };
  const row = (x0: number, x1: number, z0: number, z1: number) => ({ min: { x: x0, y: 0, z: z0 }, max: { x: x1, y: 80, z: z1 } });
  const cut = (x0: number, z0: number, x1: number, z1: number) => ({ min: { x: x0, y: 60, z: z0 }, max: { x: x1, y: 70, z: z1 } });
  assert.deepEqual(boxClearOf(box, keep, [row(21, 30, 0, 10)]), box, "beside, no column shared");
  assert.deepEqual(boxClearOf(box, keep, [row(20, 30, 0, 10)]), cut(0, 0, 19, 10), "east, one column shared");
  assert.deepEqual(boxClearOf(box, keep, [row(-5, 0, 0, 10)]), cut(1, 0, 20, 10), "west");
  assert.deepEqual(boxClearOf(box, keep, [row(0, 20, 9, 30)]), cut(0, 0, 20, 8), "south");
  assert.deepEqual(boxClearOf(box, keep, [row(0, 20, -5, 1)]), cut(0, 2, 20, 10), "north");
  assert.deepEqual(boxClearOf(box, keep, [row(18, 30, 8, 30)]), cut(0, 0, 17, 10), "a corner: 198 columns against 168");
  assert.deepEqual(boxClearOf(box, keep, [row(20, 30, 0, 10), row(-5, 0, 0, 10)]), cut(1, 0, 19, 10), "two rows");
  assert.equal(boxClearOf(box, keep, [row(10, 12, 5, 8)]), null, "the kept block is in the row");
  // Over every column of the box, at the heights `from`..`to` only.
  const layer = (from: number, to: number) => ({ min: { x: -5, y: from, z: -5 }, max: { x: 25, y: to, z: 15 } });
  const heights = (from: number, to: number) => ({ min: { x: 0, y: from, z: 0 }, max: { x: 20, y: to, z: 10 } });
  assert.deepEqual(boxClearOf(box, keep, [layer(71, 80)]), box, "one row above the box: no block shared");
  assert.deepEqual(boxClearOf(box, keep, [layer(50, 59)]), box, "one row below it");
  assert.deepEqual(boxClearOf(box, keep, [layer(70, 80)]), heights(60, 69), "its top row: the part below");
  assert.deepEqual(boxClearOf(box, keep, [layer(50, 60)]), heights(61, 70), "its bottom row: the part above");
  assert.equal(boxClearOf(box, keep, [layer(64, 64)]), null, "a layer through the kept block over every column");
  // East of the kept column, sharing the box's bottom two rows: the part above holds more blocks, but would open the
  // ground under it east of the row, which shares no block with the row.
  const east = { min: { x: 15, y: 50, z: -5 }, max: { x: 30, y: 61, z: 15 } };
  assert.deepEqual(boxClearOf(box, keep, [east]), cut(0, 0, 14, 10), "beside before over or under");
});

