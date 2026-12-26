// The door-sides driver: what it sends and records, in a lane too; how it ends when the server's answer is late or missing.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { ZERO_ARENA, arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./door-sides.ts";

type Point = readonly [number, number, number];
/** What one walk does: where the body is sampled on the way, where it ends (its target when omitted), how the call settles. */
type Walk = { readonly fail?: string; readonly end?: Point; readonly via?: readonly Point[]; readonly throws?: boolean };

interface Setup {
  readonly walks?: Readonly<Record<string, Walk>>;
  readonly params?: Record<string, unknown>;
  /** Commands the server never answers. */
  readonly unanswered?: RegExp;
  /** Clock ms before the server answers a command. */
  readonly answerAfterMs?: number;
  readonly frame?: ArenaFrame;
  /** A door already standing before the run, open or closed (none: the cells are air until the server answers). */
  readonly standingDoorOpen?: boolean;
  readonly ticksPerSecond?: number;
  readonly stopped?: boolean;
}

const PAD = { x: -11, y: -55, z: 0 };
const CASES = [
  { name: "a", from: { x: -3, y: -55, z: 0 }, to: { x: 3, y: -55, z: 0 } },
  { name: "b", from: { x: 3, y: -55, z: 0 }, to: { x: -3, y: -55, z: 0 } },
];
const DOOR_WALK: Walk = { via: [[0.5, -55, 0.5]] };
const TOP = { minTopY: -53.2, cases: CASES.map(({ name, from, to }) => ({ name, from: { ...from, y: -53 }, to: { ...to, y: -53 } })) };

function fixture(setup: Setup = {}) {
  const frame = setup.frame ?? arenaFrame(ZERO_ARENA);
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(...frame.world([-3.5, -60, 0.5])), groundY: -61,
    server: { ticksPerSecond: setup.ticksPerSecond ?? 20 } });
  const { bot, world } = harness;
  const commands: string[] = [];
  const calls: Record<string, unknown>[] = [];
  const cancellation = new AbortController();
  if (setup.stopped) harness.server.stop();
  const setHalf = (cell: Vec3, half: string, open: boolean, facing = "north", hinge = "left") =>
    world.setCell(cell, { name: "oak_door", properties: { facing, hinge, open, half, powered: false } });
  if (setup.standingDoorOpen !== undefined) {
    for (const [half, y] of [["lower", -55], ["upper", -54]] as const) setHalf(new Vec3(...frame.world([0, y, 0])), half, setup.standingDoorOpen);
  }
  // The two commands the driver sends, as the real server answers them (the door-top scene reads both back).
  const answer = (command: string): void => {
    const set = command.match(/^\/setblock (\S+) (\S+) (\S+) oak_door\[facing=(\w+),hinge=(\w+),open=(\w+),half=(\w+)\]$/u);
    if (set) setHalf(new Vec3(Number(set[1]), Number(set[2]), Number(set[3])), set[7]!, set[6] === "true", set[4]!, set[5]!);
    const tp = command.match(/^\/tp @s (\S+) (\S+) (\S+)$/u);
    if (tp) bot.entity.position.set(Number(tp[1]), Number(tp[2]), Number(tp[3]));
  };
  bot.chat = (command) => {
    commands.push(command);
    if (setup.unanswered?.test(command)) return;
    if (setup.answerAfterMs === undefined) answer(command);
    else clock.after(setup.answerAfterMs, () => answer(command));
  };
  const params = { door: { x: 0, y: -55, z: 0 }, open: true, pad: PAD, cases: CASES, ...setup.params };
  const stand = (at: Point) => {
    bot.entity.position.set(...frame.world(at));
    bot.emit("move", bot.entity.position.clone());
  };
  const [, , padWalkZ] = frame.world([PAD.x, PAD.y, PAD.z + 2]);
  let caseWalks = 0;
  const context = { ...scenarioTestContext({ bot, arena: frame, scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
    call: async (action, input) => {
      calls.push(input);
      const { x, y, z } = input as { x: number; y: number; z: number };
      const name = x === frame.world([PAD.x, 0, 0])[0] && z === padWalkZ ? "pad" : (params.cases as typeof CASES)[caseWalks++]!.name;
      const walk = setup.walks?.[name] ?? {};
      if (walk.throws) throw new Error("connection ended");
      for (const at of walk.via ?? []) stand(at);
      if (walk.end) stand(walk.end);
      else if (!walk.fail) bot.entity.position.set(x + 0.5, y, z + 0.5);
      return { action, durationMs: 1, summary: action, result: walk.fail ? { status: "failed", error: walk.fail } : { status: "succeeded" } };
    } }), signal: cancellation.signal };
  return { clock, bot, commands, calls, context, cancellation };
}

/** The driver run to its end on the fake clock, with what it left behind asserted: no listener, no timer. */
async function drive(setup: Setup = {}) {
  const made = fixture(setup);
  using _timers = made.clock.install();
  const added = listenersAddedSince(made.bot);
  const completion = await made.clock.settle(run(made.context), 120_000);
  assert.equal(added("move"), 0, "no move listener is left");
  assert.equal(getEventListeners(made.cancellation.signal, "abort").length, 0, "no abort listener is left");
  assert.equal(made.clock.pendingGlobalTimers(), 0, "no timer is left");
  const detail = completion.detail ?? "";
  return { ...made, status: completion.status, detail, lines: detail.split("\n") };
}

for (const ticksPerSecond of [20, 10]) {
  test(`every case walks, after the pad walk and the door, and the first line holds the door's box (${ticksPerSecond} tps)`, async () => {
    const { status, detail, lines, calls, commands } = await drive({ ticksPerSecond, answerAfterMs: 1_000, walks: { a: DOOR_WALK } });
    assert.equal(status, "succeeded", detail);
    assert.deepEqual(lines, ["door open=true box=[[0,0,0,0.1875,1,1]]", "case=a result=ok end=3,-55,0 crossed=yes", "case=b result=ok end=-3,-55,0 crossed=no"]);
    const padWalk = { x: -11, y: -55, z: 2, range: 0 };
    assert.deepEqual(calls, [padWalk, { x: 3, y: -55, z: 0, range: 0 }, padWalk, { x: -3, y: -55, z: 0, range: 0 }]);
    assert.deepEqual(commands.slice(0, 4), ["/tp @s -10.5 -55 0.5", "/setblock 0 -55 0 oak_door[facing=north,hinge=left,open=true,half=lower]",
      "/setblock 0 -54 0 oak_door[facing=north,hinge=left,open=true,half=upper]", "/tp @s -2.5 -55 0.5"]);
  });
}

test("a lane moves every cell the driver sends, and the end is reported in arena cells", async () => {
  const { status, detail, calls, commands } = await drive({ frame: arenaFrame({ x: 64, z: 1536 }), walks: { a: DOOR_WALK } });
  assert.equal(status, "succeeded", detail);
  assert.match(detail, /case=a result=ok end=3,-55,0 crossed=yes/u);
  assert.deepEqual(calls.slice(0, 2), [{ x: 53, y: -55, z: 1538, range: 0 }, { x: 67, y: -55, z: 1536, range: 0 }]);
  assert.deepEqual(commands.slice(0, 4), ["/tp @s 53.5 -55 1536.5", "/setblock 64 -55 1536 oak_door[facing=north,hinge=left,open=true,half=lower]",
    "/setblock 64 -54 1536 oak_door[facing=north,hinge=left,open=true,half=upper]", "/tp @s 61.5 -55 1536.5"]);
});

test("a closed-door scene sets a closed door and reads its closed box", async () => {
  const { status, detail, lines, commands } = await drive({ params: { open: false }, answerAfterMs: 1_000 });
  assert.equal(status, "succeeded", detail);
  assert.equal(lines[0], "door open=false box=[[0,0,0.8125,1,1,1]]");
  assert.match(commands[1]!, /open=false,half=lower\]$/u);
  assert.match(commands[2]!, /open=false,half=upper\]$/u);
});

test("a failed walk and one that succeeds short of its cell are recorded as not ok, and the next case still runs", async () => {
  const { status, lines } = await drive({ walks: {
    a: { fail: "[NAVIGATION_STOPPED] no step", end: [-0.5, -55, 0.5] },
    b: { end: [-1.5, -55, 0.5] },
  } });
  assert.equal(status, "failed");
  assert.equal(lines[1], "case=a result=NAVIGATION_STOPPED end=-1,-55,0 crossed=no");
  assert.equal(lines[2], "case=b result=elsewhere end=-2,-55,0 crossed=no");
});

test("on the door's top, crossed means passed over the door, and a drop under its top is not ok", async () => {
  const { status, lines } = await drive({ params: TOP, walks: { a: { via: [[0.5, -52, 0.5]] }, b: { via: [[0.5, -53.5, 0.5]] } } });
  assert.equal(status, "failed");
  assert.equal(lines[1], "case=a result=ok end=3,-53,0 crossed=yes fell=no");
  assert.equal(lines[2], "case=b result=fell end=-3,-53,0 crossed=no fell=yes");
});

// A run that could not be measured: what went wrong, and what its SETUP line says of it.
for (const [what, setup, says] of [
  ["an unanswered door half", { unanswered: /half=upper/u }, /the door's upper half was not read back/u],
  ["an unanswered teleport to the start", { unanswered: /\/tp @s -2\.5/u }, /the teleport to -3,-55,0 was not read back/u],
  ["an unanswered teleport to the pad", { unanswered: /\/tp @s -10\.5/u }, /the teleport to -11,-55,0 was not read back/u],
  ["a door still open in a closed-door scene", { params: { open: false }, standingDoorOpen: true, unanswered: /setblock/u }, /the door's lower half was not read back.*"open":true/u],
  ["a stopped server", { stopped: true, unanswered: /\/tp/u }, /the server's clock stood still/u],
  ["a failed pad walk, its failed edges not forgotten", { walks: { pad: { fail: "[NAVIGATION_STOPPED] no step" } } }, /the walk along the pad did not succeed: .*NAVIGATION_STOPPED/u],
] as const) {
  test(`${what} ends the run as SETUP, with no walk of the case`, async () => {
    const { status, detail, calls } = await drive(setup);
    assert.equal(status, "failed");
    assert.match(detail, /^SETUP case=a: /u);
    assert.match(detail, says);
    assert.equal(calls.filter((input) => (input as { x: number }).x === 3).length, 0);
  });
}

for (const [when, setup, reason] of [
  ["a read-back is awaited", { unanswered: /\/tp/u }, /driver cancelled/u],
  ["a walk throws", { walks: { a: { throws: true } } }, /connection ended/u],
] as const) {
  test(`a run that ends while ${when} leaves no listener and no timer`, async () => {
    const made = fixture(setup);
    using _timers = made.clock.install();
    const added = listenersAddedSince(made.bot);
    if ("unanswered" in setup) made.clock.after(500, () => made.cancellation.abort(new Error("driver cancelled")));
    await assert.rejects(made.clock.settle(run(made.context), 120_000), reason);
    assert.equal(added("move"), 0);
    assert.equal(getEventListeners(made.cancellation.signal, "abort").length, 0);
    assert.equal(made.clock.pendingGlobalTimers(), 0);
  });
}
