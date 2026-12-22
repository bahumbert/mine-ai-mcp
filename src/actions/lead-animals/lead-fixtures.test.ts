/**
 * The fixture of the `lead_animals` tests on the shared fake bot (moved from `lead-animals.test.ts` for plan 2026-12-14-animal-farm-capture-a3 task b5a, so the pen
 * tests share it): animals led to a point by the food held in the main hand, in legs with a wait for the followers after each (facts `animal-farm.md` "Tempt and
 * follow": the follower keeps 2.11 blocks, walks 0.087 to 0.151 blocks a server tick, comes from 10 blocks, stops when the food leaves the hand). The fake's tempt
 * answer moves the cows (`fake-bot-tempt.ts`); a walk is a navigation double that moves the bot along a straight line at the body's own pace of 4.317 blocks a
 * second, which is 4.317 / tps blocks a server tick: the client ticks 20 a second whatever the server rate, so at 10 tps the bot walks twice as far in a server tick
 * as at 20. Every `lead()` checks, when its test ends, that no listener of the call is left on the bot or its client and that no timer is pending (test-writing T6).
 */
import assert from "node:assert/strict";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { createMovements, type NavigationRuntime, type PlannedStep } from "../../navigation/index.js";
import { AGE_PACKET_TICKS } from "../../world/world-age.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { ActionContext } from "../action.js";
import { leadAnimals } from "./lead-animals.js";
import { parseLeadAnimalsRequest, type LeadAnimalsRequest, type LeadAnimalsResult } from "./contract.js";
import { FOLLOW_WAIT } from "./lead-constants.js";

export const COW_TYPE = minecraftData("1.21.4").entitiesByName.cow!.id;
export const COW_A = 10;
export const COW_B = 11;
export const COW_C = 12;
export const HOME = new Vec3(0.5, 64, 0.5);
export const RATES = [20, 10] as const;
/** The body's own walking pace in blocks a second (sprint off); the client ticks 20 a second whatever the server rate. */
export const WALK_SPEED = 4.317;
/** Every call is settled within this much fake time. */
export const SETTLE_MS = 600_000;
/** A fake-clock look takes slack past a stall bound. */
export const LOOK_SLACK_MS = 200;
/**
 * The world age a leg wait ends at, counted from the packet age it started from: a server-paced budget of FOLLOW_WAIT ticks started on a packet's age ends at the first
 * age packet at or past that age + FOLLOW_WAIT + AGE_PACKET_TICKS (`server-paced.ts` `pacedDeadline`: the origin is the packet age, so it is never early).
 */
export const WAIT_END_TICKS = FOLLOW_WAIT + AGE_PACKET_TICKS;

export const cowAt = (x: number, z = 0.5, extra: Record<string, unknown> = {}) => ({ name: "cow", entityType: COW_TYPE, position: new Vec3(x, 64, z), ...extra });
/** Two cows behind the bot at the stand-off's distance, as a lead starts after the food is shown. */
export const TWO_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(-1.5, 2.5) };

/** A walk the double made: where it went, and what the fake held at its start. */
export interface Leg {
  readonly target: Vec3;
  readonly startAge: number;
  readonly startedBeside: readonly number[];
  /** The followers the call counted when the leg started. */
  readonly followedAtStart: number | null;
  /** The item in the main hand when the leg started. */
  readonly heldAtStart: string | null;
  readonly movements: { readonly allowSprinting: boolean; readonly allowDigging: boolean };
}

/** A cell of a scripted route. */
export interface RouteCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** The planned steps a route of cells makes (as the admission reads them: `from` and `to` of each). */
export const stepsThrough = (cells: readonly RouteCell[]): PlannedStep[] => cells.slice(1).map((to, index) => ({ from: cells[index]!, to }) as unknown as PlannedStep);

/** The cells of a polyline of corner cells, one block apart (a leg of the route is a cell a step ends on: the planner's steps are about a block long). */
export function cellsAlong(corners: readonly RouteCell[]): RouteCell[] {
  const cells: RouteCell[] = [corners[0]!];
  for (const corner of corners.slice(1)) {
    const from = cells[cells.length - 1]!;
    const count = Math.max(Math.abs(corner.x - from.x), Math.abs(corner.y - from.y), Math.abs(corner.z - from.z));
    for (let i = 1; i <= count; i += 1) cells.push({ x: Math.round(from.x + ((corner.x - from.x) * i) / count), y: Math.round(from.y + ((corner.y - from.y) * i) / count), z: Math.round(from.z + ((corner.z - from.z) * i) / count) });
  }
  return cells;
}

/** The route the navigation double plans from a cell to a cell: by default the straight line, in steps of a block. */
export type PlanRoute = (from: RouteCell, to: RouteCell) => PlannedStep[];

export interface Lead extends Disposable {
  readonly harness: FakeHarness;
  readonly navigation: NavigationRuntime;
  readonly legs: Leg[];
  /**
   * The route the double plans. A stopgap that waits for the Mine Labs scenes of plan 2026-12-20-ranching-r1-fixes-a2 (task B0: the real planner's route): the
   * double answers only a straight line by itself, so a test that needs a route round an obstacle scripts it here.
   */
  readonly planner: { route: PlanRoute };
  /** Replace the walk of the nth leg (from 0): a route that stops, or one that takes no time. */
  readonly routes: Map<number, (options: Parameters<NavigationRuntime["navigate"]>[0]) => ReturnType<NavigationRuntime["navigate"]>>;
  /** The double's own walk, for a scripted route that goes on after its own step. */
  walkOn(options: Parameters<NavigationRuntime["navigate"]>[0]): ReturnType<NavigationRuntime["navigate"]>;
  /** The gates of each `keepLeftOpen` call of the navigation double, in order. */
  readonly leftOpen: HandedGate[][];
  /** What the running call last said of itself. */
  progress(): { readonly checkpoint: { readonly phase: string; readonly followed: number; readonly lost: number } } | null;
  advance(ticks: number): Promise<void>;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<LeadAnimalsResult & { readonly error: string }>;
  /** A call of another body on the same bot, navigation and clock (the pen's lead, whose input `parse` still refuses): the request is already parsed. */
  runWith(body: LeadCall, request: LeadAnimalsRequest, signal?: AbortSignal): Promise<LeadAnimalsResult & { readonly error: string }>;
}

/**
 * How a navigation to `target` (a cell centre) ends before any walk, or null when the body walks: a goal the body already satisfies arrives with no plan (`nearGoal`: the cell within its
 * range of 1; no route is read, no admission asked: `navigation-run.ts:430`, `#resolveArrival`); a solid cell has no path; otherwise the caller's route admission reads the planned steps
 * before the body moves, and a refusal ends the run with its words (`navigation-run.ts` `#executePlan`).
 * The solid cell: run 2's legs that ended in rock were `[LEAD_UNREACHABLE]` (Tom, plan 2026-12-20-ranching-r1-fixes-a2 cause C3: the closest node a dead end; the Mine Labs scene
 * `lead-into-pen-rise`: 15 of 15 at both rates on the code before task B1). **(unverified)** where a neighbour of the cell within the goal's range stands: the real goal would reach it, so a
 * unit row that needs this rule proves where the legs end, and the scene is the proof against the real planner.
 */
function routeEnd(harness: FakeHarness, planner: PlanRoute, walkOptions: Parameters<NavigationRuntime["navigate"]>[0], target: Vec3): Awaited<ReturnType<NavigationRuntime["navigate"]>> | null {
  const { x, y, z } = harness.bot.entity.position;
  const feet = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  const cell = { x: Math.floor(target.x), y: target.y, z: Math.floor(target.z) };
  if (Math.hypot(feet.x - cell.x, feet.y - cell.y, feet.z - cell.z) <= 1) return { status: "completed", elapsedMs: 0 };
  if (harness.bot.blockAt(new Vec3(cell.x, cell.y, cell.z))?.boundingBox === "block") return { status: "stopped", reason: "no path", elapsedMs: 0 };
  const refusal = walkOptions.routeAdmission?.()?.check({ start: feet, steps: planner(feet, cell) }, undefined as never) ?? null;
  return refusal === null ? null : { status: "stopped", reason: `route_refused: ${refusal}`, routeRefused: true, elapsedMs: 0 };
}

/** A lead call: `leadAnimals`, or the pen's lead of `lead-pen.ts`. */
export type LeadCall = (bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext) => Promise<LeadAnimalsResult>;

export interface LeadOptions extends FakeBotOptions {
  readonly tps?: number;
  /** Every walk completes at once and the bot stays where it is: a route that ends without bringing the bot nearer. */
  readonly still?: boolean;
  /**
   * The call uses a block (a gate): the fake then installs Mineflayer's inventory plugin at the first use (`fake-bot-windows.ts` `installWindowPlugins`), and that plugin keeps
   * its own `entity_status` listener for the bot's life. Exactly that one is left, never one of the call's.
   */
  readonly blockUses?: boolean;
  /** What the navigation double's `keepLeftOpen` answers for the gates it is handed (default: all of them kept). */
  readonly leftOpen?: (gates: readonly HandedGate[]) => number;
}

/** A gate as a call hands it to the navigator. */
export type HandedGate = Parameters<NavigationRuntime["keepLeftOpen"]>[0][number];

/** `using f = lead(...)`: the fake clock is installed until the test body ends, then nothing of the call may be left. */
export function lead(options: LeadOptions = {}): Lead {
  const { tps = 20, still = false, blockUses = false, leftOpen: answerLeftOpen, ...botOptions } = options;
  const leftOpen: HandedGate[][] = [];
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const harness = createFakeBot({ clock, position: HOME, carried: { wheat: 4, dirt: 2 }, entities: TWO_COWS, server: { ticksPerSecond: tps }, ...botOptions });
  createMovements(harness.bot);
  const addedOnBot = listenersAddedSince(harness.bot);
  const addedOnClient = listenersAddedSince(harness.bot._client);
  const legs: Leg[] = [];
  const routes: Lead["routes"] = new Map();
  const cowsGaps = (): number[] =>
    Object.values(harness.bot.entities).filter((entity) => entity.name === "cow").map((cow) => Math.hypot(cow.position.x - harness.bot.entity.position.x, cow.position.z - harness.bot.entity.position.z));
  const tickMs = 1_000 / tps;
  let progress: () => { readonly checkpoint: { readonly phase: string; readonly followed: number; readonly lost: number } } | null = () => null;
  /** The cell centre a leg's near goal of range 1 asks for, read from the goal's own revision (`near:x,y,z:1`). */
  const targetOf = (goal: Parameters<NavigationRuntime["navigate"]>[0]["goal"]): Vec3 => {
    const revision = (goal.resolve(undefined as never) as { revision: string }).revision;
    const [, x, y, z] = /^near:(-?\d+),(-?\d+),(-?\d+):1$/u.exec(revision) ?? [];
    assert.ok(x !== undefined, `a near goal of range 1, not ${revision}`);
    return new Vec3(Number(x) + 0.5, Number(y), Number(z) + 0.5);
  };
  const planner = { route: ((from, to) => stepsThrough(cellsAlong([from, to]))) as PlanRoute };
  const walkOn: NavigationRuntime["navigate"] = async (walkOptions) => {
    walkOptions.signal?.throwIfAborted();
    const target = targetOf(walkOptions.goal);
    const ended = routeEnd(harness, planner.route, walkOptions, target);
    if (ended !== null) return ended;
    const policy = walkOptions.movements as unknown as Leg["movements"];
    legs.push({ target, startAge: harness.server.gameTime, startedBeside: cowsGaps(), followedAtStart: progress()?.checkpoint.followed ?? null, heldAtStart: harness.bot.heldItem?.name ?? null, movements: { allowSprinting: policy.allowSprinting, allowDigging: policy.allowDigging } });
    const scripted = routes.get(legs.length - 1);
    if (scripted !== undefined) return scripted(walkOptions);
    if (still) return { status: "completed", elapsedMs: 0 };
    return await walkTo(walkOptions, target);
  };
  const walkTo = async (walkOptions: Parameters<NavigationRuntime["navigate"]>[0], target: Vec3): ReturnType<NavigationRuntime["navigate"]> => {
    const { bot } = harness;
    const step = WALK_SPEED / tps;
    while (bot.entity.position.distanceTo(target) > 1e-9) {
      walkOptions.signal?.throwIfAborted();
      const left = target.minus(bot.entity.position);
      const length = Math.min(step, left.norm());
      bot.entity.position.add(left.scaled(length / left.norm()));
      await new Promise<void>((resolve) => setTimeout(resolve, tickMs));
    }
    return { status: "completed", elapsedMs: 0 };
  };
  // As the navigator keeps them: a gate that reads open, and one whose open use has no answer yet.
  const kept = ({ unanswered, ...gate }: HandedGate): boolean => unanswered === "opening" || harness.bot.blockAt(new Vec3(gate.x, gate.y, gate.z))?.getProperties().open === true;
  const keepLeftOpen = (gates: readonly HandedGate[]): number => {
    leftOpen.push([...gates]);
    return answerLeftOpen?.(gates) ?? gates.filter(kept).length;
  };
  // No gate use waits for an answer here; a test with the real navigator puts its own two in place (`lead-pen-gate-use.test.ts`).
  const navigation = { navigate: walkOn, keepLeftOpen, awaitsUse: () => false, settle: () => undefined } as unknown as NavigationRuntime;
  const self: Lead = {
    harness, navigation, legs, routes, planner, leftOpen,
    walkOn: (walkOptions) => walkTo(walkOptions, targetOf(walkOptions.goal)),
    progress: () => progress(),
    [Symbol.dispose]: () => {
      try {
        for (const event of ["entitySpawn", "entityUpdate", "entityGone", "physicsTick", "time"]) assert.equal(addedOnBot(event), 0, `${event} listeners left`);
        assert.equal(addedOnClient("entity_status"), blockUses ? 1 : 0, "entity_status listeners left");
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    advance: (ticks) => clock.advance((ticks * 1_000) / tps),
    run: async (input, signal) => await self.runWith(leadAnimals, parseLeadAnimalsRequest(harness.bot, input), signal),
    runWith: async (body, request, signal) => {
      const context = { signal, observeProgress: (read: unknown) => { progress = read as typeof progress; } };
      const settled: LeadAnimalsResult = await clock.settle(body(harness.bot, navigation, request, context as never), SETTLE_MS);
      return { ...settled, error: "error" in settled ? settled.error : "" };
    },
  };
  return self;
}

/** The cells of a one-cell fence ring around the 1x1 cell the point is in (so the animal at the point can never leave). */
export function fenceRing(x: number, z: number): NonNullable<FakeBotOptions["cells"]> {
  const cells: Record<string, string> = {};
  const cx = Math.floor(x);
  const cz = Math.floor(z);
  for (let dx = -1; dx <= 1; dx += 1) for (let dz = -1; dz <= 1; dz += 1) if (dx !== 0 || dz !== 0) cells[`${cx + dx},64,${cz + dz}`] = "oak_fence";
  return cells;
}

export const cow = (f: Lead, id: number) => f.harness.bot.entities[id]!;
export const gapOf = (f: Lead, id: number) => Math.hypot(cow(f, id).position.x - f.harness.bot.entity.position.x, cow(f, id).position.z - f.harness.bot.entity.position.z);
export const here = (f: Lead) => f.harness.bot.entity.position;
export const TO = { x: 12, y: 64, z: 0 };
