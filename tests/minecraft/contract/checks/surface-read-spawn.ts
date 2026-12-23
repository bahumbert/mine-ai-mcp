/**
 * `view_blocks` `surface` at spawn on the real server: one 64 by 64 read centred on the bot, timed. Every column of the
 * contract arena (`ARENA`, a stone floor at -61, its top at -60) that the read answers has its feet level at -60. The rest
 * of the read is counted, not asserted: it is the template's world, not the arena. The arena sits in the lane's world, so
 * its columns are placed with the subject's `world`, never at the origin. The 50 ms bar of plan 2026-12-21-land-plots-w2
 * Task 3c is judged on this server run: it ran on 2026-12-21, 6 of 6, 3.9-10.0 ms (facts `land-plot-surface.md` "Measured").
 * The shared fake sends no heightmap, so a surface read answers null there (`waitsForFake`).
 */
import assert from "node:assert/strict";
import { parseViewBlocksRequest } from "../../../../src/actions/view-blocks/contract.ts";
import { viewBlocks } from "../../../../src/actions/view-blocks/view-blocks.ts";
import type { ContractCheck } from "../checks.ts";
import { ARENA } from "../setup-commands.ts";

const SIDE = 64;
const FEET_LEVEL = -60;

export const surfaceReadSpawn: ContractCheck = {
  name: "surface-read-spawn",
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  waitsForFake: "the shared fake sends no map_chunk heightmap, so a surface read has no height hint there (heightmap-in-chunk-packet)",
  // A server answer runs at both rates (test-writing T14): the read is not paced by the server, so the same answer must hold at 20 and 10.
  fakeTickRates: [20, 10],
  async run({ bot, world }) {
    const { x, z } = bot.entity.position.floored();
    const min = { x: x - SIDE / 2, z: z - SIDE / 2 };
    const max = { x: x + SIDE / 2 - 1, z: z + SIDE / 2 - 1 };
    const started = performance.now();
    const result = viewBlocks(bot, parseViewBlocksRequest({ surface: { min, max } }));
    const ms = performance.now() - started;
    assert.equal(result.status, "succeeded", "the surface read");
    const surface = result.blocks.surface;
    assert.ok(surface, "the surface read answers its rows");
    const columns = surface.rows.flatMap((row) => row.columns.map((column, index) => ({ x: min.x + index, z: row.z, column })));
    const answered = columns.filter(({ column }) => column !== null);
    assert.ok(answered.length > 0, "the chunks loaded around the spawn answer their columns");
    const origin = world([0, FEET_LEVEL, 0]);
    const arena = columns.filter((cell) => Math.abs(cell.x - origin.x) <= ARENA.radius && Math.abs(cell.z - origin.z) <= ARENA.radius);
    const arenaAnswered = arena.flatMap(({ column }) => (column === null ? [] : [column]));
    assert.equal(arenaAnswered.length, arena.length, "every arena column is loaded and answered");
    for (const [groundY] of arenaAnswered) assert.equal(groundY, FEET_LEVEL, "an arena column's feet level is the stone's top");
    return `MEASURED surface ${SIDE}x${SIDE} read at spawn: ${ms.toFixed(1)} ms, ${answered.length}/${columns.length} columns answered, ${arenaAnswered.length}/${arena.length} arena columns at feet ${FEET_LEVEL}`;
  },
};
