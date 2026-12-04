import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_SEQUENCE_EDITOR: ":",
};

export function changeId(n) {
    return `I${n.toString(16).padStart(40, "0")}`;
}

// A throwaway repository on main with one base commit, removed when the test ends.
// With changeIds, the base commit's AGENTS.md asks for Change-Id trailers, so review follows changes by Change-Id.
export function createRepo(t, { changeIds = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "commit-review-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trimEnd();
    const write = (files) => {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, path)), { recursive: true });
            writeFileSync(join(dir, path), text);
        }
        git("add", "-A");
    };
    const commit = (message, files = {}, ...flags) => {
        write(files);
        git("commit", "-q", "--allow-empty", ...flags, "-m", message);
        return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    commit("Base", { "README.md": "base\n", ...(changeIds && { "AGENTS.md": "End every commit message with a Change-Id trailer.\n" }) });
    return { dir, git, write, commit };
}

// Points the review store at a throwaway Copilot home for the duration of a test.
export function useCopilotHome(t) {
    const home = mkdtempSync(join(tmpdir(), "commit-review-home-"));
    const previous = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = home;
    t.after(() => {
        if (previous === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = previous;
        rmSync(home, { recursive: true, force: true });
    });
    return home;
}

// Stands in for the session: records prompts and counts aborts. Pass failAbort to act like a session that went away.
export function fakeAgent(prompts, { failAbort = false } = {}) {
    return {
        aborts: 0,
        send: async (prompt) => { prompts.push(prompt); },
        async abort() {
            this.aborts += 1;
            if (failAbort) throw new Error("session ended");
        },
    };
}
