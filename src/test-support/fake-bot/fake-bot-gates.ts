/**
 * The server's answer to a use on a fence gate, as contract check `gate-open-shut` measured it on the real 1.21.4 server
 * (facts `animal-farm.md` "Pen and gate", 2026-12-14, 6 runs, half at 20 and half at 10 tps): the use flips `open` and the block update reaches the client
 * 0 or 1 tick after the use; two uses sent together toggle twice (a use toggles, it never asks for a state); a use from out of reach changes
 * nothing and sends no update. Only a block of the game's `fence_gates` tag was measured by this check: a door or a trapdoor is answered by
 * the block use (`fake-bot-block-use.ts`, contract check `door-hinge-and-use`), which also sends the gate's answer: its packets, and the gate
 * turned to the side it is opened from (that check's V6; this check opened it from one side only).
 * (unverified) Not measured, so not claimed by a test: that a block carried in hand is not placed against the gate (the check carried nothing).
 */
import type { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import { eyeHeightOf } from "./fake-bot-physics.js";
import { isFenceGate } from "./fake-bot-placement.js";
import type { FakeServer } from "./fake-server.js";
import type { FakeWorld } from "./fake-world.js";

/**
 * (unverified, the whole rule) How far the eye may be from the gate's cell and the use still count: the game's block reach 4.5 plus a 1-block tolerance, as a box around the
 * cell. The check measured only two points: 1.5 blocks answered and 7.5 not; the limit, the box shape and the edge between them are not measured.
 */
const REACH = 5.5;

export interface GateAnswerParts {
  readonly server: FakeServer;
  readonly world: FakeWorld;
  /** Tests of "the server never answers" only: the use is written and nothing comes back. */
  readonly suppressed?: boolean;
}

function withinReach(bot: FakeBot, cell: Vec3): boolean {
  const eye = bot.entity.position.offset(0, eyeHeightOf(bot.entity), 0);
  return [eye.x - cell.x, eye.y - cell.y, eye.z - cell.z].every((offset) => offset > -REACH && offset < 1 + REACH);
}

/**
 * When the server answers a use on a fence gate. The answer itself (the gate turned over on a later tick, the block
 * updates, the gate turned to the player's side: contract check `door-hinge-and-use` V6) is the block use's
 * (`fake-bot-block-use.ts`), which asks this first, so one use toggles once.
 */
export interface GateAnswers {
  /** True in a test of "the server never answers": no use on a gate is answered at all. */
  readonly suppressed: boolean;
  /** Whether the use on the block at `location` counts when its answer runs: still a fence gate, and within reach. */
  answersAt(location: Vec3): boolean;
}

/** The rules of an answer to a `block_place` on a fence gate, for the block use that sends it. */
export function installGateAnswers(bot: FakeBot, { world, suppressed = false }: GateAnswerParts): GateAnswers {
  return {
    suppressed,
    answersAt(location) {
      const gate = world.blockAt(location);
      return gate !== null && isFenceGate(bot, gate) && withinReach(bot, location.floored());
    },
  };
}
