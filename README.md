# CraftyFolk

AI characters that live in your Minecraft Java 1.21.4 world, as companions or as rivals. You talk to them in the game
chat, in plain language, and an AI model you choose plays each of them.

The project is a pre-alpha: expect rough edges.

## Install

There are two ways to install it: the Windows installer, which needs no terminal, or by hand from the source.

### With the Windows installer

Download the setup from the [releases page](https://github.com/bahumbert/mine-ai-mcp/releases), then follow the
[Windows guide](docs/install/windows.md). It installs the characters and, if you want them, a local Minecraft server and
a local AI model.

**The setup is unsigned on purpose for now**, so Windows warns you when you open it. The
[guide](docs/install/windows.md#the-windows-warning) says what you will see and how to check your download.

The name CraftyFolk is new. The setup, its Start menu entry and the `mine-ai` command still carry the earlier name,
Mine AI, and the guides call the characters bots.

### By hand, from the source

You need [Bun](https://bun.sh), Git, a Minecraft Java 1.21.4 server and an AI model. The
[source guide](docs/install/from-source.md) gives the commands: get the code, choose the model, then start one program
per character and the one that plays them.

Two other setups exist for people who already use these tools:

- [Connect an MCP client](docs/mcp/clients.md): the characters act through an MCP server, so Claude Code, VS Code or
  Cursor can drive one too.
- [Run Claude Code and a Minecraft server in Docker](docker/README.md).

## What CraftyFolk is

CraftyFolk puts a few characters in your world and lets an AI model play each of them. The model can run on your own
graphics card, through Ollama, or on any OpenAI-compatible service.

Every character has a file that says who it is. Fifteen examples come with the setup: Ayla is a cheerful wanderer who
treats you as her travel partner, and Dirk is a prospector who never trades without a profit. You can change them or
write your own. There are no command words to learn. You say what you want in the chat, and what a character does
about it is its own decision: a companion will usually help, and a rival may well say no.

Left alone, they live in the world the way a player does. In our test games they cut wood, mine for iron, craft
tools, eat, fight monsters or hide from them at night, and build themselves a house. Farming and keeping animals
work only part of the time so far. They are also slow: with a model on your own PC a character often takes many
seconds to decide what to do next, and now and then one gets stuck.

Where we want to take it is a world in which these characters know each other, settle side by side, trade and
quarrel, with you among them as a friend or as a rival.

## Good to know

- [Limitations](docs/mcp/limitations.md) of the MCP server
- [Privacy](docs/privacy.md): every network contact, and who chooses it
- [Code signing](docs/code-signing-policy.md): why the setup is unsigned, and what is in it

## Where it comes from

CraftyFolk started as a fork of [Mine AI MCP](https://github.com/aibengineering/mine-ai-mcp) by AI Bengineering, and
its characters still move, mine and build through that project's MCP server. There is
[more on the original project](docs/original-project.md), with the game in which its agent beat the Ender Dragon. The
pages on its [MCP server](docs/mcp/README.md), [navigation](docs/navigation/README.md) and
[survival](docs/survival/README.md) are the original project's own; our code has changed since they were written.

## Licence

[MIT](LICENSE)
