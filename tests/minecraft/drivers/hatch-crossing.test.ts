// The hatch-crossing driver: what it sends and counts, in a lane too; how it ends when the server's answer is late, wrong or missing.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { ZERO_ARENA, arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./hatch-crossing.ts";

/** Where a scripted walk leaves the body: past the near edge of the crossed cell, and above or below the floor. */
type End = readonly [past: number, rise: number];
const ACROSS: End = [1.6, 0];
const FELL: End = [0.5, -3];
const SHORT: End = [0.4, 0];
const FLOOR = -55;

const CASES = [
  { name: "floor", block: "stone" },
  { name: "trapdoor-left", block: "oak_trapdoor", facing: "south", side: "left" },
];
const DOOR = { name: "door-ahead", block: "oak_door", facing: "south", side: "ahead" };

interface Setup {
  readonly frame?: ArenaFrame;
  readonly ticksPerSecond?: number;
  readonly stopped?: boolean;
  readonly params?: Record<string, unknown>;
  readonly cases?: readonly object[];
  /** How the walk over `block` ends; across when not said. */
  readonly ends?: (block: string, sprint: boolean) => End;
  /** The places the body passes, one each 200 ms, in place of the one end. */
  readonly path?: readonly End[];
  /** Commands the server never answers. */
  readonly unanswered?: RegExp;
  /** Clock ms before the server answers a command. */
  readonly answerAfterMs?: number;
  /** The server answers that the actor has no position. */
  readonly noPos?: boolean;
  /** Clock ms the body still moves after a walk; null: it never rests. */
  readonly restsAfterMs?: number | null;
  /** The server corrects the body once, during the first walk. */
  readonly corrects?: boolean;
  /** The server's clock stops when a walk begins, and the body does not move. */
  readonly stopsAtWalk?: boolean;
}

/** The server's answers to the driver's commands, as the real one gives them: the block set, the body teleported, the position read. */
function server(made: ReturnType<typeof createFakeBot>, clock: ReturnType<typeof createFakeClock>, setup: Setup) {
  const { bot, world } = made;
  const commands: string[] = [];
  /** The body's speed each time the driver asked where the server holds it. */
  const speedsAtRead: number[] = [];
  const answer = (command: string): void => {
    const set = command.match(/^\/setblock (\S+) (\S+) (\S+) (\w+)(?:\[(.*)\])?$/u);
    if (set) {
      const properties = Object.fromEntries((set[5]?.split(",") ?? []).map((pair) => pair.split("="))
        .map(([key, value]) => [key!, value === "true" ? true : value === "false" ? false : value!]));
      const defaults: Record<string, boolean> = {};
      if (set[4] === "oak_door" || set[4] === "oak_trapdoor") defaults.powered = false;
      if (set[4] === "oak_trapdoor") defaults.waterlogged = false;
      world.setCell(new Vec3(Number(set[1]), Number(set[2]), Number(set[3])), { name: set[4]!, properties: { ...defaults, ...properties } });
    }
    const tp = command.match(/^\/tp @s (\S+) (\S+) (\S+) -90 0$/u);
    if (tp) bot.entity.position.set(Number(tp[1]), Number(tp[2]), Number(tp[3]));
    if (command.startsWith("/tellraw @s ")) {
      const { text } = JSON.parse(command.slice("/tellraw @s ".length)) as { text: string };
      const { x, y, z } = bot.entity.position;
      const read = [x, y, z].map((value) => (setup.noPos ? "0 0" : `1 ${Math.round(value * 1_000)}`)).join(" ");
      bot.emit("messagestr", `${text}${read}`, "system", {} as never);
    }
  };
  bot.chat = (command) => {
    commands.push(command);
    if (command.startsWith("/tellraw")) speedsAtRead.push(bot.entity.velocity.x);
    if (setup.unanswered?.test(command)) return;
    if (setup.answerAfterMs === undefined) answer(command);
    else clock.after(setup.answerAfterMs, () => answer(command));
  };
  return { commands, speedsAtRead };
}

function fixture(setup: Setup = {}) {
  const frame = setup.frame ?? arenaFrame(ZERO_ARENA);
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(...frame.world([-3.5, FLOOR, 0.5])), groundY: -61,
    server: { ticksPerSecond: setup.ticksPerSecond ?? 20 } });
  const { bot } = harness;
  if (setup.stopped) harness.server.stop();
  const answers = server(harness, clock, setup);
  const controls = { forward: false, sprint: false };
  const nearEdge = frame.world([0, 0, 0])[0];
  /** Where the body was, past the near edge, each time the keys were let go. */
  const releasedAt: number[] = [];
  let walks = 0;
  const move = ([past, rise]: End) => {
    bot.entity.position.set(nearEdge + past, FLOOR + rise, bot.entity.position.z);
    bot.emit("move", bot.entity.position.clone());
  };
  // The walk itself is the client's physics, which the scene measures: here each case's end is scripted.
  const walk = () => {
    walks += 1;
    if (setup.corrects && walks === 1) bot.emit("forcedMove");
    if (setup.stopsAtWalk) return void harness.server.stop();
    const block = bot.blockAt(new Vec3(...frame.world([0, FLOOR - 1, 0])))!.name;
    const path = setup.path ?? [setup.ends?.(block, controls.sprint) ?? ACROSS];
    path.forEach((place, index) => clock.after(200 * index, () => move(place)));
    if (setup.restsAfterMs === undefined) return;
    bot.entity.velocity.set(0.2, 0, 0);
    if (setup.restsAfterMs !== null) clock.after(setup.restsAfterMs, () => bot.entity.velocity.set(0, 0, 0));
  };
  bot.setControlState = (key, value) => {
    controls[key as keyof typeof controls] = value;
    if (key === "forward" && value) clock.after(200, walk);
  };
  bot.clearControlStates = () => {
    releasedAt.push(Number((bot.entity.position.x - nearEdge).toFixed(3)));
    controls.forward = controls.sprint = false;
  };
  bot.lookAt = async () => {};
  const cancellation = new AbortController();
  const params = { gap: { x: 0, y: FLOOR - 1, z: 0 }, runUp: 2.5, crossings: 2, cases: setup.cases ?? CASES, ...setup.params };
  const reasons: string[] = [];
  const context = { ...scenarioTestContext({ bot, arena: frame, scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
    call: async () => { throw new Error("this driver calls no action"); } }), signal: cancellation.signal,
    progress: (reason: string) => void reasons.push(reason) };
  return { clock, bot, ...answers, releasedAt, controls, context, cancellation, reasons };
}

/** The driver run to its end on the fake clock, with what it left behind asserted: no listener, no timer, no key held. */
async function drive(setup: Setup = {}) {
  const made = fixture(setup);
  using _timers = made.clock.install();
  const added = listenersAddedSince(made.bot);
  const completion = await made.clock.settle(run(made.context), 600_000);
  for (const event of ["move", "forcedMove", "messagestr"]) assert.equal(added(event), 0, event);
  assert.equal(getEventListeners(made.cancellation.signal, "abort").length, 0, "no abort listener is left");
  assert.equal(made.clock.pendingGlobalTimers(), 0, "no timer is left");
  assert.deepEqual(made.controls, { forward: false, sprint: false });
  return { ...made, status: completion.status, lines: (completion.detail ?? "").split("\n") };
}

/** The `crossed`, `fell` and `other` counts of each line. */
const counts = (lines: readonly string[]) => lines.map((line) => line.match(/^case=\S+ gait=\S+ crossed=\S+ fell=\d+ other=\d+/u)?.[0]);

for (const ticksPerSecond of [20, 10]) {
  test(`each case is set, then walked and sprinted from starts a stride apart, and counted by the server's position (${ticksPerSecond} tps)`, async () => {
    const { status, lines, commands, reasons } = await drive({ ticksPerSecond, answerAfterMs: 1_000,
      ends: (block, sprint) => (block === "oak_trapdoor" ? (sprint ? SHORT : FELL) : ACROSS) });
    assert.equal(status, "succeeded", lines.join("\n"));
    assert.deepEqual(counts(lines), [
      "case=floor gait=walk crossed=2/2 fell=0 other=0",
      "case=floor gait=sprint crossed=2/2 fell=0 other=0",
      "case=trapdoor-left gait=walk crossed=0/2 fell=2 other=0",
      "case=trapdoor-left gait=sprint crossed=0/2 fell=0 other=2",
    ]);
    assert.match(lines[2]!, / dipped=2 /u);
    assert.match(lines[3]!, / dipped=0 .* otherAt=0\.400,-55\.000,0\.500$/u);
    assert.deepEqual(commands.filter((command) => command.startsWith("/setblock")),
      ["/setblock 0 -57 0 air", "/setblock 0 -56 0 stone", "/setblock 0 -57 0 air", "/setblock 0 -56 0 oak_trapdoor[facing=south,half=bottom,open=true]"]);
    const starts = commands.filter((command) => command.startsWith("/tp")).slice(0, 4);
    assert.deepEqual(starts, ["/tp @s -2.5000 -55 0.5000 -90 0", "/tp @s -2.3921 -55 0.5000 -90 0",
      "/tp @s -2.5000 -55 0.5000 -90 0", "/tp @s -2.3597 -55 0.5000 -90 0"]);
    assert.equal(reasons.length, 8);
  });
}

test("a lane moves every cell the driver sends, and a resting place is reported in arena cells", async () => {
  const { status, lines, commands } = await drive({ frame: arenaFrame({ x: 64, z: 1536 }), cases: [DOOR], ends: () => SHORT, answerAfterMs: 1_000 });
  assert.equal(status, "succeeded", lines.join("\n"));
  assert.match(lines[0]!, /otherAt=0\.400,-55\.000,0\.500$/u);
  assert.deepEqual(commands.slice(1, 4), ["/setblock 64 -57 1536 oak_door[facing=south,hinge=left,open=true,half=lower]",
    "/setblock 64 -56 1536 oak_door[facing=south,hinge=left,open=true,half=upper]", "/tp @s 61.5000 -55 1536.5000 -90 0"]);
});

test("a stone floor that is not crossed every time fails the run", async () => {
  const { status, lines } = await drive({ ends: (block, sprint) => (block === "stone" && sprint ? SHORT : ACROSS) });
  assert.equal(status, "failed");
  assert.equal(counts(lines)[1], "case=floor gait=sprint crossed=0/2 fell=0 other=2");
});

for (const [end, counted] of [
  [[1.29, 0], "crossed=0/2 fell=0 other=2"], [[1.31, 0], "crossed=2/2 fell=0 other=0"],
  [[1.6, -0.02], "crossed=0/2 fell=0 other=2"],
  [[0.5, -0.59], "crossed=0/2 fell=0 other=2"], [[0.5, -0.61], "crossed=0/2 fell=2 other=0"],
] as const) {
  test(`a body at rest ${end[0]} past the near edge and ${end[1]} from the floor counts as ${counted}`, async () => {
    const { lines } = await drive({ cases: [CASES[1]!], ends: () => end });
    assert.equal(counts(lines)[0], `case=trapdoor-left gait=walk ${counted}`);
  });
}

test("the keys are let go once the body is 1.5 past the near edge, not before", async () => {
  const { releasedAt } = await drive({ cases: [CASES[1]!], path: [[1.45, 0], [1.55, 0], [1.7, 0]] });
  assert.deepEqual(releasedAt, [1.55, 1.55, 1.55, 1.55]);
});

test("the position is read once the body rests, and a correction during a walk is counted", async () => {
  const { lines, speedsAtRead } = await drive({ cases: [CASES[1]!], restsAfterMs: 500, corrects: true });
  assert.deepEqual(speedsAtRead, [0, 0, 0, 0]);
  assert.match(lines[0]!, / corrected=1$/u);
  assert.match(lines[1]!, / corrected=0$/u);
});

test("a server that stops during a walk ends the walk and lets the keys go", async () => {
  const { status, lines } = await drive({ cases: [CASES[1]!], stopsAtWalk: true });
  assert.equal(status, "succeeded", lines.join("\n"));
  assert.equal(counts(lines)[0], "case=trapdoor-left gait=walk crossed=0/2 fell=0 other=2");
});

for (const [what, setup, says] of [
  ["a block the server never sets", { unanswered: /oak_trapdoor/u }, /^SETUP case=trapdoor-left: the client reads stone over air$/u],
  ["a panel read on another side", { cases: [{ ...CASES[1], side: "right" }] }, /^SETUP case=trapdoor-left: the panel is not on the right side: /u],
  ["a stopped server that sets nothing", { stopped: true, unanswered: /\/setblock/u }, /^SETUP case=floor: /u],
] as const) {
  test(`${what} ends the run as SETUP`, async () => {
    const { status, lines } = await drive(setup);
    assert.equal(status, "failed");
    assert.match(lines[0]!, says);
  });
}

for (const params of [{ crossings: 0 }, { runUp: 0 }, { cases: [] }]) {
  test(`params ${JSON.stringify(params)} are refused before anything is sent`, async () => {
    const made = fixture({ params });
    await assert.rejects(run(made.context), /Too small/u);
    assert.deepEqual(made.commands, []);
  });
}

for (const [when, setup, abort, reason] of [
  ["a teleport is not read back", { unanswered: /\/tp/u }, false, /the teleport to -2\.5000 was not read back/u],
  ["the server has stopped and a teleport is awaited", { stopped: true, unanswered: /\/tp/u }, false, /the teleport to -2\.5000 was not read back/u],
  ["the run is cancelled during a walk", {}, true, /driver cancelled/u],
  ["the body never comes to rest", { restsAfterMs: null }, false, /the body did not come to rest/u],
  ["the position read is never answered", { unanswered: /tellraw/u }, false, /reply missing/u],
  ["the server stops before the position read is answered", { unanswered: /tellraw/u, stopsAtWalk: true }, false, /server stalled/u],
  ["the server answers no position", { noPos: true }, false, /answered no Pos/u],
] as const) {
  test(`a run where ${when} leaves no listener, no timer and no key held`, async () => {
    const made = fixture(setup);
    using _timers = made.clock.install();
    const added = listenersAddedSince(made.bot);
    if (abort) {
      const press = made.bot.setControlState;
      made.bot.setControlState = (key, value) => {
        press(key, value);
        if (key === "forward" && value) made.clock.after(100, () => made.cancellation.abort(new Error("driver cancelled")));
      };
    }
    await assert.rejects(made.clock.settle(run(made.context), 600_000), reason);
    assert.equal(made.clock.pendingGlobalTimers(), 0, "no timer is left");
    for (const event of ["move", "forcedMove", "messagestr"]) assert.equal(added(event), 0, event);
    assert.equal(getEventListeners(made.cancellation.signal, "abort").length, 0);
    assert.deepEqual(made.controls, { forward: false, sprint: false });
  });
}
