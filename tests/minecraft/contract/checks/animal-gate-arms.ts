// Why a tempted cow stays outside an open gate (plan 2026-12-14-animal-farm-capture, task b1c item 3): the same pen, the same cow, one thing changed per arm.
// A is asserted (b4 and b5 rest on a cow that walks in), B to F are discovery arms: their rows are recorded and push no problem.
// Each row says what the server had at the end, so the master reads counts from the rows and not from a pass or a fail.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { FakeCell } from "../../../../src/test-support/fake-bot/index.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, afterServerTicks } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";
import { holdInHand } from "./combat-scene.ts";
import { AGE_STALE, STAND_OFF, STAND_OFF_BAND, distance, gap, gateRow } from "./animal-follow-analysis.ts";
import {
  CLEANUP_TICKS, FLOOR, LIMIT, SETTLE_TICKS, botBlock, fakeProbes, floorBox, intervene, runMatrix, serverProbes, serverTick, shifted, stand, traceMob, waitFor, walkAlong, withBlocks, withMob,
  type Probes, type Rig, type ServerReading,
} from "./animal-follow-scene.ts";
import { PEN_CENTRE, PEN_GATE, PEN_RING, insidePenCentreLine, type Point } from "./animal-pen-geometry.ts";

export type ArmName = "A" | "B" | "C" | "D" | "E" | "F";
interface CowSpec { readonly name: string; readonly at: LocalPoint }
export interface ArmSpec {
  readonly name: ArmName;
  /** Only an asserted arm turns its row's problems into the check's failures. */
  readonly asserted: boolean;
  readonly gate: "open" | "none";
  readonly bot: LocalPoint;
  /** The first cow is the arm's subject: the food is read against it. */
  readonly cows: readonly CowSpec[];
  readonly food: string;
}

/** 5 blocks outside the gate plane on the doorway axis (the pen is moved 2 blocks south, so its plane is at local z 0.5). */
const COW_OUTSIDE: LocalPoint = [0.5, FLOOR, -4.5];
/** The far inner cell, 3.0 blocks inside the gate plane (b3's bot), and the centre cell, 2.0 inside (b1's bot): a follower keeps 2.11 from the bot. */
const FAR_CELL: LocalPoint = [0.5, FLOOR, 3.5];
const CENTRE_CELL: LocalPoint = [0.5, FLOOR, 2.5];
const COW: CowSpec = { name: "cow", at: COW_OUTSIDE };

export const ARMS: Readonly<Record<Exclude<ArmName, "D">, ArmSpec>> = {
  A: { name: "A", asserted: true, gate: "open", bot: FAR_CELL, cows: [COW], food: "wheat" },
  B: { name: "B", asserted: false, gate: "open", bot: CENTRE_CELL, cows: [COW], food: "wheat" },
  C: { name: "C", asserted: false, gate: "none", bot: FAR_CELL, cows: [COW], food: "wheat" },
  E: { name: "E", asserted: false, gate: "open", bot: FAR_CELL, cows: [COW, { name: "cow", at: [2, FLOOR, -4.5] }], food: "wheat" },
  F: { name: "F", asserted: false, gate: "open", bot: FAR_CELL, cows: [{ name: "chicken", at: COW_OUTSIDE }], food: "wheat_seeds" },
};

/** Arm D (b5's own sequence): the cow follows the bot at its stand-off from outside the gate, in, and the bot comes out and shuts the gate. */
const D_BOT_START: LocalPoint = [0.5, FLOOR, -2.5];
const D_COW: CowSpec = { name: "cow", at: [0.5, FLOOR, -5.5] };
const D_BOT_OUT: LocalPoint = [0.5, FLOOR, -1.5];
const D_COME = 100;
const D_WALK = 100;
const D_NEAR = 100;
const D_AFTER_FOOD = 40;
const D_SHUT = 40;
/** The one-cell walk between two trials that would start in one block (the scene's stillness guard counts a bot that stays in one block). */
const STEP_TICKS = 40;

/** Run order: no arm starts where the one before it ended unless a one-cell walk comes between (`schedule`). A is repeated: 3 trials a run. */
const ORDER: readonly ArmName[] = ["A", "B", "A", "D", "A", "C", "E", "F"];

const startOf = (arm: ArmName): LocalPoint => arm === "D" ? D_BOT_START : ARMS[arm].bot;
const endOf = (arm: ArmName): LocalPoint => arm === "D" ? D_BOT_OUT : ARMS[arm].bot;

/** The trials in order, with the cell the bot steps to first where it would start in the block it ended in. */
export function schedule(): { arm: ArmName; stepAside: LocalPoint | null }[] {
  let ended: LocalPoint | undefined;
  return ORDER.map((arm) => {
    const same = ended !== undefined && botBlock(ended) === botBlock(startOf(arm));
    const stepAside: LocalPoint | null = same ? [ended![0] + 1, FLOOR, ended![2]] : null;
    ended = endOf(arm);
    return { arm, stepAside };
  });
}

/** How long the bot is worst-case in one block, in the order the trials run (server ticks): the scene's stillness guard and its timeout count this. */
export function plannedHolds(): { trial: string; block: string; ticks: number }[] {
  const observed = (ticks: number) => ticks + AGE_STALE;
  const holds: { trial: string; block: string; ticks: number }[] = [];
  for (const { arm, stepAside } of schedule()) {
    if (stepAside !== null) holds.push({ trial: "step aside", block: botBlock(stepAside), ticks: observed(STEP_TICKS) });
    if (arm === "D") {
      holds.push({ trial: "arm D start", block: botBlock(D_BOT_START), ticks: observed(D_COME) });
      holds.push({ trial: "arm D in", block: botBlock(FAR_CELL), ticks: observed(D_WALK) + observed(D_NEAR) + observed(D_AFTER_FOOD) });
      holds.push({ trial: "arm D out", block: botBlock(D_BOT_OUT), ticks: observed(D_WALK) + observed(D_SHUT) + CLEANUP_TICKS });
      continue;
    }
    const spec = ARMS[arm];
    holds.push({ trial: `arm ${arm}`, block: botBlock(spec.bot), ticks: observed(LIMIT) + observed(SETTLE_TICKS) + CLEANUP_TICKS * spec.cows.length });
  }
  return holds;
}

/** Server ticks the whole assay takes at worst: every planned hold in order. The scene's `goal.timeout` (game seconds) and the wall backstop `timeout + 120 s` at 10 tps must hold it. */
export function worstCaseTicks(): number {
  return plannedHolds().reduce((sum, hold) => sum + hold.ticks, 0);
}

interface Pen { readonly gate: Vec3; readonly centre: Vec3 }
const penOf = (subject: ContractSubject): Pen => ({ gate: subject.world(shifted(PEN_GATE)), centre: subject.world(shifted(PEN_CENTRE)) });

/** The pen of the pen checks with its gate open, or with no gate block in the doorway (arm C). */
export function penEdits(subject: ContractSubject, gate: "open" | "none"): { cell: Vec3; block: FakeCell }[] {
  return PEN_RING.flatMap(([ringX, ringZ]) => {
    const isGate = ringX === PEN_GATE[0] && ringZ === PEN_GATE[2];
    if (isGate && gate === "none") return [];
    const block: FakeCell = isGate ? { name: "oak_fence_gate", properties: { facing: "north", open: true } } : "oak_fence";
    return [{ cell: subject.world(shifted([ringX, FLOOR, ringZ])), block }];
  });
}

/** Where an animal stands against the pen: in the gate cell (it blocks the doorway whatever the fence's centre line says), inside the centre line, or outside. */
export function sideOfGate(position: Point, pen: Pen): "gate" | "inside" | "outside" {
  const inCell = position.x >= pen.gate.x && position.x < pen.gate.x + 1 && position.z >= pen.gate.z && position.z < pen.gate.z + 1;
  return inCell ? "gate" : insidePenCentreLine(pen.centre, position) ? "inside" : "outside";
}

/** Whether the animal's body (square, `width` wide, centred on its position) overlaps the gate cell's footprint; touching the edge is not overlapping. */
export function bodyOverlapsGateCell(position: Point, width: number, pen: Pen): boolean {
  const half = width / 2;
  return position.x + half > pen.gate.x && position.x - half < pen.gate.x + 1 && position.z + half > pen.gate.z && position.z - half < pen.gate.z + 1;
}

/** Each cow with the arm's own: the animals are summoned one inside the other, so each is removed whatever happens to the rest. */
function withCows<T>(subject: ContractSubject, cows: readonly CowSpec[], run: (mobs: Entity[]) => Promise<T>, mobs: Entity[] = []): Promise<T> {
  const [next, ...rest] = cows;
  if (next === undefined) return run(mobs);
  return withMob(subject, { name: next.name, at: next.at, baby: false }, (mob) => withCows(subject, rest, run, [...mobs, mob]));
}

const standingRow = (end: ServerReading, pen: Pen, width: number) => ({
  side: sideOfGate(end.mob, pen), bodyOverlapsGateCell: bodyOverlapsGateCell(end.mob, width, pen), standOffFromBot: distance(end.bot, end.mob),
});

/** One trial of arms A, B, C, E or F: the cow (or cows) comes from outside to the bot inside, and the server's last reading of each says where it stood. */
export async function armTrial(rig: Rig, spec: ArmSpec) {
  const { subject, probes } = rig;
  const pen = penOf(subject);
  return withBlocks(subject, penEdits(subject, spec.gate), async () => {
    if (spec.gate === "open") assert.equal(await subject.blockIs(pen.gate, "oak_fence_gate", { open: true }), true, "the gate is not open on the server");
    await stand(subject, spec.bot);
    return withCows(subject, spec.cows, async (mobs) => {
      const traces = mobs.map((mob) => traceMob(subject, mob));
      try {
        const food = await intervene(subject, probes, mobs[0]!, spec.food);
        await waitFor(subject, () => mobs.every((mob) => insidePenCentreLine(pen.centre, mob.position)), LIMIT, `${spec.name}: cow into the pen`);
        // a cow that has just crossed the centre line is still walking: the end is read after it had the time to stop at its stand-off
        await afterServerTicks(subject, SETTLE_TICKS, `${spec.name}: cows at their stand-off`);
        const ends: ServerReading[] = [];
        for (const mob of mobs) ends.push(await probes.read(mob));
        const cows = mobs.map((mob, index) => ({
          name: mob.name,
          ...gateRow({ samples: traces[index]!.samples, pen, foodAge: food.age, floor: floorBox(subject), end: ends[index]!, limit: LIMIT }),
          ...standingRow(ends[index]!, pen, mob.width ?? 0.9),
        }));
        const first = cows[0]!;
        const botFromPlane = ends[0]!.bot.z - (pen.gate.z + 0.5);
        return {
          arm: spec.name, gate: spec.gate, ...first, cows, botFromPlane, inside: cows.filter(({ side }) => side === "inside").length, inGateCell: cows.filter(({ side }) => side === "gate").length,
          outside: cows.filter(({ side }) => side === "outside").length, serverTicks: [food.reading.tick, ends[0]!.tick], lookOnly: traces.map((trace) => trace.lookOnly()),
          problems: spec.asserted ? first.problems : [],
        };
      } finally { traces.forEach((trace) => trace.stop()); }
    });
  });
}

/** Arm D: the cow follows the bot at its stand-off outside the gate, the bot walks in along z, waits, puts the food away, walks out and shuts the gate with a use. */
export async function shutTrial(rig: Rig) {
  const { subject, probes } = rig;
  const pen = penOf(subject);
  return withBlocks(subject, penEdits(subject, "open"), async () => {
    assert.equal(await subject.blockIs(pen.gate, "oak_fence_gate", { open: true }), true, "the gate is not open on the server");
    await stand(subject, D_BOT_START);
    return withMob(subject, { name: D_COW.name, at: D_COW.at, baby: false }, async (mob) => {
      const trace = traceMob(subject, mob);
      const atStandOff = () => gap({ age: 0, mob: mob.position, bot: subject.bot.entity.position }) <= STAND_OFF + STAND_OFF_BAND;
      try {
        const food = await intervene(subject, probes, mob, "wheat");
        const cameToStandOff = await waitFor(subject, atStandOff, D_COME, "D: cow at its stand-off outside the gate");
        const walkedIn = await walkAlong(subject, FAR_CELL, "z", D_WALK);
        const nearInPen = await waitFor(subject, atStandOff, D_NEAR, "D: cow at its stand-off in the pen");
        const atFar = await probes.read(mob);
        await holdInHand(subject, "dirt");
        await afterServerTicks(subject, D_AFTER_FOOD, "D: cow after the food");
        const afterFood = await probes.read(mob);
        const walkedOut = await walkAlong(subject, D_BOT_OUT, "z", D_WALK);
        const gateBlock = subject.bot.blockAt(pen.gate);
        assert.ok(gateBlock, "the gate block is not in the client's world");
        const used = await settleWithin(subject, subject.bot.activateBlock(gateBlock), ANSWER_WALL_MS);
        await afterServerTicks(subject, D_SHUT, "D: gate after the use");
        const gateShut = await subject.blockIs(pen.gate, "oak_fence_gate", { open: false });
        const end = await probes.read(mob);
        const width = mob.width ?? 0.9;
        const endRow = standingRow(end, pen, width);
        return {
          arm: "D", outcome: !gateShut ? "gate open" : endRow.side === "outside" ? "cow outside" : "kept", cameToStandOff, walkedIn, nearInPen, walkedOut, gateShut, useError: used?.error?.message ?? (used === null ? "the use was not answered" : undefined),
          cowsInside: endRow.side === "outside" ? 0 : 1, cowsOutside: endRow.side === "outside" ? 1 : 0, ...endRow,
          atFar: { centre: { x: atFar.mob.x, z: atFar.mob.z }, ...standingRow(atFar, pen, width) },
          afterFood: { gapFromBot: distance(afterFood.bot, afterFood.mob), side: sideOfGate(afterFood.mob, pen) },
          endCentre: { x: end.mob.x, z: end.mob.z }, bodyWidth: width, ticks: end.tick - food.reading.tick, serverTicks: [food.reading.tick, afterFood.tick, end.tick],
          lookOnly: trace.lookOnly(), problems: [] as string[],
        };
      } finally { trace.stop(); }
    });
  });
}

/** A one-cell walk along x between two trials. */
async function stepAside(subject: ContractSubject, target: LocalPoint): Promise<void> {
  await walkAlong(subject, target, "x", STEP_TICKS);
}

/** The arms' counts: the trials of each arm (a one-cell step is no trial), how many threw, and how many ended each way (a gate arm: entered, missed, invalid; D: kept, cow outside, gate open). */
export function countArms(results: Record<string, unknown>) {
  const counts: Record<string, { n: number; threw: number; outcomes: Record<string, number> }> = {};
  for (const [name, result] of Object.entries(results)) {
    if (name.startsWith("step ")) continue;
    const arm = name.split("#")[0]!;
    const row = result as { outcome?: string; threw?: string };
    const entry = counts[arm] ?? (counts[arm] = { n: 0, threw: 0, outcomes: {} });
    entry.n += 1;
    if (row.threw !== undefined) entry.threw += 1;
    else if (row.outcome !== undefined) entry.outcomes[row.outcome] = (entry.outcomes[row.outcome] ?? 0) + 1;
  }
  return counts;
}

/** The whole assay on a subject whose server readings come from `probes`. */
export async function runGateArms(subject: ContractSubject, probes: Probes): Promise<string> {
  const rig = { subject, probes };
  const startedMs = subject.now();
  const startedTick = await serverTick(subject);
  const seen: Record<string, number> = {};
  const matrix = schedule().flatMap(({ arm, stepAside: aside }) => {
    seen[arm] = (seen[arm] ?? 0) + 1;
    const name = `${arm}#${seen[arm]}`;
    const run = () => arm === "D" ? shutTrial(rig) : armTrial(rig, ARMS[arm]);
    return [
      ...(aside === null ? [] : [{ name: `step before ${name}`, run: async () => { await stepAside(subject, aside); return { problems: [] as string[] }; } }]),
      { name, run },
    ];
  });
  const { results, failures } = await runMatrix(matrix);
  const endedTick = await serverTick(subject);
  const wallSeconds = (subject.now() - startedMs) / 1000;
  const report = JSON.stringify({
    serverSpeed: { ticks: endedTick - startedTick, wallSeconds, ticksPerSecond: (endedTick - startedTick) / wallSeconds },
    resolution: `client ages come one packet per 20 ticks: every window is {min,max} of that (${AGE_STALE} each way); server ticks are exact to the reading (about 2)`,
    arms: countArms(results), results, failures,
  });
  assert.deepEqual(failures, [], report);
  return report;
}

export const animalGateArms: ContractCheck = {
  name: "animal-gate-arms",
  withoutRuntime: true,
  fakePhysics: true,
  fakeTickRates: [20, 10],
  fixture: { cells: {}, carried: { dirt: 1, wheat: 1, wheat_seeds: 1 }, position: [0.5, FLOOR, 0.5] },
  run: (subject) => runGateArms(subject, subject.chunkPackets === "server" ? serverProbes(subject) : fakeProbes(subject)),
};
