// The fake's execute reads: `execute store success storage <ns> <key> int 1 [store result storage <ns> <key2> int 1] <query>` and the
// `tellraw @s` that prints the stored values, as the measure reader and `acknowledgedCommand` send them. Fixture-only convention,
// unverified against the game: the one-tick answer reuses held-shooter's measured tellraw timing, and each reading below is the
// fake's own. A store or a tellraw this module does not read goes to the previous handler; the chat chain is this module, then the
// entity commands, then held-shooter.
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import type { EntityCommands } from "./fake-bot-entity-commands.js";
import { type Selector, type SelectorContext, type SelectorWorld, parseSelector, resolveSelector } from "./fake-command-selectors.js";
import { onNextTick, systemLineEmitter } from "./fake-held-shooter-command.js";
import type { FakeServer } from "./fake-server.js";

/** An executor of the chain: its entity and the origin a `distance` is measured from (`at @s` sets it to the entity's position). */
interface Executor {
  readonly entity: Entity;
  readonly origin: Vec3;
}

type Test =
  | { readonly kind: "entity"; readonly selector: Selector }
  | { readonly kind: "noAI"; readonly selector: Selector; readonly value: boolean }
  | { readonly kind: "held"; readonly selector: Selector; readonly item: string; readonly count: number | undefined };

type Clause =
  | { readonly kind: "as"; readonly selector: Selector }
  | { readonly kind: "at" }
  | { readonly kind: "test"; readonly test: Test; readonly expect: boolean };

type Path = { readonly kind: "InLove" } | { readonly kind: "NoAI" } | { readonly kind: "Pos"; readonly axis: "x" | "y" | "z" };

interface Read {
  readonly selector: Selector;
  readonly path: Path;
  readonly scale: number;
}

interface Query {
  readonly clauses: readonly Clause[];
  readonly read?: Read;
}

/** A piece of a tellraw: printed text, or the stored value under `<storage>:<nbt>`. */
type Piece = { readonly text: string } | { readonly key: string };

interface ExecuteState {
  readonly bot: FakeBot;
  readonly commands: EntityCommands;
  readonly loveTicksOf: (animal: Entity) => number;
  readonly emit: (text: string) => void;
  /** The `<ns>:<key>` keys this module answers: a store of one was accepted, and no later store passed it on. */
  readonly owned: Set<string>;
  /** The values the answered stores wrote, under `<ns>:<key>`. */
  readonly storage: Map<string, number>;
}

const STORE = /^\/execute store success storage (\S+) (\S+) int 1 (?:store result storage (\S+) (\S+) int 1 )?(.+)$/;
const TELLRAW = /^\/tellraw @s (.+)$/;
const AS = /^as (\S+) ?/;
const AT = /^at @s ?/;
const TEST_ENTITY = /^(if|unless) entity (\S+) ?/;
const TEST_NOAI = /^(if|unless) data entity (\S+) \{NoAI:([01])b\} ?/;
const TEST_HELD = /^(if|unless) items entity (\S+) weapon\.mainhand minecraft:(\w+)(?:\[count=(\d+)\])? ?/;
const READ = /^run data get entity (\S+) (InLove|NoAI|Pos\[[012]\])(?: (\d+))?$/;
const ANY_ENTITY_SELECTOR = /@e(?:\[([^\]]*)\])?/g;

/** The executor of a selector: its entity, and the origin of its distances. */
function contextOf(executor: Executor): SelectorContext {
  return { executor: executor.entity, origin: executor.origin };
}

/** Whether the bot's main hand holds the item, with the count when the query gives one. */
function heldMatches(bot: FakeBot, item: string, count: number | undefined): boolean {
  const held = bot.heldItem;
  return held !== null && held !== undefined && held.name === item && (count === undefined || held.count === count);
}

/** Whether a test passes for one executor. */
function testPasses(world: SelectorWorld, state: ExecuteState, executor: Executor, test: Test): boolean {
  const picked = resolveSelector(world, test.selector, contextOf(executor));
  switch (test.kind) {
    case "entity":
      return picked.length > 0;
    case "noAI":
      return picked.some((entity) => state.commands.noAIOf(entity) === test.value);
    case "held":
      return picked.some((entity) => entity === state.bot.entity && heldMatches(state.bot, test.item, test.count));
  }
}

/** The executors a clause leaves: `as` replaces them by the matches, `at` moves each to its entity, a test keeps those it passes. */
function passClause(world: SelectorWorld, state: ExecuteState, executors: readonly Executor[], clause: Clause): Executor[] {
  switch (clause.kind) {
    case "as":
      return executors.flatMap((executor) => resolveSelector(world, clause.selector, contextOf(executor))
        .map((entity) => ({ entity, origin: executor.origin })));
    case "at":
      return executors.map((executor) => ({ entity: executor.entity, origin: executor.entity.position.clone() }));
    case "test":
      return executors.filter((executor) => testPasses(world, state, executor, clause.test) === clause.expect);
  }
}

/** The value a `run data get` reads from the first executor left: undefined when the read is absent. */
function readValue(world: SelectorWorld, state: ExecuteState, executor: Executor, read: Read): number | undefined {
  const [target] = resolveSelector(world, read.selector, contextOf(executor));
  if (target === undefined) return undefined;
  switch (read.path.kind) {
    case "InLove":
      return state.bot.registry.entitiesByName[target.name ?? ""]?.type === "animal" ? state.loveTicksOf(target) : undefined;
    case "NoAI": {
      const noAI = state.commands.noAIOf(target);
      return noAI === undefined ? undefined : Number(noAI);
    }
    case "Pos":
      return Math.trunc(target.position[read.path.axis] * read.scale);
  }
}

/** Run a query: its success (an executor is left; a read is present) and its result (the executors left; the read's value). */
function evaluate(state: ExecuteState, query: Query): { success: number; result: number } {
  const world: SelectorWorld = { bot: state.bot, tagsOf: (entity) => state.commands.tagsOf(entity) };
  let executors: Executor[] = [{ entity: state.bot.entity, origin: state.bot.entity.position.clone() }];
  for (const clause of query.clauses) executors = passClause(world, state, executors, clause);
  if (query.read === undefined) return { success: Number(executors.length > 0), result: executors.length };
  const first = executors[0];
  const value = first === undefined ? undefined : readValue(world, state, first, query.read);
  return value === undefined ? { success: 0, result: 0 } : { success: 1, result: value };
}

/** The one clause at the start of `rest`, with the length it takes; undefined for a form this module does not read. */
function clauseAt(bot: FakeBot, rest: string): { clause: Clause; length: number } | undefined {
  const as = AS.exec(rest);
  if (as) {
    const selector = parseSelector(as[1]!);
    return selector && { clause: { kind: "as", selector }, length: as[0].length };
  }
  const at = AT.exec(rest);
  if (at) return { clause: { kind: "at" }, length: at[0].length };
  const entity = TEST_ENTITY.exec(rest);
  if (entity) {
    const selector = parseSelector(entity[2]!);
    return selector && { clause: { kind: "test", test: { kind: "entity", selector }, expect: entity[1] === "if" }, length: entity[0].length };
  }
  const noAI = TEST_NOAI.exec(rest);
  if (noAI) {
    const selector = parseSelector(noAI[2]!);
    return selector && { clause: { kind: "test", test: { kind: "noAI", selector, value: noAI[3] === "1" }, expect: noAI[1] === "if" }, length: noAI[0].length };
  }
  const held = TEST_HELD.exec(rest);
  if (held) {
    const selector = parseSelector(held[2]!);
    const item = held[3]!;
    if (!selector || bot.registry.itemsByName[item] === undefined) return undefined;
    const test: Test = { kind: "held", selector, item, count: held[4] === undefined ? undefined : Number(held[4]) };
    return { clause: { kind: "test", test, expect: held[1] === "if" }, length: held[0].length };
  }
  return undefined;
}

/** A query's clauses, then its optional `run data get` read; undefined for any form this module does not read. */
function parseQuery(bot: FakeBot, text: string): Query | undefined {
  const clauses: Clause[] = [];
  let rest = text;
  for (;;) {
    const read = READ.exec(rest);
    if (read) {
      const selector = parseSelector(read[1]!);
      const path = pathOf(read[2]!);
      if (!selector || path === undefined) return undefined;
      return { clauses, read: { selector, path, scale: read[3] === undefined ? 1 : Number(read[3]) } };
    }
    if (rest === "") return clauses.length > 0 ? { clauses } : undefined;
    const next = clauseAt(bot, rest);
    if (next === undefined) return undefined;
    clauses.push(next.clause);
    rest = rest.slice(next.length);
  }
}

/** The path a read names, with its axis for `Pos[n]`; undefined when the path is not one this module reads. */
function pathOf(text: string): Path | undefined {
  if (text === "InLove") return { kind: "InLove" };
  if (text === "NoAI") return { kind: "NoAI" };
  const pos = /^Pos\[([012])\]$/.exec(text);
  if (pos === null) return undefined;
  const axis = (["x", "y", "z"] as const)[Number(pos[1])];
  return axis === undefined ? undefined : { kind: "Pos", axis };
}

/**
 * A query the fake answers, or undefined. A store of an `@e` without `distance=` is not ours: the fake does not know which
 * entities such a selector picks, so the previous handler answers it.
 */
function checkQuery(text: string, query: Query): Query | undefined {
  for (const entity of text.matchAll(ANY_ENTITY_SELECTOR)) if (!entity[1]?.includes("distance=")) return undefined;
  return query;
}

/** The answer of a store this module reads: its keys are owned; otherwise the keys are given up and the previous handler answers. */
function storeAnswer(state: ExecuteState, store: RegExpExecArray): (() => void) | undefined {
  const successKey = `${store[1]}:${store[2]}`;
  const resultKey = store[3] === undefined ? undefined : `${store[3]}:${store[4]}`;
  const parsed = parseQuery(state.bot, store[5]!);
  const query = parsed === undefined ? undefined : checkQuery(store[5]!, parsed);
  if (query === undefined) {
    for (const key of [successKey, resultKey]) {
      if (key === undefined) continue;
      state.owned.delete(key);
      state.storage.delete(key);
    }
    return undefined;
  }
  state.owned.add(successKey);
  if (resultKey !== undefined) state.owned.add(resultKey);
  return () => {
    const reading = evaluate(state, query);
    state.storage.set(successKey, reading.success);
    if (resultKey !== undefined) state.storage.set(resultKey, reading.result);
  };
}

/** The pieces of a tellraw's json: an array, or an object with its text and `extra`; undefined when it is neither. */
function piecesOf(json: string): Piece[] | undefined {
  let body: unknown;
  try {
    body = JSON.parse(json);
  } catch {
    return undefined;
  }
  const parts = Array.isArray(body) ? body : objectParts(body);
  if (parts === undefined) return undefined;
  const pieces: Piece[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) return undefined;
    const { text, nbt, storage } = part as Record<string, unknown>;
    if (typeof text === "string" && nbt === undefined) pieces.push({ text });
    else if (typeof nbt === "string" && typeof storage === "string") pieces.push({ key: `${storage}:${nbt}` });
    else return undefined;
  }
  return pieces;
}

/** The parts of an object tellraw: its own text (when it has any) and its `extra`. */
function objectParts(body: unknown): unknown[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { extra, ...head } = body as { extra?: unknown };
  const extras: unknown[] = Array.isArray(extra) ? extra : [];
  return Object.keys(head).length > 0 ? [head, ...extras] : extras;
}

/** The answer of a tellraw this module prints: every storage part is owned here; otherwise the previous handler answers. */
function tellrawAnswer(state: ExecuteState, json: string): (() => void) | undefined {
  const pieces = piecesOf(json);
  if (pieces === undefined) return undefined;
  const keys = pieces.flatMap((piece) => ("key" in piece ? [piece.key] : []));
  if (keys.length === 0 || !keys.every((key) => state.owned.has(key))) return undefined;
  return () => {
    const texts = pieces.map((piece) => ("text" in piece ? piece.text : state.storage.get(piece.key)));
    if (texts.some((text) => text === undefined)) return;
    state.emit(texts.join(""));
  };
}

/** The answer this module gives a command, or undefined when the previous handler answers it. */
function answerOf(state: ExecuteState, command: string): (() => void) | undefined {
  const store = STORE.exec(command);
  if (store) return storeAnswer(state, store);
  const tell = TELLRAW.exec(command);
  if (tell) return tellrawAnswer(state, tell[1]!);
  return undefined;
}

/**
 * Wrap the bot's chat: the execute reads and the tellraw that prints them are answered by the fake one tick after the send, every
 * other command goes to the previous handler. The reads are evaluated when the answer runs, so they see the world of that tick.
 */
export function installExecuteCommands({ bot, server, commands, loveTicksOf }: {
  bot: FakeBot;
  server: FakeServer;
  commands: EntityCommands;
  loveTicksOf: (animal: Entity) => number;
}): void {
  const state: ExecuteState = { bot, commands, loveTicksOf, emit: systemLineEmitter(bot), owned: new Set(), storage: new Map() };
  const previous = bot.chat.bind(bot);
  bot.chat = (command: string) => {
    const answer = answerOf(state, command);
    if (answer === undefined) return previous(command);
    onNextTick(server, answer);
  };
}
