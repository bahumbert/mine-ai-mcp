import type { Bot } from "mineflayer";
import { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { ActionRunner, type ActionRunnerOptions } from "../session/action-runner.js";
import { ReflexDriver, type ReflexDriverOptions } from "../survival/control/driver.js";
import { type FakeBotOptions, type FakeClock, type FakeHarness, createFakeBot } from "./fake-bot/index.js";

/** One bubble of the air bar is this many ticks on the server's meter. */
export const AIR_TICKS_PER_POINT = 15;

/**
 * The server's air meter: the player's `air_supply` metadata, at the index of the version's entity metadata. Written
 * raw: the bot stands in no real water here, so the fake's own air (`harness.breath.setAirSupply`) would be refilled
 * at once and the client would hear it.
 */
export function setAirTicks(bot: Bot, ticks: number): void {
  const index = bot.registry.entitiesByName.player?.metadataKeys?.indexOf("air_supply") ?? -1;
  if (index < 0) throw new Error("no air_supply metadata for a player");
  Reflect.set(bot.entity.metadata, index, ticks);
}

/** The air bar at `points` of 20. */
export const setAir = (bot: Bot, points: number) => setAirTicks(bot, points * AIR_TICKS_PER_POINT);

export interface WaterFixtureOptions {
  /** The harness's clock, which the test drives and the driver and the runner read (their own `now` and `clock` options win); a new manual clock otherwise. */
  readonly clock?: FakeClock;
  /** The fake server the bot is on (20 ticks a second by default; `{ ticksPerSecond: 10 }` for a server behind). */
  readonly server?: FakeBotOptions["server"];
  /** The body moves by Mineflayer's own physics engine each client tick; without it a test sets the position itself. */
  readonly simulatePhysics?: boolean;
}

/** The shared fake's bot standing at (0, 64, 0), its controls recorded. */
function harnessBot(setControlState: Bot["setControlState"], { clock, server, simulatePhysics }: WaterFixtureOptions) {
  const harness: FakeHarness = createFakeBot({ position: new Vec3(0, 64, 0), clock, server, simulatePhysics });
  // Recorded, then the fake's own setter (`physics.js`: the control, and sprint or sneak sent on a change).
  const own = harness.bot.setControlState.bind(harness.bot);
  harness.bot.setControlState = (control, state) => {
    setControlState(control, state);
    own(control, state);
  };
  const entity = Object.assign(harness.bot.entity, { yaw: 0, isInWater: false, onGround: true });
  return { bot: harness.bot, entity, harness };
}

/** A bot standing at (0, 64, 0) with a reflex driver, the controls it set in order, and a "moving" flag the test raises. */
export function waterFixture(
  t: TestContext,
  driverOptions: ReflexDriverOptions = {},
  runnerOptions: ActionRunnerOptions = {},
  options: WaterFixtureOptions = {},
) {
  let moving = false;
  const controls: Array<readonly [control: string, state: boolean]> = [];
  const record: Bot["setControlState"] = (control, state) => void controls.push([control, state]);
  const { bot, entity, harness } = harnessBot(record, options);
  const reflex = new ReflexDriver(
    bot,
    new ActionRunner({ ...(options.clock && { clock: options.clock }), ...runnerOptions }),
    { ...(options.clock && { now: options.clock.now }), ...driverOptions },
  );
  t.after(() => reflex[Symbol.asyncDispose]());

  return {
    bot,
    reflex,
    entity,
    controls,
    harness,
    isMoving: () => moving,
    setMoving: (value: boolean) => {
      moving = value;
    },
  };
}
