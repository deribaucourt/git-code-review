# git-commit-review

Gerrit-style review of an agent's commits, inside the VS Code Agents window or
the Copilot CLI. You comment on lines of a commit's code or message, the agent
reworks that commit and answers each thread, and you compare the new patchset
with the one you commented on. Commits keep their identity across rewrites
through their `Change-Id` trailer in projects that use them, or their title
otherwise.

It's a Copilot plugin with two parts:

- the **Commit Review** canvas, with agent tools to list and answer threads
  ([extensions/commit-review](extensions/commit-review/README.md)),
- the `git-commit-review` skill, which teaches the agent to keep each commit's identity
  ([skills/git-commit-review](skills/git-commit-review/SKILL.md)).

[docs/design.md](docs/design.md) explains the choices behind patchsets, thread
storage and the UI.

## Layout

The three folders under `extensions/`, `plugins/` and `skills/` follow the
[awesome-copilot](https://github.com/github/awesome-copilot) layout, so a
contribution copies them there as they are. Everything else is dev tooling.

## Try it locally

```bash
npm ci
npm run build
copilot plugin install ./dist/commit-review
```

Reload the VS Code window, then ask Copilot to open the Commit Review canvas.
The CLI also takes `copilot --plugin-dir ./dist/commit-review`.

## Tests

```bash
npm test
```

This runs every `*.test.mjs` with Node's test runner. The browser test in
`tests/` drives the page with Playwright and needs `npx playwright install
chromium` once.

## License

[MIT](LICENSE)
