// The brain's read of view_animals: the arguments it sends, the groups it keeps, and a refused read as a thrown error.
import assert from "node:assert/strict";
import test from "node:test";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const min = { x: 0, y: 64, z: 0 };
const max = { x: 4, y: 66, z: 4 };

function replying(data: Record<string, unknown>, seen: { name?: string; arguments?: Record<string, unknown> }): ToolClient {
  return {
    callTool: async (input) => {
      seen.name = input.name;
      seen.arguments = input.arguments;
      return { structuredContent: { response: { format: "json", data: { result: data } } } };
    },
    close: async () => {},
  };
}

test("viewAnimals sends the box and margin, and keeps the groups and loaded flag", async () => {
  const seen: { name?: string; arguments?: Record<string, unknown> } = {};
  const groups = [{ name: "cow", age: "adult", inside: 2, near: 0 }, { name: "cow", age: "young", inside: 1, near: 1 }];
  const read = await McpBotRuntime.over(replying({ status: "succeeded", loaded: false, groups }, seen), "Ayla").viewAnimals(min, max, 1);
  assert.deepEqual(read, { loaded: false, groups });
  assert.equal(seen.name, "view_animals");
  assert.deepEqual(seen.arguments?.min, min);
  assert.deepEqual(seen.arguments?.max, max);
  assert.equal(seen.arguments?.margin, 1);
});

test("viewAnimals throws a read that did not finish, with the runtime's words", async () => {
  for (const status of ["failed", "partial", "cancelled"]) {
    const client = replying({ status, error: "[VIEW_ANIMALS_TOO_LARGE] The box is too big." }, {});
    await assert.rejects(McpBotRuntime.over(client, "Ayla").viewAnimals(min, max, 0), /VIEW_ANIMALS_TOO_LARGE/u);
  }
});

test("viewAnimals refuses a succeeded read with an unknown age", async () => {
  const client = replying({ status: "succeeded", loaded: true, groups: [{ name: "cow", age: "grown", inside: 1, near: 0 }] }, {});
  await assert.rejects(McpBotRuntime.over(client, "Ayla").viewAnimals(min, max, 0));
});
