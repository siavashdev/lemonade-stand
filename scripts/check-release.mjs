// Release gate. Fails (non-zero exit) unless the repo is in a releasable state.
//
// Notes live in one file per MAJOR.MINOR line, releases/vX.Y.md. Patch releases
// add a "## vX.Y.Z" section to that file instead of a file of their own, and are
// attached to the line's existing GitHub Release (the one made for vX.Y.0).
//
//   1. package.json has a valid semantic version.
//   2. When a tag is supplied (CI passes the pushed tag, or you can pass one as
//      the first CLI arg / RELEASE_TAG env var), it equals `v<version>` so the
//      tag and the package version can never drift apart.
//   3. A minor/major release (patch == 0) needs releases/vX.Y.md, non-empty, and a
//      releases/whats-new.html (the in-app What's new pop-up) with visible changes
//      since the previous release tag, so CI checkouts need the tags.
//      A patch release (patch > 0) needs nothing else.
//
// Releases made before this layout have one file per version
// (releases/vX.Y.Z.md). They are still accepted so an old tag can be re-run.
//
// Run locally before tagging:   npm run check-release
// Or validate a specific tag:   node scripts/check-release.mjs v0.14.1
//
// In GitHub Actions it also writes these step outputs (via GITHUB_OUTPUT):
//   kind          minor | patch | legacy
//   notes         the notes file used as the GitHub Release body
//   release_tag   the tag whose GitHub Release the installers belong to
//
// The GitHub Actions release workflow runs this first.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Strict semver (major.minor.patch, optional -prerelease and +build).
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-.]+)?(?:\+[0-9A-Za-z-.]+)?$/

function fail(message) {
  console.error(`\u2717 Release gate failed: ${message}`)
  process.exit(1)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version

const match = SEMVER.exec(version)
if (!match) {
  fail(`package.json version "${version}" is not a valid semantic version.`)
}
const [major, minor, patch] = match.slice(1, 4).map(Number)

// The tag being released, if any: first CLI arg wins, else RELEASE_TAG env var.
const tag = (process.argv[2] ?? process.env.RELEASE_TAG ?? '').trim()
if (tag) {
  const expected = `v${version}`
  if (tag !== expected) {
    fail(
      `tag "${tag}" does not match package.json version (expected "${expected}"). ` +
        `Bump package.json to ${tag.replace(/^v/, '')} or retag.`
    )
  }
}

const line = `v${major}.${minor}`
const lineNotes = `releases/${line}.md`
const legacyNotes = `releases/v${version}.md`
const whatsNew = 'releases/whats-new.html'

function readNotes(relPath) {
  try {
    return readFileSync(join(root, relPath), 'utf8')
  } catch {
    return null
  }
}

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

// The same comparison as whatsNewKey in src/renderer/whats-new.ts: comments and
// whitespace don't count.
const visible = (html) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim()

function checkWhatsNew() {
  const page = visible(readNotes(whatsNew) ?? '')
  if (!page) fail(`missing ${whatsNew}, the What's new pop-up. Fill it with this release's highlights.`)

  const order = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const previous = (git('tag', '--list', 'v*') ?? '')
    .split('\n')
    .map((name) => ({ name: name.trim(), parts: /^v(\d+)\.(\d+)\.(\d+)$/.exec(name.trim())?.slice(1).map(Number) }))
    .filter(({ parts }) => parts && order(parts, [major, minor, patch]) < 0)
    .sort((a, b) => order(b.parts, a.parts))[0]
  if (!previous) {
    console.warn(`! no earlier release tag found, so changes to ${whatsNew} were not checked (git fetch --tags).`)
    return
  }
  // Releases from before the pop-up have no page to compare with.
  const before = git('show', `${previous.name}:${whatsNew}`)
  if (before !== null && visible(before) === page) {
    fail(`${whatsNew} has not changed since ${previous.name}. Update it with this release's highlights.`)
  }
}

let kind
let notes
let releaseTag = `v${version}`

if (patch === 0) {
  kind = 'minor'
  notes = lineNotes
  const text = readNotes(lineNotes)
  if (text === null) {
    fail(
      `missing release notes. Create ${lineNotes} describing this release ` +
        `before tagging (see releases/TEMPLATE.md).`
    )
  }
  if (text.trim().length === 0) fail(`release notes ${lineNotes} is empty.`)
  checkWhatsNew()
} else if (existsSync(join(root, lineNotes))) {
  kind = 'patch'
  notes = lineNotes
  releaseTag = `${line}.0`
  // Not enforced: the patch gate is the version check above. A missing section
  // only deserves a nudge so the notes don't silently skip a release.
  if (!readNotes(lineNotes).includes(`## v${version}`)) {
    console.warn(`! ${lineNotes} has no "## v${version}" section; add one so the notes cover this patch.`)
  }
} else {
  // Pre-consolidation patch (for example v0.10.1): its own notes file and release.
  kind = 'legacy'
  notes = legacyNotes
  const text = readNotes(legacyNotes)
  if (text === null || text.trim().length === 0) {
    fail(`missing release notes. Create ${lineNotes}, or ${legacyNotes} for an old tag.`)
  }
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `kind=${kind}\nnotes=${notes}\nrelease_tag=${releaseTag}\n`
  )
}

console.log(
  kind === 'patch'
    ? `\u2713 Release gate passed for v${version} (patch of ${line}; attaches to ${releaseTag}).`
    : `\u2713 Release gate passed for v${version} (${notes}).`
)
