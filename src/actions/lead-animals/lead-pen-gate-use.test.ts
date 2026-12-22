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
import { RATES, lead } from "./lead-fixtures.test.js";
import { GATES, gateOpen, penRequest, penYard } from "./lead-pen-fixtures.test.js";
import { leadIntoPen } from "./lead-pen.js";

/** What the call tells a model while a gate use of its own has no answer. */
const UNANSWERED = "a gate use got no answer yet, so a gate may still turn: once you stand outside the pen, shut each with use_gate";
/** The same with the food still in the hand. */
const UNANSWERED_FOOD_HELD = "a gate use got no answer yet, so a gate may still turn, and the food is still in your hand, so the animals follow: put it away or equip another item, and once you stand outside the pen, shut each gate with use_gate";
const SAYS_SHUT = /gates (read )?shut/u;

type Pen = ReturnType<typeof lead>;
type Handed = Parameters<NavigationRuntime["keepLeftOpen"]>[0];

/** The pen with the real navigator behind the fixture's `keepLeftOpen`. */
function navigatedPen(tps: number) {
  const forward: { navigation?: NavigationRuntime } = {};
  const f = penYard(tps, { leftOpen: (gates: Handed) => forward.navigation!.keepLeftOpen(gates) });
  forward.navigation = createNavigationRuntime(f.harness.bot);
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
        assert.deepEqual(f.leftOpen, [[{ ...GATES[0]!, unanswered: "opening" }]]);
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
    assert.deepEqual(f.leftOpen, [[{ ...GATES[0]!, unanswered: "opening" }]]);
  });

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
}
