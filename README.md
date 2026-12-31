# Lemonade Stand

[![Latest Release](https://img.shields.io/github/package-json/v/siavashdev/lemonade-stand/main?label=Latest%20Release&color=4a7d1f)](https://github.com/siavashdev/lemonade-stand/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/siavashdev/lemonade-stand/total?label=GitHub%20downloads&color=22b07d)](https://github.com/siavashdev/lemonade-stand/releases)
[![Release pipeline](https://img.shields.io/github/actions/workflow/status/siavashdev/lemonade-stand/release.yml?label=Release%20pipeline)](https://github.com/siavashdev/lemonade-stand/actions/workflows/release.yml)

![Lemonade Stand](resources/banner.svg)

<p align="center">
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Windows-x64.exe">
    <img src="https://img.shields.io/badge/Windows_x64-Download_EXE-4a7d1f?style=for-the-badge" height="26" alt="Download the latest Lemonade Stand for Windows x64 (EXE)" />
  </a>
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-macOS-arm64.dmg">
    <img src="https://img.shields.io/badge/macOS_Apple_Silicon-Download_DMG-4a7d1f?style=for-the-badge&logo=apple&logoColor=ffffff" height="26" alt="Download the latest Lemonade Stand for macOS Apple Silicon (DMG)" />
  </a>
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Linux-x64.AppImage">
    <img src="https://img.shields.io/badge/Linux_x64-Download_AppImage-4a7d1f?style=for-the-badge&logo=linux&logoColor=ffffff" height="26" alt="Download the latest Lemonade Stand for Linux x64 (AppImage)" />
  </a>
</p>

A desktop **MCP client / agent host** for local models. Best with
[Lemonade](https://github.com/lemonade-sdk/lemonade) (`lemond`), works with
Ollama and other OpenAI-compatible servers. Lemonade Stand is an independent
project, not affiliated with or endorsed by the Lemonade project.

- **Main process (Node)**: runs the agent tool-calling loop, connects to MCP
  servers (stdio + Streamable HTTP), and talks to your model server.
- **Renderer (React)**: a chat UI that streams the agent's thinking and tool
  activity.
- **Phone access**: an opt-in, encrypted local-network web app for iPhone and
  Android. It uses the same chats and agent as the desktop; see the
  [user guide](docs/USER_GUIDE.md#phone-access).
- **A model server is a runtime dependency**: [Lemonade](https://github.com/lemonade-sdk/lemonade)
  (installed from its repository, or run as a container), Ollama, or another
  OpenAI-compatible server such as llama.cpp. Model downloads, Monitoring,
  speech and Omni need Lemonade; see
  [Model servers](docs/USER_GUIDE.md#model-servers).

## Architecture

The agent uses the server's HTTP API. With Lemonade it can also use **lemond's
own `/mcp` gateway** as another MCP server (see `config/servers.json`), so
Lemonade's `lemonade_chat` / `lemonade_omni` / image / transcription tools show
up alongside third-party tools.

The built-in **Word & Excel** tool uses
[OfficeCLI](https://github.com/iOfficeAI/OfficeCLI) (Apache-2.0), bundled in the
installers with its licence and notices.

## Demo

https://siavashdev.github.io/lemonade-stand

## Supported platforms

| Platform | CPU architecture | Installer |
| --- | --- | --- |
| Windows | x64 (Intel / AMD) | [EXE setup](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Windows-x64.exe) |
| Windows (preview) | ARM64 (Snapdragon, RTX Spark) | [EXE setup](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Windows-arm64.exe) |
| macOS | ARM64 (Apple Silicon) | [DMG](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-macOS-arm64.dmg) |
| Linux | x64 (Intel / AMD) | [AppImage](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Linux-x64.AppImage) |

The Windows ARM64 build is a preview: it has not been tried on Arm hardware.

Lemonade Stand is a client: it needs a running model server on this computer or
your network. GPU / NPU support depends on that server, not on the client
installer; for Lemonade see
[its supported platforms](https://github.com/lemonade-sdk/lemonade#supported-platforms).

## Prerequisites

- Node.js 22.12+ (development only; tested on 22.23 and 24).
- A running model server (`lemond`, Ollama or another OpenAI-compatible
  server). Note its base URL and port.

## Quick Run
Use a download button above, or head to the
[latest release page](https://github.com/siavashdev/lemonade-stand/releases/latest),
then download and run the installer for your platform.

The **GitHub downloads** badge uses Shields.io to sum GitHub's release-asset
`download_count` values across all releases. It counts downloads, not unique
users or installations, and includes auxiliary assets such as blockmaps.

## Dev Setup

```powershell
npm install
Copy-Item .env.example .env
```

If you switch Node versions (for example via `nvm`), run `npm install` again in
this repo so native/binary dependencies are refreshed for the active runtime.

Edit `.env` so `LEMONADE_BASE_URL` matches your server (for Lemonade, include
the `/api/v1` suffix), set `LEMONADE_MODEL` to a model your Lemonade server can
serve, and set `LEMONADE_API_KEY` only if your server asks for a key.

You can also change the server type, base URL and API key
at any time from inside the app by clicking the **server-status** pill in the
top bar.

### Dev Setup on Ubuntu

Tested on Ubuntu 24.04 with Node 22. Ubuntu's apt `nodejs` is too old, so use
[nvm](https://github.com/nvm-sh/nvm):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
# open a new terminal, then:
nvm install 22
node -v   # v22.12 or newer

cd lemonade-stand
npm ci                    # use `npm install` if you want to update the lockfile
cp .env.example .env      # then edit LEMONADE_BASE_URL / LEMONADE_MODEL
npm run dev
```

If Electron aborts with `The SUID sandbox helper binary was found, but is not
configured correctly`, run the dev server with the Chromium sandbox disabled.
Ubuntu 24.04 blocks the unprivileged-namespace sandbox, and the SUID helper
can't work when the repo is on an NTFS drive (mounted `nosuid`):

```bash
ELECTRON_DISABLE_SANDBOX=1 npm run dev
```

Notes:

- **Never reuse a `node_modules` folder installed on Windows or macOS** (for
  example a checkout shared on an external drive). It contains the wrong Electron
  and native binaries. Delete it and run `npm ci` on Ubuntu.
- The first `npm run dev` downloads the Electron binary and the OfficeCLI engine
  behind the Word & Excel tool (the `predev` step), so it can pause for a moment.
  Without network access the tool is unavailable until
  `npm run fetch-officecli` succeeds.
- Start a `lemond` server first (see [Lemonade Server Run](#lemonade-server-run)),
  otherwise the app opens but reports the server as unreachable.
- `uvx` (from [uv](https://docs.astral.sh/uv/)) is only needed for the optional
  Python MCP servers such as `fetch`; without it those servers just fail to connect.
- If you copied `config/servers.local.json` from Windows, replace paths like
  `C:\temp\lemonade-stand` with a Linux path.

## Dev Run

```powershell
npm run dev        # launch the app with hot reload
npm run typecheck  # type-check main + renderer
npm run build      # production build into out/
```

`npm run dev` automatically runs a pre-step that bootstraps Electron if needed.


### Lemonade Server Run
The quickest way to run a lemonade server would to be install docker and run it using below command:

```powershell
docker run -d `
  --name lemonade-server `
  -p 13305:13305 `
  -v lemonade-cache:/opt/lemonade/.cache/huggingface `
  -v lemonade-llama:/opt/lemonade/llama `
  -v lemonade-data:/opt/lemonade/.cache/lemonade `
  -v lemonade-config:/opt/lemonade/.config/lemonade `
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

#### Running lemonade on Ubuntu with ROCM
```bash
docker run -d \
  --name lemonade-server \
  -p 13305:13305 \
  -v lemonade-cache:/opt/lemonade/.cache/huggingface \
  -v lemonade-llama:/opt/lemonade/llama \
  -v lemonade-data:/opt/lemonade/.cache/lemonade \
  -v lemonade-config:/opt/lemonade/.config/lemonade \
  --device=/dev/kfd \
  --device=/dev/dri \
  --group-add "$(getent group video  | cut -d: -f3)" \
  --group-add "$(getent group render | cut -d: -f3)" \
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

If the ROCm container fails with `Permission denied` when downloading a model,
the volumes are root-owned (left over from an older image). Fix them in place:
```bash
docker exec -u 0 lemonade-server chown -R lemonade:lemonade \
  /opt/lemonade/.cache/huggingface /opt/lemonade/llama
```

#### Running lemonade on Ubuntu using the models already downloaded on a Windows
(NTFS) drive, by mounting its Hugging Face cache instead of the
`lemonade-cache` volume. NTFS only lets your own user write to it, so the
container runs as your uid and the other volumes must be owned by it:
```bash
# one-time, if the volumes already exist and the container is running
docker exec -u 0 lemonade-server chown -R 1000:999 \
  /opt/lemonade/.cache/lemonade /opt/lemonade/.config/lemonade /opt/lemonade/llama
docker rm -f lemonade-server

docker run -d \
  --name lemonade-server \
  --user 1000:999 \
  -p 13305:13305 \
  --tmpfs /run/lemonade:rw,uid=1000,gid=999,mode=0755 \
  -v "/media/<user>/<diskid-16888D2E888D0E05>/Users/<username>/.cache/huggingface:/opt/lemonade/.cache/huggingface" \
  -v lemonade-llama:/opt/lemonade/llama \
  -v lemonade-data:/opt/lemonade/.cache/lemonade \
  -v lemonade-config:/opt/lemonade/.config/lemonade \
  --device=/dev/kfd \
  --device=/dev/dri \
  --group-add "$(getent group video  | cut -d: -f3)" \
  --group-add "$(getent group render | cut -d: -f3)" \
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

check access if cache was not writable:
```
docker exec lemonade-server sh -c 'id; ls -ldn /opt/lemonade/.cache/huggingface/hub; test -w /opt/lemonade/.cache/huggingface/hub && echo writable || echo not-writable'
```

Keep all four volumes. `lemonade-config` holds the server's saved settings,
including the context size of each model; if it isn't a volume, recreating the
container to upgrade the server resets them (an Omni model then comes back with
a 4096-token context, far too small for the agent). To upgrade, pull the new
image, remove the old container (`docker rm -f lemonade-server`) and run the
command above again; the volumes keep your models and settings. See the
[Lemonade Docker guide](https://github.com/lemonade-sdk/lemonade/blob/main/docs/guide/install/docker.md)
for GPU options and volume-ownership notes when upgrading from older images.

Otherwise you can download the server from Lemonade server it self: (https://github.com/lemonade-sdk/lemonade)


#### Running lemonade on Ubuntu using Loom

Loom models (for example `Qwen4-35B-A3B-Loom`) run on the `loom-serve` backend,
which allocates GPU-visible memory with NUMA placement. Docker's default seccomp
profile blocks the `mbind`/`set_mempolicy` calls that needs, so the container
must be started with `--cap-add SYS_NICE`. Without it, the first prompt fails
with:

```
Backend for model 'Qwen4-35B-A3B-Loom' crashed before streaming started and could not be reloaded: ... CURL error: Server returned nothing (no headers, no data)
```

and the Lemonade server log shows `IREE HAL device event ... PERMISSION_DENIED`
from `memory.c` (`libamdf`). Add the flag to whichever `docker run` command you
use above, for example:

```bash
docker rm -f lemonade-server

docker run -d \
  --name lemonade-server \
  --cap-add SYS_NICE \
  -p 13305:13305 \
  -v lemonade-cache:/opt/lemonade/.cache/huggingface \
  -v lemonade-llama:/opt/lemonade/llama \
  -v lemonade-data:/opt/lemonade/.cache/lemonade \
  -v lemonade-config:/opt/lemonade/.config/lemonade \
  --device=/dev/kfd \
  --device=/dev/dri \
  --group-add "$(getent group video  | cut -d: -f3)" \
  --group-add "$(getent group render | cut -d: -f3)" \
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

The volumes keep your models and settings, so recreating the container is safe;
any loaded model is unloaded and reloads on its next use. If the error persists,
also add `--security-opt seccomp=unconfined`. With docker compose, use
`cap_add: [SYS_NICE]`.

## Troubleshooting

- **Something isn't working, and I need to see why.**
  Click the hamburger button (☰) next to the app name in the top bar and pick
  **Lemonade Server logs** (the server's own live log) or **Lemonade Stand logs**
  (what this app has been doing). Both can be searched, filtered by level and
  copied into a bug report. See the [developer guide](docs/DEVELOPER_GUIDE.md#logs).
- **Is the model actually working?**
  Look at the **Monitoring** pill at the left of the status bar for the model's state at a glance, and click it for live graphs of
  generation speed (tokens/s), CPU, RAM, GPU, GPU memory and NPU. See the
  [developer guide](docs/DEVELOPER_GUIDE.md#monitor).
- `TypeError: crypto.hash is not a function`
  Use Node 22.12+ (or newer). This error appears when running with older Node
  versions.
- `Error: Electron uninstall`
  Electron binary metadata was not bootstrapped yet for your current runtime.
  Run:

```powershell
npm run predev
```

Then retry:

```powershell
npm ci
npm run dev
```

Ubuntu run:
```bash
npm ci
ELECTRON_DISABLE_SANDBOX=1 npm run dev
```

## Enabling tools (MCP servers)

Edit `config/servers.json`. Each entry is `stdio` (spawns a subprocess) or
`http` (Streamable HTTP). Entries are **disabled by default**. Only enable
servers you trust, since their tools run with this app's privileges.

To let the agent use Lemonade's own capabilities as tools, set the `lemonade`
entry's `url` to your server's `/mcp` endpoint and flip `enabled` to `true`.

## Security notes

- MCP tool descriptions and results are third-party text that flows into the
  model. Treat enabled servers as trusted code.
- Secrets (`LEMONADE_API_KEY`, any per-server headers) live in `.env` /
  untracked config, never committed. `.gitignore` excludes `.env` and
  `config/servers.local.json`.