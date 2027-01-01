// The claim_house step (collaboration S3 D6): the free house behind a door becomes the bot's home. The run can be cut
// anywhere: the claim note keeps what it began, and the same step finishes it.
import { placeSignOutcomes } from "../../../src/actions/place-sign/contract.ts";
import { PLACEMENT_REFUSED_END } from "../../../src/world/protected-regions.ts";
import { signOwner, signStandsBeside } from "../../../src/world/sign-claim.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { Facing } from "../building/blueprint.ts";
import { templateOfHouse } from "../building/templates.ts";
import { sameCentre } from "../land/plots.ts";
import { protectHouseBox, protectPlot } from "../land/reserve.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { areaKey, parsePlaceSign, type Position, type SignReading } from "../runtime-client.ts";
import { claimAtDoorQuery } from "../runtime-signs.ts";
import { observedAttachment } from "../skills/claim-sign.ts";
import { isHomeHouse, rememberFormerHome } from "../skills/set-home.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { walkKeeping } from "../walks.ts";
import { readClaimFacts } from "./claim-facts.ts";
import { isDoorRow, releaseRow } from "./land.ts";
import { moveHome } from "./move.ts";
import { claimOffered, doorRule, type ClaimFacts } from "./offer.ts";
import type { FreeHouseNote } from "./places-note.ts";

/** What the run reads and keeps of the bot's memory, beside the step's context. */
export interface HouseClaimKeep {
  readonly memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "building" | "villageFree" | "villageClaim" | "memorize">;
  readonly log: (line: string) => void;
}

/** How close to the door the walk goes: its sign is then loaded and known. */
const WALK_RANGE = 3;
/** The distance the signs round the bot are read within, once it stands at the door. */
const SIGN_READ_RANGE = 8;

const STOPPED: SkillResult = { status: "stopped" };
const failed = (detail: string): SkillResult => ({ status: "failed", detail });

/** One claim: the step's context, the door and, once known, what is written of the house there. */
interface Claim {
  readonly context: SkillContext;
  readonly keep: HouseClaimKeep;
  readonly self: string;
  readonly dimension: string;
  readonly door: Position;
}

/** The sign the claim writes on or finds its own name on, and what it is made of. */
interface DoorSign {
  readonly sign: SignReading;
  /** Line 1 names the bot already: nothing is left to write. */
  readonly mine: boolean;
}

/** The corners of a claimed house's protected box. */
interface Room {
  readonly min: Position;
  readonly max: Position;
}

/**
 * Makes the free house behind `door` the bot's home, or says why not and what to do. A claim its village votes on asks
 * the members with `say` instead, and the body is not taken.
 */
export async function claimFreeHouse(context: SkillContext, door: Position, say?: string): Promise<SkillResult> {
  const keep = context.houseClaim;
  if (keep === undefined) return failed("claim_house cannot run here: choose other work.");
  const self = context.self ?? "";
  const { dimension } = await context.runtime.status();
  const pendingMover = (context.villageMove?.pendingMove() ?? null) !== null;
  const votes = context.villageMove?.claimVotes;
  // Read again here: a door offered when the step was chosen may be gone.
  const facts = await readClaimFacts({ memory: keep.memory, self, dimension, pendingMover, query: (sql) => context.runtime.queryBotData(sql), world: context.runtime, log: keep.log, ...(votes !== undefined && { votes: votes.facts() }) });
  if (context.signal.aborted) return STOPPED;
  const refusal = doorRefusal(facts, door);
  if (refusal !== null) return refusal;
  if (votes === undefined || doorRule(facts, door) !== "vote") return atDoor({ context, keep, self, dimension, door });
  const answer = await votes.ask(door, say);
  // A stopped step tells nothing: a result that came meanwhile stays to be told.
  if (context.signal.aborted) return STOPPED;
  if ("refused" in answer) return { status: "failed", detail: answer.refused, mend: true };
  votes.told(answer.told);
  return { status: "done", detail: answer.told, told: true };
}

/** The answer of a door that is not one to claim now, else null. A claim begun comes before every other door. */
function doorRefusal(facts: ClaimFacts, door: Position): SkillResult | null {
  if (claimOffered(facts).some((offered) => sameCentre(offered, door))) return null;
  if (facts.claimDoor !== null) {
    const { x, y, z } = facts.claimDoor;
    return failed(`your claim of the house at ${placeText(facts.claimDoor)} is unfinished: claim_house with "x":${x},"y":${y},"z":${z} finishes it`);
  }
  const rule = doorRule(facts, door);
  // The members' no is the answer of the claim (spec S4 D5): told, no failed step.
  if (typeof rule !== "string") return rule.voted === true ? { status: "done", detail: rule.no, told: true } : failed(rule.no);
  return failed(facts.realHouseOnLand
    ? "you have a house of your own on the village land already: do something else"
    : `no house is offered to you at ${placeText(door)}: send a door the claim_house line names, or choose other work`);
}

/** The run from the walk on: the sign is read, the claim noted and written, then the house made the bot's. */
async function atDoor(claim: Claim): Promise<SkillResult> {
  const { context, door } = claim;
  const walked = await walkKeeping(context, door, "Walk to the house I am claiming.", { items: [], reserve: [], scaffold: [] }, [], WALK_RANGE);
  if (context.signal.aborted) return STOPPED;
  if (walked.status !== "succeeded") return failed(`could not reach the house at ${placeText(door)}: ${walked.error ?? walked.status}; send claim_house again`);
  const found = await signAtDoor(claim);
  if (context.signal.aborted) return STOPPED;
  if (typeof found === "string") return failed(found);
  const house = await houseToClaim(claim, found.sign);
  if (context.signal.aborted) return STOPPED;
  await keepClaim(claim.keep, house);
  if (context.signal.aborted) return STOPPED;
  const attach = await observedAttachment(context.runtime, found.sign) ?? "ground";
  const refused = found.mine ? null : await writeName(claim, house, found.sign, attach);
  if (refused !== null) return refused;
  return settleIn(claim, house, { position: found.sign.position, facing: house.facing, attach, placed: true });
}

/**
 * The sign by the door the claim goes on: one that names the bot, else one whose line 1 is empty (with words before a
 * blank one). Else what the step answers: another's name ends the claim, and so does a door with no sign.
 */
async function signAtDoor(claim: Claim): Promise<DoorSign | string> {
  const { context, door, self } = claim;
  const beside = (await context.runtime.readSigns(SIGN_READ_RANGE)).filter((sign) => signStandsBeside(door, sign.position));
  const known = beside.filter((sign) => sign.known);
  const taker = known.map((sign) => signOwner(sign.front)).find((owner) => owner !== null && !sameOwner(owner, self));
  if (taker !== undefined && taker !== null) {
    await endTaken(claim);
    return `${JSON.stringify(taker)} has taken it: choose other work`;
  }
  const mine = known.find((sign) => signOwner(sign.front) !== null);
  if (mine !== undefined) return { sign: mine, mine: true };
  if (known.length < beside.length) return "the sign at the door could not be read: send claim_house again";
  const written = (sign: SignReading) => sign.front.some((line) => line !== "");
  const free = known.find(written) ?? known[0];
  if (free !== undefined) return { sign: free, mine: false };
  // A free house it was told of and has not begun to claim: its builder's sign is still to come.
  const begun = claim.keep.memory.villageClaim;
  const unsigned = begun !== null && sameCentre(begun.door, door) ? undefined : knownHouse(claim);
  await endClaim(claim);
  if (unsigned !== undefined) return `${unsigned.builder} has not written the sign of the house at ${placeText(door)} yet: send claim_house there later, or choose other work`;
  return `no sign stands at the door at ${placeText(door)}: there is nothing to claim there; choose other work`;
}

/** Another has the house: the claim begun ends, and it is no free house any more. */
async function endTaken(claim: Claim): Promise<void> {
  const house = knownHouse(claim);
  // A player's house noted by this claim names the bot as its builder: the bot ends no free house of its own there.
  if (house !== undefined && !sameOwner(house.builder, claim.self)) claim.context.villageMove?.freeHouses?.gone(claim.door, house.builder);
  await endClaim(claim);
}

/** Ends the claim begun at this door, if one is noted; one noted for another door (another dimension) stays. */
async function endClaim({ keep, door }: Claim): Promise<void> {
  const begun = keep.memory.villageClaim;
  if (begun !== null && sameCentre(begun.door, door)) await keepClaim(keep, null);
}

/** What the bot knows of the house at the door: the claim it began, else the free house it was told of. */
function knownHouse({ keep, self, door, dimension }: Claim): FreeHouseNote | undefined {
  const { villageClaim, villageFree } = keep.memory;
  const others = villageFree.houses.filter((house) => !sameOwner(house.builder, self));
  return [...(villageClaim === null ? [] : [villageClaim]), ...others]
    .find((house) => sameCentre(house.door, door) && (house.dimension === undefined || sameDimension(house.dimension, dimension)));
}

/** The house the claim note keeps: as known; a player's, of which nothing was told, has no template and its door alone. */
async function houseToClaim(claim: Claim, sign: SignReading): Promise<FreeHouseNote> {
  const { context, self, door, dimension } = claim;
  return knownHouse(claim) ?? { builder: self, door, facing: await sideOfDoor(context.runtime, door, sign.position), min: door, max: door, materials: {}, dimension };
}

/** Notes the claim begun, or with null that there is none, for this brain and the next. */
async function keepClaim({ memory }: HouseClaimKeep, house: FreeHouseNote | null): Promise<void> {
  memory.villageClaim = house;
  await memory.memorize({ kind: "claim", claim: house });
}

/** What it is called: its template's kind, a player's simply a house. */
const houseKind = (house: FreeHouseNote): string => (house.template === undefined ? undefined : templateOfHouse(house)?.kind) ?? "house";

/** Writes the bot's name and its words over the free sign; null once the server confirmed them, else the step's answer. */
async function writeName(claim: Claim, house: FreeHouseNote, sign: SignReading, attach: "ground" | "wall"): Promise<SkillResult | null> {
  const { context, self } = claim;
  const partner = context.villageMove?.pendingMove()?.partner;
  const what = partner === undefined ? houseKind(house) : `${houseKind(house)}, living with ${partner}`;
  const words = await context.signLines?.({ occasion: "claim", owner: self, what }, context.signal).catch(() => []) ?? [];
  const outcome = await context.body.act("place_sign", { ...sign.position, facing: house.facing, attach, lines: [self, ...words].slice(0, 4), claim_free: true }, "Write my name on the free house's sign.", { signal: context.signal });
  if (context.signal.aborted || outcome.status === "cancelled") return STOPPED;
  if (outcome.code === "PLACE_SIGN_CELL_TAKEN") return refusedCell(claim);
  // No editor (a waxed sign opens none) and a cell another's region protects are refused every time: the claim ends and
  // no other free door waits on it. A click that never went out has the no-editor code too, and keeps the claim.
  if (outcome.error === placeSignOutcomes.noEditor || outcome.error?.endsWith(PLACEMENT_REFUSED_END) === true) {
    await endClaim(claim);
    return failed(`your name cannot be written on the sign of the house at ${placeText(claim.door)}, choose other work or another house: ${outcome.error}`);
  }
  const confirmed = outcome.result !== undefined && parsePlaceSign(outcome.result).sign?.confirmed === true;
  return outcome.status === "succeeded" && confirmed ? null : failed(`your name is not confirmed on the sign: ${outcome.error ?? "no answer"}; send claim_house again`);
}

/** The cell refused the write: another's name, or a sign changed or gone while it was written. The signs say which. */
async function refusedCell(claim: Claim): Promise<SkillResult> {
  const found = await signAtDoor(claim);
  if (claim.context.signal.aborted) return STOPPED;
  return failed(typeof found === "string" ? found : "the sign changed while your name was written: send claim_house again");
}

/**
 * The house is the bot's once its sign names it: the builder's row at the door is released, its own home plot and box are
 * reserved, the house becomes its home, and the move, the claim and the free house end.
 */
async function settleIn(claim: Claim, house: FreeHouseNote, sign: NonNullable<NonNullable<KnownPlace["house"]>["claim"]>): Promise<SkillResult> {
  const { context, door } = claim;
  const kept = await releaseDoorRows(claim);
  if (context.signal.aborted) return STOPPED;
  if (kept !== null) return failed(`the builder's plot there is not released: ${kept}; send claim_house again`);
  // A player's house has no template: its box is the room the claim read behind the door.
  const room = house.template === undefined ? await claimedRoom(claim) : house;
  if (context.signal.aborted) return STOPPED;
  const notes = await reserveHouse(claim, house, room);
  if (context.signal.aborted) return STOPPED;
  const facing = house.template === undefined && room !== null ? faceOfRoom(door, room) ?? house.facing : house.facing;
  await moveIn(claim, { ...house, facing }, room, sign);
  context.villageMove?.moveDone(door);
  context.villageMove?.freeHouses?.claimed(door, house.template === undefined ? undefined : house.builder);
  await keepClaim(claim.keep, null);
  return { status: "done", detail: [`this house is your home now, door ${placeText(door)}: its sign names you`, ...notes].join("; ") };
}

/** Releases the village rows at the door (the builder's plot of the free house); the store's refusal, else null. */
async function releaseDoorRows({ context, door, dimension }: Claim): Promise<string | null> {
  const areas = context.areas ?? [];
  const atDoor = areas.filter((area) => area.village === true && area.seen !== true && (area.dimension === undefined || sameDimension(area.dimension, dimension)) && isDoorRow(area, door));
  for (const area of atDoor) {
    const refused = await releaseRow({ runtime: context.runtime, areas }, area);
    if (refused !== null || context.signal.aborted) return refused;
  }
  return null;
}

/** The room behind the door as the bot's own claim read it; null for a claim of the ground around the sign alone. */
async function claimedRoom({ context, self, door, dimension }: Claim): Promise<Room | null> {
  const [row] = await context.runtime.queryBotData(claimAtDoorQuery(self, dimension, door));
  if (row === undefined || row[0] !== "structure") return null;
  const [, minX, minY, minZ, maxX, maxY, maxZ] = row.map(Number);
  return { min: { x: minX!, y: minY!, z: minZ! }, max: { x: maxX!, y: maxY!, z: maxZ! } };
}

/** Reserves the bot's own home plot and the house's box; returns what the result must say of what is not reserved. */
async function reserveHouse({ context, self, door }: Claim, house: FreeHouseNote, room: Room | null): Promise<string[]> {
  const what = houseKind(house);
  const reserved = await protectPlot(context, "home", door, what, `Keep my home plot of the ${what} I claimed.`, self);
  // Read before the house is made the home: the old one is left with nothing to empty it by (`oldLand` needs a home plot).
  const left = (context.home?.() ?? null) === null ? [] : ["move_things cannot empty your old house"];
  const noPlot = "refused" in reserved ? [`no home plot was reserved: ${reserved.refused} (the claim stands without one, nothing is to be chosen again)`, ...left] : [];
  if (context.signal.aborted) return noPlot;
  const unboxed = "no closed room was found behind the door, so its walls are not protected by a box";
  if (room === null) return [...noPlot, `${"refused" in reserved ? "nothing of the house is protected" : "only your home plot is reserved"}: ${unboxed}`];
  const { outcome } = await protectHouseBox(context, reserved, { min: room.min, max: room.max }, what, `Keep my ${what} I claimed.`, self);
  return outcome.status === "failed" ? [...noPlot, `the house is not protected by a box: ${outcome.error}`] : noPlot;
}

/** The claimed house is remembered as its own and made the home, as a move's house is. */
async function moveIn({ context, self, door, dimension }: Claim, house: FreeHouseNote, room: Room | null, sign: NonNullable<NonNullable<KnownPlace["house"]>["claim"]>): Promise<void> {
  const template = house.template === undefined ? undefined : templateOfHouse(house);
  const record: HomeRecord["house"] = {
    ...(house.template !== undefined && { template: house.template }),
    ...(template !== undefined && template.classic === undefined && { family: template.family }),
    ...(house.size !== undefined && { size: house.size }),
    ...(house.style !== undefined && { style: house.style }),
    door, facing: house.facing, materials: house.materials,
    ...(house.shapes !== undefined && { shapes: house.shapes }),
    ...(house.plainRoles !== undefined && { plainRoles: house.plainRoles }),
    owner: self, dimension, claim: sign,
  };
  const name = `the ${houseKind(house)} you claimed`;
  const previous = context.home?.() ?? null;
  if (previous !== null && !isHomeHouse(previous, door, dimension)) rememberFormerHome(context, previous);
  await moveHome(context, { name, door, facing: house.facing, dimension, min: room?.min ?? door, max: room?.max ?? door, house: record });
  context.remember?.({ name, detail: `door ${door.x} ${door.y} ${door.z} facing ${house.facing}`, own: true, house: record });
}

/** The face of the room its door stands in, which the house faces; null for a door in no face of it. */
function faceOfRoom(door: Position, { min, max }: Room): Facing | null {
  if (door.z === max.z) return "south";
  if (door.z === min.z) return "north";
  if (door.x === max.x) return "east";
  return door.x === min.x ? "west" : null;
}

/**
 * The side of the door its sign stands on: a sign hangs outside, so the house faces that way. A sign a block to a side
 * and a block ahead names two sides: the wall the door stands in, solid on both sides of it, tells which.
 */
async function sideOfDoor(runtime: SkillContext["runtime"], door: Position, sign: Position): Promise<Facing> {
  const diagonal = sign.x !== door.x && sign.z !== door.z;
  if (sign.z !== door.z && !(diagonal && await wallRunsAlongZ(runtime, door))) return sign.z > door.z ? "south" : "north";
  return sign.x >= door.x ? "east" : "west";
}

async function wallRunsAlongZ(runtime: SkillContext["runtime"], { x, y, z }: Position): Promise<boolean> {
  const { blocks, kinds } = await runtime.blocksIn({ x, y, z: z - 1 }, { x, y, z: z + 1 });
  return [z - 1, z + 1].every((side) => kinds[blocks.get(areaKey(x, y, side)) ?? ""]?.solid === true);
}
