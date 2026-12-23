// Keeps the writes posted before a bot store is open, and posts them in order once it is.
import type { BotDataOperation } from "./bot-data-operations.js";
import type { SqlBotData } from "./sql-bot-data.js";

/** What a writer that waits for nothing needs of a store. */
export type BotDataPoster = Pick<SqlBotData, "post">;

/**
 * The writes posted before the store is open: kept in order and posted once it is. The listeners for what the server
 * says only once (a death, a chat line) attach before the open, which takes event-loop turns.
 */
export class HeldPosts implements BotDataPoster {
  #store: BotDataPoster | null = null;
  readonly #held: ((store: BotDataPoster) => void)[] = [];

  post<A, R>(operation: BotDataOperation<A, R>, args: A): void {
    if (this.#store === null) this.#held.push((store) => store.post(operation, args));
    else this.#store.post(operation, args);
  }

  /** The store is open: posts what was held, and every later post goes straight to it. */
  openedAs(store: BotDataPoster): void {
    this.#store = store;
    for (const send of this.#held.splice(0)) send(store);
  }
}
