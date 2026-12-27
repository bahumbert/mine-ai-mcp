import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ModelUnavailable, OpenAiCompatibleModel } from "./chat-model.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.js";

/** An OpenAI-compatible server answering every prompt with `{}`, and `/api/ps` with `ps`; resolves to its base URL. */
async function fakeServer(ps: unknown, status = 200): Promise<{ server: Server; baseUrl: string; bodies: Record<string, unknown>[] }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    const reply = (code: number, body: unknown) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/v1/chat/completions") {
      let text = "";
      request.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      request.on("end", () => {
        bodies.push(JSON.parse(text) as Record<string, unknown>);
        reply(200, { choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 4321 } });
      });
    } else if (request.url === "/api/ps") reply(status, ps);
    else reply(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies };
}

const config = (baseUrl: string, contextTokens: number | null = null) => ({ baseUrl, apiKey: null, model: "qwen3:30b", jsonMode: true, timeoutMs: 5_000, temperature: 0, contextTokens });

test("an Ollama reply carries its prompt size and the context window the model was loaded with", async () => {
  const { server, baseUrl } = await fakeServer({ models: [{ name: "other", context_length: 2048 }, { name: "qwen3:30b", model: "qwen3:30b", context_length: 8192 }] });
  try {
    const model = new OpenAiCompatibleModel(config(baseUrl));
    assert.deepEqual(await model.complete([{ role: "user", content: "hi" }], new AbortController().signal), { text: "{}", promptTokens: 4321, contextTokens: 8192 });
  } finally {
    server.close();
  }
});

test("a configured context wins, and a server that is not Ollama leaves it unknown", async () => {
  const { server, baseUrl } = await fakeServer({}, 404);
  try {
    const signal = new AbortController().signal;
    const configured = new OpenAiCompatibleModel(config(baseUrl, 32768));
    assert.equal((await configured.complete([{ role: "user", content: "hi" }], signal)).contextTokens, 32768);
    const unknown = new OpenAiCompatibleModel(config(baseUrl));
    assert.equal((await unknown.complete([{ role: "user", content: "hi" }], signal)).contextTokens, null);
  } finally {
    server.close();
  }
});

test("a thinking setting is sent as reasoning_effort, and nothing is sent without one", async () => {
  const { server, baseUrl, bodies } = await fakeServer({}, 404);
  try {
    const signal = new AbortController().signal;
    await new OpenAiCompatibleModel({ ...config(baseUrl), reasoningEffort: "none" }).complete([{ role: "user", content: "hi" }], signal);
    await new OpenAiCompatibleModel(config(baseUrl)).complete([{ role: "user", content: "hi" }], signal);
    assert.equal(bodies[0]?.reasoning_effort, "none");
    assert.equal("reasoning_effort" in (bodies[1] ?? {}), false);
  } finally {
    server.close();
  }
});

/** A server that answers `/v1/chat/completions` with `respond` (never when it is null), for the cases the model server fails. */
async function failingServer(respond: ((response: ServerResponse) => void) | null): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((request, response) => {
    request.resume();
    respond?.(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const ASK = [{ role: "user" as const, content: "hi" }];

test("a request that outlives the mocked timeout is ModelUnavailable", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const fetchMock = t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  try {
    const model = new OpenAiCompatibleModel({ ...config("http://model.invalid/v1"), timeoutMs: 50 });
    let finished = false;
    const asked = model.complete(ASK, new AbortController().signal)
      .catch((error: unknown) => error)
      .finally(() => { finished = true; });
    await clock.advance(49);
    assert.equal(finished, false, "the request must stay pending before its deadline");
    await clock.advance(1);
    assert.equal(finished, true, "mocked time must end an unresponsive request");
    const failure = await asked;
    assert.ok(failure instanceof ModelUnavailable);
    assert.ok(failure.cause instanceof DOMException);
    assert.equal(failure.cause.name, "TimeoutError");
  } finally {
    fetchMock.mock.restore();
  }
});

test("an HTTP 503 is ModelUnavailable and keeps the status and the body in its message", async () => {
  const { server, baseUrl } = await failingServer((response) => response.writeHead(503).end("model is loading"));
  try {
    const model = new OpenAiCompatibleModel(config(baseUrl));
    await assert.rejects(model.complete(ASK, new AbortController().signal), (error) => error instanceof ModelUnavailable && /\[LLM_HTTP_503\] qwen3:30b: model is loading/u.test(error.message));
  } finally {
    server.close();
  }
});

test("a refused connection is ModelUnavailable", async () => {
  const { server, baseUrl } = await failingServer(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await assert.rejects(new OpenAiCompatibleModel(config(baseUrl)).complete(ASK, new AbortController().signal), (error) => error instanceof ModelUnavailable);
});

test("a completion that cannot be read is ModelUnavailable", async () => {
  const { server, baseUrl } = await failingServer((response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [] })));
  try {
    await assert.rejects(new OpenAiCompatibleModel(config(baseUrl)).complete(ASK, new AbortController().signal), (error) => error instanceof ModelUnavailable);
  } finally {
    server.close();
  }
});

test("a call aborted by its caller rejects with the abort, not ModelUnavailable", async () => {
  const { server, baseUrl } = await failingServer(null);
  try {
    const controller = new AbortController();
    const asked = new OpenAiCompatibleModel(config(baseUrl)).complete(ASK, controller.signal);
    controller.abort(new Error("stopped"));
    await assert.rejects(asked, (error) => !(error instanceof ModelUnavailable));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

/** A server that records each completion body and answers `refuse(body)`'s status (200: a plain completion). */
async function schemaServer(refuse: (body: Record<string, unknown>) => number): Promise<{ server: Server; baseUrl: string; bodies: Record<string, unknown>[] }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    let text = "";
    request.on("data", (chunk: Buffer) => { text += chunk.toString(); });
    request.on("end", () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      bodies.push(body);
      const status = refuse(body);
      if (status === 200) response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
      else response.writeHead(status).end("refused");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies };
}

const SCHEMA = { type: "object", properties: { say: { type: "string" } }, required: ["say"], additionalProperties: false };
const formatOf = (body: Record<string, unknown> | undefined) => (body?.response_format as { type: string } | undefined)?.type;

test("a schema with jsonMode is sent as json_schema, and no response_format without jsonMode", async () => {
  const { server, baseUrl, bodies } = await schemaServer(() => 200);
  try {
    const signal = new AbortController().signal;
    await new OpenAiCompatibleModel(config(baseUrl)).complete(ASK, signal, { schema: SCHEMA });
    await new OpenAiCompatibleModel({ ...config(baseUrl), jsonMode: false }).complete(ASK, signal, { schema: SCHEMA });
    await new OpenAiCompatibleModel(config(baseUrl)).complete(ASK, signal);
    assert.deepEqual(bodies[0]?.response_format, { type: "json_schema", json_schema: { name: "reply", schema: SCHEMA } });
    assert.equal("response_format" in (bodies[1] ?? {}), false);
    assert.deepEqual(bodies[2]?.response_format, { type: "json_object" });
  } finally {
    server.close();
  }
});

for (const status of [400, 422]) {
  test(`a schema answered ${status} is sent again as json_object, later calls send json_object, and the warning is printed once`, async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { server, baseUrl, bodies } = await schemaServer((body) => (formatOf(body) === "json_schema" ? status : 200));
    try {
      const model = new OpenAiCompatibleModel(config(baseUrl));
      const signal = new AbortController().signal;
      assert.equal(model.holdsSchema, true);
      await model.complete(ASK, signal, { schema: SCHEMA });
      assert.equal(model.holdsSchema, false);
      await model.complete(ASK, signal, { schema: SCHEMA });
      assert.deepEqual(bodies.map(formatOf), ["json_schema", "json_object", "json_object"]);
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      server.close();
    }
  });
}

test("a 400 that also refuses json_object throws, and the next call still sends the schema", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { server, baseUrl, bodies } = await schemaServer(() => 400);
  try {
    const model = new OpenAiCompatibleModel(config(baseUrl));
    const signal = new AbortController().signal;
    await assert.rejects(model.complete(ASK, signal, { schema: SCHEMA }), (error) => error instanceof ModelUnavailable);
    assert.equal(model.holdsSchema, true);
    assert.deepEqual(bodies.map(formatOf), ["json_schema", "json_object"]);
    await assert.rejects(model.complete(ASK, signal, { schema: SCHEMA }), (error) => error instanceof ModelUnavailable);
    assert.deepEqual(bodies.map(formatOf), ["json_schema", "json_object", "json_schema", "json_object"]);
  } finally {
    server.close();
  }
});

test("without jsonMode a schema call answered 400 is sent once, and the model holds no schema", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { server, baseUrl, bodies } = await schemaServer(() => 400);
  try {
    const model = new OpenAiCompatibleModel({ ...config(baseUrl), jsonMode: false });
    assert.equal(model.holdsSchema, false);
    await assert.rejects(model.complete(ASK, new AbortController().signal, { schema: SCHEMA }), (error) => error instanceof ModelUnavailable);
    assert.equal(bodies.length, 1);
  } finally {
    server.close();
  }
});

test("a 500 with a schema throws ModelUnavailable and is not retried", async () => {
  const { server, baseUrl, bodies } = await schemaServer(() => 500);
  try {
    const model = new OpenAiCompatibleModel(config(baseUrl));
    await assert.rejects(model.complete(ASK, new AbortController().signal, { schema: SCHEMA }), (error) => error instanceof ModelUnavailable);
    assert.deepEqual(bodies.map(formatOf), ["json_schema"]);
    assert.equal(model.holdsSchema, true);
  } finally {
    server.close();
  }
});
