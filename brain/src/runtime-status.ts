// The `view_status` slice the brain reasons about (BotSnapshot) and the parse that makes it from one reply.
import type { CarriedStack } from "./carried-stack.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { Danger } from "./danger-places.ts";
import type { LastDeath } from "./last-death.ts";
import type { SightingPlace } from "#src/world/sighting-words.js";
import type { NearbyPlayer, Position } from "./runtime-client.ts";
import { viewStatusSchema } from "./status-schema.ts";
import { snapshotOf, type BotPolicy, type CarriedFood, type NearbyMob, type RawFoodRule, type ToolUpgradeSnapshot } from "./status-snapshot.ts";

/** The slice of `view_status` the brain reasons about. */
export interface BotSnapshot extends ToolUpgradeSnapshot {
  readonly position: Position;
  /** This bot's deaths and hurts (danger-places.ts); set by the runtime, not by parseStatus. */
  readonly dangers?: readonly Danger[];
  /** The dimension she is in, as `view_status` names it (`overworld` or `minecraft:overworld`, `the_nether`...). */
  readonly dimension: string;
  readonly health: number;
  readonly food: number;
  readonly saturation?: number;
  readonly armourPoints?: number | null;
  readonly armourToughness?: number | null;
  readonly burn?: { readonly ticks: number; readonly hp: number } | null;
  readonly armour?: {
    readonly worn: readonly { readonly slot: string; readonly item: string | null }[];
    readonly carried: readonly { readonly item: string; readonly count: number; readonly slot?: string }[];
  };
  /** With no armour worn: the first armour piece an empty slot could make and what it lacks; unset when none, or from an older runtime. */
  readonly armourNext?: readonly { readonly slot: "head" | "torso" | "legs" | "feet"; readonly item: string; readonly table: boolean; readonly missing: readonly { readonly item: string; readonly count: number }[]; readonly smelt?: readonly { readonly item: string; readonly count: number }[] }[];
  readonly gearBetter?: readonly { readonly slot: "hand" | "off-hand" | "head" | "torso" | "legs" | "feet"; readonly item: string; readonly sourceSlot: number | null }[];
  /** Carried or worn gear the bot has no use for one more of (a better piece of its family is held, or two as good); unset from an older runtime. */
  readonly gearOutclassed?: readonly string[];
  /** The same kinds as `gearOutclassed`, each with whether a better piece is held and how many pieces are as good (itself counted); unset from an older runtime. */
  readonly gearOutclassedHeld?: readonly { readonly item: string; readonly betterHeld: boolean; readonly asGood: number }[];
  readonly gearCraftable?: readonly { readonly slot: "hand" | "off-hand" | "head" | "torso" | "legs" | "feet"; readonly item: string; readonly table: boolean }[];
  readonly light?: { readonly sky: number | null; readonly block: number | null; readonly openSkyAbove: number | null };
  readonly combat?: { readonly melee: string | null; readonly bow: string | null; readonly arrows: number; readonly shield: string | null; readonly exposure?: number; readonly rangedItems?: { readonly bow: string | null; readonly arrow: string | null } };
  readonly respawn?: { readonly kind: "bed" | "world_spawn" | "last_wake"; readonly position: Position; readonly distance: number | null } | null;
  readonly bedItem?: string | null;
  /** First registry chest craftable without consuming a chest; unset from an older runtime. */
  readonly chestItem?: string | null;
  /** The server difficulty (`peaceful`...); `unknown` or unset when the runtime did not say. */
  readonly difficulty?: string;
  readonly inventory: readonly CarriedStack[];
  /** The item names in the bot's hands (the held stack and the off-hand); unset in a snapshot no `view_status` reply made. */
  readonly held?: readonly string[];
  /** The off-hand stack, among `inventory` too (a deposit never takes it); null when empty, unset like `held`. */
  readonly offHand?: { readonly name: string; readonly count: number } | null;
  /** Carried foods, most filling first; empty when it carries none. */
  readonly foods: readonly CarriedFood[];
  /** The raw-food rule in force; unset from an older runtime. */
  readonly rawFood?: RawFoodRule;
  /** Loaded dropped items, nearest first (the runtime lists sixteen at most); unset from an older runtime. */
  readonly droppedItems?: readonly { readonly name: string; readonly count: number; readonly distance: number }[];
  /** Loaded mob species, nearest first. */
  readonly mobs: readonly NearbyMob[];
  /** Every hostile near her with its place (the combat policy's range): `mobs` keeps only the nearest of a species. */
  readonly hostiles?: readonly { readonly name: string; readonly position: Position }[];
  readonly players: readonly NearbyPlayer[];
  /** The survival policy's revision and the setting the brain manages; null when the runtime did not report it. */
  readonly policy: BotPolicy | null;
  /** The chosen combat stance, brain-enriched (never an MCP field): the brain sets it, MCP never invents its name. */
  readonly combatStance?: CombatStanceView;
  readonly coverExit?: { readonly at: Position; readonly plannedAt: string; readonly reached: boolean } | null;
  /** The kept places of each animal species seen while no quarry is loaded (`view_status` `situation.sightings`); unset from an older runtime. */
  readonly sightings?: readonly { readonly species: string; readonly places: readonly SightingPlace[] }[];
  /** The overworld's day or night (null elsewhere) and minutes until it changes; unset when the runtime did not say. */
  readonly clock?: {
    readonly phase: "day" | "night" | null;
    readonly minutesUntilChange: number | null;
    /** Game time of day in ticks (0-24000); unset when an older runtime does not send it. */
    readonly timeOfDay?: number;
    /** The server's world age in ticks (`bot.time.age`, Mineflayer `lib/plugins/time.js`); unset before a time packet and with an older runtime. */
    readonly worldAge?: number;
    readonly sleeping?: boolean;
    /** True only while the bot's own bed take-back runs; unset otherwise and when an older runtime does not send it. */
    readonly takingBackBed?: boolean;
    /** Players the server needs asleep to end the night (`view_status` `clock.sleepersNeeded`); unset until one is heard, and after a join or leave. */
    readonly sleepersNeeded?: number;
    /** Lengths in minutes of the last nights this connection saw whole, newest first (`clock.lastNightsMinutes`); unset until one is seen. */
    readonly lastNightsMinutes?: readonly number[];
  };
  /** The vehicle she rides (a boat, a minecart...); null when on foot; unset when an older runtime does not send it. */
  readonly vehicle?: { readonly name: string } | null;
  /** Whether she stands on the ground, in water or in lava; unset when the runtime does not report both onGround and inWater. */
  readonly footing?: { readonly onGround: boolean; readonly inWater: boolean; readonly inLava: boolean | null };
  /** Her best carried tool and armour per class, worn or not (`view_status` tools; item null: none). */
  readonly gear?: {
    readonly tools: readonly { readonly class: string; readonly item: string | null }[];
    readonly armour: readonly { readonly class: string; readonly item: string | null }[];
  };
  /** Null: never died; unset: an older runtime sends none. */
  readonly lastDeath?: LastDeath | null;
  readonly recentDeaths?: readonly LastDeath[];
  /** The players she marked to fight (sorted); unset: none. */
  readonly foes?: readonly string[];
  /** What the bot picked up from the ground on this connection, by item; `complete` false: it undercounts. Unset from an older runtime. */
  readonly pickedUp?: { readonly session: string; readonly complete: boolean; readonly items: Readonly<Record<string, number>> };
}

/** The snapshot one `view_status` reply stands for: the runtime's schema first, then the copy into BotSnapshot. */
export function parseStatus(reply: unknown): BotSnapshot {
  return snapshotOf(viewStatusSchema.parse(reply));
}
