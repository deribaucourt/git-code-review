import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { listBranches, repoContext } from "./git.mjs";
import {
    addThread,
    buildAddressCommentsPrompt,
    discardComment,
    editComment,
    getChange,
    getStack,
    publishDrafts,
    reply,
    ReviewInputError,
    reviewEvents,
    setBase,
} from "./service.mjs";

export const TOKEN_HEADER = "x-commit-review-token";
const MAX_BODY = 64 * 1024;
const PAGE_FILES = {
    "/": ["index.html", "text/html"],
    "/app.mjs": ["app.mjs", "text/javascript"],
    "/review.mjs": ["review.mjs", "text/javascript"],
    "/styles.css": ["styles.css", "text/css"],
};
const PAGE_POLICY = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
].join("; ");

// One loopback server per open canvas, keyed by canvas instance id.
const canvases = new Map();

function sameSecret(given, expected) {
    if (typeof given !== "string") return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

// The page runs in a webview, so only requests from the page itself, carrying its token, reach the API.
export function isTrustedRequest(req, canvas) {
    const { host, origin, "sec-fetch-site": site } = req.headers;
    if (host !== canvas.host || !sameSecret(req.headers[TOKEN_HEADER], canvas.token)) return false;
    if (site && site !== "same-origin" && site !== "none") return false;
    if (!origin || origin === canvas.origin) return true;
    return origin !== "null" && !/^https?:/i.test(origin);
}

function respond(res, status, body, headers = {}) {
    res.writeHead(status, { "Cache-Control": "no-store", ...headers });
    res.end(body);
}

function respondJson(res, status, data) {
    respond(res, status, JSON.stringify(data), { "Content-Type": "application/json; charset=utf-8" });
}

async function readBody(req) {
    let text = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
        text += chunk;
        if (text.length > MAX_BODY) throw new ReviewInputError("Request body is too large.");
    }
    if (!text) return {};
    try {
        return JSON.parse(text);
    } catch {
        throw new ReviewInputError("Request body must be valid JSON.");
    }
}

function broadcast(canvas, event, data) {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of canvas.streams) {
        if (stream.writableEnded) canvas.streams.delete(stream);
        else stream.write(message);
    }
}

reviewEvents.on("change", ({ key }) => {
    for (const canvas of canvases.values()) {
        if (canvas.reviewKey === key) broadcast(canvas, "review", { key });
    }
});

export function sendEvent(instanceId, event, data) {
    const canvas = canvases.get(instanceId);
    if (canvas) broadcast(canvas, event, data);
    return Boolean(canvas);
}

function openStream(canvas, req, res) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.write(": connected\n\n");
    canvas.streams.add(res);
    req.once("close", () => canvas.streams.delete(res));
}

const api = {
    "GET /api/events": openStream,
    "POST /api/stack": async (canvas, body) => ({ ...await getStack(canvas.cwd, { enable: body.enable === true }), waiting: canvas.waiting }),
    "POST /api/branches": (canvas) => listBranches(canvas.cwd),
    "POST /api/change": (canvas, { changeId, sha, base, patchset, fullFiles }) =>
        getChange(canvas.cwd, { changeId, sha, base, patchset, fullFiles }),
    "POST /api/thread": (canvas, { changeId, sha, patchset, side, path, line, body }) =>
        addThread(canvas.cwd, { changeId, sha, patchset, side, path, line, body }),
    "POST /api/reply": (canvas, { threadId, body, resolve }) =>
        reply(canvas.cwd, { threadId, body, resolve, author: "user" }),
    "POST /api/edit": async (canvas, { threadId, commentId, body }) => {
        await editComment(canvas.cwd, { threadId, commentId, body });
        return { saved: true };
    },
    "POST /api/discard": async (canvas, { threadId, commentId }) => {
        await discardComment(canvas.cwd, { threadId, commentId });
        return { discarded: true };
    },
    "POST /api/base": async (canvas, { ref = null }) => {
        await setBase(canvas.cwd, ref);
        return { saved: true };
    },
    // Publishes the drafts, then hands the open threads to the agent if there are any.
    "POST /api/send": async (canvas) => {
        const published = await publishDrafts(canvas.cwd);
        const stack = await getStack(canvas.cwd);
        const unresolved = stack.commits.reduce((total, commit) => total + commit.unresolved, 0);
        if (!unresolved && !published) throw new ReviewInputError("There are no comments to send.");
        if (unresolved) {
            await canvas.agent.send(buildAddressCommentsPrompt(stack.branch, unresolved));
            setWaiting(canvas, true);
        }
        return { sent: unresolved > 0, published };
    },
    // Stops waiting even when the abort fails, so a session that went away never locks the page.
    "POST /api/cancel": async (canvas) => {
        const aborted = await canvas.agent.abort().then(() => true, () => false);
        setWaiting(canvas, false);
        return { aborted };
    },
};

function setWaiting(canvas, waiting) {
    if (canvas.waiting === waiting) return;
    canvas.waiting = waiting;
    broadcast(canvas, "agent", { waiting });
}

// The agent finished its turn, so whatever it did with the comments is now in the threads.
export function agentIdle() {
    for (const canvas of canvases.values()) setWaiting(canvas, false);
}

async function handle(canvas, req, res) {
    const { pathname } = new URL(req.url || "/", canvas.origin);
    if (!pathname.startsWith("/api/")) {
        const file = req.method === "GET" && PAGE_FILES[pathname];
        if (!file) return respondJson(res, 404, { error: "Not found." });
        const [name, type] = file;
        return respond(res, 200, await readFile(new URL(`./public/${name}`, import.meta.url)), {
            "Content-Type": `${type}; charset=utf-8`,
            "Content-Security-Policy": PAGE_POLICY,
            "X-Content-Type-Options": "nosniff",
        });
    }
    if (!isTrustedRequest(req, canvas)) return respondJson(res, 403, { error: "Forbidden." });
    const route = api[`${req.method} ${pathname}`];
    if (!route) return respondJson(res, 404, { error: "Not found." });
    if (req.method === "GET") return route(canvas, req, res);
    respondJson(res, 200, await route(canvas, await readBody(req)));
}

// Opening a canvas that is already open only points it at the session's current directory.
// agent is { send(prompt), abort() } for the session the canvas belongs to.
export async function startServer(instanceId, { cwd, agent }) {
    const reviewKey = (await repoContext(cwd)).key;
    const open = canvases.get(instanceId);
    if (open) {
        Object.assign(open, { cwd, agent, reviewKey });
        broadcast(open, "review", { key: reviewKey });
        return open;
    }

    const canvas = { instanceId, cwd, agent, reviewKey, waiting: false, token: randomBytes(24).toString("base64url"), streams: new Set() };
    canvas.server = createServer((req, res) => {
        handle(canvas, req, res).catch((error) => {
            if (res.headersSent) return res.destroy();
            respondJson(res, error instanceof ReviewInputError ? 400 : 500, { error: error.message || "Unexpected server error." });
        });
    });
    canvas.server.listen(0, "127.0.0.1");
    await once(canvas.server, "listening");
    canvas.host = `127.0.0.1:${canvas.server.address().port}`;
    canvas.origin = `http://${canvas.host}`;
    canvas.url = `${canvas.origin}/?token=${canvas.token}`;
    canvases.set(instanceId, canvas);
    return canvas;
}

export async function stopServer(instanceId) {
    const canvas = canvases.get(instanceId);
    if (!canvas) return;
    canvases.delete(instanceId);
    const closed = once(canvas.server, "close");
    canvas.server.close();
    // Event streams and half-sent requests would otherwise hold close() until they time out.
    canvas.server.closeAllConnections();
    await closed;
}
