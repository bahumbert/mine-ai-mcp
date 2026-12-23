/**
 * A bring's gate use with no answer yet (plan 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s6 B1): the call is cancelled as
 * the use is sent, or the server answers it late. The server turns the gate all the same, so the gate goes to the navigator as unanswered, no text says
 * the gates are shut, and the next walk shuts it. The whole call runs on the shared fake bot (`penYard`), whose gate answers are contract check
 * `gate-open-shut`'s; the walk after it is the real `navigate` action.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { createUseGateAction } from "../use-gate/index.js";
import { RATES, lead } from "./lead-fixtures.test.js";
import { GATES, gateOpen, penCells, penRequest, penYard } from "./lead-pen-fixtures.test.js";
import { leadIntoPen } from "./lead-pen.js";

/** What the call tells a model while a gate use of its own has no answer. */
const UNANSWERED = "a gate use got no answer yet, so a gate may still turn: once you stand outside the pen, shut each with use_gate";
/** The same with the food still in the hand. */
const UNANSWERED_FOOD_HELD = "a gate use got no answer yet, so a gate may still turn, and the food is still in your hand, so the animals follow: put it away or equip another item, and once you stand outside the pen, shut each gate with use_gate";
const SAYS_SHUT = /gates (read )?shut/u;

type Pen = ReturnType<typeof lead>;
type Handed = Parameters<NavigationRuntime["keepLeftOpen"]>[0];

/** A gate that reads open before the bring (a player or an earlier step left it). */
const OPEN_BEFORE = { name: "oak_fence_gate", properties: { facing: "south", open: true, powered: false, in_wall: false } } as const;
const openBefore = (gates: readonly { readonly x: number; readonly z: number }[]) =>
  ({ ...penCells(), ...Object.fromEntries(gates.map(({ x, z }) => [`${x},64,${z}`, OPEN_BEFORE])) });

/** The pen with the real navigator behind the fixture's `keepLeftOpen`. */
function navigatedPen(tps: number, extra: Record<string, unknown> = {}) {
  const forward: { navigation?: NavigationRuntime } = {};
  const f = penYard(tps, { ...extra, leftOpen: (gates: Handed) => forward.navigation!.keepLeftOpen(gates) });
  forward.navigation = createNavigationRuntime(f.harness.bot);
  Object.assign(f.navigation, {
    awaitsUse: (cell: Parameters<NavigationRuntime["awaitsUse"]>[0]) => forward.navigation!.awaitsUse(cell),
    settle: (cell: Parameters<NavigationRuntime["settle"]>[0]) => forward.navigation!.settle(cell),
  });
  return {
    f,
    navigation: forward.navigation,
    async [Symbol.asyncDispose]() {
      await forward.navigation![Symbol.asyncDispose]();
      f[Symbol.dispose]();
    },
  };
}

/** Run `run` when the server hears the gate use number `n` (from 1). */
function atUse(f: Pen, n: number, run: () => void): Disposable {
  let heard = 0;
  const off = f.harness.server.onPacket("block_place", () => {
    heard += 1;
    if (heard === n) run();
  });
  return { [Symbol.dispose]: off };
}

/** From now on the fake server answers `ticks` server ticks late (the gate's own answer, only later). */
function answersLate(f: Pen, tps: number, ticks: number): Disposable {
  f.harness.server.setLag((ticks * 1_000) / tps);
  return { [Symbol.dispose]: () => f.harness.server.setLag(0) };
}

/** The next walk, out past the pen's south side with another item in the hand (the animals stop following it, the fake's convention). */
async function walkAway(f: Pen, navigation: NavigationRuntime): Promise<void> {
  await f.advance(100);
  if (f.harness.bot.heldItem?.name === "wheat") await f.harness.bot.equip(f.harness.bot.inventory.items().find(({ name }) => name === "dirt")!, "hand");
  const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 4 }), 120_000);
  assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
}

const shutGates = (f: Pen) => GATES.map((gate) => gateOpen(f, gate));

/** What the brain's `useOpenGates` sends for the first gate: the walk to the cell outside it, then `use_gate` shut when it still reads open. */
async function brainShuts(f: Pen, navigation: NavigationRuntime): Promise<void> {
  const run = <T>(work: Promise<T>) => f.harness.clock.settle(work, 120_000);
  const walked = await run(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 8, range: 0 }));
  assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
  if (!gateOpen(f, GATES[0]!)) return;
  const shut = await run(new ActionRunner().run(createUseGateAction(f.harness.bot, navigation), { ...GATES[0]!, open: false }));
  assert.equal(shut.result.status, "succeeded", JSON.stringify(shut.result));
}

const usesSent = (f: Pen) => f.harness.server.packets.filter(({ name }) => name === "block_place").length;
const usesOfGate = (f: Pen, gate: { readonly x: number; readonly z: number }) =>
  f.harness.server.packets.filter(({ name, data }) => {
    const at = (data as { readonly location?: { readonly x: number; readonly z: number } }).location;
    return name === "block_place" && at?.x === gate.x && at.z === gate.z;
  }).length;

/** `use_gate` shut at once on each gate that reads open, from where the bot stands. */
async function shutsOpenGates(f: Pen, navigation: NavigationRuntime): Promise<void> {
  for (const gate of GATES) {
    if (!gateOpen(f, gate)) continue;
    const shut = await f.harness.clock.settle(new ActionRunner().run(createUseGateAction(f.harness.bot, navigation), { ...gate, open: false }), 120_000);
    assert.equal(shut.result.status, "succeeded", JSON.stringify(shut.result));
  }
}

/** Run the bring until it reports `phase`. */
async function untilPhase(f: Pen, phase: string): Promise<void> {
  for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== phase; step += 1) await f.advance(1);
  assert.equal(f.progress()?.checkpoint.phase, phase);
}

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  // The six gate uses of a bring in order: the two opens of the way in, the two shuts from inside, the open and the shut of the way out. `says` is the
  // gates' part of the receipt where the use is still unanswered (the call then hands the first gate over as opening); the other stops say what their
  // gates read, never that they are shut.
  for (const [use, name, says] of [[1, "the first open", UNANSWERED_FOOD_HELD], [2, "the second open", null], [3, "the first inside shut", null], [4, "the second inside shut", null], [5, "the way-out open", UNANSWERED], [6, "the way-out shut", null]] as const) {
    test(`a bring cancelled as ${name} is sent says no gate is shut, and the next walk leaves every gate shut ${rate}`, async () => {
      await using pen = navigatedPen(tps);
      const { f, navigation } = pen;
      const cancel = new AbortController();
      using _cut = atUse(f, use, () => cancel.abort(new Error("reflex takeover")));
      const result = await f.runWith(leadIntoPen, penRequest(), cancel.signal);
      assert.equal(result.status, "cancelled", JSON.stringify(result));
      assert.doesNotMatch(result.error, SAYS_SHUT);
      if (says !== null) {
        assert.equal(result.error, `reflex takeover; 2 following; ${says}`);
        // The use's own hand-over (owed no close), then the call's: the merge keeps the awaited opening and owes the close.
        assert.deepEqual(f.leftOpen, [[{ ...GATES[0]!, unanswered: "opening", owed: false }], [{ ...GATES[0]!, unanswered: "opening" }]]);
      }
      await walkAway(f, navigation);
      assert.deepEqual(shutGates(f), [false, false]);
    });
  }

  test(`a server that stops as the first open is sent: the gate is handed as unanswered and none is said shut ${rate}`, async () => {
    using f = penYard(tps);
    using _stop = atUse(f, 1, () => f.harness.server.stop());
    const result = await f.runWith(leadIntoPen, penRequest());
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error, /^\[GATE_STATE_UNKNOWN\]/u);
    assert.doesNotMatch(result.error, SAYS_SHUT);
    assert.deepEqual(f.leftOpen, [[{ ...GATES[0]!, unanswered: "opening", owed: false }], [{ ...GATES[0]!, unanswered: "opening" }]]);
  });

  // Plan 2026-12-22-gate-owed T2 (review 2026-12-22-p4-level6-e s11 F1): the bring shuts a gate it did not open, and that shut's answer is awaited.
  for (const lagMs of [500, 1_000]) {
    test(`a gate open before the bring, its inside shut cut, lag ${lagMs} ms, then use_gate: no second use of it and every gate ends shut ${rate}`, async () => {
      await using pen = navigatedPen(tps, { cells: openBefore([GATES[0]!]) });
      const { f, navigation } = pen;
      const cancel = new AbortController();
      // Use 1 opens the second gate; use 2 is the first gate's shut from inside.
      using _cut = atUse(f, 2, () => cancel.abort(new Error("reflex takeover")));
      const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
      await untilPhase(f, "shutting the gates");
      f.harness.server.setLag(lagMs);
      assert.equal((await pending).status, "cancelled");
      assert.deepEqual([usesOfGate(f, GATES[0]!), gateOpen(f, GATES[0]!)], [1, true], "the cut shut is on its way");
      await shutsOpenGates(f, navigation);
      f.harness.server.setLag(0);
      await f.advance(200);
      assert.deepEqual(shutGates(f), [false, false]);
      assert.equal(usesOfGate(f, GATES[0]!), 1, "a second use of the shut on its way");
    });
  }

  // Row R6 (review 2026-12-22-p4-level6-e s13 "Without T2"): the navigator already owes the gate an answered use opened, so only the record of the
  // bring's shut keeps the next walk from sending a second use.
  for (const lagMs of [300, 1_000]) {
    for (const pauseMs of [0, 200]) {
      test(`an owed gate open before the bring, its shut cut, lag ${lagMs} ms, a walk in reach ${pauseMs} ms later: one use of it and it ends shut ${rate}`, async () => {
        await using pen = navigatedPen(tps, { cells: openBefore([GATES[0]!]) });
        const { f, navigation } = pen;
        assert.equal(navigation.keepLeftOpen([GATES[0]!]), 1);
        const cancel = new AbortController();
        using _cut = atUse(f, 2, () => cancel.abort(new Error("reflex takeover")));
        const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
        await untilPhase(f, "shutting the gates");
        f.harness.server.setLag(lagMs);
        assert.equal((await pending).status, "cancelled");
        assert.deepEqual([usesOfGate(f, GATES[0]!), gateOpen(f, GATES[0]!)], [1, true], "the cut shut is on its way");
        await f.harness.clock.advance(pauseMs);
        const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 10, range: 0 }), 120_000);
        assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
        f.harness.server.setLag(0);
        await f.advance(100);
        assert.deepEqual([usesOfGate(f, GATES[0]!), gateOpen(f, GATES[0]!)], [1, false]);
      });
    }
  }

  for (const late of [60, 80]) {
    test(`both gates open before the bring, the shut answered ${late} ticks late, then use_gate at once: no second use of it and both end shut ${rate}`, async () => {
      await using pen = navigatedPen(tps, { cells: openBefore(GATES) });
      const { f, navigation } = pen;
      const pending = f.runWith(leadIntoPen, penRequest());
      await untilPhase(f, "waiting in the lane");
      f.harness.server.setLag((late * 1_000) / tps);
      assert.equal((await pending).status, "failed");
      f.harness.server.setLag(0);
      assert.deepEqual([usesOfGate(f, GATES[0]!), gateOpen(f, GATES[0]!)], [1, true], "the shut is still on its way when the call ends");
      await shutsOpenGates(f, navigation);
      await f.advance(200);
      assert.deepEqual(shutGates(f), [false, false]);
      assert.equal(usesOfGate(f, GATES[0]!), 1, "a second use of the shut on its way");
    });
  }

  for (const late of [45, 60]) {
    for (const [phase, name] of [["opening the gates", "on the way in"], ["opening the gate", "at the way-out open"], ["shutting the gate", "at the way-out shut"]] as const) {
      test(`a server ${late} ticks late ${name}: the next walk leaves every gate shut ${rate}`, async () => {
        await using pen = navigatedPen(tps);
        const { f, navigation } = pen;
        const pending = f.runWith(leadIntoPen, penRequest());
        for (let step = 0; step < 4_000 && f.progress()?.checkpoint.phase !== phase; step += 1) await f.advance(1);
        assert.equal(f.progress()?.checkpoint.phase, phase);
        using _late = answersLate(f, tps, late);
        const result = await pending;
        if (result.status !== "succeeded") assert.doesNotMatch(result.error, SAYS_SHUT);
        if (late === 60) assert.equal(result.status, "failed", "no answer within the use's 40 ticks and a packet");
        await walkAway(f, navigation);
        assert.deepEqual(shutGates(f), [false, false]);
      });
    }
  }

  // Review 2026-12-22-p4-level6-e s2 F1: the brain shuts with `use_gate` a gate whose bring's shut has no answer yet.
  for (const late of [45, 60, 80]) {
    test(`the way-out shut answered ${late} ticks late, then use_gate: the gate stays shut with that one use ${rate}`, async () => {
      await using pen = navigatedPen(tps);
      const { f, navigation } = pen;
      const pending = f.runWith(leadIntoPen, penRequest());
      await untilPhase(f, "shutting the gate");
      using _late = answersLate(f, tps, late);
      await pending;
      await brainShuts(f, navigation);
      await f.advance(200);
      assert.deepEqual(shutGates(f), [false, false]);
      assert.equal(usesSent(f), 6, "a second use of the way-out shut");
    });
  }

  // 2000 ms at 20 tps is the deadline's 40 ticks: past them the block is the truth, so the rows stop under it.
  for (const lagMs of [500, 1_000, 1_500]) {
    test(`a bring cut as its way-out shut is sent, lag ${lagMs} ms, then use_gate: the gate ends shut ${rate}`, async () => {
      await using pen = navigatedPen(tps);
      const { f, navigation } = pen;
      const cancel = new AbortController();
      using _cut = atUse(f, 6, () => cancel.abort(new Error("reflex takeover")));
      const pending = f.runWith(leadIntoPen, penRequest(), cancel.signal);
      await untilPhase(f, "shutting the gate");
      f.harness.server.setLag(lagMs);
      assert.equal((await pending).status, "cancelled");
      await brainShuts(f, navigation);
      await f.advance(200);
      assert.deepEqual(shutGates(f), [false, false]);
      assert.equal(usesSent(f), 6);
    });
  }

  // A bring that starts while a `use_gate` shut of its first gate has no answer (task review 2026-12-22): the gate reads open, turns shut, and the
  // bring's own use opens it. `"walking in"`: the bring is stopped with that gate open. `"opening the gates"`: it is stopped while it still holds.
  for (const [phase, name] of [["walking in", "at the walk in: the gate it opened again ends shut"], ["opening the gates", "while it holds: the navigator keeps the one shut it waits for"]] as const) {
    test(`a bring started while a use_gate shut is unanswered, stopped ${name} ${rate}`, async () => {
      await using pen = navigatedPen(tps);
      const { f, navigation } = pen;
      const use = (open: boolean, signal?: AbortSignal) =>
        f.harness.clock.settle(new ActionRunner().run(createUseGateAction(f.harness.bot, navigation), { ...GATES[0]!, open }, signal), 120_000);
      f.harness.bot.entity.position.set(2.5, 64, 7.5);
      await f.advance(20);
      await use(true);
      const cut = new AbortController();
      using _cut = atUse(f, 1, () => cut.abort(new Error("reflex takeover")));
      // 20 server ticks late at each rate: the bring reaches the gates before the answer.
      f.harness.server.setLag((20 * 1_000) / tps);
      await use(false, cut.signal);
      const stop = new AbortController();
      const pending = f.runWith(leadIntoPen, penRequest(), stop.signal);
      await untilPhase(f, phase);
      const holding = phase === "opening the gates";
      if (holding) assert.deepEqual([usesSent(f), navigation.awaitsUse(GATES[0]!)], [2, true], "the stop is inside the hold");
      stop.abort(new Error("reflex takeover"));
      await pending;
      // The gate the call meant to open is handed plain: the merge keeps the shut the navigator waits for and adds the close owed.
      if (holding) assert.deepEqual([f.leftOpen, navigation.awaitsUse(GATES[0]!)], [[[GATES[0]]], true]);
      f.harness.server.setLag(0);
      // At once: the walk's run starts while the answer is still due when the bring was stopped in its hold.
      const walked = await f.harness.clock.settle(new ActionRunner().run(createNavigateAction(f.harness.bot, navigation), { x: 2, y: 64, z: 7 }), 120_000);
      assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
      await walkAway(f, navigation);
      await f.advance(100);
      assert.deepEqual(shutGates(f), [false, false]);
    });
  }

  test(`a bring cut as its first open is sent, then a second bring at once: one use opens the first gate and it walks through ${rate}`, async () => {
    await using pen = navigatedPen(tps);
    const { f } = pen;
    const cancel = new AbortController();
    using _cut = atUse(f, 1, () => {
      f.harness.server.setLag(0);
      cancel.abort(new Error("reflex takeover"));
    });
    f.harness.server.setLag(1_000);
    assert.equal((await f.runWith(leadIntoPen, penRequest(), cancel.signal)).status, "cancelled");
    const pending = f.runWith(leadIntoPen, penRequest());
    await untilPhase(f, "walking in");
    // Read now, asserted after the call: a failed assert with the call still running would be hidden by the disposal's own.
    const walkingIn = { uses: usesSent(f), open: GATES.map((gate) => gateOpen(f, gate)) };
    const second = await pending;
    assert.deepEqual(walkingIn, { uses: 2, open: [true, true] }, "one use for each gate, the first gate's by the first call, and both open to walk through");
    assert.equal(second.status, "succeeded", JSON.stringify(second));
    assert.deepEqual(shutGates(f), [false, false]);
  });
}
