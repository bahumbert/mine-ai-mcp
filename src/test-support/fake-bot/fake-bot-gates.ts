/**
 * The server's answer to a use on a fence gate, as contract check `gate-open-shut` measured it on the real 1.21.4 server
 * (facts `animal-farm.md` "Pen and gate", 2026-12-14, 6 runs, half at 20 and half at 10 tps): the use flips `open` and the block update reaches the client
 * 0 or 1 tick after the use; two uses sent together toggle twice (a use toggles, it never asks for a state); a use from out of reach changes
 * nothing and sends no update. Only a block of the game's `fence_gates` tag was measured: a door or a trapdoor stays as the fake found it.
 * (unverified) Not measured, so not claimed by a test: how many `block_change` packets one use sends and their order against the next age packet
 * (the check's trace has both), that `facing` and the other properties stay when the gate is opened from the other side (the check opened it from one side only),
 * and that a block carried in hand is not placed against the gate (the check carried nothing).
 */
import { Vec3 } from "vec3";
import type { MineflayerBlock } from "../../navigation/mineflayer/world.js";
import type { FakeBot } from "./fake-bot.js";
import { eyeHeightOf } from "./fake-bot-physics.js";
import { isFenceGate, sendBlockChange } from "./fake-bot-placement.js";
import type { FakeServer } from "./fake-server.js";
import type { FakeCell, FakeWorld } from "./fake-world.js";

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

/** The gate's state with `open` turned over and every other property kept. */
function toggled(block: MineflayerBlock): FakeCell {
  return { name: block.name, properties: { ...block.getProperties(), open: !block.getProperties().open } };
}

function withinReach(bot: FakeBot, cell: Vec3): boolean {
  const eye = bot.entity.position.offset(0, eyeHeightOf(bot.entity), 0);
  return [eye.x - cell.x, eye.y - cell.y, eye.z - cell.z].every((offset) => offset > -REACH && offset < 1 + REACH);
}

/** Answer a `block_place` on a fence gate: on a later tick the gate turns over and the client hears the block update. */
export function installGateAnswers(bot: FakeBot, { server, world, suppressed = false }: GateAnswerParts): void {
  server.onPacket("block_place", (data) => {
    if (suppressed) return;
    const { location } = data as { location: Vec3 };
    const clicked = world.blockAt(location);
    if (clicked === null || !isFenceGate(bot, clicked)) return;
    server.answer(() => {
      const gate = world.blockAt(location);
      if (gate === null || !isFenceGate(bot, gate) || !withinReach(bot, location.floored())) return;
      const cell = location.floored();
      world.setCell(cell, toggled(gate));
      sendBlockChange(bot, world, cell, false);
    });
  });
}
