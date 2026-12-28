// The move of a village agreement (collaboration S1, spec D6) as the skills and the prompts hold it: the pending move,
// and the change of home that makes it, with the old door noted for the haul. The agreement itself (the note, its end)
// is the village state's: `VillageMoveState`. Beside it: the partner's land (partner-land.ts), the site there
// (move-site.ts), the build step (move-build.ts), which house is the move's (move-house.ts), what it hides
// (move-hides.ts) and the prompt lines (move-lines.ts).
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { sameCentre } from "../land/plots.ts";
import type { Position } from "../runtime-client.ts";
import type { HomeRecord } from "../mind.ts";
import type { SkillContext } from "../skills.ts";
import type { VillageFreeHouses } from "./free-house.ts";
import type { VillageWarehouse } from "./warehouse-build.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { HaulNote } from "./notes.ts";
import { oldLandStands } from "./old-land.ts";

/** The move this bot agreed to make and has not ended. `door`: the partner's home door when known from the agreement. */
export interface PendingVillageMove {
  readonly partner: string;
  readonly door: Position | null;
  /** False while the partner is away: the move is then not shown and picks no site; a house begun for it still counts. */
  readonly partnerOnline: boolean;
  /** The dimension `door` is in, when known. */
  readonly dimension?: string;
}

/** What the skills and the work prompt need of the village agreement. */
export interface VillageMoveState {
  /** The mover's pending move, null with none. */
  pendingMove(): PendingVillageMove | null;
  /** The claim of the house built for the move, on `door`, is written: the pending move ends. */
  moveDone(door: Position): void;
  /** Its part in the village's warehouse; absent in a village with none to build (S3, `warehouse-build.ts`). */
  readonly warehouse?: VillageWarehouse;
  /** Its free houses (S3 D4); absent with no village. */
  readonly freeHouses?: VillageFreeHouses;
  /** The gifts of its members it scores (S3 D9): a take from the warehouse is told here; absent with no village. */
  readonly gifts?: Pick<import("./gifts.ts").VillageGifts, "took">;
  /** Its claims its village votes on (S4); absent with no village. */
  readonly claimVotes?: import("./claim-vote.ts").VillageClaimVotes;
  /** The haul note: the old house's door, what `move_things` carries and what it released (S2b D8); absent: none kept. */
  haulNote?(): HaulNote | null;
  saveHaul?(note: HaulNote): void;
  /** Writes a journal line of the move's haul (`hauled`, `old_land_released`); absent: no journal. */
  journalHaul?(event: Extract<BrainEvent, { kind: "village" }>): void;
}

/**
 * Whether the haul of an earlier move is still open when the moved home `previous` is left: the noted old house still has
 * land to give back. A land read that fails or is cut cannot tell, so the haul counts as open (its old door is kept).
 */
async function haulOpen(note: HaulNote | null, previous: HomeRecord, land: Pick<SkillContext, "runtime" | "self">): Promise<boolean> {
  const oldDoor = note?.oldDoor ?? null;
  if (oldDoor === null || land.self === undefined) return false;
  const read = await land.runtime.readProtectedRegions().catch(() => null);
  return read?.complete !== true || oldLandStands(read.values, land.self, previous, oldDoor);
}

/**
 * The move's house replaced the home `previous`: its door is noted as the old house `move_things` empties (S2b D8). A home
 * in another dimension than the new one's or on the same door leaves the note as it was. So does a moved house left while
 * the noted old house still has land to give back (a second house built while the move is pending, whose door is the new
 * land); once none is left, the move is over and the house it leaves is noted.
 */
export async function noteOldDoor(state: VillageMoveState | undefined, previous: HomeRecord | null, home: Pick<HomeRecord, "door" | "dimension">, land: Pick<SkillContext, "runtime" | "self">): Promise<void> {
  if (state?.saveHaul === undefined || previous === null) return;
  if (!sameDimensionName(previous.dimension, home.dimension) || sameCentre(previous.door, home.door)) return;
  if (previous.moved === true && await haulOpen(state.haulNote?.() ?? null, previous, land)) return;
  const note = state.haulNote?.() ?? null;
  state.saveHaul({ kind: "haul", oldDoor: previous.door, carried: note?.carried ?? [], released: note?.released ?? { doors: [], centres: [] } });
}

/**
 * The one change of home of a move (S1 D6), a house built beside the partner or a free house claimed: the old home is
 * noted for `move_things` (S2b D8), and the new one is marked moved.
 */
export async function moveHome(context: Pick<SkillContext, "villageMove" | "home" | "setHome" | "runtime" | "self">, home: HomeRecord): Promise<void> {
  await noteOldDoor(context.villageMove, context.home?.() ?? null, home, context);
  context.setHome?.({ ...home, moved: true });
}
