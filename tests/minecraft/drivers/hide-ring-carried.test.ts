// Run the hide-ring-carried driver on the fake bot: each failing check ends with its own message, the pass path arrives, at 20 and 10 tps.
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/listener-counts.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./hide-ring-carried.ts";

const SCENE = "tests/minecraft/scenarios/combat/hide-ring-carried.yaml";
/** The scene's cells in its own frame: the ring east of the actor, and the cells under it. */
const FEET = { x: 1, y: -60, z: 0 };
const HEAD = { x: 1, y: -59, z: 0 };
const FLOOR = [{ x: 0, y: -61, z: 0 }, { x: 0, y: -62, z: 0 }, { x: 0, y: -63, z: 0 }, { x: 0, y: -64, z: 0 }];
/** A lane other than the scene's own origin: every coordinate the driver reads moves with it. */
const LANE = { x: 64, z: 1536 };
/** The hide's hold before its outcome: 1,800 server ticks (`recovery_timeout_ms` 90 s, `src/survival/policy/combat/contract.ts:106`). */
const HOLD_TICKS = 1800;
const CLAIM = { source: "hostile_reflex", kind: "claim" } as unknown as SurvivalReceipt;

type Cell = { readonly x: number; readonly y: number; readonly z: number };
const cellText = (cell: Cell) => `${cell.x} ${cell.y} ${cell.z}`;

/** `pass` is the flow the driver must complete; the others each break one check, with the message that check ends on. */
type Shape = "pass" | "wrong_response" | "no_observer" | "no_claim" | "no_outcome" | "no_hide_result" | "ring_feet_missing"
  | "ring_head_missing" | "floor_dug" | "base_red" | "health_low" | "death_before_claim" | "death_after_claim" | "stall_in_hold";
const FAILURES: Record<Exclude<Shape, "pass">, RegExp> = {
  wrong_response: /the reflex answered with evade, not hide/u,
  no_observer: /survival receipt observer missing/u,
  no_claim: /no hostile claim within/u,
  no_outcome: /hide outcome missing/u,
  no_hide_result: /hide result missing from the outcome/u,
  ring_feet_missing: /east feet cell is not solid/u,
  ring_head_missing: /east head cell is not solid/u,
  floor_dug: /cell under the actor was dug: 0 -62 0/u,
  base_red: /cell under the actor was dug: 0 -61 0/u,
  health_low: /actor health 3, not 4/u,
  death_before_claim: /actor died before the hide claimed the body/u,
  death_after_claim: /actor died during the hide/u,
  stall_in_hold: /server clock stalled/u,
};

/** The hostile reflex's outcome as the real host sends it: the response, the settled outcome, nested in the evidence. */
function outcomeOf(shape: Shape): SurvivalReceipt {
  const hide = shape === "no_hide_result" ? { other: 1 } : { enclosed: true, capped: true, dug: 0 };
  const response = shape === "wrong_response" ? "evade" : "hide";
  const outcome = shape === "wrong_response" ? { hide: null } : { hide };
  return { source: "hostile_reflex", kind: "outcome", evidence: { response, decision: null, cancelled: false, outcome, interrupted: null } } as unknown as SurvivalReceipt;
}

/** Drive the scene's driver on a fake bot at one server rate and arena lane; the claim and outcome are the receipts the real host would send. */
async function drive(rate: number, shape: Shape, options: { lane?: { x: number; z: number }; observeTicks?: number } = {}) {
  const loaded = await loadScenario(SCENE);
  const scenario = options.observeTicks === undefined ? loaded : { ...loaded, params: { ...loaded.params, observeTicks: options.observeTicks } };
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(options.lane ?? { x: 0, z: 0 });
  const toWorld = (cell: Cell): Cell => { const [x, y, z] = arena.world([cell.x, cell.y, cell.z]); return { x, y, z }; };
  const feet = toWorld(FEET);
  const head = toWorld(HEAD);
  const floor = FLOOR.map(toWorld);
  /** The cells the server answers as air for this shape: a cell under the actor dug, or the east ring open. */
  const dugFloor = shape === "floor_dug" ? [floor[1]!] : shape === "base_red" ? floor : [];
  const openRing = [...(shape === "ring_feet_missing" || shape === "base_red" ? [feet] : []), ...(shape === "ring_head_missing" || shape === "base_red" ? [head] : [])];
  const airQueries = [...dugFloor, ...openRing].map(cell => `unless block ${cellText(cell)} air`);
  const h = createFakeBot({ clock, position: new Vec3(...arena.world([0.5, -60, 0.5])), health: shape === "health_low" ? 3 : 4,
    groundY: null, server: { ticksPerSecond: rate } });
  using _timers = clock.install();
  const commands: string[] = [];
  let observer: ((receipt: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let query = "";
  let stalled = false;
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  const outcomeAfterHold = !["no_observer", "no_claim", "no_outcome", "death_before_claim", "death_after_claim", "stall_in_hold"].includes(shape);
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store success storage mine_ai:driver ")) query = command.slice(command.indexOf(" int 1 ") + " int 1 ".length);
    if (command.startsWith("/summon minecraft:skeleton")) {
      if (shape !== "no_claim" && shape !== "death_before_claim") observer?.(CLAIM);
      if (shape === "death_before_claim" || shape === "death_after_claim") h.bot.emit("death");
      // The outcome comes when the hold has run out, in server ticks at this rate.
      if (outcomeAfterHold) clock.after(HOLD_TICKS * 1000 / rate, () => observer?.(outcomeOf(shape)));
    }
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const payload = Array.isArray(message) ? message[0] : message;
    const text = String(payload.text);
    if (!text.startsWith("ack:")) return;
    const denied = airQueries.some(air => query.startsWith(air));
    const reply = `${text}${denied ? "0" : "1"}`;
    h.server.answer(() => h.bot.emit("messagestr", reply, "system", new ChatMessage("reply")));
    // The server stops right after the summon's reply: the claim is in, and the hold's outcome never comes.
    if (shape === "stall_in_hold" && !stalled) { stalled = true; h.server.answer(() => h.server.stop()); }
  };
  const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } }) as ScenarioCall;
  const call = async (action: string, input: Record<string, unknown>): Promise<ScenarioCall> => {
    if (action === "view_status") return { ...result(action), survivalPolicy: { revision: "r7", effective: { combat: { hide: "when_exposed" } } } } as unknown as ScenarioCall;
    if (action === "set_survival_policy") return result(action);
    throw new Error(`unexpected call ${action} ${JSON.stringify(input)}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena, scenario, call });
  const context = shape === "no_observer" ? base : { ...base, onSurvivalReceipt: (callback: (receipt: SurvivalReceipt) => void) => {
    observer = callback;
    return () => { unsubscribes++; observer = undefined; };
  } };
  const added = listenersAddedSince(h.bot);
  const settled = await clock.settle(run(context), (scenario.goal.timeout ?? 120) * 1000 * 20 / rate, 1000)
    .then(value => ({ value }), (error: unknown) => ({ error }));
  // A timer the driver left behind, or a command sent after it returned, would fire here.
  const pending = clock.pendingGlobalTimers();
  const sent = commands.length;
  await clock.advance(61_000, 1000);
  const after = { sentLater: commands.length - sent };
  return { settled, commands, unsubscribes, addedDeath: added("death"), addedMessage: added("messagestr"), after, pending };
}

const failureShapes = Object.keys(FAILURES) as Exclude<Shape, "pass">[];
for (const rate of [20, 10]) {
  for (const shape of failureShapes) {
    test(`hide-ring-carried driver ends the ${shape} shape with its own message at ${rate} tps`, async () => {
      const { settled, commands, unsubscribes, addedDeath, addedMessage, after, pending } = await drive(rate, shape);
      assert.ok("error" in settled, "the driver passed a shape it must reject");
      assert.match(String(settled.error), FAILURES[shape]);
      assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
      assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
      assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
      assert.equal(pending, 0, "the driver left a timer pending");
      if (shape === "no_observer") {
        assert.equal(commands.length, 0, "the driver sent commands before its observer check");
        assert.equal(unsubscribes, 0);
        return;
      }
      assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
      assert.ok(commands.some(command => command.startsWith("/kill @e[tag=hrc_")), "the shooter was not cleared");
    });
  }

  test(`hide-ring-carried driver fails a pass that waits 600 ticks, short of the 1,800-tick hold, at ${rate} tps`, async () => {
    const { settled } = await drive(rate, "pass", { observeTicks: 600 });
    assert.ok("error" in settled, "the driver passed a 600-tick wait it cannot finish");
    assert.match(String(settled.error), /hide outcome missing within 600 ticks/u);
  });

  test(`hide-ring-carried driver passes on its arena lane with the ring solid, the floor kept, its summon and queries on the lane at ${rate} tps`, async () => {
    const { settled, commands, unsubscribes, addedDeath, addedMessage, after, pending } = await drive(rate, "pass", { lane: LANE });
    if ("error" in settled) throw settled.error;
    const value = settled.value as { status: string; detail: string };
    assert.equal(value.status, "succeeded");
    const detail = JSON.parse(value.detail) as { hide: { capped: boolean } };
    assert.equal(detail.hide.capped, true);
    assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
    assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
    assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
    assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
    assert.equal(pending, 0, "the driver left a timer pending");
    assert.ok(commands.some(command => command.startsWith("/summon minecraft:skeleton 73.5 -60 1536.5 ")), "the shooter was not summoned on the lane");
    const queries = [`unless block 65 -60 1536 air`, `unless block 65 -59 1536 air`, `unless block 64 -61 1536 air`,
      `unless block 64 -62 1536 air`, `unless block 64 -63 1536 air`, `unless block 64 -64 1536 air`];
    for (const query of queries) assert.ok(commands.some(command => command.includes(` int 1 ${query}`)), `no lane query: ${query}`);
  });
}
