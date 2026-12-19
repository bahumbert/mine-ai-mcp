// The fake's command selectors: the forms a fake command handler reads from a selector's text, and what a selector picks from
// the fake's entities. Fixture-only convention, unverified against the game: the fake reads only the forms below, and any other
// text parses to undefined, so its command gets no answer from the fake (the previous handler, if any, answers it).
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";

/** The arguments of a selector's brackets; each one that a text gives is set, the rest stay unset. */
interface SelectorArgs {
  type?: string;
  tags: string[];
  notTags: string[];
  name?: string;
  gamemode?: string;
  position: { x?: number; y?: number; z?: number };
  distance?: number;
  nearest: boolean;
  limit?: number;
}

/** A parsed selector: a uuid or a player name, or `@s`, `@e`, `@a` with their arguments. */
export type Selector =
  | { readonly kind: "uuid"; readonly value: string }
  | { readonly kind: "player"; readonly value: string }
  | { readonly kind: "self" | "entities" | "players"; readonly args: SelectorArgs };

/** What a selector picks from: the fake bot, and the tags the fake's commands gave each entity. */
export interface SelectorWorld {
  readonly bot: FakeBot;
  readonly tagsOf: (entity: Entity) => ReadonlySet<string>;
}

/** The command's executor (what `@s` picks) and the origin a `distance` is measured from when the selector gives no `x,y,z`. */
export interface SelectorContext {
  readonly executor: Entity;
  readonly origin: Vec3;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAYER_NAME = /^\w{1,16}$/;
const SELECTOR = /^@([sea])(?:\[(.*)\])?$/;
const NUMBER = /^-?\d+(?:\.\d+)?$/;
const AXES = ["x", "y", "z"] as const;

/** A number of a selector's argument, or undefined when the text is no plain number. */
export function numberOf(text: string): number | undefined {
  return NUMBER.test(text) ? Number(text) : undefined;
}

/** The arguments of a selector's brackets, or undefined when one of them is not a form the fake reads. */
function parseArgs(raw: string): SelectorArgs | undefined {
  const args: SelectorArgs = { tags: [], notTags: [], position: {}, nearest: false };
  if (raw === "") return args;
  for (const part of raw.split(",")) {
    const pair = /^(\w+)=(.+)$/.exec(part);
    if (!pair) return undefined;
    const key = pair[1]!;
    const value = pair[2]!;
    switch (key) {
      case "type": {
        const name = /^minecraft:(\w+)$/.exec(value);
        if (!name) return undefined;
        args.type = name[1]!;
        break;
      }
      case "tag": {
        const negated = value.startsWith("!");
        const tag = negated ? value.slice(1) : value;
        if (!/^\w+$/.test(tag)) return undefined;
        (negated ? args.notTags : args.tags).push(tag);
        break;
      }
      case "name":
        if (!/^\w+$/.test(value)) return undefined;
        args.name = value;
        break;
      case "gamemode":
        if (!/^\w+$/.test(value)) return undefined;
        args.gamemode = value;
        break;
      case "distance": {
        const range = /^\.\.(\d+(?:\.\d+)?)$/.exec(value);
        if (!range) return undefined;
        args.distance = Number(range[1]!);
        break;
      }
      case "limit": {
        if (!/^[1-9]\d*$/.test(value)) return undefined;
        args.limit = Number(value);
        break;
      }
      case "sort":
        if (value !== "nearest") return undefined;
        args.nearest = true;
        break;
      default: {
        const axis = AXES.find((candidate) => candidate === key);
        const coordinate = numberOf(value);
        if (axis === undefined || coordinate === undefined) return undefined;
        args.position[axis] = coordinate;
      }
    }
  }
  return args;
}

/** Parse a selector's text: a uuid, a player name, or `@s`, `@e`, `@a` with brackets. Undefined for any other form. */
export function parseSelector(text: string): Selector | undefined {
  if (UUID.test(text)) return { kind: "uuid", value: text };
  if (PLAYER_NAME.test(text)) return { kind: "player", value: text };
  const match = SELECTOR.exec(text);
  if (!match) return undefined;
  const args = parseArgs(match[2] ?? "");
  if (args === undefined) return undefined;
  const kind = match[1] === "s" ? "self" : match[1] === "e" ? "entities" : "players";
  return { kind, args };
}

/** The bot and the players it knows, each entity once: the bot's own entity comes first, under the bot's name. */
function playerEntries(bot: FakeBot): Array<{ username: string; entity: Entity }> {
  const entries = [{ username: bot.username, entity: bot.entity }];
  for (const [username, player] of Object.entries(bot.players)) if (player.entity) entries.push({ username, entity: player.entity });
  return entries.filter((entry, index) => entries.findIndex((other) => other.entity === entry.entity) === index);
}

/** The player name of an entity, when it is one of the players the fake knows. */
function usernameOf(bot: FakeBot, entity: Entity): string | undefined {
  return playerEntries(bot).find((entry) => entry.entity === entity)?.username;
}

/** Whether an entity passes the arguments: its type, tags, name, game mode and distance from the centre. */
function passes(world: SelectorWorld, entity: Entity, args: SelectorArgs, centre: Vec3): boolean {
  const { bot } = world;
  if (args.type !== undefined && entity.name !== args.type) return false;
  const tags = world.tagsOf(entity);
  if (!args.tags.every((tag) => tags.has(tag)) || args.notTags.some((tag) => tags.has(tag))) return false;
  if (args.name !== undefined && usernameOf(bot, entity) !== args.name) return false;
  // Another player's game mode is not known to the fake: only the bot's own entity matches a `gamemode`.
  if (args.gamemode !== undefined && (entity !== bot.entity || bot.game.gameMode !== args.gamemode)) return false;
  return args.distance === undefined || entity.position.distanceTo(centre) <= args.distance;
}

/** The entity on the bot with this uuid, or undefined when the server has removed it (a uuid names one entity at a time). */
export function entityWithUuid(bot: FakeBot, uuid: string): Entity | undefined {
  return Object.values(bot.entities).find((entity) => entity.uuid === uuid);
}

/** The entities a selector kind starts from, before its arguments narrow them. */
function candidatesOf(bot: FakeBot, kind: "self" | "entities" | "players", context: SelectorContext): Entity[] {
  if (kind === "self") return [context.executor];
  if (kind === "entities") return Object.values(bot.entities);
  return playerEntries(bot).map((entry) => entry.entity);
}

/** The entities a selector picks, nearest first with `sort=nearest`, at most `limit` of them. */
export function resolveSelector(world: SelectorWorld, selector: Selector, context: SelectorContext): Entity[] {
  if (selector.kind === "uuid") return Object.values(world.bot.entities).filter((entity) => entity.uuid === selector.value);
  if (selector.kind === "player") return playerEntries(world.bot).filter((entry) => entry.username === selector.value).map((entry) => entry.entity);
  const { args } = selector;
  const { x, y, z } = args.position;
  // The centre of `distance` and of the nearest sort: the selector's own x,y,z when all three are given, else the origin.
  const centre = x !== undefined && y !== undefined && z !== undefined ? new Vec3(x, y, z) : context.origin;
  const picked = candidatesOf(world.bot, selector.kind, context).filter((entity) => passes(world, entity, args, centre));
  if (args.nearest) picked.sort((a, b) => a.position.distanceTo(centre) - b.position.distanceTo(centre));
  return args.limit === undefined ? picked : picked.slice(0, args.limit);
}
