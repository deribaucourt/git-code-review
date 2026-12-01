---
name: git-commit-review
description: Use when the user reviews your commits in the Commit Review canvas, asks you to address review comments or threads, or when you create, amend, rebase, split or squash commits on a branch under review. Covers the Change-Id rules that keep patchset history intact and the review_* tools.
---

# Git commit review

The user reviews your work commit by commit, the way Gerrit does. Each commit is a change. Each time you rewrite a commit, its change gets a new patchset, and the user compares patchsets to see what you did with their comments. That only works if every commit keeps its identity, which is the `Change-Id` trailer.

## Change-Id rules

Every commit on the branch carries one trailer at the end of its message:

```
Change-Id: I<40 hex characters>
```

- New commit: add a fresh id. `printf 'I%s\n' "$(head -c 20 /dev/urandom | od -An -tx1 | tr -d ' \n')"` prints one.
- Amend, reword, fixup, rebase or cherry-pick to fix a commit: keep its id exactly as it is. A new id starts a new change, and the user loses its history and comments.
- Split a commit: the part that keeps the original purpose keeps the id. Every new commit gets a fresh one.
- Squash commits: keep the id of the commit the result mostly is, drop the others.
- Never put two commits with the same id on one branch. The review stack flags duplicates and stops recording them.

`git commit --fixup` followed by `git rebase -i --autosquash` keeps the target's message, and its id with it. It's the easiest way to answer a comment on an older commit. Set `GIT_SEQUENCE_EDITOR=:` so the rebase runs without an editor.

The extension records patchsets by itself after each of your tool calls. Don't create or delete anything under `refs/review/`.

## Addressing review comments

1. Call `review_list_threads`. Each thread names its Change-Id, the commit's current SHA, the path and line, and the quoted line. Path `/COMMIT_MSG` means the commit message. Side `a` means the comment is on the parent's version of the file. A thread with no Change-Id sits on a commit that had none, and `commit` is that commit's SHA when the user commented. Give the commit a fresh Change-Id when you rework it.
2. Fix each point in the commit the thread belongs to, not in a new commit on top. A comment on the message means rewording that commit.
3. Run the project's tests or build if the change touched code.
4. Answer every thread with `review_reply`. Say what you changed in a sentence or two. Pass `resolve: true` only when you made the change. If you disagree or need an answer, reply and leave the thread open. The user decides.
5. Call `review_get_stack` to check that every commit still has its Change-Id and the unresolved counts are what you expect.

Keep each commit atomic while you rework the stack. If a comment asks for something that belongs in another commit, put it there.
