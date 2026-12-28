/**
 * What the bot hears while a chest window is open (1.21.4), which a deposit's count stands on (`variant-transfer.ts`):
 * a floor pick-up that fits comes as `collect` and a `set_slot` of that window; one that fits in part (a full bag) as the
 * `set_slot` alone; neither resends the window. A click with the window's current state id that claims the wrong result is
 * answered by the slot and `set_cursor_item` (the hand), not by the window; only a click with an older id brings
 * `window_items`. A pick-up click that lands after a floor pick-up joined its stack takes the grown stack, and
 * `window_items` alone says so.
 */
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, answerSettled, serverQuiet } from "../server-answer.ts";
import { settleWithin } from "../subject.ts";
import { hearWindows, stackOf } from "../window-packets.ts";
import { FILLER } from "./item-pickup-after-delay.ts";

const CHEST = [0, -60, 0] as const;
const FEET = [-1.5, -60, 0.5] as const;
/** Cobblestone the bag's one stack can still take: the first pick-up (3) fits, the second (8) only in part. */
const ROOM = 5;
const CHEST_SLOT = 0;
/** An empty slot of the chest. */
const SPARE_CHEST_SLOT = 1;

export const windowPickupAnswers: ContractCheck = {
  name: "window-pickup-answers",
  // Bare bot: our runtime manages windows and would walk to items lying near it.
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fixture: {
    cells: { "0,-60,0": "chest" },
    containers: { "0,-60,0": { cobblestone: 16 } },
    carried: { cobblestone: 64 - ROOM, ...Object.fromEntries(FILLER.map((name) => [name, 1])) },
    position: [-1.5, -60, 0.5],
  },
  async run(subject) {
    const { bot } = subject;
    const recording = hearWindows(bot);
    const { heard } = recording;
    let collects = 0;
    const onCollect = () => void (collects += 1);
    bot.on("playerCollect", onCollect);
    try {
      const opened = await settleWithin(subject, bot.openContainer(bot.blockAt(subject.world(CHEST))!), ANSWER_WALL_MS);
      assert.ok(opened?.value !== undefined, `the chest opened: ${opened?.error?.message ?? "never"}`);
      const window = opened.value;
      const held = window.slots.findIndex((item, slot) => slot >= window.inventoryStart && item?.name === "cobblestone");
      assert.equal(stackOf(window.slots[held]), `cobblestone x${64 - ROOM}`);
      const feet = subject.world(FEET);

      // A pick-up that fits, then one that fits in part, the window open.
      for (const [count, collected, stack] of [[3, 1, "cobblestone x62"], [8, 0, "cobblestone x64"]] as const) {
        heard.splice(0);
        collects = 0;
        await subject.summonItem({ name: "cobblestone", count }, feet.offset(0, 0, 1), 0);
        await answerSettled(subject, () => heard.some((packet) => packet.stack === stack), `the slot after a pick-up of ${count}`);
        await serverQuiet(subject, `after the pick-up of ${count}`);
        assert.deepEqual(heard.map(({ name, windowId, slot }) => [name, windowId, slot]), [["set_slot", window.id, held]], `the window packets of a pick-up of ${count}`);
        assert.equal(collects, collected, `playerCollect for a pick-up of ${count}`);
      }

      // A click with the current state id that claims nothing changed: the server corrects the slot and the hand only.
      const current = heard.findLast((packet) => packet.stateId !== undefined)!.stateId!;
      const click = (stateId: number, slot: number = CHEST_SLOT) => bot._client.write("window_click", { windowId: window.id, stateId, slot, mouseButton: 0, mode: 0, changedSlots: [], cursorItem: { itemCount: 0 } });
      heard.splice(0);
      click(current);
      await answerSettled(subject, () => heard.some((packet) => packet.name === "set_cursor_item"), "the hand after a click that claimed wrong");
      await serverQuiet(subject, "after the wrong claim");
      assert.deepEqual(heard.map(({ name, stack }) => [name, stack]), [["set_slot", null], ["set_cursor_item", "cobblestone x16"]], "no window resent");

      // A click with the id from before that answer is stale: the whole window comes back.
      heard.splice(0);
      click(current);
      await answerSettled(subject, () => heard.some((packet) => packet.name === "window_items"), "the window a stale click brings");
      assert.ok(heard.some((packet) => packet.name === "window_items" && packet.windowId === window.id), "of the open window");

      // A pick-up that joins the stack a pick-up click is on its way for: half the stack goes into the chest to make room.
      await serverQuiet(subject, "after the stale click");
      await bot.clickWindow(held, 1, 0);
      await bot.clickWindow(SPARE_CHEST_SLOT, 0, 0);
      // The 6 left lying by the partial pick-up join the half that stayed.
      await answerSettled(subject, () => window.slots[held]?.count === 38, "the slot after what lay there joins it");
      const older = heard.findLast((packet) => packet.stateId !== undefined)!.stateId!;
      heard.splice(0);
      await subject.summonItem({ name: "cobblestone", count: 3 }, feet.offset(0, 0, 1), 0);
      await answerSettled(subject, () => heard.some((packet) => packet.stack === "cobblestone x41"), "the slot after a pick-up joins it");
      heard.splice(0);
      click(older, held);
      await answerSettled(subject, () => heard.some((packet) => packet.name === "window_items"), "the window a stale pick-up click brings");
      await serverQuiet(subject, "after the stale pick-up click");
      const resent = heard.filter((packet) => packet.name === "window_items");
      assert.deepEqual(resent.map(({ windowId, carried, stacks }) => [windowId, carried, stacks![held]]), [[window.id, "cobblestone x41", null]], "the grown stack is in the hand, its slot empty");
      assert.deepEqual(heard.filter((packet) => packet.name === "set_slot" && packet.slot! < window.inventoryStart), [], "no slot of the chest is told");
      window.close();
    } finally {
      bot.off("playerCollect", onCollect);
      recording.stop();
    }
  },
};
