# Lemonade Stand Developer Guide

Start here to build Lemonade Stand from source or find your way around the
application. For installer and app usage, see the [user guide](USER_GUIDE.md).

- [Development setup](#development-setup)
- [Architecture](#architecture) and [model servers](#model-servers)
- [Logs](#logs) and [monitoring](#monitor)
- [Recipes](#recipes), [Word and Excel](#word-and-excel-documents) and [phone access](#phone-access)
- [Sessions](#sessions-run-independently) and [tool server and storage recovery](#tool-server-and-storage-recovery)
- [Influencing a turn](#influencing-a-running-turn), [agent modes](#agent-modes-and-saved-plans) and [stopping inference](#stopping-inference)
- [Failure recovery](#failure-recovery), [loop guards](#loop-guards) and [context control](#context-control)
- [How a turn ends](#how-a-turn-ends), [notifications](#busy-indicator-and-notifications) and [thinking toggle](#thinking-toggle)
- [Testing](TESTING.md) and [releasing](RELEASING.md)

## Development setup

Use Node.js 22.12 or newer and start a model server:
[Lemonade](LEMONADE_SERVER.md), or
[Ollama or another OpenAI-compatible server](USER_GUIDE.md#model-servers).
From the repository root, install dependencies and, on a fresh checkout, copy
the environment template:

```powershell
npm ci
Copy-Item .env.example .env
```

On macOS or Linux use `cp .env.example .env`. On Ubuntu, use a current Node
release (for example via [nvm](https://github.com/nvm-sh/nvm)); the distribution
package may be too old. Run `npm ci` again after switching Node versions, and
don't reuse `node_modules` across operating systems.

In `.env`, set `LEMONADE_BASE_URL` to the server's API URL (for Lemonade,
include `/api/v1`) and `LEMONADE_MODEL` to a model it can serve. Only set
`LEMONADE_API_KEY` if your server requires it. The app's server status pill also
lets you change the server type, address and key.

```text
npm run dev        # launch the app with hot reload
npm run typecheck  # type-check main and renderer
npm run build      # production build into out/
```

The `predev` step checks the Electron binary and fetches the pinned OfficeCLI
engine if needed. See [Testing](TESTING.md) for local checks and optional
dependencies.

### Development troubleshooting

- If `crypto.hash` is missing, check `node --version` and switch to Node 22.12+.
- If Electron is missing, run `npm ci`, then retry `npm run dev`.
- If Ubuntu reports a SUID sandbox error, first try a checkout on a native
  Linux filesystem, rather than an NTFS volume mounted with `nosuid`. If you
  still need `ELECTRON_DISABLE_SANDBOX=1 npm run dev`, use it only for local
  development with trusted content; it disables the Chromium sandbox.

## Architecture

The Electron main process runs the agent's tool-calling loop, talks to the
model server over HTTP, and connects to MCP servers over stdio or Streamable
HTTP. The React renderer streams the agent's replies and tool activity. The
optional phone web app uses the same chats and agent.

Lemonade's `/mcp` gateway can expose its chat, Omni, image and transcription
tools alongside third-party tools. For custom MCP connections, see
[`config/servers.json`](../config/servers.json) and the
[user guide](USER_GUIDE.md#how-to-enable-a-tool). Enable only servers you trust:
their tools run with the app's privileges, and their descriptions and results
are sent to the model. Put local API keys and headers in `.env` or
`config/servers.local.json`, not in tracked configuration.

The Word & Excel tool uses [OfficeCLI](https://github.com/iOfficeAI/OfficeCLI)
(Apache-2.0), bundled in the installers with its license and notices.

## Logs

Lemonade Stand has two log viewers, both under the hamburger button (☰) next to
the app name in the top bar. Each has a search box, a level filter, **Follow**
(keeps the newest line in view; scrolling up pauses it), **Copy** (copies the
lines currently shown) and **Clear** (empties the view, not the log itself).

### Lemonade Server logs

The live log of the Lemonade server the app is connected to: its retained
backlog first, then each new line as it is written.

- The main process opens the server's log WebSocket
  (`ws://<host>:<port>/logs/stream`) and relays it to the window
  ([`src/main/lemonade/logs.ts`](../src/main/lemonade/logs.ts)). The renderer's
  Content-Security-Policy only allows its own origin, so it can't connect itself.
- The address is derived from the connection's base URL: the `/api/v1` suffix is
  dropped and any reverse-proxy prefix is kept. The API key, if set, is sent as
  `?api_key=`.
- The stream is open only while the viewer is open. If the server goes away it
  reconnects with a growing delay (1 s up to 10 s) and asks for the full backlog
  again each time, because the server restarts its sequence numbers when it
  restarts. Changing the server in **Connection** moves the stream to the new one.

### Lemonade Stand logs

The app's own output: everything the main process writes with `console.log`,
`console.info`, `console.warn`, `console.error` and `console.debug`, plus the
window's own console (tagged `ui`). A leading `[tag]` in a message becomes its
tag column. The newest 5000 lines are kept in memory
([`src/main/logger.ts`](../src/main/logger.ts)); nothing is written to disk
unless you turn on the log file below.

### Log file (optional)

Writing a log file as well, for attaching to a bug report, is opt-in.
You change log level by either an environment variable like LOG_LEVEL=debug or
create a settings.json file within below folder if not exists:
C:\Users\<username>\AppData\Roaming\lemonade-stand\config\

Set the log level to debug like below:
```json
{ "logLevel": "debug" }
```

The log file will be placed in below folder:
C:\Users\<username>\AppData\Roaming\lemonade-stand\logs\

When it is on, the **Lemonade Stand logs** viewer shows the file's path with a
**Show file** button, and the file starts with everything logged before it was
opened.

## Recipes

Recipes (SKILL.md-style skills) are saved procedures the agent follows **only when
the prompt names them**. The model is never told the library exists (no catalogue in
the system prompt, no `use_recipe` tool), so recipes cost nothing until chosen.

- **Storage.** [`src/main/recipes/store.ts`](../src/main/recipes/store.ts) keeps one
  folder per recipe, `recipes/<id>/SKILL.md`, in the writable config dir (dev:
  the project root, gitignored; packaged: `%APPDATA%`). The file is plain
  `name`/`description` frontmatter plus the body, so it stays portable. Whether a
  recipe is on is app state kept in `disabledRecipes` in `settings.json`, not in
  the file. Ids come from the name (`uniqueRecipeId`) and are sanitized so they
  can't escape the folder; bodies over `MAX_RECIPE_CHARS` are rejected.
- **Parsing.** [`src/shared/recipes.ts`](../src/shared/recipes.ts) holds the pure
  helpers shared with the renderer: `parseRecipeMarkdown` (tolerates a missing
  header by deriving the name from the first heading and the description from the
  first paragraph), `serializeRecipeMarkdown` and `buildRecipeAppendix`.
- **Agent loop.** `Agent` knows nothing about recipes: its system prompt is the
  configured one and it has no recipe tool. A recipe reaches the model only as
  text appended to the user message (`buildRecipeAppendix`). When a conversation is
  compacted, `compactConversation` finds those blocks again (`parseRecipeAppendix`) and
  pins them verbatim, so a recipe stays in force after its message has been summarized.
- **Choosing recipes.** The composer's book button and typing `/` both open the
  recipe picker and toggle `draft.recipeIds` (`/` filters by name and, on pick,
  removes the typed `/query`). The renderer appends the chosen bodies to the user
  message, so the instruction persists in that conversation's history.
  `pourPitcher` does the same for a Pitcher's `recipes` ids.
- **IPC.** `recipe:list|save|delete|set-enabled|import|export` in
  [`src/main/index.ts`](../src/main/index.ts), exposed through the preload bridge.
  Imports are capped at 256 KB per file and never overwrite an existing recipe.
- Tests: [`test/recipes.test.ts`](../test/recipes.test.ts).

## Sessions run independently

Several chat sessions can have a turn in flight at once (start a task, open **History** or
click **New Session**, start another), and none of them touches another. Two things make
that hold, and both have to stay true for it to keep working:

- **Every turn is tagged with its session id.** The preload's `sessionCommand` takes a
  `sessionId`; `sessions:update` delivers numbered actions, and a snapshot reconnects a
  window. Nothing about a turn is addressed to "the current chat": a turn that outlives
  the conversation on screen keeps reporting to its own.
- **The main process owns the chats; the renderer mirrors them with the same reducer.**
  [`src/shared/sessions.ts`](../src/shared/sessions.ts) holds `SessionRuntime` (transcript,
  model history, the messages the running turn has `collected`, plan, Napkin, pending
  prompts, queued influences, context breakdown, composer draft, `unseen`, `revision`) and
  the pure `reduceSessions`. `App` registers one `onSessionBroadcast` listener and mirrors
  actions; its own selection, drafts, open Napkin and unread marks are local. The reducer's
  event switch is exhaustive, so a new `AgentEvent` type fails the typecheck until handled.
  The service broadcasts `create` and `open` without selecting them for other clients.

In `App`, anything client-local that runs after an `await` (such as transcription) must
capture the session id before awaiting and pass it back. The service owns shared state,
so a prompt answer or saved chat cannot race a renderer's stale copy.

**Branch from here** opens a new chat through the selected message, leaving the
original intact in History. The desktop briefly drops later visible entries out of
the transcript after a successful fork (skipped with reduced motion). The new chat
saves its branch point so the marker stays below the copied message when reopened.

Interactive turns save an interrupted checkpoint at start and after each completed
tool call. The agent supplies valid model history for each checkpoint (unanswered
calls in a batch get interruption results); the service saves the matching transcript
without replacing the running turn's live history. A normal finish replaces the
checkpoint. Reopening an interrupted chat never runs tools until the user sends or
continues it.

- **Main process.** [`TurnRegistry`](../src/main/agent/turns.ts) maps session id to the
  turn's `AbortController` and `InfluenceChannel`. The
  [`SessionService`](../src/main/sessions/service.ts) starts turns, builds messages and
  recipes, dispatches actions, tracks client selections, and owns history writes and titles.
  A renderer reload no longer aborts turns; reconnect gets a snapshot and resumes the
  action stream. A crashed renderer is reloaded once; a second crash within a minute
  cancels the turns. Closing the last window cancels turns, unless phone access hides it in
  the tray instead. `cancelAllTurns()` cancels everything for quit or force stop. Pitcher
  pours remain separate, and their saved chats refresh History.
- **Persistence.** A session is written when its turn settles and its saved content changed
  (`revision`), whichever session is on screen, and a new session's first turn is saved when
  it starts so it is already in History while it runs. Sessions loaded from disk count as
  saved, so viewing one doesn't bump its timestamp. The service suggests titles and writes
  failures back as `save_error` so the conversation offers **Retry save**.
- **Prompts from a background session** stay parked in that session (`needsInput`); the
  History list and button show `sessionStatus` (`needs-input`, `running`, `unseen`) via
  `otherSessions`, and the prompt is shown when the session is opened. A turn clears its
  prompts when it ends.
- **Spoken replies** (`audio` events) play only when their session is the one on screen
  (`activeIdRef`) and go only to the client that sent the message.
- **Permissions.** `SessionRuntime` starts in Manual; its mode is sent with each turn
  and changes during the turn are sent by session id. Choosing Allow all resolves only
  that turn's ordinary tool approvals and step-limit prompt. Explicit approvals still
  require a response. Neither the mode nor grants are saved to History
  ([`ToolGrants`](../src/main/agent/permissions.ts), in memory only).
- **What is still shared.** The Lemonade server runs the model with one slot by default
  (`--parallel 1`), so concurrent sessions take turns at the model, and MCP servers are
  single instances (one Playwright browser, one `memory` graph).
- Tests: [`test/turns.test.ts`](../test/turns.test.ts) (per-session cancel and prompt answers)
  [`test/sessions.test.ts`](../test/sessions.test.ts) (per-session events, permission
  defaults, and what gets saved), and [`test/session-service.test.ts`](../test/session-service.test.ts)
  (two clients, reconnect, racing answers, queued messages, saving and titles).

## Tool server and storage recovery

- MCP connections belong to the app, not the window. Closing the macOS window
  cancels orphaned interactive turns but leaves tool servers available. Quitting
  stops the reconnect sweep and closes tool servers. An unexpected disconnect
  removes only that client's tools and updates the Pantry; the five-second sweep
  attempts a fresh connection. A lost connection or expired HTTP session never
  causes the manager to replay the failed call.
- Conversation files and app settings are written via a flushed temporary file
  in the same directory and then renamed over the previous copy. One previous
  valid copy is retained as `.bak`. History marks backup-only/recovered sessions
  and unreadable files; deleting a conversation removes its backup too.
  Settings recovery is reported in the app log. If neither settings copy can
  be read, the app uses other settings or defaults and won't overwrite the
  unreadable file. Repair or move the damaged file (and its backup, if also
  damaged) before saving settings again.

## Word and Excel documents

The **Word & Excel** Pantry tool is a first-party MCP server
([`src/main/documents/`](../src/main/documents/)), built by electron-vite as a
second main entry (`out/main/documents.js`). The catalog command
`lemonade-documents` runs it on Electron's Node; see `resolveStdioLaunch` in
[`manager.ts`](../src/main/mcp/manager.ts). The model sends small typed
operations and the server does the file format work.

- **Word** edits change the OOXML directly (`word/`), so tracked changes keep each
  run's formatting. New documents are written from Markdown with the house styles,
  or a template's.
- **Excel** writes and formulas go through [OfficeCLI](https://github.com/iOfficeAI/OfficeCLI)
  (`engine.ts`), which also validates both formats against the schema. It can't
  evaluate table references, so `excel/evaluate.ts` rewrites them in a scratch
  copy and stores the calculated values.
- **Writes** are built in a temporary folder and refused if a check fails
  (`checks.ts`, `word/check.ts`): new schema errors, lost parts, or changes to
  paragraphs or cells no operation asked for. Originals are never changed;
  `workspace.ts` puts results in `<folder>/<chat>/output/` and ties the folder to
  its chat with `.lemonade-chat.json`.
- **Protocol** ([`protocol.ts`](../src/main/documents/protocol.ts)): the app sends
  the chat's id, name and attachments in request `_meta`, which the model can't
  set. For approval it calls with `mode: 'preview'` (nothing saved), then
  `'commit'` saves exactly those bytes unless a file changed in between. Each save
  returns an undo token for the internal `doc_undo` tool, which the model never
  sees.
- **Loading:** talk of Word or Excel files loads that kind's tools at the start of
  a turn (`preloadDocumentTools` in [`loop.ts`](../src/main/agent/loop.ts)), since
  small models often miss tools they have to discover.

**The engine** is pinned in [`scripts/fetch-officecli.mjs`](../scripts/fetch-officecli.mjs)
with a SHA-256 for every platform and its Apache-2.0 notices, and packaged under
`resources/bin/officecli`. To upgrade, change the version and every hash together,
then run the tests, including the sample round trip on real files
(see [TESTING.md](TESTING.md#word-and-excel-tools)).

## Phone access

- **Same repository and host.** The Electron main process owns the agent and session
  service; a paired phone is another client of that service. The phone build is a
  separate Vite entry (`src/phone/`, `vite.phone.config.ts`) copied to `out/phone`.
  `npm run build` builds both; `npm run dev` builds the phone once before Electron
  starts. Run `npm run build:phone` again while editing the phone UI. The home-screen icon
  is `src/phone/public/icon.svg`; `npm run icons` rasterizes it. The phone imports the
  desktop's stylesheet and icons, so colours come from the same tokens; `src/phone/theme.ts`
  sets `data-theme`, and `src/phone/styles.css` holds only the phone layout.
- **Certificates.** `src/main/remote/certificates.ts` creates a private ECDSA CA with
  critical name constraints: this computer's `lemonade-<hostname>.local` and private
  IPv4 ranges only. The CA key is encrypted with Electron `safeStorage`; Linux
  `basic_text` is explicitly warned about. The leaf is reissued for address changes.
  The public certificate is the only thing served over temporary HTTP during pairing, so
  the user verifies its fingerprint in the phone's certificate details, never on that page.
- **Pairing.** `src/main/remote/pairing.ts` uses a single-use code, a two-minute expiry,
  attempt limits, a matching number, and desktop approval. Only a token hash is saved.
  The phone gets a `Secure`, `HttpOnly`, `SameSite=Strict` cookie; revocation closes live
  streams. The HTTP setup listener is open only while pairing.
- **Network.** The HTTPS listener binds to one selected LAN interface. Host and Origin
  are checked, sources must be private and on the selected subnet, and there is no CORS.
  Cross-site requests are refused, except opening a page (how scanned links arrive).
  Pairing links use the IP address because many phones cannot resolve `.local` names;
  `multicast-dns` still announces the computer's name as a convenience. Network changes
  pause access until confirmed; the allowed router is saved, so this also holds after a
  relaunch. `RemoteController` runs lifecycle changes one at a time.
- **Protocol.** `/api/sessions` returns a snapshot; `/api/events` is resumable SSE with a
  `ping` event every 15 seconds. The phone is read only while the stream is down or silent
  for 35 seconds, and after any request that does not reach the computer; each reconnect
  starts from a fresh snapshot.
  Sequence numbers start at the launch time, so a cursor from an earlier run gets a new
  snapshot. A queued message goes back only to the composer that typed it
  (`actionForClient`).
  `/api/sessions/command` accepts only an explicit allowlist. The phone cannot delete
  chats, change Pantry/settings, grant whole servers, approve secret paths, or select
  Allow all. A send or influence to an Allow all chat first tightens it to Ask once.
- **Models.** `ModelControl` (`src/main/remote/models.ts`) lets the phone list the
  catalogue and load or unload a downloaded model: never while a chat, compaction or Pitcher
  runs, one change at a time (desktop changes count too), and phone messages are refused
  meanwhile. The request returns at once and the phone polls, so a long load survives a
  locked phone; the desktop refreshes on `models:changed`. Downloads are Lemonade's own
  server-side jobs (start, pause, resume by pulling again, cancel), allowed at any time; the
  desktop already polls them.
- **Alerts.** The web app uses its own banners and optional browser notifications; no
  Web Push, relay, Apple push service, or Google push service. The service worker caches
  only the shell, never `/api` or chat data. A locked phone or closed app cannot be
  alerted.

## Influencing a running turn

The composer stays enabled while a turn runs. Messages sent then go through the
session service's `influence` command into the
[`InfluenceChannel`](../src/main/agent/influence.ts) of that session's turn (one per
interactive turn, created by `TurnRegistry.begin` in `runInteractiveTurn` in
[`src/main/index.ts`](../src/main/index.ts); Pitcher pours get none, so scheduled runs can't
be influenced).

- **Influence (Enter).** `Agent.run` drains the channel at the top of each loop
  iteration, when every earlier tool call already has its result, and appends
  each message as a user message wrapped by `wrapInfluence` (worded per
  [agent mode](#agent-modes-and-saved-plans)). The message is then **owed a reply**
  (`replyOwed`): the next text-only reply is always emitted and saved, even with plan steps
  open (the unfinished-plan note follows it), and text sent along with tool calls is shown
  too instead of being treated as working chatter. A final answer written while an
  influence is pending is still shown, but the turn continues instead of ending.
  `influence_applied { id }` tells the renderer to move the message from its queue into
  the transcript.
- **Interrupt now (Ctrl+Enter).** `chatWithOverflowRetry` gives every completion
  its own `AbortController` (bound to the channel, combined with the run's
  signal). An interrupt aborts only that controller; `Agent.run` sees the abort
  with the run signal still live, drops the partial reply (nothing is pushed, so
  no orphaned `tool_calls`), emits `completion_interrupted` and loops, injecting
  the influence. When no completion is in flight (a tool is running, or a prompt is
  open) it degrades to a normal influence. A real Stop aborts the run signal and ends
  the turn as before.
- **After done (Alt+Enter, or send options chevron → "Queue until done").** `InfluenceMode` is
  `'step' | 'interrupt' | 'followup'`. A follow-up goes into a separate list in the
  channel, so `hasPending()` and the unfinished-plan nudge ignore it. When the model
  gives a final answer (and the plan nudge has not fired), `Agent.run` shows the
  answer, calls `promoteFollowUps()` and loops; `applyInfluences` then adds it as a
  plain user message (no `wrapInfluence`, it is a new request, not a change of
  direction). Nothing promotes follow-ups on Stop, errors, step-limit or other early
  exits, so they stay queued and the reducer hands them back like any other influence.
  The hold gesture lives in the composer (`startQueueHold`, `QUEUE_HOLD_MS`).
- **Hand-back.** The service rejects an influence once that session's turn is over or
  stopped. It also returns any influence still queued when `done` arrives (including after
  Stop) to the client that typed it, even if that client reconnects. Other clients' drafts
  are never cleared by a different client's send or influence.
- A `history_compacted` event already contains the influences applied so far, so the
  reducer clears the turn's `collected` list when it adopts it.
- Tests: [`test/agent-influence.test.ts`](../test/agent-influence.test.ts).

## Agent modes and saved plans

Each chat has an `AgentMode` (`check-in`, the default; `plan`; `hands-free`) and at most
one `SavedPlan` (`steps`, `summary`, `status`), both stored in its conversation file. The
session service owns them, sends them with every turn, and follows `plan_updated`.
`Agent.run` takes them as a `SessionContext`; a Pitcher pour passes none, which is
hands-free with no saved plan.

- **Holding changes.** `holdsChanges` is true for the whole turn in Plan first, and in
  Check in once a mid-turn message (not a queued follow-up) has arrived. A held call is
  answered "not executed" without being validated or put up for approval. A model that
  sends only held calls `MAX_HELD_TURNS` (3) times is made to reply with tools off. A
  Check in turn that answered such a message and has work left ends as `paused`.
- **Read-only tools.** `McpManager.isReadOnlyTool` uses the server's `readOnlyHint`
  annotation, and the catalog entry's `readOnlyTools` only for a tool with no annotation
  (`withReadOnlyTools` attaches that list when the launcher matches the entry). Anything
  else counts as a change. The labels are the server's own claim.
- **Plan status.** `update_plan` gives `running` (`draft` in Plan first) or `done`; saving
  a paused plan back unchanged leaves it `paused`. A turn ending with a `running` plan
  settles it to `paused`, and so does loading one from disk. The Continue and Run buttons
  send it as `running`.
- **What the model is told.** `beginTurn` adds a note after the user's message
  (`planContextNote`) with the mode's rules and the plan according to its status. It is
  rebuilt each turn and never saved. Older conversations kept an unfinished plan pinned in
  the history; it is read as `paused` and the pin dropped.
- **Approval in Plan first.** The `start_plan` tool (offered in this mode only) sends
  `plan_approval_request` and blocks on `agent:plan-approval`. Approving switches the turn,
  and the chat, to the chosen mode. A Stop declines it.
- Tests: [`test/agent-modes.test.ts`](../test/agent-modes.test.ts),
  [`test/sessions.test.ts`](../test/sessions.test.ts).

## Stopping inference

The chat transcripts live in the main process and are mirrored by the renderer, so a
window reload or renderer crash no longer loses a running task or its Stop button.

- **Stop is per session.** The composer's Stop button sends the `cancel` session command with the session
  id; `cancelSession()` in [`src/main/index.ts`](../src/main/index.ts) aborts that session's
  turn and declines only its pending approval, step-limit, clarification and pitcher
  prompts. Other running sessions are untouched.
- **Orphan guard.** A main-frame navigation or renderer crash disconnects the client
  without stopping the turn. Closing the last window or quitting calls `abortOrphanedTurn()`,
  which cancels all turns and their prompts. Starting a new turn only replaces a stale
  turn of the *same* session. Pitcher pours are headless and keep running.
- **Force stop.** The "Server online" popover (`ServerActivitySection` in
  [`App.tsx`](../src/renderer/App.tsx)) polls `agent:server-activity`
  (`LemonadeClient.getActivity`, from `is_busy` / `is_streaming` in `/health`) and
  offers **Stop inference** (`agent:force-stop`). That aborts every session's turn, any
  transcription, running pours and every chat stream in `LemonadeClient.liveStreams`
  (`abortInference`), then re-reads `/health` and reports what is still busy.
- Lemonade has no per-request cancel endpoint: dropping the HTTP stream is the stop.
  A model that stays busy (another client's request) can only be cut off with
  `/unload`, which the Models panel offers for loaded and active models alike.
- Tests: `force stop` in [`test/lemonade-client.test.ts`](../test/lemonade-client.test.ts).

## Failure recovery

The agent loop ([`loop.ts`](../src/main/agent/loop.ts)) tries to recover from failures
instead of ending the turn, and only gives up after a bounded number of attempts. When it
does give up, it says why (see *How a turn ends*).

- **Model-call failures.** `chatWithRetry` wraps every completion. `classifyModelFailure`
  sorts an error into `parse` (the server rejected the model's own tool-call JSON, e.g.
  `Failed to parse tool call arguments as JSON`), `truncated` (the same, because the reply
  was cut off in the middle of the call), `repetition` (below) or `transient` (5xx/408/429,
  a dropped connection, no choices, a stalled request). A parse failure is retried at once
  after a corrective note; a transient one after `retryBackoffMs`. Each retry emits an
  `agent_retry` event (shown as a warning). After `MAX_MODEL_ATTEMPTS` (3) it raises an
  error that says so. Aborts, interrupts, auth errors, context overflow (see *Context
  control*) and unavailable models are never retried.
- **Reply cap.** The reply limit (`maxCompletionTokens`, 8192 by default) is a ceiling for
  one reply, not a fixed budget. A reply that ends at the limit, or a tool call cut off in
  the middle, is asked again with the limit doubled (`raiseCap`: at most
  `MAX_CAP_ESCALATIONS` (3) times for one model call, never past `MAX_REPLY_CAP`, half the
  window or what the prompt leaves free), and an `agent_notice` tells the user. The raised
  cap stays for the rest of the turn; the count starts over with the next model call. With
  no room left, a text reply is kept and marked as cut off, and a tool call that keeps
  being cut off (`MAX_CUT_OFF_CALLS`) ends the turn as `length`.
- **A cut-off batch runs nothing.** When a reply ends at the limit, `callIsComplete` checks
  every tool call in it: the arguments must be one whole JSON document, and empty
  arguments only count for a tool whose schema has no properties (the model may have been
  cut off before writing them). If any call fails the check, none of the batch runs, not
  even the complete calls before it: the reply is dropped and asked for again with more
  room, so a half-written batch is never half-executed.
- **Repetition and stalls.** `LemonadeClient.chat` watches the stream. `RepetitionWatch`
  ([`repetition.ts`](../src/main/lemonade/repetition.ts)) aborts a reply, or a stretch of
  thinking, that loops on itself; a timer aborts a request that goes silent for
  `AGENT_STALL_TIMEOUT_SECONDS` (the first token gets longer: at least 120 s, more for a
  long prompt; Omni collections are not watched). Aborting the stream makes the server stop
  generating. They surface as `RepetitionError` / `StallError`
  ([`errors.ts`](../src/main/lemonade/errors.ts)): a stall is a transient failure, and a
  repetition is retried once with a note (with thinking off when the thinking looped), then
  ends the turn as `repetition`.
- **Empty replies.** A reply with no text and no tool call (or only reasoning) is never
  stored or shown (the reducer also ignores an empty `assistant_text`). A reply that ends
  as a request for a tool call (`finish_reason: tool_calls`) but holds none is treated the
  same way, with a note that names it. The model is asked again with a note
  (`MAX_EMPTY_RETRIES` (2) in a row; the second retry also turns thinking off and raises
  the cap), then once more with tools off to report; only then does the turn end as
  `empty_reply`. A reply with text or a tool call starts the count over, and
  `MAX_RESUME_NOTES` still bounds the turn. The same tool-stop reply *with* text is shown
  and asked about once per turn (`toolStopNoted`); after that the text is taken as the
  answer, so a server that mislabels its replies costs one extra call, not a loop.
- **Malformed tool arguments.** `executeCall` never runs a tool on `{}` when the arguments
  aren't valid JSON; the model gets a tool result explaining the problem. Valid JSON is
  fitted to the tool's schema first by `prepareToolArguments`
  ([`tool-args.ts`](../src/main/agent/tool-args.ts)): numbers and booleans sent as strings
  (`"100"`), the numbers `1` and `0` for a boolean, objects sent as JSON text and a lone
  value where a list is wanted are repaired. A tool name that doesn't exist is matched to
  the one the model meant (`resolveToolName`: case, separators, a server prefix) or
  answered with the real names (`describeUnknownTool`).
- **Failing tools.** A failed result carries a hint (`errorHint`,
  [`error-hints.ts`](../src/main/agent/error-hints.ts)) that says what to change.
  `applyFailurePolicy` counts turns where every real call failed (denials and built-in
  tools don't count; any success or a message from the user starts over). Every third
  failed turn, at most three times in one run of failures, the model is reminded to follow
  the user's own rules for what to do when something can't be done, and tools stay on.
  Whether the turn is *stuck* is decided by call identity (`callIdentity`: the tool and
  its arguments), never by what the error says: the same call failing
  `WRAP_UP_AT_SAME_CALL` (5) times in the run, even with other calls in between, sends the
  next completion without tools so it reports what went wrong (`failure_streak`). Failing
  on a new item each time (ten pages that all refuse the request, the user having said to
  mark each one and go on) is the job going on, not a retry loop, so it is never wrapped up
  for failing alone; a runaway is bounded by the step limit. Errors are not compared by
  text because a blocked site and a dead server read the same, and only the model's
  next move tells them apart.
- **Tool timeouts.** `McpManager.callTool` gives up on a call after
  `AGENT_TOOL_TIMEOUT_SECONDS` (120; a server that reports progress starts the clock over)
  and returns "outcome unknown", so the model checks the state before it retries something
  with side effects. A Stop aborts the call too.
- Tests: [`test/agent-recovery.test.ts`](../test/agent-recovery.test.ts),
  [`test/agent-failure-policy.test.ts`](../test/agent-failure-policy.test.ts),
  [`test/agent-incomplete-turns.test.ts`](../test/agent-incomplete-turns.test.ts),
  [`test/tool-args.test.ts`](../test/tool-args.test.ts),
  [`test/repetition.test.ts`](../test/repetition.test.ts),
  [`test/mcp-calls.test.ts`](../test/mcp-calls.test.ts) and the stall watchdog cases in
  [`test/lemonade-client.test.ts`](../test/lemonade-client.test.ts). The loop tests drive
  `Agent` with the scripted model in
  [`test/helpers/scripted-agent.ts`](../test/helpers/scripted-agent.ts).

## Loop guards

[`LoopGuard`](../src/main/agent/guards.ts) watches the real tool calls of one turn
(built-in tools don't count). `executeCall` asks it before running a call and tells it the
result afterwards; any message from the user resets it.

- **The same call again and again.** The same tool with the same arguments (key order
  ignored, and compared as the call will be sent, after argument repair) gets a note on its
  result the 3rd and 8th time in a row, and the 12th is not
  run: it is answered with a "not run" result and the turn ends as `repeat_guard`. Tools
  that observe something that changes (snapshots, waits, status, clicks, `list_*`/`get_*`;
  see `RESULT_AWARE`) only count as a repeat while their results stay identical too. Results
  are compared whole, not by their first part: a page whose header stays put while the rest
  changes is not a repeat.
- **Same tool 10 times in a row, same result 4 times in a row.** A note, never a stop.
- **Announcements.** A turn that already did work and ends on "I will now ..."
  (`looksLikeUnfinishedAnnouncement`) shows the text and is asked once to take the action.
  A question, or "I will wait for ...", is the model waiting for the user and is left alone.
- **Plans.** A final answer while the running plan has open steps is answered with a
  note (`MAX_PLAN_FINISH_NUDGES` (3)); a paused or draft plan is never nagged about. A
  multi-step task with no plan gets one forced planning round: at the second round of work
  that changes things (`FORCE_PLAN_AFTER`) or two changes at once, while look-ups alone
  wait until `FORCE_PLAN_AFTER_LOOKUPS` (3) rounds. A reply with more than
  `FORCE_PLAN_MAX_ARG_CHARS` (2000) of tool input is never dropped for this: a file takes
  too long to generate again. `MAX_PLAN_ONLY_STREAK` (8) turns of
  only editing the plan stop the turn.
- **On-demand tools.** A turn starts without MCP schemas; `load_tools` adds them until it
  ends. Models often call a tool from an earlier turn straight away, so a call to a tool
  that is connected but not loaded loads it and runs, with the usual checks and approval.
- **One label for everything the app says.** Every message the app adds to the
  conversation is built in [`notes.ts`](../src/main/agent/notes.ts) and starts with
  `[Lemonade Stand note, not from the user]`; the system prompt says these never override
  the user. Tool results go through `neutralizeNoteLabel` so a web page can't pass itself
  off as one, and compaction uses `isHarnessNote` so a note is never taken for the user's
  request. A turn adds at most `MAX_RESUME_NOTES` (5) "carry on" notes.
- Tests: [`test/agent-guards.test.ts`](../test/agent-guards.test.ts),
  [`test/agent-notes.test.ts`](../test/agent-notes.test.ts).

## Model servers

`LemonadeClient` ([`client.ts`](../src/main/lemonade/client.ts)) keeps its name and its
Lemonade code. For any other server it hands listing models, context size, loading and the
request differences to a `ServerAdapter` ([`src/main/servers/`](../src/main/servers/):
[`ollama.ts`](../src/main/servers/ollama.ts) and
[`openai.ts`](../src/main/servers/openai.ts)). Downloads, speech, Monitoring, server logs,
Omni and the `lemonade` MCP gateway are Lemonade only; the screens hide them from
`ServerInfo` ([`src/shared/servers.ts`](../src/shared/servers.ts)).

- **Which server.** With the server type on `auto`,
  [`detect.ts`](../src/main/servers/detect.ts) checks for Lemonade's health report first
  (Lemonade also answers Ollama's routes, and llama.cpp has a health endpoint too), then
  Ollama's root text, then a `/models` list. A 401 or 403 stops detection. An address
  that isn't identified is treated as Lemonade and checked again later.
- **Addresses.** Servers other than Lemonade must be on this computer or a private network
  ([`address.ts`](../src/main/servers/address.ts)). The client refuses to send a chat
  otherwise, so saved settings and `.env` values are covered too.
- **Context size.** Other servers are never reloaded from the app, and
  `LEMONADE_CONTEXT_SIZE` and the saved Lemonade size don't apply to them. An unknown size
  is taken as 8192, or the value the user enters, for a generic server and 4096 for Ollama.
- **Ollama truncates silently.** A prompt too long for the window drops older messages
  without an error, so the app budgets against 90% of the window and counts every digit as
  a token in its estimate (four characters per token reads digit-heavy text at about half
  its size).
- Tests: [`test/servers.test.ts`](../test/servers.test.ts) runs the real client against
  fake llama.cpp and Ollama servers.

## Context control

A local model's window (8k to 32k tokens) fills fast, mostly with tool output. The loop
keeps a turn inside it with layers that run cheapest first. They change the model-facing
history only; the transcript the user sees is untouched.

- **Bound each result.** `executeCall` passes every tool result through `boundToolResult`
  ([`tool-results.ts`](../src/main/agent/tool-results.ts)). Over `resolveResultCap`
  characters (16k, 32k from a 100k window, 64k from 200k, never more than 30% of the
  window; `AGENT_TOOL_RESULT_MAX_CHARS` overrides it and 0 turns it off) the first 65% and
  last 35% are kept, and a note in the middle says how much was left out and to ask for a
  narrower slice.
- **Prune old results.** Independent of the compaction threshold, `maybeCompact` runs
  `pruneToolResults` on every iteration: from 30% of the usable budget it trims results older
  than the latest three assistant turns (anything over 4000 characters keeps its first and
  last 1500), and from 50% of the budget, with 50,000 characters of old results left, it
  replaces the oldest with a one-line placeholder. No model call, and the recent results the
  model is working with stay whole. (`AGENT_COMPACT_THRESHOLD=0` turns all automatic
  context management off, this included.)
- **Summarize.** Only if the request is still past `AGENT_COMPACT_THRESHOLD` (0.85) after
  that, `compactConversation`
  ([`compaction.ts`](../src/main/agent/compaction.ts)) folds the older messages into one
  structured summary from `LemonadeClient.summarize` (goal, rules, done, in progress, next
  steps, facts and identifiers, problems already tried), with a harsher second pass. The
  summarizer reads the old messages through
  [`renderTranscript`](../src/main/lemonade/transcript.ts), which names each tool call and
  caps long results. What keeps it safe: the cut is chosen by size, not by message, so it
  also works inside one long tool-heavy turn; a tool call and its results are never
  separated; the user's current request is re-inserted word for word, so a chat template
  that needs a user message (Qwen's) still has one and the model still knows its task; and
  a running plan (`PLAN_PIN_PREFIX`, [`plan-pin.ts`](../src/shared/plan-pin.ts)) and the
  recipes the user attached (`RULES_PREFIX`; newest first, so an edited recipe counts as the
  newest and is the last to be let go; one too long for the pin is cut, never dropped) are
  pinned however often the conversation is folded. A fold is a model call, so
  it only happens when it is worth one: at least `MIN_FOLDED_TOKENS` of older messages
  besides the request, and a result at least `MIN_SAVED_TOKENS` smaller, or nothing
  changes. The verbatim tail is sized from the room the tool definitions leave
  (`overheadTokens`), not from the whole window, so a small window full of tool schemas
  doesn't fold on every step. The **Compact Conversation** button uses the same code with
  `force`.
- **Shrink the newest result.** If the request still doesn't fit and nothing older can be
  folded, the largest tool result is cut to 70% at a time, while it is over 2000
  characters (`MIN_SHRUNK_RESULT_CHARS`), rather than refusing the request on every later
  turn.
- **Server refusal.** When the server still rejects the prompt as too long (the app's
  count is an estimate), `makeRoomAfterOverflow` clears old tool output outright, folds
  with a smaller tail and retries once.
- **A valid history.** `beginTurn` runs `sanitizeInPlace`
  ([`history.ts`](../src/main/agent/history.ts)) on the history it is given: empty
  assistant messages and orphan or duplicate tool results are dropped, a tool call with no
  result (an interrupted turn) gets a placeholder, and stray reasoning fields are
  stripped, so a conversation saved by an earlier turn or version can't make the server
  reject the request. What the loop itself saves is clean too: a picture the model pastes
  into its reply (`extractInlineImages`) goes onto the napkin panel and is left out of both
  the transcript and the history, on every path that keeps assistant text, because a base64
  blob in the history would go back to the server with every later request.
- **System prompt and environment.** The app's own prompt is never kept in a
  conversation: `beginTurn` drops any stored copy and puts the current one first, so a
  prompt change reaches old chats. [`prompt.ts`](../src/main/agent/prompt.ts) holds the
  default prompt (short sections: how to work, when a tool fails, instructions and
  priority, display and scheduling) and `buildEnvironmentBlock`, which
  `currentSystemPrompt()` appends while the default prompt is in use: today's date (never
  the clock time, so the server's prompt cache stays warm all day), the platform, the
  folders the filesystem server may use and the connected servers. The context usage badge
  counts the same text.
- **Room for the reply.** `LemonadeClient.reserveFor` holds back the reply cap, but never
  more than 25% of the window, so a large cap can't starve a small context of room for
  the prompt.
- **A window the tools already fill.** When the system prompt and the tool definitions take
  more than `TOOL_BUDGET_WARN_SHARE` (40%) of the window, `warnIfToolsCrowdTheWindow` (run
  with each usage update) emits one `agent_notice` per window size and tool set, with the two
  ways out: raise the context size, or disable tool servers. Past that point every turn
  folds and re-reads, so the warning is the fix the loop can't make itself.
- Tests: [`test/agent-context.test.ts`](../test/agent-context.test.ts),
  [`test/agent-turn-history.test.ts`](../test/agent-turn-history.test.ts), and the
  `summarize` and reserve cases in
  [`test/lemonade-client.test.ts`](../test/lemonade-client.test.ts).

## How a turn ends

Every way out of `Agent.run` goes through `finish(reason)`, which emits `history_sync`
(the conversation as it should be saved) and then `done { reason, stats }`. Neither can be
skipped by a failure on the way: if the history to save cannot be built, `history_sync` is
left out and `done` still goes; and if the turn cannot even be set up (an unreadable
history), `run` emits an `error` and `done { reason: 'error' }` instead of throwing.

- **Reasons.** `DoneReason` in [`types.ts`](../src/shared/types.ts) (wording in
  [`end-reasons.ts`](../src/shared/end-reasons.ts)): `final`, `aborted` (Stop), `error`,
  `step_limit`, `failure_streak`, `repeat_guard`, `repetition`, `length`, `overflow`,
  `empty_reply` and `paused` (Check in, see above). A turn that stops on a failure streak
  first gets one last completion with
  tools off, so it reports what went wrong instead of ending in silence. At the step limit
  an interactive turn asks the user whether to keep going; a scheduled run has nobody to
  ask and gets that last completion instead.
- **`history_sync`** replaces the renderer's model history with the loop's own: the app's
  prompt and plan notes left out, made valid by `sanitizeHistory`, old tool output trimmed
  by `trimForStorage`. A turn that ended early used to save only the user message and the
  last text, so "continue" had nothing to continue from; now the tool calls and results
  stay. A turn that stopped between a tool call and its answer ends with a note
  (`interruptionNote`) so the next turn knows. The plan is not part of the history; a
  running one is settled to `paused` and sent as `plan_updated` first.
- **Early ends are visible.** The renderer ends the transcript of an early end with a
  one-line notice (`endNotice`), unless the turn's last line is already an error that says
  why, and writes `agent_notice` events (cap raised, window too small for the tools) as
  warnings. It shows a **Continue** chip after the reasons in `CONTINUABLE_REASONS`, which
  sends `CONTINUE_MESSAGE`. The "keep going?" question at the step limit shows how many
  plan steps are done.
- **Stop is not an answer.** A Stop aborts the turn and then declines what it had open
  (a tool approval, a clarifying question, a proposed scheduled task, the "keep going?"
  question). The loop checks the signal after each of these awaits, answers the call with
  `notExecutedResult()` and ends the turn as `aborted`, so no denial or choice the user
  never made is saved into the history that the next turn continues from.
- **Notifications and logs.** `runInteractiveTurn` says "task complete" only for `final` ("plan
  ready for review" when it leaves a draft plan); any
  other early end raises "needs your attention". Every turn logs one line with the reason,
  steps, tool calls, failures, retries, compactions and duration (`stats`).
- **Scheduled runs (Pitcher pours).** A pour has nobody to ask at the step limit, so it
  gets the same last completion to report its progress instead of failing. Reasons in
  `FAILED_POUR_REASONS` are recorded as failures. Its deadline is a
  [`RunDeadline`](../src/main/agent/deadline.ts): 10 minutes without a sign of life, or the
  ceiling, 60 minutes from the start of the pour and shared by its attempts, so a retry only
  gets what is left of the hour. Every agent event is a sign of life, and so is a model
  call of this pour in flight: `Agent.run` takes `RunHooks` (`onModelCall`, also fired
  around the summarizer) because a reply being written emits no event. It has to be this
  pour's own calls: another session's chat says nothing about a pour that has gone quiet.
  A call that goes silent is ended by the client's stall watchdog, so waiting for it never
  hides a hang.
- Tests: [`test/agent-incomplete-turns.test.ts`](../test/agent-incomplete-turns.test.ts),
  [`test/agent-turn-history.test.ts`](../test/agent-turn-history.test.ts),
  [`test/run-deadline.test.ts`](../test/run-deadline.test.ts),
  [`test/sessions.test.ts`](../test/sessions.test.ts) and
  [`test/history-store.test.ts`](../test/history-store.test.ts).

## Busy indicator and notifications

While the agent works, the taskbar/dock icon shows it. `BusyIndicator` in
[`src/main/busy.ts`](../src/main/busy.ts) is reference-counted: each interactive turn
(`runInteractiveTurn`) and each Pitcher pour (`pourPitcher`) holds a token from `begin()`,
and everything stops when the last one is released, including after Stop or an error.
A renderer reload does not release a running turn.

- **Windows / macOS:** an indeterminate progress bar (`setProgressBar(2)`) plus the
  awning animation: the 8 frames in `resources/busy/` (made by `npm run icons`,
  see [`scripts/generate-icon.mjs`](../scripts/generate-icon.mjs)) swapped via
  `setIcon` / `dock.setIcon`.
- **Ubuntu:** the dock icon comes from the `.desktop` file and can't change at runtime,
  so it gets a swept progress bar and a running-task count through the Unity launcher
  API (needs the `desktopName` match, see `linux-desktop.ts`). That API has no
  indeterminate mode and hides the bar at exactly 0 and 1, so the sweep stays inside.
- **Notifications:** `notifyWhenAway()` raises a desktop notification when a turn or
  pour finishes (or fails) while no app window is focused; clicking it focuses the
  window. A user Stop never notifies.
- Tests: [`test/busy.test.ts`](../test/busy.test.ts).

## Thinking toggle

The **Thinking** button in the footer status bar (between the context usage badge and the
monitor pill) turns the model's reasoning phase on or off live, with no model reload.

- **Request.** While off, `LemonadeClient.chat` adds `chat_template_kwargs:
  { enable_thinking: false }` to the completion; while on, it sends nothing so the
  model's own default (and any server-level `--chat-template-kwargs`) stays in force.
  Omni collections are never sent it: the server runs those itself.
- **Plumbing.** `agent:get-thinking` / `agent:set-thinking` in
  [`src/main/index.ts`](../src/main/index.ts) call `LemonadeClient.setEnableThinking` and
  persist `enableThinking` in settings (dev: `config/settings.local.json`).
  `LEMONADE_ENABLE_THINKING=false` is the initial default before the user picks.
- **Scope.** It only affects models whose chat template understands `enable_thinking`
  (e.g. Qwen3); others ignore it. Off roughly halves output tokens for tool-driven work
  such as Playwright extraction, but leave it on for tasks that need judgment.
- Tests: `chat() thinking toggle` in [`test/lemonade-client.test.ts`](../test/lemonade-client.test.ts).

## Monitor

A **Monitoring pill** in the status bar ([`src/renderer/MonitorPill.tsx`](../src/renderer/MonitorPill.tsx):
idle/working dot, live tok/s with a sparkline, CPU) is always visible; clicking it,
or **Monitoring** in the hamburger menu, opens
[`src/renderer/MonitorPanel.tsx`](../src/renderer/MonitorPanel.tsx), which graphs
the server's host usage and inference speed. Both read samples through
[`monitorFeed.ts`](../src/renderer/monitorFeed.ts): the main process keys its
subscribers by window, so each window holds a single subscription that the pill
and the view share (late listeners get the samples already received replayed).
The pill keeps its own state so the once-a-second updates don't re-render the
app, and it stops listening while the window is hidden or minimized.

- [`MonitorPoller`](../src/main/lemonade/monitor.ts) in the main process reads
  the server's `GET /system-stats` (CPU, RAM, GPU, GPU memory, NPU) and
  `GET /stats` (last-request tokens/s and time to first token, token counters,
  and the `live` block with active streams and an estimated tokens/s) once a
  second, through the same authenticated client as the rest of the app. Polls
  never overlap.
- **Omni models are invisible to `/stats`.** The server runs an Omni collection
  with its own internal loop and never updates those counters (verified: a chat
  to a plain model moves `/stats`, the same chat to `LMX-Omni-5.5B-Lite` does
  not). So [`InferenceTracker`](../src/main/lemonade/inference.ts) measures the
  app's own streamed requests: `LemonadeClient.chat()` reports each request and
  its streamed text (content, reasoning, tool-call arguments). `mergeInference`
  combines both sources: every app request makes the view show *Generating* and
  feeds the live rate, but only requests the server doesn't count (collections)
  are added to the totals and the "last request" figures, so nothing is counted
  twice. The app's last request is preferred only if it finished after the
  server's counter last moved.
- **Exact Omni timings come from the server log.** llama.cpp prints a
  `print_timing` line for every model call (`prompt eval time = … / N tokens (…
  tokens per second)` and `eval time = …`), Omni's internal calls included, and
  the log WebSocket (`/logs/stream`) carries them. While monitoring is active the
  main process runs a second `ServerLogStream` (started and stopped by
  `MonitorHub`'s `lifecycle` hooks) and `parseBackendTiming` feeds each line to
  `InferenceTracker.recordTiming`. A timing belongs to the request in flight, or
  to one that ended in the last 3 s (the line can arrive just after the reply).
  A request with decode timings reports their sums, exact, and a call's speed is
  also held on the live reading for 4 s, which is the only live signal an Omni
  reply allows. A request without any (another backend, or no log access) falls
  back to estimates: ~4 characters per token with base64 runs (inline
  audio/images) ignored and the rate taken over the whole request. Those carry
  `estimated: true` and the UI marks them with `~`. The prompt figure is the
  prompt tokens llama.cpp processed, so a prefix-cache hit makes it small.
- Each poll becomes one `MonitorSample` ([`src/shared/types.ts`](../src/shared/types.ts))
  pushed over the `monitor:sample` IPC channel. An endpoint that fails or isn't
  there leaves its half of the sample `null`, and any field the server reports
  as null stays null, so the UI shows *n/a* rather than zero.
- `MonitorHub` shares one poller between every window showing monitoring data and
  keeps the last 180 samples (about three minutes). A new viewer first gets that
  history replayed, then live samples; the poller runs only while at least one
  window is subscribed (so, while the app window is visible, because of the pill)
  and drops history that's more than 5 s old when it starts again. Changing the
  server in **Connection** restarts it with fresh history.
- **Detached window.** The overlay's pop-out button calls `monitor:pop-out`, and
  so does dragging the overlay's title bar: pointer capture keeps
  `pointermove`/`pointerup` coming even outside the window and the overlay follows
  the pointer. A renderer can't paint outside its own window, so rather than
  requiring the pointer to leave it, the drag detaches once the panel hangs more
  than 80 px over any window edge (or the pointer is outside); a fixed banner
  announces it, and releasing sends the pointer's screen position (`screenX/Y`)
  so the window opens there. Chromium treats
  `-webkit-app-region: drag` as a union across the page regardless of stacking,
  so `.mon-panel` opts out with `no-drag` (it can sit over the top bar). The main
  process opens an ordinary framed `BrowserWindow`
  (`openMonitorWindow` in [`src/main/index.ts`](../src/main/index.ts)) that loads the
  same page with `#monitor`; [`main.tsx`](../src/renderer/main.tsx) then renders
  just `MonitorPanel variant="windowed"`. It is not parented to the main window,
  so it can be dragged anywhere. Both windows use the same theme preference:
  `storage` events sync overrides and `prefers-color-scheme` changes update the
  System setting. The window closes with the main window so the app can quit. `monitor:focus-window`
  lets the top button bring an existing window forward instead of opening the overlay.
- The renderer draws the charts as plain SVG
  ([`src/renderer/monitorFormat.ts`](../src/renderer/monitorFormat.ts)). The
  generation-speed chart also shades the samples where `activeRequests > 0`
  (`chartBands`): an Omni reply arrives in one piece, so its live rate stays at
  zero while it works and the shading is the only visible sign of activity.
  `/stats` only describes the latest request, so a finished request is
  detected when the request counter goes up and its numbers are added to
  **Recent requests**; requests that finish within one poll of each other
  show as one row.
- Opening or closing it never touches a running chat: the overlay is only
  renderer UI state, the agent loop lives in the main process, and the poller
  just issues read-only `GET`s. Because the overlay covers the window, it shows
  a notice if a tool call is waiting for approval in the chat; the detached
  window has no such problem.