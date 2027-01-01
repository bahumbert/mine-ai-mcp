// The MCP client every brain connection to a runtime uses: what it validates of a reply, and what it declares to the server
// (moved out of runtime-client.ts to keep that file under its size limit).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import { CHEST_GRANTS_CAPABILITY } from "#src/actions/chest-access/contract.ts";

/**
 * An output-schema validator that accepts every reply. The SDK client builds one AJV validator per listed tool's
 * output schema at `listTools` (`client/index.js:535`, used only by `callTool`, `:108`): ~1.2 GB and 13 s per Client for
 * the runtime's catalog (spec 2026-10-25-memory-per-bot, measured with `.agent/scripts/ops/mcp-tools-mem.ts`). The
 * server already checks each output against its schema (`McpServer.validateToolOutput`, `sdk/dist/esm/server/mcp.js:132,185`)
 * and the brain reads every reply through its own zod schemas (`callOnce` and each method's schema). The SDK's other
 * check, a tool with an output schema answering without structured content, does not use the validator and stays.
 * `src/server/mcp-client-options.ts` holds the same three lines for `src/` (the brain imports nothing from there).
 */
const ACCEPT_ANY_OUTPUT: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

/**
 * The MCP client every brain connection uses (a first connection and each reconnect): no output-schema validators, and it
 * declares the chest-grants capability, without which the runtime refuses `chest_access` (spec 2026-12-23-collab-s2a-chests D3).
 */
export function newToolClient(clientName: string): Client {
  return new Client({ name: clientName, version: "0.1.0" }, { jsonSchemaValidator: ACCEPT_ANY_OUTPUT, capabilities: { experimental: { [CHEST_GRANTS_CAPABILITY]: {} } } });
}
