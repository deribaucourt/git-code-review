# Commit Review: design

## Why

The Agents window shows an agent's work as one pile of file changes. That's hard to review, and it says nothing about the commits the agent made. For clean-history open source work the commits are the deliverable: each one has to be atomic, and each needs a good message.

Gerrit does this review well. You review one commit at a time, comment on any line of the code or the commit message, read the replies in threads, and compare each new iteration (patchset) of a commit with the previous one. This work brings that loop into the Agents window, between the user and the agent.

Reviews are local. They help the user clean up the stack before pushing, before any GitHub, GitLab or Gerrit review happens. Nobody else ever sees them.

## Target

The extension is meant for [awesome-copilot](https://github.com/github/awesome-copilot), so it is a Copilot SDK canvas and follows that repository's layout and conventions: `extension.mjs` registers the canvas, `server.mjs` serves a token-protected loopback HTTP API with server-sent events, and `public/` holds a vanilla JS page with no build step. The repository mirrors upstream's source layout for a new contribution: `extensions/commit-review/`, `plugins/commit-review/` and `skills/git-commit-review/`.

## Goals

- A Commit Review canvas that shows the current session branch's stack against its base.
- At the top, the branch labels: the current branch and the base (upstream, remote or target branch), with the number of commits ahead.
- Below that, the commit stack (base..HEAD), newest first. Each row shows the commit title, short hash, latest patchset number, number of unresolved threads and, in a muted color, number of resolved ones. Clicking a row opens the commit.
- The commit view shows the commit message and every changed file as diffs. Any line of a file or of the message can carry a Gerrit-style thread with replies and a resolved state.
- Compare a commit against its parent (the default) or against any earlier patchset of the same change.
- The agent can list unresolved threads, reply to them and resolve them. A bundled skill teaches it to keep each commit's identity, so a new iteration of a commit gets recorded as a new patchset of the same change.

## Non-goals

- Syncing with Gerrit, GitHub or GitLab, pushing, or sharing reviews in any way.
- Reviewing uncommitted changes. The built-in Changes panel already does that.
- Votes, labels, reviewers or submit rules.
- Rewriting history itself. The agent does that with plain git.
- A VS Code extension. That route was considered and dropped (see Approaches).

## Anti-goals

- Losing review comments because the agent rebased. Old patchset commits may be pruned by Git, but their comments remain in extension data.
- Changing the user's history, hooks or git config without being asked. The extension does not write into the repository.
- Duplicating an existing awesome-copilot extension, or straying from upstream's style so far that upstream wouldn't take the contribution.
- Adding runtime dependencies. The SDK runtime resolves only `@github/copilot-sdk`, and the extension has no `package.json`.

## Constraints

- Copilot SDK canvas contract: `joinSession`, `createCanvas`, `CanvasError`, loopback HTTP on `127.0.0.1` with the capability token, no `console.log`.
- The Agents window shows a canvas in its canvas area, not as a tab next to Changes. The user accepted this when choosing a canvas.
- Sessions often run in git worktrees. A session worktree and the main checkout share one common git dir.
- Untrusted text (code, messages, comments) is always escaped before it goes into the page. Every HTTP endpoint and tool validates its inputs, SHAs included.

## Approaches

1. **VS Code extension.** A secondary-sidebar tree view next to Changes, native diff editors, the Comments API for threads, and language model tools for the agent. It has the best diff and comment UI and sits exactly where the user first wanted it. Dropped because awesome-copilot ships Copilot plugins, and a canvas also works in the Copilot CLI.
2. **Standalone Copilot SDK canvas (chosen).** Its own git runner, server and page, written for this project. The page opens straight on the commit stack.

## Decisions

### Change identity

Change-Id trailers stay in the pushed history, so the extension only relies on them in projects that already use them. Everything else uses the commit title. The two key schemes live in `git.mjs` as `changeIdKeys` and `titleKeys`, objects with the same shape (`name`, `keyOf(commit)`). The rest of the code only sees the resulting key, `change`.

`usesChangeIds` picks the scheme per stack. A project uses Change-Ids when either holds:
- one of the last 200 commits of the base carries a `Change-Id` trailer. Without a base (root mode), HEAD's history counts. The stack's own commits don't count when there is a base, so an agent adding trailers on its own doesn't switch the scheme,
- an agent or contributor guideline file mentions Change-Id: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `.github/copilot-instructions.md` or `.github/instructions/`, tracked or not.

**Change-Id scheme.** The key is the last `Change-Id: I<40 hex>` trailer. The skill tells the agent to add one to every new commit, keep it when it amends, rebases, fixes up or rewords, give a split-off commit a new one, and keep one of the originals when it squashes. A commit without a trailer falls back to its title key and shows a "No Change-Id" marker.

**Title scheme.** The key is `T` plus the SHA-1 of the subject line. It is ref-safe and can't clash with a Change-Id. The canvas shows a "Tracked by title" marker whose tooltip lists the limits. The skill tells the agent not to add Change-Ids and to keep titles when it reworks a commit. Rewording a title starts a new change.

When two commits on the stack share a key, the newest keeps it. The older one gets no key and no patchset history, and shows a duplicate marker. It still takes comments, keyed by its SHA. Once the agent rewrites it, they no longer show on it. The agent still gets them through `review_list_threads`, with `currentSha: null`.

### Patchsets

A change is identified by its local branch plus its key, the way Gerrit scopes a Change-Id to one branch. This is a builder call. It stops two worktrees, or two stacked branches, that share a key from fighting over one patchset list. A change cherry-picked to another branch starts a fresh history.

A patchset number and its commit SHA live in the branch's entry in the private review file. This keeps tracking out of Git refs. When the extension first opens a repository with legacy `refs/review/*` refs, it imports all valid refs into the review file, writes that file atomically, then deletes the refs. If the write fails, it leaves the refs untouched.

Recording is opt-in per repository and branch. It starts the first time the canvas opens on that branch or the agent calls a review tool there, which creates the branch's entry in the review file. This is a builder call. It keeps the extension from creating review entries in a Gerrit checkout, where every commit already has a Change-Id, unless the user wants the review.

Recording means walking base..HEAD and, for each key whose current SHA differs from its latest stored patchset, appending the next number and SHA to the review file. Recording runs:
- after every agent tool call (shell commands, file edits) in the session, through the SDK's post-tool-use hook or `tool.execution_complete` event, so an iteration is caught even when the canvas is closed. The hook input carries the working directory. Tool handlers get none, so they use the session's working directory. Both record every repository listed for that workspace,
- on canvas open, on refresh, and before each review tool call.

That needs the extension to start with the session instead of on first canvas open. The extension starts that way because it has no `extension.json`.

A rebase that only changes the parent still creates a patchset, as in Gerrit. When patchset n and n-1 have the same diff against their parents, the patchset list marks n as "rebase only". Because the review file does not keep Git objects alive, normal reflog expiry and garbage collection may eventually prune old patchsets. The extension keeps their numbers, SHAs and threads, but reports an unavailable patchset when the user tries to compare it. The current patchset remains usable.

### Thread storage

Threads live in private extension data, as the SDK canvas guidance recommends: `<copilot-home>/extension-data/commit-review/reviews/<repo-key>.json`. `<copilot-home>` is `$COPILOT_HOME`, or `~/.copilot` when unset. `<repo-key>` is a hash of the real path of the common git dir, so worktrees of one repository share their threads and other repositories never collide. The file has a format marker and a version, which are validated on read. A corrupt file is reported, never overwritten. Writes are atomic: a uniquely named temporary file, then a rename.

The file is keyed by branch. Each branch entry holds the chosen base, that branch's threads, and patchset numbers and SHAs keyed by change.

The repositories under review are listed per workspace in `<copilot-home>/extension-data/commit-review/workspaces/<workspace-key>.json`, where `<workspace-key>` is a hash of the workspace's real path. The workspace's own repository, when it is one, always comes first and isn't stored; the file holds the ones the user added. An unreadable list reads as empty, since it only holds shortcuts.

A thread records: id, change key (or SHA, for an untracked duplicate), patchset, path (or `/COMMIT_MSG` for the message), side (`a` for the base side, `b` for the commit side), line number, resolved flag, and its comments. A comment records its author (`user` or `agent`), body and timestamp.

### Canvas UI

- **Header.** The canvas title, the repository menu and a reload button. The menu lists the workspace's repositories, labelled by their path relative to the workspace, and ends with "Select a new git repository…", which opens an inline path field (webviews block `window.prompt`). The canvas opens even when the workspace isn't a repository and asks for one. Every API call names the repository it targets, and the server rejects one that isn't listed.
- **Layout.** Two columns: the stack on the left and the open commit on the right. Under 760px wide, which is common in the canvas area, the stack sits above the commit instead.
- **Stack list.** The header shows three labels: the current branch, its remote copy when there is one (with ahead and behind counts, so it's clear what hasn't been pushed yet), and the base, for example `feature/foo · origin/feature/foo ↑2 → origin/main · 4 ahead`. Below it, one row per commit, newest first: title, short hash, `PS n`, unresolved count, and the missing-Change-Id or duplicate marker where it applies.
- **Commit view.** It shows a compare bar, the commit message, then each changed file.
  - The compare bar reads "Compare [Parent ▾] with [Patchset n ▾]". The base can be Parent or any earlier patchset, and the shown patchset can be any patchset. Gerrit compares trees, so patchset m against patchset n is `git diff <psm> <psn>`, and parent against patchset n is `git diff <psn>^ <psn>`.
  - The commit message renders as the numbered lines of the full message, trailers included, under the `/COMMIT_MSG` path. Against an earlier patchset it shows as a diff of the two messages.
  - Diffs are unified tables with old and new line numbers, built from `git diff --unified=3` parsed on the server. A "Full file" button in each modified file's header shows that whole file; the server expands only the files asked for. Binary files and renames show as one line.
  - Clicking a line number opens an inline editor. Threads show under their line, with Reply, Done (reply "Done" and resolve), Resolve or Reopen, and Edit and Discard while the latest comment is still a draft. A thread belongs to one side of one patchset. Threads that the current comparison can't place on a line, such as those on an earlier patchset, are listed above the files with their patchset, path, line and quoted text, so none get lost. Porting them onto the new lines, as Gerrit does, is left for later.
- **Send to agent.** A button in the stack header. It calls `session.send`, asking the agent to address the unresolved threads with the review skill. The user's comments are saved as drafts, which they can edit or discard and the agent can't see. The button publishes them, then sends the prompt if any thread is unresolved. It covers every listed repository: it publishes the drafts of each, and the prompt names each repository and branch with its unresolved count. Its label counts the open threads of the other repositories too. A repository that can't be read, such as one on a detached HEAD in the middle of a rebase, keeps its drafts unsent. If it has comments waiting, Send names it and says why in a message, and the other repositories are still sent. Reading the branch through a detached HEAD isn't attempted, because during a rebase it would record patchsets of half-rebased commits.
- **Waiting for the agent.** Once the prompt is sent, the button is disabled and a spinner with a Cancel button shows under it until the session emits `session.idle`. Cancel calls `session.abort()` and stops waiting whether or not the abort succeeds, so a session that ended never locks the page. The waiting flag lives in the extension's memory, per canvas, and comes back with the stack, so a reloaded page sees it too. Restarting the extension clears it.
- The page updates over an SSE channel whenever patchsets or threads change, so agent replies show up without a reload.

### Agent access

Native tools, registered with `joinSession({ tools })`, so the agent can use them while the canvas is closed:
- `review_get_stack`: branch labels, the key scheme (`keys`), and the commits with their SHA, title, Change-Id, change key, latest patchset and unresolved count.
- `review_list_threads`: unresolved threads (or all of them, on request). Each comes with its change key, the commit's current SHA, its patchset, path, line, the quoted line, and the conversation.
- `review_reply`: add an agent comment to a thread, and optionally resolve it.

Each takes an optional `repository`, the root of one of the workspace's listed repositories. Without it, the first two answer `{repositories: [{repository, ...}]}` with one entry per listed repository, and an `error` entry for one that can't be read, so a broken repository doesn't hide the others. `review_reply` needs it only when several repositories are listed; otherwise it fails and names them.

The canvas gets matching actions only where they help the agent drive an open view: `open_commit` (by change key or SHA) and `refresh`, which reloads the stack and records patchsets.

The skill, `skills/git-commit-review/SKILL.md`, is listed in the plugin manifest. It covers how to keep a commit's identity under each scheme and the loop: list threads, fix by amending or rebasing the right commit, reply on every thread, resolve only what was fixed, and argue in a reply rather than resolving when the agent disagrees.

### Base branch detection

The base is the branch the stack will land on, never the remote copy of the branch itself. In order:
1. the user's choice for this branch, made with a "Change base" control in the stack header and stored in the branch's entry in the review file. Choosing "root commit" stores `:root`, which git can't use as a ref name, and skips the rest of this list,
2. the branch's upstream (`@{upstream}`), but only when its branch name differs from the local branch name. A same-named upstream is the push target, not the base, and using it would empty the stack after every push,
3. the remote default branch: `origin/HEAD`, then `origin/main` or `origin/master`, then any remote `main` or `master`,
4. local `main` or `master`, for repositories with no remote.

With no base at all, or with `:root` chosen, the stack reaches down to the root commit (capped at 200 commits), and the base label reads "root".

### Testing

Node's built-in runner (`node --test`), as upstream does, with the tests next to the source files. The user asked for VS Code test frameworks. That ask no longer applies, because nothing runs inside VS Code here.
- Git module tests on temporary git repositories: Change-Id parsing, key schemes and their detection, stack building, legacy-ref migration, patchset recording on amend and rebase without new refs, unavailable old patchsets after `git gc --prune=now`, no new patchset when nothing changed, diff parsing and compare ranges.
- Store tests: create, reply, resolve, format validation, rejecting corrupt files, atomic writes, repo-key sharing across worktrees.
- Server tests: the endpoints require the token and validate input, and closing the canvas doesn't wait for open connections.
- Tool handler tests, calling the handlers directly.
- One browser test of the page against a live server on a fixture repository, with Playwright. It covers opening a commit, adding a comment and seeing an agent reply arrive over SSE. Playwright is a dev-only dependency in a root `package.json` that is not part of the upstream-bound paths.

## Repository layout and local install

The repository mirrors upstream's source layout: `extensions/commit-review/` (with `assets/preview.png`), `plugins/commit-review/plugin.json` and `README.md`, and `skills/git-commit-review/`. A contribution copies those three folders into awesome-copilot, where `npm run plugin:validate`, `npm run skill:validate` and the canvas smoke test check them. The plugin manifest has an `extensions["com.github.awesome-copilot"]` block that lists the extension and the skill. Upstream's CI assembles the installable plugin. Here, a small dev script outside the upstream-bound paths does the same into `dist/`. VS Code installs that folder from the Agent Customizations editor, and the Copilot CLI loads it with `--plugin-dir`.

## Left to the builder

- Module split inside `extensions/commit-review/`, as long as each piece has one home.
- Exact SDK event names for "after a tool call", checked against the installed SDK.
- Debouncing patchset recording when tool calls come in bursts.
- Visual details. The page uses the host theme tokens, with light fallbacks.
