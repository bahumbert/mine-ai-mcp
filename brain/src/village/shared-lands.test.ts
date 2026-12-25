import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { situationParts } from "../prompt-parts.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { livesWith } from "./shared-lands.ts";

/** A house claim whose door stands at `x` (on the z = 0 line, y 64), with the given sign lines and dimension. */
function claim(owner: string, x: number | undefined, lines: readonly string[] = [owner, "keep out"], dimension = "minecraft:overworld"): SignClaimFact {
  const door: Position | undefined = x === undefined ? undefined : { x, y: 64, z: 0 };
  return {
    owner, kind: "structure", pending: false, dimension,
    min: { x: (x ?? 0) - 2, y: 64, z: -2 }, max: { x: (x ?? 0) + 2, y: 70, z: 2 }, sign: { x: (x ?? 0) - 3, y: 65, z: 0 },
    lines: [...lines], ...(door === undefined ? {} : { door }),
  };
}

/** The other owners the map gives a claim, or none when the claim has no entry. */
const livesOf = (claims: readonly SignClaimFact[], target: SignClaimFact): readonly string[] => livesWith(claims).get(target) ?? [];

/** Two houses, Theo's door at x 0 and Dirk's at `dirkX`: the lives-with each gets, by the two signs' lines. */
const PAIRS: readonly { readonly title: string; readonly dirkX: number; readonly dirkLines: readonly string[]; readonly theo: readonly string[]; readonly dirk: readonly string[] }[] = [
  { title: "two houses that touch are one land with no sign naming it", dirkX: 21, dirkLines: ["Dirk", "keep out"], theo: ["Dirk"], dirk: ["Theo"] },
  { title: "two houses that overlap are one land", dirkX: 5, dirkLines: ["Dirk", "keep out"], theo: ["Dirk"], dirk: ["Theo"] },
  { title: "two houses 26 blocks apart are one land when a sign names the other's owner", dirkX: 47, dirkLines: ["Dirk", "come to Theo"], theo: ["Dirk"], dirk: ["Theo"] },
  { title: "two houses 26 blocks apart with no sign naming the other are not one land", dirkX: 47, dirkLines: ["Dirk", "keep out"], theo: [], dirk: [] },
  { title: "two houses 30 blocks apart are one land when a sign names the other's owner (the reach edge)", dirkX: 51, dirkLines: ["Dirk", "Theo's yard"], theo: ["Dirk"], dirk: ["Theo"] },
  { title: "two houses 31 blocks apart are not one land even when a sign names the other's owner (past the reach)", dirkX: 52, dirkLines: ["Dirk", "Theo's yard"], theo: [], dirk: [] },
];

for (const row of PAIRS) {
  test(row.title, () => {
    const theo = claim("Theo", 0, ["Theo", "keep out"]);
    const dirk = claim("Dirk", row.dirkX, [...row.dirkLines]);
    assert.deepEqual(livesOf([theo, dirk], theo), row.theo);
    assert.deepEqual(livesOf([theo, dirk], dirk), row.dirk);
  });
}

test("a chain of three touching houses is one land: the first lists both others", () => {
  const theo = claim("Theo", 0);
  const dirk = claim("Dirk", 21);
  const ada = claim("Ada", 42);
  assert.deepEqual(livesOf([theo, dirk, ada], theo), ["Ada", "Dirk"]);
  assert.deepEqual(livesOf([theo, dirk, ada], ada), ["Dirk", "Theo"]);
});

test("one owner's two houses are one land with nobody else on it", () => {
  const theo = claim("Theo", 0);
  const theoAgain = claim("Theo", 21);
  assert.deepEqual(livesOf([theo, theoAgain], theo), []);
  assert.deepEqual(livesOf([theo, theoAgain], theoAgain), []);
});

test("houses in another dimension are never one land", () => {
  const theo = claim("Theo", 0);
  const dirk = claim("Dirk", 21, ["Dirk", "keep out"], "minecraft:the_nether");
  assert.deepEqual(livesOf([theo, dirk], theo), []);
  assert.deepEqual(livesOf([theo, dirk], dirk), []);
});

test("a claim without a door has no entry, and it is not joined to a land", () => {
  const theo = claim("Theo", 0);
  const doorless = claim("Dirk", undefined, ["Dirk", "Theo"]);
  const map = livesWith([theo, doorless]);
  assert.equal(map.has(doorless), false, "no entry for a claim without a door");
  assert.deepEqual(map.get(theo), [], "the doorless claim is not counted as a neighbour");
});

test("a claim alone on its ground has no other owners", () => {
  const theo = claim("Theo", 0);
  assert.deepEqual(livesOf([theo], theo), []);
});

test("an owner's name in two cases is one owner: not shown living with themself, listed once", () => {
  const theo = claim("Theo", 0);
  assert.deepEqual(livesOf([theo, claim("theo", 21)], theo), []);
  assert.deepEqual(livesOf([theo, claim("Dirk", 21), claim("dirk", 42)], theo), ["Dirk"]);
});

test("unnamed houses are one land from 4 shared blocks of side, not from 3", () => {
  const theo = claim("Theo", 0);
  const at = (z: number): SignClaimFact => ({ ...claim("Dirk", 21), door: { x: 21, y: 64, z } });
  assert.deepEqual(livesOf([theo, at(17)], theo), ["Dirk"]);
  assert.deepEqual(livesOf([theo, at(18)], theo), []);
});

test("a claim whose door lies in a warehouse plot is no home: the prompt says nobody lives with the house beside it", () => {
  const theo = claim("Theo", 0);
  const dirk = claim("Dirk", 17);
  const centre = { x: 17, y: 64, z: 0 };
  const warehouse: ProtectedArea = { regionId: 1, label: "Dirk's warehouse", owner: "Dirk", ...plotBox("warehouse", centre), plot: { kind: "warehouse", centre }, landId: 1, village: true };
  const claimsLine = (areas: readonly ProtectedArea[]): string =>
    situationParts(new FakeRuntime().snapshot, "idle", [], { areas, self: "Ada", claims: [theo, dirk] }, []).find((part) => part.key === "claims")!.render(0);
  assert.match(claimsLine([]), /lives with/u, "with no warehouse row the two houses are one land");
  assert.doesNotMatch(claimsLine([warehouse]), /lives with/u);
});

test("the first house's sign naming the second joins them too", () => {
  const theo = claim("Theo", 0, ["Theo", "with Dirk"]);
  assert.deepEqual(livesOf([theo, claim("Dirk", 47)], theo), ["Dirk"]);
});
