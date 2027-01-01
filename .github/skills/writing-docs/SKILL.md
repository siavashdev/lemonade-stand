---
name: writing-docs
description: Rules for writing Lemonade Stand documentation. Use BEFORE adding or changing any text in README.md, docs/ or releases/, including when documenting a new feature, a bug fix, a new test, a setting, a supported platform or server, or CI changes as part of a larger coding task. Also use before saving test notes, checklists, proposals or mockups anywhere in the repository.
---

# Writing documentation

Everything tracked by git is public. Before writing, ask: **who reads this, and will it still be true in three releases?** If nobody outside this task needs it, don't add it. Put it in your reply to the user instead.

## Where it goes

| What you have | Where it goes |
| --- | --- |
| A feature or setting people use in the app | `docs/USER_GUIDE.md` |
| A user-facing problem and its fix | Troubleshooting in `docs/USER_GUIDE.md` |
| Installing or running a Lemonade server (Docker, GPU, storage) | `docs/LEMONADE_SERVER.md` |
| Source setup, architecture, internal behaviour, contributor troubleshooting | `docs/DEVELOPER_GUIDE.md` |
| How to run automated tests, their prerequisites, what CI covers | `docs/TESTING.md` |
| Release steps and release checks | `docs/RELEASING.md` |
| What changed in a version | `releases/vX.Y.md` (see the create-release skill) |
| Hand-testing notes, QA checklists, proposals, mockups, investigation logs, anything for the maintainers only | `temp/` (gitignored), never a tracked file |

## README.md is a landing page

It holds the description, downloads, supported platforms, a few getting-started steps, the demo, links to the guides and the license. Keep it around 80 lines.

A new feature gets **no** README change by default. Change it only when what the product is, what it runs on, or how someone starts using it changes, and then in a sentence or a table row, with details in a guide. No setup commands, architecture, troubleshooting or feature lists.

## Never in tracked documentation

- Conversation with the user or notes about this task: "as requested", "I verified", "not tested yet", what you tried first.
- Manual test scripts ("open X, Tab to Y, the outline should turn green") or one-line test prompts.
- Per-test-file inventories, pasted test output, test counts. Test names and comments in the code describe tests.
- Repository administration, such as which checks to require in branch protection.
- Real secrets, tokens, personal paths, machine names or home network addresses. Use placeholders such as `<windows-user>` and say how to find the value.

A limitation that affects users is not a task note: state it plainly in the user docs (for example, that a platform build is a preview).

A new test usually needs no documentation. Update `docs/TESTING.md` only for a new command, prerequisite, environment variable, opt-in suite or CI job.

## Writing it

- Update the existing section rather than adding another, and remove what your change makes wrong.
- Explain a thing in one place and link to it from elsewhere.
- Describe current behaviour, not the history of how it changed.
- Each guide has one `#` title. Sections are `##` and below. Add new developer guide sections to its table of contents.
- Link to `github.com/siavashdev/lemonade-stand`, and use relative links between files.
- Line endings differ per file, so edit in place instead of rewriting files.

## Before finishing

- Check that new and changed links and `#anchors` resolve, including links pointing at a heading you renamed.
- Read the documentation diff as a stranger visiting the repository. Cut whatever that reader doesn't need.
