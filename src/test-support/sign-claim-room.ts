import { SignMemory } from "../bot-data/sign-claims.js";
import type { SignObservation } from "../bot-data/sign-observations.js";
import { setSignClaimsProvider } from "../world/claim-provider.js";
import type { FakeBot, FakeCell } from "./fake-bot/index.js";
import type { temporaryBotData } from "./bot-data.js";

/** Theo's sign: the wall sign at (0,65,-2) facing south, on the stone at (0,65,-3). */
const ROOM_SIGN: SignObservation = {
  dimension: "overworld", position: { x: 0, y: 65, z: -2 }, block: "oak_wall_sign", front: ["Theo", "", "", ""], back: ["", "", "", ""],
};

/** The room frame for the guard tests: his door (both halves) at (0,64,-1), his wall sign and the stone behind it. Each test adds its own cells. */
export const ROOM_FRAME_CELLS: Record<string, FakeCell> = {
  "0,64,-1": { name: "oak_door", properties: { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" } },
  "0,65,-1": { name: "oak_door", properties: { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" } },
  "0,65,-2": { name: "oak_wall_sign", properties: { facing: "south", waterlogged: "false" } },
  "0,65,-3": "stone",
};

/** The bot's sign memory holds `owner`'s claim of the room: its structure (x 0-2, y 63-66, z 0-2), its door and the sign beside it. */
export async function holdRoomClaim(data: ReturnType<typeof temporaryBotData>, bot: FakeBot, owner: string): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  memory.record(ROOM_SIGN, { owner, kind: "structure", pending: false, min: { x: 0, y: 63, z: 0 }, max: { x: 2, y: 66, z: 2 }, door: { x: 0, y: 64, z: -1 } }, new Date("2026-12-23T10:00:00.000Z"));
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}
