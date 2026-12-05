// The server's answer to a measure batch (`createMeasureReader`, `tests/minecraft/contract/checks/combat-data-measure.ts`).
import type { FakeBot } from "./fake-bot.js";
import type { FakeServer } from "./fake-server.js";

const BATCH_LINE = "/tellraw @s ";

/**
 * Answer each batch's `tellraw` in a server tick: its own prefix, then a stored success and the value of every read, as
 * the format that file documents and the `combat-data-*` contract checks read. `values` gives the integers the commands
 * returned, in the order read, at the tick of the answer. Only reads that succeed are modelled.
 */
export function answerMeasureBatches(bot: FakeBot, server: FakeServer, values: () => readonly number[]): void {
  const chat = bot.chat.bind(bot);
  bot.chat = (command) => {
    if (!command.startsWith(BATCH_LINE)) return chat(command);
    const { text } = JSON.parse(command.slice(BATCH_LINE.length)) as { readonly text: string };
    server.answer(() => {
      bot.emit("messagestr", `${text}${values().map((value) => `1 ${value} `).join("")}`, "chat", {} as never);
    });
  };
}
