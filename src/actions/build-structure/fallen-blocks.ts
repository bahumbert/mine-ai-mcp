// Which blocks a build's own digs took down for want of support, read from the server's answers (contract check `support-lost`).
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isAir, isLiquid } from "../../world/block-classification.js";
import { isFallingBlock } from "../../world/block-classes.js";
import { inAnyVersionTag } from "../../world/block-tags.js";
import { SERVER_ANSWER_TICKS } from "../../world/world-age.js";
import { isFullCube, type WorldBlock } from "../../world/placement.js";

/** The block a cell lost, as it stood. */
export interface FallenBlock {
  readonly position: Vec3;
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** A cell that turned to air, and the world age it did. */
interface Vanished extends FallenBlock {
  readonly age: number;
}

/** What one build request watches of its own world, from its start until it is closed. */
export interface FallenWatch {
  /** The blocks that came down beside the bot's digs, whatever their cells hold now, lowest first. */
  fallen(): FallenBlock[];
  /** The world age of the last dig no block has been put down after: what that dig took may not be told yet. Null when none. */
  unansweredDigAge(): number | null;
  close(): void;
}

const NEIGHBOURS = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;

const keyAt = ({ x, y, z }: { x: number; y: number; z: number }): string => `${x},${y},${z}`;

/** The keys of the six cells that touch `position`. */
const around = (position: Vec3): string[] => NEIGHBOURS.map(([x, y, z]) => keyAt(position.offset(x, y, z)));

/**
 * Whether a block that turned to air is one something can hold up. A whole cube holds itself where it is (someone took
 * it), a bed (`part`) rests on nothing, sand falls by its own weight, and a liquid or a block a placement replaces (short
 * grass, a snow layer) is nothing to put back.
 */
function restsOnSomething(block: WorldBlock): boolean {
  const { name } = block;
  return !isFullCube(block.shapes) && block.getProperties().part === undefined
    && !isFallingBlock(name) && !isLiquid({ name }) && !inAnyVersionTag(name, "replaceable");
}

/** A cell the bot dug: when, and the block it took (another block that stood there before may have come down). */
interface Dug {
  readonly age: number;
  readonly name: string;
}

/**
 * The blocks of `vanished` that came down: beside a cell the bot dug, or beside another such block (a door on the dug cell,
 * then the door's upper half), within the time the server answers in.
 */
function cameDown(vanished: ReadonlyMap<string, Vanished>, dug: ReadonlyMap<string, Dug>): Map<string, Vanished> {
  const down = new Map<string, Vanished>();
  const ageOf = (key: string) => dug.get(key)?.age ?? down.get(key)?.age;
  let grew = true;
  while (grew) {
    grew = false;
    for (const [key, block] of vanished) {
      if (dug.get(key)?.name === block.name || down.has(key)) continue;
      const held = around(block.position).some((beside) => {
        const age = ageOf(beside);
        return age !== undefined && Math.abs(block.age - age) <= SERVER_ANSWER_TICKS;
      });
      if (!held) continue;
      down.set(key, block);
      grew = true;
    }
  }
  return down;
}

/**
 * Whether `block` is the second cell of a two-cell block that is placed or dug as one: a door's upper half over its lower
 * one, or the other half of the very block the bot dug.
 */
function isOtherHalf(block: Vanished, vanished: ReadonlyMap<string, Vanished>, dug: ReadonlyMap<string, Dug>, down: ReadonlyMap<string, Vanished>): boolean {
  const { half } = block.properties;
  if (half !== "upper" && half !== "lower") return false;
  if (half === "upper" && down.get(keyAt(block.position.offset(0, -1, 0)))?.name === block.name) return true;
  return around(block.position).some((beside) => dug.has(beside) && vanished.get(beside)?.name === block.name);
}

/** Watch every cell that turns to air, and every cell the bot digs, until closed. */
export function watchFallenBlocks(bot: Bot): FallenWatch {
  const vanished = new Map<string, Vanished>();
  const dug = new Map<string, Dug>();
  let digAge: number | null = null;
  const onUpdate = (before: WorldBlock | null, after: WorldBlock | null): void => {
    if (before === null || after === null) return; // a world unloading tells of no cell
    if (!isAir(before) && isAir(after) && restsOnSomething(before)) {
      vanished.set(keyAt(after.position), { position: after.position.clone(), name: before.name, properties: before.getProperties(), age: bot.time.age });
    } else if (isAir(before) && !isAir(after)) digAge = null;
  };
  const onDug = (block: WorldBlock): void => {
    dug.set(keyAt(block.position), { age: bot.time.age, name: block.name });
    digAge = bot.time.age;
  };
  bot.on("blockUpdate", onUpdate);
  bot.on("diggingCompleted", onDug);
  return {
    fallen() {
      const down = cameDown(vanished, dug);
      return [...down.values()]
        .filter((block) => !isOtherHalf(block, vanished, dug, down))
        .sort((a, b) => a.position.y - b.position.y);
    },
    unansweredDigAge: () => digAge,
    close() {
      bot.off("blockUpdate", onUpdate);
      bot.off("diggingCompleted", onDug);
    },
  };
}
