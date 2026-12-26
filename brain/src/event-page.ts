// Retaining fight history at startup, while old chat is discarded.
import type { StartReader } from "./agent/start-reads.ts";
import type { BotRuntime } from "./runtime-client.ts";

/**
 * Discard old chat while retaining fight history; either one given up is logged and the start goes on. Two reads, so a
 * retry of the fights never reads the events again: that would discard what a player said in the wait.
 */
export async function readStartupFights(runtime: BotRuntime, username: string, log: (line: string) => void, reads: StartReader): Promise<void> {
  await reads("old chat", () => runtime.readEvents()).catch((error) => log(`could not discard the old chat: ${String(error)}; plays on`));
  await reads("fight history", () => runtime.loadFights(username)).catch((error) => log(`fight history unreadable: ${String(error)}; keeping streamed fights`));
}
