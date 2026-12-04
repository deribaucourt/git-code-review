import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { changeId, createRepo, fakeAgent, useCopilotHome } from "./fixtures.mjs";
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

async function openServer(t, agentOptions) {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": "hello\n" });
    const prompts = [];
    const entry = await startServer(`test-${process.hrtime.bigint()}`, { cwd: repo.dir, agent: fakeAgent(prompts, agentOptions) });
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
    return { entry, headers, post, prompts };
}

test("review API threads comments and hands them to the agent", async (t) => {
    const { entry, headers, post, prompts } = await openServer(t);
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
    assert.deepEqual((await post("/api/send", {})).body, { sent: true, published: 1 });
    assert.match(prompts[0], /"topic"/);
    assert.equal((await post("/api/discard", draft)).status, 400);

    await reply(entry.cwd, { threadId: created.body.id, body: "Done", resolve: false, author: "agent" });
    const change = (await post("/api/change", { change: changeId(1) })).body;
    assert.deepEqual(change.threads[0].comments.map((comment) => [comment.author, comment.body]), [["user", "Say hello instead"], ["agent", "Done"]]);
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
