/**
 * Digging the block something rests on takes it down, in the same answer of the server: a door (both halves) and a torch
 * on top, a wall torch, a ladder and a wall sign on a side face, each dropping its item. A torch clicked on a side face becomes a
 * wall torch facing away from that face. `build_structure` puts back what its own digs took down from these answers.
 */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ContractCheck } from "../checks.ts";
import { answerArrives, serverQuiet } from "../server-answer.ts";
import { type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";

/** Each dug support, and the cells that rest on it. */
const SUPPORTS: readonly { readonly support: LocalPoint; readonly held: readonly LocalPoint[] }[] = [
  { support: [2, -60, 0], held: [[2, -59, 0], [2, -58, 0]] },
  { support: [0, -60, 2], held: [[0, -59, 2]] },
  { support: [-2, -60, 0], held: [[-2, -60, 1], [-1, -60, 0], [-2, -60, -1]] },
];
/** The stone whose south face the carried torch is clicked on. */
const WALL = [0, -60, -2] as const;
const SOUTH = new Vec3(0, 0, 1);
/** A dig, or a placement, that has not ended in this long never will (a dirt block by hand takes 0.75 s). */
const ACTION_WALL_MS = 8_000;

/** What the bot carries and what lies on the ground, by name. */
function held(subject: ContractSubject, name: string): number {
  const { bot } = subject;
  const carried = bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);
  const lying = Object.values(bot.entities).flatMap((entity) => (entity.name === "item" ? [entity.getDroppedItem()] : []))
    .filter((item) => item?.name === name).reduce((sum, item) => sum + item!.count, 0);
  return carried + lying;
}

/** A click of the carried torch on the wall's south face makes a wall torch facing south. */
async function placeOnSide(subject: ContractSubject): Promise<void> {
  const { bot } = subject;
  const torch = bot.inventory.items().find((item) => item.name === "torch");
  assert.ok(torch, "the fixture carries one torch");
  await bot.equip(torch, "hand");
  const settled = await settleWithin(subject, bot.placeBlock(bot.blockAt(subject.world(WALL))!, SOUTH), ACTION_WALL_MS);
  assert.ok(settled !== null && settled.error === undefined, `placeBlock of the torch: ${settled?.error?.message ?? "never ended"}`);
  const placed = bot.blockAt(subject.world(WALL).plus(SOUTH))!;
  assert.deepEqual({ name: placed.name, facing: placed.getProperties().facing }, { name: "wall_torch", facing: "south" });
}

function supportLostAt(tickRate: 20 | 10): ContractCheck {
  return {
    name: tickRate === 20 ? "support-lost" : "support-lost-10",
    // Bare bot: our runtime would pick the drops up or act on the blocks.
    withoutRuntime: true,
    fixture: {
      cells: {
        "2,-60,0": "dirt",
        "2,-59,0": { name: "oak_door", properties: { facing: "west", half: "lower", hinge: "left", open: "false", powered: "false" } },
        "2,-58,0": { name: "oak_door", properties: { facing: "west", half: "upper", hinge: "left", open: "false", powered: "false" } },
        "0,-60,2": "dirt",
        "0,-59,2": "torch",
        "-2,-60,0": "dirt",
        "-2,-60,1": { name: "wall_torch", properties: { facing: "south" } },
        "-1,-60,0": { name: "ladder", properties: { facing: "east", waterlogged: "false" } },
        "-2,-60,-1": { name: "oak_wall_sign", properties: { facing: "north", waterlogged: "false" } },
        "0,-60,-2": "stone",
      },
      carried: { torch: 1 },
      position: [0.5, -60, 0.5],
      ...(tickRate === 10 && { tickRate }),
    },
    // A rate of 10 is a setting of the whole server (`tick rate 10`), so the check runs alone on its server.
    ...(tickRate === 10 ? { exclusive: "`tick rate 10` changes the speed of the whole server, which another lane's ticks would see" } : {}),
    async run(subject) {
      const { bot } = subject;
      using _body = subject.holdBodyStill();
      await placeOnSide(subject);
      for (const { support, held: cells } of SUPPORTS) {
        const dug = subject.world(support);
        const names = () => cells.map((cell) => bot.blockAt(subject.world(cell))?.name);
        assert.ok(names().every((name) => name !== "air"), `before the dig at ${dug}: ${names().join(", ")}`);
        const settled = await settleWithin(subject, bot.dig(bot.blockAt(dug)!, true), ACTION_WALL_MS);
        assert.ok(settled !== null && settled.error === undefined, `dig at ${dug}: ${settled?.error?.message ?? "never ended"}`);
        await answerArrives(subject, () => names().every((name) => name === "air"), `the cells resting on ${dug} did not turn to air: ${names().join(", ")}`);
      }
      await serverQuiet(subject, "the items the digs dropped");
      assert.deepEqual(
        { door: held(subject, "oak_door"), torch: held(subject, "torch"), ladder: held(subject, "ladder"), sign: held(subject, "oak_sign") },
        { door: 1, torch: 2, ladder: 1, sign: 1 },
      );
    },
  };
}

export const supportLost = supportLostAt(20);
export const supportLost10 = supportLostAt(10);
