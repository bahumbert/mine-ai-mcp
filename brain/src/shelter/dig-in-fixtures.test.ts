// Helpers shared by the dig-in shelter tests: the dig rig on the fake runtime, canned outcomes and the night's minutes rig.
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import type { CarriedStack } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { navigateOutcomes } from "../../../src/actions/navigate/contract.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { digShelterFlow, type ShelterContext, type ShelterHole, type ShelterTimings } from "./dig-in.ts";

/** Quick clocks for a night in the fake: the landing and the wait slices last milliseconds. */
const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
/** The middle of cell 0 64 0: the bot stands over its hole, so no flow test steps in unless it asks for it. */
export const SURFACE = { x: 0.5, y: 64, z: 0.5 };
/** Where the bot starts when its box rests on the neighbour cell: its centre is over the hole, 0.35 off the cell's middle. */
const OFF_CENTRE = { x: 0.85, y: 64, z: 0.5 };

export interface RigOptions {
  readonly inventory?: readonly CarriedStack[];
  readonly timings?: Partial<ShelterTimings>;
  readonly dayCame?: () => Promise<boolean>;
  readonly start?: { readonly x: number; readonly y: number; readonly z: number };
  /** The bot's box rests on the neighbour: a dig moves its feet down only after a `control` `forward` (scenario `shelter/off-centre-stays-up`). */
  readonly offCentre?: boolean;
  /** The fall is never seen after a dig (a lagging server or client), even after the step-in. */
  readonly neverLands?: boolean;
  readonly needed?: ReadonlySet<string>;
  /** Digging dirt yields its item (shelter/dig-in-and-climb-out uses the dug dirt for its roof). */
  readonly collectDirt?: boolean;
}

/**
 * A fake bot on flat dirt. A dig moves its feet down into the dug cell, to the middle of the cell (the game: the bot
 * falls when the block under it goes; scenario `shelter/dig-in-and-climb-out` shows it), a navigate puts it on the
 * middle of its target. With `offCentre` the fall waits for a `control` `forward` (scenario
 * `shelter/off-centre-stays-up`, 6 of 6 on 2026-11-08: a bot at x 0.85 stays up after the dig; `off-centre-drop-in`,
 * 6 of 6: two forward ticks drop it in), which also brings the bot to the middle of the cell.
 */
export function rig(options: RigOptions = {}) {
  const runtime = new FakeRuntime();
  // view-blocks.ts kindOf: non-block items have no registry block and are omitted.
  runtime.notBlocks = new Set(["wooden_pickaxe"]);
  runtime.snapshot = { ...runtime.snapshot, position: options.start ?? (options.offCentre === true ? OFF_CENTRE : SURFACE), inventory: [...(options.inventory ?? [{ name: "dirt", count: 4 }])] };
  const controller = new AbortController();
  const night = { over: false };
  const moveTo = (x: number, y: number, z: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y, z } }; };
  let pendingFall: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  runtime.succeedEffects.raw_action = (input) => {
    if (input.operation === "dig") {
      const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
      runtime.world.set(`${x},${y},${z}`, "air");
      if (options.collectDirt) runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "dirt", count: 1 }] };
      const here = runtime.snapshot.position;
      // The player box is 0.3 each side, so it fits a 1-wide hole when its centre is within 0.2 of the middle; only the
      // offset 0.35 (no fall) is measured, by the scenarios. The fake also puts the feet at the cell's middle: the game keeps the bot's x and z.
      const falls = options.offCentre !== true || Math.abs(here.x - (x + 0.5)) <= 0.2;
      if (options.neverLands === true) return;
      if (!falls) pendingFall = { x, y, z };
      else if (y < here.y) moveTo(x + 0.5, y, z + 0.5);
    }
    if (input.operation === "place") {
      const offsets: Record<string, readonly [number, number]> = { west: [-1, 0], east: [1, 0], north: [0, -1], south: [0, 1] };
      const [dx, dz] = offsets[String(input.face)] ?? [0, 0];
      runtime.world.set(`${Number(input.x) + dx},${Number(input.y)},${Number(input.z) + dz}`, String(input.block_name));
    }
    if (input.operation === "control" && input.state === "forward" && pendingFall !== null && options.neverLands !== true) {
      moveTo(pendingFall.x + 0.5, pendingFall.y, pendingFall.z + 0.5);
      pendingFall = null;
    }
  };
  runtime.succeedEffects.navigate = (input) => moveTo(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
  const context: ShelterContext = {
    runtime,
    body: new Body(runtime, () => undefined, INSTANT_TYPING),
    signal: controller.signal,
    areas: [],
    dayCame: options.dayCame ?? (async () => night.over),
    ...(options.needed !== undefined && { needed: options.needed }),
    timings: { ...FAST, ...options.timings },
  };
  /** The day comes `ms` after the call. */
  const dayIn = (ms: number) => { setTimeout(() => { night.over = true; }, ms); };
  const calls = (operation: string) => runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === operation).map((call) => call.input);
  const walks = () => runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
  /** Runs `then` when the roof is placed. */
  const onPlace = (then: () => void) => {
    const before = runtime.succeedEffects.raw_action!;
    runtime.succeedEffects.raw_action = (input) => { before(input); if (input.operation === "place") then(); };
  };
  return { runtime, context, controller, moveTo, dayIn, calls, walks, onPlace };
}

export const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";
export const keptShutOf = (result: SkillResult) => "keptShut" in result && result.keptShut === true;
export const sendAgainOf = (result: SkillResult) => "sendAgain" in result && result.sendAgain === true;
export const failed = (error: string, status: ActOutcome["status"] = "failed", code: string | null = status === "refused" ? "ACTION_BUSY" : null): ActOutcome => ({ status, error, code, preempted: false });

/** Intercepts body outcomes to model an unmeasured reflex handing control back. */
export function intercept(r: ReturnType<typeof rig>, hook: (tool: string, input: Readonly<Record<string, unknown>>) => ActOutcome | null) {
  const original = r.context.body.act.bind(r.context.body);
  r.context.body.act = async (tool, input, reason, options) => hook(tool, input) ?? original(tool, input, reason, options);
}

// The runtime refuses unsupported range-zero targets before routing (navigate.ts / target-ground.ts; live T11 A24).
export function refuseMidAir(r: ReturnType<typeof rig>) {
  intercept(r, (tool, input) => {
    if (tool !== "navigate" || input.range !== 0) return null;
    const x = Number(input.x), y = Number(input.y), z = Number(input.z);
    if (r.runtime.world.get(`${x},${y - 1},${z}`) !== "air") return null;
    let ground = y - 1;
    while (r.runtime.world.get(`${x},${ground},${z}`) === "air") ground--;
    return failed(navigateOutcomes.unsupportedTarget({ x, y, z }, 0, ground + 1));
  });
}

export function openColumn(r: ReturnType<typeof rig>, x: number, capped = false) {
  for (const y of [61, 62, 63]) r.runtime.world.set(`${x},${y},0`, "air");
  if (capped) for (const y of [64, 65]) r.runtime.world.set(`${x},${y},0`, "dirt");
  refuseMidAir(r);
}

// The hole stays shut (plan 2027-01-01-p5-nights Task 5a, spec D4). The fake answers `exitThreats` from `exitAnswer`.
export const CREEPER = [{ name: "creeper", distance: 3 }] as const;

/** The result's detail ends with the resume and health words `withResumes` and `withHealthLine` add (unchanged by this task). */
export const RESULT_TAIL = "; resumes: 0; health \\d+ of \\d+$";
export const EXACT_KEPT = new RegExp(`^sheltered in a hole roofed with dirt at 0 61 0 for \\d+ min; I did not open it: creeper 3 blocks from the way out \\(0 64 0\\)\\. To stay: \\{"skill":"dig_shelter","minutes":<1-15>\\}\\. To leave: go_to a spot away from it\\. Or fight it\\.${RESULT_TAIL}`);
export const EXACT_CLIMBED = new RegExp(`^sheltered in a hole roofed with dirt at 0 61 0 for \\d+ min; climbed out${RESULT_TAIL}`);

/** A minutes-by-day shelter on the installed fake clock: a minute is 10 ms of it, and the flow's waits move it. */
export function minutesRig(clock: ReturnType<typeof createFakeClock>, extra: Parameters<typeof rig>[0] = {}) {
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10, waitSliceMs: 1 }, ...extra });
  const told: ShelterHole[] = [];
  const run = (options: { readonly minutes: number }, remembered?: ShelterHole | null) => clock.settle(digShelterFlow({ ...r.context, ...(remembered !== undefined && { remembered }), onHole: (hole) => told.push(hole) }, options), 10_000, 1);
  return { ...r, run, told };
}
