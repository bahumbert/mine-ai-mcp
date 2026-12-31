/** The supervisor's public HTTP side: it answers its own diagnostics and forwards every other call to the runtime. */
import type { Request, Response } from "express";
import { request as httpRequest } from "node:http";
import { RUNTIME_RESTART_WINDOW_MS, RUNTIME_RESTARTS_PER_WINDOW } from "./runtime-liveness.js";
import { recentRestarts } from "./runtime-restart.js";
import { answerFailure } from "./runtime-supervisor-failure.js";
import { envelopeSchema } from "./runtime-supervisor-links.js";
import type { PendingRequest, SupervisorParts, SupervisorState } from "./runtime-supervisor-state.js";

/** The body of `GET /diagnostics/runtime`: the state, the heartbeat age and the restarts used (the rule `window`'s count). */
function runtimeDiagnostics(sup: SupervisorState) {
  const windowMs = sup.options.restartWindowMs ?? RUNTIME_RESTART_WINDOW_MS;
  return {
    state: sup.runtime.kind,
    heartbeatAgeMs: sup.clock.now() - sup.lastHeartbeat,
    activity: sup.activity,
    heartbeat: sup.heartbeat,
    outage: sup.outage === null
      ? null
      : {
        reason: sup.outage.reason,
        final: sup.outage.final,
        attempt: sup.outage.attempts,
        // A wait for the next try is a failed state with its timer set; no timer means the reconnect stopped.
        retrying: !(sup.runtime.kind === "failed" && sup.restartTimer === null),
      },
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
export function routeSupervisorRequest(parts: SupervisorParts, request: Request, response: Response): void {
  const { sup, pending } = parts;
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
      void parts.fail("RUNTIME_EXITED", `Runtime transport failed: ${error.message}`);
  });
  response.once("close", () => {
    pending.delete(entry);
    upstream.destroy();
  });
  upstream.end(body);
}
