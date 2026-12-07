import assert from "node:assert/strict";
import test from "node:test";
import { changeId, createRepo, useCopilotHome } from "./fixtures.mjs";
import { addThread, publishDrafts } from "./service.mjs";
import { createReviewTools } from "./tools.mjs";
import { addRepository } from "./workspace.mjs";

test("agent tools read the stack and answer the user's threads", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add file\n\nChange-Id: ${changeId(7)}`, { "file.txt": "content\n" });
    const tools = Object.fromEntries(createReviewTools(() => repo.dir).map((tool) => [tool.name, tool]));

    const { repositories: [stack] } = JSON.parse(await tools.review_get_stack.handler({}));
    assert.equal(stack.repository, repo.dir);
    assert.equal(stack.enabled, true);
    assert.deepEqual(stack.commits.map((commit) => [commit.changeId, commit.patchset]), [[changeId(7), 1]]);

    const thread = await addThread(repo.dir, {
        change: changeId(7), patchset: 1, side: "b", path: "file.txt", line: 1, body: "Why?",
    });
    await publishDrafts(repo.dir);
    const { repositories: [listed] } = JSON.parse(await tools.review_list_threads.handler({}));
    assert.deepEqual(listed.threads.map((item) => [item.id, item.lineText]), [[thread.id, "content"]]);

    const replied = JSON.parse(await tools.review_reply.handler({ threadId: thread.id, body: "Because.", resolve: true }));
    assert.equal(replied.resolved, true);
    assert.deepEqual(replied.comments.map((comment) => comment.author), ["user", "agent"]);
    assert.equal(JSON.parse(await tools.review_list_threads.handler({ repository: repo.dir })).threads.length, 0);
    await assert.rejects(tools.review_reply.handler({ threadId: "missing", body: "x" }), /Thread not found/);
});

test("agent tools cover every repository of the workspace", async (t) => {
    useCopilotHome(t);
    const repos = ["app", "lib"].map((name, index) => {
        const repo = createRepo(t, { changeIds: true });
        repo.git("switch", "-q", "-c", name);
        repo.commit(`Change ${name}\n\nChange-Id: ${changeId(index + 1)}`, { [`${name}.txt`]: "content\n" });
        return repo;
    });
    const [app, lib] = repos;
    await addRepository(app.dir, lib.dir);
    const tools = Object.fromEntries(createReviewTools(() => app.dir).map((tool) => [tool.name, tool]));

    const stacks = JSON.parse(await tools.review_get_stack.handler({}));
    assert.deepEqual(stacks.repositories.map((stack) => [stack.repository, stack.branch]), [[app.dir, "app"], [lib.dir, "lib"]]);
    const single = JSON.parse(await tools.review_get_stack.handler({ repository: lib.dir }));
    assert.equal(single.branch, "lib");

    const thread = await addThread(lib.dir, { change: changeId(2), patchset: 1, side: "b", path: "lib.txt", line: 1, body: "Why?" });
    await publishDrafts(lib.dir);
    const listed = JSON.parse(await tools.review_list_threads.handler({}));
    assert.deepEqual(listed.repositories.map((entry) => [entry.repository, entry.threads.length]), [[app.dir, 0], [lib.dir, 1]]);

    await assert.rejects(tools.review_reply.handler({ threadId: thread.id, body: "Done" }), (error) => error.message.includes(app.dir) && error.message.includes(lib.dir));
    const replied = JSON.parse(await tools.review_reply.handler({ repository: lib.dir, threadId: thread.id, body: "Done", resolve: true }));
    assert.equal(replied.resolved, true);
});
