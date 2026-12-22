/**
 * The way out of a pen after the lane (plan 2026-12-14-animal-farm-capture-a3 task b5b, exit N of plan -a4 task d1a; facts `animal-pen-exit.md` "For `lead-pen.ts`"): the gates
 * shut from the lane cell, the food put away there, the settle of `PEN_LEAVE_SETTLE`, the walk alone along the row to the doorway cell, then, with no wait and no read of the
 * followers, the open of the first gate, the walk out until the body is clear of the gate cell and the shut at once. The whole call runs on the shared fake bot with the real
 * physics engine: the bot's client ticks 20 a second whatever the server rate, the cows are the fake's tempt answer (`fake-bot-tempt.ts`), a gate use is the fake's answer
 * measured by contract check `gate-open-shut`. `watch` records what the bot did in order: the gate uses as the server heard them, the key presses and lifts, the food leaving
 * the hand, each with its client tick and the world age.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { cellIntersectsPlayerBody } from "../../utils/index.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { useGate } from "../use-gate/index.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../../world/world-age.js";
import { formatLeadAnimalsResult } from "./lead-animals.js";
import { PEN_LEAVE_SETTLE, PEN_SHUT_SETTLE, leadIntoPen, penWaitWallMs } from "./lead-pen.js";
import { COW_A, COW_B, RATES, cowAt, here, lead } from "./lead-fixtures.test.js";
import { GATES, SIDES, gateOpen, insideBox, penCells, penRequest, penYard } from "./lead-pen-fixtures.test.js";

/** What the call tells a model that stands inside its pen with the gates shut (the plan's words). */
const INSIDE_SHUT = "you are inside your pen with the gates shut; walking out opens a gate";
/** The same with the food still in the hand (a cancel or a stop between the last inside shut and the food away). */
const INSIDE_SHUT_FOOD = "you are inside your pen with the gates shut and the food still in your hand, so the animals follow: put it away or equip another item, then walk out (it opens a gate)";
/** What the call tells a model when a gate reads open and the bot has not shut it from outside yet. */
const GATES_OPEN = "the gates read open: shut each with use_gate once you stand outside the pen";
/** The same with the food still in the hand: the animals follow through the open gates while it is. */
const GATES_OPEN_FOOD = "the gates read open and the food is still in your hand, so the animals follow: put it away or equip another item, shut each gate with use_gate once you stand outside the pen";
/**
 * What lies between the key's lift at a walk's end and the gate use sent after it, with no wait of the call's: the use's own look. Measured on the fake at both rates: 11 client
 * ticks to look at the gate from the doorway cell, 20 to turn round and look back at it from outside. A server-paced wait of any length ends at an age packet 21 or more world ticks
 * after it starts (origin + ticks + 20, packets every 20), so 20 world ticks tell a wait from a look at 20 tps, and the client ticks (a wait adds 42 or more at 10 tps) at both.
 */
const OPEN_LOOK_CLIENT_TICKS = 15;
const SHUT_LOOK_CLIENT_TICKS = 25;
const NO_WAIT_WORLD_TICKS = 20;

interface Mark {
  readonly what: string;
  readonly tick: number;
  readonly age: number;
  readonly body: boolean;
  readonly feet: Vec3;
}

/** The bot's doings in order, each marked with its client tick and the world age (a gate use at the server's hearing of it). Disposed with the test. */
function watch(f: ReturnType<typeof lead>) {
  const { bot, server } = f.harness;
  const marks: Mark[] = [];
  let tick = 0;
  const onTick = () => { tick += 1; };
  bot.on("physicsTick", onTick);
  const mark = (what: string, cell: { x: number; y: number; z: number } = { x: 2, y: 64, z: 9 }) => {
    if (marks.at(-1)?.what === what) return;
    marks.push({ what, tick, age: server.gameTime, body: cellIntersectsPlayerBody(cell, bot.entity.position), feet: bot.entity.position.clone() });
  };
  const gateHooks: ((what: string) => void)[] = [];
  const unsubscribe = server.onPacket("block_place", (data) => {
    const { location } = data as { location: Vec3 };
    const open = bot.blockAt(location)?.getProperties().open;
    const what = `gate ${location.x},${location.z} ${open === true ? "shut" : "open"}`;
    mark(what, location);
    for (const hook of gateHooks) hook(what);
  });
  const press = bot.setControlState.bind(bot);
  let heldBefore = bot.heldItem?.name ?? null;
  const hooks: ((what: string) => void)[] = [];
  bot.setControlState = (control, state) => {
    if (control === "forward") {
      const held = bot.heldItem?.name ?? null;
      if (held !== heldBefore) mark(`held ${held}`);
      heldBefore = held;
      mark(state ? "walk" : "lift");
      for (const hook of hooks) hook(state ? "walk" : "lift");
    }
    press(control, state);
  };
  return {
    marks,
    /** A hook run at every walk start or lift of the key, before it is applied. */
    onKey: (hook: (what: string) => void) => void hooks.push(hook),
    /** A hook run in the server's hearing of each gate use, before the answer. */
    onGateUse: (hook: (what: string) => void) => void gateHooks.push(hook),
    /** The held item's change, read now (the poll of a driver loop). */
    heldNow: () => {
      const held = bot.heldItem?.name ?? null;
      if (held !== heldBefore) mark(`held ${held}`);
      heldBefore = held;
    },
    whats: () => marks.map((entry) => entry.what),
    [Symbol.dispose]: () => {
      bot.off("physicsTick", onTick);
      unsubscribe();
      bot.setControlState = press;
    },
  };
}

type Call = ReturnType<ReturnType<typeof lead>["runWith"]>;

/** Advance the server one tick at a time, noting the held item's changes, until the call has settled or `until` (read before each tick) says stop: the caller awaits the call. */
async function advanceUntil(f: ReturnType<typeof lead>, watched: ReturnType<typeof watch>, pending: Call, until: () => boolean = () => false): Promise<void> {
  let settled = false;
  void pending.then(() => { settled = true; });
  for (let step = 0; step < 8_000 && !settled && !until(); step += 1) {
    await f.advance(1);
    watched.heldNow();
  }
}

/** Run the call to its end. */
async function drive(f: ReturnType<typeof lead>, watched: ReturnType<typeof watch>, pending: Call) {
  await advanceUntil(f, watched, pending);
  return await pending;
}

/** The gate uses the server heard, in order. The first two open the gates for the cows. */
const gateUses = (watched: ReturnType<typeof watch>) => watched.whats().filter((what) => what.startsWith("gate"));
/** Whether the first gate was opened for the way out: its second open (the first one lets the cows in). */
const exitOpened = (watched: ReturnType<typeof watch>) => gateUses(watched).filter((what) => what === "gate 2,9 open").length >= 2;
const phaseOf = (f: ReturnType<typeof lead>) => f.progress()?.checkpoint.phase;
const insideCount = (f: ReturnType<typeof lead>) => [COW_A, COW_B].filter((id) => insideBox(f, id)).length;

test("the way out's numbers are the facts row's (animal-pen-exit.md \"For lead-pen.ts\"): 5 after each inside shut, the settle 40", () => {
  assert.deepEqual([PEN_SHUT_SETTLE, PEN_LEAVE_SETTLE], [5, 40]);
});

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`two cows into the pen, the gates shut: every step in its order, the food away, the bot outside, both cows inside ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const phases: string[] = [];
    const pending = f.runWith(leadIntoPen, penRequest());
    await advanceUntil(f, watched, pending, () => { const p = phaseOf(f); if (p !== undefined && phases.at(-1) !== p) phases.push(p); return false; });
    const result = await pending;
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    // The walk in in legs of LEAD_LEG: 6 blocks to the far row are a leg of 5 and a leg of 1 with a wait between, then the corner, the lane, the way out.
    assert.deepEqual(phases.slice(phases.indexOf("opening the gates")), ["opening the gates", "walking in", "waiting in the pen", "walking in", "walking to the corner", "waiting at the corner", "walking down the lane", "waiting in the lane", "shutting the gates", "settling before the walk out", "walking to the gate", "opening the gate", "walking out", "shutting the gate"]);
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen, result.food], [2, 0, 2, false, "wheat"]);
    assert.ok(insideBox(f, COW_A) && insideBox(f, COW_B), "both cows are inside the box");
    assert.deepEqual([gateOpen(f, GATES[0]!), gateOpen(f, GATES[1]!)], [false, false]);
    assert.notEqual(f.harness.bot.heldItem?.name, "wheat", "the food is away");
    assert.ok(here(f).z < 9, `the bot stands outside the pen: ${here(f)}`);
    assert.deepEqual(f.leftOpen, [], "a bring that ends with its gates shut hands nothing");
    assert.equal(formatLeadAnimalsResult(result), `led 2 cow into the pen (0 lost); the gates read shut`);
    assert.equal(f.harness.bot.controlState.forward, false);
  });

  test(`the food goes away at the lane cell before the walk to the doorway: shut, shut, held item changed, settle, walk, open, walk, shut ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    const shutFirst = watched.marks.findIndex(({ what }) => what === "gate 2,9 shut");
    const order = watched.marks.slice(shutFirst).filter(({ what }) => what !== "lift");
    assert.deepEqual(order.map(({ what }) => what), ["gate 2,9 shut", "gate 3,9 shut", "held null", "walk", "gate 2,9 open", "walk", "gate 2,9 shut"]);
    const [, secondShut, held, walk] = order as [Mark, Mark, Mark, Mark];
    assert.ok(Math.abs(here(f).x - 2.5) < 1 && here(f).z < 9);
    assert.ok(held.feet.distanceTo(new Vec3(4.5, 64, 10.5)) < 0.7, `the food went away at the lane cell: ${held.feet}`);
    assert.ok(held.age - secondShut.age >= PEN_SHUT_SETTLE, `a wait of ${PEN_SHUT_SETTLE} after the second inside shut: ${held.age - secondShut.age} world ticks`);
    // A server-paced wait ends at the first age packet at or past the packet age it started from + its ticks + AGE_PACKET_TICKS (`server-paced.ts`): never before its ticks, at most 2 packets late.
    const settle = walk.age - held.age;
    assert.ok(settle >= PEN_LEAVE_SETTLE && settle <= PEN_LEAVE_SETTLE + 2 * AGE_PACKET_TICKS, `the settle between the food leaving the hand and the walk: ${settle} world ticks`);
  });

  test(`the open follows the arrival with no world-age wait, and the shut is sent at the walk's end ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    const { marks } = watched;
    const after = (use: number) => {
      const lift = marks.slice(0, use).findLast(({ what }) => what === "lift")!;
      return { ticks: marks[use]!.tick - lift.tick, age: marks[use]!.age - lift.age };
    };
    const open = after(marks.findLastIndex(({ what }) => what === "gate 2,9 open"));
    assert.ok(open.ticks <= OPEN_LOOK_CLIENT_TICKS && open.age < NO_WAIT_WORLD_TICKS, `the open came ${open.ticks} client ticks and ${open.age} world ticks after the walk's end`);
    const shut = after(marks.findLastIndex(({ what }) => what === "gate 2,9 shut"));
    assert.ok(shut.ticks <= SHUT_LOOK_CLIENT_TICKS && shut.age < 2 * NO_WAIT_WORLD_TICKS, `the shut came ${shut.ticks} client ticks and ${shut.age} world ticks after the walk's end`);
  });

  test(`the exit walk ends with the body clear of the gate cell: the shut is sent past the gate's outer face ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    const shut = watched.marks.findLast(({ what }) => what === "gate 2,9 shut")!;
    assert.equal(shut.body, false, "the body does not meet the gate cell at the shut");
    assert.ok(shut.feet.z < 9 - 0.3 && shut.feet.z > 9 - 1.2, `the feet are past the outer face z 9 by the walk's own stop: ${shut.feet.z}`);
    assert.ok(Math.abs(shut.feet.x - 2.5) < 0.3, `in the gate's column: ${shut.feet.x}`);
  });

  test(`one step more, then shut: a body still in the gate cell at the walk's end walks 0.5 further and shuts once ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    let teleported = false;
    watched.onKey((what) => {
      // The first lift after the open: the body stops short, in the gate cell (a glide that did not carry it out).
      if (what === "lift" && exitOpened(watched) && !teleported) {
        teleported = true;
        f.harness.bot.entity.position.set(2.5, 64, 8.8);
        f.harness.bot.entity.velocity.set(0, 0, 0);
      }
    });
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(teleported, "the body was stopped short once");
    assert.deepEqual(gateUses(watched).slice(-2), ["gate 2,9 open", "gate 2,9 shut"], "one open and one shut, no second shut");
    const whats = watched.whats();
    assert.deepEqual(whats.slice(whats.lastIndexOf("gate 2,9 open") + 1, whats.lastIndexOf("gate 2,9 shut")), ["walk", "lift", "walk", "lift"], "the walk out, then one step more");
    const shut = watched.marks.findLast(({ what }) => what === "gate 2,9 shut")!;
    assert.equal(shut.body, false);
    assert.ok(shut.feet.z < 8.7, `0.5 further out than the cell's edge: ${shut.feet.z}`);
    assert.equal(result.gateOpen, false);
  });

  const blockedWays: { name: string; block: (f: ReturnType<typeof lead>, watched: ReturnType<typeof watch>) => void }[] = [
    {
      name: "the body stays in the gate cell after the extra step",
      block: (f, watched) => watched.onKey((what) => {
        if (what === "lift" && exitOpened(watched)) {
          f.harness.bot.entity.position.set(2.5, 64, 8.8);
          f.harness.bot.entity.velocity.set(0, 0, 0);
        }
      }),
    },
    {
      name: "a wall outside the gate: the walk out does not arrive",
      block: (f, watched) => watched.onKey((what) => {
        if (what === "walk" && exitOpened(watched) && f.harness.bot.blockAt(new Vec3(2, 64, 8))?.name === "air") {
          f.harness.world.setCell(new Vec3(2, 64, 8), "stone");
          f.harness.world.setCell(new Vec3(2, 65, 8), "stone");
        }
      }),
    },
  ];
  for (const way of blockedWays) {
    test(`blocked from stepping out (${way.name}): gateOpen true, the text names the gate and the next step, no shut is sent ${rate}`, async () => {
      using f = penYard(tps);
      using watched = watch(f);
      way.block(f, watched);
      const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(result.error, "[LEAD_GATE_OPEN] the gate at x=2 y=64 z=9 is open: you could not step clear of it; step out of its cell, then shut it with use_gate");
      assert.equal(result.gateOpen, true);
      assert.equal(watched.whats().filter((what) => what === "gate 2,9 shut").length, 1, "only the inside shut: nothing was sent to shut the gate with the body in it");
      assert.deepEqual(f.leftOpen, [[GATES[0]]], "the gate with the body in its cell is not shut at the stop: the navigator gets it");
    });
  }

  test(`two cows at a one-gate pen stay outside: the call says how many came in and how many stayed ${rate}`, async () => {
    using f = penYard(tps, { cells: penCells([GATES[0]!]) });
    using watched = watch(f);
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest({ gates: [GATES[0]] })));
    // The fake holds two tempted cows at a 1-wide doorway (`fake-bot-tempt.ts` PAIR_REACH, facts `animal-farm.md` "The open gate" arm E: two cows stopped outside, 12 of 12).
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen], [2, 0, 0, false]);
    assert.equal(formatLeadAnimalsResult(result), "led 0 cow into the pen (0 lost, 2 outside); the gates read shut");
    assert.equal(gateOpen(f, GATES[0]!), false);
  });

  for (const [side, scene] of Object.entries(SIDES)) {
    test(`the gates on the ${side} side: the way out ends past the gate's outer face with the body clear, the gate shut, no cow lost ${rate}`, async () => {
      const [x, z] = scene.start;
      // The cows beside the bot (2 blocks across) and one 2 blocks nearer the gate, as the south scene's (`TWO_COWS`), turned to the side's axis.
      const alongZ = side === "north";
      const toward = Math.sign((alongZ ? scene.gates[0]!.z - z : scene.gates[0]!.x - x));
      const cows = alongZ
        ? { [COW_A]: cowAt(x - 2, z), [COW_B]: cowAt(x - 2, z + 2 * toward) }
        : { [COW_A]: cowAt(x, z - 2), [COW_B]: cowAt(x + 2 * toward, z - 2) };
      using f = penYard(tps, { cells: penCells(scene.gates, scene.facing), position: new Vec3(x, 64, z), entities: cows });
      using watched = watch(f);
      const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest({ gates: scene.gates })));
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.deepEqual([result.followed, result.lost, result.gateOpen], [2, 0, false]);
      const lastShut = watched.marks.findLast((mark) => mark.what.endsWith(" shut") && mark.what.startsWith("gate"));
      const first = scene.gates[0]!;
      assert.equal(lastShut?.what, `gate ${first.x},${first.z} shut`, "the first gate is the one shut last");
      assert.equal(lastShut?.body, false, "the body is clear of the gate's cell at the shut");
      assert.ok(scene.past(lastShut!.feet), `the shut was sent with the feet at ${lastShut!.feet.toString()}, not past the outer face`);
      assert.equal(gateOpen(f, first), false);
    });
  }

  test(`a cancel during the settle after the inside shut: the receipt says gates shut, food away, cows inside as read, and what the model can do; nothing is left ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "settling before the walk out");
    assert.equal(phaseOf(f), "settling before the walk out");
    cancel.abort(new Error("cancelled in the settle"));
    const result = await pending;
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.error, `cancelled in the settle; 2 following; ${INSIDE_SHUT}`);
    assert.deepEqual([result.gateOpen, result.inside], [false, insideCount(f)]);
    assert.notEqual(f.harness.bot.heldItem?.name, "wheat", "the food is away");
    assert.equal(f.harness.bot.controlState.forward, false);
  });

  test(`a reflex during the walk alone to the doorway: the same receipt ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const takeover = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), takeover.signal);
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "walking to the gate");
    assert.equal(phaseOf(f), "walking to the gate");
    takeover.abort(new Error("reflex takeover"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.error, `reflex takeover; 2 following; ${INSIDE_SHUT}`);
    assert.deepEqual([result.gateOpen, result.inside], [false, insideCount(f)]);
    assert.equal(f.harness.bot.controlState.forward, false, "the key is lifted");
  });

  test(`a death between the arrival at the doorway and the open: the receipt says the gates are shut, no gate use was sent ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const death = new AbortController();
    watched.onKey((what) => {
      // The walk alone's lift (the first lift after the food left the hand): the bot dies before the open.
      if (what === "lift" && watched.whats().includes("held null") && !death.signal.aborted) death.abort(new Error("bot died"));
    });
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest(), death.signal));
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.error, `bot died; 2 following; ${INSIDE_SHUT}`);
    assert.equal(result.gateOpen, false);
    assert.deepEqual(gateUses(watched).slice(2), ["gate 2,9 shut", "gate 3,9 shut"], "after the two opens that let the cows in: the two inside shuts only");
  });

  test(`a cancel after the open: gateOpen true and no claim of the gates being shut ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
    await advanceUntil(f, watched, pending, () => gateOpen(f, GATES[0]!) === true && watched.whats().includes("held null"));
    cancel.abort(new Error("cancelled at the open"));
    const result = await pending;
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.error, `cancelled at the open; 2 following; ${GATES_OPEN}`);
    assert.equal(result.gateOpen, true);
  });

  /** A cancel at each phase of the way out the cases above leave out (T13): the phase, when to cancel in it, and the text the receipt must carry. */
  const cancelPhases: { phase: string; ready: (f: ReturnType<typeof lead>) => boolean; text: string; gateOpen: boolean; foodInHand: boolean }[] = [
    // The first gate shut, the second still open: the gates read open.
    { phase: "shutting the gates", ready: (f) => gateOpen(f, GATES[0]!) === false && gateOpen(f, GATES[1]!) === true, text: GATES_OPEN_FOOD, gateOpen: true, foodInHand: true },
    // Both shut, in the settle after the last: inside, every gate shut, the food still in the hand, so the animals follow.
    { phase: "shutting the gates", ready: (f) => gateOpen(f, GATES[1]!) === false, text: INSIDE_SHUT_FOOD, gateOpen: false, foodInHand: true },
    // The cancel lands while the food is being taken out of the hand (`unequip` is the call in that phase: the hook below aborts as it starts); the stack stays in its slot.
    { phase: "putting the food away", ready: () => true, text: INSIDE_SHUT, gateOpen: false, foodInHand: false },
    { phase: "walking out", ready: () => true, text: GATES_OPEN, gateOpen: true, foodInHand: false },
  ];
  for (const [index, want] of cancelPhases.entries()) {
    test(`a cancel in the phase "${want.phase}" (case ${index + 1}): the receipt carries the text of what the gates read and where the food is ${rate}`, async () => {
      using f = penYard(tps);
      using watched = watch(f);
      const cancel = new AbortController();
      const unequip = f.harness.bot.unequip.bind(f.harness.bot);
      const inFoodPhase = want.phase === "putting the food away";
      let phaseAtAbort: string | undefined;
      if (inFoodPhase) {
        f.harness.bot.unequip = async (slot) => {
          phaseAtAbort = phaseOf(f);
          cancel.abort(new Error("cancelled here"));
          await unequip(slot);
        };
      }
      const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
      if (!inFoodPhase) {
        await advanceUntil(f, watched, pending, () => phaseOf(f) === want.phase && want.ready(f));
        assert.equal(phaseOf(f), want.phase);
        cancel.abort(new Error("cancelled here"));
      }
      if (inFoodPhase) await advanceUntil(f, watched, pending);
      const result = await pending;
      assert.equal(result.status, "cancelled", JSON.stringify(result));
      if (inFoodPhase) assert.equal(phaseAtAbort, want.phase, "the cancel came in the food phase");
      assert.equal(result.error, `cancelled here; 2 following; ${want.text}`);
      assert.equal(result.gateOpen, want.gateOpen);
      assert.equal(f.harness.bot.heldItem?.name === "wheat", want.foodInHand, `the food in the hand: ${f.harness.bot.heldItem?.name}`);
      assert.equal(f.harness.bot.controlState.forward, false);
    });
  }

  test(`a cancel while the last shut is sent from outside: the gate reads as it is and the text says only what is true ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "shutting the gate");
    cancel.abort(new Error("cancelled at the last shut"));
    const result = await pending;
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    const reads = gateOpen(f, GATES[0]!);
    assert.equal(result.gateOpen, reads);
    assert.equal(result.error, reads ? `cancelled at the last shut; 2 following; ${GATES_OPEN}` : "cancelled at the last shut; 2 following");
  });

  test(`the 5-tick settle is never cut short by its wall: started at each of the 20 world ages of a packet interval, it ends on its ticks ${rate}`, async () => {
    // The old wall `serverPacedWallMs(5)` (3.75 s) is shorter than the 4 s the packet at origin + 5 + 20 ticks needs at 10 tps: a wait started within about 2.5 ticks after a packet ended "wall" there.
    const ends: string[] = [];
    for (let offset = 0; offset < AGE_PACKET_TICKS; offset += 1) {
      using f = lead({ tps });
      await f.advance(offset);
      const pending = waitForServerPaced(f.harness.bot, PEN_SHUT_SETTLE, { wallMs: penWaitWallMs(PEN_SHUT_SETTLE) });
      let settled = false;
      void pending.then(() => { settled = true; });
      for (let step = 0; step < 200 && !settled; step += 1) await f.advance(1);
      ends.push(await pending);
    }
    assert.deepEqual(ends, new Array(AGE_PACKET_TICKS).fill("ticks"));
  });

  test(`a stopped server in the 5-tick settle after the inside shuts ends on the wall of the wait plus one packet interval, not before it, and says the food is in the hand ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const pending = f.runWith(leadIntoPen, penRequest());
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "shutting the gates" && gateOpen(f, GATES[0]!) === false);
    const stoppedAt = f.harness.clock.now();
    f.harness.server.stop();
    const result = await pending;
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] /u);
    assert.ok(result.error.endsWith(`; 2 following; ${GATES_OPEN_FOOD}; the server is lagging: wait a moment, then lead again`), result.error);
    const waited = f.harness.clock.now() - stoppedAt;
    const bound = penWaitWallMs(PEN_SHUT_SETTLE);
    assert.ok(bound > serverPacedWallMs(PEN_SHUT_SETTLE) + 2_000, "the pen's wall for the short wait is the longer one");
    assert.ok(waited <= bound + 200, `the wait ended ${waited} ms after the stop, the backstop is ${bound}`);
  });

  test(`a stopped server during the settle ends on the stall bound, with the world age still and the gates-shut text ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    const pending = f.runWith(leadIntoPen, penRequest());
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "settling before the walk out");
    assert.equal(phaseOf(f), "settling before the walk out");
    const age = f.harness.server.gameTime;
    const stoppedAt = f.harness.clock.now();
    f.harness.server.stop();
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_SERVER_STALLED] the server's clock stopped at x=4 y=64 z=10; 2 following; ${INSIDE_SHUT}; the server is lagging: wait a moment, then lead again`);
    assert.equal(f.harness.server.gameTime, age, "the world age did not move");
    const waited = f.harness.clock.now() - stoppedAt;
    const bound = serverPacedWallMs(PEN_LEAVE_SETTLE + AGE_PACKET_TICKS);
    assert.ok(waited >= bound - 200 && waited <= bound + 200, `the wait ended ${waited} ms after the stop, the backstop is ${bound}`);
  });

  // ---- the food away: the hotbar and the inventory -------------------------------------------------------------------------------------------

  test(`the inventory has no free slot but a hotbar slot holds another item: that item is taken in hand, the food stays in its slot ${rate}`, async () => {
    using f = penYard(tps, { carried: { wheat: 4, dirt: 64 * 35 } });
    using watched = watch(f);
    assert.equal(f.harness.bot.inventory.emptySlotCount(), 0, "the fixture's inventory is full");
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(f.harness.bot.heldItem?.name, "dirt");
    assert.equal(f.harness.bot.inventory.items().filter(({ name }) => name === "wheat").reduce((sum, { count }) => sum + count, 0), 4, "no food was tossed");
    assert.equal(result.gateOpen, false);
  });

  test(`the inventory is full of the animals' food and no slot is free: the call ends inside with the gates shut, the food in hand and the text says so, nothing was tossed ${rate}`, async () => {
    using f = penYard(tps, { carried: { wheat: 64 * 36 } });
    using watched = watch(f);
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.error, `[LEAD_FOOD_HELD] you are inside your pen with the gates shut and the wheat still in your hand: no slot is free and none holds another item; free a slot, then walk out (it opens a gate)`);
    assert.deepEqual([result.gateOpen, result.inside], [false, insideCount(f)]);
    assert.equal(f.harness.bot.heldItem?.name, "wheat");
    assert.equal(f.harness.bot.inventory.items().reduce((sum, { count }) => sum + count, 0), 64 * 36, "no stack was tossed");
    assert.deepEqual(gateUses(watched).slice(2), ["gate 2,9 shut", "gate 3,9 shut"], "after the two opens that let the cows in: the two inside shuts, no open");
  });

  // ---- next actions from the end states ----------------------------------------------------------------------------------------------------

  test(`next action from inside the shut pen with the food away (after a cancel in the settle): navigate out opens a gate and leaves it, use_gate shuts it, every gate reads shut ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    await using navigation = createNavigationRuntime(f.harness.bot);
    const cancel = new AbortController();
    const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
    await advanceUntil(f, watched, pending, () => phaseOf(f) === "settling before the walk out");
    cancel.abort(new Error("cancelled in the settle"));
    assert.equal((await pending).status, "cancelled");
    const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 6 }), 120_000);
    assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
    assert.ok(here(f).z < 8, `the bot is outside the pen: ${here(f)}`);
    for (const gate of GATES) {
      if (gateOpen(f, gate) === true) {
        const shut = await f.harness.clock.settle(useGate(f.harness.bot, { ...gate, open: false }, {}), 120_000);
        assert.equal(shut.status, "succeeded", JSON.stringify(shut));
      }
    }
    assert.deepEqual(GATES.map((gate) => gateOpen(f, gate)), [false, false], "every gate reads shut at the end");
  });

  test(`a cow that is gone from the world during the walk alone is counted lost after the shut: the call still ends outside with the gates shut ${rate}`, async () => {
    using f = penYard(tps);
    using watched = watch(f);
    watched.onKey((what) => {
      if (what === "walk" && watched.whats().includes("held null") && f.harness.bot.entities[COW_B] !== undefined) f.harness.entities.remove(COW_B);
    });
    const result = await drive(f, watched, f.runWith(leadIntoPen, penRequest()));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen], [1, 1, 1, false]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow into the pen (1 lost); the gates read shut");
  });
}
