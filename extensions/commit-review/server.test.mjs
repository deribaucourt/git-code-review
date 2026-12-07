import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { changeId, createRepo, fakeAgent, useCopilotHome } from "./fixtures.mjs";
import { COMMIT_MSG } from "./git.mjs";
import { reply } from "./service.mjs";
import { agentIdle, isTrustedRequest, startServer, stopServer } from "./server.mjs";

const fake = { host: "127.0.0.1:54321", origin: "http://127.0.0.1:54321", token: "private-token" };
const authorized = (headers) => isTrustedRequest({ headers: { host: fake.host, "x-commit-review-token": fake.token, ...headers } }, fake);

test("loopback API requires its token and rejects foreign hosts and origins", () => {
    assert.equal(isTrustedRequest({ headers: { host: fake.host } }, fake), false);
    assert.equal(authorized({}), true);
    assert.equal(authorized({ origin: fake.origin, "sec-fetch-site": "same-origin" }), true);
    assert.equal(authorized({ host: "attacker.example" }), false);
    assert.equal(authorized({ origin: "https://attacker.example" }), false);
    assert.equal(authorized({ origin: "null" }), false);
    assert.equal(authorized({ "sec-fetch-site": "cross-site" }), false);
});

function topicRepo(t) {
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": "hello\n" });
    return repo;
}

async function openServer(t, agentOptions) {
    useCopilotHome(t);
    const repo = topicRepo(t);
    const prompts = [];
    const entry = await startServer(`test-${process.hrtime.bigint()}`, { workspace: repo.dir, agent: fakeAgent(prompts, agentOptions) });
    t.after(() => stopServer(entry.instanceId));
    const headers = { "x-commit-review-token": entry.token };
    const post = async (path, body, extra = headers) => {
        const res = await fetch(`${entry.origin}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...extra },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    return { entry, headers, post, prompts, repo };
}

test("review API threads comments and hands them to the agent", async (t) => {
    const { entry, headers, post, prompts, repo } = await openServer(t);
    assert.equal((await post("/api/stack", { enable: true }, {})).status, 403);

    const stack = (await post("/api/stack", { enable: true })).body;
    assert.equal(stack.branch, "topic");
    assert.equal(stack.commits[0].changeId, changeId(1));
    assert.deepEqual((await post("/api/branches", {})).body, ["main", "topic"]);
    assert.equal((await post("/api/send", {})).status, 400);

    const events = await fetch(`${entry.origin}/api/events`, { headers });
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel());

    const created = await post("/api/thread", {
        change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 1, body: "Say hi instead",
    });
    assert.equal(created.status, 200);
    let seen = "";
    while (!seen.includes("event: review")) seen += (await reader.read()).value;

    const draft = { threadId: created.body.id, commentId: created.body.comments[0].id };
    assert.equal((await post("/api/edit", { ...draft, body: "Say hello instead" })).status, 200);
    assert.deepEqual((await post("/api/send", {})).body, { sent: true, published: 1, held: [] });
    assert.match(prompts[0], /"topic"/);
    assert.equal((await post("/api/discard", draft)).status, 400);

    await reply(repo.dir, { threadId: created.body.id, body: "Done", resolve: false, author: "agent" });
    const change = (await post("/api/change", { change: changeId(1) })).body;
    assert.deepEqual(change.threads[0].comments.map((comment) => [comment.author, comment.body]), [["user", "Say hello instead"], ["agent", "Done"]]);
});

test("one Send publishes the comments of every listed repository", async (t) => {
    const { entry, headers, post, prompts, repo } = await openServer(t);
    const other = topicRepo(t);
    const detached = createRepo(t);
    const unborn = createRepo(t);
    unborn.git("symbolic-ref", "HEAD", "refs/heads/unborn");
    assert.equal((await post("/api/repositories/add", { path: "/nonexistent/repo" })).status, 400);
    assert.equal((await post("/api/repositories/add", { path: other.dir })).status, 200);
    await post("/api/repositories/add", { path: detached.dir });
    const added = (await post("/api/repositories/add", { path: unborn.dir })).body;
    assert.deepEqual(added.repositories.map((listed) => listed.root), [repo.dir, other.dir, detached.dir, unborn.dir]);

    assert.equal((await post("/api/stack", {})).status, 400, "several repositories need a choice");
    assert.equal((await post("/api/stack", { repository: "/tmp" })).status, 400);
    const threadIds = [];
    for (const repository of [repo.dir, other.dir]) {
        await post("/api/stack", { repository, enable: true });
        const created = await post("/api/thread", { repository, change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 1, body: "Say hi" });
        assert.equal(created.status, 200);
        threadIds.push(created.body.id);
    }
    assert.equal((await post("/api/stack", { repository: repo.dir })).body.pendingElsewhere, 1);
    const [base] = (await post("/api/stack", { repository: detached.dir, enable: true })).body.commits;
    await post("/api/thread", { repository: detached.dir, change: base.change, patchset: 1, side: "b", path: COMMIT_MSG, line: 1, body: "Why?" });
    detached.git("switch", "-q", "--detach");

    const sent = (await post("/api/send", { repository: repo.dir })).body;
    assert.deepEqual([sent.sent, sent.published], [true, 2]);
    assert.deepEqual(sent.held, [`Not sent from ${detached.dir}: Review needs a checked-out branch, but HEAD is detached.`]);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(repo.dir) && prompts[0].includes(other.dir));
    assert.ok(!prompts[0].includes(detached.dir) && !prompts[0].includes(unborn.dir));

    detached.git("switch", "-q", "main");
    assert.equal((await post("/api/stack", { repository: detached.dir })).body.drafts, 1, "held drafts stay unsent");

    // The page shows one repository but counts the others' threads, so their changes reach it too.
    const events = await fetch(`${entry.origin}/api/events`, { headers });
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel());
    await reply(other.dir, { threadId: threadIds[1], body: "Done", author: "agent" });
    let seen = "";
    while (!seen.includes("event: review")) seen += (await reader.read()).value;
});

test("the page waits for the agent until it goes idle or the user cancels", async (t) => {
    const { entry, post } = await openServer(t, { failAbort: true });
    const comment = () => post("/api/thread", { change: changeId(1), patchset: 1, side: "b", path: "hello.txt", line: 1, body: "Say hi" });
    const waiting = async () => (await post("/api/stack", {})).body.waiting;

    await comment();
    await post("/api/send", {});
    assert.equal(await waiting(), true);
    agentIdle();
    assert.equal(await waiting(), false);

    await comment();
    await post("/api/send", {});
    // The session is gone, so the abort fails, and the page must still stop waiting.
    assert.deepEqual((await post("/api/cancel", {})).body, { aborted: false });
    assert.equal(entry.agent.aborts, 1);
    assert.equal(await waiting(), false);
});

test("review API answers invalid input with 400", async (t) => {
    const { post } = await openServer(t);
    const bad = await post("/api/thread", { change: changeId(1), patchset: 1, side: "c", path: "hello.txt", line: 1, body: "x" });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /side/i);
});

test("closing the canvas does not wait for open connections", { timeout: 5000 }, async (t) => {
    const { entry, headers } = await openServer(t);
    await fetch(`${entry.origin}/api/events`, { headers });
    // A request whose body never finishes keeps its connection busy.
    const pending = httpRequest(`${entry.origin}/api/stack`, { method: "POST", headers: { ...headers, "content-length": "100" } });
    pending.on("error", () => {});
    pending.write("{");
    await new Promise((resolve) => setTimeout(resolve, 50));

    const started = Date.now();
    await stopServer(entry.instanceId);
    assert.ok(Date.now() - started < 1000);
});
