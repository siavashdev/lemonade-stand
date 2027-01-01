# Releasing Lemonade Stand

This guide covers how versions work in the app and the exact flow for cutting a
release. Releases use [Semantic Versioning](https://semver.org): `MAJOR.MINOR.PATCH`.

## How the version shows up in the app

Hover the **Lemonade Stand** brand text in the top bar to see the version:

- **`dev`**: a local development run (`npm run dev`) or an unpackaged preview.
  The app detects this via Electron's `app.isPackaged` and never claims a
  version it wasn't released as.
- **`vX.Y.Z`**: an installed/packaged build. The value comes from the `version`
  field in [`package.json`](../package.json), which is baked into the installer
  by `electron-builder`.

The version is resolved in the main process (`app:version` IPC in
[`src/main/index.ts`](../src/main/index.ts)) and displayed as the brand tooltip
in [`src/renderer/App.tsx`](../src/renderer/App.tsx).

## The What's new pop-up

[`releases/whats-new.html`](../releases/whats-new.html) is the one-page pop-up the
app shows the first time someone runs a build with new features, on new installs
and upgrades alike. It can be reopened from **Preferences → Data & updates**.

- It shows only the latest features, without version numbers. Earlier ones stay
  on the GitHub releases page, which the pop-up links to.
- Curate it for every `X.Y.0` release: pick the highlights from the release notes
  and show them graphically. The [release gate](#the-release-gate) fails if it has
  no visible change since the previous release.
- A patch doesn't need to touch it. Any visible edit shows the pop-up to everyone
  once more, so only edit it in a patch when that is worth it.
- It is bundled into the app at build time. Keep it self-contained (inline
  `<style>` and SVG; no scripts, links or remote files) and use the app's theme
  variables so it follows light and dark.
- Copy product visuals (markup and CSS) from [`docs/index.html`](index.html)
  instead of redrawing them. Its `--accent` is `--accent-ink` in the app, and its
  `--spark` is `--accent`.
- Preview it by opening the file in a browser, or in the app from
  **Preferences → Data & updates**.

## The release gate

Release notes live in **one file per `MAJOR.MINOR` line**: `releases/vX.Y.md`. A
patch release (`X.Y.Z`, `Z > 0`) has no file of its own: its notes are a
`## vX.Y.Z` section added at the bottom of that line's file, and its installers
are attached to the line's existing GitHub Release. The gate
([`scripts/check-release.mjs`](../scripts/check-release.mjs)) enforces:

1. `package.json` `version` is a valid semantic version.
2. If a tag is supplied, it equals `vX.Y.Z`, so the tag and the package version
   can never drift apart.
3. **Minor/major releases (`Z = 0`):** `releases/vX.Y.md` exists and is non-empty,
   and [`releases/whats-new.html`](../releases/whats-new.html) has visible changes
   since the previous release tag (comments and whitespace don't count).
4. **Patch releases (`Z > 0`):** nothing else. The `package.json` check is the
   gate. (It prints a warning if `releases/vX.Y.md` has no `## vX.Y.Z` section.)
   In CI the gate also requires the `vX.Y.0` GitHub Release to exist, since the
   patch is attached to it.

The gate runs both locally (`npm run check-release`) and as the first CI job, so
a minor release is impossible without its notes file and a fresh What's new page.
It compares the page with the previous tag, so fetch tags first
(`git fetch --tags`).

Tags made before this layout have one notes file per version
(`releases/vX.Y.Z.md`); the gate still accepts those so an old tag can be re-run.

## Starting work on a new sprint
Create a new release branch if not exists
```powershell
git checkout -b release/0.2
git push --set-upstream origin release/0.2
```

work on the release branch like below example:
```powershell
git add package.json
git commit -m "add: updated package file"
git push 
```

## Cutting a release
When ready to create a cut follow below:

### 1. Bump the version

Update `version` in `package.json` to the new semantic version (e.g. `0.2.0`).
You can do it by hand or with npm (which also creates a matching git tag,
remove `--git-tag-version` if you'd rather tag manually):

```powershell
npm version 0.2.0 --no-git-tag-version
```

Other examples:
- npm version patch --no-git-tag-version
- npm version minor --no-git-tag-version   

### 2. Write the release notes

**Minor/major release (`X.Y.0`):** copy the template. The filename **must** be
`v<major>.<minor>.md`:

```powershell
Copy-Item releases/TEMPLATE.md releases/v0.2.md
# edit releases/v0.2.md, this text becomes the GitHub Release body
```

Then update [`releases/whats-new.html`](../releases/whats-new.html) with this
release's highlights (see [The What's new pop-up](#the-whats-new-pop-up)).

**Patch release (`X.Y.Z`):** don't create a file. Append a `## vX.Y.Z` section
(see the end of `releases/TEMPLATE.md`) at the bottom of `releases/vX.Y.md`.
Patch notes stay in that file, so the release page for the line always shows
every patch.

#### Review the suggested Ollama models (`X.Y.0` only)

The Models panel suggests the models in
[`ollama-starters.json`](../src/shared/ollama-starters.json), and they age. Run:

```powershell
npm run check-models       # existence and last update on ollama.com; warns only
```

Then look for newer tool-calling models in the
[Ollama library](https://ollama.com/search?c=tools&o=newest). `REVIEW` (not
updated for a year or more) is a prompt to look, not a reason to remove. Before
adding a model, pull it and have it make a real tool call in the app; say so if
your hardware can't run it. When the list changes, update the model list in the
[User Guide](USER_GUIDE.md) too. This never blocks a release.

### 3. Validate locally (the gate)

Review all changes since the previous release, including new features and their
tests, against [CI](../.github/workflows/ci.yml), `package.json`,
`vitest.config.ts`, and [the testing guide](TESTING.md). Check discovery, setup,
platform coverage and opt-in flags; add suitable missing tests or CI setup before
releasing. Explicitly report tests that cannot run in CI and how the features
were validated. If a coverage gap cannot be resolved, stop and ask.

Start with `npm ci` so everything runs on exactly what the lockfile pins (close
the dev server and app first). It reports vulnerabilities but still succeeds;
`npm run audit` is the gate. Don't release with a high or critical advisory. CI
runs the same scan on every pull request into `main`.

```powershell
npm ci                     # clean install from the lockfile
npm run check-release      # version valid; minor releases also need their notes file
npm run typecheck
npm run audit              # fails on any high/critical dependency vulnerability
npm test
```

Optionally build the installer for your OS to smoke-test packaging:

```powershell
npm run package:win        # or package:mac / package:linux
# artifacts land in dist/
```

### 4. Commit, tag, and push

```powershell
git add package.json package-lock.json releases/v0.2.md releases/whats-new.html
git commit -m "add: Release v0.2.0"
git push 
```

Create a PR into main and merge.

Pull the changes from main and tag to cut a release:
```powershell
git checkout main
git pull
git tag v0.2.0
git push origin v0.2.0
```

If you needed to update a tag, you have to delete it first with git tag -d <tag_name> and git push origin --delete <tag_name> for example

### 5. The pipeline takes over

Pushing the `v*` tag triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml):

1. **gate**: runs `check-release.mjs "<tag>"` and a type-check. For a patch it
   also confirms the `vX.Y.0` GitHub Release exists. It checks out the full
   history, so the What's new page can be compared with the previous tag.
2. **CI**: runs the same CI workflow against the exact tagged commit. The
   dependency scan, core tests and the Windows/macOS Documents jobs must pass; optional uvx tests
   remain non-blocking. Model evaluations, real-file samples and phone E2E
   tests are opt-in, not part of this gate.
3. **audit**: scans npm dependencies with `npm audit` and fails on any
   high/critical advisory.
4. **build**: packages installers on Windows (x64 and ARM64), macOS and Linux in
   parallel, then copies each installer to a stable, architecture-specific
   download filename. Windows ARM64 is a preview.
5. **release**: for `X.Y.0`, creates the GitHub Release; for a patch, updates the
   line's existing `vX.Y.0` release. Either way the body is `releases/vX.Y.md`,
   the title is the tag being built (so it reads `v0.14.1` after that patch),
   and every installer is attached. Same-named files (the stable download
   names) are replaced, so the README links serve the newest patch. The release
   page keeps the installers of earlier patches next to them.

**Gate**, **audit**, and **CI** must pass before any build or release. If one
fails, fix the issue and release the corrected commit. CI runs again on manual
workflow dispatch as well as tag pushes; it is not dependent on branch
protection or a previous PR check.

In an exceptional case a repository administrator can manually dispatch the
Release workflow for an existing tag with `override_ci` enabled:
`gh workflow run release.yml --ref main -f tag=vX.Y.Z -f override_ci=true`.
The workflow checks that both the original actor and the actor triggering a
rerun have admin access; an API error or lack of access fails closed. CI still
runs, but its failure no longer blocks that run. The release gate and audit
cannot be overridden this way. Document the reason and results in the release
record.

Tag-push workflows use the workflow files in the tagged commit. A hotfix based
on an older release must include the current release and CI workflow changes
before it is tagged. These checks do not prevent someone with sufficient
repository access from publishing a release directly through the GitHub UI or
API.

> A vulnerability found here means a dependency needs updating. Run
> `npm audit fix` (or bump the offending package), commit, and retag.

> The release's git tag and URL stay `vX.Y.0`. Only its title changes. The
> README "Latest Release" badge reads the version from `package.json` on `main`,
> so it shows the newest patch as soon as the release branch is merged.
> That also means the badge can run ahead of the releases page: if the version
> is merged but the tag was never pushed, no pipeline runs and the page keeps
> the old title and downloads. Push the missing tag on `main`'s tip
> (`git tag vX.Y.Z origin/main && git push origin vX.Y.Z`) after checking that
> `package.json` there says `X.Y.Z`. The Release Manager agent checks for this
> on every run.

### README download links

Each successful platform build uploads both its original versioned installer and
a copy with a stable name:

| Build | Stable filename |
| --- | --- |
| Windows x64 | `Lemonade-Stand-Windows-x64.exe` |
| Windows ARM64 (preview) | `Lemonade-Stand-Windows-arm64.exe` |
| macOS Apple Silicon | `Lemonade-Stand-macOS-arm64.dmg` |
| Linux x64 | `Lemonade-Stand-Linux-x64.AppImage` |

The names use the build runner's actual CPU architecture (`process.arch`).
The [README](../README.md) buttons use GitHub's
`releases/latest/download/<stable-filename>` URLs, so they follow new releases
without editing the README or relying on an external redirect service. Keep
the buttons and supported-platform table in sync if the build architectures
change.

Stable links are available starting with
[v0.13.0](https://github.com/siavashdev/lemonade-stand/releases/tag/v0.13.0).
That release was backfilled with checksum-verified copies of its existing
installers, without rebuilding or changing the tag. Future releases create
the stable copies automatically through the workflow.

If a platform build fails, its installer and stable copy are absent from that
release. The README also links to the latest release page so users can see
which downloads are available.

The README badges show the latest non-prerelease version, the latest Release
workflow run's status, and the total download count for all release assets.
Shields.io obtains the download total from GitHub's per-asset `download_count`
values; this is not a unique-user count, and includes blockmaps and both
versioned and stable installer assets.

## Patch releases and hotfixes

A patch (`X.Y.Z`, `Z > 0`) is cut like any release (bump `package.json`, add a
`## vX.Y.Z` section to `releases/vX.Y.md`, run the gate, PR into `main`, tag
the merge commit), with two differences: it needs no new notes file, and the
pipeline attaches its installers to the existing `vX.Y.0` release.

If the fix can go out with the next release, continue the usual flow. If
`release/X.Y` already holds unreleased work and a patch is needed for the
previous release, use a hotfix branch:

```powershell
git checkout release/0.2
git checkout -b hotfix/0.2.1 v0.2.0     # <-- off the TAG, not main
```

The hotfix branch carries the version bump and the `## v0.2.1` section in
`releases/v0.2.md`. PR into release/0.2
```powershell
git checkout release/0.2
git tag v0.2.1
git push origin v0.2.1
```

Finally cherry pick hotfix commits to main

## Releasing with Copilot

The steps above are also packaged for GitHub Copilot, so a release can be cut with one request:

- **Agent** [`Release Manager`](../.github/agents/release-manager.agent.md): select it in the agent picker and ask, for example, `Release 0.13.0`, `Release the current branch`, or `Prepare release 0.13.0 but don't push`. It bumps the version, writes `releases/v0.13.md` (for a patch such as `0.13.1`, it appends a `## v0.13.1` section to that file instead), drafts the What's new page for a `X.Y.0` release, runs the gate, merges the release branch into `main`, then tags and pushes `v0.13.0` to start the pipeline. It asks for one go-ahead before pushing, and it stops once the pipeline has started instead of waiting for it.
- **Skill** [`create-release`](../.github/skills/create-release/SKILL.md): the same procedure as a checklist any Copilot agent can follow. Use `/create-release` in chat, or just ask for a release.

The skill is derived from this guide. If you change the release process here, update the skill to match.

## Local packaging (no release)

To build installers without tagging:

```powershell
npm run package            # current OS, output in dist/
```

## Quick reference

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run the app locally (version shows `dev`). |
| `npm run check-release` | Validate the release gate for the current `package.json` version. |
| `npm run audit` | Fail on any high/critical npm dependency vulnerability. |
| `npm run check-models` | Report on the suggested Ollama models (warns only). |
| `npm run package` | Build installers for the current OS into `dist/`. |
| `npm run package:win\|mac\|linux` | Build installers for a specific OS. |
| `git tag vX.Y.Z && git push --tags` | Trigger the release pipeline. |
