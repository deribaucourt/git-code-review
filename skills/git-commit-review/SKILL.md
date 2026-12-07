---
name: git-commit-review
description: Use when the user reviews your commits in the Commit Review canvas, asks you to address review comments or threads, or when you create, amend, rebase, split or squash commits on a branch under review. Covers how commits keep their identity across rewrites, by Change-Id or by title, and the review_* tools.
---

# Git commit review

The user reviews your work commit by commit, the way Gerrit does. Each commit is a change. Each time you rewrite a commit, its change gets a new patchset, and the user compares patchsets to see what you did with their comments. That only works if every commit keeps its identity when you rewrite it.

`review_get_stack` and `review_list_threads` return `keys`, which says how the extension tells changes apart in this project. Follow the matching rules below.

## `keys: "change-id"`

The project already uses Gerrit `Change-Id` trailers, in its history or its contributor guidelines. Every commit on the branch carries one at the end of its message:

```
Change-Id: I<40 hex characters>
```

- New commit: add a fresh id. `printf 'I%s\n' "$(head -c 20 /dev/urandom | od -An -tx1 | tr -d ' \n')"` prints one.
- Amend, reword, fixup, rebase or cherry-pick to fix a commit: keep its id exactly as it is. A new id starts a new change, and the user loses its history and comments.
- Split a commit: the part that keeps the original purpose keeps the id. Every new commit gets a fresh one.
- Squash commits: keep the id of the commit the result mostly is, drop the others.
- Never put two commits with the same id on one branch. The review stack flags duplicates and stops recording them.

A commit without a trailer is followed by its title until you give it one.

## `keys: "title"`

The project doesn't use Change-Ids. Don't add any. The extension follows each commit by its title, the first line of its message.

- Amend, fixup or rebase to fix a commit: keep its title exactly as it is.
- Reword a title only when a thread asks for it. The reworded commit starts a new change, and its threads stay on the old one. Mention it in your reply.
- Split a commit: the part that keeps the original purpose keeps the title.
- Don't give two commits on the branch the same title. Only the newest one gets tracked.

## Rewriting commits

`git commit --fixup` followed by `git rebase -i --autosquash` keeps the target's message, and its title and Change-Id with it. It's the easiest way to answer a comment on an older commit. Set `GIT_SEQUENCE_EDITOR=:` so the rebase runs without an editor.

The extension records patchsets by itself after each of your tool calls. Don't create or delete anything under `refs/review/`.

## Addressing review comments

1. Call `review_list_threads`. It answers per repository: the user can review several at once, and each entry gives the repository root. Run git for a thread in its repository. Each thread names its change key, the commit's current SHA, the path and line, and the quoted line. Path `/COMMIT_MSG` means the commit message. Side `a` means the comment is on the parent's version of the file. `currentSha: null` means the commit is no longer on the branch under that key. Find it by its path and quoted line.
2. Fix each point in the commit the thread belongs to, not in a new commit on top. A comment on the message means rewording that commit.
3. Run the project's tests or build if the change touched code.
4. Answer every thread with `review_reply`, passing its `repository`. Say what you changed in a sentence or two. Pass `resolve: true` only when you made the change. If you disagree or need an answer, reply and leave the thread open. The user decides.
5. Call `review_get_stack` to check that every commit kept its key and the unresolved counts are what you expect.

Keep each commit atomic while you rework the stack. If a comment asks for something that belongs in another commit, put it there.
