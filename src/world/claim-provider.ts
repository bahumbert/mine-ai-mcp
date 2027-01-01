// Which bot's runtime remembers which sign claims, for code that only has the bot (collect_block's keep-off, the chest judge).
import type { Bot } from "mineflayer";
import type { SignMemory } from "../bot-data/sign-claims.js";

/** What keep-off and the chest judge read: the claims (`all`: own ones marked), others' ones, and the memory's load. */
export type SignClaimsReader = Pick<SignMemory, "all" | "others" | "at" | "settled">;

const providers = new WeakMap<Bot, () => SignClaimsReader | null>();
const scanners = new WeakMap<Bot, () => void>();

export function setSignClaimsProvider(bot: Bot, provider: () => SignClaimsReader | null): void {
  providers.set(bot, provider);
}

/** The bot's sign claims as they stand now; null for a bot whose runtime set no provider (tests, embedded tools). */
export function readSignClaims(bot: Bot): SignClaimsReader | null {
  return providers.get(bot)?.() ?? null;
}

/** The sign watch's scan of the bot's surroundings, set by the runtime's `attachSignAndZoneWatches` and cleared (null) on its dispose. */
export function setSignScanner(bot: Bot, scan: (() => void) | null): void {
  if (scan === null) scanners.delete(bot);
  else scanners.set(bot, scan);
}

/**
 * Scan the signs around the bot now, then wait until its claim memory holds the rows of that scan, so a judge reads
 * every sign it can see (spec D2). No scanner: resolves at once. A throwing scan is logged, and the claims held judge.
 */
export async function scanSigns(bot: Bot, log: (line: string) => void = (line) => console.warn(line)): Promise<void> {
  const scan = scanners.get(bot);
  if (scan === undefined) return;
  try {
    scan();
  } catch (error) {
    log(`[sign-scan] scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await readSignClaims(bot)?.settled();
}
