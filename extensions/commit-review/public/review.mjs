const COMMIT_MSG = "/COMMIT_MSG";
const ROOT_BASE = ":root";
const STATUS_LABELS = { A: "Added", D: "Deleted", R: "Renamed", M: "Modified" };
const UNTRACKED_LIMITS = "You can still comment and send it to the agent, but no patchsets get recorded, and its threads lose track of the commit once the agent rewrites it.";
const TITLE_KEYS = "This project doesn't use Change-Ids, so patchsets follow each commit's title. Rewording a title starts a new change.";

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key === "className") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  return fill(node, children);
}

function fill(node, children) {
  node.append(...children.filter(Boolean));
  return node;
}

const threadKey = (patchset, side, path, line) => `${patchset}:${side}:${path}:${line}`;
const patchsetLabel = (number) => (number ? `Patchset ${number}` : "Unrecorded");
const fileLabel = (path) => (path === COMMIT_MSG ? "Commit message" : path);

function divergence(counts) {
  if (!counts) return "";
  return [counts.ahead && `↑${counts.ahead}`, counts.behind && `↓${counts.behind}`].filter(Boolean).join(" ") || "in sync";
}

// The current branch's commit stack on the left, one change with its threads on the right.
export function createReview({ root, post, showToast }) {
  const state = {
    stack: null,
    change: null,
    selection: null,
    base: "parent",
    patchset: null,
    fullFiles: new Set(),
    composer: null,
    focusComposer: false,
    unsaved: new Map(),
    branchNames: [],
    requestId: 0,
    stackRequestId: 0,
  };
  const stackColumn = el("section", { className: "review-stack", "aria-label": "Commits under review" });
  const changeColumn = el("section", { className: "review-change", "aria-label": "Commit contents", "aria-live": "polite" });
  root.append(stackColumn, changeColumn);

  async function run(action, button) {
    if (button) button.disabled = true;
    try {
      return await action();
    } catch (error) {
      showToast(error.message);
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  const duplicateBadge = (key) => el("span", {
    className: "badge warning",
    text: `Duplicate ${key}`,
    title: `A newer commit on the branch has the same ${key}, so this one isn't tracked. ${UNTRACKED_LIMITS}`,
  });
  const selectionOf = (commit) => (commit.change ? { change: commit.change } : { sha: commit.sha });

  function isSelected(commit) {
    if (!state.selection) return false;
    return state.selection.change
      ? commit.change === state.selection.change
      : commit.sha.startsWith(state.selection.sha);
  }

  function renderStack() {
    const { stack } = state;
    stackColumn.replaceChildren();
    if (!stack) return;
    const labels = el("div", { className: "review-branches" }, [
      el("span", { className: "ref-label current", text: stack.branch, title: "Current branch" }),
      stack.remote && el("span", { className: "ref-label remote", text: `${stack.remote.ref} ${divergence(stack.remote)}`, title: "Remote copy of this branch" }),
      el("span", { className: "review-arrow", text: "onto", "aria-hidden": "true" }),
      el("span", { className: "ref-label base", text: stack.base ? stack.base.ref : "root", title: stack.base ? "Base branch" : stack.baseChoice === ROOT_BASE ? "The whole history down to the root commit" : "No base branch found, so the whole history is shown" }),
      stack.base && el("span", { className: "review-arrow", text: divergence(stack.base) }),
      stack.keys === "title" && el("span", { className: "badge", text: "Tracked by title", title: TITLE_KEYS }),
    ]);

    const baseSelect = el("select", { "aria-label": "Base branch", onchange: (event) => run(async () => {
      await post("/api/base", { ref: event.target.value || null });
      await reload();
    }) }, [
      el("option", { value: "", text: "Base: automatic" }),
      el("option", { value: ROOT_BASE, text: "Base: root commit", selected: stack.baseChoice === ROOT_BASE }),
      ...state.branchNames.filter((name) => name !== stack.branch).map((name) => el("option", {
        value: name,
        text: `Base: ${name}`,
        selected: stack.base?.chosen && stack.base.ref === name,
      })),
    ]);
    // Send also covers the other repositories under review.
    const unresolved = stack.commits.reduce((total, commit) => total + commit.unresolved, stack.pendingElsewhere);
    const plural = (count, word) => `${count} ${word}${count > 1 ? "s" : ""}`;
    const send = el("button", {
      type: "button",
      className: "action-button primary",
      text: unresolved ? `Send ${plural(unresolved, "comment")} to agent` : stack.drafts ? `Publish ${plural(stack.drafts, "draft")}` : "No open comments",
      disabled: stack.waiting || (!unresolved && !stack.drafts),
      title: "Publish your drafts and ask the agent to address every unresolved thread",
      onclick: (event) => run(async () => {
        const { sent, held } = await post("/api/send", {});
        if (sent) setWaiting(true);
        if (held.length) showToast(held.join("\n"));
        else if (!sent) showToast("Drafts published");
      }, event.currentTarget),
    });

    const notice = !stack.enabled && el("p", { className: "review-notice" }, [
      "Patchsets are recorded once review starts on this branch. ",
      el("button", { type: "button", className: "link-button", text: "Start review", onclick: () => reload({ enable: true }) }),
    ]);
    const rows = stack.commits.map((commit) => el("li", {}, [
      el("button", {
        type: "button",
        className: `review-commit${isSelected(commit) ? " selected" : ""}`,
        "aria-current": isSelected(commit) ? "true" : null,
        onclick: () => {
          select(selectionOf(commit));
          renderStack();
          loadChange();
        },
      }, [
        el("span", { className: "review-commit-subject", text: commit.subject }),
        el("span", { className: "review-commit-meta" }, [
          el("code", { text: commit.shortSha }),
          commit.patchset && el("span", { text: `PS ${commit.patchset}` }),
          commit.unresolved > 0 && el("span", { className: "badge open", text: `${commit.unresolved} open` }),
          commit.resolved > 0 && el("span", { className: "badge closed", text: `${commit.resolved} closed` }),
          stack.keys === "change-id" && !commit.changeId && el("span", {
            className: "badge warning",
            text: "No Change-Id",
            title: "This commit has no Change-Id trailer, so its patchsets follow its title instead. Rewording the title starts a new change.",
          }),
          commit.duplicate && duplicateBadge(stack.keys === "change-id" && commit.changeId ? "Change-Id" : "title"),
        ]),
      ]),
    ]));
    fill(stackColumn, [
      labels,
      el("div", { className: "review-stack-actions" }, [baseSelect, send, stack.waiting && waitingStatus()]),
      notice,
      rows.length
        ? el("ol", { className: "review-commits" }, rows)
        : el("p", { className: "review-notice", text: stack.base ? `No commits ahead of ${stack.base.ref}.` : "This branch has no commits." }),
    ]);
  }

  // Shown under the disabled send button while the agent works on the comments.
  function waitingStatus() {
    return el("div", { className: "review-waiting", role: "status" }, [
      el("span", { className: "spinner", "aria-hidden": "true" }),
      el("span", { text: "Waiting for the agent…" }),
      el("button", {
        type: "button",
        className: "action-button",
        text: "Cancel",
        title: "Stop the agent's turn. Use this too if the session has ended",
        onclick: (event) => run(async () => {
          const { aborted } = await post("/api/cancel", {});
          setWaiting(false);
          if (!aborted) showToast("The agent could not be reached. Stopped waiting");
        }, event.currentTarget),
      }),
    ]);
  }

  function setWaiting(waiting) {
    if (!state.stack || state.stack.waiting === waiting) return;
    state.stack.waiting = waiting;
    renderStack();
  }

  function openComposer(key, initialText) {
    if (initialText !== undefined && !state.unsaved.has(key)) state.unsaved.set(key, initialText);
    state.composer = key;
    state.focusComposer = true;
    renderChange();
  }

  function composer(key, placeholder, onSave, { resolvable = false } = {}) {
    const textarea = el("textarea", {
      rows: "3",
      placeholder,
      "aria-label": placeholder,
      oninput: (event) => state.unsaved.set(key, event.target.value),
    });
    textarea.value = state.unsaved.get(key) || "";
    const resolve = resolvable && el("input", { type: "checkbox" });
    const close = () => {
      state.unsaved.delete(key);
      state.composer = null;
      renderChange();
    };
    if (state.focusComposer) {
      state.focusComposer = false;
      queueMicrotask(() => textarea.focus());
    }
    return el("form", {
      className: "review-composer",
      onsubmit: (event) => {
        event.preventDefault();
        run(async () => {
          await onSave(textarea.value, resolve?.checked || undefined);
          close();
        }, event.submitter);
      },
    }, [
      textarea,
      el("div", { className: "review-composer-actions" }, [
        resolve && el("label", {}, [resolve, " Resolve"]),
        el("button", { type: "button", className: "action-button", text: "Cancel", onclick: close }),
        el("button", { type: "submit", className: "action-button primary", text: "Save" }),
      ]),
    ]);
  }

  function renderThread(thread) {
    const replyKey = `reply:${thread.id}`;
    const answer = (body, resolve) => post("/api/reply", { threadId: thread.id, body, resolve }).then(reload);
    const openReply = () => openComposer(replyKey);
    // Only the latest unsent comment can change; once sent, the agent may already have read it.
    const draft = thread.comments.findLast((comment) => comment.draft);
    const editKey = draft && `edit:${draft.id}`;
    const target = draft && { threadId: thread.id, commentId: draft.id };
    const editing = editKey && state.composer === editKey;
    return el("div", { className: `review-thread${thread.resolved ? " resolved" : ""}` }, [
      ...thread.comments.map((comment) => comment === draft && editing
        ? composer(editKey, "Edit draft", (body) => post("/api/edit", { ...target, body }).then(reload))
        : el("div", { className: `review-comment ${comment.author}` }, [
          el("div", { className: "review-comment-head" }, [
            el("strong", { text: comment.author === "agent" ? "Agent" : "You" }),
            comment.draft && el("span", { className: "badge warning", text: "Draft", title: "Not sent to the agent yet" }),
            el("time", { datetime: comment.at, text: new Date(comment.at).toLocaleString() }),
          ]),
          comment.body && el("p", { text: comment.body }),
        ])),
      state.composer === replyKey
        ? composer(replyKey, "Reply", answer, { resolvable: true })
        : !editing && el("div", { className: "review-thread-actions" }, [
          el("span", { className: "badge", text: thread.resolved ? "Resolved" : "Unresolved" }),
          el("button", { type: "button", className: "link-button", text: "Reply", onclick: openReply }),
          !thread.resolved && el("button", { type: "button", className: "link-button", text: "Done", onclick: (event) => run(() => answer("Done", true), event.currentTarget) }),
          el("button", {
            type: "button",
            className: "link-button",
            text: thread.resolved ? "Reopen" : "Resolve",
            onclick: (event) => run(() => answer("", !thread.resolved), event.currentTarget),
          }),
          draft && el("button", { type: "button", className: "link-button", text: "Edit", onclick: () => openComposer(editKey, draft.body) }),
          draft && el("button", {
            type: "button",
            className: "link-button danger",
            text: "Discard",
            title: "Delete this draft",
            onclick: (event) => run(() => post("/api/discard", target).then(reload), event.currentTarget),
          }),
        ]),
    ]);
  }

  function lineCell(anchor, path, line) {
    if (!line) return el("td", { className: "line-number" });
    if (!anchor) return el("td", { className: "line-number", text: String(line) });
    const key = threadKey(anchor.patchset, anchor.side, path, line);
    return el("td", { className: "line-number" }, [el("button", {
      type: "button",
      text: String(line),
      title: "Comment on this line",
      "aria-label": `Comment on ${fileLabel(path)} line ${line}`,
      onclick: () => openComposer(`new:${key}`),
    })]);
  }

  function renderFile(file, change, threadsByKey, placed) {
    const { anchors } = change;
    const leftPath = file.oldPath || file.path;
    const extraRows = (anchor, path, line) => {
      if (!anchor || !line) return [];
      const key = threadKey(anchor.patchset, anchor.side, path, line);
      const threads = threadsByKey.get(key) || [];
      threads.forEach((thread) => placed.add(thread.id));
      const nodes = threads.map(renderThread);
      if (state.composer === `new:${key}`) {
        nodes.push(composer(`new:${key}`, "Leave a comment", (body) => post("/api/thread", {
          change: change.change ?? undefined, sha: change.change ? undefined : change.sha, patchset: anchor.patchset, side: anchor.side, path, line, body,
        }).then(reload)));
      }
      return nodes.length ? [el("tr", { className: "review-thread-row" }, [el("td", { colspan: "4" }, nodes)])] : [];
    };
    const rows = file.hunks.flatMap((hunk) => [
      hunk.header && el("tr", { className: "hunk-header" }, [el("td", { colspan: "4", text: hunk.header })]),
      ...hunk.rows.flatMap((row) => [
        el("tr", { className: `diff-${row.type}` }, [
          lineCell(anchors?.left, leftPath, row.old),
          lineCell(anchors?.right, file.path, row.new),
          el("td", { className: "diff-sign", text: row.type === "add" ? "+" : row.type === "del" ? "-" : " " }),
          el("td", { className: "diff-text", text: row.text }),
        ]),
        ...extraRows(anchors?.left, leftPath, row.old),
        ...extraRows(anchors?.right, file.path, row.new),
      ]),
    ]);
    const title = file.status === "R" ? `${file.oldPath} → ${file.path}` : fileLabel(file.path);
    // Added, deleted and message diffs already show everything.
    const expandable = !file.binary && (file.status === "M" || file.status === "R") && file.path !== COMMIT_MSG;
    const full = state.fullFiles.has(file.path);
    return el("details", { className: "review-file", open: true }, [
      el("summary", {}, [
        el("span", { className: "badge", text: file.path === COMMIT_MSG ? "Message" : STATUS_LABELS[file.status] || file.status }),
        el("span", { className: "review-file-title", text: title }),
        expandable && el("button", {
          type: "button",
          className: `action-button review-full-file${full ? " active" : ""}`,
          "aria-pressed": String(full),
          "aria-label": `Show all of ${file.path}`,
          text: "Full file",
          onclick: () => {
            if (full) state.fullFiles.delete(file.path);
            else state.fullFiles.add(file.path);
            loadChange();
          },
        }),
      ]),
      file.binary
        ? el("p", { className: "review-notice", text: "Binary file" })
        : el("table", { className: "review-diff" }, [el("tbody", {}, rows.filter(Boolean))]),
    ]);
  }

  function compareBar(change) {
    const numbered = change.patchsets.filter((patchset) => patchset.number);
    const select = (label, value, options, onChange) => el("label", {}, [label, " ", el("select", {
      onchange: (event) => onChange(event.target.value),
    }, options.map(([optionValue, text]) => el("option", { value: optionValue, text, selected: String(value) === optionValue })))]);
    return el("div", { className: "review-compare" }, [
      select("Compare", change.base, [
        ["parent", "Parent"],
        ...numbered.filter((patchset) => patchset.number !== change.shown).map((patchset) => [String(patchset.number), patchsetLabel(patchset.number)]),
      ], (value) => {
        state.base = value === "parent" ? "parent" : Number(value);
        loadChange();
      }),
      select("with", change.shown, change.patchsets.map((patchset) => [
        String(patchset.number),
        `${patchsetLabel(patchset.number)}${patchset.rebaseOnly ? " (rebase only)" : ""}`,
      ]), (value) => {
        const number = Number(value);
        state.patchset = number === numbered.at(-1)?.number ? null : number;
        if (state.base === number) state.base = "parent";
        loadChange();
      }),
    ]);
  }

  function renderChange() {
    const { change } = state;
    const scroll = changeColumn.scrollTop;
    changeColumn.replaceChildren();
    if (!change) {
      changeColumn.append(el("p", { className: "review-notice", text: state.stack?.commits.length ? "Select a commit." : "" }));
      return;
    }
    const threadsByKey = new Map();
    for (const thread of change.threads) {
      const key = threadKey(thread.patchset, thread.side, thread.path, thread.line);
      threadsByKey.set(key, [...(threadsByKey.get(key) || []), thread]);
    }
    const placed = new Set();
    const files = change.files.map((file) => renderFile(file, change, threadsByKey, placed));
    const elsewhere = change.threads.filter((thread) => !placed.has(thread.id));
    fill(changeColumn, [
      el("header", { className: "review-change-head" }, [
        el("h2", { text: change.subject }),
        el("p", {}, [
          el("code", { text: change.sha.slice(0, 12) }),
          change.changeId && el("code", { text: change.changeId, title: "Change-Id" }),
          !change.inStack && el("span", { className: "badge warning", text: "No longer in the branch" }),
        ]),
        !change.change && el("p", { className: "review-notice", text: `A newer commit on the branch is the same change, so this one isn't tracked. ${UNTRACKED_LIMITS}` }),
        compareBar(change),
      ]),
      elsewhere.length > 0 && el("section", { className: "review-elsewhere" }, [
        el("h3", { text: "Comments not shown in this comparison" }),
        ...elsewhere.map((thread) => el("div", {}, [
          el("p", { className: "review-location" }, [
            `${patchsetLabel(thread.patchset)} · ${fileLabel(thread.path)}:${thread.line}${thread.side === "a" ? " (parent)" : ""}`,
            thread.lineText !== null && el("code", { text: thread.lineText }),
          ]),
          renderThread(thread),
        ])),
      ]),
      ...files,
    ]);
    changeColumn.scrollTop = scroll;
  }

  // A renamed file needs its old path too, or git can't pair the two sides.
  function fullFilePaths() {
    const files = state.change?.files || [];
    return [...state.fullFiles].flatMap((path) => {
      const file = files.find((candidate) => candidate.path === path);
      return file?.oldPath && file.oldPath !== path ? [path, file.oldPath] : [path];
    });
  }

  async function loadChange() {
    if (!state.selection) {
      state.change = null;
      renderChange();
      return;
    }
    const requestId = ++state.requestId;
    const change = await run(() => post("/api/change", {
      ...state.selection,
      base: state.base,
      patchset: state.patchset ?? undefined,
      fullFiles: fullFilePaths(),
    }));
    if (requestId !== state.requestId) return;
    state.change = change;
    renderChange();
  }

  async function reload({ enable = false } = {}) {
    const requestId = ++state.stackRequestId;
    const result = await run(() => Promise.all([post("/api/stack", { enable }), post("/api/branches", {})]));
    if (!result || requestId !== state.stackRequestId) return;
    [state.stack, state.branchNames] = result;
    const { stack } = state;
    if (!state.selection && stack.commits.length) {
      const first = stack.commits.find((commit) => commit.unresolved) || stack.commits[0];
      state.selection = selectionOf(first);
    }
    renderStack();
    await loadChange();
  }

  function select(selection) {
    if (JSON.stringify(selection) === JSON.stringify(state.selection)) return;
    state.selection = selection;
    state.base = "parent";
    state.patchset = null;
    state.composer = null;
    state.fullFiles.clear();
  }

  return {
    reload,
    setWaiting,
    switchRepository() {
      select(null);
      // Drops a commit still loading from the previous repository, so nothing gets posted to the wrong one.
      state.requestId++;
      state.stack = state.change = null;
      state.unsaved.clear();
      return reload();
    },
    openCommit(selection) {
      select(selection);
      return reload();
    },
  };
}
