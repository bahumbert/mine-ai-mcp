/**
 * The dark price of a walk (plan 2026-12-11-l5-death-trips-a2 Task 2; owner 2026-12-12: "if light is 0 then the path is costlier, like twice ...
 * in the overworld in night all 0 light blocks should be double cost too. That way a lit area/path would be prioritized at night").
 *
 * A search asks `createDarkStepPrice(bot)` once, at its start, for its price: which cells cost one more ordinary sprinted block
 * (`HORIZONTAL_TICKS_PER_BLOCK`; an open dark cell at night costs exactly twice a step, a covered one more) and the scale of the goal estimate. The hour and the dimension are read
 * then, never per cell; a route being walked when dusk comes keeps its plan, and the next search it runs reads the new hour.
 *
 * - Overworld only: elsewhere nothing is priced.
 * - By day a cell is covered when the client holds sky light 0 and block light 0 for it (sky is read first; a lit sky settles the cell).
 * - At night (`dayPhase`, the window sleep and `view_status` use) a cell is dark when its block light is 0, whatever its sky light:
 *   sky light is what the server sends and does not fall at night, so the open ground reads 15 in the dark. Its sky layer is read only
 *   where block light is 0: sky 0 there is covered, sky above 0 (or no sky data) is open dark. Block light above 0 is lit.
 * - A covered cell costs `DARK_STEP_TICKS * (1 + weight)` extra ticks, an open dark cell at night `DARK_STEP_TICKS` (today's price). The weight
 *   is read once per search (`darkWeight`): the gear's exposure (1 bare, 0.19 in the best gear the shipped data holds) plus the health the body
 *   has lost (1 - health / max health), capped at 1 (spec 2027-01-01-p5-routes, O4 as recommended): 2.15 to 3 times a step in a cave
 *   (2.15 at the exposure floor of 0.15; real netherite with a sword and a shield reads 0.19 by formula, which gives 2.19).
 * - A layer the client holds no data for reads null (`world/light.ts`) and adds nothing; a torch-lit cell costs the normal price at every hour.
 * - The goal estimate's scale (`heuristicScale`, the search's ordering): the start's own price as a factor, `(4 + its extra) / 4` (2 at a night
 *   start in the open, 2.15 to 3 at a covered one); `CAREFUL_SCALE` (1.5) when a lit cell lies within
 *   `LIT_SAMPLE_RADIUS` (8) cells in x and z and one level up or down, and `0 < estimate <= CAREFUL_WITHIN_TICKS` (160); 1 at a lit start.
 *   The partial-route progress (`progressScale`) stays at that factor whatever the estimate (plan 2026-12-11-l5-death-trips-a3 Task 2c).
 *
 * Cost per cell is a typed-array lookup (owner 2026-12-12, "make the light read cheap"): each 16 x 16 x 16 section is resolved once per search
 * (its two light arrays, or "no light data", or "the fake's: ask `chunkLightAt`") and keeps one answer per cell for the whole search; the last section
 * used is kept, so a walk through one section looks nothing up. Nothing is built per cell. A column that holds no light sections in either layer (the
 * shared fake's, or a real one whose light has not arrived yet, which `lightAt` reads as 0 and 0) is read through `chunkLightAt`. The price only adds to a
 * step, so no cell becomes cheaper than today.
 */
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { dayPhase } from "../../world/daylight.js";
import { type Attribute, attributeValue } from "../../world/entity-attribute.js";
import { gearExposure } from "../../world/gear-exposure.js";
import { chunkLightAt } from "../../world/light.js";
import { placedLightAt, placedLightsNear, placedLightsOf, type PlacedLight } from "../../world/placed-lights.js";
import { HORIZONTAL_TICKS_PER_BLOCK } from "../goals/index.js";
import type { DarkStepPrice, DarkStepPriceProvider } from "../step-field.js";

/** The owner's factor 2 (2026-12-12; `vision/decisions.md` "A dark cell costs twice"): a dark step costs one ordinary sprinted block again. */
export const DARK_STEP_TICKS = HORIZONTAL_TICKS_PER_BLOCK;

/** The weight a covered cell adds to its price: the gear's exposure and the health lost, capped at 1 (`darkWeight`). */
const WEIGHT_CAP = 1;

/** The body's max health: its `generic.max_health` attribute when the packet sent one, else the version's registry default (as `world/fall-damage.ts`). */
function maxHealthOf(bot: Bot): number {
  const definition = minecraftData(bot.version).attributesArray.find((attribute) => attribute.name === "maxHealth")!;
  const attribute = (bot.entity as { attributes?: Record<string, Attribute> }).attributes?.["generic.max_health"];
  return attribute === undefined ? definition.default : attributeValue(attribute);
}

/**
 * The weight of a covered dark cell (plan 2027-01-01-p5-routes Task 3): `min(1, exposure + (1 - health / max health))`, the exposure of the gear
 * (1 bare, 0.19 in the best gear the shipped data holds) and the health the body has lost. Read once per search, in `createDarkStepPrice`.
 */
function darkWeight(bot: Bot): number {
  const maxHealth = maxHealthOf(bot);
  const lostHealth = Math.max(0, 1 - (bot.health ?? maxHealth) / maxHealth);
  return Math.min(WEIGHT_CAP, gearExposure(bot).exposure + lostHealth);
}

/**
 * The careful weight (plan 2026-12-11-l5-death-trips-a3, measured on `nav-dark-start-bench.ts`): a dark start with a lit cell in reach takes it
 * instead of the start's own scale, so the search finds the lit way beside it (the scene `dark-cost-dark-start`: 304 to 320 ticks unlit, 222 to 225 lit).
 * 1.25 finds the best route on every measured row too but costs 1.3 to 2.1 times the milliseconds; 1 spreads 10 to 65 times the nodes on a
 * nothing-lit walk. A tuning of the search's width, not a game fact.
 */
const CAREFUL_SCALE = 1.5;
/** The careful weight is taken only while the goal's estimate is within this many ticks: 40 blocks at 4 ticks. Walks past it keep the start's own scale
 * (a 60-block walk takes 41.7 ms median at 1.5, 80 blocks 67 ms: over the bound of 50 ms). */
const CAREFUL_WITHIN_TICKS = 160;
/** The sample's reach: a lit cell this many cells away in x and z, and one cell up or down, sets the careful weight (a lit way beyond it is not seen). */
const LIT_SAMPLE_RADIUS = 8;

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

/** One 16 x 16 x 16 section as this search reads it, with the answers already given (`UNKNOWN`, `NORMAL`, `DARK`, `LIT`, `OPEN_DARK`). */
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
/** A cell with no light the price counts: a cell the client holds no data for is NORMAL too (no behaviour difference from a dark-free one). */
const NORMAL = 1;
/** A covered cell: block light 0 and sky light 0 (by night, sky 0 only; the block light 0 at night is the dark). Priced `DARK_STEP_TICKS * (1 + weight)`. */
const DARK = 2;
/** A cell the client holds light for (a block level above 0, a placed light reaching it, or by day a sky level above 0): the careful scale's sample looks for it. */
const LIT = 3;
/** An open dark cell at night: block light 0 under a sky above 0 (or with no sky data). Priced `DARK_STEP_TICKS`, today's price. */
const OPEN_DARK = 4;
/** A layer's value where the client holds no data: neither dark (`=== 0`) nor lit (`> 0`). */
const NO_VALUE = Number.NaN;
/** The levels the sample reads, the start's own first, so a lit cell beside the start ends it early. */
const SAMPLE_LEVELS = [0, -1, 1] as const;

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
    /** The covered cell's weight, read once per search (`darkWeight`). */
    private readonly weight: number,
  ) {}

  /** What a step into the cell costs beyond the ordinary: `DARK_STEP_TICKS * (1 + weight)` covered, `DARK_STEP_TICKS` open at night, else 0. */
  readonly costAt = (x: number, y: number, z: number): number => {
    const answer = this.answerAt(x, y, z);
    if (answer === DARK) return DARK_STEP_TICKS * (1 + this.weight);
    return answer === OPEN_DARK ? DARK_STEP_TICKS : 0;
  };

  /** The cell's answer (`NORMAL`, `DARK`, `OPEN_DARK` or `LIT`), settled once per search and kept in its section. */
  answerAt(x: number, y: number, z: number): number {
    const section = this.#sectionAt(x, y, z);
    const index = (((y - this.minY) & 15) << 8) | ((z & 15) << 4) | (x & 15);
    let answer = section.answers[index]!;
    if (answer === UNKNOWN) {
      answer = this.#settle(section, index, x, y, z);
      section.answers[index] = answer;
    }
    return answer;
  }

  /**
   * Whether a lit cell lies within the sample's reach of the start: `LIT_SAMPLE_RADIUS` cells in x and z, one level up or down. The sample stops at the
   * first lit cell; every cell it reads is kept, so the search reads none of them again.
   */
  litWithin(x0: number, y0: number, z0: number): boolean {
    for (const dy of SAMPLE_LEVELS) if (this.#litAcrossLevel(x0, y0 + dy, z0)) return true;
    return false;
  }

  /** Whether a lit cell lies on the level `y`, within `LIT_SAMPLE_RADIUS` of `(x0, z0)` in x and z. */
  #litAcrossLevel(x0: number, y: number, z0: number): boolean {
    for (let dx = -LIT_SAMPLE_RADIUS; dx <= LIT_SAMPLE_RADIUS; dx += 1)
      for (let dz = -LIT_SAMPLE_RADIUS; dz <= LIT_SAMPLE_RADIUS; dz += 1)
        if (this.answerAt(x0 + dx, y, z0 + dz) === LIT) return true;
    return false;
  }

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

  /** The cell's sky light in its section: NaN where the client holds no sky data. */
  #skyOf(section: SectionLight, index: number): number {
    if (section.skyMode === NO_DATA) return NO_VALUE;
    return section.skyMode === ALL_ZERO ? 0 : section.sky!.get(index);
  }

  /**
   * Settles one cell from the least light that decides it. By day the sky is read first: a lit sky is lit. At night the sky is read only where the block
   * light is 0 (sky above 0 there is open dark, not lit). The placed list (the search's snapshot, cut once per section to the lights that reach it, empty
   * for most sections) makes a cell lit. A layer with no data reads NaN: neither dark nor lit.
   * Covered: block light 0 and sky light 0 (by day, or at night under a sky of 0). Open dark: at night, block light 0 under a sky above 0 or no sky data.
   * The chunk's light is read through `chunkLightAt` in a column with no light sections (the shared fake's).
   */
  #settle(section: SectionLight, index: number, x: number, y: number, z: number): number {
    let sky = NO_VALUE;
    let block = NO_VALUE;
    if (section.fallback) {
      const light = chunkLightAt(this.bot, new Vec3(x, y, z));
      sky = light.sky ?? NO_VALUE;
      block = light.block ?? NO_VALUE;
      if (!this.night && sky > 0) return LIT;
    } else {
      if (!this.night) {
        sky = this.#skyOf(section, index);
        if (sky > 0) return LIT;
      }
      block = section.blockMode === NO_DATA ? NO_VALUE : section.blockMode === ALL_ZERO ? 0 : section.block!.get(index);
    }
    const placedLight = section.placed.length === 0 ? 0 : placedLightAt(section.placed, x, y, z);
    if (placedLight > 0 || block > 0) return LIT;
    if (block !== 0) return NORMAL;
    if (!this.night) return sky === 0 ? DARK : NORMAL;
    // Night, block light 0: the sky decides between covered and open dark.
    if (!section.fallback) sky = this.#skyOf(section, index);
    return sky === 0 ? DARK : OPEN_DARK;
  }
}

/**
 * The price a search starting at `start` pays, or null where nothing is priced; asked once per search. The goal estimate (`estimateTicks`) decides
 * the careful weight: checked after the cheaper tests (a lit start, a goal beyond `CAREFUL_WITHIN_TICKS`, the Nether), so a walk that does not
 * need the sample reads only the start's own column.
 */
export function createDarkStepPrice(bot: Bot): DarkStepPriceProvider {
  return (start, estimateTicks): DarkStepPrice | null => {
    const game = bot.game as typeof bot.game & { minY: number };
    if (game.dimension !== "overworld") return null;
    const night = dayPhase(bot.time.timeOfDay ?? 0) === "night";
    const weight = darkWeight(bot);
    const reader = new SectionLightReader(bot, night, game.minY, placedLightsOf(bot), weight);
    const fingerprint = `${night ? "dark:night" : "dark:day"}:${weight.toFixed(1)}`;
    const startCost = reader.costAt(start.x, start.y, start.z);
    if (startCost === 0) return { costAt: reader.costAt, fingerprint, heuristicScale: 1, progressScale: 1 };
    // The estimate's weight for a start in the dark: its own extra price as a factor (2 at a night start in the open, 3 bare at a covered one).
    const startScale = (HORIZONTAL_TICKS_PER_BLOCK + startCost) / HORIZONTAL_TICKS_PER_BLOCK;
    const careful = estimateTicks > 0 && estimateTicks <= CAREFUL_WITHIN_TICKS && reader.litWithin(start.x, start.y, start.z);
    return {
      costAt: reader.costAt,
      fingerprint,
      heuristicScale: careful ? CAREFUL_SCALE : startScale,
      progressScale: startScale,
    };
  };
}
