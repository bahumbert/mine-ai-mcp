import assert from "node:assert/strict";
import test from "node:test";
import {
  type DeathRecord,
  type NothingLostReason,
  PILE_SCAN_RADIUS,
  itemsLostAtDeath,
  nearestPileWithin,
  nothingLostReason,
  pileToRecover,
  pilesToRecover,
} from "./death-loss.js";

const HERE = { x: 0, y: 64, z: 0 };

/** A death in the overworld at the bot's feet, with one `a` stack carried and one `a` stack lost. */
function death(patch: Partial<DeathRecord> = {}): DeathRecord {
  return {
    dimension: "overworld",
    position: { ...HERE },
    observedAt: "t-last",
    worldTicksAgo: 100,
    carried: [{ item: "a", count: 2 }],
    ...patch,
  };
}

/** A death whose carried list was not recorded at all (an old payload). */
function unknownCarried(patch: Partial<DeathRecord> = {}): DeathRecord {
  const { carried: _carried, ...rest } = death(patch);
  return rest;
}

const EMPTY: { name: string; count: number }[] = [];
const HAS_ALL_A = [{ name: "a", count: 2 }];
const at = (x: number, y = 64, z = 0) => ({ x, y, z });

test("itemsLostAtDeath: what is missing per kind, largest first; an unrecorded carried list is unknown", () => {
  const cases: [string, DeathRecord["carried"], { name: string; count: number }[], [string, number][] | null][] = [
    ["an unrecorded carried list (null)", null, EMPTY, null],
    ["an unrecorded carried list (undefined)", undefined, EMPTY, null],
    ["nothing carried", [], EMPTY, []],
    ["a full return", [{ item: "a", count: 2 }], HAS_ALL_A, []],
    ["one missing item", [{ item: "a", count: 2 }], [{ name: "a", count: 1 }], [["a", 1]]],
    ["two kinds, largest first", [{ item: "a", count: 4 }, { item: "b", count: 1 }], [{ name: "a", count: 1 }], [["a", 3], ["b", 1]]],
    ["stacks of one kind added up", [{ item: "a", count: 2 }, { item: "a", count: 2 }], EMPTY, [["a", 4]]],
  ];
  for (const [label, carried, inventory, expected] of cases) {
    assert.deepEqual(itemsLostAtDeath(carried, inventory), expected, label);
  }
});

test("nothingLostReason: why a death left no pile, or null when it may still have one", () => {
  const cases: [string, DeathRecord, { name: string; count: number }[], NothingLostReason | null][] = [
    ["carried nothing", death({ carried: [] }), EMPTY, "carried_nothing"],
    ["everything back", death(), HAS_ALL_A, "came_back"],
    ["came back before checked", death({ pileChecked: true }), HAS_ALL_A, "came_back"],
    ["site already checked", death({ pileChecked: true }), EMPTY, "checked"],
    ["lost and not checked", death(), EMPTY, null],
    ["carried list unrecorded", unknownCarried(), EMPTY, null],
  ];
  for (const [label, last, inventory, expected] of cases) {
    assert.equal(nothingLostReason(last, inventory), expected, label);
  }
});

test("pileToRecover: a lost last death is the pile, however far away (no trip limit on the last)", () => {
  const last = death({ position: at(5000) });
  assert.deepEqual(pileToRecover(last, [last], EMPTY, HERE, "overworld"), { pile: last, beyond: null });
});

test("pileToRecover: an earlier pile exactly at the trip limit (800 blocks) is taken", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const earlier = death({ observedAt: "t-earlier", position: at(800) });
  assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, earlier);
});

test("pileToRecover: an earlier pile one block past the trip limit (801 blocks) is refused and named as beyond", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const earlier = death({ observedAt: "t-earlier", position: at(801) });
  const result = pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld");
  assert.equal(result.pile, null);
  assert.equal(result.beyond, earlier);
});

test("pileToRecover: the newest of two earlier piles is taken, not the nearest", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const newer = death({ observedAt: "t-newer", position: at(300) });
  const older = death({ observedAt: "t-older", position: at(10) });
  assert.equal(pileToRecover(last, [last, newer, older], EMPTY, HERE, "overworld").pile, newer);
});

test("pileToRecover: an earlier death is skipped when checked, when it carried nothing, in another dimension, or as the last death's own entry", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const skipped: [string, DeathRecord][] = [
    ["already checked", death({ observedAt: "t-earlier", position: at(10), pileChecked: true })],
    ["carried nothing", death({ observedAt: "t-earlier", position: at(10), carried: [] })],
    ["another dimension", death({ observedAt: "t-earlier", position: at(10), dimension: "the_nether" })],
    ["the last death's own entry", death({ observedAt: "t-last", position: at(10) })],
  ];
  for (const [label, earlier] of skipped) {
    assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, null, label);
  }
});

test("pileToRecover: an earlier pile is taken whatever its carried record, its namespace prefix or its age", () => {
  const cases: [string, DeathRecord, string][] = [
    ["an unrecorded carried list", unknownCarried({ observedAt: "t-earlier", position: at(10) }), "overworld"],
    ["a minecraft:-prefixed death dimension", death({ observedAt: "t-earlier", position: at(10), dimension: "minecraft:overworld" }), "overworld"],
    ["a minecraft:-prefixed bot dimension", death({ observedAt: "t-earlier", position: at(10) }), "minecraft:overworld"],
    ["100 ticks old", death({ observedAt: "t-earlier", position: at(10), worldTicksAgo: 100 }), "overworld"],
    ["50000 ticks old", death({ observedAt: "t-earlier", position: at(10), worldTicksAgo: 50_000 }), "overworld"],
  ];
  for (const [label, earlier, botDimension] of cases) {
    const last = death({ carried: [], worldTicksAgo: earlier.worldTicksAgo });
    assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, botDimension).pile, earlier, label);
  }
});

test("pileToRecover: what is back in the inventory is no pile, for the last death and for an earlier one", () => {
  const back = [{ name: "a", count: 2 }];
  const earlier = death({ observedAt: "e", position: at(10), carried: [{ item: "b", count: 1 }] });
  const olderBack = death({ observedAt: "o", position: at(20) });
  assert.equal(pileToRecover(death(), [earlier], back, HERE, "overworld").pile, earlier);
  assert.equal(pileToRecover(death({ carried: [] }), [olderBack], back, HERE, "overworld").pile, null);
});

test("pileToRecover: the trip limit is measured from the bot, not from the last death", () => {
  const last = death({ carried: [], position: at(2000) });
  const earlier = death({ observedAt: "e", position: at(10) });
  assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, earlier);
});

test("pileToRecover: the trip limit is a 3-D distance", () => {
  const earlier = death({ observedAt: "e", position: at(800, 65) });
  assert.equal(pileToRecover(death({ carried: [] }), [earlier], EMPTY, HERE, "overworld").pile, null);
});

test("pileToRecover: beyond is the newest far pile, and none once a nearer older pile is found", () => {
  const far1 = death({ observedAt: "f1", position: at(900) });
  const far2 = death({ observedAt: "f2", position: at(1000) });
  const near = death({ observedAt: "n", position: at(10) });
  const none = death({ carried: [] });
  assert.deepEqual(pileToRecover(none, [far1, far2], EMPTY, HERE, "overworld"), { pile: null, beyond: far1 });
  assert.deepEqual(pileToRecover(none, [far1, near], EMPTY, HERE, "overworld"), { pile: near, beyond: null });
});

test("the pickup scan radius around one pile is 16 blocks", () => {
  assert.equal(PILE_SCAN_RADIUS, 16);
});

// Dirk's deaths (vg7f): 512 -1722 is the last, 505 -1734 lies 13.9 blocks from it (one pile), 473 -1746 another.
const DIRK_FROM = at(500, 64, -1730);
function dirkDeaths(lastCarried: DeathRecord["carried"]) {
  const last = death({ observedAt: "t-3", position: at(512, 64, -1722), carried: lastCarried });
  const middle = death({ observedAt: "t-2", position: at(505, 64, -1734) });
  const first = death({ observedAt: "t-1", position: at(473, 64, -1746) });
  return { last, middle, first, recent: [last, middle, first] };
}

test("pilesToRecover: a pile within 16 blocks of a newer one is dropped; the piles stay newest first", () => {
  const { last, first, recent } = dirkDeaths([{ item: "a", count: 2 }]);
  assert.deepEqual(pilesToRecover(last, recent, EMPTY, DIRK_FROM, "overworld"), [last, first]);
});

test("pilesToRecover: when the last death left no pile, its older neighbour is the kept one of the group", () => {
  const { middle, first, recent, last } = dirkDeaths([]);
  assert.deepEqual(pilesToRecover(last, recent, EMPTY, DIRK_FROM, "overworld"), [middle, first]);
});

test("pilesToRecover: a checked pile is absent, and the last death is absent when another dimension holds it", () => {
  const { last, first, recent } = dirkDeaths([{ item: "a", count: 2 }]);
  const checked = recent.map(death => death === first ? { ...death, pileChecked: true } : death);
  assert.deepEqual(pilesToRecover(last, checked, EMPTY, DIRK_FROM, "overworld"), [last]);
  assert.deepEqual(pilesToRecover(last, recent, EMPTY, DIRK_FROM, "the_nether"), []);
});

test("pilesToRecover: each side of the merge radius and of the trip limit; the last death has no limit", () => {
  const last = death({ observedAt: "t-3", position: at(0) });
  const pile = (observedAt: string, x: number) => death({ observedAt, position: at(x) });
  const cases: [string, DeathRecord[], number[]][] = [
    ["16 blocks from a newer pile joins it", [pile("t-2", 16)], [0]],
    ["17 blocks is its own pile", [pile("t-2", 17)], [0, 17]],
    ["only a kept pile absorbs", [pile("t-2", 14), pile("t-1", 28)], [0, 28]],
    ["800 blocks from the bot is listed", [pile("t-2", 800)], [0, 800]],
    ["801 is not", [pile("t-2", 801)], [0]],
  ];
  for (const [label, earlier, kept] of cases) {
    assert.deepEqual(pilesToRecover(last, [last, ...earlier], EMPTY, HERE, "overworld").map(d => d.position.x), kept, label);
  }
  const far = death({ observedAt: "t-3", position: at(5000) });
  assert.deepEqual(pilesToRecover(far, [far], EMPTY, HERE, "overworld").map(d => d.position.x), [5000], "the last death has no limit");
});

test("nearestPileWithin: the nearest pile within the scan radius of a point, else none", () => {
  const { last, first } = dirkDeaths([{ item: "a", count: 2 }]);
  const piles = [last, first];
  assert.equal(nearestPileWithin(piles, at(510, 64, -1720)), last, "2.8 blocks from the last death");
  assert.equal(nearestPileWithin(piles, at(473, 64, -1730)), first, "exactly 16 blocks from the earlier pile");
  assert.equal(nearestPileWithin(piles, at(473, 64, -1729)), null, "17 blocks from the earlier pile");
  const near = death({ observedAt: "t-near", position: at(0) });
  const far = death({ observedAt: "t-far", position: at(20) });
  assert.equal(nearestPileWithin([near, far], at(14)), far, "both within 16: the nearer, not the first");
});
