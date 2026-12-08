// Task search, shared by the Tasks list and the task pickers.
import { KIND_LABELS } from "./dom.js";

/** The words of a search: a task matches when it contains every one of them, in any order and case. */
export const searchTerms = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** What a task can be found by: its ID (also without the zeros, T-7 for T-007), name, repository, type, branches, to-do and pull requests. */
function searchText(task) {
  return [
    task.id,
    task.id.replace(/^([A-Za-z]+-)0+(?=\d)/, "$1"),
    task.title,
    task.repoName,
    KIND_LABELS[task.kind],
    task.branch,
    task.baseRef,
    task.todoId,
    task.review?.target,
    task.plan?.review?.target,
    task.review?.pullRequest ? `#${task.review.pullRequest.number}` : null,
    task.pullRequest?.number ? `#${task.pullRequest.number}` : null,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

export const matchesSearch = (task, terms) => {
  const text = searchText(task);
  return terms.every((term) => text.includes(term));
};
