// Another owner's chest and the take grant on it, on the use_container scene: the claim, the refusal text and the grant rows.
import type { Bot } from "mineflayer";
import test, { type TestContext } from "node:test";
import { setGrant } from "../bot-data/index.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import type { SignObservation } from "../bot-data/sign-observations.js";
import { setSignClaimsProvider } from "../world/claim-provider.js";
import type { SignClaim } from "../world/sign-claim.js";
import type { ContainerStack } from "./fake-bot/index.js";
import { roomClaim } from "./room-claim.js";
import type { scene } from "./use-container-scene.js";

type SceneData = ReturnType<typeof scene>["data"];

export const THEO_SIGN: SignObservation = {
  dimension: "overworld", position: { x: 0, y: 65, z: -2 }, block: "oak_sign",
  front: ["Theo", "", "", ""], back: ["", "", "", ""],
};
export const SEEN = new Date("2026-12-23T10:00:00.000Z");

/** The text of a refusal of Theo's chest at CELL, the owner line `owner`. */
export const notYours = (owner: string) => `the chest at 1 64 1 is ${JSON.stringify(owner)}'s, not yours: ask them (ask_chest) and wait for their yes`;
/** The refusal of a put or an organize in Theo's chest at CELL. */
export const NOT_PUT = 'the chest at 1 64 1 is "Theo"\'s, not yours: nothing is put in it or sorted; use a chest of your own, or give them the items';
export const errorOf =(result: { readonly status: string; readonly error?: string }) => result.error;

/** The bot's sign memory holds `owner`'s room: the rows are read on the store, so the memory answers before the call. */
export async function claimsHeldBy(data: SceneData, bot: Bot, owner: string, claim: SignClaim = roomClaim(owner), sign: SignObservation = THEO_SIGN): Promise<void> {
  const memory = new SignMemory(data, bot.username);
  memory.record(sign, claim, SEEN);
  await memory.settled();
  setSignClaimsProvider(bot, () => memory);
}

/** The scene's clock (`testDependencies.now`) and a grant end an hour after it. */
export const GRANT_NOW = Date.parse("2026-08-24T00:00:00.000Z");
const GRANT_END = GRANT_NOW + 60 * 60_000;
/** Eight bread in the chest at CELL: the stock the grant tests take from. */
export const BREAD: readonly ContainerStack[] = [{ slot: 0, name: "bread", count: 8 }];
export const WITHDRAW_BREAD = (count: number) => ({ operation: "withdraw" as const, x: 1, y: 64, z: 1, items: [{ itemName: "bread", count }] });

/** `owner` grants the bot `items` to take from its chests (the take operation, until an hour after `GRANT_NOW`). */
export function takeGrant(data: SceneData, bot: Bot, owner: string, items: readonly { itemName: string; count: number }[]) {
  return setGrant(data, bot.username, owner, "take", items, GRANT_END);
}

/** A grant case runs at the server's two tick rates (test-writing T4), each as its own test: the name gets the rate after it. */
export function atEachRate(name: string, body: (t: TestContext, ticksPerSecond: number) => Promise<void>): void {
  for (const ticksPerSecond of [20, 10]) test(`${name}, at ${ticksPerSecond} tps`, (t) => body(t, ticksPerSecond));
}
