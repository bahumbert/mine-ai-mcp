// check-reads: tests/minecraft/scenarios/build/small-home-taken.yaml
// The taken-spot scene's geometry and its witnesses, with no server: the scene fills exactly the 18 wall cells of the small home
// at its door (read from the scene's own params) with cobblestone, and each witness names what it found when it fails. The scene
// itself runs on the real server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { cellText, homeOf, type Home } from "./home-scene.ts";
import { bagFailure, pickaxeFailure, takenStepFailure, takenWallCells, wallChangeFailure, wallWitnessFailure } from "./small-home-taken.ts";

interface SceneYaml {
  readonly geometry: readonly { readonly fill?: { readonly block: string; readonly from: readonly number[]; readonly to: readonly number[] } }[];
  readonly params: { readonly template: string; readonly door: { readonly x: number; readonly y: number; readonly z: number }; readonly facing: string };
}

const SCENE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/build/small-home-taken.yaml");
const sceneYaml = parse(readFileSync(SCENE, "utf8")) as SceneYaml;
const home = homeOf(sceneYaml.params.template, sceneYaml.params.door, sceneYaml.params.facing as Home["facing"]);
const walls = takenWallCells(home);
const wallNames = new Set(walls.map(cellText));
const cobblestone = walls.map(() => ({ loaded: true, name: "cobblestone" }));

/** Every cell of an inclusive `fill` box, as `x y z` (the form `cellText` gives). */
function cellsOfFill(from: readonly number[], to: readonly number[]): string[] {
  const cells: string[] = [];
  for (let x = from[0]!; x <= to[0]!; x++) for (let y = from[1]!; y <= to[1]!; y++) for (let z = from[2]!; z <= to[2]!; z++) cells.push(`${x} ${y} ${z}`);
  return cells;
}

test("the scene fills exactly the 18 wall cells of the small home at its door with cobblestone", () => {
  const filled = sceneYaml.geometry
    .filter((row) => row.fill?.block === "cobblestone")
    .flatMap((row) => cellsOfFill(row.fill!.from, row.fill!.to));
  assert.equal(filled.length, 18, "each wall cell is filled once");
  assert.deepEqual([...filled].sort(), walls.map(cellText).sort());
});

test("the wall witness passes when every wall cell holds cobblestone and names the first one that does not", () => {
  assert.equal(wallWitnessFailure(walls, cobblestone), null);
  const dirtAndAir = cobblestone.map((read, index) => index === 4 ? { loaded: true, name: "dirt" } : index === 10 ? { loaded: true, name: "air" } : read);
  assert.equal(wallWitnessFailure(walls, dirtAndAir), "witness walls: the wall cell -2 -60 8 holds dirt, not cobblestone");
  const unloaded = cobblestone.map((read, index) => index === 0 ? { loaded: false, name: "air" } : read);
  assert.equal(wallWitnessFailure(walls, unloaded), "witness walls: the wall cell -1 -60 6 is not loaded");
});

test("the wall change witness names a wall cell that the step digs or builds over, and not the door cell beside it", () => {
  assert.equal(wallChangeFailure(wallNames, walls[0]!, "air"), "witness walls: the wall cell -1 -60 6 held air during the step, not cobblestone");
  assert.equal(wallChangeFailure(wallNames, walls[0]!, "cobblestone"), null);
  assert.equal(wallChangeFailure(wallNames, { x: 0, y: -60, z: 6 }, "air"), null);
});

test("the pickaxe precondition passes with an iron pickaxe carried and names its absence", () => {
  assert.equal(pickaxeFailure([{ name: "iron_shovel" }, { name: "iron_pickaxe" }]), null);
  assert.equal(pickaxeFailure([{ name: "iron_shovel" }]), "no iron_pickaxe in the bag");
});

test("the step witness wants a failed step whose detail says a house already stands", () => {
  assert.equal(takenStepFailure("failed", "a house already stands at 0 -60 6: nothing was dug or built there"), null);
  assert.match(takenStepFailure("done", "your small home at 0 -60 6") ?? "", /witness step: the build ended done, not failed/);
  assert.match(takenStepFailure("failed", "out of reach") ?? "", /does not say "a house already stands at"/);
});

test("the bag witness wants the 26 full blocks of the bag, the pickaxe and the other items aside", () => {
  const bag = [
    { name: "iron_shovel", count: 1 },
    { name: "iron_pickaxe", count: 1 },
    { name: "dirt", count: 12 },
    { name: "cobblestone", count: 8 },
    { name: "netherrack", count: 6 },
  ];
  assert.equal(bagFailure(bag), null);
  const lessOne = bag.map((item) => item.name === "netherrack" ? { ...item, count: 5 } : item);
  const moreOne = bag.map((item) => item.name === "netherrack" ? { ...item, count: 7 } : item);
  assert.equal(bagFailure(lessOne), "witness bag: the bot holds 25 of its 26 blocks");
  assert.equal(bagFailure(moreOne), "witness bag: the bot holds 27 of its 26 blocks");
});
