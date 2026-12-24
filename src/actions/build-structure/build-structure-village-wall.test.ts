// `village_wall`: a build may stand its wall cells on the outer columns of another member's village plot, and nothing else.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { blockClass, observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { flatWorld } from "../../test-support/navigation.js";
import { placementAt } from "../../test-support/placement-request.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { roomClaim } from "../../test-support/room-claim.js";
import { setSignClaimsProvider, setSignScanner, type SignClaimsReader } from "../../world/claim-provider.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { buildStructure, productionPhysics } from "./build-structure.js";
import { parseBuildStructureRequest } from "./contract.js";

/** Theo's village home plot: its west edge column is x 2, the next one (x 3) is inside. The bot stands west of it. */
const theosHome: ProtectedRegion = protectedRegion({
  regionId: 4, dimension: "overworld", min: { x: 2, y: 60, z: -3 }, max: { x: 8, y: 72, z: 3 }, owner: "Theo", label: "Theo's home",
  plot: { kind: "home", centre: { x: 5, y: 64, z: 0 } }, village: true,
});
/** Cells on the edge of `theosHome`, outside the room of `roomClaim` (x 0-2, z 0-2). */
const EDGE_CELLS: readonly (readonly [number, number, number])[] = [[2, 64, -1], [2, 64, -2]];
const SERVER_ANSWER_MS = 5_000;

const blocks = (cells: readonly (readonly [number, number, number])[], name = "cobblestone") =>
  cells.map(([x, y, z]) => ({ x, y, z, block_name: name }));

/** A bot named Ayla beside Theo's plot, carrying cobblestone, and its builds through the production physics. */
function besideTheosPlot(region: ProtectedRegion = theosHome) {
  const harness = createFakeBot({
    username: "Ayla", position: new Vec3(0.5, 64, -0.5), carried: { cobblestone: 16 }, clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, () => [region]);
  const build = async (input: object) => {
    using _timers = harness.clock.install();
    const request = parseBuildStructureRequest(input);
    const physics = productionPhysics(harness.bot, {} as NavigationRuntime, request);
    return harness.clock.settle(buildStructure(harness.bot, request, {}, physics), SERVER_ANSWER_MS);
  };
  const at = (x: number, y: number, z: number) => harness.world.blockAt(new Vec3(x, y, z))?.name;
  return { ...harness, build, at };
}

/** What a refused start check says of `cells` cells in `region`. */
const refusal = (cells: number) =>
  new RegExp(`^\\[BUILD_PROTECTED_REGION\\] ${cells} cells? .*protected region #4 'Theo's home'`, "u");

test("wall cells on a member's home or farm edge are built with village_wall, refused without it or with a cell inward", async () => {
  for (const kind of ["home", "farm"] as const) {
    const { build, at } = besideTheosPlot({ ...theosHome, plot: { kind, centre: { x: 5, y: 64, z: 0 } } });
    const refused = await build({ blocks: blocks(EDGE_CELLS) });
    assert.match(refused.status === "succeeded" ? "" : refused.error, refusal(2), kind);
    const inward = await build({ blocks: blocks([[2, 64, -1], [3, 64, -1]]), village_wall: true });
    assert.match(inward.status === "succeeded" ? "" : inward.error, refusal(1), `${kind}: a cell inward refuses the whole call`);
    assert.equal(at(2, 64, -1), "air", "nothing was placed");

    const built = await build({ blocks: blocks(EDGE_CELLS), village_wall: true });
    assert.equal(built.status, "succeeded", JSON.stringify(built));
    assert.equal(at(2, 64, -1), "cobblestone");
    assert.equal(at(2, 64, -2), "cobblestone");
  }
});

test("village_wall reads the signs around the bot before it judges the cells", async () => {
  const world = besideTheosPlot();
  // Theo's room is in the claim memory only after the scan the build asks for, once its load has settled. No store
  // thread: the build runs on the fake clock, which must not wait on one.
  const room = { ...roomClaim("Theo"), own: false };
  let scanned = false;
  let held: (typeof room)[] = [];
  setSignClaimsProvider(world.bot, () => ({
    all: () => held,
    settled: async () => { await Promise.resolve(); if (scanned) held = [room]; },
  }) as unknown as SignClaimsReader);
  setSignScanner(world.bot, () => { scanned = true; });
  const refused = await world.build({ blocks: blocks([[2, 64, 1]]), village_wall: true });
  assert.match(refused.status === "succeeded" ? "" : refused.error, refusal(1));
  assert.equal(world.at(2, 64, 1), "air");
});

test("the routes of a village_wall build dig its own edge cells only, and scaffold in none", () => {
  const { bot } = besideTheosPlot();
  const request = parseBuildStructureRequest({ blocks: blocks([[2, 64, -1]], "air"), village_wall: true });
  const movements = productionPhysics(bot, {} as NavigationRuntime, request).movements(new Set());
  const world = flatWorld();
  const torch = observeMineflayerBlock(blockClass(bot).fromStateId(bot.registry.blocksByName.torch!.defaultState, 0));
  const digs = (z: number) => movements.evaluateBreak(torch, { x: 2, y: 64, z }, world).decision.kind !== "prohibited";
  assert.equal(digs(-1), true, "the torch on the named cell is cleared");
  assert.equal(digs(-2), false, "an edge cell the call does not name");
  assert.equal(movements.decidePlace(2, 64, -1, world).kind, "prohibited", "no scaffold on the edge");
});

test("only the placements in the cells a village_wall call names pass the plot edge", async () => {
  const { bot, clock } = besideTheosPlot();
  using _timers = clock.install();
  const request = parseBuildStructureRequest({ blocks: blocks([[2, 64, -1]]), village_wall: true });
  const physics = productionPhysics(bot, {} as NavigationRuntime, request);
  const item = bot.inventory.items()[0]!;
  const unnamed = await clock.settle(physics.place(placementAt(bot, item, new Vec3(2, 64, -2))), SERVER_ANSWER_MS);
  assert.equal(unnamed.kind === "failed" && unnamed.cause, "policy");
  const named = await clock.settle(physics.place(placementAt(bot, item, new Vec3(2, 64, -1))), SERVER_ANSWER_MS);
  assert.equal(named.kind, "placed");
});
