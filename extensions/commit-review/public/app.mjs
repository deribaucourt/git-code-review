import { createReview } from "./review.mjs";

const token = new URLSearchParams(location.search).get("token");
const headers = { "x-commit-review-token": token };
const ADD_REPOSITORY = ":add";
const panel = document.getElementById("review");
const noRepository = document.getElementById("no-repository");
const repoSelect = document.getElementById("repo-select");
const addForm = document.getElementById("repo-add");
const addPath = document.getElementById("repo-add-path");
const reloadButton = document.getElementById("refresh-button");
const toast = document.getElementById("toast");
let toastTimer;
// Root of the repository the page shows; every request names it.
let repository = null;

async function post(path, data) {
  const response = await fetch(path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ...data, repository: repository ?? undefined }),
  });
  const result = await response.json();
  if (response.ok) return result;
  throw new Error(result.error || `${path} failed with status ${response.status}`);
}

function showToast(message) {
  toast.textContent = message;
  toast.dataset.shown = "";
  clearTimeout(toastTimer);
  // Long enough to read: a path and a reason take longer than "Drafts published".
  toastTimer = setTimeout(() => delete toast.dataset.shown, Math.max(2500, message.length * 60));
}

const review = createReview({ root: panel, post, showToast });

// Refreshes only once a repository is chosen; until then the server has nothing to show.
const reloadReview = () => repository && review.reload();

function showAddForm(shown) {
  addForm.hidden = !shown;
  // With nothing listed yet, the menu would only offer to add one.
  repoSelect.hidden = !repository;
  if (shown) addPath.focus();
}

function fillRepositories(repositories) {
  const options = repositories.map(({ root, label }) => {
    const option = new Option(label, root, false, root === repository);
    option.title = root;
    return option;
  });
  repoSelect.replaceChildren(...options, new Option("Select a new git repository…", ADD_REPOSITORY));
  repoSelect.value = repository;
}

async function openRepository(root) {
  repository = root;
  repoSelect.value = root;
  noRepository.hidden = true;
  panel.hidden = false;
  showAddForm(false);
  await review.switchRepository();
}

// The page starts on the first listed repository, or asks for one when the workspace has none.
async function loadRepositories() {
  const { repositories } = await post("/api/repositories", {});
  if (!repositories.some(({ root }) => root === repository)) repository = repositories[0]?.root ?? null;
  fillRepositories(repositories);
  if (!repository) {
    noRepository.hidden = false;
    panel.hidden = true;
    return showAddForm(true);
  }
  await openRepository(repository);
}

repoSelect.addEventListener("change", () => {
  if (repoSelect.value === ADD_REPOSITORY) {
    repoSelect.value = repository;
    return showAddForm(true);
  }
  openRepository(repoSelect.value);
});

addForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const { root, repositories } = await post("/api/repositories/add", { path: addPath.value });
    addPath.value = "";
    repository = root;
    fillRepositories(repositories);
    await openRepository(root);
  } catch (error) {
    showToast(error.message);
  }
});

document.getElementById("repo-add-cancel").addEventListener("click", () => showAddForm(!repository));

const handlers = {
  repositories: () => loadRepositories(),
  review: reloadReview,
  agent: ({ waiting }) => review.setWaiting(waiting),
  "open-commit": ({ change, sha }) => review.openCommit(change ? { change } : { sha }),
};

// Server-sent events, read with fetch because EventSource can't send the token header.
async function listen() {
  const response = await fetch("/api/events", { headers });
  if (!response.ok) throw new Error(`Event stream failed with status ${response.status}`);
  let event = null;
  let pending = "";
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + text).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ") && event) handlers[event]?.(JSON.parse(line.slice(6)));
      else if (line === "") event = null;
    }
  }
}

// Agent replies and canvas actions arrive on the stream, so reconnect whenever it drops.
async function keepListening() {
  for (;;) {
    await listen().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

reloadButton.addEventListener("click", async () => {
  reloadButton.disabled = true;
  try {
    await reloadReview();
  } finally {
    reloadButton.disabled = false;
  }
});

if (token) {
  loadRepositories().catch((error) => showToast(error.message));
  keepListening();
} else {
  panel.textContent = "This page needs the token the canvas opens it with.";
}
