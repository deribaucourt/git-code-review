import { getStack, listThreads, reply } from "./service.mjs";

const noParameters = { type: "object", additionalProperties: false, properties: {} };
const asText = (value) => JSON.stringify(value, null, 2);

// Native tools so the agent can work through the user's review while the canvas is closed.
export function createReviewTools(getCwd) {
    return [
        {
            name: "review_get_stack",
            description: "Show the commit stack under review on the current branch, newest first: the branch, its remote copy and base, how changes are tracked (keys: \"change-id\" when the project uses Change-Id trailers, \"title\" otherwise), then each commit's SHA, subject, Change-Id, change key, latest patchset number and count of unresolved review threads.",
            parameters: noParameters,
            skipPermission: true,
            handler: async () => asText(await getStack(getCwd(), { enable: true })),
        },
        {
            name: "review_list_threads",
            description: "List the user's review threads on the current branch's commits, with how changes are tracked (keys). Each thread has its change key, the commit's current SHA and latest patchset, the patchset, path, side and line it was written on (path /COMMIT_MSG is the commit message, side \"a\" is the parent's version), the quoted line, and the conversation. Comments the user has not sent yet are left out.",
            parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                    includeResolved: { type: "boolean", description: "Also return resolved threads." },
                },
            },
            skipPermission: true,
            handler: async (args) => asText(await listThreads(getCwd(), { includeResolved: args?.includeResolved === true })),
        },
        {
            name: "review_reply",
            description: "Reply to a review thread as the agent. Set resolve to true only once the requested change is committed; omit it to keep the thread open when asking a question or disagreeing.",
            parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                    threadId: { type: "string", minLength: 1 },
                    body: { type: "string", description: "Reply text shown to the user." },
                    resolve: { type: "boolean", description: "Mark the thread resolved (true) or reopen it (false)." },
                },
                required: ["threadId", "body"],
            },
            skipPermission: true,
            handler: async ({ threadId, body, resolve }) => asText(await reply(getCwd(), { threadId, body, resolve, author: "agent" })),
        },
    ];
}
