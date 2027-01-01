/** The work of a build within reach of where the bot stands: digging the wrong cells, placing the missing ones, using the others. */
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import { createTurnYield } from "../../../utils/turn-yield.js";
import type { MovementPolicy } from "../../index.js";
import type { BuildCell } from "./build-cell.js";
import type { BuildRequest, BuildTargeting } from "./build-process.js";
import { centreToWork } from "./build-stance.js";
import { coveredOnceFilled } from "./covered-cell.js";
import { digCell } from "./dig-cell.js";
import { awaitFallDamage } from "./hurting-falls.js";
import { placeCell } from "./place-cell.js";
import { useCell } from "./use-cell.js";

/**
 * The first cell in work order that can be worked from where the body is. A cell to fill waits while a cell beside it,
 * diggable from here, shows a face only through it: filled first, that cell would be covered for good (the foundation
 * beside a door, village run J1).
 */
function nextInReach(bot: Bot, targeting: BuildTargeting): BuildCell | undefined {
  const here = (cell: BuildCell) => targeting.reaches(cell.position) && targeting.canWorkFrom(cell, bot.entity.position);
  const targets = targeting.targets();
  const next = targets.find(here);
  if (next === undefined || targeting.stateOf(next).kind !== "placeable") return next;
  const filled = asVec3(next.position);
  return targets.find((cell) => targeting.stateOf(cell).kind === "diggable" && coveredOnceFilled(bot, asVec3(cell.position), filled) && here(cell)) ?? next;
}

/**
 * Baritone's builder breaks and places in reach before it will consider
 * pathing anywhere. Lowest first, refreshing after each so a cell placed this
 * pass supports the next; a cell that fails is refused for the run.
 */
export async function workInReach(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  signal?: AbortSignal,
): Promise<boolean> {
  let worked = false;
  let centred = false;
  const turn = createTurnYield("build work in reach", request.turnYield);
  for (;;) {
    await turn();
    signal?.throwIfAborted();
    if (request.stopSignal?.aborted || targeting.unconfirmedStop !== null) return worked;
    // Looked at after the turn: the bot has usually just arrived, or packets handled during the turn changed the
    // cells or the inventory, so what is in reach, occupied, or enclosing is not what the last look said.
    targeting.refresh();
    const target = nextInReach(bot, targeting);
    if (!target) {
      // Once a call: the route's goal judged this cell from its centre, where the body may not be.
      if (centred || !(await centreToWork(bot, request, targeting, signal))) return worked;
      centred = true;
      continue;
    }
    const state = targeting.stateOf(target);
    // While the damage of the last fall is untold, a dig that drops the body was judged by the health from before it.
    if (state.kind === "diggable" && (await awaitFallDamage(bot, target.position, request.stopSignal, signal))) continue;
    const workBefore = targeting.workDone;
    if (state.kind === "diggable") await digCell(bot, request, targeting, movements, target, state.holds, signal);
    else if (state.kind === "placeable") {
      // The body moved off before the click: where it stands now is for the caller's next look (the route), not this loop's.
      if (!(await placeCell(bot, request, targeting, target, state, signal))) return worked;
    } else if (state.kind === "usable") {
      if (!(await useCell(bot, targeting, target, signal))) return worked;
    } else {
      // A cell within reach that still reads as unloaded is nothing to work on.
      return worked;
    }
    // Nothing dug, placed, used or newly given up on: the same cell would be picked again for ever (run 54).
    if (targeting.workDone === workBefore) return worked;
    worked = true;
  }
}
