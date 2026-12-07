import { CanvasError, createCanvas, joinSession } from "@github/copilot-sdk/extension";
import { scheduleRecord } from "./service.mjs";
import { createReviewTools } from "./tools.mjs";
import { agentIdle, sendEvent, startServer, stopServer } from "./server.mjs";
import { listRepositories } from "./workspace.mjs";

const emptySchema = { type: "object", additionalProperties: false, properties: {} };

// Tool handlers get no working directory, so the latest one reported by hooks or the canvas is kept.
let sessionCwd = process.cwd();
function trackToolCall(input) {
    if (!input?.workingDirectory) return;
    sessionCwd = input.workingDirectory;
    // A tool call may have amended or rebased commits in any reviewed repository; record their new patchsets in the background.
    listRepositories(sessionCwd)
        .then((repositories) => repositories.forEach(({ root }) => scheduleRecord(root).catch(() => {})))
        .catch(() => {});
}

function notify(instanceId, event, data) {
    if (sendEvent(instanceId, event, data)) return;
    throw new CanvasError("not_open", `No Commit Review canvas is open as ${instanceId}.`);
}

// Starts the page server for one canvas panel, on the session's workspace and the repositories it reviews.
async function openPanel({ instanceId, session: info }) {
    const workspace = info?.workingDirectory;
    if (!workspace) throw new CanvasError("no_working_directory", "Commit Review needs the session's working directory to find its repositories.");
    sessionCwd = workspace;
    const { url } = await startServer(instanceId, { workspace, agent });
    const [first] = await listRepositories(workspace);
    return { title: "Commit Review", status: first ? first.branch ?? "Detached HEAD" : "No repository", url };
}

const agent = {
    send: (prompt) => session.send({ prompt }),
    abort: () => session.abort(),
};

const session = await joinSession({
    tools: createReviewTools(() => sessionCwd),
    hooks: {
        onUserPromptSubmitted: (input) => {
            if (input?.workingDirectory) sessionCwd = input.workingDirectory;
        },
        onPostToolUse: trackToolCall,
        onPostToolUseFailure: trackToolCall,
    },
    canvases: [
        createCanvas({
            id: "commit-review",
            displayName: "Commit Review",
            description: "Review the current branch's commits one by one, Gerrit-style: per-line comment threads on code and commit messages, and patchset comparison across the agent's rewrites, tracked by Change-Id or commit title.",
            inputSchema: emptySchema,
            actions: [
                {
                    name: "open_commit",
                    description: "Show one commit of the current branch, by change key (the `change` field of review_get_stack) or SHA.",
                    inputSchema: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            change: { type: "string", pattern: "^[IT][0-9a-f]{40}$" },
                            sha: { type: "string", pattern: "^[0-9a-f]{4,64}$" },
                        },
                    },
                    handler: async (ctx) => {
                        const { change, sha } = ctx.input || {};
                        if (!change === !sha) throw new CanvasError("invalid_input", "Pass exactly one of change or sha.");
                        notify(ctx.instanceId, "open-commit", { change, sha });
                        return { change, sha };
                    },
                },
                {
                    name: "refresh",
                    description: "Reload the commit stack, for example after commits were made outside the agent.",
                    inputSchema: emptySchema,
                    handler: async (ctx) => {
                        notify(ctx.instanceId, "review", {});
                        return { refreshed: true };
                    },
                },
            ],
            open: openPanel,
            onClose: ({ instanceId }) => stopServer(instanceId),
        }),
    ],
});

session.on("session.idle", agentIdle);
