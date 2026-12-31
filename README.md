# Mine AI

Several independent AI players in one Minecraft Java 1.21.4 world, as companions or rivals. You talk to them in the
game chat, in plain language, and an AI model you choose plays each of them: a model on your own PC through Ollama, or
any OpenAI-compatible service.

The project is a pre-alpha: expect rough edges.

## Install on Windows

Download the setup from the [releases page](https://github.com/bahumbert/mine-ai-mcp/releases), then follow the
[Windows guide](docs/install/windows.md). It installs the players and, if you want them, a local Minecraft server and a
local AI model.

**The setup is unsigned on purpose for now**, so Windows warns you when you open it. The
[guide](docs/install/windows.md#the-windows-warning) says what you will see and how to check your download.

## Other ways to install

- [Run from source](docs/install/from-source.md) with Bun.
- [Connect an MCP client](docs/mcp/clients.md): Mine AI includes an MCP server, so Claude Code, VS Code or Cursor can
  drive a player too.
- [Run Claude Code and a Minecraft server in Docker](docker/README.md).

## Good to know

- [Limitations](docs/mcp/limitations.md) of the MCP server
- [Privacy](docs/privacy.md): every network contact, and who chooses it
- [Code signing](docs/code-signing-policy.md): why the setup is unsigned, and what is in it

## Credits and licence

A fork of [Mine AI MCP](https://github.com/aibengineering/mine-ai-mcp) by AI Bengineering, whose MCP server it is built on:
[more on the original project](docs/original-project.md). The pages on its [MCP server](docs/mcp/README.md),
[navigation](docs/navigation/README.md) and [survival](docs/survival/README.md) are the original project's; this fork has
changed since. The fork will take a name of its own before a stable release.

[MIT](LICENSE)
