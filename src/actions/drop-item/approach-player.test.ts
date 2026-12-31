// Walking up to a recipient is not enough for a hand-over: the giver waits until they stand still, bounded by the wall
// clock, and tosses nothing when they never do.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, liveBlockReader, type Goal } from "../../navigation/index.js";
import type { FakeBot, FakeCell, FakeClock } from "../../test-support/fake-bot/index.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { parseDropItemRequest } from "./contract.js";
import { dropItem } from "./drop-item.js";
import { approachPlayer } from "./drop-walks.js";
import { PLAYER_EYE_HEIGHT, tossAimHeight } from "./hand-over.js";
import { tossFlight } from "./toss-flight.js";
import { dropBot, dropTest, deps, pitchesAtTosses, type DropTestContext } from "./drop-item-fixtures.test.js";

const DEV = 42;
/** The failure line of a drop result; empty for one that succeeded. */
const errorOf = (result: Awaited<ReturnType<typeof dropItem>>) => ("error" in result ? result.error ?? "" : "");
const handOverRequest = parseDropItemRequest({ items: [{ item_name: "oak_log" }], to_player: "Dev" });
const carried = [{ name: "oak_log", count: 3 }];
const recipientAt = (x: number) => ({ Dev: { id: DEV, position: { x, y: 64, z: 0 } } });
const giverAt = { x: 0, y: 64, z: 0 };

/** The recipient paces between two points 1.5 and 1 block east of the giver, every 50 ms, until the returned function stops it. */
function pace(bot: FakeBot, clock: FakeClock) {
  let x = 1.5;
  return clock.every(() => bot.entities[DEV]!.position.set((x = x === 1.5 ? 1 : 1.5), 64, 0), 50);
}

dropTest("a recipient who never stops: [DROP_RECIPIENT_MOVING] and nothing is tossed", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: recipientAt(1.5), position: giverAt }, clock);
  pace(bot, clock);
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.equal(result.status, "failed");
  assert.ok(errorOf(result).startsWith("[DROP_RECIPIENT_MOVING] Dev did not stand still within 2 blocks for 2 s; nothing was tossed."));
  assert.deepEqual(result.drop.dropped, []);
  assert.equal(items()[0]?.count, 3, "nothing left the inventory");
});

dropTest("a recipient who walks off while waited for: the giver walks up again, then tosses once they stand still", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: recipientAt(4), position: giverAt }, clock);
  const walkedTo: number[] = [];
  const dependencies = deps({
    navigate: (async () => {
      walkedTo.push(bot.entities[DEV]!.position.x);
      bot.entity.position.set(bot.entities[DEV]!.position.x - 1.5, 64, 0);
      return { status: "completed", elapsedMs: 5 };
    }) as never,
  });
  clock.after(400, () => bot.entities[DEV]!.position.set(bot.entity.position.x + 6, 64, 0));
  const { recipient } = await run(approachPlayer(bot, "Dev", dependencies, {}));
  assert.equal(recipient.name, "Dev");
  assert.equal(walkedTo.length, 2, "once to reach them, once after they walked beyond 2 blocks");
  assert.ok(bot.entity.position.distanceTo(bot.entities[DEV]!.position) <= 2);
});

dropTest("a chase of a recipient who kept moving, cut by the deadline, is [DROP_RECIPIENT_MOVING], not [DROP_PLAYER_UNREACHABLE]", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: recipientAt(6), position: giverAt }, clock);
  clock.after(300, () => bot.entities[DEV]!.position.set(7, 64, 0));
  clock.after(600, () => bot.entities[DEV]!.position.set(6, 64, 0));
  const chase = (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: chase, recipientWaitMs: 1_000 }), createDiscardedItems()));
  assert.equal(result.status, "failed");
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_MOVING\]/);
});

dropTest("a cancel during the chase is not a moving recipient", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: recipientAt(6), position: giverAt }, clock);
  const owner = new AbortController();
  const chase = (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as never;
  clock.after(200, () => owner.abort(new Error("reflex")));
  await assert.rejects(run(dropItem(bot, handOverRequest, { signal: owner.signal }, deps({ navigate: chase }), createDiscardedItems())), /reflex/);
});

dropTest("a recipient who logs out mid-wait: [DROP_PLAYER_LEFT]", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: recipientAt(1.5), position: giverAt }, clock);
  pace(bot, clock);
  clock.after(300, () => void (bot.players.Dev!.entity = null as never));
  const result = await run(dropItem(bot, handOverRequest, {}, deps(), createDiscardedItems()));
  assert.match(errorOf(result), /^\[DROP_PLAYER_LEFT\]/);
});

/** The giver has no route to make up to a recipient in reach; the only route it takes is the walk off the toss. */
const walkOffAfterToss = (bot: FakeBot) =>
  (async () => {
    bot.entity.position.x -= 6;
    return { status: "completed", elapsedMs: 5 };
  }) as never;

dropTest("a second hand-over after a moving failure succeeds once the recipient stands still", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: recipientAt(1.5), position: giverAt }, clock);
  const pacing = pace(bot, clock);
  const first = await run(dropItem(bot, handOverRequest, {}, deps({ recipientWaitMs: 1_500 }), createDiscardedItems()));
  assert.match(errorOf(first), /^\[DROP_RECIPIENT_MOVING\]/);
  pacing();
  bot.entities[DEV]!.position.set(1.5, 64, 0);
  const second = await run(
    dropItem(bot, handOverRequest, {}, deps({ navigate: walkOffAfterToss(bot) }), createDiscardedItems()),
  );
  assert.equal(second.status, "succeeded", errorOf(second));
  assert.equal(items().length, 0, "the three logs were tossed");
});

dropTest("a recipient who steps away as the route completes is walked up to again, not unreachable", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: recipientAt(6), position: giverAt }, clock);
  let walks = 0;
  const navigate = (async () => {
    walks += 1;
    const x = bot.entities[DEV]!.position.x;
    bot.entity.position.set(x - 2, 64, 0);
    if (walks === 1) bot.entities[DEV]!.position.set(x + 0.3, 64, 0);
    return { status: "completed", elapsedMs: 5 };
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.doesNotMatch(errorOf(result), /DROP_PLAYER_UNREACHABLE/);
  assert.ok(walks >= 2, `${walks} walks`);
});

/** A recipient on a ledge `rise` blocks above the giver, 1 block across. */
const onLedge = (rise: number) => ({ Dev: { id: DEV, position: { x: 1, y: 64 + rise, z: 0 } } });
/** A route that finds no way to a cell beside the ledge. */
const noWayUp = (async () => ({ status: "stopped", elapsedMs: 5, reason: "no path" })) as never;

dropTest("a giver below a ledge, in 3-D reach of a recipient on it, walks up to the ledge's floor before tossing", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: onLedge(1.5), position: giverAt }, clock);
  let walks = 0;
  const navigate = (async () => {
    // The first walk climbs to the ledge's floor; the next is the walk off the toss.
    if (++walks === 1) bot.entity.position.set(0, 65.5, 0);
    else bot.entity.position.x -= 6;
    return { status: "completed", elapsedMs: 5 };
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate }), createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.equal(result.drop.droppedAt.y, 65.5, "1.8 blocks from them in 3-D, but a toss from y 64 rests under the ledge: tossed from its floor");
  assert.equal(items().length, 0);
});

dropTest("a still recipient on a ledge with no way up: [DROP_RECIPIENT_OUT_OF_REACH] naming the height, nothing tossed", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: onLedge(2), position: giverAt }, clock);
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: noWayUp, recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.equal(result.status, "failed");
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_OUT_OF_REACH\] Dev stands still 2 blocks above me/);
  assert.match(errorOf(result), /nothing was tossed/);
  assert.equal(items()[0]?.count, 3);
});

dropTest("a route that never ends toward a still recipient on a pillar: out of reach at the wait's bound, not moving", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: onLedge(2), position: giverAt }, clock);
  const search = (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as never;
  const started = clock.now();
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: search, recipientWaitMs: 1_000 }), createDiscardedItems()));
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_OUT_OF_REACH\]/);
  assert.ok(clock.now() - started <= 1_500, "ends with the wait, not the trade's clock");
});

dropTest("a recipient who moved while the route found no stance is not out of reach: the walk ends as it does today", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: onLedge(2), position: giverAt }, clock);
  const wander = (async () => {
    bot.entities[DEV]!.position.set(1.8, 66, 0);
    return { status: "stopped", elapsedMs: 5, reason: "no path" };
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: wander, recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.doesNotMatch(errorOf(result), /DROP_RECIPIENT_OUT_OF_REACH/);
  assert.match(errorOf(result), /^\[DROP_PLAYER_UNREACHABLE\]/);
});

dropTest("a recipient on a slab, half a block above, is handed to without a walk", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: onLedge(0.5), position: giverAt }, clock);
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: walkOffAfterToss(bot) }), createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.equal(items().length, 0);
});

dropTest("a recipient who stepped once and then stood still on a ledge is out of reach at the bound, not a moving recipient", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: onLedge(2), position: giverAt }, clock);
  clock.after(100, () => bot.entities[DEV]!.position.set(1.4, 66, 0));
  const search = (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: search, recipientWaitMs: 6_000 }), createDiscardedItems()));
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_OUT_OF_REACH\] Dev stands still 2 blocks above me.*Ask them to come down to my floor/);
});

/** The recipient at x 1.5 with another player beside them, on the giver's side. */
const AYLA = 43;
const aylaBeside = { x: 0.7, y: 64, z: 0.9 };
const crowded = { ...recipientAt(1.5), Ayla: { id: AYLA, position: aylaBeside } };
/** A spot on the recipient's far side from Ayla, where a short toss is out of her reach. */
const farSide = { x: 2.8, y: 64, z: -1.3 };

dropTest("another player in reach of the toss: the giver walks to a side where only the recipient reaches it, then tosses", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: crowded, position: giverAt }, clock);
  let walks = 0;
  const navigate = (async () => {
    // The first walk goes round to the far side; the next is the walk off the toss.
    if (++walks === 1) bot.entity.position.set(farSide.x, farSide.y, farSide.z);
    else bot.entity.position.x += 6;
    return { status: "completed", elapsedMs: 5 };
  }) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate }), createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.equal(result.drop.droppedAt.x, farSide.x, "tossed from the far side, not from where it stood in reach");
  assert.equal(items().length, 0);
});

dropTest("a recipient with players all around: [DROP_RECIPIENT_CROWDED] naming them, no walk, nothing tossed", async ({ clock, run }) => {
  const ring = Object.fromEntries([[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz], index) => [`P${index}`, { id: 50 + index, position: { x: 1.5 + dx!, y: 64, z: dz! } }]));
  const { bot, items } = dropBot({ carried, players: { ...recipientAt(1.5), ...ring }, position: { x: 0, y: 64, z: 1 } }, clock);
  let walks = 0;
  const navigate = (async () => ({ status: "completed", elapsedMs: (walks += 1) })) as never;
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate, recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.equal(result.status, "failed");
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_CROWDED\] P0, P1, P2, P3 stand so close to Dev/);
  assert.equal(walks, 0);
  assert.equal(items()[0]?.count, 3);
});

dropTest("no route to the clear side: crowded, and the next hand-over tosses once the other player has left", async ({ clock, run }) => {
  const { bot, items } = dropBot({ carried, players: crowded, position: giverAt }, clock);
  const first = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: noWayUp, recipientWaitMs: 2_000 }), createDiscardedItems()));
  assert.match(errorOf(first), /^\[DROP_RECIPIENT_CROWDED\] Ayla stands so close to Dev/);
  assert.equal(items()[0]?.count, 3);
  bot.entities[AYLA]!.position.set(20, 64, 20);
  const second = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: walkOffAfterToss(bot) }), createDiscardedItems()));
  assert.equal(second.status, "succeeded", errorOf(second));
});

dropTest("a route to the clear side that never ends: crowded at the wait's bound", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: crowded, position: giverAt }, clock);
  const search = (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as never;
  const started = clock.now();
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate: search, recipientWaitMs: 1_000 }), createDiscardedItems()));
  assert.match(errorOf(result), /^\[DROP_RECIPIENT_CROWDED\]/);
  assert.ok(clock.now() - started <= 1_500);
});

dropTest("a player who steps beside the recipient during the still wait sends the giver round before the toss", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: { ...crowded, Ayla: { id: AYLA, position: { x: 20, y: 64, z: 20 } } }, position: giverAt }, clock);
  clock.after(300, () => bot.entities[AYLA]!.position.set(aylaBeside.x, aylaBeside.y, aylaBeside.z));
  let walks = 0;
  const navigate = (async () => {
    walks += 1;
    bot.entity.position.set(farSide.x, farSide.y, farSide.z);
    return { status: "completed", elapsedMs: 5 };
  }) as never;
  await run(approachPlayer(bot, "Dev", deps({ navigate }), {}));
  assert.equal(walks, 1);
});

dropTest("a player who steps up behind the recipient while the giver turns: the toss is aimed again, short of that player's reach", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: { ...recipientAt(1.9), Ayla: { id: AYLA, position: { x: 20, y: 64, z: 20 } } }, position: giverAt }, clock);
  const lookAt = bot.lookAt.bind(bot);
  let looks = 0;
  bot.lookAt = async (point, force) => {
    looks += 1;
    await lookAt(point, force);
    bot.entities[AYLA]!.position.set(2.8, 64, 0);
  };
  const { rest } = await run(approachPlayer(bot, "Dev", deps({ navigate: noWayUp }), {}));
  assert.equal(looks, 2, "turned to the full toss, then to the short one");
  // At the recipient's feet the item rests at x 1.33, 1.47 from Ayla; thrown short at x 0.8, 2.0 from her.
  assert.ok(Math.abs(rest.x - 0.8) < 0.01, `rests at x ${rest.x}`);
});

dropTest("a spectator beside the recipient takes nothing: the giver tosses from where it stands", async ({ clock, run }) => {
  const { bot } = dropBot({ carried, players: crowded, position: giverAt }, clock);
  bot.players.Ayla!.gamemode = 3;
  const { recipient } = await run(approachPlayer(bot, "Dev", deps({ navigate: noWayUp }), {}));
  assert.equal(recipient.distance, 1.5);
});

dropTest("the giver leaves its toss by no more than it needs: 2.5 blocks from where the item rests", async ({ clock, run }) => {
  // Live t27c 2026-12-22: a walk 4 blocks off drew the players talking with the giver after it, over the toss (2 of 5 lost tosses).
  const { bot } = dropBot({ carried, players: recipientAt(1.9), position: giverAt }, clock);
  let nearest: number | undefined;
  const navigate = (async ({ goal }: { goal: Goal }) => {
    const resolved = goal.resolve({ position: bot.entity.position, stance: "supported", entities: new Map() } as never);
    assert.ok(resolved.kind === "active");
    for (let x = 0; nearest === undefined && x >= -8; x -= 1) if (resolved.isSatisfied({ feet: { x, y: 64, z: 0 } } as never, {} as never)) nearest = x;
    bot.entity.position.set((nearest ?? 0) + 0.5, 64, 0);
    return { status: "completed", elapsedMs: 5 };
  }) as never;
  await run(dropItem(bot, handOverRequest, {}, deps({ navigate }), createDiscardedItems()));
  // Tossed from x 0 at a recipient on x 1.9 the item rests at x 1.33: the first cell centre 2.5 behind that is x -1.5.
  assert.equal(nearest, -2);
});

dropTest("the hand-over toss leaves with the aimed pitch when the yaw was already aimed", async ({ clock, run }) => {
  // Live s3r: the walk-up had turned the giver toward the recipient, so an unforced look ended after one tick with the
  // pitch 0.15 rad on its way (Mineflayer `physics.js:164-175`, `:308-311`) and the toss flew level, past the recipient.
  const reach = 0.86;
  const { bot, harness } = dropBot({ carried, players: { Dev: { id: DEV, position: { x: reach, y: 64, z: 0 } } }, position: giverAt }, clock);
  await bot.look(-Math.PI / 2, 0.31, true);
  await clock.advance(50);
  const pitches = pitchesAtTosses(bot, harness.server);
  await run(dropItem(bot, handOverRequest, {}, deps(), createDiscardedItems()));
  const aimed = Math.atan2(64 + tossAimHeight(reach) - (64 + PLAYER_EYE_HEIGHT), reach);
  assert.equal(pitches.length, 1, "one toss");
  assert.ok(Math.abs(pitches[0]! - aimed) < 0.01, `the server held pitch ${pitches[0]} at the toss, aimed ${aimed}`);
});

// Something solid between the giver and a recipient: the walks are the real navigation's, over the fake's blocks.
const BEHIND = { x: 0.5, y: 64, z: 2.4 };
const INFRONT = { x: 0.5, y: 64, z: 0.5 };
const lower = (open: boolean): FakeCell => ({ name: "oak_door", properties: { facing: "south", half: "lower", open, hinge: "left" } });
const upper = (open: boolean): FakeCell => ({ name: "oak_door", properties: { facing: "south", half: "upper", open, hinge: "left" } });

/** A giver at 0.5,0.5 and a recipient 1.9 south of it, with `cells` set into the world. */
function behind(clock: FakeClock, cells: Record<string, FakeCell>, giver = INFRONT, ticksPerSecond = 20) {
  const made = dropBot({ carried, players: { Dev: { id: DEV, position: BEHIND } }, position: giver, ticksPerSecond, tossWaitsForSpawn: true, simulatePhysics: true }, clock);
  for (const [at, cell] of Object.entries(cells)) made.harness.world.setCell(new Vec3(...(at.split(",").map(Number) as [number, number, number])), cell);
  const tossedFrom: Vec3[] = [];
  /** At each toss: whether the flight from the giver's feet got to the recipient, in the world as it then was. */
  const clear: boolean[] = [];
  const read = liveBlockReader(made.bot);
  const tossStack = made.bot.tossStack.bind(made.bot);
  made.bot.tossStack = async (stack) => {
    const giver = made.bot.entity.position.clone();
    tossedFrom.push(giver);
    clear.push(tossFlight(read, giver, BEHIND, Math.hypot(BEHIND.x - giver.x, BEHIND.z - giver.z)));
    await tossStack(stack);
    // The fake's item does not fly: the recipient's pickup is announced, as `drop-item-handover.test.ts` does.
    const item = Object.values(made.bot.entities).find((entity) => entity.name === "item")!;
    made.harness.entities.takenBy(made.bot.entities[DEV]!, item, stack.count);
  };
  return { ...made, tossedFrom, clear };
}

/** Two high of `block` along the given cells. */
const wall = (cells: readonly (readonly [number, number])[], block: FakeCell = "barrier") =>
  Object.fromEntries(cells.flatMap(([x, z]) => [[`${x},64,${z}`, block], [`${x},65,${z}`, block]]));
/** A room's cells x -2..2, z 2..5, walled but for the doorway at 0,1. */
const ROOM = wall([
  ...[-3, -2, -1, 1, 2, 3].map((x) => [x, 1] as const),
  ...[-3, -2, -1, 0, 1, 2, 3].map((x) => [x, 6] as const),
  ...[2, 3, 4, 5].flatMap((z) => [[-3, z], [3, z]] as const),
]);
const roomWithDoor = (open: boolean) => ({ ...ROOM, "0,64,1": lower(open), "0,65,1": upper(open) });

const walking = (bot: FakeBot) => {
  const navigation = createNavigationRuntime(bot);
  return { navigation, dependencies: deps({ navigate: navigation.navigate, createMovements }) };
};

/** A test that waits on the server, at its usual rate and at half of it. */
function atBothRates(name: string, body: (context: DropTestContext, ticksPerSecond: number) => Promise<void>): void {
  for (const ticksPerSecond of [20, 10]) dropTest(`${name} (${ticksPerSecond} tps)`, (context) => body(context, ticksPerSecond));
}

atBothRates("a shut door between at 1.9 blocks: no toss at it, the giver opens it and tosses through", async ({ clock, run }, tps) => {
  const { bot, clear } = behind(clock, roomWithDoor(false), INFRONT, tps);
  const { navigation, dependencies } = walking(bot);
  await using _navigation = navigation;
  const result = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.deepEqual(clear, [true], "one toss, with the way open to the recipient as it left");
});

dropTest("the same door open: tossed at once, from where the giver stands", async ({ clock, run }) => {
  const { bot, tossedFrom } = behind(clock, roomWithDoor(true));
  await run(dropItem(bot, handOverRequest, {}, deps({ navigate: walkOffAfterToss(bot) }), createDiscardedItems()));
  assert.equal(tossedFrom[0]!.z, INFRONT.z);
});

const OBSTACLES: readonly (readonly [string, Record<string, FakeCell>])[] = [
  ["a two-high wall", wall([[0, 1]], "stone")],
  ["a full block", { "0,64,1": "stone" }],
];
for (const [what, cells] of OBSTACLES) {
  dropTest(`${what} between: the giver walks to another cell and tosses from there`, async ({ clock, run }) => {
    // Lidded: nothing to stand on top of, so the way is round it.
    const { bot, tossedFrom } = behind(clock, { ...cells, "0,66,1": "barrier" });
    const { navigation, dependencies } = walking(bot);
    await using _navigation = navigation;
    const result = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
    assert.equal(result.status, "succeeded", errorOf(result));
    assert.ok(tossedFrom[0] && tossedFrom[0].distanceTo(new Vec3(INFRONT.x, 64, INFRONT.z)) > 0.3, `tossed from ${tossedFrom[0]}`);
  });
}

const SHUT_IN = "[DROP_RECIPIENT_OUT_OF_REACH] Dev stands behind something solid, and I found no way to a spot beside them where a toss reaches them; nothing was tossed. Ask them to come out, then hand over again.";

// Walls the game lets a bot dig through: a hand-over digs none of them.
const HOUSE = Object.fromEntries(Object.keys({ ...ROOM, ...wall([[0, 1]]) }).map((at) => [at, "oak_planks"]));
const SHUT_INS: readonly (readonly [string, Record<string, FakeCell>, { x: number; y: number; z: number }])[] = [
  ["on every side", { ...ROOM, ...wall([[0, 1]]) }, INFRONT],
  ["by planks, the giver at the wall", HOUSE, INFRONT],
];
for (const [what, cells, giver] of SHUT_INS) {
  atBothRates(`a recipient shut in ${what}: behind something solid, nothing dug or tossed`, async ({ clock, run }, tps) => {
    const { bot, harness, items, tossedFrom } = behind(clock, cells, giver, tps);
    const { navigation, dependencies } = walking(bot);
    await using _navigation = navigation;
    const result = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
    assert.equal(errorOf(result), SHUT_IN);
    assert.equal(tossedFrom.length, 0);
    assert.equal(items()[0]?.count, 3);
    for (const at of Object.keys(cells)) {
      const [x, y, z] = at.split(",").map(Number) as [number, number, number];
      assert.equal(harness.world.blockAt(new Vec3(x, y, z))?.name, cells[at], `the wall at ${at} stands`);
    }
  });
}

atBothRates("a route that ends at once with no better place is sent twice, not on to the wait's bound", async ({ clock, run }, tps) => {
  // The one cell a toss passes from is the body's own, and the body stands badly in it: the block beside catches the item's edge.
  const at = { x: 0.1, y: 64, z: 0.5 };
  const { bot, items } = behind(clock, { "-1,64,1": "stone" }, at, tps);
  bot.entities[DEV]!.position.set(0.1, 64, 2.4);
  let routes = 0;
  const navigate = (async () => ({ status: "completed", elapsedMs: (routes += 1) })) as never;
  const started = clock.now();
  const result = await run(dropItem(bot, handOverRequest, {}, deps({ navigate }), createDiscardedItems()));
  assert.equal(routes, 2);
  assert.equal(errorOf(result), SHUT_IN);
  assert.equal(items()[0]?.count, 3);
  assert.ok(clock.now() - started < 3_000);
});

atBothRates("a door shut while the giver waits for the recipient to stand still: nothing is tossed at it", async ({ clock, run }, tps) => {
  const { bot, harness, clear } = behind(clock, roomWithDoor(true), INFRONT, tps);
  clock.after(200, () => {
    harness.world.setCell(new Vec3(0, 64, 1), lower(false));
    harness.world.setCell(new Vec3(0, 65, 1), upper(false));
  });
  const { navigation, dependencies } = walking(bot);
  await using _navigation = navigation;
  const result = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.deepEqual(clear, [true]);
});

atBothRates("a door shut while the giver turns to the recipient: nothing is tossed at it", async ({ clock, run }, tps) => {
  const { bot, harness, clear } = behind(clock, roomWithDoor(true), INFRONT, tps);
  const lookAt = bot.lookAt.bind(bot);
  let shut = false;
  bot.lookAt = async (point, force) => {
    await lookAt(point, force);
    if (shut) return;
    shut = true;
    harness.world.setCell(new Vec3(0, 64, 1), lower(false));
    harness.world.setCell(new Vec3(0, 65, 1), upper(false));
  };
  const { navigation, dependencies } = walking(bot);
  await using _navigation = navigation;
  const result = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.ok(shut);
  assert.deepEqual(clear, [true]);
});

dropTest("a shut door with the server stopped: the hand-over ends, nothing tossed, no timer left", async ({ clock, run }) => {
  const { bot, harness, items } = behind(clock, roomWithDoor(false));
  harness.server.stop();
  const { navigation, dependencies } = walking(bot);
  const result = await run(dropItem(bot, handOverRequest, {}, { ...dependencies, recipientWaitMs: 2_000 }, createDiscardedItems()));
  // The wall bound cuts the walk: no way was found in time, which is all that is known.
  assert.match(errorOf(result), /^\[DROP_PLAYER_UNREACHABLE\].* within 2 s\./);
  assert.equal(items()[0]?.count, 3);
  await run(Promise.resolve(navigation[Symbol.asyncDispose]()));
  assert.equal(clock.pendingGlobalTimers(), 0);
});

atBothRates("after its toss inside the room the giver walks out by the door and holds none of the goods", async ({ clock, run }, tps) => {
  // The giver starts inside the room, its door shut behind it.
  const { bot, items } = behind(clock, roomWithDoor(false), { x: 0.5, y: 64, z: 4.5 }, tps);
  const { navigation, dependencies } = walking(bot);
  await using _navigation = navigation;
  const handed = await run(dropItem(bot, handOverRequest, {}, dependencies, createDiscardedItems()));
  assert.equal(handed.status, "succeeded", errorOf(handed));
  const out = await run(navigation.navigate({ movements: createMovements(bot), goal: exactBlockGoal({ x: 0, y: 64, z: -3 }) }));
  assert.equal(out.status, "completed");
  assert.ok(bot.entity.position.z < 0, `outside: ${bot.entity.position}`);
  assert.deepEqual(items(), []);
});
