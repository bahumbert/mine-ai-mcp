// Shared fixture of the locate_stronghold tests: the locator's fake bot, the eyes it throws and its window slots.
import { Vec3 } from "vec3";
import { SqlBotData } from "../bot-data/index.js";
import { type FakeClock, type FakeHarness, createFakeBot, itemOf } from "./fake-bot/index.js";

export const makeData = () =>
  SqlBotData.create({ storage: { kind: "temporary" }, identity: { worldId: "test", scope: { kind: "shared" } } });
/** The eyes of ender the tests throw: the ids of the entities the server spawns, the first the one the bot threw. */
export const THROWN_EYE_ID = 42;
export const OTHER_EYE_ID = 99;

/**
 * The locator's harness bot at (0, 70, 0). Its world has no chunk columns (`findLoadedBlockPositions` scans those):
 * `loadedColumns` lists the chunks a test names (none by default). Recovering a spent eye
 * waits on the global timers: a test that reaches it passes a mocked clock and installs it. `ticksPerSecond` is the
 * server's tick rate (20 when omitted).
 */
export function fixture(
  clock?: FakeClock,
  loadedColumns: readonly (readonly [number, number])[] = [],
  carried?: Readonly<Record<string, number>>,
  ticksPerSecond?: number,
) {
  let activations = 0;
  const harness = createFakeBot({
    clock,
    username: "Locator",
    position: new Vec3(0, 70, 0),
    loadedColumns,
    carried,
    ...(ticksPerSecond === undefined ? {} : { server: { ticksPerSecond } }),
    overrides: {
      activateItem: () => {
        activations++;
      },
    },
  });
  const { bot } = harness;
  /** The server spawns an eye (`entitySpawn`, on the bot): by default at the bot's hand, where it throws one. */
  const eye = (id = THROWN_EYE_ID, position = new Vec3(0, 71.5, 0)) => harness.entities.spawn({ id, name: "eye_of_ender", position, uuid: `eye-${id}` });
  return { bot, harness, activations: () => activations, eye };
}

/** Put `stacks` in the window's slots from `first` on, as the server's `set_slot` does. */
export function fillSlots(harness: FakeHarness, first: number, stacks: readonly ({ name: string; count: number } | null)[]) {
  stacks.forEach((stack, index) => {
    if (stack) harness.inventory.updateSlot(first + index, itemOf(harness.bot.registry, stack.name, stack.count));
  });
}
