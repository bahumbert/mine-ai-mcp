# Mine AI

Several independent AI players in one Minecraft Java 1.21.4 world, as companions or rivals. They gather, craft, fight,
build shelters and settle with each other, toward a small civilisation.

- **You talk to them in the game chat**, in plain language.
- **Their choices are not scripted.** Each player has a character of its own (a *persona*), and an AI model decides what it
  does next.
- **You choose the model**: on your PC through Ollama, or any OpenAI-compatible service.

The project is a pre-alpha: expect rough edges.

## Install on Windows

Download the setup from the [releases page](https://github.com/bahumbert/mine-ai-mcp/releases), then follow the
[Windows guide](docs/install/windows.md). It installs the players and, if you want them, a local Minecraft server and a
local AI model.

**The setup is unsigned on purpose for now**, so Windows warns you when you open it. The
[guide](docs/install/windows.md#the-windows-warning) says what you will see and how to check your download.

## Run from source

You need [Bun](https://bun.sh) 1.4 or newer, Git, and a Minecraft Java 1.21.4 server.

```sh
git clone https://github.com/bahumbert/mine-ai-mcp.git
cd mine-ai-mcp
bun install
```

Then start one host per player, and the brain that plays them: [brain/README.md](brain/README.md#run). The example
characters are in [packaging/personas](packaging/personas).

## Documentation

| Page | What it holds |
|---|---|
| [Windows guide](docs/install/windows.md) | Installing, settings, game commands, updating, uninstalling |
| [The brain](brain/README.md) | How a player thinks, its persona, its AI model |
| [The MCP server](docs/mcp/README.md) | The tools that act in the game, and their reference pages |
| [Connect an MCP client](docs/mcp/clients.md) | Driving one bot from Claude Code, VS Code or Cursor |
| [Navigation](docs/navigation/README.md), [Survival](docs/survival/README.md) | How a bot moves, and how it stays alive |
| [Limitations](docs/mcp/limitations.md) | What the MCP server does not do |
| [Privacy](docs/privacy.md) | Every network contact, and who chooses it |
| [Code signing](docs/code-signing-policy.md) | Why the setup is unsigned, and what is in it |

## Credits and licence

A fork of [Mine AI MCP](https://github.com/aibengineering/mine-ai-mcp) by AI Bengineering, whose MCP server it is built on:
[more on the original project](docs/original-project.md). The fork will take a name of its own before a stable release.

[MIT](LICENSE)
