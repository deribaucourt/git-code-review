import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const FORMAT = "commit-review";
const VERSION = 3;
const queues = new Map();

export function dataPath(...parts) {
    const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
    return join(home, "extension-data", "commit-review", ...parts);
}

export function storePath(key) {
    return dataPath("reviews", `${key}.json`);
}

export async function readStore(key) {
    const path = storePath(key);
    let text;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") return { format: FORMAT, version: VERSION, branches: {} };
        throw error;
    }
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        data = null;
    }
    if (data?.format === FORMAT && data.version === 1) upgradeFromVersion1(data);
    if (data?.format === FORMAT && data.version === 2) upgradeFromVersion2(data);
    if (data?.format !== FORMAT || data.version !== VERSION || !data.branches || typeof data.branches !== "object") {
        throw new Error(`Review data at ${path} is unreadable or from another version; it was left untouched.`);
    }
    return data;
}

// Version 1 tied threads to a Change-Id, or to a SHA for commits without one. Both now live in `change`.
function upgradeFromVersion1(data) {
    for (const branch of Object.values(data.branches || {})) {
        for (const thread of branch.threads || []) {
            thread.change = thread.changeId || thread.commit;
            delete thread.changeId;
            delete thread.commit;
        }
    }
    data.version = 2;
}

function upgradeFromVersion2(data) {
    for (const branch of Object.values(data.branches || {})) {
        if (branch && typeof branch === "object" && !Array.isArray(branch)) branch.patchsets ??= {};
    }
    data.version = 3;
}

// Runs tasks sharing a key one after another, whatever their outcome.
export function serialized(key, task) {
    const pending = (queues.get(key) || Promise.resolve()).then(task, task);
    queues.set(key, pending.catch(() => {}));
    return pending;
}

// Read-modify-write under the repository's queue; the file is replaced atomically.
export function updateStore(key, mutate) {
    return serialized(`store:${key}`, async () => {
        const data = await readStore(key);
        const result = await mutate(data);
        await writeJsonAtomic(storePath(key), data);
        return result;
    });
}

// A uniquely named temporary file, then a rename, so readers never see half a file.
export async function writeJsonAtomic(path, data) {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(data, null, 2));
        await rename(temporary, path);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}
