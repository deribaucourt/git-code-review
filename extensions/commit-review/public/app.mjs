import { createReview } from "./review.mjs";

const token = new URLSearchParams(location.search).get("token");
const headers = { "x-commit-review-token": token };
const panel = document.getElementById("review");
const repoPath = document.getElementById("repo-path");
const reloadButton = document.getElementById("refresh-button");
const toast = document.getElementById("toast");
let toastTimer;

async function post(path, data) {
  const response = await fetch(path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (response.ok) return result;
  throw new Error(result.error || `${path} failed with status ${response.status}`);
}

function showToast(message) {
  toast.textContent = message;
  toast.dataset.shown = "";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => delete toast.dataset.shown, 2500);
}

const review = createReview({
  root: panel,
  post,
  showToast,
  onStack: ({ root }) => {
    repoPath.textContent = root;
    repoPath.title = root;
  },
});

const handlers = {
  review: () => review.reload(),
  agent: ({ waiting }) => review.setWaiting(waiting),
  "open-commit": ({ changeId, sha }) => review.openCommit(changeId ? { changeId } : { sha }),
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
    await review.reload();
  } finally {
    reloadButton.disabled = false;
  }
});

if (token) {
  review.reload();
  keepListening();
} else {
  panel.textContent = "This page needs the token the canvas opens it with.";
}
