/**
 * The shared fixtures of the `breed_animals` tests (moved out of `breed-animals.test.ts` unchanged): the `farm()` bot with its fake clock,
 * the two cows, the walk double and the feed and hearts helpers. Every `farm()` checks, when its test ends, that no listener of the call is
 * left on the bot, its client or its inventory and that no timer is pending (test-writing T6).
 */
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import { carriedCount } from "../../world/inventory-count.js";
import { observeMobAge } from "../../world/mob-age.js";
import {
  type FakeBotOptions,
  type FakeHarness,
  createFakeBot,
  createFakeClock,
  listenersAddedSince,
} from "../../test-support/fake-bot/index.js";
import { breedAnimals } from "./breed-animals.js";
import { parseBreedAnimalsRequest, type BreedAnimalsResult } from "./contract.js";

export const COW_TYPE = minecraftData("1.21.4").entitiesByName.cow!.id;
export const COW_A = 10;
export const COW_B = 11;
export const COW_C = 12;
export const HOME = new Vec3(0.5, 64, 0.5);
/** Every call is settled within this much fake time: 600 ticks of love at 10 tps is 60 s, with the feeds and the stall bound on top. */
export const SETTLE_MS = 400_000;
export const LOVE_TICKS = 600;
/** Fake-clock milliseconds of one server tick at 20 tps. */
export const TICK_MS_AT_20 = 1_000 / 20;
/** Server ticks the answer to a feed is waited for. */
export const ANSWER_TICKS = 40;
/** Where a walk to the second cow ends: 2 blocks from it. */
export const BESIDE_B = new Vec3(4.5, 64, 2.5);
/** A fake-clock look takes slack past a stall or wall bound. */
export const LOOK_SLACK_MS = 200;

/** A cow `x` blocks from the origin; its type id and kind are what a hunt reads (`hunt-mob.ts` `loadedTargets`). */
export const cowAt = (x: number, extra: Record<string, unknown> = {}) => ({ name: "cow", entityType: COW_TYPE, kind: "Passive mobs", position: new Vec3(x, 64, 0.5), ...extra });

/** Two grown cows, the first within reach of the bot and the second 4 blocks off. */
export const TWO_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(2.5), [COW_B]: cowAt(4.5) };
/** Two cows 6.5 and 8.5 blocks off: both need a walk. */
export const FAR_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(6.5), [COW_B]: cowAt(8.5) };

export interface Farm extends Disposable {
  readonly harness: FakeHarness;
  readonly navigation: NavigationRuntime;
  /** Where each walk ends (a position, or "stuck" for a route that stops), in order; none left: the bot stays. */
  readonly stances: (Vec3 | "stuck")[];
  walks(): number;
  /** The `use_entity` targets the client sent, in order. */
  sent(): number[];
  advance(ticks: number): Promise<void>;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<BreedAnimalsResult & { readonly error: string }>;
}

export interface FarmOptions extends FakeBotOptions {
  readonly tps?: number;
  /** Replace the walk (a route that waits for its abort, or takes game time). */
  readonly navigate?: (farm: Farm, options: Parameters<NavigationRuntime["navigate"]>[0]) => ReturnType<NavigationRuntime["navigate"]>;
}

/** `using f = farm(...)`: the fake clock is installed until the test body ends, then nothing of the calls may be left. */
export function farm(options: FarmOptions = {}): Farm {
  const { tps = 20, navigate, ...botOptions } = options;
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const harness = createFakeBot({
    clock,
    position: HOME,
    carried: { wheat: 4 },
    entities: TWO_COWS,
    temptFoods: { cow: [] },
    server: { ticksPerSecond: tps },
    ...botOptions,
  });
  // The navigation's movement policy keeps one `updateSlot` listener for good: it is made before the baseline.
  createMovements(harness.bot);
  const addedOnBot = listenersAddedSince(harness.bot);
  const addedOnClient = listenersAddedSince(harness.bot._client);
  const addedOnInventory = listenersAddedSince(harness.bot.inventory);
  const stances: (Vec3 | "stuck")[] = [];
  let walks = 0;
  const walk: NavigationRuntime["navigate"] = async (walkOptions) => {
    walks += 1;
    if (navigate !== undefined) return navigate(self, walkOptions);
    const stance = stances.shift();
    if (stance === "stuck") return { status: "stopped", reason: "no path", elapsedMs: 0 };
    if (stance) harness.bot.entity.position.set(stance.x, stance.y, stance.z);
    return { status: "completed", elapsedMs: 0 };
  };
  const navigation = { navigate: walk } as unknown as NavigationRuntime;
  const self: Farm = {
    harness, navigation, stances,
    [Symbol.dispose]: () => {
      try {
        for (const event of ["entitySpawn", "entityUpdate", "entityGone", "physicsTick", "time"]) assert.equal(addedOnBot(event), 0, `${event} listeners left`);
        assert.equal(addedOnClient("entity_status"), 0, "entity_status listeners left");
        assert.equal(addedOnInventory("updateSlot"), 0, "updateSlot listeners left");
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    walks: () => walks,
    sent: () => harness.server.packets.filter(({ name }) => name === "use_entity").map(({ data }) => (data as { target: number }).target),
    advance: (ticks) => clock.advance((ticks * 1_000) / tps),
    run: async (input, signal) => {
      const settled: BreedAnimalsResult = await clock.settle(breedAnimals(harness.bot, navigation, parseBreedAnimalsRequest(harness.bot, input), { signal }), SETTLE_MS);
      return { ...settled, error: "error" in settled ? settled.error : "" };
    },
  };
  return self;
}

export const entityOf = (f: Farm, id: number) => f.harness.bot.entities[id]!;
export const wheatOf = (f: Farm) => carriedCount(f.harness.bot, "wheat");
export const youngCows = (f: Farm) => Object.values(f.harness.bot.entities).filter((entity) => entity.name === "cow" && observeMobAge(f.harness.bot, entity) === "baby");
/** The fake clock's now: the walk and stall bounds are measured on it. */
export const nowMs = (f: Farm) => f.harness.clock.now();

/** The raw `use_entity` of the food held in the hotbar, with no look first: how a test feeds an animal without the action. */
export async function feedByHand(f: Farm, id: number): Promise<void> {
  const { bot } = f.harness;
  const slot = bot.inventory.slots.findIndex((item, index) => index >= bot.inventory.hotbarStart && item?.name === "wheat");
  assert.ok(slot >= 0, "no wheat in the hotbar");
  bot.setQuickBarSlot(slot - bot.inventory.hotbarStart);
  bot._client.write("use_entity", { target: id, mouse: 0, sneaking: false, hand: 0, location: new Vec3(0, 0, 0) });
  await f.advance(2);
}

/** The world ages of the hearts the client was told of (status 18), by entity id: the SERVER's game time, not what `breed_animals` reads (use `heartsAtBotAge` for that). */
export function listenHearts(f: Farm): { readonly ages: Map<number, number>; stop(): void } {
  const ages = new Map<number, number>();
  const onStatus = (data: { entityId: number; entityStatus: number }) => {
    if (data.entityStatus === 18 && !ages.has(data.entityId)) ages.set(data.entityId, f.harness.server.gameTime);
  };
  f.harness.bot._client.on("entity_status", onStatus as never);
  return { ages, stop: () => f.harness.bot._client.off("entity_status", onStatus as never) };
}

/** The hearts the client was told of, each at the bot's world age (`bot.time.age`, what `breed_animals` reads, not the server's tick). */
export function heartsAtBotAge(f: Farm): { readonly ages: Map<number, number>; stop(): void } {
  const ages = new Map<number, number>();
  const onStatus = (data: { entityId: number; entityStatus: number }) => {
    if (data.entityStatus === 18 && !ages.has(data.entityId)) ages.set(data.entityId, f.harness.bot.time.age);
  };
  f.harness.bot._client.on("entity_status", onStatus as never);
  return { ages, stop: () => f.harness.bot._client.off("entity_status", onStatus as never) };
}

/** A route that ends, stopped, when its signal aborts (at once when it already has). */
export function routeEndingWith(signal: AbortSignal | undefined): ReturnType<NavigationRuntime["navigate"]> {
  const stopped = { status: "stopped", reason: "cancelled", elapsedMs: 0 } as const;
  if (signal?.aborted) return Promise.resolve(stopped);
  return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(stopped), { once: true }));
}

/** Wait on the fake clock, one server tick of 20 tps a look, until the world age reaches `age`. */
export async function waitForAge(f: Farm, age: number): Promise<void> {
  while (f.harness.server.gameTime < age) await new Promise<void>((resolve) => setTimeout(resolve, TICK_MS_AT_20));
}

/** A cow's feet, as the result and the notes read a position. */
export const at = (x: number, y = 64, z = 0.5) => ({ x, y, z });
