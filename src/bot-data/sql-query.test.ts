import assert from "node:assert/strict";
import test from "node:test";
import { installMinecraftKnowledge } from "./minecraft-knowledge.js";
import { actionCatalogRows, defineSqlQuery, installActionQueryCatalogOp, querySqlQuery } from "./sql-query.js";
import { openReplayableBotData, temporaryBotData } from "../test-support/bot-data.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";

const REGISTRY = createFakeBot().bot.registry;

test("binds one canonical query definition for both execution and catalog inspection", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  await installMinecraftKnowledge(data, REGISTRY);

  const query = defineSqlQuery({
    id: "test-value",
    produces: "The supplied test value.",
    parameterNames: ["value"] as const,
    sql: "SELECT ? AS value",
    parseRow: (row) => ({ value: Number(row.value) }),
  });

  assert.deepEqual(await querySqlQuery(data, query.bind({ value: 42 })), [{ value: 42 }]);

  await data.run(installActionQueryCatalogOp, actionCatalogRows([{ actionName: "test", queries: [query] }]));
  assert.deepEqual(
    data.read("SELECT action_name, query_id, produces, parameter_names, sql FROM knowledge.action_queries"),
    [
      {
        action_name: "test",
        query_id: "test-value",
        produces: "The supplied test value.",
        parameter_names: '["value"]',
        sql: "SELECT ? AS value",
      },
    ],
  );
  assert.deepEqual(
    data.read(
      "SELECT description FROM data_dictionary WHERE database_name = 'knowledge' AND table_name = 'action_queries' AND column_name = 'query_id'",
    ),
    [{ description: "Stable identifier returned in that action's source evidence." }],
  );
});

test("a replacement worker publishes the posted action catalog again", async (t) => {
  const { data, replaceWorker } = await openReplayableBotData(t, "catalog-replay");
  await installMinecraftKnowledge(data, REGISTRY);
  const query = defineSqlQuery({
    id: "test-value",
    produces: "The supplied test value.",
    parameterNames: ["value"] as const,
    sql: "SELECT ? AS value",
    parseRow: (row) => ({ value: Number(row.value) }),
  });
  data.post(installActionQueryCatalogOp, actionCatalogRows([{ actionName: "test", queries: [query] }]));
  // The store answers in call order: the posted catalog has run once this read answers.
  await data.query("SELECT 1");
  await replaceWorker();
  assert.deepEqual(await data.query("SELECT count(*) AS n FROM knowledge.action_queries"), [{ n: 1 }]);
});
