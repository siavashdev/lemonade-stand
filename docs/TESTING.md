# Testing Lemonade Stand

This guide covers how to run the automated tests locally. Tests run on
[Vitest](https://vitest.dev) and are split into two tiers:

- **Core tests**: deterministic, network-light, and fast. They cover config
  validation, the Pantry catalog, how the app interprets a Lemonade server's
  models and logs (against an in-process fake server, so no real `lemond` is
  needed), the log buffer and viewer helpers, and a real filesystem-MCP
  integration test. These run on every push and pull request to `main`.
- **Optional tests**: integration tests for the `uvx`-based Pantry servers
  (time, sqlite, git, fetch). They need the [`uv`](https://github.com/astral-sh/uv)
  toolchain and network access, so they're opt-in.

The default suite doesn't depend on a model. An opt-in local-model evaluation
is also available for checking an observable tool-use scenario against a real
downloaded model. It only accepts a loopback Lemonade endpoint.

## Prerequisites

- Node.js 22.12+ (same as the app; the bundled `markdown-to-word` server needs it).
- Dependencies installed: `npm install`.
- For the **optional** tests only: the `uv`/`uvx` toolchain on your PATH
  (see [Optional tests](#optional-uvx-based-server-tests)).

## Running the core tests

```powershell
npm test
```

This runs the full suite once and exits. On a machine without `uvx`, the
optional tests are automatically **skipped** (you'll see them marked as skipped
in the output), so `npm test` is always safe to run.

Expected output looks like:

```
 ✓ test/config.test.ts (14)
 ✓ test/lemonade-client.test.ts (22)
 ✓ test/lemonade-models.test.ts (25)
 ✓ test/log-format.test.ts (13)
 ✓ test/logger.test.ts (22)
 ✓ test/mcp-filesystem.integration.test.ts (7)
 ✓ test/server-logs.test.ts (25)
 ↓ test/mcp-optional.integration.test.ts (4) [skipped]

 Test Files  7 passed | 1 skipped (8)
      Tests  128 passed | 4 skipped (132)
```

(The counts grow as tests are added.)

### Watch mode

For fast feedback while editing, run the watcher, it re-runs affected tests on
save:

```powershell
npm run test:watch
```

### Real local-model evaluation (opt-in)

Start Lemonade locally and make sure the selected model is downloaded. Set
`LEMONADE_EVAL=1`, `LEMONADE_EVAL_BASE_URL` (for example
`http://127.0.0.1:13305/api/v1`) and `LEMONADE_EVAL_MODEL`, then run:

```powershell
npm run test:eval
```

Before running it, set `LEMONADE_EVAL_BASE_URL` and `LEMONADE_EVAL_MODEL` in
your shell. The test rejects non-loopback URLs, asks the model to discover and
load a local multiply tool, and checks both that the tool ran and that the final
answer matches its result. It is intentionally not part of CI because it
requires a running local server and model and its exact response wording can
vary.

## Desktop dropdown theming

In the Pantry, find **Playwright Browser**. In both Light and Dark, Tab to the
**Browser** dropdown and open it with the mouse. The focused control should
show one green outline, and the open menu should follow the app theme. Close
the menu and Tab away; the outline should disappear.

In Dark, text fields, dropdowns, the composer and secondary buttons (such as
**Browse…**) should have a clearly visible grey border, while cards and dividers
stay subtle. Hovered, selected and focused controls should still turn green.

Ask the agent to reply with a web address. In both themes the link should be
underlined in the text's emphasis colour, not browser blue, and turn green on
hover.

## Desktop send options

While the agent is working, type a follow-up. The chevron next to the send
arrow should be visible without hovering. Click it or hold the arrow to open
**Queue until done** above the composer. Releasing the held arrow should leave
the draft unsent; choosing the option should queue it until the current task
finishes. A quick click on the arrow should still send after the current step.

Tab to **More send options**, press Enter to open it, then Tab to the queue
action. Escape should close the options and return focus to the chevron.

## Word and Excel tools

`npm test` covers the Documents tools with the pinned OfficeCLI engine
(`npm run fetch-officecli`, which `predev` also runs). Without the engine these
tests are skipped locally, but not in CI, which also runs them on Windows and
macOS.

On Windows, if engine-backed tests fail with `spawn UNKNOWN`, try running
`.\resources\bin\officecli\officecli.exe --version` in PowerShell. If Windows
Application Control reports a block, ask your administrator to approve the
pinned executable before rerunning the tests.

**Real files.** To run every `.docx` and `.xlsx` in a folder through reading, an
edit and all safety checks, set `OFFICE_SAMPLES` to a folder of genuine Office
files, not download pages saved with an Office extension. On Windows:

```powershell
$env:OFFICE_SAMPLES = 'C:\path\to\office-samples'
npx vitest run test/documents-samples --disableConsoleIntercept
```

On macOS or Linux:

```bash
OFFICE_SAMPLES=~/office-samples npx vitest run test/documents-samples --disableConsoleIntercept
```

**Real model.** 30 everyday tasks (creating, editing and answering questions about
Word and Excel files), each checked in the saved file. Set `LEMONADE_EVAL_BASE_URL`
and `LEMONADE_EVAL_MODEL` as for the evaluation above, then:

```powershell
npm run test:eval:documents
```

It prints each task's result and a pass count. `LEMONADE_EVAL_TASKS=3,17` runs only
those, and `LEMONADE_EVAL_CONTEXT` sets the context size.

## Optional (`uvx`-based) server tests

These verify the **time**, **sqlite**, **git**, and **fetch** Pantry servers
end-to-end. They're skipped unless you opt in, because they require `uvx` and,
on first run, download the server packages (and `fetch` needs network access).

### 1. Install `uv` (provides `uvx`)

```powershell
# Windows (PowerShell)
irm https://astral.sh/uv/install.ps1 | iex
```

See the [uv install docs](https://docs.astral.sh/uv/getting-started/installation/)
for macOS/Linux and alternatives. Confirm it's on your PATH:

```powershell
uvx --version
```

### 2. Run them

```powershell
npm run test:optional
```

This sets `RUN_UVX_TESTS=1` (via `cross-env`), which flips the optional suite
from skipped to active. The `git` test also shells out to `git`, so make sure
that's installed too.

## What each test file covers

| File | Tier | Covers |
|------|------|--------|
| [`test/config.test.ts`](../test/config.test.ts) | Core | `catalog.json` / `servers.json` shape, unique ids, `{{path}}` handling, and the Pantry config helpers (`serverFromCatalog`, `pathForServer`, `withServerPath`). |
| [`test/lemonade-client.test.ts`](../test/lemonade-client.test.ts) | Core | The real `LemonadeClient` against a small in-process fake Lemonade server: Omni collections that aren't fully downloaded, failures delivered inside a chat reply, context-size recalibration, loading a collection at the requested context, downloaded-state of collections in the model list, and picking a *downloaded* speech-to-text model, the stream watchdogs (a looping or silent reply is aborted), per-call reply options, the reply reserve and the summarizer's input. |
| [`test/lemonade-models.test.ts`](../test/lemonade-models.test.ts) | Core | The pure helpers behind that behaviour (`src/main/lemonade/models.ts`): model-type labels, collection readiness, in-band error and context-overflow parsing, downloaded-model choice. |
| [`test/server-logs.test.ts`](../test/server-logs.test.ts) | Core | The Lemonade server log stream (`src/main/lemonade/logs.ts`): URL building (proxy prefixes, `wss`, API key), wire-format parsing, and `ServerLogStream` reconnect/backoff and restart handling using a fake socket. |
| [`test/logger.test.ts`](../test/logger.test.ts) | Core | The app's own log (`src/main/logger.ts`): the bounded buffer, `[tag]` splitting, console capture, and the opt-in log file. |
| [`test/log-format.test.ts`](../test/log-format.test.ts) | Core | The log viewer's pure helpers (`src/renderer/logFormat.ts`): level and text filtering, copy formatting, and capped appends. |
| [`test/monitor.test.ts`](../test/monitor.test.ts) | Core | The Monitoring view: `/stats` and `/system-stats` parsing, `MonitorPoller` and the shared `MonitorHub` (polling, history replay, restart), the app-side `InferenceTracker` and `mergeInference` that cover Omni requests the server doesn't count (`src/main/lemonade/monitor.ts`, `inference.ts`), plus the chart helpers in `src/renderer/monitorFormat.ts` (finished-request detection, axis maximum, SVG paths). |
| [`test/turns.test.ts`](../test/turns.test.ts) | Core | The main process's per-session turn bookkeeping (`src/main/agent/turns.ts`): cancelling one session's turn or prompts never touches another's, a stale turn is replaced only within its own session, and each session has its own influence channel. |
| [`test/permissions.test.ts`](../test/permissions.test.ts) | Core | Which tool calls run without a prompt (`src/main/agent/permissions.ts`): server and function grants per chat, server grants ignored in Manual permissions, nothing remembered from Allow once or Deny. |
| [`test/sessions.test.ts`](../test/sessions.test.ts) | Core | The shared multi-session reducer (`src/shared/sessions.ts`): an event for one session never changes another (for every event type), interleaved turns keep separate transcripts and histories, background sessions park prompts and are flagged until opened, per-session composer drafts, influence queues, what gets saved (the agent mode and plan included, and plans read from older chats), and how a turn's end reason becomes a notice and the Continue state. |
| [`test/session-service.test.ts`](../test/session-service.test.ts) | Core | The main-process session service: two clients, reconnect and unread state, racing prompt answers, returning queued messages to their origin, targeted speech, history and titles, and save failures. |
| [`test/remote-certificates.test.ts`](../test/remote-certificates.test.ts) | Core | Real Node TLS handshakes: the private CA accepts this computer by name and IP address and rejects other names and public sites; key protection and leaf renewal. |
| [`test/remote-pairing.test.ts`](../test/remote-pairing.test.ts) | Core | Pairing expiry, attempt limits, source and desktop approval, token hashing and revocation. |
| [`test/remote-server.test.ts`](../test/remote-server.test.ts) | Core | HTTPS and temporary HTTP setup, cookies, Host/Origin checks, private sources, and the remote command allowlist. |
| [`test/remote-network.test.ts`](../test/remote-network.test.ts) | Core | IPv4 subnet checks and gateway/MAC parsing. |
| [`test/remote-models.test.ts`](../test/remote-models.test.ts) | Core | Models from the phone: load and unload refused under running work and one at a time; download, pause, resume and cancel. |
| [`test/remote-controller.test.ts`](../test/remote-controller.test.ts) | Core | Turning phone access on and off, resuming after a relaunch, pausing on another network, and keep-awake. |
| [`test/phone-ui.e2e.test.ts`](../test/phone-ui.e2e.test.ts) | Opt-in | Mobile Chromium: pairing, new chat, streaming, approval, saved history, read only on a silent drop, a failed send, an app restart, opening while the computer is off and revocation. Run `npm run build:phone`, then `RUN_PHONE_E2E=1 CHROME_BIN=/path/to/chrome npx vitest run test/phone-ui.e2e.test.ts`. |
| [`test/agent-*.test.ts`](../test/) | Core | The agent loop (`src/main/agent/`) driven by a scripted stand-in for the model and the tool servers ([`test/helpers/scripted-agent.ts`](../test/helpers/scripted-agent.ts)), so no server or model is needed. `agent-incomplete-turns`: replies cut off by the reply cap (and raising it), a batch cut off after its first call (none of it runs), empty replies and tool-call requests without a call, looping and stalled replies. `agent-failure-policy`: the failure policy (a list job whose items all fail goes on; the same call failing again wraps up), error hints, argument repair and unknown tool names, bounded results, Stop during a tool call or an open prompt. `agent-guards`: `LoopGuard`, repeated calls, announcements. `agent-context`: result bounding and pruning (from 30% and 50% of the budget), history repair, `renderTranscript`, compaction and recipe pinning. `agent-turn-history`: the history, prompt and plan a turn leaves behind (inline images left out), early ends, and a turn whose setup fails. `agent-modes`: Check in, Plan first and Hands-free, held changes and plan approval, the saved plan, replies to mid-task messages, and forced planning. `agent-notes`: app notes, end notices, the plan pin, the default prompt and environment block. `agent-lemonade`: the loop against the real `LemonadeClient` over a streaming HTTP stand-in (a cut-off tool call or batch, an empty reply, a silent and a looping stream). Also `agent-influence`, `agent-recovery` and `agent-overflow-retry`. |
| [`test/agent-tool-loading.test.ts`](../test/agent-tool-loading.test.ts) | Core | MCP schemas start hidden, discovery and loading add selected tools for the rest of the turn, and guessed-but-unloaded tools are not executed. |
| [`test/agent-real-model.eval.test.ts`](../test/agent-real-model.eval.test.ts) | Opt-in | One observable tool-use evaluation against a real local Lemonade model; see [Real local-model evaluation](#real-local-model-evaluation-opt-in). |
| [`test/documents-*.test.ts`](../test/) | Core | The Documents tools: Word tracked edits, workbook edits and formulas, and the server's preview, commit, undo and path limits. `documents-samples` and `documents-agent.eval` are opt-in; see [Word and Excel tools](#word-and-excel-tools). |
| [`test/mcp-documents.integration.test.ts`](../test/mcp-documents.integration.test.ts) | Core | The bundled Documents server through `McpManager` and on Electron-as-Node: previewed writes, undo and failed previews. |
| [`test/run-deadline.test.ts`](../test/run-deadline.test.ts) | Core | The deadline of an unattended run (`src/main/agent/deadline.ts`) with fake timers: idle time, signs of life, a model call in flight, the ceiling shared by retries, and the `RunHooks` an agent run reports. |
| [`test/tool-args.test.ts`](../test/tool-args.test.ts) | Core | Tool-argument repair against a tool's JSON schema (`src/main/agent/tool-args.ts`): type coercion, nested and union schemas, calls that can't be repaired, and matching a misspelled tool name to the real one. |
| [`test/repetition.test.ts`](../test/repetition.test.ts) | Core | The repetition detector and the `RepetitionError` / `StallError` types behind the stream watchdog (`src/main/lemonade/repetition.ts`, `errors.ts`). |
| [`test/servers.test.ts`](../test/servers.test.ts) | Core | Server detection, private-address rules, model listing, context sizing, thinking, load/unload, and Ollama pulls and deletion. The real agent and client run a complete tool turn against both Ollama and llama.cpp HTTP stand-ins: load the tool, approve and execute it, send its result back, and finish the reply. No model weights or GPU needed. |
| [`test/mcp-calls.test.ts`](../test/mcp-calls.test.ts) | Core | `McpManager` tool lookup and `callTool` (`src/main/mcp/manager.ts`): the abort signal, the timeout setting and the "outcome is unknown" message. |
| [`test/history-store.test.ts`](../test/history-store.test.ts) | Core | The saved-conversation list's message count (`src/main/history/store.ts`). |
| [`test/whats-new.test.ts`](../test/whats-new.test.ts) | Core | When the What's new pop-up shows (`src/renderer/whats-new.ts`): on a first launch and after a visible change, not after comment or whitespace edits. |
| [`test/check-release.test.ts`](../test/check-release.test.ts) | Core | The release gate's What's new rule (`scripts/check-release.mjs`), run against a throwaway git repository. |
| [`test/mcp-filesystem.integration.test.ts`](../test/mcp-filesystem.integration.test.ts) | Core | Boots the real filesystem MCP server against a temp folder and drives reads/writes through `McpManager`, including write/edit previews, existing-file undo, stale-preview protection and visible limits for actions the server cannot undo. |
| [`test/mcp-word.integration.test.ts`](../test/mcp-word.integration.test.ts) | Core | Boots the catalog's real `word` entry (the bundled `markdown-to-word` package) through `McpManager`, converts Markdown to a `.docx` on disk, and checks the no-overwrite and `.docx`-only guardrails. A second suite launches it through the real Electron binary (`ELECTRON_RUN_AS_NODE`), the way the packaged app runs bundled npm servers. |
| [`test/mcp-playwright.integration.test.ts`](../test/mcp-playwright.integration.test.ts) | Core | Boots the catalog's real `playwright` entry (the bundled `@playwright/mcp` package) through `McpManager` and checks its browser tools are listed, then launches it through the real Electron binary the way the packaged app does. No browser is launched. |
| [`test/mcp-optional.integration.test.ts`](../test/mcp-optional.integration.test.ts) | Optional | Same integration approach for the `uvx` servers: time, sqlite, git, and fetch. Skipped unless `RUN_UVX_TESTS` is set. |

## How tests run in CI

The [`ci.yml`](../.github/workflows/ci.yml) workflow runs on every push and pull
request to `main`:

- **`test`**: type-check + core tests. This is the job to make a **required
  status check** in branch protection so merges are gated on green tests.
  Its `npm test` step includes the model-server integration tests and agent
  context-overflow tests, including when Release calls CI for a tag. It does
  not run real Ollama or llama.cpp binaries; see the
  [User Guide](USER_GUIDE.md#first-run-walkthrough-ollama) for a live smoke test.
- **`test-documents`**: the Documents tests on Windows (x64 and Arm) and macOS.
- **`package-windows-arm`**: on pull requests, builds the Windows Arm installer
  (preview) and keeps it as a downloadable artifact.
- **`test-optional`**: installs `uv` and runs the optional suite. It's marked
  `continue-on-error`, so a flaky download or upstream change never blocks a
  merge; review its result but don't gate on it.

## Troubleshooting

- **Optional tests all skip.** That's expected without `uvx`. Install `uv` and
  use `npm run test:optional`, not `npm test`.
- **First optional run is slow or times out.** The initial `uvx` invocation
  downloads each server package. The suite allows a generous timeout; re-run
  once the packages are cached.
- **Filesystem test fails to connect.** It uses `npx` to fetch
  `@modelcontextprotocol/server-filesystem` on first run. make sure you have
  network access and `npx` works (`npx --version`).
- **`fetch` test fails.** It reaches `https://example.com`; a blocked or offline
  network will fail it. This is why it's in the optional, non-blocking tier.

## Real phone checks

On iPhone and Android, test certificate installation and fingerprint matching, that the
phone rejects a public site's certificate signed by the private authority, pairing,
Add to Home Screen, reload and reconnect, a task started on the phone with an approval,
photos, voice, and in-app alerts. Check pairing by IP address on Windows, macOS
and Linux, plus firewall prompts and guest Wi-Fi. A locked phone is not expected to
receive alerts; no Apple or Google push service is used.
