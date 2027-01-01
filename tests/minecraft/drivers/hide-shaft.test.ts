// Run the hide-shaft driver on the fake bot: each pass rule fed with a real receipt shape, one passing and one failing each, at 20 and 10 tps.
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
import { type HideShaftCheck, coverOrderProblem, findHideResult, run } from "./hide-shaft.ts";

const SCENES: Record<HideShaftCheck, string> = {
  cover: "tests/minecraft/scenarios/combat/hide-shaft-cover.yaml",
  "open-side": "tests/minecraft/scenarios/combat/hide-shaft-open-side.yaml",
  water: "tests/minecraft/scenarios/combat/hide-shaft-water.yaml",
  arrows: "tests/minecraft/scenarios/combat/hide-shaft-arrows.yaml",
};
/** The hide's hold before its outcome: 1,800 server ticks (`recovery_timeout_ms` 90 s, `src/survival/policy/combat/contract.ts:106`). */
const HOLD_TICKS = 1800;
/** A lane other than the scene's own origin: every coordinate the driver reads moves with it. */
const LANE = { x: 64, z: 1536 };
const CLAIM = { source: "hostile_reflex", kind: "claim" } as unknown as SurvivalReceipt;
/** The `unless block x y z air` query the driver sends: the server answers 1 when the cell is not air. */
const NOT_AIR_QUERY = /^unless block (-?\d+) (-?\d+) (-?\d+) air$/u;

type Cell = { readonly x: number; readonly y: number; readonly z: number };
type Shape = "pass" | "no_claim" | "wrong_response" | "no_outcome" | "not_capped" | "capped_failed" | "dig_first" | "head_late" | "health_low"
  | "died_during" | "side_open" | "in_water" | "water_hide" | "died_arrows" | "no_arrow" | "no_arrow_open" | "speed_refused" | "hit" | "stall" | "stall_kill" | "abort";

/** Each case: the check, the shape the fake plays, and the message its failure ends on (null: it passes). */
const CASES: readonly (readonly [HideShaftCheck, Shape, RegExp | null])[] = [
  ["cover", "pass", null],
  ["cover", "no_claim", /no hostile claim within/u],
  ["cover", "wrong_response", /the reflex answered with evade, not hide/u],
  ["cover", "no_outcome", /hide outcome missing within/u],
  ["cover", "not_capped", /shelter not capped/u],
  ["cover", "dig_first", /the dig came first: 1 -60 0/u],
  ["cover", "head_late", /the dig came first: 1 -59 0/u],
  ["cover", "health_low", /actor health 3, not 4/u],
  ["cover", "died_during", /actor died during the hide/u],
  ["cover", "stall", /server clock stalled/u],
  ["cover", "stall_kill", /server clock stalled/u],
  ["cover", "abort", /AbortError/u],
  ["open-side", "pass", null],
  ["open-side", "side_open", /shell not closed/u],
  ["open-side", "capped_failed", /hide ended failed, not held or recovered/u],
  ["open-side", "no_outcome", /hide outcome missing within/u],
  ["water", "pass", null],
  ["water", "in_water", /the bot was in water/u],
  ["water", "water_hide", /a hide outcome ended beside the water/u],
  ["water", "health_low", /actor health 3, not 4/u],
  ["water", "no_outcome", /hostile claim did not settle within/u],
  ["arrows", "pass", null],
  ["arrows", "died_arrows", null],
  ["arrows", "no_arrow", null],
  ["arrows", "no_arrow_open", /the skeleton never shot, and the shell is not closed/u],
  ["arrows", "no_outcome", /hide outcome missing within/u],
  ["arrows", "wrong_response", null],
  ["arrows", "speed_refused", /shooter speed not set to 0/u],
  ["arrows", "hit", null],
];

/** The hide outcome the fake sends: a hide with its capped flag, or the evade a water pass ends on. */
function outcomeReceipt(check: HideShaftCheck, shape: Shape): SurvivalReceipt {
  // A water scene's bot is not beside a hide: its reflex answers evade unless the fake plays a hide beside the water.
  const response = shape === "wrong_response" || (check === "water" && shape !== "water_hide") ? "evade" : "hide";
  if (response !== "hide") {
    return { source: "hostile_reflex", kind: "outcome", evidence: { response, decision: null, cancelled: false, outcome: { hide: null }, interrupted: null } } as unknown as SurvivalReceipt;
  }
  const uncapped = shape === "not_capped" || shape === "no_arrow_open";
  const hide = { enclosed: true, capped: !uncapped, dug: 3, kind: uncapped || shape === "capped_failed" ? "failed" : "held" };
  return { source: "hostile_reflex", kind: "outcome", evidence: { response, decision: null, cancelled: false, outcome: { hide }, interrupted: null } } as unknown as SurvivalReceipt;
}

/** The world the fake plays for a shape: the cells the bot's pit and its sides change to, in the order the server sends them (ticks after the summon). */
function worldPlan(check: HideShaftCheck, shape: Shape, cells: { feet: Cell; head: Cell; lid: Cell; sideOpen: Cell; botCell: Cell }): { cell: Cell; name: string; ms: number }[] {
  if (check === "water") {
    return shape === "in_water" ? [{ cell: cells.botCell, name: "water", ms: 50 }] : [];
  }
  // The dig order: the east cells first, then the cell under the actor; `dig_first` digs first, `head_late` places the head after the dig.
  const dig = shape === "dig_first"
    ? [{ cell: cells.lid, name: "air", ms: 50 }, { cell: cells.feet, name: "cobblestone", ms: 100 }, { cell: cells.head, name: "cobblestone", ms: 150 }]
    : shape === "head_late"
      ? [{ cell: cells.feet, name: "cobblestone", ms: 50 }, { cell: cells.lid, name: "air", ms: 100 }, { cell: cells.head, name: "cobblestone", ms: 150 }]
      : [{ cell: cells.feet, name: "cobblestone", ms: 50 }, { cell: cells.head, name: "cobblestone", ms: 100 }, { cell: cells.lid, name: "air", ms: 150 }];
  const closed = [{ cell: cells.lid, name: "cobblestone", ms: 200 }];
  const side = check === "open-side" && shape !== "side_open" ? [{ cell: cells.sideOpen, name: "cobblestone", ms: 100 }] : [];
  return [...dig, ...closed, ...side];
}

/** The server's `unless block` answer for a query, from the fake's own cells: 1 when the cell is not air. */
function answerFor(query: string, bot: { blockAt(point: Vec3): { name: string } | null }): string {
  const match = NOT_AIR_QUERY.exec(query);
  if (!match) return "1";
  const block = bot.blockAt(new Vec3(Number(match[1]), Number(match[2]), Number(match[3])));
  return block && block.name !== "air" ? "1" : "0";
}

/** Drive the scene's driver on a fake bot at one server rate and arena lane; the claim, outcome and block changes are what the real host sends. */
async function drive(check: HideShaftCheck, shape: Shape, rate: number, options: { lane?: { x: number; z: number } } = {}) {
  const scenario = await loadScenario(SCENES[check]);
  const params = scenario.params as { health: number; lid: Cell; feet: Cell; head: Cell; sides: Cell[] };
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(options.lane ?? { x: 0, z: 0 });
  const toWorld = (cell: Cell): Cell => { const [x, y, z] = arena.world([cell.x, cell.y, cell.z]); return { x, y, z }; };
  const vec = (cell: Cell) => new Vec3(cell.x, cell.y, cell.z);
  const lid = toWorld(params.lid);
  const feet = toWorld(params.feet);
  const head = toWorld(params.head);
  const sides = params.sides.map(toWorld);
  const sideOpen = toWorld({ x: -1, y: -63, z: 0 });
  const botCell = toWorld({ x: 0, y: -60, z: 0 });
  const h = createFakeBot({ clock, position: vec(toWorld({ x: 0, y: -60, z: 0 })).offset(0.5, 0, 0.5), health: shape === "health_low" ? 3 : params.health,
    groundY: null, server: { ticksPerSecond: rate } });
  // The scene's world: dirt under and beside the pit, air above it and in the east cells, the open side and the water as the scene sets them.
  for (const cell of [lid, ...sides]) h.world.setCell(vec(cell), "dirt");
  h.world.setCell(vec(feet), "air");
  h.world.setCell(vec(head), "air");
  if (check === "open-side") h.world.setCell(vec(sideOpen), "air");
  if (check === "water") h.world.setCell(vec(toWorld({ x: -1, y: -62, z: 0 })), "water");
  using _timers = clock.install();
  const commands: string[] = [];
  let observer: ((receipt: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let query = "";
  const controller = new AbortController();
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  const outcomeShape = !["no_claim", "no_outcome", "died_during", "died_arrows"].includes(shape);
  h.bot.chat = command => {
    commands.push(command);
    if (shape === "stall_kill" && command.startsWith("/kill ")) h.server.stop();
    if (command.startsWith("/execute store success storage mine_ai:driver ")) query = command.slice(command.indexOf(" int 1 ") + " int 1 ".length);
    if (command.startsWith("/summon minecraft:skeleton")) {
      if (shape !== "no_claim") observer?.(CLAIM);
      if (shape === "died_during" || shape === "died_arrows") h.bot.emit("death");
      if (check === "arrows" && !shape.startsWith("no_arrow") && shape !== "died_arrows") h.entities.spawn({ id: 90, name: "arrow", position: vec(botCell).offset(0.5, 1, 0.5) });
      if (shape === "hit") clock.after(60, () => { h.bot.health = h.bot.health - 1; h.bot.emit("health"); });
      if (shape === "abort") clock.after(HOLD_TICKS * 1000 / rate / 2, () => controller.abort());
      if (outcomeShape) clock.after(HOLD_TICKS * 1000 / rate, () => observer?.(outcomeReceipt(check, shape)));
      if (!shape.startsWith("died")) {
        for (const change of worldPlan(check, shape, { feet, head, lid, sideOpen, botCell })) {
          clock.after(change.ms, () => h.world.setCell(vec(change.cell), change.name));
        }
      }
    }
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const payload = Array.isArray(message) ? message[0] : message;
    const text = String(payload.text);
    if (!text.startsWith("ack:")) return;
    const answer = shape === "speed_refused" && query.includes("movement_speed") ? "0" : answerFor(query, h.bot);
    const reply = `${text}${answer}`;
    h.server.answer(() => h.bot.emit("messagestr", reply, "system", new ChatMessage("reply")));
    // The shooter's summon is answered, then the server stops for good: the next wait sees the stall.
    if (shape === "stall" && query.includes("type=minecraft:skeleton")) h.server.answer(() => h.server.stop());
  };
  const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } }) as ScenarioCall;
  const call = async (action: string, input: Record<string, unknown>): Promise<ScenarioCall> => {
    if (action === "view_status") return { ...result(action), survivalPolicy: { revision: "r7", effective: { combat: { hide: "when_exposed" } } } } as unknown as ScenarioCall;
    if (action === "set_survival_policy") return result(action);
    throw new Error(`unexpected call ${action} ${JSON.stringify(input)}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena, scenario, call });
  const context = { ...base, signal: controller.signal, onSurvivalReceipt: (callback: (receipt: SurvivalReceipt) => void) => {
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
  return { settled, commands, unsubscribes, added, after, pending, lid, sides, feet, head };
}

// The pure rules, each on a receipt-shaped change list: the pass shapes of the cases above cover the rest.
test("coverOrderProblem fails when the cell under the actor never turns to air", () => {
  assert.match(String(coverOrderProblem([{ cell: "1 -60 0", air: false }], "0 -61 0", ["1 -60 0"])), /never turned to air/u);
});

test("findHideResult finds the hide result in a nested outcome and misses a bare one", () => {
  const hide = { enclosed: true, capped: true, dug: 3, kind: "held" };
  assert.deepEqual(findHideResult({ outcome: { hide } }), hide);
  assert.equal(findHideResult({ outcome: { other: 1 } }), undefined);
});

for (const rate of [20, 10]) {
  for (const [check, shape, expected] of CASES) {
    test(`hide-shaft ${check} ${shape}: the driver ends ${expected ? "with its own message" : "passing"} at ${rate} tps`, async () => {
      const { settled, commands, unsubscribes, added, after, pending } = await drive(check, shape, rate);
      assert.equal(added("death"), 0, "the driver left a death listener on the bot");
      assert.equal(added("blockUpdate"), 0, "the driver left a blockUpdate listener on the bot");
      assert.equal(added("health"), 0, "the driver left a health listener on the bot");
      assert.equal(added("entitySpawn"), 0, "the driver left an entitySpawn listener on the bot");
      assert.equal(added("physicsTick"), 0, "the driver left a physicsTick listener on the bot");
      assert.equal(added("messagestr"), 0, "the driver left a messagestr listener on the bot");
      assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
      assert.equal(pending, 0, "the driver left a timer pending");
      assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
      assert.ok(commands.some(command => command.startsWith("/kill @e[tag=hsh_")), "the shooter was not cleared");
      if (expected) {
        assert.ok("error" in settled, "the driver passed a shape it must reject");
        assert.match(String(settled.error), expected);
        return;
      }
      if ("error" in settled) throw settled.error;
      const detail = JSON.parse((settled.value as { detail: string }).detail) as { check: string; died?: boolean; closed?: boolean | null; arrows?: number; hits?: number };
      assert.equal(detail.check, check);
      if (check === "arrows" && shape === "died_arrows") assert.equal(detail.died, true);
      if (check === "arrows" && shape === "pass") {
        assert.equal(detail.closed, true, "the shell did not close");
        assert.equal(detail.arrows, 1);
      }
      if (check === "arrows" && shape === "no_arrow") {
        assert.equal(detail.closed, true, "a run with no arrow passed on an open shell");
        assert.equal(detail.arrows, 0);
      }
      if (check === "arrows" && shape === "wrong_response") assert.equal(detail.closed, false, "a shell reported closed on an evade");
      if (check === "arrows" && shape === "hit") assert.equal(detail.hits, 1, "the health drop was not counted");
    });
  }

  test(`hide-shaft cover passes on its arena lane with the summon and the queries on the lane at ${rate} tps`, async () => {
    const { settled, commands, lid, sides } = await drive("cover", "pass", rate, { lane: LANE });
    if ("error" in settled) throw settled.error;
    assert.ok(commands.some(command => command.startsWith("/summon minecraft:skeleton 71.5 -60 1536.5 ")), "the shooter was not summoned on the lane");
    // The shell the driver queries: the lid and the eight side cells, each on the lane.
    const cells = [lid, ...sides];
    for (const cell of cells) {
      assert.ok(commands.some(command => command.includes(` int 1 unless block ${cell.x} ${cell.y} ${cell.z} air`)), `no lane query: ${cell.x} ${cell.y} ${cell.z}`);
    }
  });
}
