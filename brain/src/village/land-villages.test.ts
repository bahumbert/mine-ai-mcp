// Seeded villages of 2 to 4 bots, small and normal homes placed where the move's site search puts them, signs and cards
// arriving in any order: every member ends with the same land, the others held at their true size and every farm held.
import assert from "node:assert/strict";
import test from "node:test";
import { plotPlaces } from "../land/places.ts";
import { protectPlot } from "../land/reserve.ts";
import type { Position } from "../runtime-client.ts";
import { landBoxes, onVillageLand, villageLand, villageMembers, writeMemberHouses } from "./land.ts";
import { claimAt, DIM, homeAt, villager, World, type Villager } from "./village-fixtures.test.ts";

const NAMES = ["Ayla", "Dirk", "Tom", "Una"];
/** A newcomer's status passes: acts in the order given, or shuffled and cut short. */
const PASSES = { settled: 3, atEnd: 4 };

/** A linear congruential generator, so a failing village is one seed to replay. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
  for (let skip = 0; skip < 5; skip += 1) next();
  return next;
}

interface Member { readonly bot: Villager; readonly small: boolean; readonly door: Position }

/** The bot reads `member`'s sign, as a read of the signs before a decision does. */
async function seesSign(bot: Villager, member: Member): Promise<void> {
  if (!bot.memory.claims.some((claim) => claim.owner === member.bot.name)) bot.memory.claims.push(claimAt(member.bot.name, member.door));
  const writer = { runtime: bot.runtime, areas: bot.memory.areas, self: bot.name, dimension: DIM, kin: bot.controller.kinHomes(), log: () => {} };
  await writeMemberHouses(writer, bot.memory.claims, bot.memory.home, []);
}

/** Every member reads every other's sign, tells its card and runs a status, `rounds` times; `shuffled` mixes and cuts each round. */
async function settle(members: readonly Member[], rounds: number, random: () => number, shuffled: boolean): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    const acts = members.flatMap(({ bot }) => [
      ...members.filter((other) => other.bot !== bot).map((other) => () => seesSign(bot, other)),
      async () => { bot.controller.tellMembers(); },
      () => bot.controller.atStatus(bot.snapshot()),
    ]);
    if (shuffled) for (let at = acts.length - 1; at > 0; at -= 1) { const to = Math.floor(random() * (at + 1)); [acts[at], acts[to]] = [acts[to]!, acts[at]!]; }
    for (const act of acts.slice(0, shuffled ? Math.ceil(acts.length * random()) : acts.length)) await act();
  }
}

/** The bot reserves its home plot on `door` and has its signed home there. */
async function settlesIn(bot: Villager, door: Position, small: boolean, moved: boolean): Promise<void> {
  const plot = await protectPlot({ runtime: bot.runtime, areas: bot.memory.areas }, "home", door, "house", "home", bot.name, { small: small ? true : undefined });
  assert.ok(!("refused" in plot), `${bot.name}'s own plot`);
  const signed = homeAt(door);
  bot.memory.home = { ...signed, ...(moved && { moved: true as const }), house: { ...signed.house, ...(small && { starter: true }) } };
  if (moved) bot.controller.moveDone(door);
}

/** `bot` agrees to move beside one of the members and takes a site the search offers beside its land; null when there is none. */
async function movesIn(bot: Villager, small: boolean, members: readonly Member[], random: () => number): Promise<Member | null> {
  const host = members[Math.floor(random() * members.length)]!;
  const at = new Date().toISOString();
  bot.controller.load({ pending: { partner: host.bot.name, role: "mover", door: host.door, at, from: null }, refusedBy: null });
  host.bot.controller.load({ pending: { partner: bot.name, role: "host", door: host.door, at }, refusedBy: null });
  host.bot.controller.told([bot.name]);
  await bot.controller.atStatus(bot.snapshot());
  const rows = bot.memory.areas;
  const hostRow = rows.find((area) => area.owner === host.bot.name && area.plot?.kind === "home");
  assert.ok(hostRow?.plot, `${bot.name} holds its host's row`);
  const spots = plotPlaces("home", villageLand(rows, bot.name, DIM, hostRow.plot.centre), rows, { x: 40, y: 64, z: 0 }, bot.name).flatMap((place) => place.spots);
  if (spots.length === 0) return null;
  const spot = spots[Math.floor(random() * spots.length)]!;
  const door = { x: spot.x, y: 64, z: spot.z };
  await settlesIn(bot, door, small, true);
  return { bot, small, door };
}

/** A farm of the member's own beside its land, at one of the spots the search offers; null when there is none. */
async function farms({ bot, door }: Member, random: () => number): Promise<{ readonly owner: string; readonly centre: Position } | null> {
  const own = villageLand(bot.memory.areas, bot.name, DIM, door).filter((plot) => bot.memory.areas.some((area) => area.regionId === plot.regionId && area.owner === bot.name));
  const spots = plotPlaces("farm", own, bot.memory.areas, door, bot.name).flatMap((place) => place.spots);
  if (spots.length === 0) return null;
  const spot = spots[Math.floor(random() * spots.length)]!;
  const centre = { x: spot.x, y: 64, z: spot.z };
  const made = await protectPlot({ runtime: bot.runtime, areas: bot.memory.areas }, "farm", centre, "farm", "farm", bot.name);
  assert.ok(!("refused" in made), `${bot.name}'s own farm`);
  return { owner: bot.name, centre };
}

/** What differs between the members' pictures of the village. */
function differences(members: readonly Member[], made: readonly { readonly owner: string; readonly centre: Position }[]): string[] {
  const picture = ({ bot, door }: Member) => landBoxes(bot.memory.areas, bot.name, DIM, door).map((box) => `${box.min.x},${box.min.z}..${box.max.x},${box.max.z}${box.house ? "h" : ""}`).sort().join(" | ");
  return members.flatMap((member) => {
    const { bot, door } = member;
    const others = members.filter((other) => other !== member);
    const found: string[] = [];
    if (picture(member) !== picture(members[0]!)) found.push(`land of ${bot.name} ${picture(member)} != ${picture(members[0]!)}`);
    if (villageMembers(bot.memory.areas, bot.name).sort().join() !== others.map((other) => other.bot.name).sort().join()) found.push(`${bot.name} members ${villageMembers(bot.memory.areas, bot.name).join()}`);
    if (!onVillageLand(bot.memory.areas, bot.name, DIM, door)) found.push(`${bot.name} off the land`);
    for (const other of others) {
      const row = bot.memory.areas.find((area) => area.owner === other.bot.name && area.plot?.kind === "home");
      if (row === undefined || ((row.max.x - row.min.x) / 2 === 4) !== other.small) found.push(`${bot.name} holds ${other.bot.name}'s home wrong`);
    }
    for (const farm of made) if (!bot.memory.areas.some((area) => area.plot?.kind === "farm" && area.owner === farm.owner && area.plot.centre.x === farm.centre.x && area.plot.centre.z === farm.centre.z)) found.push(`${bot.name} lacks ${farm.owner}'s farm`);
    return found;
  });
}

/** One village of `size` bots from `seed`, each with a farm: what differs between them, or the bot no site search found a spot for. */
async function village(seed: number, size: number): Promise<string[]> {
  const random = seeded(seed);
  const world = new World(NAMES.slice(0, size));
  const rates = Object.fromEntries(world.names.map((name) => [name, 70]));
  const bots = world.names.map((name) => villager(world, name, { rates }));
  const members: Member[] = [];
  for (const bot of bots) {
    const small = random() < 0.5;
    if (members.length === 0) {
      const door = { x: 0, y: 64, z: 0 };
      await settlesIn(bot, door, small, false);
      members.push({ bot, small, door });
      continue;
    }
    const member = await movesIn(bot, small, members, random);
    if (member === null) return [`no spot for ${bot.name}`];
    members.push(member);
    await settle(members, 1 + Math.floor(random() * 2), random, true);
    await settle(members, PASSES.settled, random, false);
  }
  await settle(members, PASSES.atEnd, random, false);
  const made: { readonly owner: string; readonly centre: Position }[] = [];
  for (const member of members) {
    const farm = await farms(member, random);
    if (farm === null) continue;
    made.push(farm);
    await settle(members, PASSES.settled, random, false);
  }
  return differences(members, made);
}

// Each newcomer's cards arrive before the next moves in. A village is one seed; with the small rewrite of `shrinkHomes`
// planted out, each size differs by its second seed, so 12 of each size keep the run short.
test("seeded villages of small and normal homes end with one picture of the land at every member", async () => {
  for (const size of [2, 3, 4]) {
    for (let seed = 1; seed <= 12; seed += 1) assert.deepEqual(await village(seed * 7919, size), [], `${size} bots, seed ${seed * 7919}`);
  }
});
