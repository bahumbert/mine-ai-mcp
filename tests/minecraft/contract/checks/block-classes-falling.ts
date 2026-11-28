/** A default-state gravity sweep. T2 calibrates the waits and records the real server's answers before the fake can use them. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import minecraftData from "minecraft-data";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { DEFAULT_MINECRAFT_VERSION } from "../../../../src/server/config.ts";
import { isAir } from "../../../../src/world/block-classification.ts";
import { type BlockClassesFile, type FallingMeasurement, sweptBlocks } from "../../../../src/world/block-classes-write.ts";
import type { ContractCheck } from "../checks.ts";
import { type ContractSubject, settleWithin } from "../subject.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { ARENA } from "../setup-commands.ts";
import { afterGameTicks, createMeasureReader, type MeasureReader } from "./combat-data-measure.ts";

export { sweptBlocks } from "../../../../src/world/block-classes-write.ts";

/** CALIBRATE (T2): provisional settling window; replace with twice the measured maximum at 20 and 10 tps. */
export const FALL_WAIT_TICKS = 40;
/** Four batches per slice initially; T2 splits any slice exceeding 90 seconds at 10 tps. */
const BATCHES_PER_SLICE = 4;
const FALLING_ENTITY = "falling_block";

/** Even cells of the arena, excluding the bot's column and its four immediate neighbours. */
export const ARENA_COLUMNS: readonly (readonly [number, number])[] = Array.from({ length: ARENA.radius * 2 + 1 }, (_, i) => i - ARENA.radius)
  .flatMap((x) => Array.from({ length: ARENA.radius * 2 + 1 }, (_, i) => [x, i - ARENA.radius] as const))
  .filter(([x, z]) => x % 2 === 0 && z % 2 === 0 && Math.abs(x) + Math.abs(z) > 1);

const SLICE_COUNT = Math.ceil(sweptBlocks(minecraftData(DEFAULT_MINECRAFT_VERSION)).length / (ARENA_COLUMNS.length * BATCHES_PER_SLICE));

/** A lost bot invalidates the whole slice, including batches measured before the loss. */
export function watchSweepLife(bot: ContractSubject["bot"]): Disposable & { valid(): void } {
  let failure: Error | undefined;
  const died = () => { failure ??= new Error("gravity sweep: bot died; no complete measurement"); };
  const ended = () => { failure ??= new Error("gravity sweep: bot ended; no complete measurement"); };
  bot.on("death", died);
  bot.on("end", ended);
  return {
    valid() { if (failure) throw failure; },
    [Symbol.dispose]() {
      bot.off("death", died);
      bot.off("end", ended);
    },
  };
}

/** One contiguous part of a complete sweep. */
export function sliceOf<T>(list: readonly T[], index: number, count: number): T[] {
  return list.slice(Math.floor(list.length * index / count), Math.floor(list.length * (index + 1) / count));
}

/** Falling is decided by the observed entity, independently of its final block cells. */
export function columnOutcome(name: string, spawned: boolean, below: string, above: string, remains = false) {
  return { falling: spawned, landed: below === name, broke: isAir({ name: below }) && isAir({ name: above }) && !remains, stayed: above === name };
}

interface SweepColumn {
  readonly name: string;
  readonly top: Vec3;
}

/** A spawn belongs only to its measured x/z column and the set cell or the cell immediately under it. */
export function spawnedInColumn(entity: Pick<Entity, "name" | "position">, column: SweepColumn): boolean {
  const { x, y, z } = entity.position.floored();
  return entity.name === FALLING_ENTITY && x === column.top.x && z === column.top.z && (y === column.top.y || y === column.top.y - 1);
}

/** Commands remain in the subject's lane; the floor and six air layers also clear tall default states. */
async function clearBatch(subject: ContractSubject, reader: MeasureReader): Promise<void> {
  const min = subject.world([-ARENA.radius, ARENA.floorY + 1, -ARENA.radius]);
  const max = subject.world([ARENA.radius, ARENA.airTopY, ARENA.radius]);
  const box = `x=${min.x},y=${min.y},z=${min.z},dx=${max.x - min.x},dy=${max.y - min.y},dz=${max.z - min.z}`;
  const commands = [
    `fill ${min.x} ${ARENA.floorY} ${min.z} ${max.x} ${ARENA.floorY} ${max.z} stone`,
    `fill ${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} air`,
    `kill @e[type=${FALLING_ENTITY},${box}]`, `kill @e[type=item,${box}]`,
  ];
  const failures: Error[] = [];
  for (const command of commands) {
    try { reader.send(command); }
    catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
  }
  // The reply proves the server processed the preceding cleanup commands, without a client prediction or a sleep.
  try { await gameTimeReply(subject); }
  catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
  if (failures.length > 0) throw new AggregateError(failures, failures.map(({ message }) => message).join("; "));
}

/** Bound an initial or cleanup query too: unlike a progressing tick wait, it has not seen any advance yet. */
async function gameTimeReply(subject: ContractSubject): Promise<number> {
  const answer = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(answer !== null, "gravity sweep: server game time did not answer within its stall bound");
  if (answer.error) throw answer.error;
  return answer.value!;
}

/** Send all setup commands together, retaining the server's success for each placed default state. */
async function arrangeBatch(reader: MeasureReader, columns: readonly SweepColumn[]): Promise<void> {
  const commands = columns.flatMap(({ name, top: { x, y, z } }) => [
    `run setblock ${x} ${y - 2} ${z} stone`, `run setblock ${x} ${y - 1} ${z} air`, `run setblock ${x} ${y} ${z} ${name}`,
  ]);
  const answers = await reader.read(commands);
  for (let i = 0; i < columns.length; i += 1) assert.ok(answers[i * 3 + 2]?.present, `${columns[i]!.name}: default-state setblock failed; no complete measurement`);
}

/** Read the final cells only after the observation window; an unloaded column invalidates the slice. */
function recordBatch(subject: ContractSubject, columns: readonly SweepColumn[], spawns: ReadonlySet<string>, part: FallingMeasurement): void {
  for (const column of columns) {
    const below = subject.bot.blockAt(column.top.offset(0, -1, 0));
    const above = subject.bot.blockAt(column.top);
    assert.ok(below && above, `${column.name}: measurement column is unloaded`);
    const remains = Object.values(subject.bot.entities).some((entity) => entity.name === FALLING_ENTITY &&
      Math.floor(entity.position.x) === column.top.x && Math.floor(entity.position.z) === column.top.z);
    const outcome = columnOutcome(column.name, spawns.has(column.name), below.name, above.name, remains);
    for (const field of ["falling", "landed", "broke", "stayed"] as const) if (outcome[field]) part[field].push(column.name);
  }
}

/** A batch always releases its listener and attempts cleanup once, including when setup or the bot fails. */
async function measureBatch(subject: ContractSubject, reader: MeasureReader, names: readonly string[], part: FallingMeasurement, valid: () => void): Promise<void> {
  const columns = names.map((name, i) => ({ name, top: subject.world([ARENA_COLUMNS[i]![0], -59, ARENA_COLUMNS[i]![1]]) }));
  const spawns = new Set<string>();
  const onSpawn = (entity: Entity) => {
    const column = columns.find((candidate) => spawnedInColumn(entity, candidate));
    if (column) spawns.add(column.name);
  };
  subject.bot.on("entitySpawn", onSpawn);
  try {
    valid();
    await arrangeBatch(reader, columns);
    valid();
    await afterGameTicks(subject, await gameTimeReply(subject), FALL_WAIT_TICKS);
    valid();
    recordBatch(subject, columns, spawns, part);
  } finally {
    subject.bot.off("entitySpawn", onSpawn);
    await clearBatch(subject, reader);
  }
}

/** One complete slice, never emitting measurements from a failed batch or a lost bot. */
export async function measureFallingSlice(subject: ContractSubject, index: number, reader: MeasureReader = createMeasureReader(subject)): Promise<FallingMeasurement> {
  const blocks = sweptBlocks(subject.bot.registry);
  const covered = sliceOf(blocks, index, SLICE_COUNT).map(({ name }) => name);
  const part: FallingMeasurement = { kind: "block-classes-falling", version: subject.bot.version,
    registryBlocks: blocks.length, slice: index, slices: SLICE_COUNT, covered, falling: [], landed: [], broke: [], stayed: [] };
  using life = watchSweepLife(subject.bot);
  for (let offset = 0; offset < covered.length; offset += ARENA_COLUMNS.length) {
    await measureBatch(subject, reader, covered.slice(offset, offset + ARENA_COLUMNS.length), part, life.valid);
    life.valid();
  }
  return part;
}

/** Compare projections to the shipped data; the first run reports the complete slice for the writer. */
function assertMeasured(part: FallingMeasurement): string {
  const file = new URL(`../../../../src/world/data/block-classes/${part.version}.json`, import.meta.url);
  const measured = `MEASURED ${JSON.stringify(part)}`;
  if (!existsSync(file)) assert.equal(JSON.stringify(part), "", measured);
  const shipped = JSON.parse(readFileSync(file, "utf8")) as BlockClassesFile;
  for (const field of ["falling", "landed", "broke"] as const) {
    assert.deepEqual([...part[field]].sort(), shipped[field].filter((name) => part.covered.includes(name)).sort(), `${field}: ${measured}`);
  }
  return `${part.covered.length} blocks, ${part.falling.length} falling; equal to shipped data`;
}

export const BLOCK_CLASS_FALLING_CHECKS: readonly ContractCheck[] = Array.from({ length: SLICE_COUNT }, (_, index) => ({
  name: `block-classes-falling-${index + 1}`,
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  withoutRuntime: true,
  waitsForFake: "the fake has no gravity: its falling class comes from this check's shipped file",
  async run(subject) { return assertMeasured(await measureFallingSlice(subject, index)); },
}));
