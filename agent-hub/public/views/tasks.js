import {
  agentStatusInfo,
  chip,
  h,
  isCodeReviewTask,
  KIND_LABELS,
  phaseLabel,
  relTime,
  ROLE_LABELS,
  roleTag,
  rolesForTask,
  setContent,
  STAGE_LABELS,
  statusInfo,
} from "../lib/dom.js";
import { state, subscribe } from "../lib/store.js";
import { parallelControl } from "../lib/parallel.js";
import { matchesSearch, searchTerms } from "../lib/taskSearch.js";

const FILTERS = [
  { id: "all", label: "All", test: () => true },
  { id: "active", label: "Active", test: (task) => ["queued", "running", "needs-input"].includes(task.status) },
  { id: "input", label: "Needs input", test: (task) => task.status === "needs-input" },
  { id: "done", label: "Completed", test: (task) => task.status === "completed" },
  { id: "problems", label: "Failed / stopped", test: (task) => ["failed", "cancelled", "interrupted"].includes(task.status) },
];

let currentFilter = "all";
/** The search, kept while the user opens a task and comes back (like the filter). */
let currentQuery = "";

const SORT_KEY = "agent-hub.tasks-sort";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byId = (a, b) => collator.compare(a.id, b.id);
const byTime = (a = "", b = "") => (a < b ? -1 : a > b ? 1 : 0);
/** Each order with its reverse; ties go by ID. IDs compare by number, so T-1000 comes after T-999. */
const SORTS = [
  { id: "id-desc", label: "ID: newest first", compare: (a, b) => byId(b, a) },
  { id: "id-asc", label: "ID: oldest first", compare: byId },
  { id: "updated-desc", label: "Last updated: newest first", compare: (a, b) => byTime(b.updatedAt, a.updatedAt) || byId(b, a) },
  { id: "updated-asc", label: "Last updated: oldest first", compare: (a, b) => byTime(a.updatedAt, b.updatedAt) || byId(a, b) },
  { id: "name-asc", label: "Name: A to Z", compare: (a, b) => collator.compare(a.title ?? "", b.title ?? "") || byId(a, b) },
  { id: "name-desc", label: "Name: Z to A", compare: (a, b) => collator.compare(b.title ?? "", a.title ?? "") || byId(b, a) },
];

function loadSort() {
  try {
    const saved = localStorage.getItem(SORT_KEY);
    return SORTS.some((sort) => sort.id === saved) ? saved : SORTS[0].id;
  } catch {
    return SORTS[0].id;
  }
}

/** Compact stage/round pipeline: one pill per stage, one dot per review round (or test run). */
export function pipelineMini(task) {
  if (isCodeReviewTask(task)) {
    const running = ["running", "needs-input"].includes(task.status);
    const review = task.review;
    const label = running
      ? `Code review · ${task.phase === "reviewing" ? "reviewing independently" : task.phase === "discussing" ? "discussing" : task.phase === "consolidating" ? "agreeing on the final review" : "starting"}`
      : review && task.status === "completed"
        ? `Code review · ${review.published ? "published" : "ready for you"}`
        : "Code review";
    return h(
      "div",
      { class: "pipeline-mini" },
      h("span", { class: `pm-stage pm-${task.status === "completed" ? "approved" : running ? "running" : "pending"}` }, h("span", { class: "pm-label" }, label), review?.target ? h("span", { class: "muted small" }, ` ${review.target}`) : null),
    );
  }
  if (!task.stages.length && task.kind === "auto") {
    const planning = ["running", "needs-input"].includes(task.status);
    return h("div", { class: "pipeline-mini" }, h("span", { class: "pm-stage pm-running" }, h("span", { class: "pm-label" }, planning ? "Manager is planning…" : "Not planned yet")));
  }
  return h(
    "div",
    { class: "pipeline-mini" },
    task.stages.map((stage, index) =>
      h(
        "span",
        { class: `pm-stage pm-${stage.status}` },
        index > 0 ? h("span", { class: "pm-arrow", "aria-hidden": "true" }, "→") : null,
        h("span", { class: "pm-label" }, STAGE_LABELS[stage.kind]),
        stage.rounds.length === 0
          ? h("span", { class: "pm-dot pm-pending", title: "Not started" })
          : stage.rounds.map((round) => {
              if (round.byUser) return h("span", { class: "pm-dot pm-user", title: `Round ${round.n}: your change request` }, "✎");
              const live = task.currentStage === stage.kind && task.currentRound === round.n && ["running", "needs-input"].includes(task.status);
              const cls = round.verdict === "approve" ? "pm-approved" : round.verdict === "request_changes" ? "pm-changes" : live ? "pm-live" : "pm-pending";
              const noun = stage.kind === "testing" ? "failure" : "comment";
              const title =
                round.verdict === "approve"
                  ? `Round ${round.n}: ${stage.kind === "testing" ? "tests passed" : "approved"}`
                  : round.verdict === "request_changes"
                    ? `Round ${round.n}: ${round.testStatus === "blocked" ? "blocked" : `${round.comments} ${noun}(s)`}`
                    : `Round ${round.n}: in progress`;
              return h("span", { class: `pm-dot ${cls}`, title }, round.verdict === "request_changes" ? String(round.comments) : round.verdict === "approve" ? "✓" : "");
            }),
      ),
    ),
  );
}

export function tasksView(root) {
  const filterBar = h("div", { class: "filters", role: "tablist" });
  const list = h("div", { class: "task-list" });
  const parallel = parallelControl();
  const load = h("span", { class: "muted small" });
  /** Task id → its card, reused until the task changes. */
  const cards = new Map();
  let sortId = loadSort();
  const search = h("input", {
    class: "input task-search",
    type: "search",
    value: currentQuery,
    placeholder: "Search name, ID, repo, branch…",
    title: "Search by name, ID, repository, branch, task type, to-do or pull request (#12). Press / to search, Esc to clear.",
    "aria-label": "Search tasks",
    autocomplete: "off",
    spellcheck: "false",
    oninput: () => {
      currentQuery = search.value;
      schedule();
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
      "aria-label": "Sort tasks",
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
        h("h1", {}, "Tasks"),
        h("p", { class: "muted" }, "Pick a task type, or choose Auto and the manager agent reads your request and decides which sub-agents to create: designers, coders, reviewers, test executors and fixers, technical writers. Each agent works on its own branch."),
      ),
      h("div", { class: "page-actions" }, h("div", { class: "parallel-box" }, parallel.el, load), h("a", { class: "btn btn-primary", href: "#/tasks/new" }, "+ New task")),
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

  function renderLoad() {
    const tasks = [...state.tasks.values()];
    const running = tasks.filter((task) => task.status === "running" || task.status === "needs-input").length;
    const queued = tasks.filter((task) => task.status === "queued").length;
    load.textContent = `${running} running · ${queued} queued`;
  }

  function render() {
    renderLoad();
    const tasks = [...state.tasks.values()];
    const terms = searchTerms(currentQuery);
    // The counts follow the search, so they show where its matches are.
    const found = terms.length ? tasks.filter((task) => matchesSearch(task, terms)) : tasks;
    tools.hidden = !tasks.length && !terms.length;
    setContent(
      filterBar,
      FILTERS.map((filter) => {
        const count = found.filter(filter.test).length;
        return h(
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
          h("span", { class: "count" }, String(count)),
        );
      }),
    );

    if (!tasks.length) {
      setContent(
        list,
        h(
          "div",
          { class: "empty card" },
          h("h2", {}, "No tasks yet"),
          h("p", { class: "muted" }, state.repos.length ? "Create your first task to start an agent workflow." : "Register a repository, then create a task."),
          h(
            "div",
            { class: "row center" },
            state.repos.length ? null : h("a", { class: "btn", href: "#/repos" }, "Register a repository"),
            h("a", { class: "btn btn-primary", href: "#/tasks/new" }, "New task"),
          ),
        ),
      );
      return;
    }
    const filter = FILTERS.find((candidate) => candidate.id === currentFilter) ?? FILTERS[0];
    const visible = found.filter(filter.test).sort((SORTS.find((sort) => sort.id === sortId) ?? SORTS[0]).compare);
    for (const id of cards.keys()) if (!state.tasks.has(id)) cards.delete(id);
    if (!visible.length) {
      setContent(
        list,
        terms.length
          ? h(
              "div",
              { class: "empty muted" },
              `No tasks match “${currentQuery.trim()}”${filter.id === "all" ? "" : ` in ${filter.label}`}. `,
              h("button", { class: "btn-link", type: "button", onclick: clearSearch }, "Clear search"),
            )
          : h("div", { class: "empty muted" }, "No tasks match this filter."),
      );
      return;
    }
    syncChildren(list, visible.map(cardFor));
  }

  /** A task's card, made again only when the task changed or its "updated" time reads differently. */
  function cardFor(task) {
    const updated = relTime(task.updatedAt);
    const cached = cards.get(task.id);
    if (cached?.task === task && cached.updated === updated) return cached.element;
    const element = taskCard(task, updated);
    cards.set(task.id, { task, updated, element });
    return element;
  }

  // Typing a search and live updates (each running task, every second) draw the list at most once per frame.
  let frame = 0;
  function schedule() {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
    }
  }

  const unsubscribe = subscribe((kind) => {
    if (kind === "tasks" || kind === "repos") schedule();
    if (kind === "settings") parallel.update();
  });
  const ticker = setInterval(schedule, 30_000);
  render();
  return () => {
    unsubscribe();
    clearInterval(ticker);
    cancelAnimationFrame(frame);
    document.removeEventListener("keydown", onKey);
  };
}

/**
 * Makes `list` hold exactly `elements`, in this order, moving only what has to move: rebuilding a list of hundreds of
 * task cards on every keystroke of a search made typing lag.
 */
function syncChildren(list, elements) {
  const wanted = new Set(elements);
  for (const child of [...list.children]) if (!wanted.has(child)) child.remove();
  let next = list.firstElementChild;
  for (const element of elements) {
    if (element === next) next = next.nextElementSibling;
    else list.insertBefore(element, next);
  }
}

function taskCard(task, updated = relTime(task.updatedAt)) {
  const status = statusInfo(task);
  const running = task.status === "running" || task.status === "needs-input";
  const budget = task.roundsBudget ?? task.maxRounds;
  return h(
    "a",
    { class: `task-card status-${status.cls}`, href: `#/tasks/${task.id}` },
    h(
      "div",
      { class: "task-card-main" },
      h(
        "div",
        { class: "task-card-top" },
        chip(status.label, status.cls),
        h("span", { class: "task-id mono" }, task.id),
        h("span", { class: "muted" }, `${KIND_LABELS[task.kind]} · ${task.repoName}${task.todoId ? ` · from to-do ${task.todoId}` : ""}`),
        task.queuedRequest
          ? chip(
              "⏳ change queued",
              running ? "info" : "warning",
              `${running ? "The manager sends this change request when the run ends" : "A queued change request waits for the task's next run (or for you to send it)"}: ${task.queuedRequest.text}`,
            )
          : null,
      ),
      h("div", { class: "task-title" }, task.title),
      pipelineMini(task),
      agentStrip(task),
      running ? liveLine(task) : resultLine(task),
    ),
    h(
      "div",
      { class: "task-card-side" },
      running && task.currentRound
        ? h("div", { class: "phase" }, `${phaseLabel(task.currentStage, task.phase)} · round ${task.currentRound}/${task.currentRound > budget ? task.currentRound : budget}`)
        : null,
      h("div", { class: "muted small" }, updated),
    ),
  );
}

/** One pill per sub-agent of the task, colored by its live status. */
export function agentStrip(task) {
  const finished = !["queued", "running", "needs-input"].includes(task.status);
  // Tasks that ran before per-agent tracking have no agent records to show.
  if (finished && !(task.agents ?? []).length) return null;
  const byRole = new Map((task.agents ?? []).map((agent) => [agent.role, agent]));
  return h(
    "div",
    { class: "agent-strip" },
    rolesForTask(task).map((role) => {
      const agent = byRole.get(role);
      const label = !agent && task.status === "completed" ? "Not needed" : agentStatusInfo(agent).label;
      return h(
        "span",
        {
          class: `agent-pill agent-${agent?.status ?? (task.status === "completed" ? "unused" : "pending")}`,
          title: `${ROLE_LABELS[role]}: ${label}${agent?.model ? ` · ${agent.model}` : ""}`,
        },
        h("span", { class: "agent-dot", "aria-hidden": "true" }),
        ROLE_LABELS[role],
      );
    }),
  );
}

function liveLine(task) {
  if (task.status === "needs-input") return h("div", { class: "task-activity attention-text" }, "An agent is waiting for your answer");
  const active = (task.agents ?? []).find((agent) => agent.status === "working");
  if (!active && !task.activity) return null;
  const role = active?.role ?? task.activity?.role;
  const now = task.activity?.role === role ? task.activity.text : active?.lastActivity;
  return h(
    "div",
    { class: "task-activity" },
    roleTag(role),
    h("span", { class: "ellipsis" }, [active?.assignment, now ? `now: ${now}` : null].filter(Boolean).join(" — ")),
  );
}

function resultLine(task) {
  if (task.status === "completed" && isCodeReviewTask(task)) {
    const review = task.review;
    return h(
      "div",
      { class: `task-result ${review?.agreed === false ? "warn" : "ok"}` },
      review?.published ? "✓ Review published" : "✓ Review ready",
      review ? h("span", { class: "muted" }, ` · keeping ${review.kept} of ${review.comments} comment(s)`) : null,
      review?.agreed === true ? h("span", { class: "muted" }, " · both reviewers agree") : review?.agreed === false ? h("span", { class: "muted" }, " · the reviewers disagree on some items") : null,
      review?.pullRequest ? h("span", { class: "result-badge pr", title: review.pullRequest.url ?? "" }, `PR #${review.pullRequest.number}`) : null,
    );
  }
  if (task.status === "completed") {
    const tests = task.tests;
    const testsLast = (task.outcomeStage ?? (task.plan?.stages ?? task.stages.map((stage) => stage.kind)).at(-1)) === "testing";
    const testText = tests
      ? ` · tests ${tests.status}${tests.total !== undefined ? ` (${tests.passed ?? tests.total - (tests.failed ?? 0)}/${tests.total})` : ""}`
      : "";
    const push = task.push;
    const headline = task.notRun?.length
      ? "Coding not approved · tests not run"
      : task.testsUnverified
        ? "Tests could not verify the change"
        : testsLast
          ? task.approved
            ? "✓ Tests pass"
            : "Tests failing"
          : task.approved
            ? "✓ Approved"
            : "Not approved";
    return h(
      "div",
      { class: `task-result ${task.approved && !task.warning ? "ok" : "warn"}` },
      headline,
      task.shortStat ? h("span", { class: "muted" }, ` · ${task.shortStat}`) : null,
      testText ? h("span", { class: "muted" }, testText) : null,
      !task.approved && task.openComments && !task.testsUnverified
        ? h("span", { class: "muted" }, ` · ${task.openComments} ${testsLast && !task.notRun?.length ? "failure" : "open comment"}(s)`)
        : null,
      task.warning ? h("span", { class: "result-badge warn", title: task.warning }, "⚠ check before merging") : null,
      push?.status === "pushed" ? h("span", { class: "result-badge ok", title: `Pushed to ${push.remote}/${push.branch}` }, "↑ pushed") : null,
      push?.status === "pushing" ? h("span", { class: "result-badge" }, "pushing…") : null,
      push?.status === "failed" ? h("span", { class: "result-badge danger", title: push.reason ?? "" }, "push failed") : null,
      task.pullRequest ? h("span", { class: "result-badge pr", title: task.pullRequest.url }, `PR ${task.pullRequest.number ? `#${task.pullRequest.number}` : "open"}${task.pullRequest.draft ? " (draft)" : ""}`) : null,
    );
  }
  // A task that did not finish may have pushed (or opened a pull request with) its approved work.
  const delivered = [
    task.push?.status === "pushed" ? h("span", { class: "result-badge ok", title: `Pushed the approved work to ${task.push.remote}/${task.push.branch}` }, "↑ approved work pushed") : null,
    task.pullRequest ? h("span", { class: "result-badge pr", title: task.pullRequest.url }, `PR ${task.pullRequest.number ? `#${task.pullRequest.number}` : "open"}${task.pullRequest.draft ? " (draft)" : ""}`) : null,
  ].filter(Boolean);
  if (task.error) return h("div", { class: "task-activity danger" }, h("span", { class: "ellipsis" }, task.error), delivered);
  return delivered.length ? h("div", { class: "task-result" }, delivered) : null;
}
