import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRepo, useCopilotHome } from "./fixtures.mjs";
import { ReviewInputError } from "./service.mjs";
import { addRepository, listRepositories, resolveRepository } from "./workspace.mjs";

const labels = async (workspace) => (await listRepositories(workspace)).map((repository) => repository.label);

function tempDir(t) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "commit-review-ws-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test("lists the workspace repository and the ones added to it, once each", async (t) => {
    useCopilotHome(t);
    const workspace = createRepo(t).dir;
    const sub = join(workspace, "sub");
    mkdirSync(join(sub, "dir"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", sub]);
    assert.deepEqual(await labels(workspace), ["."]);

    assert.deepEqual(await addRepository(workspace, "sub"), { root: sub });
    await addRepository(workspace, join(sub, "dir"));
    assert.deepEqual(await labels(workspace), [".", "sub"]);
    assert.equal((await listRepositories(workspace))[0].branch, "main");

    await assert.rejects(addRepository(workspace, "missing"), ReviewInputError);
    await assert.rejects(addRepository(workspace, tempDir(t)), /not a git repository/);
    assert.deepEqual(await labels(workspace), [".", "sub"]);
});

test("only resolves listed repositories, and needs a choice when there are several", async (t) => {
    useCopilotHome(t);
    const workspace = tempDir(t);
    assert.deepEqual(await labels(workspace), []);
    await assert.rejects(resolveRepository(workspace), /Add a git repository/);

    const one = createRepo(t).dir;
    await addRepository(workspace, one);
    assert.equal(await resolveRepository(workspace), realpathSync(one));
    await assert.rejects(resolveRepository(workspace, tmpdir()), ReviewInputError);

    const two = createRepo(t).dir;
    await addRepository(workspace, two);
    await assert.rejects(resolveRepository(workspace), (error) => error.message.includes(realpathSync(one)) && error.message.includes(realpathSync(two)));
    assert.equal(await resolveRepository(workspace, realpathSync(two)), realpathSync(two));
});
