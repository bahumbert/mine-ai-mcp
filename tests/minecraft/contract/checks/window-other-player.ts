/**
 * What the bot hears of the chest it has open while others act on it (1.21.4): a second player's take comes as `set_slot`
 * with a new state id; an item put in the bot's inventory comes as a `set_slot` of the open window; a click with the id from before is applied all the same and answered by `window_items`; the chest
 * removed with a stack in hand closes the window (`close_window`), then the stack comes back as `set_slot` of the player
 * window. That close is not Mineflayer's: what the bot moved in the window is not in `bot.inventory`, and the server sends
 * it again only for a click with an impossible state id, as `window_items`.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, answerSettled, serverQuiet } from "../server-answer.ts";
import { type ContractSubject, settleWithin } from "../subject.ts";
import { slotsOf, stackOf } from "../window-packets.ts";

/** The chest's cell in the fixture's frame; `subject.world` moves it to the lane. */
const CHEST = [0, -60, 0] as const;
/** Where the second player stands to reach the chest, past it from the bot. */
const OTHER_FEET = [2.5, -60, 0.5] as const;
const PLAYER_WINDOW_ID = 0;
/** The chest's slots: the bread goes to the bot's hand, the cobblestone to the other player, the torches to the bot's inventory. */
const BREAD_SLOT = 0;
const COBBLESTONE_SLOT = 1;
const TORCH_SLOT = 2;
/** A main inventory slot in neither the first nor the last row, so neither the torches nor the stack given back land on it. */
const GIVEN_SLOT = 13;

type Stack = Parameters<typeof stackOf>[0];
/** One window packet as the client read it, its stacks as `stackOf` reads them. */
interface Heard {
  readonly name: "window_items" | "set_slot" | "close_window";
  readonly windowId: number;
  readonly stateId?: number;
  /** `set_slot` only. */
  readonly slot?: number;
  readonly stack?: string | null;
  /** `window_items` only. */
  readonly stacks?: readonly (string | null)[];
  readonly carried?: string | null;
}

/** Record the window packets the client receives, with their state ids and stacks, until `stop()`. */
function hearWindows(subject: ContractSubject): { readonly heard: Heard[]; stop(): void } {
  const { bot } = subject;
  const ItemClass = createRequire(import.meta.url)("prismarine-item")(bot.registry) as { fromNotch(notch: unknown): Stack };
  const read = (notch: unknown) => stackOf(ItemClass.fromNotch(notch));
  const heard: Heard[] = [];
  const onItems = (packet: { windowId: number; stateId: number; items: unknown[]; carriedItem: unknown }) =>
    void heard.push({ name: "window_items", windowId: packet.windowId, stateId: packet.stateId, stacks: packet.items.map(read), carried: read(packet.carriedItem) });
  const onSlot = (packet: { windowId: number; stateId: number; slot: number; item: unknown }) =>
    void heard.push({ name: "set_slot", windowId: packet.windowId, stateId: packet.stateId, slot: packet.slot, stack: read(packet.item) });
  const onClose = (packet: { windowId: number }) => void heard.push({ name: "close_window", windowId: packet.windowId });
  bot._client.on("window_items", onItems);
  bot._client.on("set_slot", onSlot);
  bot._client.on("close_window", onClose);
  return {
    heard,
    stop: () => {
      bot._client.off("window_items", onItems);
      bot._client.off("set_slot", onSlot);
      bot._client.off("close_window", onClose);
    },
  };
}

export const windowOtherPlayer: ContractCheck = {
  name: "window-other-player",
  // Bare bot: our runtime manages windows and would act on these.
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  exclusive: "a second player joins the server and acts, so the scenario drops the template's tick command (`tick: []`)",
  fixture: {
    cells: { "0,-60,0": "chest" },
    carried: {},
    containers: { "0,-60,0": { bread: 8, cobblestone: 16, torch: 3 } },
    position: [-2.5, -60, 0.5],
  },
  async run(subject) {
    const { bot } = subject;
    const chest = subject.world(CHEST);
    const recording = hearWindows(subject);
    const { heard } = recording;
    // A name of the bot's own, so two lanes that run this check do not log in as one player.
    const other = await subject.joinPlayer(`o_${bot.username}`.slice(0, 16));
    try {
      // its take is a click, which the server ignores from a spectator: the mode is set, not assumed
      await other.setGameMode("survival");
      await other.moveTo(subject.world(OTHER_FEET));
      const opened = await settleWithin(subject, bot.openContainer(bot.blockAt(chest)!), ANSWER_WALL_MS);
      assert.ok(opened?.value !== undefined, `the chest opened: ${opened?.error?.message ?? "never"}`);
      const window = opened.value;
      assert.deepEqual(slotsOf(window, [BREAD_SLOT, COBBLESTONE_SLOT, TORCH_SLOT]), { 0: "bread x8", 1: "cobblestone x16", 2: "torch x3" });
      // The torches go to the window's player part, which the close below leaves out of `bot.inventory`.
      await bot.clickWindow(TORCH_SLOT, 0, 1);
      await serverQuiet(subject, "after the shift click of the torches");
      const held = heard.findLast((packet) => packet.windowId === window.id && packet.stateId !== undefined)!.stateId!;

      // (a) another player takes from the chest the bot has open.
      heard.splice(0);
      await other.takeFromContainer(chest, COBBLESTONE_SLOT);
      const taken = () => heard.find((packet) => packet.name === "set_slot" && packet.windowId === window.id && packet.slot === COBBLESTONE_SLOT);
      await answerSettled(subject, () => taken() !== undefined, "the slot the other player took from");
      assert.equal(taken()!.stack, null, "the slot is empty now");
      assert.notEqual(taken()!.stateId, held, "the take came with a new state id");

      // The bot's own inventory changing while the window is open is told as a slot of that window.
      heard.splice(0);
      await other.giveToBot(GIVEN_SLOT, { name: "apple", count: 1 });
      const given = () => heard.find((packet) => packet.name === "set_slot" && packet.stack === "apple x1");
      await answerSettled(subject, () => given() !== undefined, "the item put in the bot's inventory");
      assert.deepEqual([given()!.windowId, given()!.slot], [window.id, window.inventoryStart + GIVEN_SLOT], "as a slot of the open window");

      // (b) a click with the state id from before the take is applied, and answered by the whole window.
      heard.splice(0);
      bot._client.write("window_click", { windowId: window.id, stateId: held, slot: BREAD_SLOT, mouseButton: 0, mode: 0, changedSlots: [], cursorItem: { itemCount: 0 } });
      const resent = () => heard.find((packet) => packet.name === "window_items" && packet.windowId === window.id);
      await answerSettled(subject, () => resent() !== undefined, "the window the stale click brings");
      assert.equal(resent()!.stacks![BREAD_SLOT], null, "the stale click took the bread");
      assert.equal(resent()!.carried, "bread x8", "into the hand");

      // (c) the chest removed with the stack in hand: the close, then the stack back into the player window.
      heard.splice(0);
      await subject.setBlock(chest, "air");
      const givenBack = () => heard.find((packet) => packet.name === "set_slot" && packet.windowId === PLAYER_WINDOW_ID && packet.stack !== null);
      await answerSettled(subject, () => givenBack() !== undefined, "the stack in hand after the chest went");
      const closeAndBack = heard.filter((packet) => packet.name === "close_window" || packet.name === "set_slot").map((packet) => [packet.name, packet.windowId]);
      assert.deepEqual(closeAndBack, [["close_window", window.id], ["set_slot", PLAYER_WINDOW_ID]], "close_window first, then the stack");
      const at = givenBack()!.slot!;
      assert.equal(givenBack()!.stack, "bread x8");
      assert.equal(bot.currentWindow, null);
      assert.equal(stackOf(bot.inventory.slots[at]), "bread x8", "the bot's inventory takes the slot the server sends");
      assert.ok(!bot.inventory.items().some(({ name }) => name === "torch"), "the torches moved in the window are not in bot.inventory: the server does not resend them");

      // (d) a click with an impossible state id is answered by the whole player window.
      heard.splice(0);
      bot._client.write("window_click", { windowId: PLAYER_WINDOW_ID, stateId: -1, slot: -999, mouseButton: 2, mode: 5, changedSlots: [], cursorItem: { itemCount: 0 } });
      const whole = () => heard.find((packet) => packet.name === "window_items" && packet.windowId === PLAYER_WINDOW_ID);
      await answerSettled(subject, () => whole() !== undefined, "the player window the impossible state id brings");
      assert.equal(whole()!.stacks![at], "bread x8", "it holds the stack given back");
      assert.ok(whole()!.stacks!.includes("torch x3"), "and what moved in the closed window");
      assert.ok(bot.inventory.items().some(({ name }) => name === "torch"), "bot.inventory holds them now");
    } finally {
      recording.stop();
      await other.leave();
    }
  },
};
