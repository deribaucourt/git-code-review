import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { changeId, createRepo, useCopilotHome } from "./fixtures.mjs";
import { COMMIT_MSG, git, repoContext, ROOT_BASE, titleKeys } from "./git.mjs";
import { readStore, storePath, updateStore } from "./store.mjs";
import * as serviceModule from "./service.mjs";
import {
    addThread,
    buildAddressCommentsPrompt,
    discardComment,
    editComment,
    getChange,
    getStack,
    listThreads,
    publishDrafts,
    reply,
    reviewEvents,
    scheduleRecord,
    setBase,
} from "./service.mjs";

// A topic branch on a project that uses Change-Ids, whose last commit lacks one.
function topicRepo(t) {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": "hello\nworld\n" });
    repo.commit("Add misc", { "misc.txt": "misc\n" });
    return repo;
}

const titleKey = (subject) => titleKeys.keyOf({ subject });

const reviewRefs = (repo) => repo.git("for-each-ref", "--format=%(refname)", "refs/review/");

test("migrates legacy patchset refs for all branches before removing them", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    const sha = repo.git("rev-parse", "HEAD");
    const refs = [
        [`refs/review/topic/${changeId(1)}/1`, sha],
        [`refs/review/topic/sub/T${"2".repeat(40)}/3`, sha],
    ];
    for (const [ref, commitSha] of refs) repo.git("update-ref", ref, commitSha);

    await serviceModule.migrateLegacyPatchsets(repo.dir, (await repoContext(repo.dir)).key);

    assert.equal(reviewRefs(repo), "");
    const data = await readStore((await repoContext(repo.dir)).key);
    assert.deepEqual(data.branches.topic.patchsets, { [changeId(1)]: [{ number: 1, sha }] });
    assert.deepEqual(data.branches["topic/sub"].patchsets, {
        [`T${"2".repeat(40)}`]: [{ number: 3, sha }],
    });
});

test("keeps legacy patchset refs when review-data migration fails", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    const ref = `refs/review/topic/${changeId(1)}/1`;
    repo.git("update-ref", ref, "HEAD");
    const path = storePath((await repoContext(repo.dir)).key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{broken");

    await assert.rejects(
        async () => serviceModule.migrateLegacyPatchsets(repo.dir, (await repoContext(repo.dir)).key),
        /left untouched/,
    );
    assert.equal(repo.git("show-ref", "--verify", "--hash", ref).length, 40);
});

test("retries cleanup of legacy refs after their mapping was saved", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    const sha = repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    const key = (await repoContext(repo.dir)).key;
    const ref = `refs/review/topic/${changeId(1)}/1`;
    repo.git("update-ref", ref, sha);
    await updateStore(key, (data) => {
        data.legacyPatchsetsMigrated = true;
        data.branches.topic = { base: null, threads: [], patchsets: { [changeId(1)]: [{ number: 1, sha }] } };
    });

    await serviceModule.migrateLegacyPatchsets(repo.dir, key);

    assert.equal(reviewRefs(repo), "");
    assert.deepEqual((await readStore(key)).branches.topic.patchsets[changeId(1)], [{ number: 1, sha }]);
});

test("records nothing until review is enabled for the branch", async (t) => {
    const repo = topicRepo(t);
    const before = await getStack(repo.dir);
    assert.equal(before.enabled, false);
    assert.equal(before.base.ref, "main");
    assert.equal(before.commits.length, 2);
    await scheduleRecord(repo.dir);
    assert.equal(reviewRefs(repo), "");

    const after = await getStack(repo.dir, { enable: true });
    assert.equal(after.enabled, true);
    assert.equal(after.keys, "change-id");
    assert.deepEqual(after.commits.map(({ subject, change, patchset }) => ({ subject, change, patchset })), [
        { subject: "Add misc", change: titleKey("Add misc"), patchset: 1 },
        { subject: "Add greeting", change: changeId(1), patchset: 1 },
    ]);
    assert.equal(reviewRefs(repo), "");
    const stored = await readStore((await repoContext(repo.dir)).key);
    assert.deepEqual(stored.branches.topic.patchsets, {
        [titleKey("Add misc")]: [{ number: 1, sha: after.commits[0].sha }],
        [changeId(1)]: [{ number: 1, sha: after.commits[1].sha }],
    });
});

test("concurrent stack refreshes persist each patchset only once", async (t) => {
    const repo = topicRepo(t);
    const results = await Promise.all(Array.from({ length: 8 }, () => getStack(repo.dir, { enable: true })));
    assert.ok(results.every((result) => result.commits.every((commit) => commit.patchset === 1)));
    const stored = await readStore((await repoContext(repo.dir)).key);
    assert.ok(Object.values(stored.branches.topic.patchsets).every((versions) => versions.length === 1));
    assert.equal(reviewRefs(repo), "");
});

test("reviews the whole history down to the root commit when no base branch exists", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t);
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": "hello\n" });
    const stack = await getStack(repo.dir);
    assert.equal(stack.base, null);
    assert.deepEqual(stack.commits.map((commit) => commit.subject), ["Add greeting", "Base"]);
    const root = await getChange(repo.dir, { sha: stack.commits[1].sha });
    assert.deepEqual(root.files.map((file) => file.path), [COMMIT_MSG, "README.md"]);
});

test("runs the Gerrit loop: comment, amend, reply, resolve and compare patchsets", async (t) => {
    const repo = topicRepo(t);
    await getStack(repo.dir, { enable: true });
    const events = [];
    const onChange = (event) => events.push(event);
    reviewEvents.on("change", onChange);
    t.after(() => reviewEvents.off("change", onChange));

    const onCode = await addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 2, body: "Say everyone",
    });
    const onMessage = await addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: COMMIT_MSG, line: 1, body: "Use the imperative",
    });
    assert.equal(onCode.lineText, "world");
    assert.equal(onMessage.lineText, "Add greeting");
    await assert.rejects(addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 99, body: "x",
    }), /does not exist/);
    assert.equal((await getStack(repo.dir)).commits[1].unresolved, 2);

    repo.write({ "hello.txt": "hello\neveryone\n" });
    repo.git("commit", "-q", "--fixup", "HEAD~1");
    repo.git("rebase", "-q", "-i", "--autosquash", "main");
    await scheduleRecord(repo.dir);

    assert.equal(await publishDrafts(repo.dir), 2);
    const { threads } = await listThreads(repo.dir);
    assert.equal(threads.length, 2);
    assert.equal(threads[0].latestPatchset, 2);
    assert.equal(threads[0].currentSha, repo.git("rev-parse", "HEAD~1"));

    await reply(repo.dir, { threadId: onCode.id, body: "Done", resolve: true, author: "agent" });
    await reply(repo.dir, { threadId: onMessage.id, body: "It already is", author: "agent" });
    const after = await listThreads(repo.dir, { includeResolved: true });
    assert.deepEqual(after.threads.map((thread) => [thread.resolved, thread.comments.at(-1).author]), [
        [true, "agent"],
        [false, "agent"],
    ]);
    assert.equal((await listThreads(repo.dir)).threads.length, 1);
    assert.deepEqual((({ unresolved, resolved }) => ({ unresolved, resolved }))((await getStack(repo.dir)).commits[1]), { unresolved: 1, resolved: 1 });

    const change = await getChange(repo.dir, { change: changeId(1), base: 1 });
    assert.equal(change.shown, 2);
    assert.deepEqual(change.anchors, { right: { patchset: 2, side: "b" }, left: { patchset: 1, side: "b" } });
    assert.deepEqual(change.patchsets.map((ps) => ps.number), [1, 2]);
    assert.equal(change.files[0].path, COMMIT_MSG);
    assert.ok(change.files[0].hunks[0].rows.every((row) => row.type === "ctx"));
    assert.deepEqual(change.files[1].hunks[0].rows.filter((row) => row.type !== "ctx").map((row) => row.text), ["world", "everyone"]);
    assert.equal(change.threads.length, 2);

    const parentView = await getChange(repo.dir, { sha: repo.git("rev-parse", "--short", "HEAD~1") });
    assert.equal(parentView.base, "parent");
    assert.deepEqual(parentView.anchors.left, { patchset: 2, side: "a" });
    assert.ok(events.length >= 5, "every patchset and thread change is announced");
});

test("keeps the current patchset available after Git prunes an older one", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    const oldSha = repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "one\n" });
    await getStack(repo.dir, { enable: true });
    const thread = await addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: "one.txt", line: 1, body: "Remember this",
    });
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "updated\n" }, "--amend");
    await getStack(repo.dir);
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "latest\n" }, "--amend");
    await getStack(repo.dir);
    const latestSha = repo.git("rev-parse", "HEAD");

    repo.git("reflog", "expire", "--expire=now", "--all");
    repo.git("gc", "-q", "--prune=now");
    assert.ok((await git(repo.dir, ["cat-file", "-e", `${oldSha}^{commit}`], { allowFailure: true })).error);

    const current = await getChange(repo.dir, { change: changeId(1) });
    assert.equal(current.sha, latestSha);
    assert.deepEqual(current.patchsets.map(({ number }) => number), [1, 2, 3]);
    assert.ok(current.patchsets.every(({ rebaseOnly }) => !rebaseOnly));
    assert.equal(current.threads[0].id, thread.id);
    await assert.rejects(
        getChange(repo.dir, { change: changeId(1), patchset: 3, base: 1 }),
        /patchset 1.*Git may have pruned it.*cannot be compared/i,
    );
    const store = await readStore((await repoContext(repo.dir)).key);
    assert.deepEqual(store.branches.topic.patchsets[changeId(1)].map(({ number }) => number), [1, 2, 3]);
    assert.equal(store.branches.topic.threads.length, 1);
});

test("drafts stay editable and hidden from the agent until published", async (t) => {
    const repo = topicRepo(t);
    const thread = await addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 1, body: "Typo",
    });
    const [draft] = thread.comments;
    assert.equal(draft.draft, true);
    assert.deepEqual((await listThreads(repo.dir)).threads, []);
    await assert.rejects(reply(repo.dir, { threadId: thread.id, body: "Seen", author: "agent" }), /not found/);

    await editComment(repo.dir, { threadId: thread.id, commentId: draft.id, body: "Typo in hello" });
    await publishDrafts(repo.dir);
    const [published] = (await listThreads(repo.dir)).threads;
    assert.deepEqual(published.comments.map(({ body, draft: isDraft }) => [body, isDraft]), [["Typo in hello", undefined]]);
    await assert.rejects(editComment(repo.dir, { threadId: thread.id, commentId: draft.id, body: "Late" }), /already sent/);

    const answer = await reply(repo.dir, { threadId: thread.id, body: "Will fix", author: "user" });
    await discardComment(repo.dir, { threadId: thread.id, commentId: answer.comments.at(-1).id });
    assert.equal((await listThreads(repo.dir)).threads[0].comments.length, 1);

    const lone = await addThread(repo.dir, {
        change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 2, body: "Never mind",
    });
    await discardComment(repo.dir, { threadId: lone.id, commentId: lone.comments[0].id });
    assert.equal((await getChange(repo.dir, { change: changeId(1) })).threads.length, 1);
});

test("full context applies only to the requested files", async (t) => {
    const repo = topicRepo(t);
    repo.commit(`Edit both\n\nChange-Id: ${changeId(2)}`, {
        "hello.txt": "hello\nworld\n1\n2\n3\n4\n5\n6\n7\n8\nend\n",
        "misc.txt": "misc\n1\n2\n3\n4\n5\n6\n7\n8\nend\n",
    });
    repo.commit(`Touch both ends\n\nChange-Id: ${changeId(3)}`, {
        "hello.txt": "HELLO\nworld\n1\n2\n3\n4\n5\n6\n7\n8\nEND\n",
        "misc.txt": "MISC\n1\n2\n3\n4\n5\n6\n7\n8\nEND\n",
    });
    const change = await getChange(repo.dir, { change: changeId(3), fullFiles: ["misc.txt"] });
    const hunks = Object.fromEntries(change.files.map((file) => [file.path, file.hunks.length]));
    assert.deepEqual(hunks, { [COMMIT_MSG]: 1, "hello.txt": 2, "misc.txt": 1 });
    await assert.rejects(getChange(repo.dir, { change: changeId(3), fullFiles: "misc.txt" }), /fullFiles/);
});

test("without Change-Ids in the project, changes are followed by title", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": "hello\n" });
    const stack = await getStack(repo.dir, { enable: true });
    assert.equal(stack.keys, "title");
    assert.equal(stack.commits[0].change, titleKey("Add greeting"));

    const thread = await addThread(repo.dir, {
        change: titleKey("Add greeting"), patchset: 1, side: "b", path: "hello.txt", line: 1, body: "Say hi",
    });
    await publishDrafts(repo.dir);
    repo.commit("Add greeting\n\nNew body", { "hello.txt": "hi\n" }, "--amend");
    await scheduleRecord(repo.dir);
    let [listed] = (await listThreads(repo.dir)).threads;
    assert.deepEqual([listed.id, listed.latestPatchset, listed.currentSha], [thread.id, 2, repo.git("rev-parse", "HEAD")]);

    repo.git("commit", "-q", "--amend", "-m", "Greet the reader");
    [listed] = (await listThreads(repo.dir)).threads;
    assert.equal(listed.currentSha, null);
});

test("an older commit with the same key isn't tracked and takes comments by SHA", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    const older = repo.commit("Fix typo", { "a.txt": "a\n" });
    repo.commit("Fix typo", { "b.txt": "b\n" });
    const stack = await getStack(repo.dir, { enable: true });
    assert.deepEqual(stack.commits.map(({ change, duplicate, patchset }) => [change, duplicate, patchset]), [
        [titleKey("Fix typo"), false, 1],
        [null, true, null],
    ]);
    const change = await getChange(repo.dir, { sha: older });
    assert.deepEqual([change.change, change.anchors.right], [null, { patchset: null, side: "b" }]);

    const thread = await addThread(repo.dir, { sha: older, patchset: null, side: "b", path: "a.txt", line: 1, body: "Why?" });
    assert.equal(thread.change, older);
    assert.equal((await getChange(repo.dir, { sha: older })).threads.length, 1);
    assert.equal((await getStack(repo.dir)).commits[1].unresolved, 1);
    await assert.rejects(addThread(repo.dir, { sha: repo.git("rev-parse", "main"), side: "b", path: COMMIT_MSG, line: 1, body: "x" }),
        /not an untracked commit/);
});

test("worktrees of one repository share their review data", async (t) => {
    const repo = topicRepo(t);
    const other = `${repo.dir}-wt`;
    repo.git("worktree", "add", "-q", "-b", "other", other, "main");
    t.after(() => rmSync(other, { recursive: true, force: true }));
    assert.equal((await repoContext(other)).key, (await repoContext(repo.dir)).key);
    assert.equal((await repoContext(other)).branch, "other");
});

test("the chosen base is stored per branch and validated", async (t) => {
    const repo = topicRepo(t);
    await setBase(repo.dir, "topic~1");
    const stack = await getStack(repo.dir);
    assert.equal(stack.base.ref, "topic~1");
    assert.equal(stack.base.chosen, true);
    assert.equal(stack.commits.length, 1);
    await assert.rejects(setBase(repo.dir, "--upload-pack=x"), /Invalid base ref/);
    await assert.rejects(setBase(repo.dir, "nope"), /Unknown ref/);
    await setBase(repo.dir, ROOT_BASE);
    const whole = await getStack(repo.dir);
    assert.equal(whole.base, null);
    assert.equal(whole.baseChoice, ROOT_BASE);
    assert.equal(whole.commits.at(-1).subject, "Base");
    await setBase(repo.dir, null);
    assert.equal((await getStack(repo.dir)).base.ref, "main");
});

test("the hand-off prompt points the agent at the review tools", () => {
    const prompt = buildAddressCommentsPrompt([{ root: "/work/app", branch: "topic", unresolved: 3 }, { root: "/work/lib", branch: "fix", unresolved: 1 }]);
    assert.match(prompt, /"topic" in \/work\/app \(3 unresolved\)/);
    assert.match(prompt, /"fix" in \/work\/lib \(1 unresolved\)/);
    assert.match(prompt, /review_list_threads/);
    assert.match(prompt, /review_reply/);
});
