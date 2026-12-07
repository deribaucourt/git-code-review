import assert from "node:assert/strict";
import { relative } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { changeId, createRepo, fakeAgent, useCopilotHome } from "../extensions/commit-review/fixtures.mjs";
import { listThreads, reply, scheduleRecord } from "../extensions/commit-review/service.mjs";
import { startServer, stopServer } from "../extensions/commit-review/server.mjs";

test("review a commit in the canvas and see the agent answer", async (t) => {
    useCopilotHome(t);
    const repo = createRepo(t, { changeIds: true });
    repo.git("switch", "-q", "-c", "topic");
    const tail = Array.from({ length: 10 }, (_, index) => `line ${index + 2}\n`).join("");
    repo.commit(`Add greeting\n\nChange-Id: ${changeId(1)}`, { "hello.txt": `hello\n${tail}` });

    const prompts = [];
    const entry = await startServer("ui-test", { workspace: repo.dir, agent: fakeAgent(prompts) });
    t.after(() => stopServer("ui-test"));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(entry.url);

    // The page selects the first commit of the stack.
    await page.getByRole("button", { name: /Add greeting/ }).waitFor();
    const comment = async (line, text) => {
        await page.getByRole("button", { name: `Comment on hello.txt line ${line}`, exact: true }).click();
        await page.getByRole("textbox", { name: "Leave a comment" }).fill(text);
        await page.getByRole("button", { name: "Save" }).click();
    };
    await comment(1, "Capitalise this.");
    await page.getByText("1 open").waitFor();
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("textbox", { name: "Edit draft" }).fill("Capitalize this.");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Capitalize this.").waitFor();
    await comment(2, "Never mind.");
    await page.getByText("2 open").waitFor();
    await page.locator(".review-thread", { hasText: "Never mind." }).getByRole("button", { name: "Discard" }).click();
    await page.getByText("1 open").waitFor();

    // Drafts stay hidden from the agent until they are sent.
    assert.deepEqual((await listThreads(repo.dir)).threads, []);
    const send = page.getByRole("button", { name: /Send 1 comment to agent/ });
    await send.click();
    // The page waits for the agent with the send button grayed out, and Cancel stops waiting.
    const waiting = page.getByRole("status").filter({ hasText: "Waiting for the agent" });
    await waiting.waitFor();
    assert.equal(await page.locator(".review-stack-actions .primary").isDisabled(), true);
    assert.match(prompts[0], /"topic"/);
    await waiting.getByRole("button", { name: "Cancel" }).click();
    await waiting.waitFor({ state: "detached" });
    assert.equal(entry.agent.aborts, 1);
    await page.locator(".review-thread .badge", { hasText: "Draft" }).waitFor({ state: "detached" });
    assert.equal(await page.getByRole("button", { name: "Edit" }).count(), 0);

    const { threads: [thread] } = await listThreads(repo.dir);
    assert.equal(thread.lineText, "hello");
    await reply(repo.dir, { threadId: thread.id, body: "Capitalized.", resolve: true, author: "agent" });
    await page.getByText("Capitalized.").waitFor();
    await page.getByText("1 closed").waitFor();
    assert.equal(await page.getByText("1 open").count(), 0);

    repo.write({ "hello.txt": `Hello\n${tail}` });
    repo.git("commit", "-q", "--amend", "--no-edit");
    await scheduleRecord(repo.dir);
    await page.getByText("PS 2").waitFor();
    await page.locator(".review-compare select").first().selectOption("1");
    await page.locator(".diff-del", { hasText: "hello" }).waitFor();

    const lastLine = page.getByRole("button", { name: "Comment on hello.txt line 11", exact: true });
    assert.equal(await lastLine.count(), 0);
    await page.getByRole("button", { name: "Show all of hello.txt" }).click();
    await lastLine.first().waitFor();
    assert.equal(await page.locator(".review-file").first().evaluate((node) => node.open), true);

    // Commits made outside the agent show up after a reload.
    repo.commit(`Add farewell\n\nChange-Id: ${changeId(2)}`, { "bye.txt": "bye\n" });
    await page.getByRole("button", { name: "Reload the commit stack" }).click();
    await page.getByRole("button", { name: /Add farewell/ }).waitFor();
    const repoSelect = page.getByRole("combobox", { name: "Repository" });
    assert.equal(await repoSelect.inputValue(), repo.dir);

    // Another repository joins the review from its path, relative to the workspace.
    const other = createRepo(t);
    other.git("switch", "-q", "-c", "side");
    other.commit("Add side note", { "note.txt": "note\n" });
    await repoSelect.selectOption({ label: "Select a new git repository…" });
    await page.getByRole("textbox", { name: "Repository path" }).fill(relative(repo.dir, other.dir));
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: /Add side note/ }).waitFor();
    assert.equal(await repoSelect.inputValue(), other.dir);

    // A slow answer for the repository the user just left must not replace the one they switched to.
    let answered;
    const delayed = new Promise((done) => { answered = done; });
    await page.route("**/api/stack", async (route) => {
        if (!route.request().postData().includes(other.dir)) return route.continue();
        const response = await route.fetch();
        setTimeout(() => route.fulfill({ response }).then(answered), 500);
    });
    await page.getByRole("button", { name: "Reload the commit stack" }).click();
    await repoSelect.selectOption(repo.dir);
    await page.getByRole("button", { name: /Add farewell/ }).waitFor();
    await delayed;
    await page.waitForTimeout(100);
    assert.equal(await page.getByRole("button", { name: /Add side note/ }).count(), 0);
    assert.deepEqual(errors, []);
});
