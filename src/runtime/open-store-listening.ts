// Opens a runtime's bot store with the listeners for what the server says only once already attached.
import type { Bot } from "mineflayer";
import { HeldPosts, SqlBotData, type SqlBotDataOptions } from "../bot-data/index.js";
import { watchVehicle } from "../actions/navigate/vehicle-sync.js";
import type { ActionRunner } from "../session/action-runner.js";
import { ChatCommandRing } from "./chat-commands.js";
import { observeEquipmentEvents } from "./equipment-events.js";
import { observePlayerEvents } from "./player-events.js";

export interface ListeningStore {
  readonly botData: SqlBotData;
  /** The command lines kept out of the event log; null without a chat command prefix. */
  readonly chatCommands: ChatCommandRing | null;
  /** A death cancels the foreground action once there is one: no action runs before the runtime is built. */
  cancelOnDeath(cancel: ActionRunner["cancelActive"]): void;
}

/**
 * Opens the bot's store (a persistent one runs on a worker: plan 2026-12-21-bot-data-off-main-thread B9b). The open
 * takes event-loop turns, and the server says some things only once: a chat line, a death and its cause, a broken item,
 * who rides what.
 * Their listeners attach before it, their writes held until the store is open, and are removed before it closes (both
 * are on `resources`, the store first). A store that does not open leaves neither.
 * `onStoreStopped` listens from the open on: a store that stops for good is the host's to end.
 */
export async function openStoreListening(
  bot: Bot,
  options: SqlBotDataOptions,
  chatCommandPrefix: string | null | undefined,
  resources: AsyncDisposableStack,
  onStoreStopped?: (cause: string) => void,
): Promise<ListeningStore> {
  const commands = chatCommandPrefix ? { prefix: chatCommandPrefix, ring: new ChatCommandRing() } : null;
  let cancelForeground: ActionRunner["cancelActive"] | undefined;
  const held = new HeldPosts();
  using beforeStore = new DisposableStack();
  beforeStore.defer(observePlayerEvents(bot, held, (reason) => cancelForeground?.(reason, { kind: "death" }), commands ?? undefined));
  beforeStore.defer(observeEquipmentEvents(bot, held));
  beforeStore.defer(watchVehicle(bot));
  const botData = resources.use(await SqlBotData.open(options));
  if (onStoreStopped) botData.on("stopped", onStoreStopped);
  held.openedAs(botData);
  resources.use(beforeStore.move());
  return { botData, chatCommands: commands?.ring ?? null, cancelOnDeath: (cancel) => { cancelForeground = cancel; } };
}
