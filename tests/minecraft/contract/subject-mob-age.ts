// A summoned young animal: the age the contract subjects accept, as `/summon` data on a real server and as client metadata on the fake.
import type { Bot } from "mineflayer";

/** The animals whose age the server keeps in `Age` and whose client metadata has a `baby` flag: cow and sheep measured (`animal-shear-milk`, facts `animal-farm.md` G8), chicken **(unverified)** until the b1 young trial runs on the real server; a mob with another young marker (a zombie's `IsBaby`) is refused. */
const AGE_BACKED = ["chicken", "cow", "sheep"];
/** `/summon` data of a young animal: the age counts up from -24000 ticks to adult. */
export const BABY_SNBT = "{Age:-24000}";

/** Translate an explicit young age to its registered client metadata, refusing a request the subjects cannot honour before anything is sent. */
export function babyMetadata(bot: Bot, name: string, nbt?: string, options?: { readonly age: "baby" }): { metadata?: Record<number, boolean> } {
  if (nbt !== undefined && options !== undefined) throw new Error("summonMob: raw SNBT and age cannot be combined");
  if (options === undefined) return {};
  if (!AGE_BACKED.includes(name)) throw new Error(`summonMob: baby age is unverified for ${name}`);
  const index = bot.registry.entitiesByName[name]?.metadataKeys?.indexOf("baby") ?? -1;
  if (index < 0) throw new Error(`summonMob: ${name} has no baby metadata`);
  return { metadata: { [index]: true } };
}
