/**
 * The dark price of a walk (plan 2026-12-11-l5-death-trips-a2 Task 2; owner 2026-12-12: "if light is 0 then the path is costlier, like twice ...
 * in the overworld in night all 0 light blocks should be double cost too. That way a lit area/path would be prioritized at night").
 *
 * A search asks `createDarkStepPrice(bot)` once, at its start, for its price: which cells cost one more ordinary sprinted block
 * (`HORIZONTAL_TICKS_PER_BLOCK`, so such a block costs exactly twice) and the scale of the goal estimate. The hour and the dimension are read
 * then, never per cell; a route being walked when dusk comes keeps its plan, and the next search it runs reads the new hour.
 *
 * - Overworld only: elsewhere nothing is priced.
 * - By day a cell is dark when the client holds sky light 0 and block light 0 for it (sky is read first; a lit sky settles the cell).
 * - At night (`dayPhase`, the window sleep and `view_status` use) a cell is dark when its block light is 0, whatever its sky light:
 *   sky light is what the server sends and does not fall at night, so the open ground reads 15 in the dark. Only the block layer is read.
 * - A layer the client holds no data for reads null (`world/light.ts`) and adds nothing; a torch-lit cell costs the normal price at every hour.
 *
 * Cost per cell is a typed-array lookup (owner 2026-12-12, "make the light read cheap"): each 16 x 16 x 16 section is resolved once per search
 * (its two light arrays, or "no light data", or "the fake's: ask `chunkLightAt`") and keeps one answer per cell for the whole search; the last section
 * used is kept, so a walk through one section looks nothing up. Nothing is built per cell. A column that holds no light sections in either layer (the
 * shared fake's, or a real one whose light has not arrived yet, which `lightAt` reads as 0 and 0) is read through `chunkLightAt`. The price only adds to a
 * step, so no cell becomes cheaper than today.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { dayPhase } from "../../world/daylight.js";
import { chunkLightAt } from "../../world/light.js";
import { placedLightAt, placedLightsNear, placedLightsOf, type PlacedLight } from "../../world/placed-lights.js";
import { HORIZONTAL_TICKS_PER_BLOCK } from "../goals/index.js";
import type { DarkStepPrice, DarkStepPriceProvider } from "../step-field.js";

/** The owner's factor 2 (2026-12-12; `vision/decisions.md` "A dark cell costs twice"): a dark step costs one ordinary sprinted block again. */
export const DARK_STEP_TICKS = HORIZONTAL_TICKS_PER_BLOCK;

/** The estimate's weight for a search that starts in the dark: its steps cost this much more than the estimate promises (the owner's factor 2). */
const DARK_START_HEURISTIC_SCALE = (HORIZONTAL_TICKS_PER_BLOCK + DARK_STEP_TICKS) / HORIZONTAL_TICKS_PER_BLOCK;

/** A column's light sections; the library ships no typings. A section is null where the server sent none. */
type LightColumn = {
  readonly skyLightSections?: readonly unknown[];
  readonly blockLightSections?: readonly unknown[];
};
interface LightSection { get(index: number): number }

/** What a section holds of one layer: no data (null: adds nothing), all zero (the layer sends nothing), or its nibbles. */
const NO_DATA = 0;
const ALL_ZERO = 1;
const NIBBLES = 2;
type LayerMode = typeof NO_DATA | typeof ALL_ZERO | typeof NIBBLES;

/** One 16 x 16 x 16 section as this search reads it, with the answers already given (0 unknown, 1 normal, 2 dark). */
interface SectionLight {
  readonly chunkX: number;
  readonly chunkZ: number;
  /** The section's index from the world's floor (the light arrays hold one more below it). */
  readonly level: number;
  /** The fake's column holds no light sections: each cell is asked of `chunkLightAt`. */
  readonly fallback: boolean;
  readonly skyMode: LayerMode;
  readonly sky: LightSection | null;
  readonly blockMode: LayerMode;
  readonly block: LightSection | null;
  readonly answers: Int8Array;
  /** The placed lights (`placed-lights.ts`) that reach a cell of this section, from the list the search began with; empty for most sections. */
  readonly placed: readonly PlacedLight[];
}

const SECTION_CELLS = 4096;
/** 16 x 16 chunks and 4 levels, one slot each: the window a search over a few hundred blocks moves in never collides. */
const RECENT_SLOTS = 1024;
const UNKNOWN = 0;
const NORMAL = 1;
const DARK = 2;

/** Whether a layer's sections are all absent: the library answers 0 for it, and the server sends no section for an all-zero layer. */
function layerSections(column: LightColumn, layer: "sky" | "block"): readonly unknown[] | null {
  const sections = layer === "sky" ? column.skyLightSections : column.blockLightSections;
  return Array.isArray(sections) && !sections.every((section) => section === null) ? sections : null;
}

/** The section at `level` (blocks' index from the world's floor) of the column, as the light arrays index it: one above. */
function readSection(column: LightColumn | null | undefined, chunkX: number, chunkZ: number, level: number, placed: readonly PlacedLight[]): SectionLight {
  const answers = new Int8Array(SECTION_CELLS);
  const where = { chunkX, chunkZ, level, answers, placed };
  if (!column) return { ...where, fallback: false, skyMode: NO_DATA, sky: null, blockMode: NO_DATA, block: null };
  const sky = layerSections(column, "sky");
  const block = layerSections(column, "block");
  // A column holding neither layer is the fake's, whose blocks carry the measured values.
  if (sky === null && block === null) return { ...where, fallback: true, skyMode: NO_DATA, sky: null, blockMode: NO_DATA, block: null };
  const layer = (sections: readonly unknown[] | null): [LayerMode, LightSection | null] => {
    if (sections === null) return [ALL_ZERO, null];
    const section = sections[level + 1] as LightSection | null | undefined;
    return section ? [NIBBLES, section] : [NO_DATA, null];
  };
  const [skyMode, skySection] = layer(sky);
  const [blockMode, blockSection] = layer(block);
  return { ...where, fallback: false, skyMode, sky: skySection, blockMode, block: blockSection };
}

/** One search's reader of the client's light: its sections resolved once, the answer to each cell kept (built per search, never shared). */
class SectionLightReader {
  readonly #sections = new Map<number, SectionLight>();
  // A search spreads over some hundreds of sections, so a direct-mapped table in front of the map answers with integer arithmetic and
  // three compares; the map is asked only when a slot holds another section.
  readonly #recent: (SectionLight | undefined)[] = new Array(RECENT_SLOTS);
  constructor(
    private readonly bot: Bot,
    private readonly night: boolean,
    private readonly minY: number,
    private readonly placed: readonly PlacedLight[],
  ) {}

  /** What a step into the cell costs beyond the ordinary: `DARK_STEP_TICKS` in the dark, else 0. */
  readonly costAt = (x: number, y: number, z: number): number => {
    const section = this.#sectionAt(x, y, z);
    const index = (((y - this.minY) & 15) << 8) | ((z & 15) << 4) | (x & 15);
    let answer = section.answers[index]!;
    if (answer === UNKNOWN) {
      answer = this.#isDark(section, index, x, y, z) ? DARK : NORMAL;
      section.answers[index] = answer;
    }
    return answer === DARK ? DARK_STEP_TICKS : 0;
  };

  #sectionAt(x: number, y: number, z: number): SectionLight {
    const chunkX = x >> 4;
    const chunkZ = z >> 4;
    const level = (y - this.minY) >> 4;
    const slot = ((chunkX & 15) << 6) | ((chunkZ & 15) << 2) | (level & 3);
    let section = this.#recent[slot];
    if (section !== undefined && section.chunkX === chunkX && section.chunkZ === chunkZ && section.level === level) return section;
    // The three small integers as one exact number: chunks within +-2^21 (the world border), levels within +-32.
    const key = ((chunkX + 2_097_152) * 4_194_304 + (chunkZ + 2_097_152)) * 64 + level + 32;
    section = this.#sections.get(key);
    if (section === undefined) {
      const [x0, y0, z0] = [chunkX * 16, this.minY + level * 16, chunkZ * 16] as const;
      const placed = placedLightsNear(this.placed, [x0, y0, z0], [x0 + 15, y0 + 15, z0 + 15]);
      section = readSection(this.bot.world.getColumn(chunkX, chunkZ) as unknown as LightColumn | null | undefined, chunkX, chunkZ, level, placed);
      this.#sections.set(key, section);
    }
    this.#recent[slot] = section;
    return section;
  }

  /**
   * Whether the cell is dark: the chunk says so and no light placed since reaches it (`placed-lights.ts`). The list is the one the search began with, cut once
   * per section to the lights that reach it, and an empty one costs this a single check, only for a cell the chunk calls dark.
   */
  #isDark(section: SectionLight, index: number, x: number, y: number, z: number): boolean {
    return this.#chunkIsDark(section, index, x, y, z) && (section.placed.length === 0 || placedLightAt(section.placed, x, y, z) === 0);
  }

  /** Whether the section's light for the cell makes it dark, reading the least that settles it. */
  #chunkIsDark(section: SectionLight, index: number, x: number, y: number, z: number): boolean {
    if (section.fallback) {
      const light = chunkLightAt(this.bot, new Vec3(x, y, z)); // the chunk's own light: the placed list is the search's snapshot, applied by `#isDark`
      return this.night ? light.block === 0 : light.sky === 0 && light.block === 0;
    }
    if (!this.night) {
      if (section.skyMode === NO_DATA) return false;
      if (section.skyMode === NIBBLES && section.sky!.get(index) !== 0) return false;
    }
    if (section.blockMode === NO_DATA) return false;
    return section.blockMode === ALL_ZERO || section.block!.get(index) === 0;
  }
}

/** The price a search starting at `start` pays, or null where nothing is priced; asked once per search. */
export function createDarkStepPrice(bot: Bot): DarkStepPriceProvider {
  return (start): DarkStepPrice | null => {
    const game = bot.game as typeof bot.game & { minY: number };
    if (game.dimension !== "overworld") return null;
    const night = dayPhase(bot.time.timeOfDay ?? 0) === "night";
    const { costAt } = new SectionLightReader(bot, night, game.minY, placedLightsOf(bot));
    return {
      costAt,
      fingerprint: night ? "dark:night" : "dark:day",
      heuristicScale: costAt(start.x, start.y, start.z) > 0 ? DARK_START_HEURISTIC_SCALE : 1,
    };
  };
}
