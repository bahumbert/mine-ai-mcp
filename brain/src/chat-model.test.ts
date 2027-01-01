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

test("a request leaves no deadline timer once it is answered, refused or aborted by its caller", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let reply: "answer" | "refuse" | "hang" = "answer";
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (!String(input).endsWith("/chat/completions")) return Response.json({ models: [] });
    if (reply === "refuse") return new Response("overloaded", { status: 500 });
    if (reply === "answer") return Response.json({ choices: [{ message: { content: "{}" } }] });
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  try {
    const model = new OpenAiCompatibleModel(config("http://model.invalid/v1"));
    await model.complete(ASK, new AbortController().signal);
    assert.equal(clock.pendingGlobalTimers(), 0, "the answered request left its deadline timer armed");
    reply = "refuse";
    await assert.rejects(model.complete(ASK, new AbortController().signal), ModelUnavailable);
    assert.equal(clock.pendingGlobalTimers(), 0, "the refused request left its deadline timer armed");
    reply = "hang";
    const controller = new AbortController();
    const asked = model.complete(ASK, controller.signal);
    controller.abort(new Error("stopped"));
    await assert.rejects(asked, (error) => !(error instanceof ModelUnavailable));
    assert.equal(clock.pendingGlobalTimers(), 0, "the aborted request left its deadline timer armed");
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
