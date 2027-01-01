# Testing Lemonade Stand

From the repository root, use Node.js 22.12 or newer and run `npm ci`.
The [Vitest](https://vitest.dev) suite is in [`test/`](../test/).

```text
npm test           # run the default suite once
npm run test:watch # rerun affected tests while editing
```

The default suite doesn't need a running model server or GPU. It includes
unit tests and integration tests with local stand-ins and bundled MCP servers.
Some suites need additional dependencies, as described below.

## Word and Excel tools

Run `npm run predev` to check Electron and fetch the pinned OfficeCLI engine.
The engine-backed tests are skipped locally if the engine is missing. To
download it explicitly and see any failure, run `npm run fetch-officecli`.
To run just the Documents tests:

```text
npx vitest run test/documents- test/mcp-documents
```

On Windows, if engine-backed tests fail with `spawn UNKNOWN`, try
`.\resources\bin\officecli\officecli.exe --version` in PowerShell. If Windows
Application Control reports a block, ask your administrator to approve the
pinned executable.

To exercise the document tools with real `.docx` and `.xlsx` files, set
`OFFICE_SAMPLES` to a directory of sample files you can use for testing, then run:

```text
npx vitest run test/documents-samples --disableConsoleIntercept
```

## Optional uvx-based server tests

Install [`uv`](https://docs.astral.sh/uv/getting-started/installation/) and make
sure `uvx` and `git` are on your `PATH`. The time, SQLite, Git and Fetch tests
are skipped unless you opt in. The first run downloads server packages, and
the Fetch test also needs access to `https://example.com`.

```text
npm run test:optional
```

## Real local-model evaluation (opt-in)

Start Lemonade locally and download the model you want to test. Set
`LEMONADE_EVAL_BASE_URL` to a loopback endpoint such as
`http://127.0.0.1:13305/api/v1` and `LEMONADE_EVAL_MODEL` to the model ID.

```text
npm run test:eval           # discover, load and call a tool, then report its result
npm run test:eval:documents # create, edit and answer questions about Office files
```

For the Documents evaluation, set `LEMONADE_EVAL_TASKS` to a comma-separated
list of task IDs (for example `3,17`) to run only those tasks. Set
`LEMONADE_EVAL_CONTEXT` to override the context size.

## Phone browser tests

Run `npm run build:phone`, then set `RUN_PHONE_E2E=1` and `CHROME_BIN` to the
path of a Chrome or Chromium executable. Run:

```text
npx vitest run test/phone-ui.e2e.test.ts
```

## How tests run in CI

[CI](../.github/workflows/ci.yml) runs on pushes to `main` and pull requests
targeting it, and the Release workflow reuses it for the tagged commit.

- The audit job fails on any high or critical npm advisory (`npm run audit`).
- The core job type-checks the app and runs `npm test` on Linux, with OfficeCLI
  installed. This covers Ollama and llama.cpp through local HTTP stand-ins, not
  the real servers; for a live smoke test see the
  [Ollama walkthrough](USER_GUIDE.md#first-run-walkthrough-ollama).
- The Documents tests also run on Windows (x64 and Arm) and macOS.
- Pull requests also build the Windows Arm installer (preview) and keep it as a
  downloadable artifact.
- The optional `uvx` suite runs in a non-blocking job.

Real-model evaluations, local sample files and phone browser tests are opt-in
locally.
