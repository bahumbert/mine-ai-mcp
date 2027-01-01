/** Whether a stored seen row is still there (spec D5): a farm or pen by the world, a home or box by its signs and claims. */
import type { Bot } from "mineflayer";
import { isOwnClaim, type StoredClaim, type StoredSign } from "../bot-data/sign-claims.js";
import { cellKey } from "../utils/index.js";
import { sameOwner } from "./plots.js";
import type { BlockCorner, ProtectedRegion } from "./protected-regions.js";
import { signOwner, signStandsBeside } from "./sign-claim.js";
import { holdsPenRing, holdsTilledSoil } from "./zone-ground.js";
import { FREE_HOUSE_LABEL, isSameBox, type ZonePlot } from "./zone-plot.js";

/** A free house's sign: line 1 empty, another line written (spec D3). */
export function isFreeHouseSign({ front }: StoredSign): boolean {
  const [first = "", ...rest] = front;
  return first.trim() === "" && rest.some((line) => line.trim() !== "");
}

/** What the seen rows' homes and boxes are judged against. */
export interface SignEvidence {
  readonly claims: readonly StoredClaim[];
  readonly signs: readonly StoredSign[];
  readonly signed: readonly ZonePlot[];
  readonly self: string;
}

/** Whether a remembered sign passing `names` stands beside the door, its claim naming no other door. */
function signStandsAt(door: BlockCorner, { claims, signs }: SignEvidence, names: (sign: StoredSign) => boolean): boolean {
  const namesAnotherDoor = ({ position }: StoredSign): boolean =>
    claims.some((claim) => claim.door !== null && cellKey(claim.sign) === cellKey(position) && cellKey(claim.door) !== cellKey(door));
  return signs.some((sign) => names(sign) && signStandsBeside(door, sign.position) && !namesAnotherDoor(sign));
}

/** Whether the sign's front names that owner. */
const frontNames = ({ front }: StoredSign, owner: string): boolean => sameOwner(signOwner(front) ?? "", owner);

/** The other owner a home at this door is signed for: one whose remembered sign stands beside it, claim or not (spec D7). */
export function doorSigner(door: BlockCorner, owner: string, evidence: SignEvidence): string | null {
  const signed = !sameOwner(owner, evidence.self) && signStandsAt(door, evidence, (sign) => frontNames(sign, owner));
  return signed ? owner : null;
}

/** Whether the claim the pass would write for a box's door, not pending, has other corners: the room changed (spec D5). */
function isBoxOutgrown(row: ProtectedRegion, door: BlockCorner, signed: readonly ZonePlot[]): boolean {
  const home = signed.find((plot) => cellKey(plot.centre) === cellKey(door) && plot.signer !== null && sameOwner(plot.signer, row.owner));
  const claim = home?.write?.claim;
  return claim?.claimBox != null && !claim.pending && !isSameBox(row, claim.claimBox);
}

/** Whether the signs and claims no longer give a seen home, free house or plain box its row (spec D5). */
function isSignLost(row: ProtectedRegion, door: BlockCorner, evidence: SignEvidence): boolean {
  // A sign of the bot's own on the door naming the owner: it is building there for them (spec D3).
  const ownSign = evidence.claims.some((claim) =>
    claim.door !== null && cellKey(claim.door) === cellKey(door) && sameOwner(claim.owner, row.owner) && isOwnClaim(claim, evidence.self));
  if (ownSign) return true;
  if (row.label === FREE_HOUSE_LABEL) return !signStandsAt(door, evidence, isFreeHouseSign);
  // A sign read again (read_signs) has its new text before its claim is computed again. The adds come from the claim, so
  // the row stays while either names the owner: dropping it would add it back on every pass.
  const namesOwner = (sign: StoredSign): boolean =>
    frontNames(sign, row.owner)
    || evidence.claims.some((claim) => cellKey(claim.sign) === cellKey(sign.position) && sameOwner(claim.owner, row.owner));
  if (!signStandsAt(door, evidence, namesOwner)) return true;
  return row.plot === undefined && isBoxOutgrown(row, door, evidence.signed);
}

/** Whether a seen row is no longer there (spec D5): a farm or pen by the world, a home or box by its signs. */
export function isGone(bot: Bot, row: ProtectedRegion, evidence: SignEvidence): boolean {
  if (row.plot?.kind === "farm") return !holdsTilledSoil(bot, row, row.plot.centre.y);
  if (row.plot?.kind === "pen") return !holdsPenRing(bot, row, row.plot.centre.y);
  const door = row.plot?.centre ?? row.door;
  // A plain box that kept no door has nothing to be judged by.
  return door !== undefined && isSignLost(row, door, evidence);
}
