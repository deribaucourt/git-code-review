import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { useCopilotHome } from "./fixtures.mjs";
import { readStore, storePath, updateStore } from "./store.mjs";

test("keeps review data in the Copilot extension data directory", (t) => {
    const home = useCopilotHome(t);
    assert.equal(storePath("abc"), join(home, "extension-data", "commit-review", "reviews", "abc.json"));
});

test("serializes concurrent updates without losing any and leaves no temporary files", async (t) => {
    useCopilotHome(t);
    assert.deepEqual((await readStore("repo")).branches, {});
    await Promise.all(Array.from({ length: 10 }, (_, index) => updateStore("repo", (data) => {
        data.branches.topic ??= { base: null, threads: [] };
        data.branches.topic.threads.push({ id: String(index) });
    })));
    assert.equal((await readStore("repo")).branches.topic.threads.length, 10);
    assert.deepEqual(readdirSync(dirname(storePath("repo"))), ["repo.json"]);
});

test("refuses to read or overwrite a corrupt or foreign file", async (t) => {
    useCopilotHome(t);
    const path = storePath("repo");
    mkdirSync(dirname(path), { recursive: true });
    for (const content of ["{not json", JSON.stringify({ format: "other", version: 1, branches: {} })]) {
        writeFileSync(path, content);
        await assert.rejects(readStore("repo"), /left untouched/);
        await assert.rejects(updateStore("repo", () => {}), /left untouched/);
        assert.equal(readFileSync(path, "utf8"), content);
    }
});

test("upgrades version 1 review files and initializes patchsets", async (t) => {
    useCopilotHome(t);
    const path = storePath("repo");
    mkdirSync(dirname(path), { recursive: true });
    const threads = [{ id: "a", changeId: "I1", commit: null }, { id: "b", changeId: null, commit: "f00" }];
    writeFileSync(path, JSON.stringify({ format: "commit-review", version: 1, branches: { topic: { base: null, threads } } }));
    const data = await readStore("repo");
    assert.equal(data.version, 3);
    assert.deepEqual(data.branches.topic, {
        base: null,
        threads: [{ id: "a", change: "I1" }, { id: "b", change: "f00" }],
        patchsets: {},
    });
});

test("upgrades version 2 review files and preserves their threads", async (t) => {
    useCopilotHome(t);
    const path = storePath("repo");
    mkdirSync(dirname(path), { recursive: true });
    const branch = { base: "main", threads: [{ id: "t", change: "T1" }] };
    writeFileSync(path, JSON.stringify({ format: "commit-review", version: 2, branches: { topic: branch } }));
    const data = await readStore("repo");
    assert.equal(data.version, 3);
    assert.deepEqual(data.branches.topic, { ...branch, patchsets: {} });
});

test("rejects version 2 files without branches without changing them", async (t) => {
    useCopilotHome(t);
    const path = storePath("repo");
    mkdirSync(dirname(path), { recursive: true });
    const content = JSON.stringify({ format: "commit-review", version: 2 });
    writeFileSync(path, content);

    await assert.rejects(readStore("repo"), /left untouched/);
    assert.equal(readFileSync(path, "utf8"), content);
});
