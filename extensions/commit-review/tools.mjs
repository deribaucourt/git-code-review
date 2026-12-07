import { getStack, listThreads, reply } from "./service.mjs";
import { listRepositories, resolveRepository } from "./workspace.mjs";

const asText = (value) => JSON.stringify(value, null, 2);
const repositoryParameter = { type: "string", description: "Root of the repository, as listed by review_get_stack." };
const parameters = (properties, required) => ({
    type: "object",
    additionalProperties: false,
    properties: { repository: repositoryParameter, ...properties },
    ...(required && { required }),
});

// One repository when it's named, otherwise each listed one, so a broken repository doesn't hide the others.
async function perRepository(workspace, repository, read) {
    if (repository !== undefined) return read(await resolveRepository(workspace, repository));
    const roots = (await listRepositories(workspace)).map(({ root }) => root);
    return {
        repositories: await Promise.all(roots.map((root) => read(root).then(
            (result) => ({ repository: root, ...result }),
            (error) => ({ repository: root, error: error.message }),
        ))),
    };
}

// Native tools so the agent can work through the user's review while the canvas is closed.
export function createReviewTools(getWorkspace) {
    return [
        {
            name: "review_get_stack",
            description: "Show the commit stacks under review, one per repository of the workspace unless repository names one. Each has the repository root, the branch, its remote copy and base, how changes are tracked (keys: \"change-id\" when the project uses Change-Id trailers, \"title\" otherwise), then each commit, newest first, with its SHA, subject, Change-Id, change key, latest patchset number and count of unresolved review threads.",
            parameters: parameters({}),
            skipPermission: true,
            handler: async (args) => asText(await perRepository(getWorkspace(), args?.repository, (root) => getStack(root, { enable: true }))),
        },
        {
            name: "review_list_threads",
            description: "List the user's review threads on each repository's current branch, or only in repository, with how changes are tracked (keys). Each thread has its change key, the commit's current SHA and latest patchset, the patchset, path, side and line it was written on (path /COMMIT_MSG is the commit message, side \"a\" is the parent's version), the quoted line, and the conversation. Comments the user has not sent yet are left out.",
            parameters: parameters({ includeResolved: { type: "boolean", description: "Also return resolved threads." } }),
            skipPermission: true,
            handler: async (args) => asText(await perRepository(getWorkspace(), args?.repository,
                (root) => listThreads(root, { includeResolved: args?.includeResolved === true }))),
        },
        {
            name: "review_reply",
            description: "Reply to a review thread as the agent, naming the thread's repository when the workspace has several. Set resolve to true only once the requested change is committed; omit it to keep the thread open when asking a question or disagreeing.",
            parameters: parameters({
                threadId: { type: "string", minLength: 1 },
                body: { type: "string", description: "Reply text shown to the user." },
                resolve: { type: "boolean", description: "Mark the thread resolved (true) or reopen it (false)." },
            }, ["threadId", "body"]),
            skipPermission: true,
            handler: async ({ repository, threadId, body, resolve }) => {
                const root = await resolveRepository(getWorkspace(), repository);
                return asText(await reply(root, { threadId, body, resolve, author: "agent" }));
            },
        },
    ];
}
