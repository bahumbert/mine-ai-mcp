/**
 * `use_gate` shut with the bot's body over the gate's cell from its edge (ranching run 5, plan 2026-12-21-ranching-r3-fixes-a3 task a3-2).
 * A range-0 walk out can end off-centre: the body (0.6 wide) overlaps the gate's cell by a hundredth of a block, so the refusal for the
 * bot's own body stops a shut that the centring of the bot's own column would allow. The centring is the `centre` option: most cases pass a
 * recorder; the default cases run the default, which steers the bot's own controls (`centerBodyOnCell`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeCell, type FakeHarness, createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { parseUseGateRequest, type UseGateResult } from "./contract.js";
import { useGate, type GateCentring } from "./use-gate.js";

const GATE = new Vec3(2, -60, 0);
const CLOSED = { name: "oak_fence_gate", properties: { facing: "north", open: false, powered: false, in_wall: false } } as const;
const OPEN = { name: "oak_fence_gate", properties: { ...CLOSED.properties, open: true } } as const;
const RATES = [20, 10] as const;
/** A use waits 40 server ticks; a stopped server's stall bound is 20 s: the clock a call may take. */
const SETTLE_MS = 90_000;
const REFUSED_DOORWAY = "[GATE_DOORWAY_OCCUPIED] you stand in the gate at 2 -60 0; step out of its cell first";

interface EdgeYard extends Disposable {
  readonly h: FakeHarness;
  uses(): number;
  /** Listeners added to the bot since the yard was made, for one event (T6). */
  bodyAdded(event: string): number;
  run(input: { open: boolean }, options?: { readonly centre?: GateCentring; readonly signal?: AbortSignal }): Promise<UseGateResult>;
}

/**
 * The bot's feet at `feet`, the gate open or shut at its cell, and `beside`: other cells (a second gate). Nothing stands in the feet's column
 * unless `beside` says so. The clock is installed until the yard is disposed (T1, T6).
 */
function edgeYard(feet: Vec3, options: { readonly tps: number; readonly gate?: typeof OPEN | typeof CLOSED; readonly beside?: Record<string, FakeCell>; readonly simulatePhysics?: boolean }): EdgeYard {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({
    clock,
    position: feet,
    cells: { "2,-60,0": options.gate ?? OPEN, ...options.beside },
    server: { ticksPerSecond: options.tps },
    // The game's engine moves the body (the default centring steers it): the floor is the default one, a block under the feet.
    ...(options.simulatePhysics === true ? { simulatePhysics: true } : {}),
  });
  const added = listenersAddedSince(h.bot._client);
  const bodyAdded = listenersAddedSince(h.bot);
  return {
    h,
    bodyAdded,
    // T6: no block-packet listener and no timer is left, whatever way the call ended.
    [Symbol.dispose]: () => {
      try {
        for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0, `${event} listeners left`);
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    uses: () => h.server.packets.filter(({ name }) => name === "block_place").length,
    run: (input, options = {}) =>
      clock.settle(useGate(h.bot, parseUseGateRequest({ x: GATE.x, y: GATE.y, z: GATE.z, ...input }), { signal: options.signal }, { centre: options.centre }), SETTLE_MS),
  };
}

/** A centring that records each cell it is asked for and moves the bot to `to` (or leaves it where it is when `to` is null). */
function centringTo(h: FakeHarness, to: Vec3 | null, result = true): { readonly centre: GateCentring; readonly asked: () => number[][] } {
  const cells: number[][] = [];
  const centre: GateCentring = async (cell: Vec3) => {
    cells.push([cell.x, cell.y, cell.z]);
    if (to !== null) h.bot.entity.position = to;
    return result;
  };
  return { centre, asked: () => cells };
}

const receiptOf = (result: UseGateResult) => ({ open: result.open, changed: result.changed, position: result.position });
/** The controls the bot holds now. */
const heldControls = (y: EdgeYard) => Object.entries(y.h.bot.controlState).filter(([, held]) => held).map(([name]) => name);

for (const tps of RATES) {
  const at = `at ${tps} tps`;

  // The feet in another column are centred on that column: a plain cell, or a second gate's cell beside the first (x 3, not under the body).
  const CENTRED = [
    { label: "the next column", feet: new Vec3(2.5, -60, 1.29), beside: {}, to: new Vec3(2.5, -60, 1.5), column: [2, -60, 1] },
    { label: "a second gate's column", feet: new Vec3(3.29, -60, 0.5), beside: { "3,-60,0": OPEN }, to: new Vec3(3.5, -60, 0.5), column: [3, -60, 0] },
  ] as const;
  for (const row of CENTRED) {
    test(`the body over the gate's cell from ${row.label}: centred on its own column, then the gate shut ${at}`, async () => {
      using y = edgeYard(row.feet, { tps, beside: row.beside });
      const { centre, asked } = centringTo(y.h, row.to);
      const result = await y.run({ open: false }, { centre });
      assert.deepEqual(asked(), [row.column], "centred on the feet's column at the gate's height");
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.deepEqual(receiptOf(result), { open: false, changed: true, position: { x: 2, y: -60, z: 0 } });
      assert.equal(y.uses(), 1);
    });
  }

  // The boundary: at z 1.30 the body (0.6 wide, z 1.00 to 1.60) only touches the gate's cell, so it is no overlap and no centring.
  test(`the body only touches the gate's cell (z 1.30): no centring, the gate shut ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.30), { tps });
    const { centre, asked } = centringTo(y.h, null);
    const result = await y.run({ open: false }, { centre });
    assert.deepEqual(asked(), []);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(y.uses(), 1);
  });

  // The feet in the gate's own column are refused as before, a fraction below the gate's floor too: the centring never moves them.
  test(`the feet in the gate's column, a fraction below its floor: refused with no centring and no packet ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60.2, 0.5), { tps });
    const { centre, asked } = centringTo(y.h, null);
    const refused = await y.run({ open: false }, { centre });
    assert.deepEqual(asked(), []);
    assert.equal(refused.status, "failed");
    assert.equal(refused.status === "failed" ? refused.error : "", REFUSED_DOORWAY);
    assert.equal(y.uses(), 0);
  });

  test(`the gate already shut, the body at its edge: nothing is centred, nothing is sent ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps, gate: CLOSED });
    const { centre, asked } = centringTo(y.h, null);
    const result = await y.run({ open: false }, { centre });
    assert.deepEqual(asked(), []);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.changed, false);
    assert.equal(y.uses(), 0);
  });

  test(`the centring cannot move the body off the gate's cell: the same refusal, no packet ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps });
    const { centre, asked } = centringTo(y.h, null, false);
    const refused = await y.run({ open: false }, { centre });
    assert.deepEqual(asked(), [[2, -60, 1]]);
    assert.equal(refused.status, "failed");
    assert.equal(refused.status === "failed" ? refused.error : "", REFUSED_DOORWAY);
    assert.equal(y.uses(), 0);
  });

  test(`a cancel during the centring: cancelled, no packet ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps });
    const controller = new AbortController();
    const centre: GateCentring = async () => {
      controller.abort(new Error("cancelled by caller"));
      return false;
    };
    const cancelled = await y.run({ open: false }, { centre, signal: controller.signal });
    assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
    assert.equal(y.uses(), 0);
  });

  test(`open at the edge: nothing is centred, the gate is already open ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps });
    const { centre, asked } = centringTo(y.h, null);
    const opened = await y.run({ open: true }, { centre });
    assert.deepEqual(asked(), []);
    assert.equal(opened.status, "succeeded", JSON.stringify(opened));
    assert.equal(opened.changed, false);
    assert.equal(y.uses(), 0);
  });

  test(`the server stopped after the centring: GATE_STATE_UNKNOWN, one packet ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps });
    const centre: GateCentring = async () => {
      y.h.bot.entity.position = new Vec3(2.5, -60, 1.5);
      y.h.server.stop();
      return true;
    };
    const result = await y.run({ open: false }, { centre });
    assert.equal(result.status, "partial", JSON.stringify(result));
    assert.match(result.status === "partial" ? result.error : "", /^\[GATE_STATE_UNKNOWN\]/);
    assert.equal(y.uses(), 1, "one use, no second toggle");
  });

  // The default centring (`centerBodyOnCell`) steers the bot's own controls through the game's engine; its listeners end with the call (T6).
  test(`the default centring: the gate ends shut, and no body listener is left ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps, simulatePhysics: true });
    const result = await y.run({ open: false });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.open, false);
    assert.equal(y.uses(), 1);
    await y.h.clock.advance(500);
    assert.equal(y.bodyAdded("physicsTick"), 0, "physicsTick listeners left");
  });

  test(`a cancel during the default centring releases every control ${at}`, async () => {
    using y = edgeYard(new Vec3(2.5, -60, 1.29), { tps, simulatePhysics: true });
    const controller = new AbortController();
    const pending = useGate(y.h.bot, parseUseGateRequest({ x: GATE.x, y: GATE.y, z: GATE.z, open: false }), { signal: controller.signal });
    // The centring holds a control by the first ticks; the cancel comes then, before the packet.
    for (let step = 0; step < 40 && heldControls(y).length === 0; step += 1) await y.h.clock.advance(50);
    assert.notEqual(heldControls(y).length, 0, "the centring held no control before the cancel");
    controller.abort(new Error("cancelled by caller"));
    const cancelled = await y.h.clock.settle(pending, SETTLE_MS);
    assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
    assert.deepEqual(heldControls(y), []);
    assert.equal(y.uses(), 0);
  });
}
