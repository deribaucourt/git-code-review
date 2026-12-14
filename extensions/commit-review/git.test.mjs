import assert from "node:assert/strict";
import test from "node:test";
import { changeId, createRepo } from "./fixtures.mjs";
import * as gitModule from "./git.mjs";
import {
    changeIdKeys,
    diffLines,
    diffRevisions,
    keyStack,
    listBranches,
    listStack,
    parsePatchsetRefs,
    parseStackRecords,
    parseUnifiedDiff,
    patchFingerprint,
    readPatchsets,
    recordPatchsets,
    resolveBranchRefs,
    titleKeys,
    usesChangeIds,
} from "./git.mjs";

test("parses modified, added, deleted, renamed and binary files with line numbers", () => {
    const files = parseUnifiedDiff([
        "diff --git a/src/app.js b/src/app.js",
        "index 1111111..2222222 100644",
        "--- a/src/app.js",
        "+++ b/src/app.js",
        "@@ -1,3 +1,3 @@ header",
        " keep",
        "--- looks like a header",
        "+++ also not a header",
        " tail",
        "\\ No newline at end of file",
        "diff --git a/new.txt b/new.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/new.txt",
        "@@ -0,0 +1 @@",
        "+hello",
        "diff --git a/gone.txt b/gone.txt",
        "deleted file mode 100644",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "diff --git a/old name.txt b/new name.txt",
        "similarity index 100%",
        "rename from old name.txt",
        "rename to new name.txt",
        "diff --git a/logo.png b/logo.png",
        "Binary files a/logo.png and b/logo.png differ",
    ].join("\n"));

    assert.deepEqual(files.map(({ path, oldPath, status, binary }) => ({ path, oldPath, status, binary })), [
        { path: "src/app.js", oldPath: "src/app.js", status: "M", binary: false },
        { path: "new.txt", oldPath: null, status: "A", binary: false },
        { path: "gone.txt", oldPath: "gone.txt", status: "D", binary: false },
        { path: "new name.txt", oldPath: "old name.txt", status: "R", binary: false },
        { path: "logo.png", oldPath: "logo.png", status: "M", binary: true },
    ]);
    assert.deepEqual(files[0].hunks[0].rows, [
        { type: "ctx", old: 1, new: 1, text: "keep" },
        { type: "del", old: 2, new: null, text: "-- looks like a header" },
        { type: "add", old: null, new: 2, text: "++ also not a header" },
        { type: "ctx", old: 3, new: 3, text: "tail" },
    ]);
    assert.deepEqual(files[1].hunks[0].rows, [{ type: "add", old: null, new: 1, text: "hello" }]);
});

test("diffs commit messages line by line", () => {
    assert.deepEqual(diffLines("Subject\n\nOld body", "Subject\n\nNew body\nMore"), [
        { type: "ctx", old: 1, new: 1, text: "Subject" },
        { type: "ctx", old: 2, new: 2, text: "" },
        { type: "add", old: null, new: 3, text: "New body" },
        { type: "add", old: null, new: 4, text: "More" },
        { type: "del", old: 3, new: null, text: "Old body" },
    ]);
    assert.deepEqual(diffLines("", "Only"), [{ type: "add", old: null, new: 1, text: "Only" }]);
});

test("keys commits by Change-Id or by title, and leaves older duplicates untracked", () => {
    const record = (sha, subject, trailers) => [sha, sha.slice(0, 7), "p", subject, trailers].join("\x1f") + "\x1e";
    const stack = parseStackRecords([
        record("c".repeat(40), "Fix", `${changeId(1)},${changeId(2)}`),
        record("b".repeat(40), "Fix", "Ibad"),
        record("a".repeat(40), "Add", changeId(2)),
    ].join("\n"));
    assert.deepEqual(stack.map((commit) => commit.changeId), [changeId(2), null, changeId(2)]);
    const title = (subject) => titleKeys.keyOf({ subject });
    assert.match(title("Fix"), /^T[0-9a-f]{40}$/);
    assert.deepEqual(keyStack(stack, changeIdKeys).map(({ change, duplicate }) => [change, duplicate]), [
        [changeId(2), false],
        [title("Fix"), false],
        [null, true],
    ]);
    assert.deepEqual(keyStack(stack, titleKeys).map(({ change, duplicate }) => [change, duplicate]), [
        [title("Fix"), false],
        [null, true],
        [title("Add"), false],
    ]);
});

test("detects Change-Ids in the base history or the agent and contributor guidelines", async (t) => {
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    assert.equal(await usesChangeIds(repo.dir, "main"), false, "the stack's own commits don't count");
    assert.equal(await usesChangeIds(repo.dir, null), true, "without a base the whole history counts");

    repo.write({ ".github/copilot-instructions.md": "Keep the change-id trailer.\n" });
    assert.equal(await usesChangeIds(repo.dir, "main"), true);
    repo.git("rm", "-q", "--cached", ".github/copilot-instructions.md");
    assert.equal(await usesChangeIds(repo.dir, "main"), true, "untracked guidelines count too");
    repo.git("clean", "-q", "-f");

    repo.git("switch", "-q", "main");
    repo.commit(`Old change\n\nChange-Id: ${changeId(2)}`);
    repo.git("switch", "-q", "topic");
    assert.equal(await usesChangeIds(repo.dir, "main"), true);
});

test("patchset refs of nested branch names stay separate", () => {
    const line = (ref, sha) => `${ref}\x1f${sha}`;
    const patchsets = parsePatchsetRefs([
        line(`refs/review/topic/${changeId(1)}/2`, "b"),
        line(`refs/review/topic/${changeId(1)}/1`, "a"),
        line(`refs/review/topic/sub/${changeId(1)}/1`, "x"),
        line(`refs/review/topic/T${"f".repeat(40)}/1`, "c"),
        line(`refs/review/topic/Inot-a-key/1`, "d"),
    ].join("\n"), "topic");
    assert.deepEqual([...patchsets], [
        [changeId(1), [{ number: 1, sha: "a" }, { number: 2, sha: "b" }]],
        [`T${"f".repeat(40)}`, [{ number: 1, sha: "c" }]],
    ]);
});

test("reads legacy patchset refs across nested branch names", async (t) => {
    const repo = createRepo(t);
    const sha = repo.git("rev-parse", "HEAD");
    repo.git("update-ref", `refs/review/topic/${changeId(1)}/1`, sha);
    repo.git("update-ref", `refs/review/topic/sub/${changeId(2)}/2`, sha);

    const legacy = await gitModule.readLegacyPatchsets(repo.dir);
    assert.deepEqual(legacy.map(({ branch, change, number, sha: commitSha }) => [branch, change, number, commitSha]), [
        ["topic", changeId(1), 1, sha],
        ["topic/sub", changeId(2), 2, sha],
    ]);
});

test("records a new patchset only when a change's commit moves, and keeps it through gc", async (t) => {
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    repo.commit(`Add two\n\nChange-Id: ${changeId(2)}`, { "two.txt": "2\n" });

    const record = async () => {
        const stack = await listStack(repo.dir, "main", changeIdKeys);
        const patchsets = await readPatchsets(repo.dir, "topic");
        return { recorded: await recordPatchsets(repo.dir, "topic", stack, patchsets), patchsets };
    };
    const first = await record();
    assert.equal(first.recorded, true);
    assert.deepEqual([...first.patchsets.values()].map((list) => list.length), [1, 1]);
    assert.equal((await record()).recorded, false);

    const ps1 = repo.git("rev-parse", "HEAD");
    repo.commit(`Add two, amended\n\nChange-Id: ${changeId(2)}`, { "two.txt": "2b\n" }, "--amend");
    const { patchsets } = await record();
    assert.deepEqual(patchsets.get(changeId(2)).map((ps) => ps.number), [1, 2]);
    assert.deepEqual(patchsets.get(changeId(1)).map((ps) => ps.number), [1]);

    repo.git("reflog", "expire", "--expire=now", "--all");
    repo.git("gc", "-q", "--prune=now");
    assert.equal(repo.git("cat-file", "-t", ps1), "commit");
});

test("spots rebase-only patchsets by fingerprint", async (t) => {
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    const before = repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "1\n" });
    repo.git("switch", "-q", "main");
    repo.commit("Unrelated", { "other.txt": "x\n" });
    repo.git("switch", "-q", "topic");
    repo.git("rebase", "-q", "main");
    const after = repo.git("rev-parse", "HEAD");
    assert.notEqual(before, after);
    assert.equal(await patchFingerprint(repo.dir, before), await patchFingerprint(repo.dir, after));
    repo.commit(`Add one\n\nChange-Id: ${changeId(1)}`, { "one.txt": "2\n" }, "--amend");
    assert.notEqual(await patchFingerprint(repo.dir, after), await patchFingerprint(repo.dir, repo.git("rev-parse", "HEAD")));
});

test("diffs two revisions with full context on request", async (t) => {
    const repo = createRepo(t);
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    const from = repo.commit("Many lines", { "file.txt": `${lines.join("\n")}\n` });
    lines[10] = "changed";
    const to = repo.commit("Change one", { "file.txt": `${lines.join("\n")}\n` });
    const [short] = await diffRevisions(repo.dir, from, to);
    const [full] = await diffRevisions(repo.dir, from, to, { fullContext: true });
    assert.equal(short.hunks[0].rows.length, 8);
    assert.equal(full.hunks[0].rows.length, 21);
});

test("base skips a same-named upstream, then honours the user's choice", async (t) => {
    const repo = createRepo(t);
    const base = repo.git("rev-parse", "HEAD");
    repo.git("update-ref", "refs/remotes/origin/main", base);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit("Pushed", { "a.txt": "a\n" });
    repo.git("update-ref", "refs/remotes/origin/topic", "HEAD");
    repo.commit("Local", { "b.txt": "b\n" });
    repo.git("remote", "add", "origin", repo.dir);
    repo.git("config", "branch.topic.remote", "origin");
    repo.git("config", "branch.topic.merge", "refs/heads/topic");

    assert.deepEqual(await resolveBranchRefs(repo.dir, "topic", null), {
        base: { ref: "origin/main", chosen: false, ahead: 2, behind: 0 },
        remote: { ref: "origin/topic", ahead: 1, behind: 0 },
    });
    assert.equal((await resolveBranchRefs(repo.dir, "topic", "origin/topic")).base.ref, "origin/topic");
    assert.equal((await resolveBranchRefs(repo.dir, "topic", "no/such/ref")).base.ref, "origin/main");

    repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    assert.deepEqual(await listBranches(repo.dir), ["main", "topic", "origin/main", "origin/topic"]);
});

test("base falls back to local main without remotes", async (t) => {
    const repo = createRepo(t);
    repo.git("switch", "-q", "-c", "topic");
    repo.commit("Work", { "a.txt": "a\n" });
    const { base, remote } = await resolveBranchRefs(repo.dir, "topic", null);
    assert.equal(base.ref, "main");
    assert.equal(base.ahead, 1);
    assert.equal(remote, null);
});
