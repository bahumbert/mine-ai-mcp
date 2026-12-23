// Standing stations at home: a furnace another stranger's items fill is passed over for the next one, up to 4 tried.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../navigation/index.js";
import { craftingBot } from "../test-support/crafting.js";
import { createFakeClock, type FakeClock } from "../test-support/fake-bot/index.js";
import { setHomePlot } from "../test-support/home-plot.js";
import { serverPacedWallMs } from "../world/world-age.js";
import type { ActionContext, ActionResult } from "./action.js";
import { WINDOW_OPEN_TICKS } from "./open-window.js";
import { useTemporaryWorkstation, workstationOperations, type WorkstationOperations } from "./temporary-workstation.js";

const failure = (error: string): ActionResult => ({ status: "failed", error });
const succeeded = async (): Promise<ActionResult> => ({ status: "succeeded" });

interface HomeFurnace {
  readonly x: number;
  readonly z: number;
  /** Its input slot holds raw iron: the furnace is not empty. */
  readonly full: boolean;
}

interface HomeOptions {
  /** Stone cells that hide a station from the bot's place. */
  readonly walls?: readonly string[];
  /** Every walk ends short, where the bot stands. */
  readonly walk?: "stopped";
  /** Further cells of the world (a crafting table, say). */
  readonly cells?: Readonly<Record<string, string>>;
  readonly ticksPerSecond?: number;
}

/**
 * A bot at (-3.5, 64, 0.5) in the home plot centred (1, 64, 0), with furnaces at `furnaces`, whose windows are the shared
 * fake's own. Its walk moves the bot to (3.5, 64, 1.5), where the furnace at (4, 64, 0) is in sight. `opened` lists each
 * furnace the bot used, in order.
 */
function homeFurnaces(clock: FakeClock, furnaces: readonly HomeFurnace[], options: HomeOptions = {}) {
  const cells: Record<string, string> = { ...options.cells };
  for (const { x, z } of furnaces) cells[`${x},64,${z}`] = "furnace";
  for (const cell of options.walls ?? []) cells[cell] = "stone";
  const { bot, harness } = craftingBot({}, false, [], { clock, cells, server: { ticksPerSecond: options.ticksPerSecond ?? 20 } });
  bot.entity.position = new Vec3(-3.5, 64, 0.5);
  setHomePlot(bot, new Vec3(1, 64, 0));
  for (const { x, z, full } of furnaces) {
    if (full) harness.windows.setContainerStacks(`${x},64,${z}`, [{ slot: 0, name: "raw_iron", count: 2 }]);
  }
  const opened = () =>
    harness.server.packets.flatMap(({ name, data }) => {
      if (name !== "block_place") return [];
      const { location } = data as { location: Vec3 };
      return [`${location.x},${location.z}`];
    });
  const navigation = {
    navigate: async () => {
      if (options.walk === "stopped") return { status: "stopped", reason: "no path", elapsedMs: 1 };
      bot.entity.position = new Vec3(3.5, 64, 1.5);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  return { bot, harness, opened, operations: workstationOperations(bot, navigation) };
}

/** One temporary-workstation call, the fake clock driven until it ends. */
function useStanding(
  clock: FakeClock,
  home: { bot: Parameters<typeof useTemporaryWorkstation>[0]; operations: WorkstationOperations },
  name: "furnace" | "crafting_table" = "furnace",
  context: ActionContext = { signal: new AbortController().signal },
) {
  return clock.settle(useTemporaryWorkstation(home.bot, name, context, home.operations, succeeded, failure), 30_000);
}

/** Stone cells that hide a station at (4, 64, 0) from the bot at (-3.5, 64, 0.5): a wall across x = 2 at z -1..1. */
const WALL_BEFORE_FAR_STATION = [-1, 0, 1].flatMap((z) => [64, 65].map((y) => `2,${y},${z}`));

// Reading a standing furnace waits on the server (its window): both rates.
for (const ticksPerSecond of [20, 10]) {
  test(`a full furnace nearest the bot is passed over for the empty one at home that is in sight (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const home = homeFurnaces(clock, [{ x: -2, z: 0, full: true }, { x: 4, z: 0, full: false }], { ticksPerSecond });

    const result = await useStanding(clock, home);

    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
    assert.deepEqual(result.workstation?.position, { x: 4, y: 64, z: 0 });
    assert.deepEqual(home.opened(), ["-2,0", "4,0"]);
    assert.equal(home.bot.currentWindow, null, "each window read is closed again");
  });

  test(`the list stops at 4 furnaces tried: the empty one fourth is used, the empty one fifth is not reached (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const threeFullThenAnEmptyFurnace = [
      { x: -2, z: 0, full: true },
      { x: -1, z: 0, full: true },
      { x: 0, z: 0, full: true },
      { x: 4, z: 0, full: false },
    ];
    const fourTried = await useStanding(clock, homeFurnaces(clock, threeFullThenAnEmptyFurnace, { ticksPerSecond }));
    assert.equal(fourTried.status, "succeeded", fourTried.status === "succeeded" ? "" : fourTried.error);
    assert.deepEqual(fourTried.workstation?.position, { x: 4, y: 64, z: 0 });

    const fourFullThenAnEmptyFurnace = [...threeFullThenAnEmptyFurnace.slice(0, 3), { x: 1, z: 0, full: true }, { x: 4, z: 0, full: false }];
    const fiveTried = await useStanding(clock, homeFurnaces(clock, fourFullThenAnEmptyFurnace, { ticksPerSecond }));
    assert.equal(fiveTried.status, "failed");
    assert.match(String(fiveTried.error), /^\[WORKSTATION_NOT_CARRIED\]/);
    assert.match(String(fiveTried.error), /\(1, 64, 0\): a furnace holding items\./, "the fourth tried is named");
    assert.doesNotMatch(String(fiveTried.error), /\(4, 64, 0\)/, "the fifth is not tried, so not named");
  });

  test(`a full furnace in sight and an empty one hidden by a wall: the refusal names both, and the hidden one is never opened (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const home = homeFurnaces(clock, [{ x: -2, z: 0, full: true }, { x: 4, z: 0, full: false }], {
      walls: WALL_BEFORE_FAR_STATION,
      walk: "stopped",
      ticksPerSecond,
    });

    const result = await useStanding(clock, home);

    assert.equal(result.status, "failed");
    assert.equal(
      result.error,
      "[WORKSTATION_NOT_CARRIED] No furnace is carried for temporary use. Standing furnace at home not used: (-2, 64, 0): a furnace holding items; (4, 64, 0): the walk to it did not get there. Clear the way to one of them or carry a furnace.",
    );
    assert.deepEqual(home.opened(), ["-2,0"], "a window is opened only on the furnace in sight");
  });

  test(`two full furnaces: an abort while the first is read ends the call, the next call reads both and says why each was not used (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const home = homeFurnaces(clock, [{ x: -2, z: 0, full: true }, { x: -1, z: 0, full: true }], { ticksPerSecond });
    const controller = new AbortController();
    home.bot.on("windowOpen", () => controller.abort(new Error("reflex took the body")));

    await assert.rejects(useStanding(clock, home, "furnace", { signal: controller.signal }), /reflex took the body/);
    assert.deepEqual(home.opened(), ["-2,0"], "the second furnace is not read once the call is aborted");
    assert.equal(home.bot.currentWindow, null, "the window that opened is closed");

    // The reflex is over: the next call reads both furnaces and ends.
    const next = await useStanding(clock, home);
    assert.equal(next.status, "failed");
    assert.equal(
      next.error,
      "[WORKSTATION_NOT_CARRIED] No furnace is carried for temporary use. Standing furnace at home not used: (-2, 64, 0): a furnace holding items; (-1, 64, 0): a furnace holding items. Carry a furnace.",
    );
    assert.deepEqual(home.opened(), ["-2,0", "-2,0", "-1,0"]);
  });
}

test("a standing furnace in sight whose window never opens (the server stopped) is not reported as a walk that failed", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const home = homeFurnaces(clock, [{ x: -2, z: 0, full: false }]);
  home.harness.server.stop();
  const [startedAt, ageAtStart] = [clock.now(), home.bot.time.age];

  const result = await useStanding(clock, home);

  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[WORKSTATION_NOT_CARRIED] No furnace is carried for temporary use. Standing furnace at home not used: (-2, 64, 0): its window did not open. Carry a furnace.",
  );
  // The world age stands still, so the open's paced budget ends by its real-time backstop (`serverPacedWallMs`), not Mineflayer's 20 s.
  assert.equal(home.bot.time.age, ageAtStart);
  const waited = clock.now() - startedAt;
  assert.ok(waited >= serverPacedWallMs(WINDOW_OPEN_TICKS) && waited < serverPacedWallMs(WINDOW_OPEN_TICKS) + 1_000, `answered after ${waited} ms`);
});

test("a standing furnace collected while its window never opens (the server stopped) ends with the bound's message", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const home = homeFurnaces(clock, [{ x: -2, z: 0, full: false }]);
  home.harness.server.stop();
  const operations = workstationOperations(home.bot, {} as unknown as NavigationRuntime);

  const collected = await clock.settle(
    operations.collect("furnace", new Vec3(-2, 64, 0), { signal: new AbortController().signal }).then(() => null, (error: unknown) => error),
    30_000,
  );

  assert.equal((collected as Error).message, `no window within ${WINDOW_OPEN_TICKS} server ticks`);
});

test("a standing crafting table no walk reaches: the refusal does not tell the bot to empty it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const home = homeFurnaces(clock, [], { cells: { "4,64,0": "crafting_table" }, walls: WALL_BEFORE_FAR_STATION, walk: "stopped" });

  const result = await useStanding(clock, home, "crafting_table");

  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[WORKSTATION_NOT_CARRIED] No crafting_table is carried for temporary use. Standing crafting_table at home not used: (4, 64, 0): the walk to it did not get there. Clear the way to one of them or carry a crafting_table.",
  );
});
