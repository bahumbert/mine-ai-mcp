import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../world/protected-regions.js";
import { protectedRegion } from "../test-support/protected-region.js";
import type { NavigationRuntime } from "../navigation/index.js";
import { craftingBot } from "../test-support/crafting.js";
import { type FakeClock, createFakeClock } from "../test-support/fake-bot/index.js";
import { stoneRoom } from "../test-support/stone-room.js";
import { startOwnPlacement, type OwnPlacement } from "../world/own-placement.js";
import { plotBox } from "../world/plots.js";
import type { NearbyPlacement } from "../world/nearby-placement.js";
import type { WorldBlock } from "../world/placement.js";
import { homePlotAt, type ProtectedRegion } from "../world/protected-regions.js";
import { setHomePlot } from "../test-support/home-plot.js";
import type { ActionResult } from "./action.js";
import {
  formatWorkstation,
  standingStationsAtHome,
  useTemporaryWorkstation,
  workstationOperations,
  type WorkstationOperations,
} from "./temporary-workstation.js";

/** A succeeded answer typed as the action's own result, so the helper's `Evidence` infers from the same type as `failure`. */
const succeeded = (): ActionResult => ({ status: "succeeded" });
const failure = (error: string): ActionResult => ({ status: "failed", error });

/** `clock`: a mocked one the test installs, for a test whose waits for the server (world age, wall bound) run on it. */
function fixture(clock?: FakeClock) {
  const { bot, counts } = craftingBot({ crafting_table: 1 }, false, [], { clock });
  const position = new Vec3(1, 64, 0);
  const block = { name: "crafting_table", position } as WorldBlock;
  const calls: string[] = [];
  // Other cells answer from the fake world, with real block shapes: a walled-in check (enclosedInPlace) reads them.
  const world = bot.blockAt;
  bot.blockAt = ((point: Vec3) => (point.equals(position) ? block : world(point))) as typeof bot.blockAt;
  const operations: WorkstationOperations = {
    place: async (_name, _signal, onPlacementSent) => {
      calls.push("place");
      onPlacementSent?.([position]); // the real placement calls it right before the packet
      return { kind: "placed", block, position };
    },
    moveToOpenGround: async () => {
      calls.push("move");
      return true;
    },
    collect: async (_name, target) => {
      assert.deepEqual(target, position);
      calls.push("collect");
      bot.blockAt = () => ({ name: "air", position }) as WorldBlock;
      return succeeded();
    },
  };
  const failure = (error: string): ActionResult => ({ status: "failed", error });
  return { bot, block, position, calls, operations, failure, counts };
}

test("temporary station cleanup runs after success and an operation failure", async () => {
  for (const status of ["succeeded", "failed"] as const) {
    const f = fixture();
    const result = await useTemporaryWorkstation(
      f.bot,
      "crafting_table",
      {},
      f.operations,
      async () => {
        f.calls.push("craft batch");
        const outcome: ActionResult = status === "succeeded" ? { status } : { status, error: "craft failed" };
        return outcome;
      },
      f.failure,
    );
    assert.equal(result.status, status);
    assert.equal(result.workstation?.recovered, true);
    assert.deepEqual(f.calls, ["place", "craft batch", "collect"]);
  }
});

test("missing carried workstation refuses before placement or crafting", async () => {
  const f = fixture();
  f.bot.inventory.items = () => [];
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_NOT_CARRIED/);
  assert.deepEqual(f.calls, []);
});

test("a temporary furnace without a harvest tool is refused before placement", async () => {
  const f = fixture();
  f.counts.set(f.bot.registry.itemsByName.furnace!.id, 1);
  const result = await useTemporaryWorkstation(f.bot, "furnace", {}, f.operations, async () => succeeded(), f.failure);
  assert.notEqual(result.status, "succeeded");
  if (result.status === "succeeded") throw new Error("expected refusal");
  assert.match(result.error ?? "", /WORKSTATION_NO_HARVEST_TOOL/);
  assert.deepEqual(f.calls, []);
});

test("a full inventory refuses before placement: the workstation could not be picked back up", async () => {
  const f = fixture();
  (f.bot.inventory as { emptySlotCount?: () => number }).emptySlotCount = () => 0;
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_NO_ROOM/);
  assert.deepEqual(f.calls, []);
});

test("no_cell walks to open ground and places again once", async () => {
  const f = fixture();
  let tries = 0;
  f.operations.place = async () => {
    f.calls.push("place");
    tries += 1;
    return tries === 1 ? { kind: "no_cell" } : { kind: "placed", block: f.block, position: f.position };
  };
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      f.calls.push("craft batch");
      return succeeded();
    },
    f.failure,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "move", "place", "craft batch", "collect"]);
});

test("no_cell after the walk fails with the whole story and does not walk again", async () => {
  const f = fixture();
  f.operations.place = async () => {
    f.calls.push("place");
    return { kind: "no_cell" };
  };
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_PLACEMENT_FAILED.*no_cell \(no dry, clear cell in sight within 8 blocks: in water, a tunnel or a crowded spot\); move to open dry ground first/u);
  assert.doesNotMatch(result.error ?? "", /step inside/u);
  assert.deepEqual(f.calls, ["place", "move", "place"]);
});

test("walled in away from home, a free cell out of sight is no cell: closed_in, no walk, no second placement (plan 2026-12-23-r62-fixes D1; the words by the tools carried, plan 2026-12-24-r64-words D5)", async () => {
  // A stone box with the bot in its middle; the free cell (2, 62, 0) lies beyond the wall, out of sight. With only a
  // table carried, no stone beside gives anything by hand: the words say so. (With a stone pickaxe a niche is opened
  // instead: the tests below.)
  const cells: Record<string, string> = {};
  for (let x = -6; x <= 6; x += 1) for (let z = -6; z <= 6; z += 1) for (let y = 50; y <= 66; y += 1) cells[`${x},${y},${z}`] = "stone";
  for (const cell of ["0,62,0", "0,63,0", "2,62,0", "2,63,0"]) cells[cell] = "air";
  const { bot } = createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried: { crafting_table: 1 } });
  const calls: string[] = [];
  const operations: WorkstationOperations = {
    place: async () => {
      calls.push("place");
      return { kind: "no_cell" };
    },
    moveToOpenGround: async () => {
      calls.push("move");
      return true;
    },
    collect: async () => {
      throw new Error("must not collect");
    },
  };
  const result = await useTemporaryWorkstation(
    bot,
    "crafting_table",
    {},
    operations,
    async () => {
      throw new Error("must not execute");
    },
    failure,
  );
  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[WORKSTATION_PLACEMENT_FAILED] crafting_table: closed_in (you are walled in and see no free cell for it: you can collect no block beside you with the tools you carry: walk to open ground first (go_to or explore; a walk digs by hand), then try again).",
  );
  assert.deepEqual(calls, ["place"]);
});

const NICHE = new Vec3(1, 62, 0);

/**
 * The walled-in table of the niche tests: the first placement finds no cell, then the niche is the free one. `afterOpen`
 * is the dig's answer and sets the niche in the fake world; the pick-up of the table empties the niche again.
 */
function nicheCase(room: ReturnType<typeof stoneRoom>, calls: string[], afterOpen: () => Promise<ActionResult>): WorkstationOperations {
  return {
    place: async (_name, _signal, onPlacementSent) => {
      calls.push("place");
      if (room.bot.blockAt(NICHE)?.name !== "air") return { kind: "no_cell" };
      onPlacementSent?.([NICHE]);
      room.world.setCell(NICHE, "crafting_table");
      return { kind: "placed", block: { name: "crafting_table", position: NICHE } as WorldBlock, position: NICHE };
    },
    moveToOpenGround: async () => {
      throw new Error("must not walk");
    },
    collect: async (_name, position) => {
      calls.push("collect");
      assert.deepEqual([position.x, position.y, position.z], [1, 62, 0]);
      room.world.setCell(NICHE, "air");
      return succeeded();
    },
    open: async (cell) => {
      calls.push("open");
      assert.deepEqual([cell.name, cell.position.x, cell.position.y, cell.position.z], ["stone", 1, 62, 0]);
      return afterOpen();
    },
  };
}

test("walled in away from home, the craft opens a niche beside and sets the table there (plan 2026-12-25-vg1-work Task 11)", async () => {
  const room = stoneRoom();
  const calls: string[] = [];
  const operations = nicheCase(room, calls, async () => {
    room.world.setCell(NICHE, "air");
    return succeeded();
  });
  const result = await useTemporaryWorkstation(room.bot, "crafting_table", {}, operations, async () => succeeded(), failure);
  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(calls, ["place", "open", "place", "collect"]);
});

test("walled in, the dig reports a failure but the niche is air: the table is placed there anyway", async () => {
  const room = stoneRoom();
  const calls: string[] = [];
  const operations = nicheCase(room, calls, async () => {
    room.world.setCell(NICHE, "air");
    return failure("the dig was not confirmed");
  });
  const result = await useTemporaryWorkstation(room.bot, "crafting_table", {}, operations, async () => succeeded(), failure);
  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(calls, ["place", "open", "place", "collect"]);
});

test("walled in away from home with air behind every side: no niche, nothing opened, and the words name the way in", async () => {
  const cells = Object.fromEntries(["2,62,0", "-2,62,0", "0,62,2", "0,62,-2", "2,63,0", "-2,63,0", "0,63,2", "0,63,-2"].map((at) => [at, "air"]));
  const { bot } = stoneRoom({ cells });
  const calls: string[] = [];
  const operations: WorkstationOperations = {
    place: async () => {
      calls.push("place");
      return { kind: "no_cell" };
    },
    moveToOpenGround: async () => {
      throw new Error("must not walk");
    },
    collect: async () => {
      throw new Error("must not collect");
    },
    open: async () => {
      throw new Error("must not open: no niche beside");
    },
  };
  const result = await useTemporaryWorkstation(bot, "crafting_table", {}, operations, async () => succeeded(), (error: string): ActionResult => ({ status: "failed", error }));
  assert.equal(result.status === "failed" ? result.error : result.status, "[WORKSTATION_PLACEMENT_FAILED] crafting_table: closed_in (you are walled in and see no free cell for it: opening a block beside you would open a way in from outside: walk to open ground first (go_to or explore; a walk digs by hand), then try again).");
  assert.deepEqual(calls, ["place"]);
});

const WALK_FIRST = "walk to open ground first (go_to or explore; a walk digs by hand), then try again).";

/** A niche that does not help: the refusal says what was opened and why it did not help, and nothing is placed again. */
const NICHE_NOT_HELPING: { name: string; dig: ActionResult; noCell: boolean; words: string; calls: string[] }[] = [
  {
    name: "walled in, the dig of the niche fails with the block standing",
    dig: failure("the dig stopped"),
    noCell: false,
    words: `opening stone at 1 62 0 did not help (the dig stopped): ${WALK_FIRST}`,
    calls: ["place", "open"],
  },
  {
    name: "walled in, the niche is dug but no cell is in sight after it",
    dig: succeeded(),
    noCell: true,
    words: `opening stone at 1 62 0 did not help (still no free cell in sight): ${WALK_FIRST}`,
    calls: ["place", "open", "place"],
  },
];

for (const { name, dig, noCell, words, calls: expectedCalls } of NICHE_NOT_HELPING) {
  test(`${name}: the words say the niche did not help`, async () => {
    const room = stoneRoom();
    const calls: string[] = [];
    const operations = nicheCase(room, calls, async () => dig);
    if (noCell) {
      // The niche is dug as the fake says, yet the placement still finds no cell: the placement answers no_cell at once.
      operations.place = async () => {
        calls.push("place");
        return { kind: "no_cell" };
      };
    }
    const result = await useTemporaryWorkstation(room.bot, "crafting_table", {}, operations, async () => succeeded(), failure);
    assert.equal(result.status === "failed" ? result.error : result.status, `[WORKSTATION_PLACEMENT_FAILED] crafting_table: closed_in (you are walled in and see no free cell for it: ${words}`);
    assert.deepEqual(calls, expectedCalls);
  });
}

test("walled in, an abort in the niche's dig throws and nothing is placed again", async () => {
  const room = stoneRoom();
  const calls: string[] = [];
  const controller = new AbortController();
  const operations = nicheCase(room, calls, async () => {
    controller.abort(new Error("the reflex took the body"));
    return { status: "cancelled", error: "the dig was cut" };
  });
  await assert.rejects(
    useTemporaryWorkstation(room.bot, "crafting_table", { signal: controller.signal }, operations, async () => succeeded(), failure),
    /the reflex took the body/u,
  );
  assert.deepEqual(calls, ["place", "open"]);
});

test("after the table is picked up the niche is free again: a second craft places its table there with the real placement", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const room = stoneRoom({ carried: { crafting_table: 2, stone_pickaxe: 1 }, clock });
  const calls: string[] = [];
  const operations = nicheCase(room, calls, async () => {
    room.world.setCell(NICHE, "air");
    return succeeded();
  });
  const first = await useTemporaryWorkstation(room.bot, "crafting_table", {}, operations, async () => succeeded(), failure);
  assert.equal(first.status, "succeeded", first.status === "succeeded" ? "" : first.error);
  calls.length = 0;
  const real = workstationOperations(room.bot, { navigate: async () => { throw new Error("must not walk"); } } as unknown as NavigationRuntime);
  const placements: NearbyPlacement[] = [];
  const second = await useTemporaryWorkstation(
    room.bot,
    "crafting_table",
    {},
    {
      ...operations,
      place: async (name, signal, onPlacementSent) => {
        const placement = await clock.settle(real.place(name, signal, onPlacementSent), 50);
        placements.push(placement);
        return placement;
      },
    },
    async () => succeeded(),
    failure,
  );
  assert.equal(second.status, "succeeded", second.status === "succeeded" ? "" : second.error);
  assert.deepEqual(
    placements.map((placement) => (placement.kind === "placed" ? [placement.position.x, placement.position.y, placement.position.z] : placement.kind)),
    [[1, 62, 0]],
  );
  assert.deepEqual(calls, ["collect"]);
});

test("walled in away from home by protected blocks the hand would collect: closed_in names the protection, not the tools (final review s2 S1)", async () => {
  const cells: Record<string, string> = {};
  for (let x = -2; x <= 2; x += 1) for (let z = -2; z <= 2; z += 1) for (let y = 61; y <= 65; y += 1) cells[`${x},${y},${z}`] = "dirt";
  for (const cell of ["0,62,0", "0,63,0"]) cells[cell] = "air";
  const { bot } = createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried: { crafting_table: 1 } });
  setProtectedRegionsProvider(bot, () => [protectedRegion({
    regionId: 3, dimension: "overworld", owner: "Finn", label: "Finn_Perimeter", min: new Vec3(-2, 61, -2), max: new Vec3(2, 65, 2),
  })]);
  const operations: WorkstationOperations = {
    place: async () => ({ kind: "no_cell" }),
    moveToOpenGround: async () => {
      throw new Error("must not walk");
    },
    collect: async () => {
      throw new Error("must not collect");
    },
  };
  const result = await useTemporaryWorkstation(bot, "crafting_table", {}, operations, async () => {
    throw new Error("must not execute");
  }, (error: string): ActionResult => ({ status: "failed", error }));
  assert.equal(result.status === "failed" ? result.error : result.status, "[WORKSTATION_PLACEMENT_FAILED] crafting_table: closed_in (you are walled in and see no free cell for it: the blocks beside you that your tools could collect are in a protected area: walk to open ground first (go_to or explore), then try again).");
});

test("walled in at home, a free cell out of sight is no cell: the walk to open ground stays on offer and says step inside (plan 2026-12-23-r62-fixes D1)", async () => {
  // The bot stands in a stone box at home; the closed_in refusal is for away from home only, where the bot's own
  // house is not the place to step into.
  const cells: Record<string, string> = {};
  for (let x = -6; x <= 2; x += 1) for (let z = -3; z <= 3; z += 1) for (let y = 62; y <= 66; y += 1) cells[`${x},${y},${z}`] = "stone";
  cells["-4,64,0"] = "air";
  cells["-4,65,0"] = "air";
  const f = homeWorld(cells, { crafting_table: 1 });
  f.operations.place = async () => {
    f.calls.push("place");
    return { kind: "no_cell" };
  };
  f.operations.moveToOpenGround = async () => {
    f.calls.push("move");
    return true;
  };
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(
    result.error ?? "",
    /WORKSTATION_PLACEMENT_FAILED.*no_cell \(no dry, clear cell in sight within 8 blocks: in water, a tunnel or a crowded spot\); move to open dry ground or step inside first/u,
  );
  assert.doesNotMatch(result.error ?? "", /closed_in/u);
  assert.deepEqual(f.calls, ["place", "move", "place"]);
});

test("no_cell with no standing spot found fails without a second placement", async () => {
  const f = fixture();
  f.operations.place = async () => {
    f.calls.push("place");
    return { kind: "no_cell" };
  };
  f.operations.moveToOpenGround = async () => {
    f.calls.push("move");
    return false;
  };
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /no_cell/u);
  assert.deepEqual(f.calls, ["place", "move"]);
});

test("unconfirmed placement cannot start crafting and recovers an observed placed block", async () => {
  const f = fixture();
  f.operations.place = async () => ({ kind: "failed", position: f.position, error: "slot update missing" });
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async () => {
      throw new Error("must not execute");
    },
    f.failure,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_PLACEMENT_FAILED/);
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["collect"]);
});

/**
 * A placed workstation that is not observed gone is never reported recovered,
 * and a recovery problem never overwrites the operation's own error.
 */
const unrecoveredRows = [
  {
    // The batch's goal was met: the station left standing is what came after it (plan 2026-12-20-goal-met-reads-done Task 3).
    name: "collect refuses while the batch succeeded",
    collectFails: true,
    operationFailed: false,
    status: "succeeded",
    text: [/^\[WORKSTATION_NOT_RECOVERED\].*inventory full/],
  },
  {
    name: "collect refuses after the batch failed",
    collectFails: true,
    operationFailed: true,
    status: "failed",
    text: [/WORKSTATION_NOT_RECOVERED.*inventory full/, /craft failed/],
  },
  {
    // A matching item may be picked up from the ground; the block is still there.
    name: "collect claims success but the block remains",
    collectFails: false,
    operationFailed: false,
    status: "succeeded",
    text: [/Removal of the placed workstation was not observed/],
  },
] as const;

test("a workstation not observed gone is never reported recovered", async () => {
  for (const row of unrecoveredRows) {
    const f = fixture();
    f.operations.collect = async () =>
      row.collectFails ? { status: "failed", error: "inventory full" } : { status: "succeeded" };
    const result = await useTemporaryWorkstation(
      f.bot,
      "crafting_table",
      {},
      f.operations,
      async () => (row.operationFailed ? f.failure("craft failed") : { status: "succeeded" }),
      f.failure,
    );
    assert.equal(result.status, row.status, row.name);
    const said = result.status === "succeeded" ? result.afterGoal : result.error;
    for (const pattern of row.text) assert.match(said ?? "", pattern, row.name);
    assert.equal(result.workstation?.recovered, false, row.name);
  }
});

test("cancellation releases ownership without moving to collect a workstation", async () => {
  const f = fixture();
  const controller = new AbortController();
  await assert.rejects(
    useTemporaryWorkstation(
      f.bot,
      "crafting_table",
      { signal: controller.signal },
      f.operations,
      async () => {
        controller.abort(new Error("cancelled"));
        controller.signal.throwIfAborted();
        return succeeded();
      },
      f.failure,
    ),
    /cancelled/,
  );
  assert.deepEqual(f.calls, ["place"]);
});

/** The table as the world shows it once placed: no longer carried, standing at the position. */
function placeTableForReal(f: ReturnType<typeof fixture>): void {
  f.operations.place = async (_name, _signal, onPlacementSent) => {
    f.calls.push("place");
    onPlacementSent?.([f.position]);
    f.counts.set(f.bot.registry.itemsByName.crafting_table!.id, 0);
    return { kind: "placed", block: f.block, position: f.position };
  };
}

function abortingAttempt(f: ReturnType<typeof fixture>, hold: OwnPlacement) {
  const controller = new AbortController();
  return assert.rejects(
    useTemporaryWorkstation(
      f.bot,
      "crafting_table",
      { signal: controller.signal },
      f.operations,
      async () => {
        controller.abort(new Error("reflex took the body"));
        controller.signal.throwIfAborted();
        return succeeded();
      },
      f.failure,
      hold,
    ),
    /reflex took the body/,
  );
}

test("a workstation left placed by an aborted attempt is reused by the next, never a second one", async () => {
  // Run 15: a reflex ended every smelt; with a resume the table stands and nothing carried is left to place again.
  const f = fixture();
  placeTableForReal(f);
  const hold = startOwnPlacement();
  await abortingAttempt(f, hold);
  assert.deepEqual(hold.cells, [f.position]);

  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    {},
    f.operations,
    async (block) => {
      f.calls.push("craft batch");
      assert.equal(block, f.block);
      return succeeded();
    },
    f.failure,
    hold,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "craft batch", "collect"]);
  assert.deepEqual(hold.cells, [], "recovered: the next call places afresh");
});

/**
 * The next attempt with the crafting table, run on `clock` until the server answered for the cell the last attempt
 * sent to: its answer counts once the clock moved the world age 40 ticks (2 s) past the send.
 */
function nextAttemptOnceTheServerAnswered(
  clock: FakeClock,
  f: ReturnType<typeof fixture>,
  hold: OwnPlacement,
  execute: (block: WorldBlock) => Promise<ActionResult> = async () => succeeded(),
) {
  return clock.settle(useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, execute, f.failure, hold), 2_000);
}

test("a workstation broken between attempts is placed again when it is carried again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock);
  placeTableForReal(f);
  const hold = startOwnPlacement();
  await abortingAttempt(f, hold);
  f.bot.blockAt = () => ({ name: "air", position: f.position }) as WorldBlock;
  f.counts.set(f.bot.registry.itemsByName.crafting_table!.id, 1);
  f.operations.place = async () => {
    f.calls.push("place again");
    f.bot.blockAt = () => f.block;
    return { kind: "placed", block: f.block, position: f.position };
  };
  // "The server answered": "gone" is its answer.
  const result = await nextAttemptOnceTheServerAnswered(clock, f, hold);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["place", "place again", "collect"]);
});

test("a workstation broken between attempts and not carried is the usual refusal", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock);
  placeTableForReal(f);
  const hold = startOwnPlacement();
  await abortingAttempt(f, hold);
  f.bot.blockAt = () => ({ name: "air", position: f.position }) as WorldBlock;
  // "The server answered": "gone" is its answer.
  const result = await nextAttemptOnceTheServerAnswered(clock, f, hold, async () => { throw new Error("must not execute"); });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_NOT_CARRIED/);
  assert.deepEqual(hold.cells, []);
});

test("an abort during the recovery of a failed batch keeps the workstation for one more attempt that collects it once", async () => {
  const f = fixture();
  placeTableForReal(f);
  const hold = startOwnPlacement();
  const controller = new AbortController();
  const collect = f.operations.collect;
  f.operations.collect = async () => {
    f.calls.push("collect aborted");
    controller.abort(new Error("reflex during recovery"));
    throw controller.signal.reason;
  };
  await assert.rejects(
    useTemporaryWorkstation(
      f.bot, "crafting_table", { signal: controller.signal }, f.operations, async () => f.failure("craft failed"), f.failure, hold,
    ),
    /reflex during recovery/,
  );
  f.operations.collect = collect;
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure, hold,
  );
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "collect aborted", "collect"]);
});

// Plan 2026-12-20-goal-met-reads-done Task 3 (e): the batch succeeded, then the abort came; the goal was met, the abort is `afterGoal`.
test("an abort during the recovery after a succeeded batch answers succeeded, names the station left standing, and a resume collects it", async () => {
  const f = fixture();
  placeTableForReal(f);
  const hold = startOwnPlacement();
  const controller = new AbortController();
  const collect = f.operations.collect;
  f.operations.collect = async () => {
    f.calls.push("collect aborted");
    controller.abort(new Error("reflex during recovery"));
    throw controller.signal.reason;
  };
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", { signal: controller.signal }, f.operations, async () => succeeded(), f.failure, hold,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.workstation?.recovered, false);
  const said = result.status === "succeeded" ? result.afterGoal : "";
  assert.match(said ?? "", /^reflex during recovery \[WORKSTATION_NOT_RECOVERED\] crafting_table at .*reflex during recovery/u);
  assert.deepEqual(hold.cells, [f.position], "the station still stands and is still ours: a resume finds it");
  // Next action from that end state: a resumed attempt reuses the station and takes it back, once.
  f.operations.collect = collect;
  const resumed = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure, hold);
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "collect aborted", "collect"]);
});

test("an abort that ends a succeeded batch before the pickup answers succeeded and says the station was not picked up", async () => {
  const f = fixture();
  const controller = new AbortController();
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", { signal: controller.signal }, f.operations,
    async () => { controller.abort(new Error("late stop")); return succeeded(); }, f.failure,
  );
  assert.equal(result.status, "succeeded");
  assert.match(result.status === "succeeded" ? result.afterGoal ?? "" : "", /^late stop \[WORKSTATION_NOT_RECOVERED\] .*cut before it was picked up/u);
  assert.deepEqual(f.calls, ["place"]);
});

test("a batch that already named the abort in its afterGoal does not say it twice, and an abort with no text still says something", async () => {
  for (const [reason, inner, once] of [["[HUNGER] reflex took the body", "[HUNGER] reflex took the body", /^\[HUNGER\] reflex took the body \[WORKSTATION_NOT_RECOVERED\]/u], ["", "", /^The request was stopped\. \[WORKSTATION_NOT_RECOVERED\]/u]] as const) {
    const f = fixture();
    const controller = new AbortController();
    const result = await useTemporaryWorkstation(
      f.bot, "crafting_table", { signal: controller.signal }, f.operations,
      async () => { controller.abort(new Error(reason)); return inner === "" ? succeeded() : { status: "succeeded", afterGoal: inner }; }, f.failure,
    );
    const said = result.status === "succeeded" ? result.afterGoal ?? "" : "";
    assert.match(said, once, reason);
    assert.equal(said.split(reason || "The request was stopped.").length, 2, `the cut is said once: ${said}`);
  }
});

test("a succeeded batch that carried its own afterGoal keeps it when the station is not taken back", async () => {
  const f = fixture();
  f.operations.collect = async () => ({ status: "failed", error: "inventory full" });
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", {}, f.operations, async () => ({ status: "succeeded", afterGoal: "[HUNGER] stopped after the last ingot" }), f.failure,
  );
  assert.equal(result.status, "succeeded");
  assert.match(result.status === "succeeded" ? result.afterGoal ?? "" : "", /^\[HUNGER\] stopped after the last ingot \[WORKSTATION_NOT_RECOVERED\].*inventory full/u);
});

test("a held workstation whose chunk is not loaded is not replaced by a second one", async () => {
  const f = fixture();
  placeTableForReal(f);
  const hold = startOwnPlacement();
  await abortingAttempt(f, hold);
  f.bot.blockAt = () => null;
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", {}, f.operations, async () => { throw new Error("must not execute"); }, f.failure, hold,
  );
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_NOT_LOADED/);
  assert.deepEqual(hold.cells, [f.position], "still ours: a later attempt can find it");
  assert.deepEqual(f.calls, ["place"]);
});

/** A placement the abort cuts off: the cell was chosen, and the block lands (or not) before the abort is thrown. */
function cutOffPlacement(f: ReturnType<typeof fixture>, controller: AbortController, blockLands: boolean) {
  f.operations.place = async (_name, _signal, onPlacementSent) => {
    f.calls.push("place");
    onPlacementSent?.([f.position]);
    if (blockLands) f.counts.set(f.bot.registry.itemsByName.crafting_table!.id, 0);
    else f.bot.blockAt = () => ({ name: "air", position: f.position }) as WorldBlock;
    controller.abort(new Error("reflex during the placement"));
    throw controller.signal.reason;
  };
}

test("an abort after the block landed but before the placement answered: the next attempt reuses it, no second block", async () => {
  // placeBlock waits for the server's block update; a reflex can abort in that wait with the block already set.
  const f = fixture();
  const controller = new AbortController();
  const hold = startOwnPlacement();
  cutOffPlacement(f, controller, true);
  await assert.rejects(
    useTemporaryWorkstation(f.bot, "crafting_table", { signal: controller.signal }, f.operations, async () => succeeded(), f.failure, hold),
    /reflex during the placement/,
  );
  assert.deepEqual(hold.cells, [f.position], "the cell was recorded at the send, before the place call could throw");

  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", {}, f.operations, async (block) => {
      f.calls.push("craft batch");
      assert.equal(block, f.block);
      return succeeded();
    }, f.failure, hold,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "craft batch", "collect"]);
});

test("an abort before the block landed: the next attempt finds the cell empty and places normally", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock);
  const controller = new AbortController();
  const hold = startOwnPlacement();
  cutOffPlacement(f, controller, false);
  await assert.rejects(
    useTemporaryWorkstation(f.bot, "crafting_table", { signal: controller.signal }, f.operations, async () => succeeded(), f.failure, hold),
    /reflex during the placement/,
  );
  f.operations.place = async (_name, _signal, onPlacementSent) => {
    f.calls.push("place again");
    onPlacementSent?.([f.position]);
    f.bot.blockAt = () => f.block;
    return { kind: "placed", block: f.block, position: f.position };
  };
  // "The server answered": the empty cell is its answer.
  const result = await nextAttemptOnceTheServerAnswered(clock, f, hold);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["place", "place again", "collect"]);
});

test("a workstation a reflex set down in the chosen cell before the send is not ours", async () => {
  // Nothing was sent, so no server answer is awaited: no clock to drive.
  const f = fixture();
  const controller = new AbortController();
  const hold = startOwnPlacement();
  // Cut during the equip: the cell was chosen, nothing was sent.
  f.operations.place = async () => {
    f.calls.push("place");
    controller.abort(new Error("reflex during the equip"));
    throw controller.signal.reason;
  };
  await assert.rejects(
    useTemporaryWorkstation(f.bot, "crafting_table", { signal: controller.signal }, f.operations, async () => succeeded(), f.failure, hold),
    /reflex during the equip/,
  );
  assert.deepEqual(hold.cells, [], "nothing was sent, so nothing is recorded");

  // A reflex puts a table in that very cell (the fixture world shows one there); the resume places its own.
  placeTableForReal(f);
  const result = await useTemporaryWorkstation(
    f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure, hold,
  );

  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["place", "place", "collect"], "the request's own table was placed, the reflex's was not taken for it");
});

/** A furnace window the fake bot opens: its input slot holds raw iron when `items`, nothing else is in it. */
function furnaceHolding(items: boolean) {
  return {
    inputItem: () => (items ? { name: "raw_iron", count: 2 } : null),
    fuelItem: () => null,
    outputItem: () => null,
    close: () => undefined,
  };
}

/** The real standing check on the fake bot: its walk moves the bot to `arrive` (or leaves it where it is, or throws `walkError`). */
function realStanding(f: ReturnType<typeof homeWorld>, arrive: Vec3 | null, walkError?: Error): WorkstationOperations {
  const navigation = {
    navigate: async () => {
      if (walkError) throw walkError;
      if (arrive) f.bot.entity.position = arrive;
      return {};
    },
  } as unknown as NavigationRuntime;
  return workstationOperations(f.bot, navigation);
}

const freshContext = () => ({ signal: new AbortController().signal });

test("the real standing check walks the bot until a station is in sight, and answers yes", async () => {
  const f = homeWorld({ "4,64,0": "crafting_table" }, {});
  const see = realStanding(f, new Vec3(3.5, 64, 0.5)).seeStanding!;
  assert.equal(await see(f.bot.blockAt(new Vec3(4, 64, 0))!, freshContext(), true), true);
  assert.deepEqual(f.bot.entity.position, new Vec3(3.5, 64, 0.5), "the walk took the bot there");
});

test("the real standing check answers no when the walk does not bring the station into sight, or the walk throws", async () => {
  const f = homeWorld({ "4,64,0": "crafting_table" }, {});
  const block = f.bot.blockAt(new Vec3(4, 64, 0))!;
  assert.equal(await realStanding(f, null).seeStanding!(block, freshContext(), true), false, "the walk stays short: 7.5 blocks away");
  const thrown = homeWorld({ "4,64,0": "crafting_table" }, {});
  const seeThrown = realStanding(thrown, null, new Error("no route")).seeStanding!;
  assert.equal(await seeThrown(thrown.bot.blockAt(new Vec3(4, 64, 0))!, freshContext(), true), false, "a walk that throws does not bring it into sight");
});

test("an abort during the standing walk ends the call, and nothing is placed", async () => {
  const f = homeWorld({ "4,64,0": "crafting_table" }, { crafting_table: 1 });
  const controller = new AbortController();
  const navigation = {
    navigate: async () => {
      controller.abort(new Error("reflex took the body"));
      throw new Error("walk stopped");
    },
  } as unknown as NavigationRuntime;
  const operations = { ...f.operations, seeStanding: workstationOperations(f.bot, navigation).seeStanding! };
  await assert.rejects(
    useTemporaryWorkstation(f.bot, "crafting_table", { signal: controller.signal }, operations, async () => succeeded(), f.failure),
    /reflex took the body/,
  );
  assert.deepEqual(f.calls, [], "a carried table is not placed by a call that was aborted");
});

test("a standing furnace holding a stranger's items is not taken for a fresh call: a carried furnace is placed as before", async () => {
  const f = homeWorld({ "4,64,0": "furnace" }, { furnace: 1 });
  Object.assign(f.bot, { openFurnace: async () => furnaceHolding(true) });
  const operations = { ...f.operations, seeStanding: realStanding(f, new Vec3(3.5, 64, 0.5)).seeStanding! };
  const result = await useTemporaryWorkstation(f.bot, "furnace", {}, operations, async () => succeeded(), f.failure);
  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(f.calls, ["place furnace"], "at home the placed furnace stays where it is set down");
  assert.deepEqual(result.workstation?.position, { x: 2, y: 64, z: 2 }, "the placed one is the carried furnace");
  assert.equal(result.workstation?.standing, undefined);
});

test("a standing furnace the bot opens empty is taken for a fresh call: nothing is placed or collected", async () => {
  const f = homeWorld({ "4,64,0": "furnace" }, {});
  Object.assign(f.bot, { openFurnace: async () => furnaceHolding(false) });
  const operations = { ...f.operations, seeStanding: realStanding(f, new Vec3(3.5, 64, 0.5)).seeStanding! };
  const result = await useTemporaryWorkstation(f.bot, "furnace", {}, operations, async () => succeeded(), f.failure);
  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(f.calls, []);
  assert.equal(result.workstation?.standing, true);
});

test("an aborted call's standing furnace is walked back to before a nearer one, its items not checked on the way back", async () => {
  // The first call takes the furnace at -2 (the nearest); its smelt leaves items in it; the bot then stands by the other one.
  const f = homeWorld({ "-2,64,0": "furnace", "4,64,0": "furnace" }, {});
  let leftovers = false;
  Object.assign(f.bot, { openFurnace: async () => furnaceHolding(leftovers) });
  const operations = { ...f.operations, seeStanding: realStanding(f, new Vec3(-3.5, 64, 0.5)).seeStanding! };
  const hold = startOwnPlacement();
  const controller = new AbortController();
  await assert.rejects(
    useTemporaryWorkstation(f.bot, "furnace", { signal: controller.signal }, operations, async () => {
      leftovers = true;
      controller.abort(new Error("reflex took the body"));
      controller.signal.throwIfAborted();
      return succeeded();
    }, f.failure, hold),
    /reflex took the body/,
  );

  f.bot.entity.position = new Vec3(3.5, 64, 0.5);
  const result = await useTemporaryWorkstation(f.bot, "furnace", {}, operations, async () => succeeded(), f.failure, hold);

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(result.workstation?.position, { x: -2, y: 64, z: 0 }, "the furnace of the aborted call, not the nearer one");
  assert.equal(result.workstation?.standing, true);
  assert.deepEqual(f.calls, [], "nothing is placed");
});

test("the standing station at home is the nearest one inside the plot: one outside it, or past its corner, is not one", () => {
  // The plot runs x -9..11 and z -10..10 about (1, 64, 0): (12, 64, 0) is outside it, (11, 64, 10) is its far corner.
  const outside = homeWorld({ "12,64,0": "crafting_table" }, {});
  assert.deepEqual(standingStationsAtHome(outside.bot, "crafting_table"), []);
  const corner = homeWorld({ "11,64,10": "crafting_table" }, {});
  assert.deepEqual(standingStationsAtHome(corner.bot, "crafting_table").map((block) => block.position), [new Vec3(11, 64, 10)]);
  const two = homeWorld({ "3,64,0": "crafting_table", "-2,64,0": "crafting_table" }, {});
  assert.deepEqual(standingStationsAtHome(two.bot, "crafting_table")[0]?.position, new Vec3(-2, 64, 0), "the nearer one to the bot at (-3.5, 64, 0.5) comes first");
});

/** A home plot of the fixture's bot centred at (x, 64, 0): its box spans x-10..x+10. */
function homeAt(f: ReturnType<typeof fixture>, x: number): void {
  const box = plotBox("home", new Vec3(x, 64, 0));
  const home: ProtectedRegion = {
    regionId: 9, dimension: "overworld", owner: f.bot.username, label: "home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x, y: 64, z: 0 } }, landId: null,
  };
  setProtectedRegionsProvider(f.bot, () => [home]);
}

test("a table set down at home is not picked up: success says nothing went wrong, a failure says where the table is", async () => {
  for (const status of ["succeeded", "failed"] as const) {
    const f = fixture();
    homeAt(f, 0);
    const result = await useTemporaryWorkstation(
      f.bot,
      "crafting_table",
      {},
      f.operations,
      async () => {
        f.calls.push("craft batch");
        const outcome: ActionResult = status === "succeeded" ? { status } : { status, error: "craft failed." };
        return outcome;
      },
      f.failure,
    );

    assert.deepEqual(f.calls, ["place", "craft batch"], "the table at home is not collected");
    assert.deepEqual(result.workstation, { block: "crafting_table", position: { x: 1, y: 64, z: 0 }, recovered: false, keptAtHome: true });
    if (result.status === "succeeded") assert.equal(result.afterGoal ?? "", "", "`afterGoal` reads as a fault");
    else assert.equal(result.error, "craft failed. crafting_table left at home at 1, 64, 0 for later use.");
  }
});

test("a table that lands just outside the home plot is picked up, though the bot stands inside it", async () => {
  const f = fixture();
  // The plot ends at x 0; the table lands at x 1.
  homeAt(f, -10);
  assert.ok(homePlotAt(f.bot, f.bot.entity.position.floored()), "the bot is at home");
  const result = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure);
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(f.calls, ["place", "collect"]);
});

/**
 * A bot standing in its own home plot (centre 1, 64, 0: x -9..11, z -10..10) on the fake world, with `cells` standing in it.
 * `seen` is what the walk to a standing station answers; the placement and the collect write the fake world.
 */
function homeWorld(cells: Record<string, string>, carried: Record<string, number>, seen = true) {
  const f = craftingBot(carried, false, [], { cells });
  f.bot.entity.position = new Vec3(-3.5, 64, 0.5);
  setHomePlot(f.bot, new Vec3(1, 64, 0));
  const calls: string[] = [];
  const operations: WorkstationOperations = {
    place: async (name, _signal, onPlacementSent) => {
      calls.push(`place ${name}`);
      const position = new Vec3(2, 64, 2);
      onPlacementSent?.([position]); // the real placement calls it right before the packet
      f.harness.world.setCell(position, name);
      const id = f.bot.registry.itemsByName[name]!.id;
      f.counts.set(id, (f.counts.get(id) ?? 0) - 1);
      return { kind: "placed", position, block: f.bot.blockAt(position)! };
    },
    moveToOpenGround: async () => false,
    collect: async (name, position) => {
      calls.push(`collect ${name}`);
      f.harness.world.setCell(new Vec3(position.x, position.y, position.z), "air");
      return succeeded();
    },
    seeStanding: async (block) => {
      calls.push(`see ${block.name}`);
      return seen;
    },
  };
  const failure = (error: string): ActionResult => ({ status: "failed", error });
  return { ...f, calls, operations, failure };
}

test("a table left standing at home serves a temporary call that carries none: walked into sight, none placed, left there", async () => {
  for (const name of ["crafting_table", "furnace"] as const) {
    const f = homeWorld({ "4,64,0": name }, {});
    const result = await useTemporaryWorkstation(f.bot, name, {}, f.operations, async (block) => {
      f.calls.push(`work ${block.name}`);
      return succeeded();
    }, f.failure);
    assert.equal(result.status, "succeeded", name);
    assert.deepEqual(f.calls, [`see ${name}`, `work ${name}`], `${name}: the standing one is used, nothing is placed`);
    assert.deepEqual(result.workstation, { block: name, position: { x: 4, y: 64, z: 0 }, recovered: false, keptAtHome: true, standing: true });
  }
});

test("a standing table the walk does not bring into sight is not used: a carried one is placed instead", async () => {
  const f = homeWorld({ "4,64,0": "crafting_table" }, { crafting_table: 1 }, false);
  const result = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["see crafting_table", "place crafting_table"]);
  assert.deepEqual(result.workstation?.position, { x: 2, y: 64, z: 2 }, "the carried table is the one used, the walled one is not");
});

test("at home a full inventory does not refuse: the table goes under the roof and stays, nothing to pick back up", async () => {
  const f = homeWorld({}, { crafting_table: 1 });
  (f.bot.inventory as { emptySlotCount?: () => number }).emptySlotCount = () => 0;
  const result = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["place crafting_table"]);
  assert.equal(result.workstation?.keptAtHome, true);
});

test("at home a furnace without a harvest tool is placed and stays: no pick-up needs one", async () => {
  const f = homeWorld({}, { furnace: 1 });
  const result = await useTemporaryWorkstation(f.bot, "furnace", {}, f.operations, async () => succeeded(), f.failure);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.calls, ["place furnace"]);
  assert.equal(result.workstation?.keptAtHome, true);
});

test("away from home a full inventory still refuses before placement, as today", async () => {
  const f = homeWorld({}, { crafting_table: 1 });
  f.bot.entity.position = new Vec3(60.5, 64, 0.5);
  (f.bot.inventory as { emptySlotCount?: () => number }).emptySlotCount = () => 0;
  const result = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure);
  if (result.status === "succeeded") throw new Error("expected refusal");
  assert.match(result.error ?? "", /WORKSTATION_NO_ROOM/);
  assert.deepEqual(f.calls, []);
});

test("formatWorkstation: a table left at home says so, not collected and not 'not recovered'", () => {
  const position = { x: 1, y: 64, z: 0 };
  assert.deepEqual(
    formatWorkstation({ block: "crafting_table", position, recovered: false, keptAtHome: true }),
    ["- Temporary crafting_table at 1, 64, 0: left at home for later use"],
  );
  assert.deepEqual(
    formatWorkstation({ block: "crafting_table", position, recovered: true }),
    ["- Temporary crafting_table at 1, 64, 0: collected back into inventory"],
  );
  assert.deepEqual(
    formatWorkstation({ block: "crafting_table", position, recovered: false }),
    ["- Temporary crafting_table at 1, 64, 0: not recovered"],
  );
});

test("a call cut after its work at home still says the station was left there, not that it was not recovered", async () => {
  const f = fixture();
  homeAt(f, 0);
  const cut = new AbortController();
  const result = await useTemporaryWorkstation(
    f.bot,
    "crafting_table",
    { signal: cut.signal },
    f.operations,
    async () => {
      cut.abort(new Error("a reflex took the body"));
      return succeeded();
    },
    f.failure,
  );

  assert.equal(result.workstation?.keptAtHome, true);
  assert.equal(result.status, "succeeded");
  assert.match(result.afterGoal ?? "", /a reflex took the body.*crafting_table left at home at 1, 64, 0 for later use\./);
  assert.doesNotMatch(result.afterGoal ?? "", /WORKSTATION_NOT_RECOVERED/);
});

test("no_cell inside another player's area says whose area it is and the way out", async () => {
  const f = fixture();
  const wayOut = "inside Finn's protected area 'Finn_Perimeter': go 9 blocks west to its edge first";
  f.operations.place = async () => ({ kind: "no_cell", foreignArea: wayOut });
  f.operations.moveToOpenGround = async () => false;
  const result = await useTemporaryWorkstation(f.bot, "crafting_table", {}, f.operations, async () => succeeded(), f.failure);
  if (result.status === "succeeded") throw new Error("expected refusal");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /WORKSTATION_PLACEMENT_FAILED.*no_cell.*inside Finn's protected area 'Finn_Perimeter': go 9 blocks west to its edge first/u);
});

test("crafting in the middle of an area another player owns: the real placement refuses and no spot outside is within 8", async () => {
  const cells: Record<string, string> = {};
  for (let x = -16; x <= 16; x += 1) for (let z = -16; z <= 16; z += 1) for (let y = 50; y <= 61; y += 1) cells[`${x},${y},${z}`] = "stone";
  const { bot } = createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried: { crafting_table: 1 } });
  setProtectedRegionsProvider(bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: -13, y: 40, z: -13 }, max: { x: 13, y: 80, z: 13 }, owner: "Finn", label: "Finn_Perimeter", heldBy: "TestBot", peer: false },
  ]);
  const operations = workstationOperations(bot, {} as NavigationRuntime);
  const placement = await operations.place("crafting_table");
  assert.equal(placement.kind, "no_cell");
  assert.match(placement.kind === "no_cell" ? (placement.foreignArea ?? "") : "", /Finn's protected area 'Finn_Perimeter': go 14 blocks (west|east|north|south) to its edge first/u);
  assert.equal(await operations.moveToOpenGround("crafting_table", {}), false);
});
