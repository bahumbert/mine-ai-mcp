// The bed of store_items: the only bed asked, which a store keeps, is stood in the bot's home after the chests (spec 2026-12-28-fix-missing-words, design 1).
import { kindOf } from "../inventory-room.ts";
import { owedSentence, type OwedItem } from "../relations/items.ts";
import type { CarriedStack } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { BED_STILL_IN_BAG, bedStillCarried, standBedAtHome } from "./sleep.ts";
import type { StoreResult, ToStore } from "./store-deposit.ts";

/** The bed a store keeps and stands at home (`standBedAtHome`), with the note it would have said. */
interface BedToStand { readonly item: string; readonly note: string }

/**
 * The bed a store at home stands, from what the step stores (`itemsToStore`) of `items`: the only bed carried, asked and
 * kept. Its note leaves `notes` (it is put back when the bed is not tried). An owed bed stays and says what is owed.
 */
export function bedToStand(items: readonly { readonly item: string }[], inventory: readonly CarriedStack[], { target, notes }: ToStore, owed: readonly OwedItem[]): { readonly notes: readonly string[]; readonly bed: BedToStand | null } {
  // An asked bed that is carried and not to be stored is the one `keepLastOfKind` kept.
  const item = items.map((entry) => entry.item).find((asked) => !target.has(asked) && inventory.some((stack) => stack.name === asked && kindOf(stack) === "bed"));
  // Only one bed in the bag at all: with two (of one colour or two) the other stays, so the kept one is not the only bed.
  const bedsCarried = inventory.reduce((sum, stack) => sum + (kindOf(stack) === "bed" ? stack.count : 0), 0);
  if (item === undefined || bedsCarried !== 1) return { notes, bed: null };
  if (owed.some((entry) => entry.item === item)) {
    const holding = owedSentence(owed, item);
    return { notes: holding === "" ? notes : [...notes, holding], bed: null };
  }
  const note = `kept 1 ${item}: your only bed`;
  return { notes: notes.filter((line) => line !== note), bed: { item, note } };
}

/** The result of the chests part of a store: what it said, whether anything went in, and whether the bed may be tried after it. */
export interface ChestPart {
  /** `stopped`: the step was aborted mid-store (a reflex that takes the body leaves a `failed` result). */
  readonly result: StoreResult | "stopped";
  /** Something went into a chest, so a stop after it still reads done, partly. */
  readonly moved: boolean;
  /** No walk failed and no reflex took the body: the bed may be stood at home after this part. */
  readonly tryBed: boolean;
  /** When `result` is `stopped` and something went in: the words of what went in. */
  readonly storedDetail: string | null;
}

/** A store that has only a bed to stand: no chest is checked, and what else was asked (an absent item) rides on its words. */
export async function standOnly(context: SkillContext, notes: readonly string[], why: string): Promise<SkillResult> {
  const stood = await standBedAtHome(context, why);
  return stood.status === "stopped" || notes.length === 0 ? stood : { ...stood, detail: [stood.detail, ...notes].join("; ") };
}

/** The step's result once its chests part is over: that part's alone with no bed to stand, else both, the bed tried when it can be. */
export async function standAfter(context: SkillContext, { result, moved, tryBed, storedDetail }: ChestPart, bed: BedToStand | null, why: string): Promise<SkillResult> {
  if (result === "stopped") return bed !== null && storedDetail !== null ? { status: "done", partly: true, detail: `${storedDetail}; ${BED_STILL_IN_BAG}` } : { status: "stopped" };
  if (bed === null) return result;
  if (!tryBed) return result.status === "failed" ? { ...result, detail: `${result.detail}; ${bed.note}` } : result;
  const stood: SkillResult = context.signal.aborted ? { status: "stopped" } : await standBedAtHome(context, why);
  // What the chest part's refusal tells the next steps to keep (the step's record reads the field, never the text).
  const kept = result.status === "failed" && result.noFreeCell === true ? { noFreeCell: true as const } : {};
  if (stood.status === "stopped") {
    // Done: something went in, or the chest part was done with nothing in it (a chest put down).
    if (!moved && result.status !== "done") return { status: "stopped" };
    // A stopped `sleep` may have put the bed down: the words say it is carried only when the bag shows it.
    const held = await bedStillCarried(context.runtime) === true;
    return { status: "done", partly: true, detail: held ? `${result.detail}; ${BED_STILL_IN_BAG}` : result.detail, ...kept };
  }
  const detail = `${result.detail}; ${stood.detail}`;
  if (result.status === "done" && stood.status === "done") return { status: "done", detail };
  if (result.status === "done" || stood.status === "done") return { status: "done", partly: true, detail, ...kept };
  return { status: "failed", detail, ...kept };
}
