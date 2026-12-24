import { SignMemory } from "../bot-data/sign-claims.js";
import type { SignObservation } from "../bot-data/sign-observations.js";
import { setSignClaimsProvider } from "../world/claim-provider.js";
import type { Position3 } from "../world/chest-owner.js";
import type { FakeBot, FakeCell } from "./fake-bot/index.js";
import type { temporaryBotData } from "./bot-data.js";

/** The room frame for the guard tests: his door (both halves) at (0,64,-1), his wall sign and the stone behind it. Each test adds its own cells. */
export const ROOM_FRAME_CELLS: Record<string, FakeCell> = {
  "0,64,-1": { name: "oak_door", properties: { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" } },
  "0,65,-1": { name: "oak_door", properties: { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" } },
  "0,65,-2": { name: "oak_wall_sign", properties: { facing: "south", waterlogged: "false" } },
  "0,65,-3": "stone",
};

/** One claim of a door: its owner, when the bot first saw it, the cell of its sign and the lower cell of the door it names. */
export type DoorClaim = readonly [owner: string, claimedAt: string, sign: Position3, door: Position3];

/** The bot's sign memory holds one structure claim (the room's box) per entry; each sign reads its owner's name. */
export async function holdDoorClaims(data: ReturnType<typeof temporaryBotData>, bot: FakeBot, claims: readonly DoorClaim[]): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  for (const [owner, claimedAt, position, door] of claims) {
    memory.record({ dimension: "overworld", position, block: "oak_wall_sign", front: [owner, "", "", ""], back: ["", "", "", ""] },
      { owner, kind: "structure", pending: false, min: { x: 0, y: 63, z: 0 }, max: { x: 2, y: 66, z: 2 }, door }, new Date(claimedAt));
  }
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}

/** A sign of a held claim: its cell, its block (a standing or a wall sign), its front lines, the claim's door and box. */
export interface HeldClaim {
  readonly sign: { readonly x: number; readonly y: number; readonly z: number };
  readonly signBlock: string;
  /** The sign's front lines; default: the owner's name on the first line. */
  readonly front?: readonly string[];
  readonly door: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
}

/** The bot's sign memory holds `owner`'s structure claim of `claim`'s box, with its door and its sign (the sign is not written to the world). */
export async function holdClaim(data: ReturnType<typeof temporaryBotData>, bot: FakeBot, owner: string, claim: HeldClaim): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  const sign: SignObservation = { dimension: "overworld", position: claim.sign, block: claim.signBlock, front: claim.front ?? [owner, "", "", ""], back: ["", "", "", ""] };
  memory.record(sign, { owner, kind: "structure", pending: false, min: claim.min, max: claim.max, door: claim.door }, new Date("2026-12-23T10:00:00.000Z"));
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}

/** The bot's sign memory holds `owner`'s claim of the room: its structure (x 0-2, y 63-66, z 0-2), its door and the sign beside it. */
export async function holdRoomClaim(data: ReturnType<typeof temporaryBotData>, bot: FakeBot, owner: string): Promise<void> {
  await holdDoorClaims(data, bot, [[owner, "2026-12-23T10:00:00.000Z", { x: 0, y: 65, z: -2 }, { x: 0, y: 64, z: -1 }]]);
}

/** The block of a standing sign, set at the position `holdStandingSignClaim` claims from. */
export const STANDING_SIGN: FakeCell = { name: "oak_sign", properties: { rotation: "0", waterlogged: "false" } };

/**
 * The bot's sign memory holds `owner`'s claim from a standing sign at `sign`: the column one row each way, no door (a
 * claim the sign watch writes always has one). It guards the block under the sign once the sign's block stands there.
 */
export async function holdStandingSignClaim(data: ReturnType<typeof temporaryBotData>, bot: FakeBot, sign: { x: number; y: number; z: number }, owner: string): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  const position = { x: sign.x, y: sign.y, z: sign.z };
  memory.record({ dimension: "overworld", position, block: "oak_sign", front: [owner, "", "", ""], back: ["", "", "", ""] },
    { owner, kind: "structure", pending: false, min: { ...position, y: position.y - 1 }, max: { ...position, y: position.y + 1 }, door: null }, new Date("2026-12-23T10:00:00.000Z"));
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}
