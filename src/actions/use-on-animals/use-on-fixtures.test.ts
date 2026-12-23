/**
 * The shared fixtures of the `use_on_animals` tests (moved out of `use-on-animals.test.ts` unchanged): the `farm()` bot on the fake
 * clock, the sheep, the cow and the zombie, the shears and the bucket, the wear and break doubles and the walk doubles. The tests of
 * the food put away (`use-on-food.test.ts`) use the same `farm()`.
 */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import {
  type FakeBotOptions,
  type FakeHarness,
  createFakeBot,
  createFakeClock,
  itemOf,
  listenersAddedSince,
} from "../../test-support/fake-bot/index.js";
import { parseUseOnAnimalsRequest, type UseOnAnimalsResult } from "./contract.js";
import { useOnAnimals } from "./use-on-animals.js";

export const SHEEP_A = 10;
export const SHEEP_B = 11;
export const YOUNG_SHEEP = 12;
export const COW = 13;
export const FAR_SHEEP = 14;
export const HOSTILE_ZOMBIE = 15;
/** The bot's feet; an animal 2 blocks off needs no walk, one further needs the navigation double. */
export const HOME = new Vec3(0.5, 64, 0.5);
/** For the tests that walk by the real navigation: the body moves by the engine's physics on flat ground. */
export const ON_GROUND = { simulatePhysics: true, groundY: 63 } as const;
/** Where a walk to the second sheep ends: the pickup of the first one's wool left the bot beside the first sheep. */
export const BESIDE_SHEEP_B = new Vec3(0.5, 64, 1.5);
/** A use waits 40 server ticks (2 s at 20 tps, 4 s at 10 tps) and a pickup a little more: the clock a call may take. */
export const SETTLE_MS = 90_000;
export const WOOL_SHORN = 16;
export const ANSWER_TICKS = 40;

export interface Farm extends Disposable {
  readonly harness: FakeHarness;
  readonly navigation: NavigationRuntime;
  /** Where each walk ends (a position, or "stuck" for a route that stops), in order; no entry: the bot stays. */
  readonly stances: (Vec3 | "stuck")[];
  walks(): number;
  /** The `use_entity` targets the client sent, in order. */
  sent(): number[];
  /** The settled result; `error` is "" when the status carries none. */
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<UseOnAnimalsResult & { readonly error: string }>;
}

export interface FarmOptions extends FakeBotOptions {
  readonly tps?: number;
  /** Replace the walk (a route that waits for its abort). */
  readonly navigate?: NavigationRuntime["navigate"];
}

export const DEFAULT_ENTITIES: NonNullable<FakeBotOptions["entities"]> = {
  [SHEEP_A]: { name: "sheep", position: new Vec3(2.5, 64, 0.5) },
  [SHEEP_B]: { name: "sheep", position: new Vec3(0.5, 64, 2.5) },
  [YOUNG_SHEEP]: { name: "sheep", position: new Vec3(-0.5, 64, 0.5), baby: true },
  [COW]: { name: "cow", position: new Vec3(-1.5, 64, 0.5) },
  [FAR_SHEEP]: { name: "sheep", position: new Vec3(8.5, 64, 0.5) },
  [HOSTILE_ZOMBIE]: { name: "zombie", position: new Vec3(0.5, 64, -3.5) },
};

/** `using f = farm(...)`: the fake clock is installed until the test body ends. */
export function farm(options: FarmOptions = {}): Farm {
  const { tps = 20, navigate, ...botOptions } = options;
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const harness = createFakeBot({
    clock,
    position: HOME,
    carried: { shears: 1, bucket: 3 },
    // The pen: the far sheep and the zombie are named by the tests that need them.
    entities: { [SHEEP_A]: DEFAULT_ENTITIES[SHEEP_A]!, [SHEEP_B]: DEFAULT_ENTITIES[SHEEP_B]!, [YOUNG_SHEEP]: DEFAULT_ENTITIES[YOUNG_SHEEP]!, [COW]: DEFAULT_ENTITIES[COW]! },
    server: { ticksPerSecond: tps },
    ...botOptions,
  });
  const stances: (Vec3 | "stuck")[] = [];
  let walks = 0;
  /**
   * A walk to an animal ends where the test says. A pickup walk (the only one with an arrival handoff) stands on the nearest
   * lying item and runs the handoff, which waits for the server's pickup as navigation's own does.
   */
  const walk: NavigationRuntime["navigate"] = async (options) => {
    if (options.onArrival !== undefined) {
      const lying = Object.values(harness.bot.entities)
        .filter((entity) => entity.name === "item")
        .sort((a, b) => a.position.distanceTo(harness.bot.entity.position) - b.position.distanceTo(harness.bot.entity.position))[0];
      if (lying) harness.bot.entity.position.set(lying.position.x, lying.position.y, lying.position.z);
      // The handoff reads only the signal (`settleItemArrival`).
      await options.onArrival({ signal: options.signal ?? new AbortController().signal } as never);
      return { status: "completed", elapsedMs: 0 };
    }
    walks += 1;
    const stance = stances.shift();
    if (stance === "stuck") return { status: "stopped", reason: "no path", elapsedMs: 0 };
    if (stance) harness.bot.entity.position.set(stance.x, stance.y, stance.z);
    return { status: "completed", elapsedMs: 0 };
  };
  // The runtime's other members are not read by the action.
  const navigation = { navigate: navigate ?? walk } as unknown as NavigationRuntime;
  return {
    harness, navigation, stances,
    [Symbol.dispose]: () => installed[Symbol.dispose](),
    walks: () => walks,
    sent: () => harness.server.packets.filter(({ name }) => name === "use_entity").map(({ data }) => (data as { target: number }).target),
    run: async (input, signal) => {
      const settled = await clock.settle(useOnAnimals(harness.bot, navigation, parseUseOnAnimalsRequest(input), { signal }), SETTLE_MS);
      return { ...settled, error: "error" in settled ? settled.error : "" };
    },
  };
}

export const animalOf = (f: Farm, id: number) => f.harness.bot.entities[id]!;
export const shear = (f: Farm, id: number) => Reflect.set(animalOf(f, id).metadata, f.harness.bot.registry.entitiesByName.sheep!.metadataKeys!.indexOf("wool"), WOOL_SHORN);
export const woolOf = (f: Farm, id: number) => animalOf(f, id).metadata[f.harness.bot.registry.entitiesByName.sheep!.metadataKeys!.indexOf("wool")];
export const total = (result: UseOnAnimalsResult, item: string) => result.gained.find((stack) => stack.item === item)?.count ?? 0;
export const dropsOf = (f: Farm, name: string) => Object.values(f.harness.bot.entities).filter((entity) => entity.name === "item" && entity.getDroppedItem()?.name === name);
export const sticksFill = ({ bot, inventory }: FakeHarness) => {
  for (let slot = bot.inventory.inventoryStart; slot < bot.inventory.inventoryEnd; slot++)
    if (bot.inventory.slots[slot] == null) inventory.updateSlot(slot, itemOf(bot.registry, "stick"));
};

/** After a run settles no listener of the call is left and no timer is pending (T6). */
export function assertNothingLeft(f: Farm, added: { bot: ReturnType<typeof listenersAddedSince>; inventory: ReturnType<typeof listenersAddedSince> }) {
  for (const event of ["entitySpawn", "entityUpdate", "itemDrop", "entityGone", "playerCollect", "entityMoved"])
    assert.equal(added.bot(event), 0, `${event} listeners left`);
  assert.equal(added.inventory("updateSlot"), 0, "updateSlot listeners left");
  assert.equal(f.harness.clock.pendingGlobalTimers(), 0, "timers left");
}

/** Read the idle listeners; navigation's movement policy keeps one `updateSlot` listener a bot for good, so it is made first. */
export function listening(f: Farm) {
  createMovements(f.harness.bot);
  return { bot: listenersAddedSince(f.harness.bot), inventory: listenersAddedSince(f.harness.bot.inventory) };
}

/**
 * The use number `n` and the ones after it wear the shears out: the shears leave the hand and one white wool drops beside the
 * animal. ASSUMPTION (unmeasured): the game drops the wool at the last point of wear; the fake refuses that use
 * (`fake-bot-animal-use.ts`), so this stub stands in until a contract check measures it. Earlier uses are the fake's own.
 */
export function breakOnUse(f: Farm, n: number) {
  const { bot } = f.harness;
  const answered = bot.activateEntity;
  let uses = 0;
  bot.activateEntity = async (entity) => {
    uses += 1;
    if (uses < n) return await answered(entity);
    await bot.lookAt(entity.position.offset(0, 1, 0), false);
    f.harness.inventory.toss(bot.registry.itemsByName.shears!.id, 1);
    f.harness.entities.spawn({ name: "item", position: entity.position.offset(0, 1, 0), item: { name: "white_wool", count: 1 } });
  };
}

/**
 * A walk that works, except the pickup walk (the one with an arrival handoff) which fails with a route error.
 * ASSUMPTION (unmeasured): real navigation reports a failed route as `{ status: "stopped" }`, not a throw; the throw stands in for
 * any non-abort fault of the pickup after the last answered use, and only the generic catch of the action is tested through it.
 */
export const failingPickupWalk: NavigationRuntime["navigate"] = async (options) => {
  if (options.onArrival !== undefined) throw new Error("route failed");
  return { status: "completed", elapsedMs: 0 };
};
