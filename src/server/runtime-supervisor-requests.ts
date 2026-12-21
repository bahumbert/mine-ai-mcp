/** The supervisor's public HTTP side: it answers its own diagnostics and forwards every other call to the runtime. */
import type { Request, Response } from "express";
import { request as httpRequest, type ClientRequest, type ServerResponse } from "node:http";
import { z } from "zod";
import { RUNTIME_RESTART_WINDOW_MS, RUNTIME_RESTARTS_PER_WINDOW } from "./runtime-liveness.js";
import { recentRestarts } from "./runtime-restart.js";
import type { ObservedFailureCode, RuntimeFailure, SupervisorState } from "./runtime-supervisor.js";

const envelopeSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.object({ name: z.string().optional() }).optional(),
});

/** One call the supervisor forwarded and has not answered yet. */
export interface PendingRequest {
  readonly response: ServerResponse;
  readonly upstream: ClientRequest;
  readonly id: string | number | null;
  readonly method: string | null;
  readonly tool: string | null;
  readonly path: string;
  readonly httpMethod: string;
}

/** Answers one pending MCP call (or a probe) with the failure: a JSON-RPC error, or the SSE stream's last event. */
export function answerFailure(response: ServerResponse, id: string | number | null, failure: RuntimeFailure) {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message: `[${failure.code}] ${failure.message}`, data: failure },
  });
  if (response.headersSent) {
    if (String(response.getHeader("content-type")).includes("text/event-stream"))
      response.end(`\n\nevent: message\ndata: ${body}\n\n`);
    else response.destroy(new Error(failure.message));
    // A completed JSON-RPC exchange uses HTTP 200 even when its result is an
    // error. HTTP 503 makes the SDK discard the structured MCP error as a
    // transport failure. Observational HTTP requests still receive 503.
  } else response.writeHead(id === null ? 503 : 200, { "content-type": "application/json" }).end(body);
}

/** The body of `GET /diagnostics/runtime`: the state, the heartbeat age and the restarts used. */
function runtimeDiagnostics(sup: SupervisorState) {
  const windowMs = sup.options.restartWindowMs ?? RUNTIME_RESTART_WINDOW_MS;
  return {
    state: sup.runtime.kind,
    heartbeatAgeMs: sup.clock.now() - sup.lastHeartbeat,
    activity: sup.activity,
    heartbeat: sup.heartbeat,
    restarts: {
      used: recentRestarts(sup, windowMs).length,
      budget: sup.options.restartsPerWindow ?? RUNTIME_RESTARTS_PER_WINDOW,
      windowMs,
      startRetries: sup.startFailures,
    },
  };
}

/**
 * One public HTTP request: the diagnostics are answered here; while the runtime is not ready the caller gets its state
 * or its failure; otherwise the request is forwarded to the runtime and `fail` is called when that transport breaks.
 */
export function routeSupervisorRequest(
  sup: SupervisorState,
  pending: Set<PendingRequest>,
  fail: (code: ObservedFailureCode, message: string) => Promise<void>,
  request: Request,
  response: Response,
): void {
  if (request.method === "GET" && request.path === "/diagnostics/runtime") {
    response.json(runtimeDiagnostics(sup));
    return;
  }
  const parsed = envelopeSchema.safeParse(request.body);
  const envelope = parsed.success ? parsed.data : null;
  if (sup.runtime.kind !== "ready") {
    const failure = sup.runtime.kind === "failed" ? sup.runtime.failure : null;
    if (failure && request.path === "/mcp" && envelope?.id !== undefined) {
      answerFailure(response, envelope.id, failure);
      return;
    }
    response.status(503).json({
      ok: false,
      runtime: { state: sup.runtime.kind, failure },
      minecraft: { connected: false },
      error: failure
        ? `[${failure.code}] ${failure.message}`
        : "Minecraft runtime is starting or saving its failure.",
    });
    return;
  }
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  const headers = { ...request.headers };
  delete headers["transfer-encoding"];
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
  const upstream = httpRequest({
    hostname: "127.0.0.1",
    port: sup.runtime.port,
    method: request.method,
    path: request.originalUrl,
    headers,
  });
  const entry: PendingRequest = {
    upstream,
    response,
    id: envelope?.id ?? null,
    method: envelope?.method ?? null,
    tool: envelope?.params?.name ?? null,
    path: request.path,
    httpMethod: request.method,
  };
  pending.add(entry);
  sup.recorder.record("http_request", { id: entry.id, method: entry.method, tool: entry.tool, path: request.path });
  upstream.on("response", (reply) => {
    response.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(response);
  });
  upstream.on("error", (error) => {
    if (!pending.has(entry)) return; // A cancelled HTTP request does not mean the runtime failed.
    if (sup.runtime.kind === "failed") answerFailure(response, entry.id, sup.runtime.failure);
    else if (sup.runtime.kind !== "failing" && !sup.stopping)
      void fail("RUNTIME_EXITED", `Runtime transport failed: ${error.message}`);
  });
  response.once("close", () => {
    pending.delete(entry);
    upstream.destroy();
  });
  upstream.end(body);
}
