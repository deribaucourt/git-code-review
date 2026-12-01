import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const FORMAT = "commit-review";
const VERSION = 1;
const queues = new Map();

export function storePath(key) {
    const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
    return join(home, "extension-data", "commit-review", "reviews", `${key}.json`);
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
    if (data?.format !== FORMAT || data.version !== VERSION || !data.branches || typeof data.branches !== "object") {
        throw new Error(`Review data at ${path} is unreadable or from another version; it was left untouched.`);
    }
    return data;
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
        const path = storePath(key);
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify(data, null, 2));
            await rename(temporary, path);
        } catch (error) {
            await rm(temporary, { force: true });
            throw error;
        }
        return result;
    });
}
