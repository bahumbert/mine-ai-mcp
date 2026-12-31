# Run from source

## Requirements

- [Bun](https://bun.sh) 1.4 or newer, and Git.
- A Minecraft Java 1.21.4 server with `online-mode=false`, so the players can join without Minecraft accounts.
- An AI model: [Ollama](https://ollama.com) on your PC, or an OpenAI-compatible service.

## Install

```sh
git clone https://github.com/bahumbert/mine-ai-mcp.git
cd mine-ai-mcp
bun install
```

## Choose the AI model

Create a file named `.env` in the `mine-ai-mcp` folder. It is ignored by Git; never publish it, since it holds your key.

```sh
MINE_AI_LLM_BASE_URL=http://127.0.0.1:11434/v1   # Ollama on this PC, or the address of your service
MINE_AI_LLM_API_KEY=                             # empty for Ollama
MINE_AI_LLM_MODEL=                               # the model name
```

## Choose the players

The example characters are in [packaging/personas](../../packaging/personas). Copy one to a `personas` folder and change its
`username` and `description` to make your own.

## Start

Start one host per player, each with its own port, then the program that plays them:

```sh
# Terminal 1, one per player
bun src/server/host.ts --minecraft-host 127.0.0.1 --minecraft-port 25565 --version 1.21.4 --username Ayla --instance-id Ayla --listen-port 25575

# Terminal 2
bun run brain --agent packaging/personas/ayla.json=http://127.0.0.1:25575/mcp
```

For more players, add one `--agent <file>=<address>` for each. Then join the server and talk to them in the chat.
`bun run brain --help` lists the other options.
