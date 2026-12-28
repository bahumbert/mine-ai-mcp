// Free houses for newcomers (`build` with `as: "free"`, collaboration S3 D4, plan 2026-12-23-collab-s3-warehouse Task 10):
// who may start one, what the village is told while it stands or goes, and what the prompts offer.
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { housesOf, TEMPLATES, type Template } from "../building/templates.ts";
import { sameCentre } from "../land/plots.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { keptBehind } from "../skills/unfinished-note.ts";
import { keptRefusal, likesBuilding, memberRefusal, placeClause, unfinishedRefusal, type BuildStart, type WarehouseLines } from "./build-as.ts";
import type { HouseTold } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { addFreeHouse, endFreeHouse, type FreeHouseNote } from "./places-note.ts";
import { isReplacedFromSkill } from "./replaced-warehouse.ts";
import type { VillageRows } from "./rows.ts";

/** What a build and the claim visit need of this bot's free houses (`VillageController.freeHouses`). */
export interface VillageFreeHouses {
  /** Whether the note holds this bot's own free house at `door`: not claimed, not ended. */
  holds(door: Position): boolean;
  /** Every part stands: noted, told to the members, written in the journal. */
  built(told: HouseTold, dimension?: string): void;
  /** Its plot is released: when it was a noted free house of this bot, dropped from the note and its end told. */
  released(door: Position): void;
  /** The free house of `builder` at `door` is taken: dropped from the note, its end kept to be passed on. */
  gone(door: Position, builder: string): void;
  /** This bot claimed the house at `door` (`builder`: undefined for a player's): `gone`, written in the journal and told. */
  claimed(door: Position, builder: string | undefined): void;
  /**
   * The free houses standing, when building one is offered to this bot (S3 D4): a member that likes building, whatever
   * its village's size, while fewer free houses stand than players in game who are no member could take; else null.
   * An unfinished one of its own is the caller's to check.
   */
  offered(): number | null;
}

/** One bot's free houses: the controller's own, and the rows that keep the note and tell its change. */
export class BuilderFreeHouses implements VillageFreeHouses {
  /**
   * `outsiders` counts the players in game who are neither this bot nor a member of its village: a free house is only
   * offered while one of them could take it. `tell` sends the cards that say this bot claimed the house at `door`, to its
   * members and the builder.
   */
  constructor(private readonly deps: Pick<VillageDeps, "self" | "memory" | "tastes" | "journal">, private readonly rows: Pick<VillageRows, "keepFree">, private readonly isMember: () => boolean, private readonly outsiders: () => number, private readonly tell: (door: Position, builder: string | undefined) => void) {}

  offered(): number | null {
    const { tastes, memory } = this.deps;
    if (!likesBuilding(tastes) || !this.isMember()) return null;
    const standing = memory.villageFree.houses.length;
    return standing < this.outsiders() ? standing : null;
  }

  holds(door: Position): boolean {
    return this.own(door) !== undefined;
  }

  built(told: HouseTold, dimension?: string): void {
    const already = this.holds(told.door);
    const house: FreeHouseNote = { ...told, ...(dimension !== undefined && { dimension }) };
    this.rows.keepFree(addFreeHouse(this.deps.memory.villageFree, house));
    if (!already) this.deps.journal({ kind: "village", event: "free_built", detail: placeText(told.door) });
  }

  released(door: Position): void {
    if (this.holds(door)) this.gone(door, this.deps.self);
  }

  gone(door: Position, builder: string): void {
    this.rows.keepFree(endFreeHouse(this.deps.memory.villageFree, { ended: door, builder }));
  }

  claimed(door: Position, builder: string | undefined): void {
    if (builder !== undefined) this.gone(door, builder);
    this.deps.journal({ kind: "village", event: "claimed", detail: placeText(door) });
    this.tell(door, builder);
  }

  private own(door: Position): FreeHouseNote | undefined {
    return this.deps.memory.villageFree.houses.find((house) => sameOwner(house.builder, this.deps.self) && sameCentre(house.door, door));
  }
}

/** The free house's step in the `build` usage line, only while building one is offered (S3 D4); `free`'s room as the warehouse's. */
export function freeUsage(free: WarehouseLines | undefined): string {
  if (free === undefined) return "";
  const usage = ` {"skill":"build","size":"small","as":"free"}  builds a free house on your village land for a newcomer, not your home.`;
  return free.room === null ? usage : `${usage} ${placeClause("free house")}`;
}

/** Why this bot may not start a free house from `template`, else null. A free house resumed is refused nothing. */
export function startFree(context: SkillContext, template: Template, { unfinished, resumed, dimension }: BuildStart): SkillResult | null {
  const why = resumed === null ? freeRefusal(context, template, unfinished, dimension) : null;
  return why === null ? null : { status: "failed", detail: why };
}

/** The reason of {@link startFree}'s refusal, in the order a bot can act on; null when there is none. */
function freeRefusal(context: SkillContext, template: Template, unfinished: UnfinishedHouse | null | undefined, dimension: string): string | null {
  const stranger = memberRefusal(context, { moving: "a free house is for your village's newcomer", none: "a free house is built for a village's newcomer" });
  if (stranger !== null) return stranger;
  if (unfinished?.as === "free") return unfinishedRefusal("free house", unfinished, dimension);
  const kept = keptBehind(unfinished, "free");
  if (kept !== null) return keptRefusal("free house", unfinished!, kept, dimension, isReplacedFromSkill(context, unfinished));
  if (template.structure !== "house") return `a ${template.kind} is no house: build a free house from a house template`;
  return template.starter === true ? `a small home is your own shelter, no free house: build the free house with "template": ${houseIds(context)}` : null;
}

/** The ids of the houses of `context`'s templates, as a refusal names them: no small home and no warehouse design among them. */
const houseIds = (context: SkillContext): string => housesOf(context.templates ?? TEMPLATES).map((house) => house.id).sort().join(", ");
