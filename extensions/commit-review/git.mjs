import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

export const COMMIT_MSG = "/COMMIT_MSG";
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const CHANGE_ID = /^I[0-9a-f]{40}$/;
// Every key scheme yields a letter and 40 hex digits, so keys are ref-safe and never clash across schemes.
const CHANGE_KEY = /^[IT][0-9a-f]{40}$/;
const STACK_LIMIT = 200;
const HISTORY_SAMPLE = 200;
const GUIDELINES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".github/copilot-instructions.md", ".github/instructions/"];
const LARGE_OUTPUT = 32 * 1024 * 1024;
// git's %x1f and %x1e: unit and record separators, which can't appear in refs or subjects.
const UNIT = "\x1f";
const RECORD = "\x1e";
const run = promisify(execFile);

// With allowFailure, a failed command resolves with `error` set instead of throwing.
export async function git(cwd, args, { allowFailure = false, maxBuffer = 2 * 1024 * 1024 } = {}) {
    try {
        const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], {
            cwd,
            encoding: "utf8",
            timeout: 15_000,
            maxBuffer,
            windowsHide: true,
        });
        return { stdout: stdout.trimEnd() };
    } catch (error) {
        if (allowFailure) return { stdout: String(error?.stdout || "").trimEnd(), error };
        const detail = String(error?.stderr || error?.message || "command failed").trim();
        throw new Error(`git ${args.join(" ")}: ${detail}`);
    }
}

export async function repoContext(cwd) {
    const { stdout } = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
    const [root, commonDir] = stdout.split(/\r?\n/);
    const head = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
    const realCommonDir = await realpath(commonDir);
    return {
        root,
        commonDir: realCommonDir,
        key: createHash("sha256").update(realCommonDir).digest("hex").slice(0, 16),
        branch: head.error ? null : head.stdout,
    };
}

export function isChangeId(value) {
    return typeof value === "string" && CHANGE_ID.test(value);
}

export function isChangeKey(value) {
    return typeof value === "string" && CHANGE_KEY.test(value);
}

// Gerrit uses the last Change-Id footer when there are several.
const lastChangeId = (trailers) => trailers.split(",").map((value) => value.trim()).filter(isChangeId).at(-1) || null;

export function parseStackRecords(output) {
    return output.split(RECORD).map((record) => record.replace(/^[\r\n]+/, "")).filter(Boolean).map((record) => {
        const [sha, shortSha, parents, subject, trailers = ""] = record.split(UNIT);
        return { sha, shortSha, parents: parents ? parents.split(" ") : [], subject, changeId: lastChangeId(trailers) };
    });
}

// Key schemes: how a change is followed from one rewrite of its commit to the next.
// The project's Change-Id trailers, when it uses them.
export const changeIdKeys = {
    name: "change-id",
    // A commit that lacks the trailer is still followed, by its title.
    keyOf: (commit) => commit.changeId || titleKeys.keyOf(commit),
};

// Best effort for projects without Change-Ids: rewording a title starts a new change.
export const titleKeys = {
    name: "title",
    keyOf: (commit) => `T${createHash("sha1").update(commit.subject).digest("hex")}`,
};

// The project uses Change-Ids when they appear in the history under the stack or in its agent and contributor guidelines.
export async function usesChangeIds(root, base) {
    const [history, guidelines] = await Promise.all([
        git(root, ["log", `--max-count=${HISTORY_SAMPLE}`, "--format=%(trailers:key=Change-Id,valueonly,separator=%x2c)", base || "HEAD", "--"],
            { allowFailure: true }),
        git(root, ["grep", "--quiet", "--untracked", "--ignore-case", "--fixed-strings", "change-id", "--", ...GUIDELINES], { allowFailure: true }),
    ]);
    return history.stdout.split(/[\s,]+/).some(isChangeId) || !guidelines.error;
}

export async function keySchemeFor(root, base) {
    return (await usesChangeIds(root, base)) ? changeIdKeys : titleKeys;
}

// Gives each commit its change key. A key seen on a newer commit leaves the older one untracked, with change null.
export function keyStack(stack, scheme) {
    const seen = new Set();
    return stack.map((commit) => {
        const key = scheme.keyOf(commit);
        const duplicate = seen.has(key);
        seen.add(key);
        return { ...commit, change: duplicate ? null : key, duplicate };
    });
}

// Without a base the stack reaches down to the root commit, capped like any other stack.
export async function listStack(root, base, scheme) {
    const format = ["%H", "%h", "%P", "%s", "%(trailers:key=Change-Id,valueonly,separator=%x2c)"].join("%x1f") + "%x1e";
    const { stdout } = await git(root, [
        "log", "--topo-order", `--max-count=${STACK_LIMIT}`, `--format=${format}`, "HEAD", ...(base ? ["--not", base] : []), "--",
    ]);
    return keyStack(parseStackRecords(stdout), scheme);
}

async function countDivergence(root, ref) {
    const result = await git(root, ["rev-list", "--left-right", "--count", `${ref}...HEAD`, "--"], { allowFailure: true });
    const match = !result.error && /^(\d+)\s+(\d+)$/.exec(result.stdout);
    return match ? { behind: Number(match[1]), ahead: Number(match[2]) } : null;
}

export function branchFromUpstream(upstream, remoteName) {
    if (upstream.startsWith("refs/heads/")) return upstream.slice("refs/heads/".length);
    return upstream.slice(`refs/remotes/${remoteName}/`.length);
}

// Local and remote-tracking branches a stack can land on, without symbolic refs such as origin/HEAD.
export async function listBranches(cwd) {
    const { stdout } = await git(cwd, ["for-each-ref", "--format=%(refname:short)%1f%(symref)", "refs/heads", "refs/remotes"]);
    return stdout.split(/\r?\n/).map((line) => line.split(UNIT)).filter(([name, symref]) => name && !symref).map(([name]) => name);
}

// A stored base that asks for the whole history. Git refuses ':' in ref names, so it can't clash with a branch.
export const ROOT_BASE = ":root";

// The base is where the stack will land, so a same-named upstream is the branch's remote copy, not its base.
export async function resolveBranchRefs(root, branch, chosenBase) {
    const [refsResult, originHead] = await Promise.all([
        git(root, [
            "for-each-ref",
            "--format=%(refname)%1f%(refname:short)%1f%(upstream)%1f%(upstream:short)%1f%(upstream:remotename)",
            "refs/heads", "refs/remotes",
        ]),
        git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { allowFailure: true }),
    ]);
    const refs = refsResult.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const [ref, short, upstream, upstreamShort, remoteName] = line.split(UNIT);
        return { ref, short, upstream, upstreamShort, remoteName, remote: ref.startsWith("refs/remotes/") };
    });
    const shorts = new Set(refs.map((ref) => ref.short));
    const own = refs.find((ref) => ref.ref === `refs/heads/${branch}`);
    const upstream = own?.upstream && shorts.has(own.upstreamShort) ? own : null;
    const remoteCopy = upstream && branchFromUpstream(upstream.upstream, upstream.remoteName) === branch
        ? upstream.upstreamShort
        : null;

    const automaticBase = () => {
        if (upstream && !remoteCopy) return upstream.upstreamShort;
        const originDefault = originHead.stdout.replace(/^refs\/remotes\//, "");
        if (originDefault) return originDefault;
        const remotes = refs.filter((ref) => ref.remote && /\/(?:main|master)$/.test(ref.short));
        return ["origin/main", "origin/master"].find((name) => shorts.has(name)) || remotes[0]?.short
            || ["main", "master"].find((name) => name !== branch && shorts.has(name)) || null;
    };
    let base = null;
    if (chosenBase && chosenBase !== ROOT_BASE) {
        const verified = await git(root, ["rev-parse", "--verify", "--quiet", `${chosenBase}^{commit}`], { allowFailure: true });
        if (!verified.error) base = chosenBase;
    }
    if (!base && chosenBase !== ROOT_BASE) base = automaticBase();

    const [baseDivergence, remoteDivergence] = await Promise.all([
        base ? countDivergence(root, base) : null,
        remoteCopy ? countDivergence(root, remoteCopy) : null,
    ]);
    return {
        base: base && { ref: base, chosen: base === chosenBase, ...baseDivergence },
        remote: remoteCopy && { ref: remoteCopy, ...remoteDivergence },
    };
}

export function patchsetRef(branch, change, number) {
    return `refs/review/${branch}/${change}/${number}`;
}

export function parsePatchsetRefs(output, branch) {
    const prefix = `refs/review/${branch}/`;
    const patchsets = new Map();
    for (const line of output.split(/\r?\n/).filter(Boolean)) {
        const [ref, sha] = line.split(UNIT);
        // The anchored match skips refs of branches nested under this one (feature vs feature/sub).
        const match = ref.startsWith(prefix) && ref.slice(prefix.length).match(/^([IT][0-9a-f]{40})\/(\d+)$/);
        if (!match) continue;
        const list = patchsets.get(match[1]) || [];
        list.push({ number: Number(match[2]), sha });
        patchsets.set(match[1], list);
    }
    for (const list of patchsets.values()) list.sort((a, b) => a.number - b.number);
    return patchsets;
}

export async function readLegacyPatchsets(root) {
    const { stdout } = await git(root, ["for-each-ref", "--format=%(refname)%1f%(objectname)", "refs/review/"]);
    return stdout.split(/\r?\n/).filter(Boolean).flatMap((line) => {
        const [ref, sha] = line.split(UNIT);
        const match = ref.match(/^refs\/review\/(.+)\/([IT][0-9a-f]{40})\/(\d+)$/);
        return match ? [{
            ref,
            branch: match[1],
            change: match[2],
            number: Number(match[3]),
            sha,
        }] : [];
    });
}

export async function deleteLegacyPatchsets(root, refs) {
    for (const { ref, sha } of refs) {
        await git(root, ["update-ref", "-d", ref, sha]);
    }
}

export async function readPatchsets(root, branch) {
    const { stdout } = await git(root, ["for-each-ref", "--format=%(refname)%1f%(objectname)", `refs/review/${branch}/`]);
    return parsePatchsetRefs(stdout, branch);
}

// Creates patchset n+1 for every change whose commit moved. Returns whether anything was recorded.
export async function recordPatchsets(root, branch, stack, patchsets) {
    let recorded = false;
    for (const commit of stack) {
        if (!commit.change) continue;
        const list = patchsets.get(commit.change) || [];
        const latest = list.at(-1);
        if (latest?.sha === commit.sha) continue;
        const number = (latest?.number || 0) + 1;
        await git(root, ["update-ref", "-m", "commit-review: record patchset",
            patchsetRef(branch, commit.change, number), commit.sha, ""]);
        list.push({ number, sha: commit.sha });
        patchsets.set(commit.change, list);
        recorded = true;
    }
    return recorded;
}

export async function parentRevision(root, sha) {
    const parent = await git(root, ["rev-parse", "--verify", "--quiet", `${sha}^`], { allowFailure: true });
    return parent.error ? EMPTY_TREE : parent.stdout;
}

export async function commitMessage(root, sha) {
    return (await git(root, ["log", "-1", "--format=%B", sha, "--"])).stdout;
}

export async function fileLine(root, rev, path, line) {
    if (rev === EMPTY_TREE) return null;
    const result = await git(root, ["cat-file", "-p", `${rev}:${path}`], { allowFailure: true, maxBuffer: LARGE_OUTPUT });
    return result.error ? null : result.stdout.split(/\r?\n/)[line - 1] ?? null;
}

// Fingerprint of a commit's message and patch that ignores line offsets, to spot rebase-only patchsets.
export async function patchFingerprint(root, sha) {
    const { stdout } = await git(root, ["show", "--no-color", "--no-ext-diff", "--format=%B", sha, "--"],
        { maxBuffer: LARGE_OUTPUT });
    const normalized = stdout.split("\n")
        .filter((line) => !line.startsWith("index "))
        .map((line) => line.replace(/^@@ [^@]* @@/, "@@"))
        .join("\n");
    return createHash("sha1").update(normalized).digest("hex");
}

export async function diffRevisions(root, from, to, { fullContext = false, paths = [] } = {}) {
    const { stdout } = await git(root, [
        "diff", "--no-color", "--no-ext-diff", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/",
        `--unified=${fullContext ? 1_000_000 : 3}`, from, to, "--", ...paths.map((path) => `:(literal)${path}`),
    ], { maxBuffer: LARGE_OUTPUT });
    return parseUnifiedDiff(stdout);
}

function stripPrefix(value, prefix) {
    if (value === "/dev/null") return null;
    return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

export function parseUnifiedDiff(output) {
    const files = [];
    let file = null;
    let hunk = null;
    let oldLine = 0;
    let newLine = 0;
    let oldLeft = 0;
    let newLeft = 0;
    for (const line of output.split("\n")) {
        if (hunk && (oldLeft > 0 || newLeft > 0)) {
            const marker = line[0];
            if (marker === "\\") continue;
            const text = line.slice(1);
            if (marker === "+") {
                hunk.rows.push({ type: "add", old: null, new: newLine++, text });
                newLeft--;
            } else if (marker === "-") {
                hunk.rows.push({ type: "del", old: oldLine++, new: null, text });
                oldLeft--;
            } else {
                hunk.rows.push({ type: "ctx", old: oldLine++, new: newLine++, text });
                oldLeft--;
                newLeft--;
            }
            continue;
        }
        if (line.startsWith("diff --git ")) {
            const header = line.slice("diff --git ".length);
            // The header is unambiguous only when both sides name the same path; later lines refine it.
            const samePath = header.slice(2, (header.length - 1) / 2);
            file = { path: samePath, oldPath: samePath, status: "M", binary: false, hunks: [] };
            files.push(file);
            hunk = null;
            continue;
        }
        if (!file) continue;
        const range = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (range) {
            oldLine = Number(range[1]);
            oldLeft = range[2] === undefined ? 1 : Number(range[2]);
            newLine = Number(range[3]);
            newLeft = range[4] === undefined ? 1 : Number(range[4]);
            hunk = { header: line, rows: [] };
            file.hunks.push(hunk);
        } else if (line.startsWith("new file mode")) file.status = "A";
        else if (line.startsWith("deleted file mode")) file.status = "D";
        else if (line.startsWith("rename from ")) {
            file.oldPath = line.slice("rename from ".length);
            file.status = "R";
        } else if (line.startsWith("rename to ")) file.path = line.slice("rename to ".length);
        else if (line.startsWith("Binary files ")) file.binary = true;
        else if (line.startsWith("--- ")) file.oldPath = stripPrefix(line.slice(4), "a/");
        else if (line.startsWith("+++ ")) file.path = stripPrefix(line.slice(4), "b/");
    }
    for (const entry of files) {
        if (entry.status === "A") entry.oldPath = null;
        entry.path ??= entry.oldPath;
    }
    return files;
}

// Line diff for commit messages, which are too small to warrant a git round trip.
export function diffLines(before, after) {
    const a = before ? before.split("\n") : [];
    const b = after ? after.split("\n") : [];
    const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
    }
    const rows = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
            rows.push({ type: "ctx", old: ++i, new: ++j, text: a[i - 1] });
        } else if (j < b.length && (i >= a.length || lengths[i][j + 1] >= lengths[i + 1][j])) {
            rows.push({ type: "add", old: null, new: ++j, text: b[j - 1] });
        } else {
            rows.push({ type: "del", old: ++i, new: null, text: a[i - 1] });
        }
    }
    return rows;
}
