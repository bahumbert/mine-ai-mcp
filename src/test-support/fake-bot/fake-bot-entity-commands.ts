// The fake's entity commands: `/summon`, `/kill <uuid>`, `/tag <uuid> add` and `/data merge entity <uuid> {NoAI}`, answered on the
// fake server one tick after the send, in send order. Fixture-only convention, unverified: the one-tick answer reuses the held-shooter's
// measured tellraw timing. A form this module does not read goes to the previous handler untouched (a setter with any selector but a
// uuid too), and the state it reads and writes is the fake's own: the entities on the bot, their tags and NoAI.
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import type { ServerEntities } from "./fake-bot-entities.js";
import { entityWithUuid, numberOf, parseSelector } from "./fake-command-selectors.js";
import { onNextTick } from "./fake-held-shooter-command.js";
import type { FakeServer } from "./fake-server.js";

/** What the entity commands keep, for the tests to read: the tags a `/tag` added and the NoAI a summon or `data merge` set, per entity. */
export interface EntityCommands {
  tagsOf(entity: Entity): ReadonlySet<string>;
  /**
   * The NoAI last set on the entity by a summon or `data merge`; undefined when none was set. false is AI on, the same as no NoAI tag:
   * the game does not show the difference here (fixture-only reading, unverified).
   */
  noAIOf(entity: Entity): boolean | undefined;
}

/** Server ticks a killed animal stays on the server before it is removed (facts `animals-breeding.md`: a killed animal stays about 20 ticks). */
export const DEATH_ANIMATION_TICKS = 20;

interface CommandState {
  readonly bot: FakeBot;
  readonly server: FakeServer;
  readonly entities: ServerEntities;
  /** Keyed by the entity object: a removed entity's entry goes with it, so no listener on `entityGone` is needed. */
  readonly tags: WeakMap<Entity, Set<string>>;
  readonly noAI: WeakMap<Entity, boolean>;
  /** The entities a kill already started on: a second kill of one is skipped until it is removed. */
  readonly dying: WeakSet<Entity>;
}

const NO_TAGS: ReadonlySet<string> = new Set();

/** The uuid a command's target text is, or undefined when the target is any other selector (or no selector at all). */
function uuidTarget(text: string): string | undefined {
  const target = parseSelector(text);
  return target?.kind === "uuid" ? target.value : undefined;
}

/**
 * A summon's `{...}`: `Age` (a negative integer makes the young, zero or positive the adult), `NoAI` (`0b` or `1b`) and
 * `PersistenceRequired` (ignored). Any other key, or a value of another form, makes the text unread. The Age reading is a
 * fixture-only convention, unverified against the game. It is a second reader of Age beside `spawn({ baby })`: the contract
 * checks that send `/summon` with an Age (`animal-feed-love`) reach the fake through chat only; `subject-mob-age.ts` spawns
 * directly and sends no chat, so it never reaches this reader.
 */
function summonNbt(text: string): { baby: boolean; noAI?: boolean } | undefined {
  const body = text.slice(1, -1).trim();
  let baby = false;
  let noAI: boolean | undefined;
  for (const pair of body === "" ? [] : body.split(",")) {
    const kv = /^\s*(\w+):(.+?)\s*$/.exec(pair);
    if (!kv) return undefined;
    const key = kv[1]!;
    const value = kv[2]!;
    if (key === "Age") {
      if (!/^-?\d+$/.test(value)) return undefined;
      baby = Number(value) < 0;
    } else if (key === "NoAI") {
      const flag = /^([01])b$/.exec(value);
      if (!flag) return undefined;
      noAI = flag[1] === "1";
    } else if (key !== "PersistenceRequired") {
      return undefined;
    }
  }
  return { baby, noAI };
}

/**
 * The answer of a `/summon`: the registry's entity at its position, with its Age and NoAI. Summon of `item` is not answered: an item
 * entity needs its stack, which a summon does not give (fixture-only convention, unverified).
 */
function summonAnswer(state: CommandState, match: RegExpExecArray): (() => void) | undefined {
  const name = match[1]!.replace(/^minecraft:/, "");
  if (name === "item" || state.bot.registry.entitiesByName[name] === undefined) return undefined;
  const [x, y, z] = [match[2]!, match[3]!, match[4]!].map(numberOf);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  const nbt = summonNbt(match[5] ?? "{}");
  if (nbt === undefined) return undefined;
  // A young needs the baby metadata the registry gives the name: `fill` throws without it, so a name with no baby form is not answered.
  if (nbt.baby && state.bot.registry.entitiesByName[name]?.metadataKeys?.includes("baby") !== true) return undefined;
  return () => {
    const spawned = state.entities.spawn({ name, position: new Vec3(x, y, z), baby: nbt.baby });
    if (nbt.noAI !== undefined) state.noAI.set(spawned, nbt.noAI);
  };
}

/** Run `run` once the server has ticked `count` more ticks (its listener removes itself). */
function afterServerTicks(server: FakeServer, count: number, run: () => void): void {
  const due = server.gameTime + count;
  const off = server.onTick(() => {
    if (server.gameTime < due) return;
    off();
    run();
  });
}

/** The server kills an entity: it stays on the bot for `DEATH_ANIMATION_TICKS`, then it is removed. A player is never killed. */
function killOn(state: CommandState, uuid: string): void {
  const entity = entityWithUuid(state.bot, uuid);
  if (entity === undefined || entity.type === "player" || state.dying.has(entity)) return;
  state.dying.add(entity);
  afterServerTicks(state.server, DEATH_ANIMATION_TICKS, () => {
    state.dying.delete(entity);
    if (state.bot.entities[entity.id] === entity) state.entities.remove(entity.id);
  });
}

/** The answer of a command this module reads, or undefined when the command goes to the previous handler. */
function answerOf(state: CommandState, command: string): (() => void) | undefined {
  const summon = /^\/summon (\S+) (\S+) (\S+) (\S+)(?: (\{.*\}))?$/.exec(command);
  if (summon) return summonAnswer(state, summon);
  const kill = /^\/kill (\S+)$/.exec(command);
  const killed = kill ? uuidTarget(kill[1]!) : undefined;
  if (killed !== undefined) return () => killOn(state, killed);
  const tag = /^\/tag (\S+) add (\S+)$/.exec(command);
  const tagged = tag ? uuidTarget(tag[1]!) : undefined;
  if (tag && tagged !== undefined) {
    const name = tag[2]!;
    return () => {
      const entity = entityWithUuid(state.bot, tagged);
      if (entity !== undefined) state.tags.set(entity, (state.tags.get(entity) ?? new Set<string>()).add(name));
    };
  }
  const noAI = /^\/data merge entity (\S+) \{NoAI:([01])b\}$/.exec(command);
  const merged = noAI ? uuidTarget(noAI[1]!) : undefined;
  if (noAI && merged !== undefined) {
    const value = noAI[2] === "1";
    return () => {
      const entity = entityWithUuid(state.bot, merged);
      if (entity !== undefined) state.noAI.set(entity, value);
    };
  }
  return undefined;
}

/**
 * Wrap the bot's chat: the commands this module reads are answered by the fake, every other command goes to the previous handler.
 * `suppressed` is only for a test of the missing answer: the commands this module reads are then dropped, unanswered.
 */
export function installEntityCommands({ bot, server, entities, suppressed = false }: { bot: FakeBot; server: FakeServer; entities: ServerEntities; suppressed?: boolean }): EntityCommands {
  const state: CommandState = { bot, server, entities, tags: new WeakMap(), noAI: new WeakMap(), dying: new WeakSet() };
  const previous = bot.chat.bind(bot);
  bot.chat = (command: string) => {
    const answer = answerOf(state, command);
    if (answer === undefined) return previous(command);
    if (suppressed) return;
    onNextTick(server, answer);
  };
  return {
    tagsOf: (entity) => state.tags.get(entity) ?? NO_TAGS,
    noAIOf: (entity) => state.noAI.get(entity),
  };
}
