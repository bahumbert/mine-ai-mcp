// A real craft cut half way answers no result: what it made by then still reaches the trades, through the action service, the runtime client and the body.
import assert from "node:assert/strict";
import test from "node:test";
import { createCraftItemAction } from "../../../src/actions/craft-item/index.ts";
import type { NavigationRuntime } from "../../../src/navigation/index.ts";
import { ActionRunner } from "../../../src/session/action-runner.ts";
import { AsyncActions } from "../../../src/session/async-actions.ts";
import { craftingBot } from "../../../src/test-support/crafting.ts";
import { Body } from "../body.ts";
import { type ItemCount, McpBotRuntime, type ToolClient } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { bringing } from "./action-yields.ts";

/** The runtime's action service with its real craft, as the brain's body calls it. */
function craftingBody(bot: ReturnType<typeof craftingBot>["bot"]): { body: Body; receipts: unknown[] } {
  const runner = new ActionRunner();
  const service = new AsyncActions(runner, runner.run);
  const action = createCraftItemAction(bot, {} as NavigationRuntime);
  const receipts: unknown[] = [];
  const client: ToolClient = { close: async () => {}, callTool: async ({ name, arguments: args = {} }) => {
    const answer = async (): Promise<unknown> => {
      if (name === "wait_for_action") return service.wait(String(args.action_id), Number(args.timeout_ms));
      if (name === "cancel_foreground_action") return service.cancel(String(args.action_id), String(args.reason));
      const { submission_id, wait_timeout_ms, rationale: _rationale, response_format: _format, ...input } = args;
      const accepted = await service.submit(action, input, { submission_id: String(submission_id) }, 1);
      return accepted.state === "accepted" ? service.wait(accepted.actionId, Number(wait_timeout_ms)) : accepted;
    };
    const data = await answer();
    if (typeof data === "object" && data !== null && "state" in data && data.state === "settled" && "output" in data) receipts.push((data.output as { result: unknown }).result);
    return { structuredContent: { response: { format: "json", data } } };
  } };
  return { body: new Body(McpBotRuntime.over(client, "Ayla"), () => {}), receipts };
}

test("a craft of 8 planks cut after 4, with 5 more handed over meanwhile, brought 4", async () => {
  const { bot, counts } = craftingBot({ oak_log: 2 });
  const planks = bot.registry.itemsByName.oak_planks!.id;
  const stop = new AbortController();
  const craft = bot.craft.bind(bot);
  bot.craft = async (recipe, count, table, options) => {
    await craft(recipe, 1, table, options);
    counts.set(planks, (counts.get(planks) ?? 0) + 5);
    stop.abort();
    await new Promise<void>((resolve) => { if (options?.signal?.aborted === true) resolve(); else options?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
    options?.onCrafted?.(recipe.result);
    throw new Error("Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks");
  };
  const { body, receipts } = craftingBody(bot);
  const told: (readonly ItemCount[])[] = [];
  const context = { runtime: new FakeRuntime(), takingOut: () => (brought: readonly ItemCount[]) => { told.push(brought); } };
  const input = { items: [{ item_name: "oak_planks", count: 8 }] };

  const outcome = await bringing(context, { tool: "craft_item", input }, () => body.act("craft_item", input, "planks", { signal: stop.signal }));

  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(receipts.map((result) => Object.keys(result as object).sort()), [["error", "kind", "status"]], "the result itself tells no counts");
  assert.equal(counts.get(planks), 9);
  assert.deepEqual(told, [[{ item: "oak_planks", count: 4 }]]);
});
