import assert from "node:assert/strict";
import test from "node:test";
import { type SoilRowBlock, soilRowOf } from "./farm-soil-row.js";

const water = { x: 0, y: 64, z: 0 };
const air: SoilRowBlock = { name: "air", open: true, liquid: false };
const wheat: SoilRowBlock = { name: "wheat", open: true, liquid: false };
const shortGrass: SoilRowBlock = { name: "short_grass", open: true, liquid: false };
const kelp: SoilRowBlock = { name: "kelp", open: true, liquid: true };
const waterBlock: SoilRowBlock = { name: "water", open: true, liquid: true };
const dirt: SoilRowBlock = { name: "dirt", open: false, liquid: false };
const farmland: SoilRowBlock = { name: "farmland", open: false, liquid: false };
const grass: SoilRowBlock = { name: "grass_block", open: false, liquid: false };
const stone: SoilRowBlock = { name: "stone", open: false, liquid: false };

/** The blocks of one column by height; a height not listed is not loaded (null). */
const column = (blocks: Record<number, SoilRowBlock | null>) => (y: number) => blocks[y] ?? null;
const soil = (name: string) => name === "dirt" || name === "farmland" || name === "grass_block";
const notSoil = () => false;

test("a non-side cell whose open block sits on soil is one row lower", () => {
  const cell = { x: 3, z: 0 };
  assert.equal(soilRowOf(cell, water, column({ 64: air, 63: dirt }), soil), 63);
  assert.equal(soilRowOf(cell, water, column({ 64: wheat, 63: farmland }), soil), 63);
  assert.equal(soilRowOf(cell, water, column({ 64: shortGrass, 63: grass }), soil), 63);
  // Just outside the side cells: the diagonal and distance 2 are not side cells.
  const overDirt = column({ 64: air, 63: dirt });
  assert.equal(soilRowOf({ x: 2, z: 0 }, water, overDirt, soil), 63);
  assert.equal(soilRowOf({ x: 1, z: 1 }, water, overDirt, soil), 63);
  assert.equal(soilRowOf({ x: -1, z: -1 }, water, overDirt, soil), 63);
});

test("a non-side cell stays at the water's row when the block there is solid, liquid or not soil", () => {
  const cell = { x: 3, z: 0 };
  assert.equal(soilRowOf(cell, water, column({ 64: dirt, 63: dirt }), soil), 64);
  assert.equal(soilRowOf(cell, water, column({ 64: air, 63: stone }), soil), 64);
  assert.equal(soilRowOf(cell, water, column({ 64: waterBlock, 63: dirt }), soil), 64);
  assert.equal(soilRowOf(cell, water, column({ 64: kelp, 63: dirt }), soil), 64);
  assert.equal(soilRowOf(cell, water, column({ 64: air, 63: air }), soil), 64);
});

test("a block the caller's isSoil refuses keeps the cell at the water's row", () => {
  assert.equal(soilRowOf({ x: 3, z: 0 }, water, column({ 64: air, 63: dirt }), notSoil), 64);
});

test("a cell whose needed block is not loaded has no row", () => {
  const cell = { x: 3, z: 0 };
  assert.equal(soilRowOf(cell, water, column({ 64: null }), soil), null);
  assert.equal(soilRowOf(cell, water, column({ 64: air, 63: null }), soil), null);
});

test("the water cell and its four side cells are at the water's row", () => {
  assert.equal(soilRowOf({ x: 0, z: 0 }, water, column({ 64: air, 63: dirt }), soil), 64);
  assert.equal(soilRowOf({ x: 1, z: 0 }, water, column({ 64: air, 63: dirt }), soil), 64);
  assert.equal(soilRowOf({ x: -1, z: 0 }, water, column({ 64: air, 63: dirt }), soil), 64);
  assert.equal(soilRowOf({ x: 0, z: 1 }, water, column({ 64: air, 63: dirt }), soil), 64);
  assert.equal(soilRowOf({ x: 0, z: -1 }, water, column({ 64: air, 63: dirt }), soil), 64);
});
