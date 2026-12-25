// The words of one sign claim as the prompts show it: where its box is, whose sign it is, and who else lives on its
// land (collaboration S4 D7). Moved out of prompt-parts.ts, which keeps the claims part itself.
import { SIGN_LINE_MAX } from "#src/actions/place-sign/contract.ts";
import { sameOwner } from "#src/world/plots.ts";
import { describeWay } from "./gathering/fetch-farther.ts";
import type { BotSnapshot, SignClaimFact } from "./runtime-client.ts";

/** The middle of a claim's box, across the ground. */
export function claimCentre(claim: SignClaimFact): { readonly x: number; readonly z: number } {
  return { x: (claim.min.x + claim.max.x) / 2, z: (claim.min.z + claim.max.z) / 2 };
}

/** Sign text as the prompt quotes it: cut to the sign's line length in characters, then JSON-quoted (it is untrusted). */
export function quotedSignText(text: string): string {
  return JSON.stringify(Array.from(text).slice(0, SIGN_LINE_MAX).join(""));
}

/** Whether a name is in a list of names, as `sameOwner` compares them (without case). */
export function sameNameIn(names: readonly string[], name: string): boolean {
  return names.some((other) => sameOwner(other, name));
}

/**
 * The other owners of a claim's land, said after the claim: `, lives with "Theo"`, `, lives with "Theo" and "Dirk"`,
 * `, lives with "Theo", "Dirk" and 2 more`. Two names at most; "" when there are none.
 */
export function livesWithText(owners: readonly string[]): string {
  if (owners.length === 0) return "";
  const names = owners.slice(0, 2).map(quotedSignText);
  const more = owners.length - names.length;
  const list = more > 0 ? `${names.join(", ")} and ${more} more` : names.join(" and ");
  return `, lives with ${list}`;
}

/**
 * One claim: what, whose, where, the sign's words and whether its owner is here, every player word inside quotes, and
 * the other owners of its land when the caller gives them (`livesWith` of the claims read).
 */
export function describeClaim(claim: SignClaimFact, snapshot: BotSnapshot, livesWith: readonly string[] = []): string {
  const owner = quotedSignText(claim.owner);
  const lines = claim.lines.filter((line) => line.trim() !== "").map(quotedSignText).join(" / ");
  const online = sameNameIn(snapshot.players.map((player) => player.username), claim.owner) ? "is online" : "is not around now";
  const pending = claim.pending ? " (its building not seen yet)" : "";
  return `${claim.kind === "structure" ? "house" : "spot"} claimed by ${owner} ${describeWay(snapshot.position, claimCentre(claim))} (sign: ${lines}; ${owner} ${online})${livesWithText(livesWith)}${pending}`;
}
