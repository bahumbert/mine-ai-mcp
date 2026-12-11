// Tests of the home's detail in the places list (plan 2026-12-11-l5-home-record Task 4): its temporary parts, its bed and its chests inside its box.
import assert from "node:assert/strict";
import test from "node:test";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot, KnownContainer } from "../runtime-client.ts";
import { homeDetail } from "./home-view.ts";

type Respawn = BotSnapshot["respawn"];

const DOOR = { x: 0, y: 64, z: 2 };
const BOX = { min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 } };
const finishedHome: HomeRecord = {
  name: "the small medieval house you built",
  door: DOOR,
  facing: "north",
  dimension: "overworld",
  ...BOX,
  house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {}, dimension: "overworld" },
};
const temporaryHome: HomeRecord = { ...finishedHome, house: { ...finishedHome.house, materials: { wall: "cobblestone", window: "air", roof: "oak_planks" } } };
const DOOR_TEXT = "door 0 64 2 facing north";
const chest = (x: number, slotCount: number | null, usedSlots: number): KnownContainer => ({ x, y: 64, z: 4, blockName: "chest", slotCount, usedSlots });

test("the bed clause: a bed respawn point inside the house's box is the home's bed; any other respawn is no bed", () => {
  const bed = (position: { x: number; y: number; z: number }): Respawn => ({ kind: "bed", position, distance: 3 });
  const cases: [string, Respawn | undefined, string][] = [
    ["a bed inside the box", bed({ x: 0, y: 64, z: 3 }), "; your bed there is your respawn point"],
    ["a bed on the far corner of the box", bed(BOX.max), "; your bed there is your respawn point"],
    ["a bed one block past the box", bed({ x: BOX.max.x + 1, y: 64, z: 3 }), "; no bed there is known as your respawn point"],
    ["world spawn inside the box", { kind: "world_spawn", position: { x: 0, y: 64, z: 3 }, distance: 912 }, "; no bed there is known as your respawn point"],
    ["last wake inside the box", { kind: "last_wake", position: { x: 0, y: 64, z: 3 }, distance: 4 }, "; no bed there is known as your respawn point"],
    ["no respawn point", null, "; no bed there is known as your respawn point"],
    ["respawn not read yet", undefined, ""],
  ];
  for (const [name, respawn, clause] of cases) {
    assert.equal(homeDetail(finishedHome, respawn, null), `${DOOR_TEXT}${clause}`, name);
  }
});

test("the chest clause counts the chests inside the box: slots used of the slots known, never-opened ones named", () => {
  const cases: [string, KnownContainer[] | null, string][] = [
    ["two inside and one outside", [chest(0, 27, 5), chest(1, 27, 4), chest(9, 27, 27)], "; chests there: 2 (9 of 54 slots used)"],
    ["one never opened and one opened", [chest(0, null, 0), chest(1, 27, 5)], "; chests there: 2 (5 slots used, 1 never opened)"],
    ["only one outside the box", [chest(9, 27, 5)], "; no chest there"],
    ["no chest at all", [], "; no chest there"],
    ["chests not read yet", null, ""],
  ];
  for (const [name, chests, clause] of cases) {
    assert.equal(homeDetail(finishedHome, undefined, chests), `${DOOR_TEXT}${clause}`, name);
  }
});

test("the temporary clause names each temporary part in build order with its block, air named open; a finished home has none", () => {
  assert.equal(homeDetail(temporaryHome, undefined, null), `${DOOR_TEXT}; temporary: wall cobblestone, roof oak_planks, window open`);
  assert.equal(homeDetail(finishedHome, undefined, null), DOOR_TEXT);
});

test("the home's detail puts the temporary clause, the bed and the chests in that order", () => {
  const bedInside: Respawn = { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 };
  assert.equal(
    homeDetail(temporaryHome, bedInside, [chest(0, 27, 5), chest(1, 27, 4)]),
    `${DOOR_TEXT}; temporary: wall cobblestone, roof oak_planks, window open; your bed there is your respawn point; chests there: 2 (9 of 54 slots used)`,
  );
});
