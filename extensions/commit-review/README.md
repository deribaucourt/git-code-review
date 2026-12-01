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

## Patchsets

Every commit is a change, identified by the `Change-Id: I<40 hex>` trailer in
its message. When the agent amends or rebases a commit and keeps the trailer,
the canvas records the new version as the next patchset of the same change.
Compare any patchset with an older one, or with its parent commit. Threads stay
attached to the patchset they were written on.

Commits without a `Change-Id` still show up, but each rewrite starts a new
change. The bundled `git-commit-review` skill tells the agent how to add and
keep the trailers.

Once you've opened the canvas on a branch, it records patchsets after each of
the agent's tool calls and whenever you reload. Each patchset is kept under
`refs/review/<branch>/<Change-Id>/<n>` in the repository so `git gc` doesn't
drop old versions. Delete those refs to forget them.

## Agent tools

| Tool | Use |
| --- | --- |
| `review_get_stack` | Branch, base and commits with their Change-Id, latest patchset and open thread count |
| `review_list_threads` | Sent threads with their commit, patchset, path, line, quoted line and conversation |
| `review_reply` | Answer a thread, and resolve or reopen it |

The canvas also has two actions. `open_commit` shows a commit by Change-Id or
SHA, and `refresh` reloads the stack.

## Data and security

Threads are stored per repository in
`~/.copilot/extension-data/commit-review/reviews/` (or under `COPILOT_HOME`).
The canvas runs Git locally with `execFile` and serves its page on a loopback
port that needs a per-instance token and rejects other hosts and origins. It
has no dependencies and makes no network requests.

## Tests

```bash
node --test extensions/commit-review/
```
