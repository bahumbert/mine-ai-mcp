// The place a trade line carries: the speaker's block, added by code, and the places told in a trade, kept only while it lasts (plan 2026-12-24-wild-trade Task 8a).
import { monotonicNow } from "../monotonic-clock.ts";
import type { Position } from "../runtime-client.ts";

/** A place is one only at the end of a line; a copied one may stand before the true one, so all of them are taken off. */
const PLACE = String.raw`\(I am at (-?\d+) (-?\d+) (-?\d+)\)`;
const LAST_PLACE = new RegExp(String.raw`${PLACE}\s*$`, "u");
const PLACES_AT_END = new RegExp(String.raw`(?:\s*${PLACE})+\s*$`, "u");

/** A place whose trade is over is dropped this long after: a counter-offer declines before it posts. */
const GONE_AFTER_TRADE_MS = 5_000;
/** A place no trade, talk or waiting line ever held is dropped this long after it was told. */
const NEVER_LIVE_MS = 90_000;

/** `line` ending with the block `at` is in. */
export function withPlaceSaid(line: string, at: Position): string {
  return `${line} (I am at ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)})`;
}

/** The place a line ends with, else null. */
export function placeSaid(text: string): Position | null {
  const found = LAST_PLACE.exec(text);
  return found === null ? null : { x: Number(found[1]), y: Number(found[2]), z: Number(found[3]) };
}

/** `text` without any place at its end. */
export function withoutPlaceSaid(text: string): string {
  return text.replace(PLACES_AT_END, "");
}

/**
 * A line as it is sent. To a bot (`bot`: one words carry to) the model's own place is taken off, since it can only copy a
 * stale one, and a `trade` line carries the speaker's `at`; a line to anyone else stays as the model wrote it.
 */
export function placedLine(say: string, to: { readonly bot: boolean; readonly trade: boolean }, at: Position): { readonly text: string; readonly place?: Position } {
  if (!to.bot) return { text: say };
  const text = withoutPlaceSaid(say);
  return { text, ...(to.trade && text.trim() !== "" && { place: at }) };
}

/**
 * What holds a place told with a bot now: a trade or an offer open with it (`open`), a line of it to be read or a trade
 * ask carried for it (`asking`), only the talk on with it (`talk`), or nothing.
 */
export type PlaceHold = "open" | "asking" | "talk" | null;

interface Told {
  readonly at: Position;
  readonly since: number;
  wasLive: boolean;
  /** A trade or an offer was open while it was held: a talk that goes on holds it no longer. */
  wasOpen: boolean;
  overSince: number | null;
}

/** Whether `hold` still holds the place; an open trade is noted on it. */
function stillHeld(told: Told, hold: PlaceHold): boolean {
  if (hold === "open") told.wasOpen = true;
  return hold === "open" || hold === "asking" || (hold === "talk" && !told.wasOpen);
}

/** The places told in trades: theirs to me and mine to them, by bot name in any case. In memory only, never saved. */
export class ToldPlaces {
  private readonly theirs = new Map<string, Told>();
  private readonly ours = new Map<string, Told>();

  constructor(private readonly now: () => number = monotonicNow) {}

  /** `name` told me it is `at`. */
  told(name: string, at: Position): void {
    this.keep(this.theirs, name, at);
  }

  /** I told `name` I am `at`. */
  toldByMe(name: string, at: Position): void {
    this.keep(this.ours, name, at);
  }

  /** Where `name` told me it is. */
  of(name: string): Position | null {
    return this.theirs.get(name.toLowerCase())?.at ?? null;
  }

  /** Where I told `name` I am. */
  mine(name: string): Position | null {
    return this.ours.get(name.toLowerCase())?.at ?? null;
  }

  /** Drops the places whose trade is over; `live` says what holds one with that (lower case) name. */
  prune(live: (name: string) => PlaceHold, now: number): void {
    for (const places of [this.theirs, this.ours]) {
      for (const [name, told] of places) {
        if (stillHeld(told, live(name))) {
          told.wasLive = true;
          told.overSince = null;
          continue;
        }
        if (told.wasLive) told.overSince ??= now;
        const gone = told.overSince === null ? now - told.since >= NEVER_LIVE_MS : now - told.overSince >= GONE_AFTER_TRADE_MS;
        if (gone) places.delete(name);
      }
    }
  }

  /** A newer place replaces the older; what held the older one holds it too, and it is told anew for the talk. */
  private keep(places: Map<string, Told>, name: string, at: Position): void {
    const key = name.toLowerCase();
    places.set(key, { at, since: this.now(), wasLive: places.get(key)?.wasLive ?? false, wasOpen: false, overSince: null });
  }
}
