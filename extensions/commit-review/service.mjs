import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
    COMMIT_MSG,
    commitMessage,
    deleteLegacyPatchsets,
    diffLines,
    diffRevisions,
    fileLine,
    git,
    hasCommit,
    isChangeId,
    isChangeKey,
    keySchemeFor,
    listStack,
    parentRevision,
    patchFingerprint,
    readLegacyPatchsets,
    recordPatchsets,
    repoContext,
    ROOT_BASE,
    resolveBranchRefs,
} from "./git.mjs";
import { readStore, serialized, updateStore } from "./store.mjs";

const BODY_LIMIT = 16 * 1024;
const RECORD_DELAY_MS = 250;
const scheduledRecords = new Map();

// Emits "change" with the repository key whenever patchsets or threads change.
export const reviewEvents = new EventEmitter();

export class ReviewInputError extends Error {}

function check(condition, message) {
    if (!condition) throw new ReviewInputError(message);
}

function cleanBody(body, optional = false) {
    const text = typeof body === "string" ? body.trim() : "";
    check(optional || text, "A comment needs some text.");
    check(text.length <= BODY_LIMIT, "Comments are limited to 16 KiB.");
    return text;
}

function changed(context) {
    reviewEvents.emit("change", { key: context.key });
}

const newComment = (author, body) => ({ id: randomUUID(), author, body, at: new Date().toISOString(), ...(author === "user" && { draft: true }) });

// The agent sees only what the user sent; a thread made of drafts doesn't exist for it yet.
function agentView(thread) {
    const comments = thread.comments.filter((comment) => !comment.draft);
    return comments.length ? { ...thread, comments } : null;
}

async function requireBranch(cwd) {
    const context = await repoContext(cwd);
    check(context.branch, "Review needs a checked-out branch, but HEAD is detached.");
    return context;
}

export async function migrateLegacyPatchsets(root, repositoryKey) {
    return serialized(`migration:${repositoryKey}`, async () => {
        const existing = await readStore(repositoryKey);
        const legacy = await readLegacyPatchsets(root);
        if (existing.legacyPatchsetsMigrated) {
            if (legacy.length) await deleteLegacyPatchsets(root, legacy);
            return 0;
        }
        if (!legacy.length && !Object.keys(existing.branches).length) return 0;
        await updateStore(repositoryKey, (data) => {
            for (const { branch: name, change, number, sha } of legacy) {
                const branch = (data.branches[name] ??= { base: null, threads: [], patchsets: {} });
                branch.patchsets ??= {};
                const versions = branch.patchsets[change] ??= [];
                if (!versions.some((version) => version.number === number)) {
                    versions.push({ number, sha });
                    versions.sort((a, b) => a.number - b.number);
                }
            }
            data.legacyPatchsetsMigrated = true;
        });
        if (legacy.length) await deleteLegacyPatchsets(root, legacy);
        return legacy.length;
    });
}

// Resolves the branch's stack and records new patchsets when review is enabled for the branch.
async function syncStack(cwd, { enable = false, recordOnly = false } = {}) {
    const context = recordOnly ? await repoContext(cwd) : await requireBranch(cwd);
    if (!context.branch) return null;
    if (await migrateLegacyPatchsets(context.root, context.key)) changed(context);
    let entry = (await readStore(context.key)).branches[context.branch];
    if (!entry && recordOnly) return null;
    if (!entry && enable) {
        entry = await updateStore(context.key, (data) => {
            data.legacyPatchsetsMigrated = true;
            return (data.branches[context.branch] ??= { base: null, threads: [], patchsets: {} });
        });
    }
    const refs = await resolveBranchRefs(context.root, context.branch, entry?.base);
    const scheme = await keySchemeFor(context.root, refs.base?.ref);
    const stack = await listStack(context.root, refs.base?.ref, scheme);
    const patchsets = entry
        ? await serialized(`record:${context.key}`, async () => {
            const { patchsets: current, recorded } = await updateStore(context.key, (data) => {
                const branch = data.branches[context.branch];
                branch.patchsets ??= {};
                const current = new Map(Object.entries(branch.patchsets));
                const recorded = recordPatchsets(stack, current);
                branch.patchsets = Object.fromEntries(current);
                return { patchsets: current, recorded };
            });
            if (recorded) changed(context);
            return current;
        })
        : new Map();
    return { context, entry, refs, scheme, stack, patchsets };
}

// Coalesces bursts of agent tool calls into one recording pass per working directory.
export function scheduleRecord(cwd) {
    if (!scheduledRecords.has(cwd)) {
        scheduledRecords.set(cwd, new Promise((resolve) => setTimeout(resolve, RECORD_DELAY_MS)).then(() => {
            scheduledRecords.delete(cwd);
            return syncStack(cwd, { recordOnly: true });
        }));
    }
    return scheduledRecords.get(cwd);
}

// Threads follow a commit by its change key. An untracked commit can only hold threads by
// its SHA, and they lose the commit as soon as it is rewritten.
const commitKey = (commit) => commit.change || commit.sha;

function latestPatchset(patchsets, change) {
    return change ? patchsets.get(change)?.at(-1)?.number ?? null : null;
}

export async function getStack(cwd, { enable = false } = {}) {
    const { context, entry, refs, scheme, stack, patchsets } = await syncStack(cwd, { enable });
    const counts = { unresolved: new Map(), resolved: new Map() };
    let drafts = 0;
    for (const thread of entry?.threads || []) {
        drafts += thread.comments.filter((comment) => comment.draft).length;
        const map = thread.resolved ? counts.resolved : counts.unresolved;
        map.set(thread.change, (map.get(thread.change) || 0) + 1);
    }
    return {
        enabled: Boolean(entry),
        root: context.root,
        branch: context.branch,
        base: refs.base,
        baseChoice: entry?.base ?? null,
        remote: refs.remote,
        keys: scheme.name,
        drafts,
        commits: stack.map((commit) => ({
            sha: commit.sha,
            shortSha: commit.shortSha,
            subject: commit.subject,
            changeId: commit.changeId,
            change: commit.change,
            duplicate: commit.duplicate,
            patchset: latestPatchset(patchsets, commit.change),
            unresolved: counts.unresolved.get(commitKey(commit)) || 0,
            resolved: counts.resolved.get(commitKey(commit)) || 0,
        })),
    };
}

// Expands the requested files to their whole content and keeps the usual context for the rest.
async function diffWithFullFiles(root, from, to, fullFiles) {
    const [files, full] = await Promise.all([
        diffRevisions(root, from, to),
        fullFiles.length ? diffRevisions(root, from, to, { fullContext: true, paths: fullFiles }) : [],
    ]);
    const fullByPath = new Map(full.map((file) => [file.path, file]));
    return files.map((file) => fullByPath.get(file.path) || file);
}

export async function getChange(cwd, { change, sha, base = "parent", patchset, fullFiles = [] } = {}) {
    check(isChangeKey(change) || (typeof sha === "string" && /^[0-9a-f]{7,40}$/i.test(sha)), "Give a change key or a commit SHA.");
    check(Array.isArray(fullFiles) && fullFiles.every((path) => typeof path === "string" && path && path.length <= 4096),
        "fullFiles must be a list of paths.");
    const { context, entry, stack, patchsets } = await syncStack(cwd, { enable: true });
    const commit = stack.find((candidate) => change ? candidate.change === change : candidate.sha.startsWith(sha.toLowerCase()));
    const id = change || commit?.change || null;
    const recorded = id ? patchsets.get(id) : null;
    check(recorded?.length || commit, "That change is not in the review stack.");
    const revisions = recorded?.length ? recorded : [{ number: null, sha: commit.sha }];
    const shown = revisions.find((revision) => revision.number === patchset) || revisions.at(-1);
    const baseRevision = base === "parent" ? null : revisions.find((revision) => revision.number === base && revision !== shown) || null;
    const root = context.root;
    const available = await Promise.all(revisions.map((revision) => hasCommit(root, revision.sha)));
    const unavailableMessage = (revision) =>
        `Patchset ${revision.number ?? "current"}'s commit is no longer available. Git may have pruned it after its reflog expired, so this patchset cannot be compared.`;
    if (!available[revisions.indexOf(shown)]) throw new ReviewInputError(unavailableMessage(shown));
    if (baseRevision && !available[revisions.indexOf(baseRevision)]) throw new ReviewInputError(unavailableMessage(baseRevision));

    const [files, message, baseMessage, fingerprints] = await Promise.all([
        parentRevision(root, shown.sha).then((parent) => diffWithFullFiles(root, baseRevision?.sha || parent, shown.sha, fullFiles)),
        commitMessage(root, shown.sha),
        baseRevision ? commitMessage(root, baseRevision.sha) : "",
        Promise.all(revisions.map((revision, index) =>
            revision.number && available[index] ? patchFingerprint(root, revision.sha) : null)),
    ]);
    const messageFile = {
        path: COMMIT_MSG,
        oldPath: COMMIT_MSG,
        status: "M",
        binary: false,
        hunks: [{ header: "", rows: diffLines(baseMessage, message) }],
    };
    return {
        change: id,
        // Under the Change-Id scheme, a key that is a Change-Id is the commit's trailer.
        changeId: isChangeId(id) ? id : null,
        sha: shown.sha,
        subject: message.split("\n")[0],
        inStack: Boolean(commit),
        patchsets: revisions.map((revision, index) => ({
            ...revision,
            rebaseOnly: index > 0 && fingerprints[index] !== null && fingerprints[index - 1] !== null
                && fingerprints[index] === fingerprints[index - 1],
        })),
        shown: shown.number,
        base: baseRevision?.number ?? "parent",
        // Which stored threads belong on each side of this comparison.
        anchors: {
            right: { patchset: shown.number, side: "b" },
            left: baseRevision ? { patchset: baseRevision.number, side: "b" } : { patchset: shown.number, side: "a" },
        },
        files: [messageFile, ...files],
        threads: entry.threads.filter((thread) => thread.change === (id || shown.sha)),
    };
}

export async function addThread(cwd, { change, sha, patchset, side, path, line, body }) {
    check(isChangeKey(change) || (typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha)), "Give a change key or a full commit SHA.");
    check(side === "a" || side === "b", "Side must be \"a\" or \"b\".");
    check(typeof path === "string" && path && path.length <= 4096, "A file path is required.");
    check(Number.isInteger(line) && line > 0, "Line must be a positive integer.");
    const text = cleanBody(body);
    const { context, stack, patchsets } = await syncStack(cwd, { enable: true });
    const revision = change
        ? patchsets.get(change)?.find((candidate) => candidate.number === patchset)
        : stack.some((commit) => commit.sha === sha && !commit.change) && { number: null, sha };
    check(revision, change ? "That patchset does not exist." : "That commit is not an untracked commit of the review stack.");
    const rev = side === "a" ? await parentRevision(context.root, revision.sha) : revision.sha;
    const lineText = path === COMMIT_MSG
        ? side === "b" ? (await commitMessage(context.root, rev)).split("\n")[line - 1] ?? null : null
        : await fileLine(context.root, rev, path, line);
    check(lineText !== null, "That line does not exist in this patchset.");

    const thread = {
        id: randomUUID(),
        change: change || sha,
        patchset: revision.number,
        side,
        path,
        line,
        lineText,
        resolved: false,
        comments: [newComment("user", text)],
    };
    await updateStore(context.key, (data) => {
        data.branches[context.branch] ??= { base: null, threads: [] };
        data.branches[context.branch].threads.push(thread);
    });
    changed(context);
    return thread;
}

export async function reply(cwd, { threadId, body, resolve, author }) {
    check(typeof threadId === "string" && threadId, "A thread ID is required.");
    check(author === "user" || author === "agent", "Unknown author.");
    check(resolve === undefined || typeof resolve === "boolean", "resolve must be true or false.");
    const text = cleanBody(body, resolve !== undefined);
    const context = await requireBranch(cwd);
    const thread = await updateStore(context.key, (data) => {
        const found = data.branches[context.branch]?.threads.find((candidate) => candidate.id === threadId);
        check(found && (author === "user" || agentView(found)), "Thread not found on this branch.");
        if (text) found.comments.push(newComment(author, text));
        if (resolve !== undefined) found.resolved = resolve;
        return found;
    });
    changed(context);
    return thread;
}

// Applies a change to one of the user's unsent comments.
async function updateDraft(cwd, { threadId, commentId }, mutate) {
    check(typeof threadId === "string" && typeof commentId === "string", "A thread and comment ID are required.");
    const context = await requireBranch(cwd);
    await updateStore(context.key, (data) => {
        const threads = data.branches[context.branch]?.threads || [];
        const thread = threads.find((candidate) => candidate.id === threadId);
        const index = thread ? thread.comments.findIndex((comment) => comment.id === commentId) : -1;
        check(index >= 0, "Comment not found on this branch.");
        check(thread.comments[index].draft, "That comment was already sent to the agent.");
        mutate(thread, index, threads);
    });
    changed(context);
}

export function editComment(cwd, { threadId, commentId, body }) {
    const text = cleanBody(body);
    return updateDraft(cwd, { threadId, commentId }, (thread, index) => {
        thread.comments[index].body = text;
    });
}

export function discardComment(cwd, { threadId, commentId }) {
    return updateDraft(cwd, { threadId, commentId }, (thread, index, threads) => {
        thread.comments.splice(index, 1);
        if (!thread.comments.length) threads.splice(threads.indexOf(thread), 1);
    });
}

// Threads still waiting on the branch: unsent drafts and unresolved conversations.
export async function countUnresolved(cwd) {
    const context = await repoContext(cwd);
    const entry = context.branch && (await readStore(context.key)).branches[context.branch];
    return entry ? entry.threads.filter((thread) => !thread.resolved).length : 0;
}

// Whether any branch of the repository still has drafts or unresolved threads, even when HEAD is detached.
export async function hasWaitingThreads(cwd) {
    const { branches } = await readStore((await repoContext(cwd)).key);
    return Object.values(branches).some((entry) =>
        entry.threads.some((thread) => !thread.resolved || thread.comments.some((comment) => comment.draft)));
}

// Sends every draft on the branch to the agent. Returns how many there were.
export async function publishDrafts(cwd) {
    const context = await requireBranch(cwd);
    const count = await updateStore(context.key, (data) => {
        let published = 0;
        for (const thread of data.branches[context.branch]?.threads || []) {
            for (const comment of thread.comments) {
                if (!comment.draft) continue;
                delete comment.draft;
                published++;
            }
        }
        return published;
    });
    if (count) changed(context);
    return count;
}

export async function listThreads(cwd, { includeResolved = false } = {}) {
    const { context, entry, scheme, stack, patchsets } = await syncStack(cwd, { enable: true });
    return {
        branch: context.branch,
        keys: scheme.name,
        threads: entry.threads.map(agentView).filter((thread) => thread && (includeResolved || !thread.resolved)).map((thread) => {
            const commit = stack.find((candidate) => commitKey(candidate) === thread.change);
            return {
                ...thread,
                currentSha: commit?.sha ?? null,
                currentSubject: commit?.subject ?? null,
                latestPatchset: latestPatchset(patchsets, thread.change),
            };
        }),
    };
}

export async function setBase(cwd, ref) {
    check(ref === null || (typeof ref === "string" && ref && !ref.startsWith("-")), "Invalid base ref.");
    const context = await requireBranch(cwd);
    if (ref && ref !== ROOT_BASE) {
        const verified = await git(context.root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
        check(!verified.error, `Unknown ref: ${ref}`);
    }
    await updateStore(context.key, (data) => {
        (data.branches[context.branch] ??= { base: null, threads: [] }).base = ref;
    });
    changed(context);
}

// targets: [{ root, branch, unresolved }], one per repository with unresolved threads.
export function buildAddressCommentsPrompt(targets) {
    const lines = targets.map(({ root, branch, unresolved }) => `- branch ${JSON.stringify(branch)} in ${root} (${unresolved} unresolved)`);
    return `The user published review comments in the Commit Review canvas, on the commits of:
${lines.join("\n")}

Use the git-commit-review skill. Call review_list_threads, rework the commits the threads point at with amend, fixup or interactive rebase, so each one stays the same change (the skill explains how), then answer every thread with review_reply. Resolve a thread only when you made the requested change; if you disagree, explain why and leave it open.`;
}
