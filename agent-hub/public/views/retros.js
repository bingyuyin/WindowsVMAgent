import { chip, duration, h, KIND_LABELS, relTime, setContent } from "../lib/dom.js";
import { labelOf, needsTriage, RETRO_CATEGORIES, RETRO_DECISION_CHIPS, RETRO_SEVERITY, RETRO_STATUS, RETRO_TARGETS, retroHref } from "../lib/retro.js";
import { state, subscribe } from "../lib/store.js";
import { searchTerms } from "../lib/taskSearch.js";

const FILTERS = [
  { id: "all", label: "All", test: () => true },
  { id: "triage", label: "To triage", test: (retro) => needsTriage(retro) },
  { id: "running", label: "Running", test: (retro) => retro.status === "running" },
  { id: "done", label: "Done", test: (retro) => retro.status === "done" },
  { id: "problems", label: "Failed / stopped", test: (retro) => retro.status === "failed" || retro.status === "cancelled" },
];

/** The filter and the search, kept while the user opens a retrospective and comes back. */
let currentFilter = "all";
let currentQuery = "";

const SORT_KEY = "agent-hub.retros-sort";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byId = (a, b) => collator.compare(a.id, b.id);
const byTime = (a = "", b = "") => (a < b ? -1 : a > b ? 1 : 0);
/** When the retrospective ran: when it finished, or when it started while it runs. */
const ranAt = (task) => task.retro.finishedAt ?? task.retro.startedAt ?? "";
const SORTS = [
  { id: "latest", label: "Latest first", compare: (a, b) => byTime(ranAt(b), ranAt(a)) || byId(b, a) },
  { id: "oldest", label: "Oldest first", compare: (a, b) => byTime(ranAt(a), ranAt(b)) || byId(a, b) },
  { id: "triage", label: "Most to triage first", compare: (a, b) => untriaged(b) - untriaged(a) || byTime(ranAt(b), ranAt(a)) || byId(b, a) },
  { id: "id-desc", label: "Task ID: newest first", compare: (a, b) => byId(b, a) },
  { id: "id-asc", label: "Task ID: oldest first", compare: byId },
];
const untriaged = (task) => (needsTriage(task.retro) ? task.retro.undecided : 0);
/** Proposals a card lists; the task's Retrospective tab has them all. */
const MAX_ITEMS = 5;
const LEVEL_LABELS = Object.fromEntries(RETRO_TARGETS.map(([target, label]) => [target, label]));

function loadSort() {
  try {
    const saved = localStorage.getItem(SORT_KEY);
    return SORTS.some((sort) => sort.id === saved) ? saved : SORTS[0].id;
  } catch {
    return SORTS[0].id;
  }
}

const itemsOf = (retro) => (Array.isArray(retro.items) ? retro.items : []);
/** How many proposals it made: every summary has the count, while the list of them came with later hubs. */
const proposalsOf = (retro) => (typeof retro.proposals === "number" ? retro.proposals : itemsOf(retro).length);

/** What a retrospective can be found by: its task (ID, name, repository, type), the model, its summary and its proposals. */
function searchText(task) {
  const retro = task.retro;
  return [
    task.id,
    task.id.replace(/^([A-Za-z]+-)0+(?=\d)/, "$1"),
    task.title,
    task.repoName,
    labelOf(KIND_LABELS, task.kind),
    retro.model,
    retro.summary,
    retro.error,
    ...itemsOf(retro).flatMap((item) => [item.title, labelOf(RETRO_CATEGORIES, item.category), labelOf(LEVEL_LABELS, item.target)]),
  ]
    .filter((part) => typeof part === "string" && part)
    .join("\n")
    .toLowerCase();
}

/** Every task's latest retrospective: what it found and where the user is with its proposals. */
export function retrosView(root) {
  const filterBar = h("div", { class: "filters", role: "tablist" });
  const totals = h("p", { class: "muted small retros-totals" });
  const list = h("div", { class: "task-list" });
  let sortId = loadSort();
  const search = h("input", {
    class: "input task-search",
    type: "search",
    value: currentQuery,
    placeholder: "Search task, repo, proposals…",
    title: "Search by task ID or name, repository, model, the summary or the proposals' titles, categories and levels. Press / to search, Esc to clear.",
    "aria-label": "Search retrospectives",
    autocomplete: "off",
    spellcheck: "false",
    oninput: () => {
      currentQuery = search.value;
      render();
    },
    onkeydown: (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (search.value) clearSearch();
      else search.blur();
    },
  });
  const sortSelect = h(
    "select",
    {
      class: "input task-sort",
      "aria-label": "Sort retrospectives",
      onchange: () => {
        sortId = sortSelect.value;
        try {
          localStorage.setItem(SORT_KEY, sortId);
        } catch {
          // Storage may be unavailable; the order then lasts for this page only.
        }
        render();
      },
    },
    SORTS.map((sort) => h("option", { value: sort.id }, sort.label)),
  );
  sortSelect.value = sortId;
  const tools = h("div", { class: "tasks-tools" }, search, h("label", { class: "tasks-sort" }, h("span", { class: "muted small" }, "Sort"), sortSelect));
  root.append(
    h(
      "div",
      { class: "page-header" },
      h(
        "div",
        {},
        h("h1", {}, "Retrospectives"),
        h(
          "p",
          { class: "muted" },
          "The latest retrospective of each task: what its agent found to improve - in the repository's agent setup, its CI or Agent Hub - and where you are with its proposals. Open one to triage them, make to-dos of them or download them for an agent to apply.",
        ),
        totals,
      ),
    ),
    h("div", { class: "tasks-toolbar" }, filterBar, tools),
    list,
  );

  function clearSearch() {
    search.value = "";
    currentQuery = "";
    render();
    search.focus();
  }

  // "/" jumps to the search box, unless the user is typing somewhere or a dialog is open.
  const onKey = (event) => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    if (document.querySelector(".modal-overlay") || tools.hidden) return;
    event.preventDefault();
    search.focus();
    search.select();
  };
  document.addEventListener("keydown", onKey);

  function render() {
    const looked = [...state.tasks.values()].filter((task) => task.retro);
    const terms = searchTerms(currentQuery);
    // The counts follow the search, so they show where its matches are.
    const found = terms.length ? looked.filter((task) => terms.every((term) => searchText(task).includes(term))) : looked;
    tools.hidden = !looked.length;
    const proposals = looked.reduce((sum, task) => sum + proposalsOf(task.retro), 0);
    const toTriage = looked.reduce((sum, task) => sum + untriaged(task), 0);
    const running = looked.filter((task) => task.retro.status === "running").length;
    totals.textContent = looked.length
      ? [
          `${looked.length} retrospective${looked.length === 1 ? "" : "s"}`,
          running ? `${running} running` : "",
          `${proposals} proposal${proposals === 1 ? "" : "s"}`,
          toTriage ? `${toTriage} to triage` : "all triaged",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    setContent(
      filterBar,
      looked.length
        ? FILTERS.map((filter) =>
            h(
              "button",
              {
                class: `filter ${currentFilter === filter.id ? "active" : ""}`,
                role: "tab",
                "aria-selected": String(currentFilter === filter.id),
                onclick: () => {
                  currentFilter = filter.id;
                  render();
                },
              },
              filter.label,
              h("span", { class: "count" }, String(found.filter((task) => filter.test(task.retro)).length)),
            ),
          )
        : null,
    );
    if (!looked.length) {
      setContent(
        list,
        h(
          "div",
          { class: "empty card" },
          h("h2", {}, "No retrospectives yet"),
          h(
            "p",
            { class: "muted" },
            "When a task has finished, its Retrospective tab (or the 🔍 Retrospective button on its page) has an agent look back on how its agents worked and propose changes to their environment. Every retrospective shows up here.",
          ),
          h("div", { class: "row center" }, h("a", { class: "btn", href: "#/tasks" }, "Go to tasks")),
        ),
      );
      return;
    }
    const filter = FILTERS.find((candidate) => candidate.id === currentFilter) ?? FILTERS[0];
    const visible = found.filter((task) => filter.test(task.retro)).sort((SORTS.find((sort) => sort.id === sortId) ?? SORTS[0]).compare);
    if (!visible.length) {
      setContent(
        list,
        terms.length
          ? h(
              "div",
              { class: "empty muted" },
              `No retrospectives match “${currentQuery.trim()}”${filter.id === "all" ? "" : ` in ${filter.label}`}. `,
              h("button", { class: "btn-link", type: "button", onclick: clearSearch }, "Clear search"),
            )
          : h("div", { class: "empty muted" }, "No retrospectives match this filter."),
      );
      return;
    }
    setContent(list, visible.map(retroCard));
  }

  // The first render comes before the subscriptions: a page that cannot render leaves nothing behind.
  render();
  const unsubscribe = subscribe((kind) => {
    if (kind === "tasks") render();
  });
  const ticker = setInterval(render, 30_000);
  return () => {
    unsubscribe();
    clearInterval(ticker);
    document.removeEventListener("keydown", onKey);
  };
}

function retroCard(task) {
  const retro = task.retro;
  const [label, cls] = labelOf(RETRO_STATUS, retro.status) ?? [String(retro.status ?? "unknown"), "neutral"];
  const items = itemsOf(retro);
  const status = retro.status === "running" ? "running" : retro.status === "failed" ? "danger" : needsTriage(retro) ? "attention" : retro.status === "done" ? "success" : "";
  return h(
    "a",
    { class: `task-card retro-row ${status ? `status-${status}` : ""}`, href: retroHref(task.id) },
    h(
      "div",
      { class: "task-card-main" },
      h(
        "div",
        { class: "task-card-top" },
        chip(label, cls),
        h("span", { class: "task-id mono" }, task.id),
        h("span", { class: "muted" }, `${labelOf(KIND_LABELS, task.kind) ?? task.kind} · ${task.repoName} · ${retro.model}`),
        needsTriage(retro) ? chip(`${retro.undecided} to triage`, "attention", "Proposals you have not accepted, deferred or rejected yet") : null,
      ),
      h("div", { class: "task-title" }, task.title),
      retro.status === "running"
        ? h("div", { class: "task-activity" }, h("span", { class: "ellipsis" }, `› ${retro.activity || "looking back on the run"}`))
        : retro.status === "failed"
          ? h("div", { class: "task-activity danger" }, h("span", { class: "ellipsis" }, retro.error || "The retrospective failed."))
          : retro.status === "cancelled"
            ? h("div", { class: "task-activity" }, "Stopped before it finished.")
            : retro.summary
              ? h("div", { class: "retro-row-summary" }, retro.summary)
              : null,
      retro.status === "done" ? proposalsLine(retro) : null,
      items.length
        ? h(
            "ul",
            { class: "retro-row-items" },
            items.slice(0, items.length > MAX_ITEMS + 1 ? MAX_ITEMS : items.length).map(itemLine),
            items.length > MAX_ITEMS + 1 ? h("li", { class: "muted small retro-row-more" }, `+ ${items.length - MAX_ITEMS} more`) : null,
          )
        : null,
    ),
    h(
      "div",
      { class: "task-card-side" },
      h("div", { class: "muted small", title: retro.finishedAt ?? retro.startedAt }, retro.status === "running" ? `started ${relTime(retro.startedAt)}` : relTime(ranAt(task))),
      retro.finishedAt ? h("div", { class: "muted small" }, `took ${duration(retro.startedAt, retro.finishedAt)}`) : null,
      h("div", { class: "muted small" }, `${retro.toolCalls ?? 0} tool call${retro.toolCalls === 1 ? "" : "s"}`),
    ),
  );
}

/** How many proposals, for what, and how the user decided on them (the count alone when the summary has no list). */
function proposalsLine(retro) {
  const total = proposalsOf(retro);
  if (!total) return h("div", { class: "muted small" }, "No proposals: nothing in the run was worth changing.");
  const items = itemsOf(retro);
  if (!Array.isArray(retro.items)) return h("div", { class: "small retro-row-counts" }, `${total} proposal${total === 1 ? "" : "s"}`);
  const count = (test) => items.filter(test).length;
  const forHub = count((item) => item.target === "hub");
  const high = count((item) => item.severity === "high");
  const todos = count((item) => item.todoId);
  const parts = [
    `${items.length} proposal${items.length === 1 ? "" : "s"}: ${[items.length - forHub ? `${items.length - forHub} for the repository` : "", forHub ? `${forHub} for Agent Hub` : ""].filter(Boolean).join(", ")}`,
    high ? `${high} high` : "",
    ...Object.entries(RETRO_DECISION_CHIPS).map(([decision, [name]]) => {
      const decided = count((item) => item.decision === decision);
      return decided ? `${decided} ${name.toLowerCase()}` : "";
    }),
    todos ? `${todos} made into ${todos === 1 ? "a to-do" : "to-dos"}` : "",
  ];
  return h("div", { class: "small retro-row-counts" }, parts.filter(Boolean).join(" · "));
}

function itemLine(item) {
  const [decision, decisionCls] = labelOf(RETRO_DECISION_CHIPS, item.decision) ?? ["To triage", "info"];
  return h(
    "li",
    {},
    h("span", { class: "mono muted" }, item.id),
    chip(item.severity, labelOf(RETRO_SEVERITY, item.severity) ?? "neutral"),
    h("span", { class: "muted small retro-row-level" }, labelOf(LEVEL_LABELS, item.target) ?? item.target),
    h("span", { class: "retro-row-title" }, item.title),
    chip(decision, decisionCls),
  );
}
