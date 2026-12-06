// Run the refused-shaft-cap driver on the fake bot: each failing check ends with its own message, the pass path arrives, at 20 and 10 tps.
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
import { run } from "./refused-shaft-cap-a3.ts";

const SCENE = "tests/minecraft/scenarios/combat/refused-shaft-cap-a3.yaml";
const CAP = { x: 0, y: -61, z: 0 };
const CLAIM = { source: "hostile_reflex", kind: "claim" } as unknown as SurvivalReceipt;

/** `pass` is the flow the driver must complete; the others each break one check, with the message that check ends on. */
type Shape = "pass" | "no_observer" | "not_capped" | "no_refusal" | "wrong_cell" | "cap_missing" | "floor_filled" | "bottom_dug"
  | "restore_unconfirmed" | "clearance_unconfirmed" | "no_arrival" | "navigate_failed" | "final_never_opened" | "body_left_shaft"
  | "stall_at_claim" | "stall_after_adventure" | "death_at_summon" | "death_after_adventure";
const FAILURES: Record<Exclude<Shape, "pass">, RegExp> = {
  no_observer: /survival receipt observer missing/u,
  not_capped: /shelter not capped/u,
  no_refusal: /first cap refusal missing/u,
  wrong_cell: /first refusal is not the cap cell/u,
  cap_missing: /cap is not server-confirmed/u,
  floor_filled: /shaft floor cell is not air/u,
  bottom_dug: /cell below the shaft was dug/u,
  restore_unconfirmed: /Survival restoration unconfirmed/u,
  clearance_unconfirmed: /threat clearance not confirmed/u,
  no_arrival: /next navigation did not arrive alive/u,
  navigate_failed: /next navigation failed/u,
  final_never_opened: /final shaft cell never opened/u,
  body_left_shaft: /body left its shaft/u,
  stall_at_claim: /stalled/u,
  stall_after_adventure: /stalled/u,
  // The driver checks the shooter before the claim, so a death during the summon ends on that check.
  death_at_summon: /shooter bow not observed/u,
  death_after_adventure: /actor died while the cap was refused/u,
};
/** The server's answer to each driver query that a shape makes false; every other query is answered true. */
const FALSE_QUERY: Partial<Record<Shape, string>> = {
  cap_missing: "unless block 0 -61 0 air",
  floor_filled: "if block 0 -63 0 air",
  bottom_dug: "unless block 0 -64 0 air",
  restore_unconfirmed: "if entity @s[gamemode=survival]",
  clearance_unconfirmed: "unless entity @e[tag=a3s_",
};

/** The hide outcome the server-side refusal leaves: capped (unless the shape says otherwise), with the refusal at the cap cell. */
function outcomeOf(shape: Shape): SurvivalReceipt {
  const cell = shape === "wrong_cell" ? { ...CAP, x: 1 } : CAP;
  const refusal = { cell, reason: "Server processed placement, but block at 0 -61 0 is still air" };
  const hide = { enclosed: false, capped: shape !== "not_capped", dug: 3, ...(shape === "no_refusal" ? {} : { firstPlacementRefusal: refusal }) };
  return { source: "hostile_reflex", kind: "outcome", evidence: { hide } } as unknown as SurvivalReceipt;
}

/** Drive the scene's driver on a fake bot at one server rate; the claim and outcome are the receipts the real host would send. */
async function drive(rate: number, shape: Shape) {
  const scenario = await loadScenario(SCENE);
  const clock = createFakeClock({ mode: "mocked" });
  const feetY = shape === "final_never_opened" ? -62 : -63;
  const h = createFakeBot({ clock, position: new Vec3(0.5, feetY, 0.5), health: 4, groundY: shape === "final_never_opened" ? -63 : null,
    server: { ticksPerSecond: rate } });
  using _timers = clock.install();
  h.entities.spawn({ name: "skeleton", position: new Vec3(9.5, -60, 0.5), equipment: [{ name: "bow" }] });
  const commands: string[] = [];
  let observer: ((receipt: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let query = "";
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store success storage mine_ai:driver ")) query = command.slice(command.indexOf(" int 1 ") + " int 1 ".length);
    if (command.startsWith("/summon minecraft:skeleton")) {
      observer?.(CLAIM);
      if (shape === "death_at_summon") h.bot.emit("death");
      if (shape === "stall_at_claim") { h.server.stop(); return; }
    }
    if (command === "/gamemode adventure @s") {
      if (shape === "death_after_adventure") h.bot.emit("death");
      if (shape === "stall_after_adventure") { h.server.stop(); return; }
    }
    // The outcome arrives when Survival is restored, as the hide's recovery hold ends in the real scene.
    if (command === "/gamemode survival @s") {
      if (shape === "body_left_shaft") h.bot.entity.position.set(5.5, -63, 5.5);
      observer?.(outcomeOf(shape));
    }
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const head = Array.isArray(message) ? message[0] : message;
    const text = String(head.text);
    let reply: string;
    if (text.startsWith("ack:")) reply = `${text}${FALSE_QUERY[shape] !== undefined && query.startsWith(FALSE_QUERY[shape]) ? "0" : "1"}`;
    else if (text.startsWith("resume_probe_")) reply = `${text}${shape === "no_arrival" ? "0" : "1"} 1 [6.5, -60, 6.5]`;
    else return;
    h.server.answer(() => h.bot.emit("messagestr", reply, "system", new ChatMessage("reply")));
  };
  const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } }) as ScenarioCall;
  const call = async (action: string): Promise<ScenarioCall> => {
    if (action === "view_status") return { ...result(action), survivalPolicy: { revision: "r7", effective: { combat: { hide: "when_exposed" } } } } as unknown as ScenarioCall;
    if (action === "navigate") return { ...result(action), result: { status: shape === "navigate_failed" ? "failed" : "succeeded" } } as ScenarioCall;
    if (action === "set_survival_policy") return result(action);
    throw new Error(`unexpected call ${action}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena: arenaFrame({ x: 0, z: 0 }), scenario, call });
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
  const after = { pendingChanged: clock.pendingGlobalTimers() !== pending, sentLater: commands.length - sent };
  return { settled, commands, unsubscribes, addedDeath: added("death"), addedMessage: added("messagestr"), after };
}

for (const rate of [20, 10]) {
  for (const shape of ["no_observer", "not_capped", "no_refusal", "wrong_cell", "cap_missing", "floor_filled", "bottom_dug",
    "restore_unconfirmed", "clearance_unconfirmed", "no_arrival", "navigate_failed", "final_never_opened", "body_left_shaft",
    "stall_at_claim", "stall_after_adventure", "death_at_summon", "death_after_adventure"] as const) {
    test(`refused shaft cap driver ends the ${shape} shape with its own message at ${rate} tps`, async () => {
      const { settled, commands, unsubscribes, addedDeath, addedMessage, after } = await drive(rate, shape);
      assert.ok("error" in settled, "the driver passed a shape it must reject");
      assert.match(String(settled.error), FAILURES[shape]);
      assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
      assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
      assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
      assert.equal(after.pendingChanged, false, "the driver left a timer pending");
      if (shape === "no_observer") {
        assert.equal(commands.length, 0, "the driver sent commands before its observer check");
        assert.equal(unsubscribes, 0);
        return;
      }
      assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
      assert.ok(commands.some(command => command.startsWith("/kill @e[tag=a3s_")), "the shooter was not cleared");
      // Survival is restored after Adventure on every shape that reached Adventure.
      const adventure = commands.indexOf("/gamemode adventure @s");
      if (adventure >= 0) assert.ok(commands.indexOf("/gamemode survival @s") > adventure, "Survival was not restored after Adventure");
    });
  }

  test(`refused shaft cap driver places the cap again from the shaft and arrives at ${rate} tps`, async () => {
    const { settled, commands, unsubscribes, addedDeath, addedMessage, after } = await drive(rate, "pass");
    if ("error" in settled) throw settled.error;
    const value = settled.value as { status: string; detail: string };
    assert.equal(value.status, "succeeded");
    const detail = JSON.parse(value.detail) as { refusal: { cell: typeof CAP }; arrival: boolean };
    assert.deepEqual(detail.refusal.cell, CAP, "the first refusal is not the cap cell");
    assert.equal(detail.arrival, true, "the next navigation did not arrive");
    const adventure = commands.indexOf("/gamemode adventure @s");
    const survival = commands.indexOf("/gamemode survival @s");
    assert.ok(adventure >= 0 && survival >= 0 && adventure < survival, "Adventure was not sent before Survival was restored");
    assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
    assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
    assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
    assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
    assert.equal(after.pendingChanged, false, "the driver left a timer pending");
  });
}
