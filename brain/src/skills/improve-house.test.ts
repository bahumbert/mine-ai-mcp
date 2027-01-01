// improve_house given a list with parts that are not temporary: it swaps the others and says which were not (spec D4b).
import assert from "node:assert/strict";
import test from "node:test";
import { BUILD_ROLES, type BlockRole } from "../building/blueprint.ts";
import type { KnownPlace } from "../mind.ts";
import { runStep } from "../skills.ts";
import { DEFAULT_POLICY, FakeRuntime, SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

type House = NonNullable<KnownPlace["house"]>;

const DOOR = { x: 0, y: 64, z: 2 };
const CLASSIC: House = { size: "small", style: "medieval", door: DOOR, facing: "north", materials: { wall: "dirt", roof: "dirt" } };
const NOT_WALL_OR_ROOF = BUILD_ROLES.filter((role) => role !== "wall" && role !== "roof");
const LEFT = `; ${NOT_WALL_OR_ROOF.join(", ")} are not temporary: left as they are`;

/** One improve_house step on `house`, remembered as the step leaves it; `arrange` sets up the fake first. */
function improver(house: House, inventory: readonly { name: string; count: number }[], arrange: (runtime: FakeRuntime) => void = () => undefined) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory, policy: DEFAULT_POLICY };
  arrange(runtime);
  let place: KnownPlace | null = { name: "the house you built", detail: "a house", own: true, house };
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => place, remember: (next) => { place = next; } });
  return { runtime, improve: (roles?: readonly BlockRole[]) => runStep({ skill: "improve_house", ...(roles !== undefined && { roles: [...roles] }) }, context) };
}

const detailOf = (result: Awaited<ReturnType<typeof runStep>>) => ("detail" in result ? result.detail : result.status);

const CASES = [
  { what: "done", inventory: SMALL_MEDIEVAL_HOUSE, status: "done", arrange: undefined },
  { what: "missing blocks", inventory: SMALL_MEDIEVAL_HOUSE.filter(({ name }) => !name.startsWith("spruce")), status: "failed", arrange: undefined },
  { what: "no way there", inventory: SMALL_MEDIEVAL_HOUSE, status: "failed", arrange: (runtime: FakeRuntime) => { runtime.snapshot = { ...runtime.snapshot, position: { x: 30.5, y: 64, z: 0.5 } }; runtime.failNext.navigate = { error: "[NO_PATH] no way" }; } },
] as const;

for (const { what, inventory, status, arrange } of CASES) {
  test(`all ten parts named with wall and roof temporary, ${what}: as naming those two, and the other eight told`, async () => {
    const two = improver(CLASSIC, inventory, arrange);
    const expected = await two.improve(["wall", "roof"]);
    assert.equal(expected.status, status, JSON.stringify(expected));
    const ten = improver(CLASSIC, inventory, arrange);
    const result = await ten.improve(BUILD_ROLES);
    assert.deepEqual(result, { ...expected, detail: `${detailOf(expected)}${LEFT}` });
    assert.deepEqual(builds(ten.runtime), builds(two.runtime));
    // The next step sees what the first one did: only a done swap leaves nothing temporary.
    assert.equal(detailOf(await ten.improve()) === "you have no temporary house of your own to improve", status === "done");
  });
}

test("a small home's temporary door is swapped when all ten parts are named", async () => {
  const house: House = { template: "small-home-europe", family: "europe", door: DOOR, facing: "north", materials: { door: "birch_door" }, starter: true, hung: true, claim: { position: { x: 1, y: 65, z: 1 }, facing: "north", attach: "wall", placed: true } };
  const { runtime, improve } = improver(house, [{ name: "oak_door", count: 2 }], (fake) => {
    fake.walkOnNavigate = true;
    fake.placesBuiltBlocks();
    fake.blockTags = { birch_door: ["doors"], oak_door: ["doors"] };
    fake.world.set("0,64,2", "birch_door");
    fake.world.set("0,65,2", "birch_door");
  });
  const result = await improve(BUILD_ROLES);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.world.get("0,64,2"), "oak_door");
  assert.ok(detailOf(result).endsWith(`; ${BUILD_ROLES.filter((role) => role !== "door").join(", ")} are not temporary: left as they are`), detailOf(result));
});
