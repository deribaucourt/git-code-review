import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { repoContext } from "./git.mjs";
import { ReviewInputError } from "./service.mjs";
import { dataPath, serialized, writeJsonAtomic } from "./store.mjs";

const FORMAT = "commit-review-workspace";
const VERSION = 1;

// The repositories a workspace reviews besides its own, kept per workspace folder.
async function workspaceFile(workspace) {
    const key = createHash("sha256").update(await realpath(workspace)).digest("hex").slice(0, 16);
    return dataPath("workspaces", `${key}.json`);
}

async function readAdded(path) {
    try {
        const data = JSON.parse(await readFile(path, "utf8"));
        return data?.format === FORMAT && data.version === VERSION && Array.isArray(data.repositories) ? data.repositories : [];
    } catch {
        return [];
    }
}

const contextOf = (path) => repoContext(path).catch(() => null);

function labelOf(workspace, root) {
    const path = relative(workspace, root);
    return !path ? "." : path.startsWith("..") || isAbsolute(path) ? root : path;
}

// The workspace's own repository first, then the added ones. Entries that are gone are skipped.
export async function listRepositories(workspace) {
    const added = await readAdded(await workspaceFile(workspace));
    const contexts = await Promise.all([workspace, ...added].map(contextOf));
    const seen = new Set();
    return contexts.filter((context) => context && !seen.has(context.root) && seen.add(context.root))
        .map(({ root, key, branch }) => ({ root, key, label: labelOf(workspace, root), branch }));
}

// Takes a path absolute or relative to the workspace, and keeps the top level of its repository.
export async function addRepository(workspace, path) {
    if (typeof path !== "string" || !path.trim()) throw new ReviewInputError("Give the path of a git repository.");
    const target = resolve(workspace, path.trim());
    const context = await contextOf(target);
    if (!context) throw new ReviewInputError(`${target} is not a git repository.`);
    const file = await workspaceFile(workspace);
    await serialized(`workspace:${file}`, async () => {
        const added = await readAdded(file);
        if (!added.includes(context.root)) await writeJsonAtomic(file, { format: FORMAT, version: VERSION, repositories: [...added, context.root] });
    });
    return { root: context.root };
}

// Requests name the repository they target; it has to be one of the listed ones.
export async function resolveRepository(workspace, repository) {
    const roots = (await listRepositories(workspace)).map((listed) => listed.root);
    if (!roots.length) throw new ReviewInputError("Add a git repository to review first.");
    if (repository === undefined || repository === null) {
        if (roots.length === 1) return roots[0];
        throw new ReviewInputError(`Name the repository, one of: ${roots.join(", ")}.`);
    }
    if (!roots.includes(repository)) throw new ReviewInputError(`${repository} is not one of the reviewed repositories: ${roots.join(", ")}.`);
    return repository;
}
