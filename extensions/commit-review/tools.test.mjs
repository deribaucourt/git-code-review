import assert from "node:assert/strict";
import test from "node:test";
import { changeId, createRepo, useCopilotHome } from "./fixtures.mjs";
import { addThread, publishDrafts } from "./service.mjs";
import { createReviewTools } from "./tools.mjs";

test("agent tools read the stack and answer the user's threads", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add file\n\nChange-Id: ${changeId(7)}`, { "file.txt": "content\n" });
    const tools = Object.fromEntries(createReviewTools(() => repo.dir).map((tool) => [tool.name, tool]));

    const stack = JSON.parse(await tools.review_get_stack.handler({}));
    assert.equal(stack.enabled, true);
    assert.deepEqual(stack.commits.map((commit) => [commit.changeId, commit.patchset]), [[changeId(7), 1]]);

    const thread = await addThread(repo.dir, {
        change: changeId(7), patchset: 1, side: "b", path: "file.txt", line: 1, body: "Why?",
    });
    await publishDrafts(repo.dir);
    const listed = JSON.parse(await tools.review_list_threads.handler({}));
    assert.deepEqual(listed.threads.map((item) => [item.id, item.lineText]), [[thread.id, "content"]]);

    const replied = JSON.parse(await tools.review_reply.handler({ threadId: thread.id, body: "Because.", resolve: true }));
    assert.equal(replied.resolved, true);
    assert.deepEqual(replied.comments.map((comment) => comment.author), ["user", "agent"]);
    assert.equal(JSON.parse(await tools.review_list_threads.handler({})).threads.length, 0);
    await assert.rejects(tools.review_reply.handler({ threadId: "missing", body: "x" }), /Thread not found/);
});
