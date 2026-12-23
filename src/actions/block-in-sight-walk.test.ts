// The one sight walk: digging is allowed for a near walk and refused for the walk to a standing place; the signal goes on.
import assert from "node:assert/strict";
import test from "node:test";
import { sightWalkWith } from "./block-in-sight.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";

test("the sight walk without digging asks the movements for no digging, and the walk with it asks for the default", async () => {
  const { bot } = createFakeBot();
  const calls: { movements: unknown; goal: unknown; signal?: unknown }[] = [];
  const parts = {
    navigate: async (options: { movements: unknown; goal: unknown; signal?: AbortSignal }) => {
      calls.push(options);
      return { status: "completed", elapsedMs: 1 } as const;
    },
    createMovements: (_bot: unknown, options?: { allowDigging?: boolean }) => ({ options }),
  } as unknown as Parameters<typeof sightWalkWith>[1];
  const signal = new AbortController().signal;
  const walk = sightWalkWith(bot, parts, signal);
  const goal = { kind: "goal" };

  await walk(goal as never, { allowDigging: false });
  await walk(goal as never, { allowDigging: true });

  assert.deepEqual(calls[0]?.movements, { options: { allowDigging: false } });
  assert.deepEqual(calls[1]?.movements, { options: undefined });
  assert.equal(calls[0]?.goal, goal);
  assert.equal(calls[0]?.signal, signal);
});
