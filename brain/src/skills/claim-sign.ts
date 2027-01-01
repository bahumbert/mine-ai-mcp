// Claiming a house with a sign, without replacing any existing text.
import type { MaterialCount, SignSpot } from "../building/blueprint.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { ActOutcome } from "../body.ts";
import { builderStand, type HousePlan } from "../building/plan.ts";
import type { BuildAs } from "../building/templates.ts";
import type { SignLinesInput } from "../mind.ts";
import { BodyDown, parsePlaceSign, type BotRuntime, type BotSnapshot, type Position, type SignReading } from "../runtime-client.ts";
import { carried as carriedCount } from "../gathering/stacks.ts";
import type { SkillContext } from "../skills.ts";
import { warehouseWords } from "../village/warehouse-build.ts";
import { moveOfHouse } from "../village/move-house.ts";
import { houseScaffoldReserveFrom, walkKeeping } from "../walks.ts";
import { RESUME_RANGE } from "./build-house.ts";
import { claimWritten } from "./house-finished.ts";
import { distanceBetween } from "./positions.ts";
import { sameCell } from "./structure-audit.ts";

export interface HouseClaim {
  readonly spot: SignSpot;
  readonly owner: string;
  readonly what: string;
  readonly dimension: string;
  /** The house's resume anchor; older callers can supply only the sign spot. */
  readonly door?: Position;
  /** What an unfinished house is built as: such a house is never a village move's. */
  readonly as?: BuildAs | undefined;
}

export interface ClaimResult {
  /** `unwritten`: a free house's sign with no words yet (the model gave none). */
  readonly status: "standing" | "placed" | "filled" | "no_sign" | "taken" | "blank" | "unwritten" | "unknown" | "stopped" | "failed";
  readonly detail: string;
  readonly claim: { readonly position: Position; readonly facing: SignSpot["facing"]; readonly attach: "ground" | "wall"; readonly placed: boolean } | null;
}

interface ClaimContext extends SkillContext {
  readonly signLines?: (input: Omit<SignLinesInput, "persona">, signal: AbortSignal) => Promise<string[]>;
}

interface ClaimOptions {
  readonly craft: boolean;
  readonly reserved: readonly MaterialCount[];
  readonly at?: Pick<BotSnapshot, "position" | "dimension" | "lastDeath">;
  readonly knownClaim?: ClaimResult["claim"];
}

type SignChoice = { item: string; carried: boolean };
type SuppliedSign = SignChoice & { readonly at?: BotSnapshot };
type ClaimAt = NonNullable<ClaimOptions["at"]>;
type Attachment = "ground" | "wall";

interface ClaimRun {
  readonly context: ClaimContext;
  readonly house: HouseClaim;
  readonly baseline: ClaimAt;
  record: ClaimResult["claim"];
}

/** A carried family member needs neither a recipe query nor a name convention. One `reserved` (a trade owes it) is left alone. */
export function carriedSign(inventory: BotSnapshot["inventory"], reserved: readonly MaterialCount[] = []): SignChoice | null {
  const kept = (item: string) => reserved.reduce((sum, entry) => sum + (entry.item === item ? entry.count : 0), 0);
  const stack = inventory.find(({ name, families }) => families?.includes("sign") === true && carriedCount(inventory, name) > kept(name));
  return stack === undefined ? null : { item: stack.name, carried: true };
}

/** Reserve whole input kinds: crafting requirements do not report consumed quantities. */
function usesReserved(inputs: readonly string[] | undefined, reserved: readonly MaterialCount[]): boolean {
  return inputs === undefined || reserved.some(({ item, count }) => count > 0 && inputs.includes(item));
}

/** Select a ready recipe, retaining its missing inputs for the next-step message. */
async function readySign(runtime: BotRuntime, reserved: readonly MaterialCount[]): Promise<{ sign: SignChoice | null; detail: string }> {
  const members = await runtime.itemFamily("sign");
  const needs: string[] = [];
  for (const item of members) {
    const recipe = await runtime.craftingNeeds([{ item, count: 1 }]);
    if (recipe.status === "ready" && !usesReserved(recipe.inputs, reserved)) return { sign: { item, carried: false }, detail: "" };
    needs.push(...recipe.missing.map(({ item: input, count }) => `${count} ${input}`));
  }
  return { sign: null, detail: `Obtain a carried sign${members.length === 0 ? " from the sign item family" : ` (${members.join(", ")})`}, or crafting inputs not reserved for the house${needs.length === 0 ? "." : `: ${[...new Set(needs)].join(", ")}.`}` };
}

/** Choose an already carried sign, or a ready recipe using no reserved item. */
export async function signToUse(runtime: BotRuntime, reserved: readonly MaterialCount[]): Promise<SignChoice | null> {
  return carriedSign((await runtime.status()).inventory, reserved) ?? (await readySign(runtime, reserved)).sign;
}

/** Preserve an observed sign even when its text has not yet been confirmed. */
function rememberSign(run: ClaimRun, attach: Attachment): void {
  run.record = { position: run.house.spot.position, facing: run.house.spot.facing, attach, placed: true };
}

/** All outcomes carry the last observed claim, including cancellation after placement. */
function result(run: ClaimRun, status: ClaimResult["status"], detail: string): ClaimResult {
  return { status, detail, claim: run.record };
}

/** Test the lifetime and site again after every awaited boundary preceding an action. */
function canAct(run: ClaimRun, at: ClaimAt): boolean {
  return !run.context.signal.aborted && sameDimension(at.dimension, run.house.dimension)
    && at.lastDeath?.observedAt === run.baseline.lastDeath?.observedAt
    && distanceBetween(at.position, run.house.door ?? run.house.spot.position) <= RESUME_RANGE;
}

/**
 * Unknown text always takes precedence over an apparently matching owner line. A claim sign stands with its owner's name on
 * line 1; a free house's with line 1 empty, so it names nobody, and words below.
 */
function signState(reading: SignReading, { owner, as }: HouseClaim): "standing" | "blank" | "taken" | "unknown" {
  if (!reading.known) return "unknown";
  if (as !== "free" && reading.front[0] === owner) return "standing";
  if ([...reading.front, ...reading.back].every((line) => line === "")) return "blank";
  return as === "free" && reading.front[0] === "" && reading.front.some((line) => line !== "") ? "standing" : "taken";
}

/** What a standing sign of this house is, for the answer that keeps it. */
function standingWords({ as }: HouseClaim): string {
  return as === "free" ? "A sign with no name on line 1 is standing; keep its text." : "The owner's claim is standing; keep its text.";
}

/**
 * The lines to write. A claim sign: the mandatory owner line, then the model's (a failed request leaves the owner's). A free
 * house's: an empty first line, then the model's; none when the model gives no words, so nothing is written yet.
 */
async function claimLines(context: ClaimContext, { owner, what, as }: HouseClaim): Promise<string[]> {
  const free = as === "free";
  let words: string[];
  try {
    words = await context.signLines?.({ occasion: free ? "free" : "claim", owner, what }, context.signal) ?? [];
  } catch {
    words = [];
  }
  if (!free) return [owner, ...words];
  return words.some((line) => line !== "") ? ["", ...words] : [];
}

/** Fill calls use the same cell regardless of the existing sign's attachment. */
async function writeSign(run: ClaimRun, lines: readonly string[], attach: Attachment, item?: string, at?: BotSnapshot): Promise<ActOutcome | null> {
  if (!canAct(run, at ?? await run.context.runtime.status())) return null;
  const outcome = await run.context.body.act("place_sign", {
    ...run.house.spot.position, facing: run.house.spot.facing, attach, lines,
    ...(item === undefined ? { fill_blank: true } : { sign_item: item }),
  }, run.house.as === "free" ? `Write the free sign of the ${run.house.what}.` : `Write the claim for ${run.house.owner}'s ${run.house.what}.`, { signal: run.context.signal });
  if (outcome.result !== undefined) {
    const evidence = parsePlaceSign(outcome.result).sign;
    if (evidence?.block !== null && evidence?.block !== undefined && evidence.placed) rememberSign(run, evidence.attach);
  }
  return outcome;
}

/** Map runtime refusals without guessing from message fragments. */
function signOutcome(run: ClaimRun, outcome: ActOutcome | null, filled: boolean): ClaimResult {
  if (outcome === null) return result(run, "stopped", "Claim stopped; check the sign on the next visit.");
  const evidence = outcome.result === undefined ? undefined : parsePlaceSign(outcome.result).sign;
  // The confirmed sign is the answer, whatever set the agent aside after it (plan 2026-12-20-goal-met-reads-done Task 6c).
  if (outcome.status === "succeeded" && evidence?.confirmed) return result(run, filled ? "filled" : "placed", `Claim sign ${filled ? "filled" : "placed"}: ${evidence.lines.filter(Boolean).join(" / ")}`);
  if (run.context.signal.aborted || outcome.status === "cancelled") return result(run, "stopped", "Claim stopped; check the sign on the next visit.");
  if (outcome.code === "PLACE_SIGN_CELL_TAKEN") return result(run, "taken", "The claim cell is taken; keep its existing text or block.");
  if (outcome.code === "PLACE_SIGN_TEXT_UNKNOWN") return result(run, "unknown", "The sign text is unknown; read it on the next visit.");
  if (filled && (outcome.code === "PLACE_SIGN_TEXT_UNCONFIRMED" || outcome.code === "PLACE_SIGN_NO_EDITOR")) return result(run, "blank", "The sign's text is still unconfirmed; read it before trying a fill on the next visit.");
  return result(run, "failed", `${outcome.error ?? "Claim text was not confirmed"}; inspect the claim cell before trying again.`);
}

/** One fill per call; a failed fill is never followed by placement or another click. */
async function fillSign(run: ClaimRun, lines: readonly string[], attach: Attachment): Promise<ClaimResult> {
  return signOutcome(run, await writeSign(run, lines, attach), true);
}

/** Re-read an incomplete fresh placement, then fill only a sign known blank on both sides. */
async function recoverBlank(run: ClaimRun, lines: readonly string[], attach: Attachment): Promise<ClaimResult> {
  const observed = (await run.context.runtime.readSigns(run.house.spot.position))[0];
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped; inspect the placed sign on the next visit.");
  if (observed === undefined) return result(run, "unknown", "The placed sign is not visible; move closer and read it again.");
  rememberSign(run, attach);
  const state = signState(observed, run.house);
  if (state === "blank") return fillSign(run, lines, attach);
  // Our own placement, re-read with its first line as written: it stands and is ours.
  if (state === "standing") return result(run, "placed", run.house.as === "free" ? standingWords(run.house) : "The claim sign stands with the owner's line; keep its text.");
  return result(run, state, "The sign was re-read; keep its text and inspect it on the next visit.");
}

/** Retry ground placement as a wall sign only when game geometry supplies a solid wall. */
async function placeClaim(run: ClaimRun, lines: readonly string[], item: string, at?: BotSnapshot): Promise<ClaimResult> {
  let attach: Attachment = "ground";
  let outcome = await writeSign(run, lines, attach, item, at);
  if (outcome?.code === "PLACE_SIGN_NO_SUPPORT" && !run.context.signal.aborted) {
    const { wall } = run.house.spot;
    const area = await run.context.runtime.blocksIn(wall, wall);
    const block = area.blocks.get(`${wall.x},${wall.y},${wall.z}`);
    if (block !== undefined && area.kinds[block]?.solid && area.kinds[block]?.fullCube === true) {
      attach = "wall";
      outcome = await writeSign(run, lines, attach, item);
    }
  }
  if (outcome?.code === "PLACE_SIGN_TEXT_UNCONFIRMED" && !run.context.signal.aborted) return recoverBlank(run, lines, attach);
  return signOutcome(run, outcome, false);
}

/** Recheck both the visit's lifetime and the selected recipe immediately before crafting. */
async function craftSign(run: ClaimRun, sign: SignChoice, reserved: readonly MaterialCount[]): Promise<ClaimResult | null> {
  const recipe = await run.context.runtime.craftingNeeds([{ item: sign.item, count: 1 }]);
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped before crafting.");
  if (!canAct(run, await run.context.runtime.status())) return result(run, "stopped", "Claim stopped before crafting; return to the house before trying again.");
  if (recipe.status !== "ready" || usesReserved(recipe.inputs, reserved)) return result(run, "no_sign", `No sign ready: obtain ${sign.item} without using the house's reserved stock.`);
  const outcome = await run.context.body.act("craft_item", { items: [{ item_name: sign.item, count: 1 }] }, "Craft one claim sign from unreserved materials.", { signal: run.context.signal });
  if (run.context.signal.aborted || outcome.status === "cancelled") return result(run, "stopped", "Claim stopped after crafting; keep the sign for the next visit.");
  return outcome.status === "succeeded" ? null : result(run, "failed", `${outcome.error ?? "Crafting did not finish"}; obtain a carried sign before trying again.`);
}

/** Select from a current inventory; builds can only use an already carried sign. */
async function supplySign(run: ClaimRun, options: ClaimOptions): Promise<SuppliedSign | ClaimResult> {
  const snapshot = await run.context.runtime.status();
  if (!canAct(run, snapshot)) return result(run, "stopped", "Claim stopped; return to the house before trying again.");
  const carried = carriedSign(snapshot.inventory, options.reserved);
  if (carried !== null) return { ...carried, at: snapshot };
  if (!options.craft) return result(run, "no_sign", "No carried sign: obtain a sign from the sign item family before claiming this house.");
  const ready = await readySign(run.context.runtime, options.reserved);
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped before crafting.");
  if (ready.sign === null) return result(run, "no_sign", ready.detail);
  return await craftSign(run, ready.sign, options.reserved) ?? ready.sign;
}

/** The game's block tags `place_sign` accepts as a free cell (`isReplaceableForPlacement`); it judges the rest of the cell. */
const PLACEMENT_CELL_TAGS: readonly string[] = ["air", "replaceable"];

/** No sign reading does not mean empty: preserve every observed block that placement would not overwrite. */
async function checkClaimCell(run: ClaimRun): Promise<ClaimResult | null> {
  const [cell] = await run.context.runtime.cellsAt([run.house.spot.position]);
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped while checking its cell.");
  if (cell?.loaded !== true) return result(run, "failed", "The claim cell is not loaded; move closer and read it again.");
  const kinds = await run.context.runtime.blockKinds([cell.name]);
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped while checking its cell.");
  const tags = kinds[cell.name]?.tags;
  if (tags === undefined) return result(run, "unknown", "The claim cell's kind is unknown; inspect it before claiming.");
  return PLACEMENT_CELL_TAGS.some((tag) => tags.includes(tag)) ? null : result(run, "taken", `The claim cell holds ${cell.name}; keep it and choose another claim spot.`);
}

/**
 * What the sign read at the spot settles by itself: the owner's claim standing (a free house's: a sign with no name on its
 * first line), or a sign to keep as it is. Null when none was read or a blank one was (its attachment then recorded): those
 * are still to write.
 */
async function settledByReading(run: ClaimRun, reading: SignReading | undefined): Promise<ClaimResult | null> {
  const state = reading === undefined ? null : signState(reading, run.house);
  if (reading !== undefined && (state === "standing" || state === "blank")) {
    const attach = run.record?.attach ?? await observedAttachment(run.context.runtime, reading);
    if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped while checking its attachment.");
    if (attach === null) return result(run, "unknown", "The sign's attachment is unknown; inspect its support before claiming.");
    rememberSign(run, attach);
  }
  if (state === null || state === "blank") return null;
  return result(run, state, state === "standing" ? standingWords(run.house) : "Keep the sign as it is; read it on the next visit before claiming.");
}

/** Continue from the initial observation without touching signs that already have text. */
async function claimFromReading(run: ClaimRun, options: ClaimOptions): Promise<ClaimResult> {
  const reading = (await run.context.runtime.readSigns(run.house.spot.position))[0];
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped after the read.");
  const settled = await settledByReading(run, reading);
  if (settled !== null) return settled;
  if (reading === undefined) {
    const occupied = await checkClaimCell(run);
    if (occupied !== null) return occupied;
  }
  const lines = await claimLines(run.context, run.house);
  if (run.context.signal.aborted) return result(run, "stopped", "Claim stopped after choosing its lines.");
  if (lines.length === 0) return result(run, "unwritten", "No words for the free sign yet; a later visit writes it.");
  if (reading !== undefined) return fillSign(run, lines, run.record!.attach);
  const supplied = await supplySign(run, options);
  return "status" in supplied ? supplied : placeClaim(run, lines, supplied.item, supplied.at);
}

/** Shipped block tags identify attachment without guessing from a block's name. */
export async function observedAttachment(runtime: BotRuntime, reading: SignReading): Promise<Attachment | null> {
  const tags = (await runtime.blockKinds([reading.block]))[reading.block]?.tags ?? [];
  return tags.includes("wall_signs") ? "wall" : tags.includes("standing_signs") ? "ground" : null;
}

/** The noted claim, when it says a sign was placed at this spot. */
function recordAt(known: ClaimResult["claim"] | undefined, spot: SignSpot): ClaimResult["claim"] {
  return known?.placed && sameCell(known.position, spot.position) ? known : null;
}

/** Read, then place or fill one claim sign through the foreground body. */
export async function ensureClaimSign(context: ClaimContext, house: HouseClaim, options: ClaimOptions): Promise<ClaimResult> {
  let run: ClaimRun | undefined;
  try {
    if (context.signal.aborted) return { status: "stopped", detail: "Claim stopped before the read.", claim: null };
    const baseline = options.at ?? await context.runtime.status();
    // A house beside the partner of a pending village move: its sign is told whom the bot lives with; a warehouse's, who shares it.
    const move = house.as === undefined ? await moveOfHouse(context, house) : null;
    const claimed = house.as === "warehouse" ? { ...house, what: warehouseWords(context.areas ?? [], house.owner) } : move === null ? house : { ...house, what: `${house.what}, living with ${move.partner}` };
    run = { context, house: claimed, baseline, record: recordAt(options.knownClaim, house.spot) };
    if (!canAct(run, baseline)) return result(run, "stopped", "Claim stopped; return to this house in its dimension before trying again.");
    const outcome = await claimFromReading(run, options);
    // Only the claim of the house built for the move ends it; while it is being built it is not remembered yet, and `build` ends it.
    if (move !== null && claimWritten(outcome) && context.ownHouses?.().some((own) => own.house?.forMove === true && sameCell(own.house.door, house.door!))) context.villageMove?.moveDone(house.door!);
    return outcome;
  } catch (error) {
    return { status: context.signal.aborted ? "stopped" : "failed", detail: `${String(error)}; inspect the claim cell on the next visit.`, claim: run?.record ?? null };
  }
}

/** A planned house as its claim needs it. */
interface PlannedHouse {
  readonly plan: HousePlan;
  readonly identity: { readonly owner?: string; readonly dimension?: string };
  readonly what: string;
  /** What the house is built as (the warehouse, a free house); none: an ordinary house. */
  readonly as?: BuildAs | undefined;
}

/** The claim of a planned house. Old notes without an owner or dimension cannot safely acquire an automatic claim. */
export async function claimHouse(context: SkillContext, { plan, identity, what, as }: PlannedHouse, knownClaim?: ClaimResult["claim"]): Promise<ClaimResult | null> {
  if (plan.sign === null || identity.owner === undefined || identity.dimension === undefined) return null;
  try {
    return await ensureClaimSign(context, { spot: plan.sign, door: plan.site.door, owner: identity.owner, dimension: identity.dimension, what, as },{ craft: false, reserved: plan.bill, knownClaim });
  } catch (error) {
    return { status: context.signal.aborted ? "stopped" : "failed", detail: `${String(error)}; inspect the claim cell on the next visit.`, claim: null };
  }
}

/**
 * Whether the claim sign waits for the house: its support is a cell of the plan (a porch or terrace floor in front of the
 * door) that does not stand yet, and no sign stands at its spot, whatever claim is noted (a lost porch cell is built again
 * first). Placed before it, the sign keeps the ground under it, and the part that builds that cell is refused for good.
 */
export async function claimWaitsForSupport(context: SkillContext, plan: HousePlan): Promise<boolean> {
  if (plan.sign === null) return false;
  const { support, position } = plan.sign;
  const planned = plan.cells.find((cell) => sameCell(cell, support));
  if (planned === undefined) return false;
  try {
    const [cell] = await context.runtime.cellsAt([support]);
    if (cell?.loaded === true && cell.name === planned.block) return false;
    return (await context.runtime.readSigns(position)).length === 0;
  } catch {
    return false;
  }
}

/** The sign's cell and support, which the house's parts keep, and its wall when the claim hangs on it or what stands at the spot may. */
function claimCells(sign: SignSpot | null, claim: ClaimResult["claim"] | undefined, status: ClaimResult["status"] | undefined): Position[] {
  if (sign === null) return [];
  return [sign.position, sign.support, ...(claim?.attach === "wall" || status === "unknown" || status === "taken" ? [sign.wall] : [])];
}

/** Walks to the builder's stand, keeping the bill and the blocks the parts still to build stand on; false when it did not arrive. */
async function walkBackToClaim(context: SkillContext, plan: HousePlan): Promise<boolean> {
  const keep = { items: plan.bill.map(({ item }) => item), reserve: [], scaffold: await houseScaffoldReserveFrom(context, plan, 0, plan.bill) };
  const there = await walkKeeping(context, builderStand(plan.site), "Walk back to the house to claim it.", keep, plan.bill);
  return there.status === "succeeded" && !context.signal.aborted;
}

/**
 * The claim seen from farther than it is written from. "here": write it (the bot is or walked back at the house, or there is
 * nothing to judge). A claim: what is known without writing. What the spot's sign settles is read from where the bot stands,
 * and only a blank sign to fill or a carried one to place is worth the walk. Null: it could not be tried this time.
 */
async function claimFromAfar(context: SkillContext, { plan, identity: { owner, dimension }, what, as }: PlannedHouse, known: ClaimResult["claim"] | undefined): Promise<ClaimResult | "here" | null> {
  const spot = plan.sign;
  if (spot === null || owner === undefined || dimension === undefined) return "here";
  try {
    const snapshot = await context.runtime.status();
    // In another dimension the coordinates mean nothing: the claim says it is stopped.
    if (!sameDimension(snapshot.dimension, dimension) || distanceBetween(snapshot.position, plan.site.door) <= RESUME_RANGE) return "here";
    const run: ClaimRun = { context, house: { spot, door: plan.site.door, owner, dimension, what, as }, baseline: snapshot, record: recordAt(known, spot) };
    const reading = (await context.runtime.readSigns(spot.position))[0];
    const settled = await settledByReading(run, reading);
    if (settled !== null) return settled;
    if (reading === undefined && carriedSign(snapshot.inventory) === null) return result(run, "no_sign", "No carried sign: obtain a sign from the sign item family before claiming this house.");
    if (context.signal.aborted) return null;
    if (await walkBackToClaim(context, plan)) return "here";
    if (reading !== undefined) return result(run, "blank", "A blank sign stands at the house; fill it on the next visit.");
    return run.record === null ? null : result(run, "unknown", "The noted sign was not seen from here; read it on the next visit.");
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return null;
  }
}

/**
 * The claim of a house being built (spec 2026-12-24-door-first D3): null while its sign waits for its support
 * ({@link claimWaitsForSupport}), or when it could not be tried from where the bot is ({@link claimFromAfar}). `keep`: the
 * sign's cells, which every later part and the final check keep.
 */
export async function claimWaiting(context: SkillContext, house: PlannedHouse, known: ClaimResult["claim"] | undefined): Promise<{ readonly claim: ClaimResult | null; readonly keep: readonly Position[] } | null> {
  if (await claimWaitsForSupport(context, house.plan)) return null;
  const afar = await claimFromAfar(context, house, known);
  if (afar === null) return null;
  const claim = afar === "here" ? await claimHouse(context, house, known) : afar;
  return { claim, keep: claimCells(house.plan.sign, claim?.claim ?? known, claim?.status) };
}

/** A sign of this claim or a blank one stands at the spot. */
const SIGN_AT_SPOT: ReadonlySet<ClaimResult["status"]> = new Set(["standing", "placed", "filled", "blank"]);

/** Whether a sign stands at the spot after this answer: a cell only held by a block, or not read, is tried again. */
async function signStands(context: SkillContext, spot: SignSpot, status: ClaimResult["status"]): Promise<boolean> {
  if (SIGN_AT_SPOT.has(status)) return true;
  if (status !== "taken" && status !== "unknown") return false;
  try {
    return (await context.runtime.readSigns(spot.position)).length > 0;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return false;
  }
}

/**
 * The claim of a house while its parts are built: `staged` tries it, before the first stage and after each one until a sign
 * stands at its spot, and is false once the build is cancelled. `keep` grows by the sign's cells once the claim was tried; `noted` is told each record of a sign.
 */
export function claimAsBuilt(context: SkillContext, house: PlannedHouse, known: ClaimResult["claim"] | undefined, noted: (claim: NonNullable<ClaimResult["claim"]>) => void) {
  let last: ClaimResult | null = null;
  let stands = false;
  let record = known;
  const keep: Position[] = [];
  return {
    keep,
    /** The last answer of the claim; null while it was never tried. */
    get last(): ClaimResult | null { return last; },
    staged: async (): Promise<boolean> => {
      const tried = stands ? null : await claimWaiting(context, house, record);
      if (tried !== null) {
        last = tried.claim;
        stands = last !== null && house.plan.sign !== null && await signStands(context, house.plan.sign, last.status);
        keep.push(...tried.keep.filter((cell) => !keep.some((kept) => sameCell(kept, cell))));
        if (last?.claim) {
          record = last.claim;
          noted(record);
        }
      }
      return !context.signal.aborted;
    },
  };
}

/** The last try, after the final check: the claim as it then stands, told as not placed when a sign was never even tried. */
export async function claimAtEnd(context: SkillContext, house: PlannedHouse, known: ClaimResult["claim"] | undefined, before: ClaimResult | null): Promise<ClaimResult | null> {
  const tried = await claimWaiting(context, house, known);
  if (tried !== null) return tried.claim;
  if (before !== null || house.identity.owner === undefined || house.identity.dimension === undefined) return before;
  const later = house.plan.template.structure === "house" ? " It is tried again on a later visit to the house." : "";
  return { status: "failed", detail: `The sign could not be tried at the end of the build.${later}`, claim: known ?? null };
}

/** The sign a fresh house's bill adds when none is carried (the one `signToUse` picks, no crafting during construction); null: one is carried, none is ready or the read failed. */
export async function signToFetch(runtime: BotRuntime): Promise<string | null> {
  try {
    const sign = await signToUse(runtime, []);
    return sign === null || sign.carried ? null : sign.item;
  } catch {
    return null;
  }
}

/** A bill with one of the sign to fetch when one must be: the first stage's (what the refusal asks), or the house's whole one (what its result keeps). */
export function signedBill(bill: readonly MaterialCount[], sign: string | null): readonly MaterialCount[] {
  return sign === null ? bill : [...bill, { item: sign, count: 1 }];
}
