# CraftyFolk on Windows

CraftyFolk puts one or more AI players (bots) into a Minecraft Java 1.21.4 server. The installer sets up everything the
bots need; you do not need a terminal, WSL, Git or administrator rights.

See also the [code signing policy](../code-signing-policy.md) (why the installer is unsigned, and what is in it) and the
[privacy page](../privacy.md) (every network contact CraftyFolk makes, and who chooses it).

## Requirements

- Windows 10 or 11, 64-bit.
- Minecraft Java Edition 1.21.4, to join the same server as the bots.
- To run the AI model **on your PC**: a graphics card and memory big enough for it. The installer checks both and
  tells you when your PC falls short (the minimums are `ollama.minVramGiB`, graphics memory, and `ollama.minRamGiB`,
  RAM, in `packaging/manifest.json` of the source).
- Otherwise, a **remote endpoint**: any OpenAI-compatible service (a URL, an API key, a model name). The installer
  sends one test request before it accepts it.

## The Windows warning

The installer is unsigned on purpose for now ([why](../code-signing-policy.md)), so Windows usually stops it the first time
with "Windows protected your PC". First check that the file comes from the project's
[releases page](https://github.com/bahumbert/mine-ai-mcp/releases). Then choose **More info**, then **Run anyway**.

To check that your download is the released file, run this in a Command Prompt in the folder it is in. Put the version of the file you downloaded where it says `<version>`:

```cmd
certutil -hashfile CraftyFolk-Setup-<version>.exe SHA256
```

The result must be the same as the one in the release's `.sha256` file. If it is not, delete the file and download it again.

## What the installer downloads, and from where

Each download is pinned to an exact version and checked against a SHA-256 hash (Mojang's SHA-1 for the server
file) before anything runs. A file that fails the check is deleted and the step stops with a message.

| What | When | From |
|---|---|---|
| Ollama | local model chosen, and Ollama not already installed | Ollama's official release (`ollama.url` in the manifest) |
| The AI model | local model chosen | Ollama's model library, through Ollama |
| Java (Temurin JRE 21) | local Minecraft server chosen | Adoptium (`java.url`) |
| Minecraft server 1.21.4 | local Minecraft server chosen, after you accept the Minecraft EULA | Mojang (`minecraft.jar.url`) |
| Paper server 1.21.4 | local Minecraft server chosen with the Paper program (the default) | PaperMC (the build pinned in `packaging/manifest.json`) |

Bun, the bots and their AI code come inside the installer. The installer never ships the Minecraft server.

## Disk space

The AI model page shows the free space of each drive the downloads go to and what they need. The setup counts the
downloads and installs only. Ollama's own installer also needs temporary room on the Windows drive (C:) while it runs,
and the bots' memories and worlds grow as they play, so keep several GB free beyond the figures shown. The setup says
the same on the AI model page and on the Ready page, and writes it in its log in a silent install.

The model page previews Paper, the recommended local server, before you choose the server on a later page.
A fresh vanilla server downloads less; existing server files are kept. The report scrolls so every drive and
warning remains accessible with the mouse or keyboard.

`craftyfolk install disk --server-program paper|vanilla` previews either program for this report only. Without
`--server-program`, it uses the saved program. It never saves settings, moves worlds, downloads files or accepts
the EULA. The actual install uses your server choice and still checks disk space before downloading.

## The Minecraft server

The installer asks which server the bots join:

- **None for now.** The bots do not start until you set a server (see "Settings" below).
- **A server on this PC.** CraftyFolk installs a server for you after you accept the
  [Minecraft EULA](https://aka.ms/MinecraftEULA). It listens on this PC only (`127.0.0.1`), with `online-mode=false`
  so the bots can join without Minecraft accounts. Join it from Minecraft at `localhost`; the console shows the port
(25565, or the next free one). Below this choice the installer asks for the server program:
  **Vanilla**, Mojang's own server, or **Paper (recommended)**, the same game run by a faster server program, the
  better choice for many companions (more than 5, for example; animals and monsters far from every player move less).
  A new local server starts on Paper; an update keeps the program
  already saved, and a server saved before Paper existed stays vanilla. The choice can be changed later with
  `craftyfolk configure --server-local --server-program paper|vanilla` — it picks the server program of the local server;
  To go back to vanilla after Paper, stop CraftyFolk first with `craftyfolk stop`, then run configure. CraftyFolk moves Paper's
  Nether and End folders back inside the world folder, keeping existing targets as backups, and explains each move.
  A running launcher or a failed move refuses the switch and leaves settings unchanged. Paper's downloaded server
  files stay for a switch back; nothing is deleted.
- **An existing server.** Give its address and port. It must be a **vanilla or Paper Minecraft 1.21.4** server with
  **`online-mode=false`**. At every start CraftyFolk checks the server and, when it is down, is another version or has
  online mode on, prints one clear line and starts no bot.

## Starting and stopping

Start **CraftyFolk** from the Start menu. A console window opens and shows what is running. Close the window (or press
Ctrl+C) to stop everything: the bots, the Minecraft server (the world is saved first) and the AI model. Nothing is
left running in the background.

## Running a command

Open the program folder in File Explorer, type `cmd` in the address bar and press Enter. Then type the command, for example `craftyfolk doctor`.

## Commands in the game

Type these in the Minecraft chat (the prefix is `!` unless you change `commands.prefix` in `settings.json`):

- `!bots` lists the bots you can start and the ones playing.
- `!bot start <name>` starts a bot (its persona name or file name, any case).
- `!bot stop <name>` stops it.

CraftyFolk answers by whisper, only to the player who typed. No bot ever sees the command line.

Who may type them:

- **Server on this PC** (it listens on `127.0.0.1` only): every player.
- **Any other server**, or a local server that listens on more than this PC: only the names in `commands.players`.
  Add them with `craftyfolk configure --command-players Tom,Dara` (an empty value clears the list). Anyone else is
  told once that they may not, then ignored.
- The update check has the same kind of switch: `craftyfolk configure --check-updates on` or `off` (see "Updating").
- With no names listed on such a server the commands are off, and the start window says so.

On a server where no bot of yours is playing, CraftyFolk joins with a plain client named by `commands.listenerName`
(default `CraftyFolk`) only to read chat and answer. It leaves as soon as one of your bots is on the server, and joins
again when the last one stops. If that name is already taken by another player, it says so in the console and stops
trying: set another `commands.listenerName`. A whitelisted server must whitelist that name too.

If you installed the earlier version, the name stays `MineAI`: `commands.listenerName` in `settings.json` shows it.

On an offline server (`online-mode=false`) a player name is no proof of who is typing: anyone can type any name. Use
the server's own whitelist to decide who may join. `commands.enabled: false` turns the commands off.

## Folders

The installer asks for three folders. The defaults are fine for most people.

| Folder | Default | Asked |
|---|---|---|
| Program (CraftyFolk itself) | `%LOCALAPPDATA%\Programs\CraftyFolk\` | on the folder page, at a first install |
| Data (settings, personas, bot memories, the Minecraft server and its worlds, logs, and the AI model when CraftyFolk installs Ollama) | `%LOCALAPPDATA%\CraftyFolk\` | on the data folder page, at a first install |
| Ollama | Ollama's own folder, `%LOCALAPPDATA%\Programs\Ollama\` | on the AI model page, only when CraftyFolk is going to install Ollama |

The installer refuses a folder that already holds files that are not CraftyFolk's (the uninstaller deletes the folders you
choose, so it must not be your `Documents`), a whole drive, a folder it cannot write in, a data folder inside the
program folder, and an Ollama folder inside either of the others.

**An update keeps the folders of the first install**: the folder pages do not show again. To move your data, uninstall
and keep the data, move the folder yourself, then install again and choose the new place.

If you installed an earlier version, which was called Mine AI, an update keeps your folders under their old name, `MineAI`. If you removed it and kept your data, the setup proposes `%LOCALAPPDATA%\MineAI` again when your data is there. If you remove CraftyFolk or Mine AI and keep your data in a folder you chose, choose that folder again on the data folder page when you reinstall.

## Settings, data and logs

Everything of yours is in your data folder. It is `%LOCALAPPDATA%\CraftyFolk\` for a new install, `%LOCALAPPDATA%\MineAI\` if Mine AI
kept it there before, or the folder you chose. The launcher reads its place from `data-root.txt` in the program folder, or from
the `MINE_AI_DATA_ROOT` environment variable. The data folder holds:

| Path | Holds |
|---|---|
| `settings.json` | the AI model (a remote endpoint's API key is stored encrypted for your Windows user, as `apiKeyProtected`), the Minecraft server and the bots to start |
| `personas\` | one `.json` file per bot; your edits survive updates. If an update no longer accepts a line of your file, the bot does not start and the message names the line and says what to do. |
| `bot-data\` | what the bots remember |
| `server\` | the local Minecraft server and its world |
| `logs\` | logs for bug reports (`craftyfolk doctor` lists the last errors) |

Existing persona files can use one activity string for a feeling. When editing or creating the
`preferences` section, use an array for every feeling, including an empty array:

For example, this is a `preferences` fragment:

```json
{
  "preferences": {
    "loves": ["farming", "building"],
    "likes": ["cooking"],
    "dislikes": [],
    "hates": ["mob_combat"]
  }
}
```

Each activity can appear at most once across the four feelings. A feeling can hold at most 3 activities, and the
four feelings can hold at most 8 activities in all. `travelling` and `sheltering` cannot appear in any feeling.

The program itself is in the program folder (`%LOCALAPPDATA%\Programs\CraftyFolk\` by default). Updating or removing it never
touches your data folder. CraftyFolk puts a small file, `mine-ai-data.txt`, in the data folder: the uninstaller deletes the
folder only when that file is there. To change the server or the AI model later, edit `settings.json` and start CraftyFolk again, or run the installer again.

## A remote AI endpoint

Choose "On a remote OpenAI-compatible API" on the AI model page and the next page, "AI endpoint", asks for the endpoint's
URL (for example `https://openrouter.ai/api/v1`), its API key (empty for an endpoint that needs none) and the model name.
**Next** saves them and sends one short test message to the model; it stops there if the endpoint does not answer.

### Listing the models

**List models** asks the endpoint which models it serves and fills the model box, so you can pick one instead of typing
it; the filter box narrows the list, and the line under the box shows the model's context size, its price per million
tokens and any setting CraftyFolk sends that the model does not list. The list is one request (`GET <URL>/models`) that
generates no text, so it costs nothing, and it runs only when you press the button. **Next** costs a little: its test
message is one short chat completion, a few tens of tokens for a usual model (a model that reasons first may write
more), once per press of **Next**. An endpoint that gives no list (a service without `/models`) is not an error: type the
model name.

### The /v1 correction

Many services want `/v1` at the end of the URL. When the URL you typed answers "not found" and the same URL with `/v1`
added answers like an OpenAI-compatible API, CraftyFolk uses the URL with `/v1`, saves it, and tells you in a message and in
the setup log (`The endpoint URL was changed from ... to .../v1`). If the URL really was right and `/v1` was a wrong guess,
type the URL again: a URL that already ends in `/v1`, and an address that answers with a web page instead of an API
answer, are never changed.

### Ollama on another PC

To use the Ollama of another PC on your network, press **Ollama on another PC**: it fills `http://<IP>:11434/v1`, empties
the key (Ollama has none) and selects `<IP>`; type that PC's address (for example `192.168.1.20`). **Help...** shows the
steps. On the PC that runs Ollama, set `OLLAMA_HOST=0.0.0.0:11434` (Windows Settings > System > About > Advanced system
settings > Environment Variables), restart Ollama, and allow TCP port 11434 in Windows Firewall for Private networks only.
An administrator can add the firewall rule in an administrator PowerShell on that PC:

```
New-NetFirewallRule -DisplayName "Ollama" -Direction Inbound -Protocol TCP -LocalPort 11434 -Profile Private -Action Allow
```

Ollama has no password: use this only on a network you trust. Without the settings above the test ends with "Cannot reach
..." because Ollama listens on that PC only.

### Your API key

The key is stored in `settings.json` encrypted for your Windows user (`apiKeyProtected`); it does not appear in clear in
the file. When you run the installer again over settings that hold a key, the key box shows dots (the label above it then reads "saved key kept") and CraftyFolk keeps the
saved key unless you type another one; the saved key goes to whatever URL is in the URL box, so type the key again when
you change to another service. To remind you, the installer shows a message when you press **Next** with a saved key
and a URL that differs from the saved one (a trailing `/` does not count): it names the URL the key was saved for and
asks you to replace the dots with the new provider's key if it is another service. It changes nothing: the saved key
stays until you type another one (silent install: a line in the setup log, and `/LLMKEY=` to give the new key). A key
saved by an older version in clear is encrypted by the first save, and the
installer tells you so. A key saved by another Windows user or on another PC (a copied data folder) cannot be read here:
the installer says so; type the key again (silent install: `/LLMKEY=`). When you type a key, the installer hands it
to CraftyFolk on a command line for a moment, so it is visible to your own processes in Task Manager for that moment.

## Ollama you already have

If Ollama is already installed, CraftyFolk uses it and keeps it. It starts its own Ollama server on port 11435, so your
own Ollama (port 11434) and your models are never started, stopped, reinstalled or removed. The AI model stays in your
own Ollama's store, so nothing is downloaded twice. When CraftyFolk installs Ollama itself, Ollama's tray app also starts
with Windows, and **the AI model lives in your data folder** (`models\`, about 8 GB), so it goes with that folder.

Paper's jar, `cache/`, `libraries/` and `versions/` remain after a switch to vanilla. On one measured installation
they totalled 212,557,822 bytes (about 0.21 GB); some files also serve vanilla, so this is not all reclaimable
Paper-only space. The world backups are additional and depend on your world. The disk estimate uses current free
space and pending downloads, rather than this example.

## Updating

Run a newer installer: it installs over the old version, in the same folders, and keeps your data. Its first page,
"Ready to update or repair", lists the program folder, the data folder, and the AI model and Minecraft server you chose
before, labelled **Saved AI model:** and **Saved Minecraft server:**. These are your saved settings; you can change
both on the next pages, after the files are copied. The button is **Update**. Running the same version again repairs: any missing file comes back, and your data
folder, worlds and bots stay as they are (the AI model and server settings are set again on the pages after the copy). At a first install the Ready page lists the two folders and says that the AI model
and the server are chosen on the next pages, after the files are copied (the graphics card check happens there). CraftyFolk checks once at start whether a
newer release exists and tells you; it never downloads one by itself. The check is one request for the latest release on
GitHub (GitHub sees this PC's address, nothing else is sent; see the [privacy page](../privacy.md)). A first install asks
in a box on the setup's tasks page, checked by default unless the data folder's settings already turned the check
off, and the Ready page repeats the answer. An update does not ask
again: it keeps what `settings.json` says, so a check you switched off stays off. Switch it off or on later with
`craftyfolk configure --check-updates off` (or `on`), or with `"checkUpdates": false` in `settings.json`. A silent
install chooses with `/CHECKUPDATES=0` or `/CHECKUPDATES=1` (see "Silent install").

## Uninstalling

Use **Apps > Installed apps > CraftyFolk**. The uninstaller asks, one question each (the default answer is No):

- whether to delete your data folder (the one you chose; worlds, bot memories, personas, settings, logs);
- whether to delete the AI model, only if CraftyFolk downloaded it, and not asked when it lives in the data folder and you
  said yes to the first question (it goes with the folder);
- whether to remove Ollama, only if CraftyFolk installed it.

It then stops the bots and removes what you chose. The data folder is deleted only when it holds `mine-ai-data.txt`;
otherwise it is kept (run the uninstaller with `/LOG="C:\path\uninstall.log"` to see why). An Ollama or a model you had before is never touched.

If the model or Ollama could not be removed (or was kept on purpose), the uninstaller says so once, with how to remove it by
hand, and writes the same lines to the uninstall log. If CraftyFolk is running and does not stop, the uninstaller removes neither:
end `bun.exe` and `java.exe` in Task Manager, then delete the CraftyFolk folder yourself. An update does the same check and is
cancelled before copying anything; end those programs and run the installer again.

## Silent install (scripts, Windows Sandbox)

Run the installer with `/SILENT` (progress window only) or `/VERYSILENT` (no window), always with `/SUPPRESSMSGBOXES`
(without it Setup's own error boxes still wait for a click), and one parameter per choice the wizard asks. A parameter
you leave out keeps the choice saved by an earlier install, else the first value listed.

| Parameter | Value | Meaning |
|---|---|---|
| `/LLM=` | `local` or `remote` | Where the AI model runs. `local` fails the install when this PC cannot run it (no fallback to a remote endpoint). |
| `/LLMURL=` | URL | The remote endpoint, for example `https://host/v1`. |
| `/LLMKEY=` | text | Its API key; may be empty (an empty one removes the saved key). Leave it out to keep the key an earlier install saved. |
| `/LLMMODEL=` | name | The model name the endpoint serves. |
| `/SERVER=` | `none`, `local` or `remote` | Which Minecraft server the bots join. |
| `/SERVERHOST=` | address | The existing server (`/SERVER=remote`). |
| `/SERVERPORT=` | number | Its port (default 25565). |
| `/SERVERPROGRAM=` | `paper` or `vanilla` | The program of the local server (`/SERVER=local`). Left out: the saved program at an update (vanilla when none is saved), Paper at a first install. |
| `/EULA=` | `accept` | Accepts the [Minecraft EULA](https://aka.ms/MinecraftEULA). A local server (`/SERVER=local`) fails the install without it. |
| `/CHECKUPDATES=` | `0` or `1` | Whether CraftyFolk checks for a newer release at each start. Left out: the saved choice at an update, on at a first install. |
| `/STARTNOW=` | `0` or `1` | Start CraftyFolk when the install ends (default `0`). |
| `/DATADIR=` | folder | Where CraftyFolk keeps your data. Left out: an update keeps the folder of the first install; a first install takes `%LOCALAPPDATA%\MineAI` when it holds data you kept and `%LOCALAPPDATA%\CraftyFolk` holds none, else `%LOCALAPPDATA%\CraftyFolk`. |
| `/OLLAMADIR=` | folder | Where Ollama is installed when this setup installs it (default: Ollama's own folder). |
| `/DELETEDATA=` | `0` or `1` | Uninstall only; see below (default `0`). |

The program folder is Inno Setup's own `/DIR=`, not in the table. Folders are full paths (`D:\Games\CraftyFolk`); an update
refuses a `/DATADIR=` that differs from the folder of the first install (exit code 7, with the folder it keeps in the log).
Put a value with spaces in quotes: `/LLMKEY="my key"`. Add `/LOG="C:\path\setup.log"` to get a log file; Setup records its own command line there, so a key given as `/LLMKEY=` is in that log in clear (the example below leaves `/LOG=` out for that reason). Leave `/LLMKEY=` out of an update to keep the key already saved.

Example, a remote model, a local server and chosen folders:

```
CraftyFolk-Setup-<version>.exe /VERYSILENT /SUPPRESSMSGBOXES /LLM=remote /LLMURL=https://api.example.test/v1 /LLMKEY=sk-123 /LLMMODEL=big-model /SERVER=local /EULA=accept /DIR="D:\Games\CraftyFolk" /DATADIR="D:\Games\CraftyFolk data"
```

The installer runs the same steps as the wizard's progress page. A wrong parameter, or a folder the installer refuses
(see "Folders"), ends it with exit code 7 before any file is copied. An `/OLLAMADIR=` that is not a full path also ends
with exit code 7; the other checks of that folder (other people's files in it, inside the program or data folder) are made
only when Ollama is really about to be installed, so a refused one ends the setup with exit code 100, before anything is
downloaded. A failed step ends it with exit code 100 and writes the step's error and what to do about it to the
log; the program files stay in place. Run the same command again once the cause is fixed: each download step skips
what is already done and verified. `/LLM=local` never falls back to a remote endpoint: on a PC that cannot run the
model it fails, and an Ollama that this setup installed stays (the log gives the command that removes it).

To uninstall silently: `"<program folder>\unins000.exe" /VERYSILENT /DELETEDATA=1`. The `/DELETEDATA=` parameter
(`0` or `1`, default `0`) answers all three uninstall questions: `1` also deletes your data folder, and the AI model
and Ollama when CraftyFolk installed them; `0` keeps everything.

## If the installer stops

A failed download or step shows what failed and what to do, with a Retry button. If you close the installer in the
middle, run it again: each step skips what is already done and verified.
