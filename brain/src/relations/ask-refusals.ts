// What a bot's trade asks came to nothing on: who refused which item, and what nobody asked at large said yes to. In memory only.
import { MINUTE_MS } from "./types.ts";

/** A need, and a partner's refusal, are forgotten after this long. */
export const ASK_MEMORY_MS = 10 * MINUTE_MS;

/** Who refused which item, per bot and for a few minutes only. */
export class Refusals {
  private readonly at = new Map<string, number>();
  /** When an ask to that partner for those items was last missed (the talk ended before the bot could ask). */
  private readonly missedAt = new Map<string, number>();

  private key = (partner: string, item: string): string => `${partner.toLowerCase()}\u0000${item}`;

  add(partner: string, items: readonly string[], now: number): void {
    for (const item of items) this.at.set(this.key(partner, item), now);
  }

  /** The bot never got to ask: the first miss is noted, a second within the memory time is a refusal (a partner who always ends the talk first cannot loop the bot). */
  missed(partner: string, items: readonly string[], now: number): void {
    const key = this.key(partner, [...items].sort().join(","));
    if (now - (this.missedAt.get(key) ?? -Infinity) <= ASK_MEMORY_MS) this.add(partner, items, now);
    else this.missedAt.set(key, now);
  }

  /** That partner refused any item lately. */
  refusedAnything(partner: string, now: number): boolean {
    const prefix = this.key(partner, "");
    return [...this.at].some(([key, at]) => key.startsWith(prefix) && now - at <= ASK_MEMORY_MS);
  }

  /** Every item of the ask was refused by that partner lately. */
  isRefused(partner: string, items: readonly string[], now: number): boolean {
    return items.length > 0 && items.every((item) => now - (this.at.get(this.key(partner, item)) ?? -Infinity) <= ASK_MEMORY_MS);
  }
}

/** The items an ask to anyone got no yes for, each for a few minutes. */
export class UnansweredAsks {
  private readonly at = new Map<string, number>();

  add(items: readonly string[], now: number): void {
    for (const item of items) this.at.set(item, now);
  }

  /** The items not asked in vain lately: those left to ask anyone for. */
  unasked(items: readonly string[], now: number): string[] {
    return items.filter((item) => now - (this.at.get(item) ?? -Infinity) > ASK_MEMORY_MS);
  }

  /** Every one of the items was asked in vain lately. */
  has(items: readonly string[], now: number): boolean {
    return this.unasked(items, now).length === 0;
  }
}
