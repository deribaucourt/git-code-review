# Commit Review canvas

Ask Copilot to open the **Commit Review** canvas. It shows the commits of the
session's current branch that aren't on its base yet, newest first, with the
branch, its upstream and the base it's compared against at the top. If the
branch has no base, for example `main` with no remote, the stack goes down to
the root commit. The base menu lets you pick another branch, or **root commit**
to review the whole history, which helps once `main` is pushed and in sync with
`origin/main`.

Select a commit to see its message and diff. Each file has a **Full file**
toggle. Choose a line, of the code or of the message, to start a thread.
Comments stay as drafts, which you can edit or discard, until you choose
**Send to agent**. Copilot then gets a prompt asking it to address them.
The button stays grayed out, with a spinner under it, until the agent's turn
ends. **Cancel** stops the turn, and stops waiting even if the session is gone.

## Several repositories

The repository menu at the top lists the workspace's own repository and any you
add with **Select a new git repository…**, which asks for a path, absolute or
relative to the workspace. The list is kept per workspace. Each repository
keeps its own threads, and you can comment in several before sending:
**Send to agent** publishes the drafts of every listed repository at once, and
the prompt names each repository with unresolved threads. A repository on a
detached HEAD, for example in the middle of a rebase, keeps its drafts. Send
tells you which one it held back, and you can send again once its branch is
checked out.

## Patchsets

Every commit is a change. When the agent amends or rebases a commit, the
canvas records the new version as the next patchset of the same change. Compare
any patchset with an older one, or with its parent commit. Threads stay
attached to the patchset they were written on.

How the canvas recognizes a change depends on the project:

- If the base branch's recent history has `Change-Id: I<40 hex>` trailers, or
  `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` or `.github/copilot-instructions.md`
  mentions Change-Id, the trailer identifies the change. The agent keeps it
  when it rewrites a commit and adds one to new commits.
- Otherwise the commit title does, and the agent doesn't add trailers. Changes
  show a **Tracked by title** marker. Rewording a title starts a new change,
  and of two commits with the same title only the newest gets patchsets.

The bundled `git-commit-review` skill tells the agent the rules for each case.

Once you've opened the canvas on a branch, it records patchset numbers and
commit SHAs in the repository's review data under your Copilot extension data
directory. It creates no Git refs. Existing `refs/review/*` refs are imported
and removed the next time you review that repository.

Git may eventually prune old commits that aren't reachable from a branch or
reflog. The canvas keeps their patchset entries and comments, but can't compare
an old patchset once its commit object is gone. The current patchset remains
available. How long old commits survive depends on the repository's Git
reflog and garbage-collection settings.

## Agent tools

| Tool | Use |
| --- | --- |
| `review_get_stack` | Branch, base, key scheme and commits with their change key, latest patchset and open thread count |
| `review_list_threads` | Sent threads with their commit, patchset, path, line, quoted line and conversation |
| `review_reply` | Answer a thread, and resolve or reopen it |

Each tool takes an optional `repository`. Without it, the first two answer for
every repository of the workspace.

The canvas also has two actions. `open_commit` shows a commit by change key or
SHA, and `refresh` reloads the stack.

## Data and security

Threads are stored per repository in
`~/.copilot/extension-data/commit-review/reviews/` (or under `COPILOT_HOME`),
and each workspace's repository list in `workspaces/` next to it.
The canvas runs Git locally with `execFile` and serves its page on a loopback
port that needs a per-instance token and rejects other hosts and origins. It
has no dependencies and makes no network requests.

## Tests

```bash
node --test extensions/commit-review/
```
