// The places the mind is told of: a place the agent made and the house it calls home (split out of mind.ts, which exports them).
import type { BlockRole, Facing, Variants } from "./building/blueprint.ts";
import type { BuildAs, ClassicSize } from "./building/templates.ts";
import type { Materials } from "./building/plan.ts";
import type { Position } from "./runtime-client.ts";
import type { ClaimResult } from "./skills/claim-sign.ts";

/**
 * A place the agent knows because it made it (a house it built): without it, "go to the roof" had no coordinates and
 * the models invented some.
 */
export interface KnownPlace {
  /** e.g. "the small medieval house you built for Tom". */
  readonly name: string;
  /** Coordinates worth going to, e.g. "door -1204 76 803 facing north; stand on its roof at -1206 82 803". */
  readonly detail: string;
  /** A house it built for itself: its own home. */
  readonly own?: boolean;
  /** The home record's place: the house it calls home (see {@link HomeRecord}); only AgentMemory's own list sets it. */
  readonly home?: boolean;
  /**
   * A house it built: what is needed to build it again in place. `materials` holds only the roles built with other
   * blocks than the template's; any such role makes the house temporary. Older notes have none. A house is known by
   * its `template` (and `family`); one of the six classic houses also carries its `size` and `style`, and an older
   * note carries those two only (`templateOfHouse` finds its template).
   */
  readonly house?: {
    /** A classic house (one of the six exported files) is remembered by its size and style, any other template by its id and family. */
    readonly template?: string;
    readonly family?: string;
    readonly size?: ClassicSize;
    readonly style?: string;
    readonly door: Position;
    readonly facing: Facing;
    readonly materials: Materials;
    /** Substitute stairs and slabs, saved at build time; older notes keep full blocks. */
    readonly shapes?: Variants;
    /** The roles built as plain full blocks even with the style's own block (a house from a list of blocks); older notes have none. */
    readonly plainRoles?: readonly BlockRole[];
    /** A small first home (a starter template), and whether its door hangs; older notes have neither. */
    readonly starter?: boolean;
    readonly hung?: boolean;
    readonly owner?: string;
    readonly dimension?: string;
    readonly claim?: NonNullable<ClaimResult["claim"]>;
    /** Built for a village move: only its claim ends the move. */
    readonly forMove?: true;
    /** Built for the village: no home of the bot's; a free house's sign names nobody. */
    readonly as?: BuildAs;
  };
}

/**
 * The house the character calls home: its first own house, or the one it set with `set_home`. Kept apart from its
 * places: a home is never forgotten by the newer places (see AgentMemory.knownPlaces).
 */
export interface HomeRecord {
  readonly name: string;
  readonly door: Position;
  readonly facing: Facing;
  readonly dimension: string;
  /** The house's bounding box, as built. */
  readonly min: Position;
  readonly max: Position;
  readonly house: NonNullable<KnownPlace["house"]>;
  /** The home was moved to beside a village partner's land (spec D6): kept when set_home goes to another house. */
  readonly moved?: true;
}
