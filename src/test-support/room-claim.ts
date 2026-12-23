import type { SignClaim } from "../world/sign-claim.js";

/** A structure claim of a 3 by 4 by 3 room at the origin, its door on the north side, owned by `owner`. */
export const roomClaim = (owner: string): SignClaim => ({
  owner, kind: "structure", pending: false, min: { x: 0, y: 63, z: 0 }, max: { x: 2, y: 66, z: 2 }, door: { x: 0, y: 64, z: -1 },
});
