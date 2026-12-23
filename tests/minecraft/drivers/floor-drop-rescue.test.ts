/** The floor drop's verdict, its held and plain forms, its next move and its cleanup, with the fall scripted at the server seam. */
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { observeDamageRegistry } from "../../../src/world/damage-registry.ts";
import { arenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { floorDropCoordinates, run } from "./floor-drop-rescue.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

const floor = [0, -57, 0], respawn = [1, -60, 4];
const destination = { x: 4, y: -60, z: 3, range: 0, dig: false, scaffold: false };
const source = new Vec3(0, -60, 0);
const paramsFor = (hold: boolean) => ({ floor, respawn, hold, settleTicks: 10, observeTicks: 120, destination });

/** The held form: forward into the glass wall. */
const HELD = ["hold", "hold-released", "hold-no-wall"];
const SUCCEEDED = ["plain", "hold"];
/** The faults whose first airborne tick holds forward: the held form, and a plain form that holds it anyway. */
const FORWARD_AIRBORNE = ["hold", "plain-held"];
const FAILED = ["fall-hit", "no-receipt", "undrained", "no-release", "hold-released", "navigate-fails", "plain-held", "dry", "dead",
  "two-buckets", "stopped"];
/** Refused before the verdict: the body never reaches the wall, or the run's signal ends it mid-fall. */
const REFUSED = ["hold-no-wall", "abort", "death"];

/** The scripted fall: the first airborne tick with forward as the controls hold it, the pour, the landed receipt, the drain, the release. */
function stagedDrop(rate: number, fault: string, edit: Record<string, string> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const hold = HELD.includes(fault);
  const harness = createFakeBot({ clock, username: "Actor", groundY: null, position: { x: 0.5, y: -56, z: 0.5 },
    server: { ticksPerSecond: rate, startAge: 0 },
    cells: { "0,-57,0": "glass", ...(hold ? { "0,-56,1": "glass", "0,-55,1": "glass" } : {}), ...edit },
    carried: { water_bucket: fault === "two-buckets" ? 2 : 1 } });
  const { bot, world } = harness, stop = new AbortController(), calls: unknown[] = [];
  bot.entity.onGround = true;
  if (fault === "fall-hit") { observeDamageRegistry(bot); bot._client.emit("registry_data", { id: "minecraft:damage_type", entries: [{ key: "minecraft:fall" }] }); }
  // The body walks into the glass wall while the held form holds forward on the floor: the controls move it, not the test.
  bot.on("physicsTick", () => {
    if (hold && fault !== "hold-no-wall" && bot.entity.onGround && bot.controlState.forward && bot.entity.yaw === Math.PI) bot.entity.position.z = 0.7;
  });
  // Water landing clears the controls in the air (water-landing.ts:305): the driver's own listener must read them first.
  bot.on("physicsTick", () => { if (!bot.entity.onGround) bot.clearControlStates(); });
  const added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client), write = bot._client.write;
  let observer: ((receipt: SurvivalReceipt) => void) | undefined, unsubscribed = 0, probes = 0;
  const receipt = (kind: string, source_: string, current: string | null, evidence: unknown = null) =>
    observer?.({ kind, source: source_, evidence, status: { owner: { current, reserved: null } } } as unknown as SurvivalReceipt);
  const water = (name: "water" | "air") => { world.setCell(source, name); bot._client.emit("block_change", { location: source }); };
  const fall = () => {
    if (fault === "hold-released") bot.setControlState("forward", false);
    if (fault === "plain-held") bot.setControlState("forward", true);
    bot.entity.onGround = false; bot.entity.position = new Vec3(0.5, -58, 0.5); bot.emit("physicsTick");
    if (fault === "fall-hit") bot._client.emit("damage_event", { entityId: bot.entity.id, sourceTypeId: 0 });
    // A stop or a death lands after the first airborne tick, as it does mid-fall.
    if (fault === "abort") stop.abort();
    if (fault === "death") bot.emit("death");
    receipt("claim", "reflex", "recover_footing");
    if (fault !== "dry") water("water");
    if (fault !== "no-receipt") receipt("outcome", "recover_footing", null, { response: "recover_footing", cancelled: false,
      outcome: { kind: "landed", water: { cell: source, waterRecovered: true, pours: 1 } } });
    if (fault !== "undrained") water("air");
    if (fault !== "no-release") receipt("claim", "body", null);
    if (fault === "dead") bot.health = 0;
    bot.entity.onGround = true; bot.entity.position = new Vec3(0.5, -60, 0.5); Reflect.set(bot.entity, "isInWater", true); bot.emit("physicsTick");
  };
  bot.chat = message => {
    if (message.startsWith("/setblock")) { if (fault === "stopped") harness.server.stop(); else fall(); return; }
    if (!message.startsWith("/tellraw")) return;
    const prefix = JSON.parse(message.slice(message.indexOf("{"))).text as string;
    probes++;
    // ready and handback stand at the drop's cell (two blocks from the destination); the last probe stands on the destination.
    const at = probes === 3 ? new Vec3(4.5, -60, 3.5) : new Vec3(0.5, -60, 0.5);
    bot.emit("messagestr", `${prefix}1 ${bot.time.age} [${at.x}d,${at.y}d,${at.z}d]`, "system", {} as never);
  };
  const scenario = scenarioSchema.parse({ name: "floor-drop-rescue", client: { command: "unused" }, goal: { kind: "completion" }, params: paramsFor(hold) });
  const context: ScenarioContext = { ...scenarioTestContext({ scenario, bot, arena: arenaFrame({ x: 0, z: 0 }),
    client: { body: () => ({ ...bot.entity.position, onGround: true }) },
    call: async (action, input) => {
      calls.push([action, input]);
      return { action, durationMs: 0, summary: "done", result: fault === "navigate-fails" ? { status: "failed", error: "no route" } : { status: "succeeded" } };
    } }), signal: stop.signal,
    onSurvivalReceipt: next => { observer = next; return () => { observer = undefined; unsubscribed++; }; } };
  const left = () => ({ listeners: ["physicsTick", "death", "messagestr"].map(name => added(name)),
    packets: ["explosion", "entity_velocity", "damage_event", "block_change", "multi_block_change"].map(name => clientAdded(name)),
    receipts: observer, writeRestored: bot._client.write === write, unsubscribed });
  return { clock, harness, context, calls, left, bot };
}

async function drop(rate: number, fault: string, edit: Record<string, string> = {}) {
  const { clock, harness, context, calls, left, bot } = stagedDrop(rate, fault, edit);
  using _timers = clock.install();
  let outcome: Awaited<ReturnType<typeof run>> | undefined, refusal: unknown, settlements = 0;
  const running = run(context).then(value => { outcome = value; }, error => { refusal = error; }).finally(() => { settlements++; });
  await clock.settle(running, 60_000);
  assert.equal(settlements, 1, fault);
  assert.deepEqual(left(), { listeners: [0, 0, 0], packets: [0, 0, 0, 0, 0], receipts: undefined, writeRestored: true, unsubscribed: 1 }, fault);
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1_000, 1_000);
  assert.equal(clock.pendingGlobalTimers(), 0, fault);
  harness.server.stop();
  return { outcome, refusal, calls, forward: bot.controlState.forward };
}

for (const rate of [20, 10]) test(`the floor drop's gate, held and plain forms, and its next move at ${rate} tps`, async () => {
  for (const fault of [...SUCCEEDED, ...FAILED, ...REFUSED]) {
    const label = `${fault} at ${rate} tps`;
    const { outcome, refusal, calls, forward } = await drop(rate, fault);
    // The run leaves no control held, whatever its end.
    assert.equal(forward, false, label);
    if (REFUSED.includes(fault)) {
      assert.notEqual(refusal, undefined, label);
      assert.deepEqual(calls, [], label);
      continue;
    }
    assert.equal(refusal, undefined, `${label}: ${String(refusal)}`);
    assert.equal(outcome!.status, SUCCEEDED.includes(fault) ? "succeeded" : "failed", label);
    const detail = JSON.parse(outcome!.detail!);
    // The first airborne tick's forward: the held form keeps it, the plain form lets go; a stopped server never falls.
    if (fault === "stopped") assert.equal(detail.waiting, "stalled", label);
    else assert.equal(detail.firstAirborne, FORWARD_AIRBORNE.includes(fault), label);
    const moved = SUCCEEDED.includes(fault) || fault === "navigate-fails";
    assert.deepEqual(calls, moved ? [["navigate", destination]] : [], label);
  }
});

test("the floor drop refuses a floor that is not glass, air missing under it, and a held form with no wall beside it", async () => {
  for (const [fault, edit] of [["plain", { "0,-57,0": "stone" }], ["plain", { "0,-58,0": "stone" }], ["hold", { "0,-56,1": "air" }]] as const) {
    const label = `${fault} with ${JSON.stringify(edit)}`;
    const { outcome, refusal, calls } = await drop(20, fault, edit);
    assert.notEqual(refusal, undefined, label);
    assert.equal(outcome, undefined, label);
    assert.deepEqual(calls, [], label);
  }
});

test("the floor drop refuses a misspelt parameter and reads its coordinates in a lane", () => {
  const lane = arenaFrame({ x: 64, z: 1536 });
  assert.throws(() => floorDropCoordinates({ arena: lane, scenario: scenarioSchema.parse({ name: "typo", client: { command: "unused" },
    goal: { kind: "completion" }, params: { ...paramsFor(false), hod: true } }) }));
  const positions = floorDropCoordinates({ arena: lane, scenario: scenarioSchema.parse({ name: "lane", client: { command: "unused" },
    goal: { kind: "completion" }, params: paramsFor(true) }) });
  assert.deepEqual(positions.floor, [64, -57, 1536]);
  assert.deepEqual(positions.respawn, [65, -60, 1540]);
  assert.deepEqual(positions.destination, { x: 68, y: -60, z: 1539, range: 0, dig: false, scaffold: false });
});
