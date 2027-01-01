# Lemonade Stand , User Guide

Lemonade Stand is a desktop agent that connects to a local [model server](#model-servers)
and lets it call **tools** provided by **MCP servers**. You stock those tools
from the **Pantry** (the Market), then just talk to the agent in plain English and
it decides when to reach for a tool. Before any tool runs, you'll see an
**approval card** (Allow once / Always allow in this chat / Deny) unless you've
turned approvals off. The **Permissions** menu in the footer decides how often
you're asked:

- **Manual permissions** (the default) asks for every call, except functions you
  chose to always allow in that chat.
- **Ask once per tool** (amber) asks the first time a chat uses each Pantry
  server. **Allow _server_ for this chat** then covers all of its functions, the
  ones that write or delete too; **Allow once** approves only the call shown.
- **Allow all** (red) never asks: every tool and sub-tool runs, and the agent
  keeps going past its step limit instead of asking whether to continue (the
  Stop button still halts it).

By default, each new chat starts in **Manual permissions**, including the chat opened at
startup. Changing modes affects only the current chat, not other chats running
in the background. The mode and any approvals you granted for a chat are not
saved across app restarts.

**Developer Settings** are hidden from the menu. Press **Ctrl+Shift+Y** (Windows/Linux)
or **Command+Shift+Y** (macOS) to open them. With all chats idle, you can lock one
permission mode for all open, new, and reopened chats. The lock persists after
restart. To restore per-chat permissions, select **Off** and apply; open chats
return to **Manual permissions**. Use **Allow all** only if you understand the
risk of skipping normal approval prompts. Secret-file approvals still apply.
When **Allow all** is locked, paired phones can still read chats but cannot
send messages or steer turns.

After installing or upgrading, a **What's new** page shows the latest features.
It appears once; reopen it from **Preferences → Data & updates**.
That page also shows the installed app version.

Open **Help** from the main menu for getting-started tips and shortcuts.
Open **Preferences** for display settings, updates, and the local data folder.
The desktop app follows your system's light or dark setting by default. To
override it, open **Preferences → Display** and choose **Light** or **Dark**
under **Theme**. Choose **System** to follow your system again.

Use **Ctrl/Command+Shift+N** for a new chat, **Ctrl/Command+Shift+F** to focus
History search, **Escape** to stop, and
**Up** in an empty, idle composer to browse earlier messages in the current
chat. With the caret at the end of a recalled message, press **Up** for older
messages and **Down** for newer ones. Pressing **Down** past the latest message
returns to the empty composer. Editing a recalled message exits history
navigation. If your desktop reserves a shortcut, use the **New Session** or
**History** button instead.

The first-run checklist links to the server connection, Models, context size
and Pantry, and offers a sample prompt. **Skip setup** hides it without changing
your settings.

Send `/compact` to compact the chat or `/model` to open Models. Finished replies
offer copy buttons and the final reply of a turn shows its timing and tool-use
summary.

Hover over the action icons below a desktop chat message to see their labels.
Use **Branch from here** to start a separate chat through a selected message.
**Edit and resend** and **Regenerate** also start a separate branch, leaving the
original intact. A branch carries forward messages and attachments, not prior
tool runs or plans. Regeneration reruns the preceding user message using the
current model and normal approval settings; it does not undo past changes.

**History** searches saved titles and message text. Use **Rename**, **Pin** or
**Export** on a conversation; pinned chats stay at the top, and export saves a
local JSON copy. Use **Ctrl/Command+F** to find matching messages in the open chat.
If the app closes unexpectedly, History marks the saved turn **Interrupted**.
Review the tool results and current files before clicking **Continue**: a tool
that was in progress may have made changes before the app could save its result.

Set global instructions and instructions for the chosen Filesystem root in the
same panel. The agent also reads a root `AGENTS.md` (up to 8 KB); only enable
and use project folders you trust. Preferences and instructions are local.
Packaged builds can optionally check GitHub for releases on startup, without
sending any chat or project data. The check is off by default.

The agent starts with a small built-in tool set and discovers/loads connected
MCP tool schemas only when a task needs them. Tools and their results stay local.
Expand a tool card to see its arguments and complete text output. The tool's
status and elapsed time appear on the card even when collapsed.
Filesystem `write_file` and `edit_file` approval cards include a diff. If a
Filesystem diff cannot be prepared, the file stays untouched and the agent sees
the error so it can recover. Word & Excel changes also include a diff.
Existing files can be undone from the transcript only while
their contents still match the agent's change. If a server cannot safely restore a
change (for example, it has no `delete_file` tool for a new file), the card or
result says so.
Open **Changes** from the main menu to review the active chat's recorded file
changes together. Diffs remain available after reopening; undo is only available
until the app or tool connection is reset.

In **Preferences → Advanced**, change the per-turn step limit, model
stall timeout, and tool timeout. Saved values apply to new turns; set a timeout
to `0` to disable it.

After a turn uses tools, the final reply may include an app-built **Receipt**
listing file changes, pages opened with the browser's navigate tool, and calls
that did not complete. It is an activity record, not a verification that the
requested result is correct.

While the agent is working the chat box stays open, so you can change its
direction mid-task. Type a message and press **Enter** to **influence** it: the agent
picks it up after its current step and replies; what happens next depends on the
chat's [mode](#agent-modes). Press **Ctrl+Enter**
(⌘+Enter on macOS) or click the lightning-bolt button to **interrupt now**: the reply being written is
cut short and thrown away, and the agent takes your message right
away. Press **Alt+Enter**, or open the chevron next to the send arrow and choose
**Queue until done** (holding the arrow also opens those options),
to hold the message until the agent has completely finished (its final answer is
written and every plan step is done); it then carries on with your message as a
follow-up, in the same conversation. Your message shows as *Queued* (or *After
done*) above the box until the agent takes it in.
If the turn finishes or you press Stop before that happens, the text goes back
into the chat box.

This guide lists every tool that ships in the Pantry, how to enable it, and
copy‑paste example prompts you can use to test each one.

> **Tip:** After enabling a server in the Pantry (or editing
> `config/servers.json`), restart the app so the agent picks up the new tools.
> Then ask *"What tools do you have?"* to confirm they loaded.

---

## Model servers

Lemonade Stand works best with
[Lemonade](https://github.com/lemonade-sdk/lemonade). It also works with Ollama
and with other servers that offer an OpenAI-compatible API, such as llama.cpp
(`llama-server`). LM Studio, vLLM and others connect the same way but have not
been tested yet.

Click the server status in the status bar to set the address, the API key if your
server asks for one, and the **Server type**. **Auto** (the default) recognises
Lemonade and Ollama, and treats any other server that lists its models as
OpenAI-compatible.

| | Lemonade | Ollama | Other OpenAI-compatible |
|---|---|---|---|
| Usual address | `http://localhost:13305/api/v1` | `http://localhost:11434/v1` | the server's `/v1` address (llama.cpp: `http://localhost:8080/v1`) |
| Context size | set from the app | set on the server | read from the server; if it doesn't say, you enter it |
| Models | load, unload, download, delete | load, unload; pull and delete from the desktop | select |
| Monitoring, server logs, spoken replies, mic, Omni, the Lemonade tool server | Yes | No | No |

The app remembers the chat model you pick for each kind of server.

### First-run walkthrough: Ollama

You don't need Lemonade Server for this. Ollama runs the model; Lemonade Stand
connects to it and provides the chat and tools. Use a build of Lemonade Stand
that has **Server type** in the connection menu (v2.0 or later).

1. **Install and start Ollama.** Get it from [ollama.com/download](https://ollama.com/download).
   If Ollama is already running, open its settings and set the context length to
   **16,384** or higher if that option is available. To start it manually with
   that setting, quit the running Ollama app or stop its service first (on Linux
   with systemd, `sudo systemctl stop ollama`); otherwise the port will already
   be in use. Leave the server terminal open.

   Linux or macOS:

   ```sh
   OLLAMA_CONTEXT_LENGTH=16384 ollama serve
   ```

   Windows PowerShell:

   ```powershell
   $env:OLLAMA_CONTEXT_LENGTH = '16384'
   ollama serve
   ```

2. **Connect Lemonade Stand.** Click the server status at the bottom of the
   desktop app, even if it says **Server offline**. Set **Server type** to
   **Ollama**, or leave it on **Auto**. Enter `http://localhost:11434/v1` in
   **Base URL**, leave **API key** blank for a standard local install, and
   click **Save & connect**. The status should go online; in Auto mode the
   menu should say **Auto (found Ollama)**.
3. **Download a tool-capable model.** In the desktop **Models** panel, under
   **Pull from Ollama**, choose the suggested `qwen3.5:4b` (~3.3 GB) or enter
   its name, then click **Pull**. The download shows progress and can be
   cancelled. Keep the desktop app open until it finishes; Ollama saves the
   model on the machine running the server, and it then appears in the picker.
   The suggestions range from Qwen3.5 0.8B (~1.3 GB) and Ministral 3 (~3 GB)
   to GPT-OSS 20B (~14 GB), Qwen3.8 (~18 GB), and Qwen4 (~37 GB). These
   figures are download sizes; running a model, especially with a large
   context, takes extra memory. Keep Ollama up to date for the newest tags.
   If you don't see **Pull from Ollama** in your build, run
   `ollama pull qwen3.5:4b` in a second terminal instead.
4. **Pick a model and try chat.** Open **Models** in the status bar and use
   **Use** or **Load** on `qwen3.5:4b` if it isn't active. Start a **New Session**
   and send `Reply with exactly: Ollama is connected.` Look for a reply and
   confirm the context indicator reports **16,384** or higher once the model is
   running.
5. **Try a real tool call.** Create a scratch folder with a file named `hello.txt`
   containing `lemon`. In **Pantry**, find **Filesystem**, click **Browse…** to
   choose that folder, then click **Add** (or **Update folder** and **Enable** if
   already configured and disabled). Restart the app if you changed the Pantry
   setup, then ask `Use the
   Filesystem tool to read hello.txt from my allowed folder. What does it say?`
   Approve the read if prompted. Look for a Filesystem tool call in the
   transcript and confirm it reports `lemon`. A plain chat reply alone doesn't
   verify tool use.

If the app stays offline, check that `ollama list` works and that the app's URL
uses the same host and port as Ollama. If chat works but the tool test fails,
check the active model, Pantry setup, and context indicator. The picker also
accepts names from the [Ollama library](https://ollama.com/search) and
compatible Hugging Face GGUF references (`hf.co/owner/repo:tag`). If you cancel
or quit during a pull, pull the same name again to resume where Ollama can.
Ollama's tool-support label describes what the server reports, not how
reliably a particular model will call tools.

To remove a model from disk, use **Uninstall → Confirm delete** on its card in
the desktop **Models** panel. This removes the model from the connected Ollama
server, not from Lemonade, and Ollama keeps any files shared with other models.
Use **Unload** instead if you only want to free memory without deleting the
download.

### Connect a different OpenAI-compatible server

Start the server and load a chat model that supports tool calling. In the same
connection menu, choose **OpenAI-compatible**, enter the server's API base URL
(for example, `http://localhost:8080/v1` for llama.cpp), add a key only if the
server requires one, and click **Save & connect**. Then use steps 4 and 5 above
with your own model. If the server doesn't report its context size, use the
context button in the status bar to enter the size configured on the server.

### Connection limits

**Local and private addresses only.** Apart from Lemonade, the app only uses a
server on this computer or your private network (including Tailscale), so your
chats aren't sent to a cloud service.

**Context size.** The tool descriptions and results go to the model with every
request, so agent work needs room. Use **16,384 tokens or more**; the app warns
you below that.

- **Ollama** often defaults to 4,096 tokens, which is too small for agent work.
  Raise the context length in Ollama's settings, or start it with
  `OLLAMA_CONTEXT_LENGTH=16384` or more. Ollama drops old messages without
  saying so when a request is too long, so the app keeps some headroom.
- **llama.cpp** reports its size to the app. Set it with `--ctx-size` when you
  start the server. For pictures, start it with the model's `--mmproj` file.
- If another OpenAI-compatible server doesn't report a size, the app assumes
  8,192 until you set the real one with the context button in the status bar.

Tool use also depends on the model and how the server is set up. vLLM, for
example, needs `--enable-auto-tool-choice` and `--tool-call-parser`.

---

## Agent modes

Each chat has its own mode, picked with the button above the message box. The mode
sets how far the agent goes on its own; **Permissions** still decides whether each
tool call asks you.

| Mode | A new task | A message you send while it works |
|---|---|---|
| **Check in** (the default) | Does it. | Replies first. Changes wait until you say continue, and a **Continue** button appears if work is left. |
| **Plan first** | Looks things up, proposes a plan and waits. | Replies and keeps planning. |
| **Hands-free** | Does it. | Replies, then carries on. |

In every mode the agent is told to answer a question rather than turn it into a task.
A small model may not always manage that; **Plan first** is the mode that guarantees
nothing changes before you agree.

**What counts as a change.** Any tool its server doesn't mark as read-only: writing or
deleting files, committing, clicking in a browser and so on. A tool with no label counts
as one that changes things. Looking things up is always allowed (subject to
**Permissions**). Check in and Plan first rely on the labels, so only add servers you trust.

**Plan first.** The plan appears above the message box, marked **Proposed**. Choose
**Run with Check in** or **Run Hands-free** (the chat switches to that mode), or
**Discard** it. Typing something like "go ahead" asks you the same on a card. Send
anything else to ask about the plan or change it.

**Saved plans.** Each chat keeps one plan, saved with the conversation. Stop, an error
or the step limit leaves it **Paused**. Your next message doesn't restart it: the agent
handles what you asked and leaves the plan alone until you click **Continue plan** or
ask it to carry on. If the agent makes a plan for a new task, that replaces the old one.

---

## How to enable a tool

1. Open the **Pantry** in the app.
2. Pick a server from the Market and click to stock it.
3. If it asks for a **path** (a folder or a file), choose one.
4. Restart if prompted.

Under the hood this adds an entry to `config/servers.json`. You can also
hand‑edit that file. **Only enable servers you trust**, their tools run with
this app's privileges.

---

### 1. Lemonade Gateway 🍋 (`lemonade`)

Your local `lemond`'s own tools, exposed as agent tools: chat, "omni"
multimodal, image generation, audio transcription, and model listing. No install
needed , just point the entry's `url` at your server's `/mcp` endpoint and enable
it. The app connects it only when the server is Lemonade.

**Tools:** `lemonade_list_models`, `lemonade_chat`, `lemonade_omni`,
`lemonade_generate_image`, `lemonade_transcribe_audio`

**Try these prompts:**

- "Use the Lemonade tools to **list the models** my server has available."
- "Ask `lemonade_chat` to write a two‑line poem about lemonade, then show me the reply."
- "**Generate an image** of a sunny lemonade stand on a beach and save it."
- "**Transcribe** the audio file `C:\temp\lemonade-stand\note.wav` for me."
- "Use `lemonade_omni` to describe what's in `C:\temp\lemonade-stand\photo.png`."

> Note: the `/mcp` gateway is HTTP‑only and non‑streaming. TTS (spoken replies)
> and embeddings are **not** gateway tools, the app calls those REST endpoints
> directly.

---

### 2. Filesystem 📁 (`filesystem`)

Read and write files under a single root folder you choose. Great for letting the
agent work with local documents and code.

**Tools:** `read_file`, `read_multiple_files`, `write_file`, `edit_file`,
`create_directory`, `list_directory`, `directory_tree`, `move_file`,
`search_files`, `get_file_info`, `list_allowed_directories`

After a successful supported write/edit, use **Undo** on its transcript entry to
restore the prior contents. Undo refuses if the file changed afterward. Other
filesystem operations are labeled when this build cannot preview or undo them.

Recognized secret paths (for example `.env` files and private-key paths) require
one-time approval through the bundled Filesystem server, even in **Allow all**.
Unattended Pitchers refuse these calls. This is a filename-based guard, not
secret-content detection or protection for third-party tools.

**Try these prompts:**

- "**List the files** in my allowed folder."
- "Create a file called `hello.txt` that says *Fresh lemonade, 50 cents*."
- "**Read** `hello.txt` back to me."
- "Make a folder called `notes` and put a `todo.md` inside it with three bullet points."
- "**Search** my folder for any file containing the word *recipe*."
- "Show me a **directory tree** of my allowed folder."
- "Append a line to `hello.txt` that says *Now with extra pulp!*"

---

### 3. Web Fetch 🌐 (`fetch`)

Fetches a URL and converts the page to clean markdown so the model can read it.
Requires `uvx` (from the [uv](https://github.com/astral-sh/uv) toolchain) on your
PATH.

**Tools:** `fetch`

**Try these prompts:**

- "**Fetch** https://example.com and summarize the page in two sentences."
- "Grab the content of https://modelcontextprotocol.io and tell me what MCP is."
- "Read https://news.ycombinator.com and list the top 3 headlines."
- "Fetch the Lemonade project page at https://github.com/lemonade-sdk/lemonade and tell me what it does."

---

### 4. Git 🔀 (`git`)

Inspect and operate on a local Git repository , status, diffs, log, and commits.
Requires `uvx`. When enabling, pick the **repository folder**.

**Tools:** `git_status`, `git_diff_unstaged`, `git_diff_staged`, `git_diff`,
`git_log`, `git_show`, `git_add`, `git_commit`, `git_reset`, `git_create_branch`,
`git_checkout`, and more.

**Try these prompts:**

- "What's the **git status** of my repo?"
- "Show me the **last 5 commits** with their messages."
- "**Diff** my unstaged changes and summarize what changed."
- "What files are currently modified but not staged?"
- "Show me the details of the most recent commit."

> The commit/reset/checkout tools change your repo. The approval card lets you
> review each action before it runs , deny anything you're unsure about.

---

### 5. Memory 🧠 (`memory`)

A persistent knowledge‑graph memory the agent can write to and recall across
turns (and across restarts). Good for remembering facts about you or a project.
Requires `npx`.

**Tools:** `create_entities`, `create_relations`, `add_observations`,
`delete_entities`, `read_graph`, `search_nodes`, `open_nodes`

**Try these prompts:**

- "**Remember** that my favorite lemonade recipe uses 4 lemons, 1 cup sugar, and a pinch of salt."
- "Remember that my lemonade stand is named *The Sour Spot* and opens on Saturdays."
- "What do you **remember** about my lemonade recipe?"
- "Search your memory for anything about *The Sour Spot*."
- "Show me everything in your memory graph."

*(Restart the app, then ask again to confirm the memory persisted.)*

---

### 6. Time ⏰ (`time`)

Current time plus timezone conversions. Requires `uvx`.

**Tools:** `get_current_time`, `convert_time`

**Try these prompts:**

- "What **time** is it right now in New York?"
- "What's the current time in Tokyo?"
- "If it's **3 PM in London**, what time is it in Los Angeles?"
- "Convert 9:00 AM Sydney time to UTC."

---

### 7. SQLite 🗃️ (`sqlite`)

Query and modify a local SQLite database file. When enabling, pick the **`.db`
file**. Requires `uvx`.

**Tools:** `read_query`, `write_query`, `create_table`, `list_tables`,
`describe_table`, `append_insight`

**Try these prompts:**

- "**Create a table** called `sales` with columns id, item, and price."
- "Insert a few rows into `sales`: lemonade $2, cookie $1, iced tea $3."
- "**List the tables** in my database."
- "Describe the `sales` table's columns."
- "**Query** the total revenue from the `sales` table."
- "Show me the three most expensive items in `sales`."

---

### 8. Word & Excel 📝 (`documents`)

Creates and edits Word (`.docx`) and Excel (`.xlsx`) files. It is built into the
app and works offline: no Office, Node or `uvx` is needed. When enabling it, pick
the **folder for documents** (it starts with your Filesystem folder).

- **Originals are never changed.** New and edited files are saved in
  `<documents folder>/<chat name>/output/`. Asking for more changes to the same
  file updates that copy, and each save can be **undone** from the transcript. A
  scheduled Pitcher saves each run in its own dated folder.
- **What it can read:** files in the documents folder, and files you attach to the
  chat from anywhere.
- **Word:** documents from Markdown (headings, lists, tables, links, local
  pictures), optionally with your own `.docx`/`.dotx` template. Edits are
  **tracked changes** you accept or reject in Word: replace, insert, delete,
  restyle, comment, and table rows and cells. Ask it to *update in place* for a
  copy without tracked changes.
- **Excel:** workbooks with formulas, totals, number formats and charts, also from
  CSV or JSON files. It changes cells, adds rows (extending tables, totals and
  formulas), columns, sheets and charts, and recalculates formulas.
- **Checks before saving:** if something you didn't ask to change would change, or
  the file would be damaged, nothing is saved. The approval card shows what will
  change.

It doesn't make PowerPoint files, pivot tables or macros, can't open
password-protected files, and doesn't preview pages, so open the result to check
the layout. A larger context window (16k or more) helps with long documents.

**Tools:** `doc_outline`, `doc_read`, `doc_create`, `doc_edit`, `sheet_create`,
`sheet_edit`, `doc_check`

**Try these prompts:**

- "Create `report.docx` with a short summary and a table of this week's sales: Mon $20, Tue $35, Wed $28."
- "In `report.docx`, change *this week* to *last week*."
- "Make `budget.xlsx` with Rent 1200, Power 150, Lemons 300 and a total."
- "Add Sugar 40 to `budget.xlsx`."
- Attach a CSV file and ask: "Turn this into a spreadsheet with a chart."

The create-only *Word Documents* tool (`word`) from earlier versions is no longer
in the Market. If you added it, it keeps working.

---

### 9. Playwright Browser 🎭 (`playwright`)

Lets the agent drive a real browser: open pages, click, type, read a page
snapshot, and take screenshots. The server is bundled, so no Node or `uvx` on
your PATH is needed, but it drives a browser that must already be on your
machine. The app doesn't ship one.

**Settings** (on the Pantry card; change them any time and click **Apply settings**):

- **Browser**: *Google Chrome*, *Microsoft Edge* (the default on Windows, where
  it's built in), or *Playwright Chromium*. Chrome and Edge use the copy you
  already have. Playwright Chromium needs a one-time download: run
  `npx @playwright/mcp install-browser chrome-for-testing` in a terminal.
- **Private session**: on by default. The browser keeps its profile in memory only,
  like an incognito window, so cookies and sign-ins are gone when the tool
  restarts, and it never touches your own browser's profile. Untick it only if
  you want logins to persist between sessions.
- **Run headless**: off by default, so a visible window opens and you can watch
  the agent work. Tick it to hide the window.

If the chosen browser isn't found, the tool returns an error that says what to
install, and the agent will relay it.

**Tools:** `browser_navigate`, `browser_snapshot`, `browser_click`,
`browser_type`, `browser_take_screenshot`, `browser_tabs`, `browser_close`, and more.

**Try these prompts:**

- "**Open** https://example.com in the browser and tell me what the page says."
- "Go to https://news.ycombinator.com and list the top 3 headlines."
- "Take a **screenshot** of https://modelcontextprotocol.io."
- "Search for *lemonade recipe* on https://duckduckgo.com and summarize the first result."

> The browser acts with this app's privileges and can reach any site you can.
> Review each approval card. The private session limits what carries over
> between sessions, but anything you sign in to during one is still reachable by
> the agent until the tool restarts.

---

## Working indicator and notifications

While the agent is working (a chat turn or a Pitcher pour), the app's icon on the
taskbar or dock shows it: a progress bar everywhere, plus the logo's awning
animating on Windows and macOS, and a running-task count on Ubuntu. It all stops once
nothing is running. When a task finishes (or fails) while Lemonade Stand isn't the
focused window, you get a desktop notification; click it to jump back. A task that
stopped before it finished says it **needs your attention** instead of "task
complete". Stopping a task yourself doesn't notify.

In the chat, once nothing new has appeared for 10 seconds, the working line counts the
seconds. Some model servers send a file the agent is writing only when the whole file is
ready, so a large one can take a few minutes with nothing else to show.

---

## When the agent stops early

The agent works hard to finish what you asked, and it deals with most problems itself:
it retries a model call that failed or went silent, gives a reply that hit the output
limit more room, shortens old tool output and summarizes older messages when a long
conversation fills the model's window (your instructions, any recipes you attached and
the current plan are kept), and holds back a tool call it keeps repeating. When it still
has to stop, it says so in a line under its last message, and for most of these a
**Continue** button appears above the message box.

| You see | What happened | What to do |
|---|---|---|
| *Stopped at the step limit* | It used its step budget (20 by default) and you declined the "Keep going?" question. | Click **Continue** to give it another round. |
| *Stopped because tool calls kept failing* | The very same tool call (same tool, same arguments) failed five times without anything working in between. Failing on a different page or file each time is not this: the agent goes on with the next item, and reminds itself of your rules about what to do with one that can't be done. | Read the last tool results, fix the cause (a path, a login, a disabled server), then click **Continue**. |
| *Stopped because the agent kept repeating the same tool call* | The same call ran again and again without changing anything. | Send a message that says what to do differently. |
| *Stopped because the model kept repeating itself* | The model's reply looped. | Try again, or turn **Thinking** off. |
| *The reply was cut off at the output limit* | A reply needed more room than the **reply length cap** (the button in the status bar) allows, even after the agent raised it. | Raise the cap, or ask for the work in smaller pieces. |
| *Stopped because the model kept returning empty replies* | The model answered with nothing, several times. | Try again, or load another model. |
| *Stopped because the request did not fit the model's context window* | The conversation and the tool list are larger than the window, even after trimming. | Raise the context size (on Lemonade from the status bar, otherwise [on the server](#model-servers)), turn off some tools, or start a new session (no **Continue** here). |
| *Paused after replying to you* | [Check in](#agent-modes): you sent a message while it worked, and work is left. | Click **Continue**, or say what you want instead. |

**Continue** sends "Continue where you left off." in the same conversation. The agent
still has its earlier tool calls and results, so it picks up from there instead of
starting over.

Two limits also protect a task that would otherwise hang. A model call that goes silent
for three minutes is cancelled and retried, and a tool call that takes more than two
minutes is given up on (the model is told its outcome is unknown). Both can be changed
with the `AGENT_STALL_TIMEOUT_SECONDS` and `AGENT_TOOL_TIMEOUT_SECONDS` settings (see
`.env.example`). A scheduled Pitcher is only stopped after ten minutes with no activity at
all (a model call that is still being written counts as activity), or an hour in total,
retries included, so a long job that keeps working is not cut off.

---

## Working on several sessions at once

The prompt box grows automatically as you type or paste longer messages, up to 240 px
or 30% of the window height, whichever is smaller. Longer messages scroll inside the
box; deleting text or sending the message shrinks it again.

Each conversation is its own **session**, and sessions run independently. Start a task,
then click **New Session** (or open another one from **History**) while it is still
working: the first session keeps going in the background, and nothing it does (progress,
retries, tool calls, its plan or Napkin) shows up in the session you are looking at.

- **History** shows what each session is up to: **Running**, **Needs you** (it is waiting
  for a tool approval, a clarifying question, a "keep going?" answer, a plan approval or a
  scheduled-task review) or **New result** (it finished while you were elsewhere). The History button
  carries a count of other sessions that are running or finished. Chats and Pitchers waiting
  for your input appear in **Needs you** instead. A prompt from a background session waits
  in that session until you open it.
- **Stop** (the square in the chat box) stops only the session on screen. **Stop
  inference** in the *Server online* popover stops everything. Deleting a running session
  from History stops it first.
- A reply is spoken aloud only for the session you are looking at.
- Each session keeps its own half-typed message, so switching away and back doesn't lose it.
- Reloading the window keeps running tasks and their progress, and a crashed window
  reloads once to show them again. On Windows and Linux, closing the window normally
  quits the app. To keep chats and Pitchers running, turn on **Preferences → Advanced →
  Keep running in the tray**. This is off by default and does not enable Phone access.
  Use **Open Lemonade Stand** in the tray to reopen the window, or **Quit** to stop the app.
  Keep the window open if your desktop does not provide a system tray.
- In **Preferences → Advanced**, turn on **Launch at login** to start Pitcher schedules
  at sign-in. The app opens normally unless **Keep running in the tray** is on and the
  tray is available. On Linux, this uses your desktop's autostart folder; if you move
  the AppImage, turn the setting off and back on from the new location.
- **Global quick ask** is off by default. When enabled, press **Ctrl+Shift+Space**
  (**Cmd+Shift+Space** on macOS) to show the running app and focus a new chat. If the
  key is already taken, free it in the other app or system settings first. On Wayland,
  this requires a desktop with a Global Shortcuts portal and a desktop entry that
  matches the app. Approve the request or edit the assignment in your desktop's
  shortcut settings if prompted.

> **One model, one turn at a time.** Lemonade runs your model with a single slot by
> default, so sessions take turns at the model: while one is generating, another waits
> for its next reply (time spent in tools, such as browsing or reading files, overlaps
> freely). Each session is a little slower while the others are busy. Tools that are
> single instances, such as the Playwright browser, are shared by every session, so avoid
> driving the same browser from two sessions at once.

---

## Phone access

Open the hamburger menu → **Phone access**. It is off by default. Turn it on, then
choose **Add a phone**. The computer and phone must be on the same private network;
guest Wi-Fi and some phone VPNs block them from seeing each other.

The same steps, for iPhone and Android, are in the app under **Phone access → How to set
up your phone**.

1. Scan **1. Trust this computer** and install the certificate. Before going further,
   compare the SHA-256 fingerprint in the phone's **certificate details** with the one on
   the computer, and remove the certificate if they differ. The setup page travels over
   plain HTTP, so only the certificate details can be trusted for this.
   - **iPhone:** install the profile, then check the fingerprint under Settings → General →
     VPN & Device Management → the profile → More Details. Then enable full trust in
     Settings → General → About → Certificate Trust Settings.
   - **Android:** download the certificate, then Settings → Security & privacy → More
     security settings → Encryption & credentials → Install a certificate → CA
     certificate. Check the fingerprint under Trusted credentials → User in the same
     place. Names vary by phone; searching Settings for "CA certificate" also finds it.
     Android may warn that the network can be monitored; this certificate is limited to
     this computer and private LAN addresses.
2. Scan **2. Pair**. The phone and computer show the same number; press **Allow this
   phone** on the computer. The links use the computer's IP address, so if that address
   changes, pair the phone again (reserving the address in your router prevents this). If
   a page will not load, allow TCP ports 8443 and 18443 through the computer's firewall.
3. Add the page to the phone's Home Screen. On iPhone, do this after pairing so the
   sign-in cookie is copied into the installed web app.

The phone app opens on a new chat; the round **+** button in the bottom bar starts another
from anywhere. It uses the desktop's colours and icons, and follows the phone's light or
dark setting unless you choose one under **Settings → Theme**.

The phone can open and create chats, send and steer messages, approve ordinary tool
calls (including **Always in this chat**), answer questions, and see plans and status.
It can also attach photos, dictate, compact, rename, undo a file change, and list/run/stop
Pitchers.

Tap the model name above the message box (or **Status → Model**) to see downloaded models,
switch to one or unload it. It asks first, because the computer uses the same model. Changes
wait while a chat or Pitcher is running, and messages can't be sent until a load finishes.
The same screen downloads models to the computer on Lemonade (sizes shown first), with
progress, pause, resume and cancel; downloads carry on if you close the phone app.

Whole-server grants, secret-file approvals, **Allow all**, Pantry changes, deleting models
and deleting chats stay on the computer. A phone can deny a computer-only request so it
does not leave the agent waiting.

Phone access keeps the computer awake by default. Closing the window hides it in the
tray while access is on, even if **Keep running in the tray** is off. Use **Quit
Lemonade Stand** in the app menu (or **Quit** in the tray) to stop the app.

If the phone cannot reach the computer (another network, computer asleep, app closed), the
app turns **read only** until it reconnects, which it does on its own. You can still read
and copy what is already on the phone and type a draft; sending, approvals, new chats and
Pitchers are greyed out. A silent drop is noticed within about 40 seconds.

On a different network (or when the app cannot tell it is the same router after a
restart), access waits until you press **Use the current network**.

Alerts are from the web app itself: banners, optional sound/vibration, and best-effort
browser notifications while the page is hidden. Nothing goes through Apple or Google.
A locked phone or closed web app cannot receive alerts; **Keep screen on** helps if you
leave the phone beside you. On iPhone, the installed app needs iOS 18.4+ for that switch.

---

## Recipes

A **recipe** is a saved, step-by-step procedure the agent follows to finish a
repeatable task faster, such as "triage a bug report" or "write the weekly
status update". It is a markdown document in the same format as a Claude
`SKILL.md`: a `name` and a `description` in a `---` header, then your
instructions.

```markdown
---
name: Triage a bug report
description: Use when the user shares a bug report and wants it triaged.
---

1. Restate the problem in one sentence.
2. List the steps to reproduce; ask for any that are missing.
3. Suggest a severity (low, medium, high) with one line of reasoning.
```

Open **Recipes** in the top bar to manage them:

- **New recipe** to write one by hand. The editor also has **Paste a SKILL.md**,
  which splits pasted text into the name, description and instructions.
- **Import…** to load one or more `.md` files. A file without a header still
  works: its first heading becomes the name and its first paragraph the description.
- **Export** (download icon) saves a recipe as a `SKILL.md`-style file, the **pause/play**
  button turns it off or on without deleting it, and the trash icon deletes it.

How the agent uses them. A recipe is **never used unless you name it**; the agent
does not see your recipe library and won't pick one on its own:

- **When you choose.** Click the book button next to the message box and tick
  the recipes for your next message, or type **/** in the message box to open the
  same list, keep typing to filter it, then press **Enter** (or click) to attach
  one. Both do the same thing: the recipe's instructions are sent with that
  message and stay in that conversation.
- **In scheduled tasks.** A Pitcher can include recipes, and each run follows them.

Tips: keep recipes short and specific (the editor shows an approximate token
count and warns when one is heavy, and rejects anything over 32,000
characters); a recipe guides the agent but doesn't grant it anything, so tool
approvals still apply. Recipes are stored on your computer in the `recipes`
folder next to your settings, one folder per recipe.

---

## Pitchers
(scheduled tasks) run prompts fresh on a timer, at launch, or when files arrive.
  - **On-open trigger**: runs once each app launch
  - **Daily trigger**: runs at a local HH:MM each day (with automatic catch-up on launch if the time was missed while the app was closed)
  - **Weekly trigger**: runs at a local HH:MM on the weekdays you pick (e.g. Mondays, or Mon-Fri), with the same catch-up on launch
  - **Monthly trigger**: runs at a local HH:MM on a chosen day of the month (a day past the end of a short month runs on its last day), with the same catch-up on launch
  - **Interval trigger**: repeats every 15 minutes to 24 hours while the app is open (no catch-up for runs missed while it was closed)
  - **Folder trigger**: choose a folder in the Pitcher editor. Only newly arrived regular files at its top level trigger a run after they settle; existing files, edits, hidden files, and common partial downloads do not. The run receives the paths. Use a separate input and output folder: arrivals during an active pour are ignored to prevent feedback loops. A folder trigger does not grant file access.
  - **Per-task tool allow-list**: only checked MCP tools run automatically. Other calls are denied by default. Opt into **Wait for one-time approval** to review them in the desktop **Needs you** inbox alongside waiting chats. Approve once, deny, or stop the pour; secret-path calls still require an interactive chat. A pending request ends when the app quits or the pour's one-hour deadline expires.
  - **Run history and retry**: open a Pitcher's clock button to view saved outcomes, durations and tool-call counts. Open the transcript to see the result. Retry a failed or stopped run with the current Pitcher configuration and its original arrival paths; this starts a new run and does not undo earlier changes. Automatic retry is limited to one retry before any tool ran or user approval was requested.
  - **Dual output**: serve poured results to the **Napkin** panel (rich artifacts) or save as a **conversation** in history
  - **Desktop notifications** when results are ready and the window isn't focused
  - **Managed from the Pitchers panel**: create, edit, enable/disable, manually **Pour now**, and see watcher and run errors
  - **Create from chat**: just ask the agent to schedule, automate, or repeat a task (e.g. "every morning at 8, fetch example.com and summarize the headlines"). It drafts a Pitcher, pre-selects the tools it needs, and opens a pre-filled editor for you to review the trigger and tools and save. Nothing is scheduled until you confirm, and you can add or remove any pre-selected tool first
  - **Recipes**: tick any saved [recipe](#recipes) in the Pitcher editor and its instructions are included in every run
  - **Graceful serialization**: pours never collide with interactive chat turns; they queue and run when the user isn't typing

## Quick test checklist

| Tool | One‑line test prompt | Needs a path? |
|------|----------------------|---------------|
| Lemonade Gateway | "List the models my server has." | No (needs `/mcp` URL) |
| Filesystem | "List the files in my allowed folder." | Folder |
| Web Fetch | "Fetch example.com and summarize it." | No |
| Git | "What's the git status of my repo?" | Repo folder |
| Memory | "Remember my recipe uses 4 lemons." | No |
| Time | "What time is it in Tokyo?" | No |
| SQLite | "List the tables in my database." | `.db` file |
| Word & Excel | "Make `budget.xlsx` with Rent 1200, Lemons 300 and a total." | Folder |
| Playwright Browser | "Open example.com and tell me what it says." | No (needs Chrome, Edge, or Playwright Chromium) |

---

## Troubleshooting

- **"Server offline" in the status bar.** Lemonade Stand needs a
  [model server](#model-servers) to talk to. Click **Server offline** to check the
  address, server type and API key. If you don't have a server yet, use
  **Download Lemonade Server** there, install and start it, and the status turns
  online by itself.
- **"… is a public address."** Apart from Lemonade, only servers on this computer
  or your private network are used. See [Model servers](#model-servers).
- **History shows “Backup copy” or “Unreadable conversation”.** If the main
  file can't be read, History opens the previous saved copy when available.
  If neither copy can be opened, the entry stays listed and shows the filename
  so you can locate it. A failed save offers **Retry save** in the conversation.
- **A Pantry server disconnected.** Its tools are removed until it reconnects.
  The app tries again automatically. If a tool lost its connection while making
  a change, check whether the change happened before retrying it.
- **The agent stopped before it finished.** The line under its last message says why
  (see [When the agent stops early](#when-the-agent-stops-early)); **Continue** picks up
  where it left off.
- **It forgot a rule in a long conversation.** When old messages are summarized, your
  rules are carried into the summary and the latest request is kept word for word. For a
  rule that must always hold, put it in a [recipe](#recipes) and attach it: attached
  recipes are kept verbatim however long the conversation gets.
- **"The system prompt and tool definitions take about N% of the context window."** The
  tools the agent can use are described to the model on every request, and with a small
  context window they leave little room for the conversation, so long tasks fold or stop
  early. Raise the context size (see [Model servers](#model-servers)), or turn off tool servers you don't
  need in the Pantry. The agent shows this once when more than 40% of the window is taken.
- **"I don't have that tool."** The server isn't enabled, or the app wasn't
  restarted after enabling it. Check `config/servers.json` and restart.
- **A tool never runs.** You may have denied its approval card. Try again and
  choose *Allow once*.
- **`npx` / `uvx` errors.** Node's `npx` ships with Node.js; `uvx` comes from
  [uv](https://github.com/astral-sh/uv). Make sure the relevant one is installed
  and on your PATH, then restart the app.
- **Nothing happens / server won't start.** The first run of an `npx`/`uvx`
  server downloads it, which can take a moment. Check the app's logs for errors
  (see *Viewing logs* below).
- **An Omni model says it isn't downloaded (or is missing components).** An
  Omni model is a bundle of several models, and every one of them has to be on
  the Lemonade server before it can chat. Open **Models** and download it; the
  status bar shows the progress, and you can try again when it finishes.
- **"This request needs about N tokens but the model is running with only a
  4,096-token context."** The server loaded the model with a small context
  window. Raise it from the context button in the status bar (Lemonade) or on the
  server (see [Model servers](#model-servers)), or start a new session.
- **Stuck server after stopping.** The server is still generating even though the
  task was stopped. Click **Server online** in the status
  bar: Lemonade shows whether it is generating, and **Stop inference** aborts
  every request the app has open. If the server still reports busy, another
  client is driving it; unload the model from **Models** (the **Unload** button
  works on the active model too, and it reloads on the next request).
- **Find loaded models.** Open **Models** in the status bar; models in server
  memory appear at the top, subject to the search and filter controls. The
  **Downloaded** tab lists only the models on disk. Downloads in progress always
  come first, on either tab.
- **Confirm what's loaded.** Ask the agent *"What tools do you have?"* at any
  time.

### Viewing logs

Click the hamburger button (☰) next to **Lemonade Stand** in the top bar:

- **Lemonade Server logs** is the Lemonade server's own live log: model loads,
  downloads, and any error it hit while answering. It is shown with Lemonade only.
- **Lemonade Stand logs** is what this app has been doing: tool connections,
  agent errors, and the window's console.

In either one you can search, filter by level, pause scrolling with **Follow**,
and **Copy** the lines shown to paste into a bug report.

### Turning model thinking on or off

Many local models (for example Qwen3) reason in a hidden "thinking" phase before they
answer. The **Thinking** button in the bottom toolbar (between the context usage badge
and the monitor) turns that on or off for the next reply, and the choice is remembered
between launches. It is highlighted while thinking is on.

- **Off** is faster and uses fewer tokens, and works well for simple, tool-driven
  tasks such as opening a page and extracting data.
- **On** (the default) is better for harder questions, planning and judgment calls.

It only affects models that support switching thinking off; others ignore it.

### Watching resource usage and inference speed

Monitoring is available with Lemonade only.

The **Monitoring pill** at the left of the status bar always shows the model's
state at a glance: a dot that pulses green while it's working (grey when idle),
the live speed in tokens per second with a small graph, and CPU. Click it, or
pick **Monitoring** in the hamburger menu (☰), to see what the Lemonade server is
doing right now, without relying on fan noise or the log stream:

- **Inference** shows whether the model is generating (and how many requests),
  the live generation speed in tokens per second, the last request's speed and
  time to first token, and totals. A graph of the live speed covers the last
  three minutes.
- **System** graphs CPU, memory, GPU, GPU memory and NPU usage. A card says
  *n/a* when the server or your hardware doesn't report that number.
- **Recent requests** lists each request that finishes, with its speed, time to
  first token and token counts.

The server's own timings are used whenever it logs them, so for most Omni
requests the speed and token counts are exact. Figures marked **~** are the
fallback: estimates made by Lemonade Stand from the text the model streams back
(roughly four characters per token, ignoring the audio and images Omni sends
inline), with the speed worked out over the whole request, including any time
spent running tools. Treat those as a guide, not a benchmark. Note that **Last
prompt** counts the prompt tokens the model actually had to process, so it can
be small when most of the prompt was already cached.

**Keep the chat in view:** the Monitoring window covers the app, so move it into
its own window. Either click the pop-out button (the arrow in its top-right
corner), or drag its title bar toward the edge of the app: once it hangs well
over the edge, a banner says "Release to open Monitoring in its own window", and
letting go opens it as a separate window where you dropped it. (A window can't
draw outside itself, so the drag works by passing the edge rather than leaving
the screen.) Place that window beside, or outside, the main one
and you can chat and watch the graphs at the same time. It follows the app's
light/dark theme, keeps the graphs you already had, and closes with the app.
Clicking **Monitoring** again brings it forward.

While a request is running, the generation-speed graph is shaded, so you can see
work in progress even when no speed is available yet. An Omni model sends its
whole reply at once, so there is no speed to show while it works: the **Live
speed** reading appears for a few seconds when each model call finishes, and the
call's speed stays under **Last request**.

It updates once a second while the app window is visible. Server figures need a Lemonade server
that provides the `/stats` and `/system-stats` endpoints; on an older one, those
cards show *n/a* (the app's own estimates still work).

