# Connect an MCP client

Start the [Docker playthrough stack](../../docker/README.md) or the
[standalone host](README.md) first. The endpoint is
`http://localhost:25575/mcp` (Streamable HTTP); `/health` reports host status.
These commands register a running server with your client; they do not install
or start Minecraft. This package is not yet published to npm, so there is no
`npx` or `bunx` package-install command to advertise yet.

## Allow long Minecraft actions

Configure your harness's **tool execution and idle timeouts**, not just its
connection/startup timeout. Smelting a stack in one ordinary furnace takes over
ten minutes; collection and travel can also be long-running. In our Claude Code
2.1.268 run, a smelting call hit the HTTP client's five-minute idle timeout while
the server continued working. A timed-out client request does not prove the
Minecraft action stopped: inspect status before retrying; another action may
return `ACTION_BUSY`.

We use **3600000 ms (one hour) per Minecraft call** to give these actions headroom
while retaining a finite client wait. Increase it for longer intended actions.
Client settings are not interchangeable: check both idle and overall limits in
any harness you use, and any proxy between it and the server.

## Claude Code

Register the server with the timeout included (Bash/WSL or PowerShell):

```sh
claude mcp add-json --scope project minecraft '{"type":"http","url":"http://localhost:25575/mcp","timeout":3600000}'
```

In Windows Command Prompt, use escaped double quotes instead:

```cmd
claude mcp add-json --scope project minecraft "{\"type\":\"http\",\"url\":\"http://localhost:25575/mcp\",\"timeout\":3600000}"
```

The resulting `.mcp.json` configuration is:

```json
{
  "mcpServers": {
    "minecraft": {
      "type": "http",
      "url": "http://localhost:25575/mcp",
      "timeout": 3600000
    }
  }
}
```

Claude Code's per-server `timeout` controls execution time and, since v2.1.203,
also sets the minimum idle window. `MCP_TIMEOUT` is only the startup timeout;
raising `MCP_TOOL_TIMEOUT` alone does not remove the separate idle limit.
See [Claude MCP setup](https://code.claude.com/docs/en/mcp) and
[timeout variables](https://code.claude.com/docs/en/env-vars).
Our container uses the same setting in [docker/mcp.json](../../docker/mcp.json).
Rebuild the image before the next run to include config changes; editing the
checkout does not change a running Claude process.

## VS Code and Cursor

VS Code provides a registration command (Bash/WSL or PowerShell):

```sh
code --add-mcp '{"name":"minecraft","type":"http","url":"http://localhost:25575/mcp"}'
```

Run it for the VS Code installation/profile where your agent runs. You can also
use **MCP: Add Server** in the Command Palette. See
[VS Code MCP setup](https://code.visualstudio.com/docs/agent-customization/mcp-servers).

For Cursor, add this to `.cursor/mcp.json` or your user `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "minecraft": { "url": "http://localhost:25575/mcp" }
  }
}
```

Cursor also supports [one-click MCP install links](https://prod.cursor.com/docs/mcp/install-links).
These VS Code/Cursor examples register the connection only; they do not establish
a one-hour timeout. Verify your client's long-call behavior before a playthrough;
do not assume Claude's `timeout` field works in another client's schema.
