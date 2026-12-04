# Commit Review Plugin

Review the commits an agent makes on your local branch, one commit at a time,
the way Gerrit does. You comment on lines of code or of the commit message, the
agent reworks the commit it belongs to and answers each thread, and you compare
the new patchset with the one you commented on.

This is for projects that keep a clean history, where the commit messages and
how the work splits into commits matter as much as the final diff. The
[PR Review](../pr-review/README.md) plugin reviews a GitHub pull request as a
whole and doesn't change anything. Commit Review works on local commits before
they're pushed, and the agent changes them in response to your comments.

The plugin bundles the **Commit Review** canvas and the `git-commit-review`
skill, which teaches the agent to keep each commit's identity when it amends or
rebases: its `Change-Id` trailer in projects that use them, its title otherwise.

## Installation

```bash
copilot plugin install commit-review@awesome-copilot
```

## Source

This plugin is part of [Awesome Copilot](https://github.com/github/awesome-copilot).

## License

MIT
