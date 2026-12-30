import { del, download, get, patch, post, put } from "../lib/api.js";
import {
  agentStatusInfo,
  chip,
  clock,
  compactNumber,
  confirmDialog,
  copyButton,
  copyText,
  duration,
  h,
  isCodeReviewTask,
  isDocStage,
  isReviewerRole,
  KIND_LABELS,
  phaseLabel,
  relTime,
  ROLE_DESCRIPTIONS,
  ROLE_ICONS,
  ROLE_LABELS,
  ROLE_SKILLS,
  roleTag,
  rolesForTask,
  setContent,
  shortSha,
  spinner,
  STAGE_LABELS,
  statusInfo,
  toast,
  watchUserToggles,
  worksDetached,
} from "../lib/dom.js";
import { renderDiff, renderMarkdown } from "../lib/markdown.js";
import { labelOf, RETRO_CATEGORIES, RETRO_SEVERITY, RETRO_STATUS, RETRO_TARGETS } from "../lib/retro.js";
import { standardsSourceLabel, standardsView } from "../lib/standards.js";
import { state, subscribe } from "../lib/store.js";
import { loadModels, modelOptions } from "./models.js";

const ACTIVE = ["queued", "running", "needs-input"];

/** Another task, as a link when the hub still has it (its title on hover). */
const taskLink = (id) => {
  const other = state.tasks.get(id);
  return other ? h("a", { class: "mono", href: `#/tasks/${encodeURIComponent(id)}`, title: other.title }, id) : h("span", { class: "mono" }, id);
};
const REVIEWER_ROLE = { design: "design-reviewer", document: "doc-reviewer", coding: "code-reviewer", testing: "executor" };
const AUTHOR_ROLE = { design: "designer", document: "writer", coding: "coder", testing: "fixer" };
const TEST_STATUS = { passed: ["Passed", "success"], failed: ["Failed", "danger"], blocked: ["Blocked", "warning"] };
const UNIT_TEST_STATUS = { passed: ["Unit tests pass", "success"], failed: ["Unit tests fail", "danger"], blocked: ["Unit tests blocked", "warning"] };
const CATEGORY_CLASS = { "product-bug": "danger", "test-bug": "warning", environment: "neutral", flaky: "info", integrity: "danger", unknown: "neutral" };
const STAGE_STATUS = {
  pending: ["Pending", "neutral"],
  running: ["In progress", "running"],
  approved: ["Approved", "success"],
  "not-approved": ["Not approved", "warning"],
  failed: ["Failed", "danger"],
  cancelled: ["Cancelled", "neutral"],
  skipped: ["Dropped", "neutral"],
};
const SEVERITY_CLASS = { blocker: "danger", major: "warning", minor: "info", nit: "neutral" };
/** Who makes and who verifies a change request in each stage. */
const CHANGE_TEAMS = {
  design: "the designer revises the design, the design reviewer verifies",
  coding: "the comment resolver changes the code, the code reviewer verifies",
  testing: "the test fixer makes the change, the test executor re-runs and verifies",
  document: "the technical writer revises the document, the doc reviewer verifies",
};
const PROVIDER_NAMES = { github: "GitHub", "azure-devops": "Azure DevOps", gitlab: "GitLab", bitbucket: "Bitbucket" };
const REVIEW_PHASE_TITLES = { findings: "Independent reviews", positions: "Discussion", final: "Final review", signoff: "Sign-off" };
const POSITION_CLASS = { agree: "success", disagree: "danger", refine: "info" };
const REVIEW_EVENT_LABELS = { COMMENT: "Comment", REQUEST_CHANGES: "Request changes", APPROVE: "Approve" };
const SEVERITY_ORDER = ["blocker", "major", "minor", "nit"];
/** Testing stages pass or fail rather than being approved. */
const stageStatus = (stage) =>
  stage.kind === "testing" && stage.status === "approved"
    ? ["Tests pass", "success"]
    : stage.kind === "testing" && stage.status === "not-approved" && stage.unverified
      ? [stage.unverified.reason === "blocked" ? "Tests blocked" : "Not verified (environment)", "warning"]
      : stage.kind === "testing" && stage.status === "not-approved"
        ? ["Tests failing", "warning"]
        : stage.status === "skipped"
          ? [`Dropped${stage.skippedFor ? ` for ${stage.skippedFor}` : ""}`, "neutral"]
          : (STAGE_STATUS[stage.status] ?? [stage.status, "neutral"]);
/** Tasks that are running cannot take change requests until they stop. */
const RUNNING = ["running", "needs-input"];

/** The last stage that ran: dropped stages and stages waiting for approved code do not count. */
function lastRanStage(task) {
  const notRun = task.result?.notRun ?? [];
  return task.stages.filter((stage) => stage.status !== "skipped" && !notRun.includes(stage.kind)).at(-1);
}

/** The stage the result describes: the code's stage that holds the approval back (coding, then the tests), else the last that ran. */
function outcomeStage(task) {
  const kind = task.result?.outcomeStage;
  return (kind && task.stages.find((stage) => stage.kind === kind)) || lastRanStage(task);
}

/** What continuing an unapproved task does: re-run blocked tests, fix failing ones, or continue the review loop. */
function continueLabel(task) {
  if (task.result?.notRun?.length) return "Continue review loop";
  if (task.result?.testsUnverified) return "Run the tests again";
  return outcomeStage(task)?.kind === "testing" ? "Continue fixing" : "Continue review loop";
}

function continueTitle(task) {
  if (task.result?.notRun?.length) return "Continue the coding stage's review loop; the tests run once it is approved";
  if (task.result?.testsUnverified) return "Run the tests again (e.g. once the environment is fixed)";
  return "Run more rounds";
}

/** What the manager decided for a change request, in words: "adds Coding; the task became Design → Coding". */
function describeChangePlan(request) {
  const plan = request.plan;
  if (!plan) return null;
  if (plan.initial) return "covered by the manager's first plan";
  const parts = [];
  if (request.round && request.stage) parts.push(`the ${STAGE_LABELS[request.stage]} team revises its work`);
  else if (request.stage && !plan.added.includes(request.stage)) parts.push(`the ${STAGE_LABELS[request.stage]} team takes it on`);
  if (plan.added.length) parts.push(`adds ${plan.added.map((kind) => STAGE_LABELS[kind]).join(", ")}`);
  if (plan.dropped.length) parts.push(`drops ${plan.dropped.map((kind) => STAGE_LABELS[kind]).join(", ")}`);
  if (plan.kind) parts.push(`the task became ${KIND_LABELS[plan.kind.to]}`);
  return parts.join("; ") || "the remaining stages continue";
}

/** "1 added (R4) · 1 changed (R1) · 1 removed (R3)": what a revision of a code review changed. */
function describeChanges(changes) {
  if (!changes) return "";
  const parts = [
    ["added", changes.added],
    ["changed", changes.revised],
    ["removed", changes.removed],
  ]
    .filter(([, ids]) => ids.length)
    .map(([verb, ids]) => `${ids.length} ${verb} (${ids.join(", ")})`);
  return parts.length ? parts.join(" · ") : "no comment changed";
}

/** The change requests the latest revision of a code review handled (they share its final-review round), and its outcome. */
function latestRevision(task) {
  const revised = (task.changeRequests ?? []).filter((request) => request.review?.changes);
  const last = revised.at(-1);
  if (!last) return null;
  return { requests: revised.filter((request) => request.review.round === last.review.round), outcome: last.review };
}

/** The same change requests (IDs), in any order. */
const sameIds = (a = [], b = []) => a.length === b.length && a.every((value) => b.includes(value));
/** "Request", or "Requests (3)": the original request, the change requests after it and the one queued. */
const requestsTabLabel = (task) => {
  const later = (task.changeRequests?.length ?? 0) + (task.queuedRequest ? 1 : 0);
  return later ? `Requests (${later + 1})` : "Request";
};
/** "requested 5m ago" - or, for a request the user queued while the task ran, "queued 20m ago while the task ran, sent 5m ago". */
const requestedText = (request) =>
  request.queuedAt ? `queued ${relTime(request.queuedAt)} while the task ran, sent ${relTime(request.requestedAt)}` : `requested ${relTime(request.requestedAt)}`;
const REVISION_LABELS = { added: "new", revised: "changed", removed: "removed" };
const roundsTabLabel = (task) => (task.stages.length && task.stages.every((stage) => stage.kind === "testing") ? "Test runs" : "Rounds");

// ---- Retrospectives ------------------------------------------------------------------------------
const RETRO_DECISIONS = [
  ["accepted", "Accept"],
  ["deferred", "Defer"],
  ["rejected", "Reject"],
];
/** The retrospective's downloads: the proposals for the repository (its agent setup and CI), and those for Agent Hub. */
const RETRO_LEVELS = [
  {
    level: "repo",
    targets: ["repo", "ci"],
    label: "Repository",
    title: "Download the repository's proposals",
    about: (task) => `For an agent working in ${task.repoName}: the proposals for its agent setup and its CI that you pick.`,
  },
  {
    level: "hub",
    targets: ["hub"],
    label: "Agent Hub",
    title: "Download Agent Hub's proposals",
    about: () => "For an agent working on Agent Hub: the proposals for its skills, prompts, tools and workflow that you pick.",
  },
];
/** A task can be looked back on once it has finished, when agents worked on it. */
const canLookBack = (task) => !ACTIVE.includes(task.status) && Boolean(task.agents?.length || task.sessions?.length);
const retroTabLabel = (task) =>
  task.retro?.status === "done" ? `Retrospective (${task.retro.candidates.length})` : task.retro?.status === "running" ? "Retrospective …" : "Retrospective";
/** The to-do is still on the list (a proposal's to-do can be deleted there). */
const onTodoList = (id) => state.todos.some((todo) => todo.id === id);

/**
 * A skill an agent was asked to load (required: a repository skill its task requires), marked once it loaded it;
 * `repo`: the related repository it comes from.
 */
function skillChip(name, loaded, required, repo) {
  const from = repo ? ` (from the related repository ${repo})` : "";
  const title = required
    ? loaded
      ? `Repository skill this task requires${from}: loaded`
      : `Repository skill this task requires${from}: not loaded yet`
    : loaded
      ? `Loaded${from}`
      : "The agent is asked to load it";
  return h(
    "span",
    { class: `skill-chip${loaded ? " loaded" : ""}${required ? " required" : ""}`, title },
    loaded ? `✓ ${name}` : name,
    repo ? h("span", { class: "skill-repo" }, ` · ${repo}`) : null,
  );
}
/**
 * The Timeline tab shows the latest this many events, and as many more each time the user asks for earlier ones: a long
 * run has tens of thousands, and a page holding them all is slow to lay out.
 */
const TIMELINE_WINDOW = 500;
const EVENT_ICONS = {
  status: "●",
  phase: "▸",
  info: "ℹ",
  warning: "⚠",
  error: "✕",
  "agent.message": "✦",
  "tool.start": "›",
  submission: "✎",
  review: "◎",
  commit: "⎇",
  "input.request": "?",
  "input.answer": "↩",
};

const meta = (label, ...value) => h("div", { class: "meta" }, h("div", { class: "meta-label" }, label), h("div", { class: "meta-value" }, value));
const excerpt = (text, max = 280) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
/** "12 tests · 11 passed · 1 failed · 2 skipped · 1 unrelated failure" */
const testCounts = (run) =>
  [
    run.total !== undefined ? `${run.total} test${run.total === 1 ? "" : "s"}` : null,
    run.passed !== undefined ? `${run.passed} passed` : null,
    run.failed ? `${run.failed} failed` : null,
    run.skipped ? `${run.skipped} skipped` : null,
    run.unrelatedFailures?.length ? `${run.unrelatedFailures.length} unrelated failure${run.unrelatedFailures.length === 1 ? "" : "s"}` : null,
  ]
    .filter(Boolean)
    .join(" · ") || "no counts reported";

/** Failing tests the change has nothing to do with: reported, not fixed by the task. */
const unrelatedFailuresBlock = (failures) =>
  failures?.length
    ? h(
        "details",
        { class: "sub-block" },
        h("summary", { class: "label" }, `Unrelated failing tests, left for their owners (${failures.length})`),
        h("ul", { class: "small" }, failures.map((failure) => h("li", {}, h("span", { class: "mono" }, failure.test), ` — ${failure.reason}`))),
      )
    : null;

export function taskDetailView(root, { params }) {
  const id = params[0];
  let task = null;
  const events = [];
  let lastSeq = 0;
  let stream = null;
  let reconnectTimer = null;
  let disposed = false;
  // A tab the link names (#/tasks/<id>?tab=retro); one the task does not have falls back to the first.
  let activeTab = params[1] || "conversation";
  let showTools = true;
  let docRound = null;
  let docMode = "rendered";
  let docFrame = null;
  // The document shown in the Documents tab (null: the first one).
  let docPath = null;
  // Code review: comments being edited (id -> draft), the review text draft, and the publish state from the server.
  const commentDrafts = new Map();
  let bodyDraft = null;
  let reviewBusy = false;
  let publishInfo = null;
  let publishInfoKey = null;
  let showDropped = false;
  let diffSelection = null;
  let renderedInputId = null;
  // A retrospective request (start, stop, triage, to-do) is in flight.
  let retroBusy = false;
  const signatures = {};
  const toolRows = new Map();
  const toolStatus = new Map();
  const live = { role: null, messageId: null, text: "" };
  /**
   * What changed since the page last showed live updates. They arrive many times a second (streamed text, tool calls,
   * activity, the task itself): the page shows them once per frame and reads the layout at most once per frame, which
   * keeps a page with a long history quick to type in.
   */
  const changes = { task: false, activity: false, stream: false, tools: false, rows: [] };
  let frame = 0;
  // The Timeline tab shows its latest events; `timelineFrom` is the first event it shows (earlier ones on request).
  let timelineFrom = 0;
  // The page keeps the end of the timeline in view while the user is there.
  let followTimeline = false;
  let autoScrollY = -1;
  // Push / pull request state: what the remote supports (GET /pull-request) and in-flight actions.
  let remoteInfo = null;
  let remoteInfoKey = null;
  let pushBusy = false;
  let prBusy = false;
  let createPageUrl = null;
  // Text typed into the Request changes dialog, kept if the dialog is closed or the request fails.
  let requestDraft = "";
  // The same for the queued request's dialog: { key: "new" or the version being edited, text }.
  let queuedDraft = null;
  const deliveryHero = h("div", { class: "delivery" });
  const deliveryResult = h("div", { class: "delivery" });

  // The title row's parts stay in place across renders (a running task re-renders often), so that the title's
  // editor - and the focus in it - survive them.
  const titleTop = h("div", { class: "task-card-top" });
  const titleHeading = h("h1", { class: "detail-title" });
  const renameButton = h("button", { class: "btn btn-ghost btn-xs detail-rename", type: "button", title: "Rename this task", "aria-label": "Rename task", onclick: startRename }, "✎");
  const titleLine = h("div", { class: "detail-title-line" });
  const requestsLink = h("button", {
    class: "btn-link requests-link",
    type: "button",
    hidden: true,
    title: "What you asked for: the original request and every change request after it",
    onclick: () => selectTab("requests"),
  });
  const titleActions = h("div", { class: "detail-actions" });
  const titleBox = h("div", { class: "detail-title-row" }, h("div", { class: "grow" }, titleTop, titleLine, requestsLink), titleActions);
  /** The open title editor: { input, save, cancel, hint, busy }. */
  let titleEditor = null;
  const metaBox = h("div", { class: "meta-grid" });
  const heroBox = h("div");
  const heroElapsed = h("span", { class: "muted small mono" });
  const inputBox = h("div");
  const queuedBox = h("div");
  const planBox = h("div");
  const agentsBox = h("section", { class: "agents" });
  const pipelineBox = h("div");
  const streamRole = h("span", { class: "muted small" });
  const streamPre = h("pre", { class: "stream", "aria-live": "off" });
  const liveActivity = h("div", { class: "live-activity" });
  const liveTools = h("div", { class: "live-tools" });
  const liveHead = h("div", { class: "live-head" });
  const liveBox = h(
    "div",
    { class: "card live", hidden: true },
    liveHead,
    liveActivity,
    h("div", { class: "live-grid" }, h("div", {}, h("div", { class: "label" }, "Agent output ", streamRole), streamPre), h("div", {}, h("div", { class: "label" }, "Recent tool calls"), liveTools)),
  );
  const tabsBar = h("div", { class: "tabs", role: "tablist" });
  const tabBody = h("div", { class: "tab-body" });
  const timelineList = h("div", { class: "timeline" });
  const timelineEarlierButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", onclick: showEarlierEvents });
  const timelineEarlier = h("div", { class: "timeline-earlier", hidden: true }, timelineEarlierButton);

  root.append(
    h("a", { class: "back", href: "#/tasks" }, "← Tasks"),
    h("div", { class: "detail-header" }, titleBox, metaBox),
    heroBox,
    inputBox,
    queuedBox,
    planBox,
    agentsBox,
    pipelineBox,
    liveBox,
    tabsBar,
    tabBody,
  );
  const body = h("div", { class: "card" }, spinner("Loading task…"));
  tabBody.append(body);

  load();
  const ticker = setInterval(() => task && ACTIVE.includes(task.status) && renderMeta(), 5000);
  // A proposal's to-do deleted on the to-do list offers "Add to to-do list" again.
  const unsubscribe = subscribe((kind) => kind === "todos" && task && activeTab === "retro" && renderRetro(false));
  const heroTicker = setInterval(() => {
    if (task && ["running", "needs-input"].includes(task.status) && task.phaseStartedAt) {
      heroElapsed.textContent = `${duration(task.phaseStartedAt)} in this step`;
    }
  }, 1000);
  // The sandboxed document viewer reports its content height so the iframe can fit it.
  const onFrameMessage = (event) => {
    if (!docFrame || event.source !== docFrame.contentWindow || event.data?.type !== "hub-doc-height") return;
    const height = Number(event.data.height);
    if (Number.isFinite(height)) docFrame.height = String(Math.min(Math.max(Math.ceil(height) + 4, 320), 40000));
  };
  window.addEventListener("message", onFrameMessage);
  // The user's scrolling decides whether the page keeps the end of the timeline in view: back at the end, it does again.
  // A scroll that ends where the page last scrolled to by itself is the page's own, also if the page grew since.
  const onWindowScroll = () => {
    if (activeTab !== "timeline") return;
    const own = Math.abs(window.scrollY - autoScrollY) <= 1;
    if (own && followTimeline) return;
    if (atPageEnd()) followTimeline = true;
    else if (!own) followTimeline = false;
  };
  window.addEventListener("scroll", onWindowScroll, { passive: true });
  // A message the user opens to read stops the page from following, unless the end is still in view.
  watchUserToggles(
    timelineList,
    () => (followTimeline = false),
    () => (followTimeline = activeTab === "timeline" && atPageEnd()),
  );

  async function load() {
    try {
      const data = await get(`/api/tasks/${encodeURIComponent(id)}`);
      if (disposed) return;
      task = data.task;
      for (const event of data.events) acceptEvent(event, false);
      renderAll();
      // Opened on a tab (e.g. the Agents page's link to a retrospective): show it, not the top of the page.
      if (params[1] && activeTab === params[1]) tabsBar.scrollIntoView({ block: "start" });
      connect();
    } catch (error) {
      setContent(tabBody, h("div", { class: "callout callout-danger" }, error.message));
    }
  }

  function connect() {
    if (disposed) return;
    stream = new EventSource(`/api/tasks/${encodeURIComponent(id)}/stream?after=${lastSeq}`);
    stream.onmessage = (message) => handle(JSON.parse(message.data));
    stream.onerror = () => {
      stream.close();
      if (!disposed) reconnectTimer = setTimeout(connect, 2000);
    };
  }

  function handle(message) {
    switch (message.type) {
      case "task":
        task = message.task;
        changes.task = true;
        schedule();
        break;
      case "event":
        acceptEvent(message.event, true);
        break;
      case "delta":
        if (message.messageId !== live.messageId) {
          live.messageId = message.messageId;
          live.text = "";
        }
        live.role = message.role;
        live.text = (live.text + message.text).slice(-12_000);
        changes.stream = true;
        schedule();
        break;
      case "activity":
        if (task) {
          task.activity = message.activity;
          changes.activity = true;
          schedule();
        }
        break;
    }
  }

  function acceptEvent(event, isLive) {
    if (event.seq <= lastSeq) return;
    lastSeq = event.seq;
    events.push(event);
    if (event.type === "tool.done") {
      const success = event.data?.success !== false;
      toolStatus.set(event.data?.toolCallId, { success, error: event.text });
      updateToolRow(event.data?.toolCallId);
    }
    if (!isLive) return;
    if (event.type === "tool.start" || event.type === "tool.done") changes.tools = true;
    if (activeTab === "timeline" && signatures.timelineRendered && shownInTimeline(event)) changes.rows.push(event);
    schedule();
  }

  function schedule() {
    if (!frame && !disposed) frame = requestAnimationFrame(flush);
  }

  /** Shows the live updates that came in since the last frame. */
  function flush() {
    frame = 0;
    if (!task) return;
    // First, while the rest of the page is still laid out: the streamed text box is then laid out on its own.
    if (changes.stream) {
      changes.stream = false;
      streamRole.textContent = live.role ? `· ${ROLE_LABELS[live.role] ?? live.role}` : "";
      streamPre.textContent = live.text;
      streamPre.scrollTop = streamPre.scrollHeight;
    }
    // The page grew: the end of the timeline moved down.
    let grew = false;
    if (changes.task) {
      changes.task = changes.activity = changes.tools = false;
      renderAll();
      grew = true;
    }
    if (changes.activity) {
      changes.activity = false;
      renderLiveHead();
      renderHero();
    }
    if (changes.tools) {
      changes.tools = false;
      renderLiveTools();
    }
    if (changes.rows.length) {
      appendTimelineRows(changes.rows.splice(0));
      grew = true;
    }
    if (grew && followTimeline && activeTab === "timeline") {
      window.scrollTo({ top: document.documentElement.scrollHeight });
      autoScrollY = window.scrollY;
    }
  }

  function atPageEnd() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
  }

  // ---- rendering --------------------------------------------------------------------------

  function renderAll() {
    if (!task) return;
    renderTitle();
    renderMeta();
    renderHero();
    renderInput();
    renderQueued();
    renderPlan();
    renderAgents();
    renderPipeline();
    renderLive();
    renderTabs();
    renderActiveTab(false);
  }

  /** What the manager decided (Auto tasks, and tasks it re-planned for a change request): which stages run and each team's assignment. */
  function renderPlan() {
    const replans = (task.changeRequests ?? []).filter((request) => request.plan && !request.plan.initial);
    const signature = JSON.stringify([task.kind, task.plan, task.status, task.phase, task.review?.target, replans.map((request) => [request.id, request.plan])]);
    if (signatures.plan === signature) return;
    signatures.plan = signature;
    if (task.kind !== "auto" && !task.plan) {
      setContent(planBox);
      return;
    }
    const plan = task.plan;
    if (!plan) {
      const planning = ["running", "needs-input"].includes(task.status);
      setContent(
        planBox,
        h(
          "section",
          { class: "card plan-card" },
          h("div", { class: "plan-head" }, h("span", { class: "plan-badge", "aria-hidden": "true" }, "◆"), h("strong", {}, "Manager's plan")),
          planning
            ? spinner("The manager is reading the request and the repository to decide which sub-agents to create…")
            : h("p", { class: "muted small" }, task.status === "queued" ? "The manager plans this task when it starts." : "The task stopped before the manager finished planning; Retry plans it again."),
        ),
      );
      return;
    }
    const plannedReview = plan.review;
    const reviewTarget = task.review?.target;
    const reviewStatus = task.status === "completed" ? "approved" : ACTIVE.includes(task.status) ? "running" : task.status === "failed" ? "failed" : "pending";
    const planSkills = plannedReview
      ? plannedReview.skills?.length
        ? [["Reviewers", plannedReview.skills]]
        : []
      : plan.stages.filter((stage) => plan.skills?.[stage]?.length).map((stage) => [`${STAGE_LABELS[stage]} team`, plan.skills[stage]]);
    setContent(
      planBox,
      h(
        "section",
        { class: "card plan-card" },
        h(
          "div",
          { class: "plan-head" },
          h("span", { class: "plan-badge", "aria-hidden": "true" }, "◆"),
          h("strong", {}, "Manager's plan"),
          plan.direct ? chip("assigned directly", "info", "The request names the change to review, so the manager assigned the reviewers without planning") : null,
          plan.fallback ? chip("derived from keywords", "warning", "The planner did not submit a plan; the hub chose from the request") : null,
          h("span", { class: "spacer" }),
          h("span", { class: "muted small" }, plan.plannedAt ? `planned ${clock(plan.plannedAt)}` : ""),
        ),
        h(
          "div",
          { class: "plan-flow" },
          plannedReview
            ? h(
                "span",
                { class: `plan-stage plan-${reviewStatus}` },
                "Code review",
                h("span", { class: "plan-roles" }, `${ROLE_LABELS["lead-reviewer"]} · ${ROLE_LABELS["peer-reviewer"]}`),
              )
            : plan.stages.map((stage, index) => [
                index ? h("span", { class: "plan-arrow", "aria-hidden": "true" }, "→") : null,
                h(
                  "span",
                  { class: `plan-stage plan-${task.stages.find((candidate) => candidate.kind === stage)?.status ?? "pending"}` },
                  STAGE_LABELS[stage],
                  h("span", { class: "plan-roles" }, rolesForTask({ kind: "auto", plan: { stages: [stage] } }).slice(1).map((role) => ROLE_LABELS[role]).join(" · ")),
                ),
              ]),
        ),
        replans.some((request) => request.plan.rationale === plan.rationale) ? null : h("p", { class: "plan-rationale" }, plan.rationale),
        replans.length
          ? h(
              "div",
              { class: "plan-replans" },
              h("div", { class: "label" }, "Re-planned for your change requests"),
              replans.map((request) =>
                h(
                  "div",
                  { class: "plan-replan small" },
                  h("span", { class: "mono comment-id" }, request.id),
                  " ",
                  request.plan.fallback ? h("span", { class: "muted" }, "The manager could not re-plan; ") : null,
                  describeChangePlan(request),
                  !request.plan.fallback && request.plan.rationale ? h("span", { class: "muted" }, ` — ${request.plan.rationale}`) : null,
                ),
              ),
            )
          : null,
        plannedReview
          ? h(
              "p",
              { class: "small" },
              h("span", { class: "muted" }, "Reviewing "),
              reviewTarget ? reviewTargetLabel(reviewTarget) : h("span", { class: "mono" }, plannedReview.target),
            )
          : null,
        planSkills.length
          ? h(
              "p",
              { class: "small plan-skills" },
              h("span", { class: "muted" }, "Repository skills the manager requires: "),
              planSkills.map(([team, names], index) => [index ? h("span", { class: "muted" }, " · ") : null, `${team}: `, names.map((name) => h("span", { class: "skill-chip" }, name))]),
            )
          : null,
        plan.briefing
          ? h("details", { class: "plan-assignments" }, h("summary", {}, "Briefing on the repository the manager gave every sub-agent"), h("div", { class: "plan-assignment" }, renderMarkdown(plan.briefing)))
          : null,
        plannedReview?.instructions
          ? h(
              "details",
              { class: "plan-assignments" },
              h("summary", {}, "Assignment the manager gave the reviewers"),
              h("div", { class: "plan-assignment" }, renderMarkdown(plannedReview.instructions)),
            )
          : plan.stages.some((stage) => plan.instructions?.[stage])
            ? h(
                "details",
                { class: "plan-assignments" },
                h("summary", {}, "Assignments the manager gave each team"),
                plan.stages.map((stage) =>
                  plan.instructions?.[stage]
                    ? h("div", { class: "plan-assignment" }, h("div", { class: "label" }, `${STAGE_LABELS[stage]} team`), renderMarkdown(plan.instructions[stage]))
                    : null,
                ),
              )
            : null,
      ),
    );
  }

  function renderTitle() {
    const status = statusInfo(task);
    const review = isCodeReviewTask(task);
    const actions = [];
    if (RUNNING.includes(task.status)) {
      actions.push(
        h(
          "button",
          {
            class: "btn",
            title: task.queuedRequest
              ? "Change or discard the change request waiting for this run to end"
              : review
                ? "The reviewers are at work: queue a change request, and the manager sends it to them when they finish"
                : "The task is running: queue a change request, and the manager sends it when this run ends",
            onclick: queueChanges,
          },
          task.queuedRequest ? "✎ Edit queued request" : "⏳ Queue a change request",
        ),
      );
    }
    if (["failed", "cancelled", "interrupted"].includes(task.status)) actions.push(h("button", { class: "btn btn-primary", onclick: () => retryTask(false) }, "Retry"));
    if (!review && task.status === "completed" && task.result && !task.result.approved) {
      actions.push(h("button", { class: "btn btn-primary", title: continueTitle(task), onclick: () => retryTask(true) }, continueLabel(task)));
    }
    if (!RUNNING.includes(task.status)) {
      actions.push(
        h(
          "button",
          {
            class: "btn",
            title: review
              ? "Ask the reviewers to change the review: the lead reviewer revises it, the peer reviewer checks the revision"
              : "Ask for changes: the manager re-evaluates the task and assigns the teams to handle them",
            onclick: requestChanges,
          },
          "✎ Request changes",
        ),
      );
    }
    actions.push(
      h(
        "a",
        {
          class: "btn",
          href: `#/chat?task=${encodeURIComponent(task.id)}`,
          title: "Ask a Copilot agent about this task in a live chat: it answers from the task's request, plan, results, review comments, documents, code changes and history",
        },
        "💬 Chat about this task",
      ),
    );
    if (task.retro || canLookBack(task)) {
      actions.push(
        h(
          "button",
          {
            class: "btn",
            title: task.retro
              ? "The retrospective of this task: proposals for the agents' environment"
              : "Look back on this task: an agent reads what happened (sanitized) and proposes changes to the repository's agent setup, its CI and Agent Hub",
            onclick: openRetro,
          },
          task.retro?.status === "running" ? "🔍 Retrospective …" : "🔍 Retrospective",
        ),
      );
    }
    if (ACTIVE.includes(task.status)) actions.push(h("button", { class: "btn btn-danger-outline", onclick: cancelTask }, "Cancel"));
    if (!ACTIVE.includes(task.status)) actions.push(h("button", { class: "btn btn-ghost-danger", onclick: deleteTask }, "Delete"));
    const changes = task.changeRequests?.length ?? 0;
    const queuedNote = task.queuedRequest ? " · 1 queued" : "";
    setContent(
      titleTop,
      chip(status.label, status.cls),
      h("span", { class: "task-id mono" }, task.id),
      chip(KIND_LABELS[task.kind], "outline"),
      task.todoId ? h("a", { class: "chip chip-info-soft", href: "#/todos", title: "This task was sent from the to-do list" }, `from to-do ${task.todoId}`) : null,
    );
    if (titleEditor) renderRenameHint();
    else {
      if (titleHeading.textContent !== task.title) titleHeading.textContent = task.title;
      if (!titleLine.contains(titleHeading)) setContent(titleLine, titleHeading, renameButton);
    }
    requestsLink.hidden = false;
    requestsLink.textContent = changes ? `📝 Original request and ${changes} change request${changes === 1 ? "" : "s"}${queuedNote}` : `📝 Original request${queuedNote}`;
    setContent(titleActions, actions);
  }

  /** Turns the title into a text box: Enter (or Save) renames the task, Esc (or Cancel) leaves it as it was. */
  function startRename() {
    if (titleEditor) {
      titleEditor.input.focus();
      return;
    }
    const input = h("input", { class: "input detail-title-input", type: "text", maxlength: "100", value: task.title, "aria-label": "Task title", autocomplete: "off" });
    const save = h("button", { class: "btn btn-primary btn-sm", type: "submit" }, "Save");
    const cancel = h("button", { class: "btn btn-sm", type: "button", onclick: () => closeRename(true) }, "Cancel");
    const hint = h("small", { class: "muted detail-title-hint" });
    const form = h(
      "form",
      {
        class: "detail-title-edit",
        onsubmit: saveRename,
        onkeydown: (event) => {
          if (event.key !== "Escape" || titleEditor?.busy) return;
          event.preventDefault();
          closeRename(true);
        },
      },
      input,
      save,
      cancel,
      hint,
    );
    input.addEventListener("input", () => (save.disabled = !input.value.trim()));
    titleEditor = { input, save, cancel, hint, busy: false };
    renderRenameHint();
    setContent(titleLine, form);
    input.focus();
    input.select();
  }

  /** What renaming leaves as it was: the task's branch and its pull request keep their names. */
  function renderRenameHint() {
    const kept = task.branch
      ? ` The branch ${task.branch}${task.pullRequest ? " and the pull request keep their names" : " keeps its name"}.`
      : " The task's branch will be named after the new title.";
    titleEditor.hint.textContent = `Enter saves · Esc cancels.${kept}`;
  }

  async function saveRename(event) {
    event.preventDefault();
    const editor = titleEditor;
    if (!editor || editor.busy) return;
    const title = editor.input.value.replace(/\s+/g, " ").trim();
    if (!title) {
      editor.input.focus();
      return;
    }
    if (title === task.title) {
      closeRename(true);
      return;
    }
    editor.busy = true;
    editor.input.readOnly = true;
    editor.save.disabled = editor.cancel.disabled = true;
    try {
      const renamed = await patch(`/api/tasks/${encodeURIComponent(task.id)}`, { title });
      task.title = renamed.title;
      if (titleEditor === editor) closeRename(true);
    } catch (error) {
      toast(error.message, "error");
      editor.busy = false;
      editor.input.readOnly = false;
      editor.save.disabled = editor.cancel.disabled = false;
      editor.input.focus();
    }
  }

  function closeRename(focusButton) {
    if (!titleEditor) return;
    titleEditor = null;
    titleHeading.textContent = task.title;
    setContent(titleLine, titleHeading, renameButton);
    if (focusButton) renameButton.focus();
  }

  function renderMeta() {
    const usage = task.usage ?? {};
    const usageText = `${compactNumber(usage.premiumRequests)} premium req · ${compactNumber((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))} tokens · ${usage.modelCalls ?? 0} calls`;
    if (isCodeReviewTask(task)) {
      const target = task.review?.target;
      const manager = task.kind === "auto" && task.managerModel ? `manager ${task.managerModel} · ` : "";
      setContent(
        metaBox,
        meta("Repository", task.repoName),
        meta("Reviewing", target ? reviewTargetLabel(target) : "—"),
        meta(
          "Change",
          h("span", { class: "mono" }, `${shortSha(task.baseSha)}..${shortSha(target?.headSha)}`),
          task.review?.shortStat ? h("div", { class: "muted small" }, `${task.review.shortStat}${task.review.commits ? ` · ${task.review.commits} commit(s)` : ""}`) : null,
        ),
        meta("Local branch", task.branch ? [h("span", { class: "mono" }, task.branch), " ", copyButton(task.branch)] : "—", h("div", { class: "muted small" }, "points at the reviewed head")),
        meta("Models", h("span", { class: "mono small" }, `${manager}lead ${task.reviewerModel} · peer ${task.peerReviewerModel || task.authorModel}`)),
        meta("Final-review rounds", `up to ${task.roundsBudget ?? task.maxRounds}${task.attempt > 1 ? ` · attempt ${task.attempt}` : ""}`),
        meta("Duration", task.startedAt ? duration(task.startedAt, ACTIVE.includes(task.status) ? null : task.finishedAt) : "—"),
        meta("Usage", usageText),
      );
      return;
    }
    const resolver = task.kind === "coding" || task.kind === "design-coding" || task.kind === "testing" || task.kind === "auto" ? (task.resolverModel && task.resolverModel !== task.authorModel ? ` · resolver/fixer ${task.resolverModel}` : "") : "";
    const manager = (task.kind === "auto" || task.plan) && task.managerModel && task.managerModel !== task.authorModel ? `manager ${task.managerModel} · ` : "";
    setContent(
      metaBox,
      meta("Repository", task.repoName),
      meta("Base", h("span", { class: "mono" }, `${task.baseRef} @ ${shortSha(task.baseSha)}`)),
      meta("Task branch", task.branch ? [h("span", { class: "mono" }, task.branch), " ", copyButton(task.branch)] : "—"),
      meta(
        "Workspaces",
        task.workspaceRoot
          ? [h("span", { class: "mono small break" }, task.workspaceRoot), " ", copyButton(task.workspaceRoot)]
          : task.worktreePath
            ? h("span", { class: "mono small break" }, task.worktreePath)
            : "—",
        h("div", { class: "muted small" }, task.isolation === "worktree" ? "one worktree per agent" : "authors share a worktree on their own branches; reviewers have their own"),
      ),
      meta("Models", h("span", { class: "mono small" }, `${manager}author ${task.authorModel}${resolver} · reviewer ${task.reviewerModel}`)),
      meta("Review rounds", `up to ${task.roundsBudget ?? task.maxRounds}${task.attempt > 1 ? ` · attempt ${task.attempt}` : ""}`),
      meta("Duration", task.startedAt ? duration(task.startedAt, ACTIVE.includes(task.status) ? null : task.finishedAt) : "—"),
      meta(
        "Usage",
        usageText,
      ),
    );
  }

  /** "Pull request #12 ↗ Add retry support (feature/retry → main)" or "feature/x → main". */
  function reviewTargetLabel(target) {
    const pr = target.pullRequest;
    const branches = `${pr?.headBranch ?? target.headRef} → ${pr?.baseBranch ?? target.baseRef}`;
    if (!pr) return h("span", {}, h("span", { class: "mono" }, branches));
    const name = `${pr.provider === "gitlab" ? "Merge request !" : "Pull request #"}${pr.number}`;
    return h(
      "span",
      {},
      pr.url ? h("a", { href: pr.url, target: "_blank", rel: "noopener noreferrer" }, `${name} ↗`) : name,
      pr.title ? h("span", {}, ` ${pr.title}`) : null,
      h("div", { class: "muted small mono" }, `${branches}${pr.author ? ` · by ${pr.author}` : ""}`),
    );
  }

  /** Top-of-page status: what is happening right now, or the outcome once the task has finished. */
  function renderHero() {
    const status = task.status;
    // The change request this run works on (if it was started by one).
    const activeRequest = ACTIVE.includes(status) ? (task.changeRequests ?? []).findLast((request) => request.attempt === task.attempt) : undefined;
    const requestLine = activeRequest
      ? h(
          "div",
          { class: "hero-request" },
          h("span", { class: "mono comment-id" }, activeRequest.id),
          h(
            "span",
            { class: "muted" },
            ` Your change request (${
              activeRequest.routing === "reviewers"
                ? "the reviewers revise the review"
                : activeRequest.stage && !activeRequest.pending
                  ? `${STAGE_LABELS[activeRequest.stage]} stage`
                  : "the manager decides who handles it"
            }): `,
          ),
          `“${excerpt(activeRequest.text, 240)}”`,
        )
      : null;
    if (status === "queued") {
      setContent(
        heroBox,
        h(
          "div",
          { class: "card hero" },
          h("div", { class: "hero-kicker" }, "QUEUED"),
          h("div", { class: "hero-title" }, "Waiting for a free slot"),
          h("div", { class: "muted" }, `Up to ${state.settings?.maxConcurrency ?? 10} tasks run in parallel; this one starts automatically when a slot frees up.`),
          requestLine,
        ),
      );
      return;
    }
    if (status === "running" || status === "needs-input") {
      const working = (task.agents ?? []).find((agent) => agent.status === "working");
      const together = (task.agents ?? []).filter((agent) => agent.status === "working");
      const role = working?.role ?? task.activity?.role;
      const budget = task.roundsBudget ?? task.maxRounds;
      const now = task.activity && task.activity.role === role ? task.activity.text : working?.lastActivity;
      const kicker = [phaseLabel(task.currentStage, task.phase).toUpperCase(), task.currentRound ? `ROUND ${task.currentRound} OF ${Math.max(budget, task.currentRound)}` : null]
        .filter(Boolean)
        .join(" · ");
      heroElapsed.textContent = task.phaseStartedAt ? `${duration(task.phaseStartedAt)} in this step` : "";
      setContent(
        heroBox,
        h(
          "div",
          { class: `card hero hero-live ${status === "needs-input" ? "hero-attention" : ""}` },
          h("div", { class: "hero-top" }, h("span", { class: "pulse", "aria-hidden": "true" }), h("span", { class: "hero-kicker" }, `LIVE · ${kicker}`), h("span", { class: "spacer" }), heroElapsed),
          h(
            "div",
            { class: "hero-main" },
            h("div", { class: `hero-icon role-${role ?? "none"}`, "aria-hidden": "true" }, role ? ROLE_ICONS[role] : "…"),
            h(
              "div",
              { class: "grow" },
              h(
                "div",
                { class: "hero-title" },
                status === "needs-input"
                  ? `${ROLE_LABELS[task.pendingInput?.role] ?? "An agent"} is waiting for your answer`
                  : role === "planner"
                    ? (task.changeRequests ?? []).some((request) => request.pending) && task.stages.length
                      ? "Manager is re-evaluating the task for your change request: which teams handle it"
                      : "Manager is planning: deciding which sub-agents to create and what each should do"
                    : together.length > 1
                      ? `${together.map((agent) => ROLE_LABELS[agent.role]).join(" and ")} are working in parallel: ${phaseLabel(task.currentStage, task.phase).toLowerCase()}`
                      : role
                        ? `${ROLE_LABELS[role]}: ${working?.assignment ?? phaseLabel(task.currentStage, task.phase)}`
                        : phaseLabel(task.currentStage, task.phase),
              ),
              requestLine,
              now ? h("div", { class: "hero-now" }, h("span", { class: "muted" }, "Now: "), h("span", { class: "mono" }, now)) : null,
              working?.lastMessage ? h("div", { class: "hero-message" }, `“${excerpt(working.lastMessage)}”`) : null,
            ),
          ),
        ),
      );
      return;
    }
    if (status === "completed" && task.result && isCodeReviewTask(task)) {
      renderReviewHero();
      return;
    }
    if (status === "completed" && task.result) {
      const result = task.result;
      const lastStage = outcomeStage(task);
      const testsLast = lastStage?.kind === "testing";
      // The latest approval (a change request adds rounds after the first one).
      const approvedRound = lastStage?.rounds.findLast((round) => round.review?.verdict === "approve");
      const reviewer = lastStage ? ROLE_LABELS[REVIEWER_ROLE[lastStage.kind]] : "reviewer";
      const docPath = result.docPath ?? result.designDocPath;
      const docStage = task.stages.find((stage) => isDocStage(stage.kind) && stage.status !== "skipped");
      const documentCount = documentsOfTask().length;
      const tests = result.tests;
      // Later attempts (retries, change requests) report their own run time, not the time since the first run.
      const tookText =
        task.attempt > 1 && task.attemptStartedAt ? `this run took ${duration(task.attemptStartedAt, task.finishedAt)}` : `took ${duration(task.startedAt, task.finishedAt)}`;
      const title = result.notRun?.length
        ? `Coding not approved — ${result.openComments} review comment(s) still open; the tests wait for approved code`
        : result.testsUnverified
          ? `Tests could not verify the change — ${result.testsUnverified === "blocked" ? "the run was blocked" : "only the environment failed"}; validate it yourself`
          : testsLast
            ? result.approved
              ? `✓ All tests pass — verified by the test executor${approvedRound ? ` in round ${approvedRound.n}` : ""}`
              : `Tests still failing — ${result.openComments} failure(s) remain`
            : result.approved
              ? `✓ Approved by the ${reviewer.toLowerCase()}${approvedRound ? ` in round ${approvedRound.n}` : ""}`
              : `Finished without approval — ${result.openComments} review comment(s) still open`;
      setContent(
        heroBox,
        h(
          "div",
          { class: `card hero hero-result ${result.approved && !result.warning ? "hero-ok" : "hero-warn"}` },
          h("div", { class: "hero-top" }, h("span", { class: "hero-kicker" }, "RESULT"), h("span", { class: "spacer" }), h("span", { class: "muted small" }, tookText)),
          h("div", { class: "hero-title" }, title),
          result.warning ? h("div", { class: "callout callout-warning small hero-warning" }, h("strong", {}, "⚠ Check before merging: "), result.warning) : null,
          result.notRun?.length
            ? h(
                "div",
                { class: "muted small" },
                `Not run yet: ${result.notRun.map((kind) => `${STAGE_LABELS[kind]} stage`).join(", ")}. Continue the review loop (or request changes) to finish the coding stage; the tests then run on the approved code.`,
              )
            : null,
          h(
            "div",
            { class: "result-stats" },
            tests ? h("span", {}, chip(...(TEST_STATUS[tests.status] ?? [tests.status, "neutral"])), " ", testCounts(tests)) : null,
            result.unitTests ? h("span", {}, chip(...(UNIT_TEST_STATUS[result.unitTests.status] ?? [result.unitTests.status, "neutral"]))) : null,
            h("span", {}, h("strong", {}, String(result.commits ?? 0)), " commit(s)"),
            result.shortStat ? h("span", {}, result.shortStat) : null,
            docPath ? h("span", {}, docStage?.kind === "document" ? "document " : "design ", h("span", { class: "mono" }, docPath)) : null,
            task.branch ? h("span", {}, "branch ", h("span", { class: "mono" }, task.branch), " ", copyButton(task.branch)) : null,
          ),
          result.summary ? h("div", { class: "hero-summary" }, renderMarkdown(result.summary)) : null,
          deliveryHero,
          h(
            "div",
            { class: "row wrap" },
            docStage
              ? h(
                  "button",
                  { class: "btn btn-sm btn-primary", onclick: () => selectTab("document") },
                  documentCount > 1 ? `View documents (${documentCount})` : docStage.kind === "document" ? "View document" : "View design",
                )
              : null,
            h("button", { class: "btn btn-sm", onclick: () => selectTab("changes") }, "View changes"),
            h("button", { class: "btn btn-sm", onclick: () => selectTab("conversation") }, roundsTabLabel(task)),
            h("button", { class: "btn btn-sm", onclick: () => selectTab("result") }, "Merge instructions"),
            !result.approved ? h("button", { class: "btn btn-sm btn-primary", title: continueTitle(task), onclick: () => retryTask(true) }, continueLabel(task)) : null,
            h("button", { class: "btn btn-sm", title: "Ask the agents for further changes or adjustments", onclick: requestChanges }, "✎ Request changes"),
          ),
        ),
      );
      renderDelivery();
      return;
    }
    const review = isCodeReviewTask(task);
    if (status === "failed") {
      setContent(
        heroBox,
        h(
          "div",
          { class: "callout callout-danger" },
          h("strong", {}, "Failed: "),
          task.error ?? "unknown error",
          h(
            "div",
            { class: "muted small" },
            review ? reviewStoppedNote() : "Retry resumes from the last completed step; the agents' branches and worktrees are kept. Or request changes: the manager re-evaluates the task for them.",
          ),
          stoppedActions(),
        ),
        stoppedDelivery(),
      );
      renderDelivery();
    } else if (status === "interrupted") {
      setContent(
        heroBox,
        h(
          "div",
          { class: "callout callout-warning" },
          review ? ["The hub stopped while the reviewers were working. ", h("div", { class: "muted small" }, reviewStoppedNote())] : "The hub stopped while this task was running. Retry resumes from the last completed step.",
          stoppedActions(),
        ),
        stoppedDelivery(),
      );
      renderDelivery();
    } else if (status === "cancelled") {
      setContent(
        heroBox,
        h(
          "div",
          { class: "callout" },
          review ? ["Cancelled. ", h("div", { class: "muted small" }, reviewStoppedNote())] : "Cancelled. Work committed so far stays on the task branch; Retry resumes from the last completed step.",
          stoppedActions(),
        ),
        stoppedDelivery(),
      );
      renderDelivery();
    } else {
      setContent(heroBox);
    }
  }

  /** What a code review that stopped can do next; a review finished before stays the user's to publish. */
  function reviewStoppedNote() {
    return task.review?.curated
      ? "Retry resumes the revision from its last completed step, or request changes: the reviewers revise the review for them. Until then the review stays as it was - curate and publish it in the Review tab."
      : "Retry resumes the review from its last completed step, or request changes: the reviewers take them into account as they finish the review.";
  }

  /** A task that did not finish can still deliver its approved work: push it, or open a (draft) pull request with it. */
  function stoppedDelivery() {
    if (isCodeReviewTask(task) || !task.branch) return null;
    return h("div", { class: "card delivery-card" }, h("div", { class: "label" }, "Pull request with the approved work"), deliveryHero);
  }

  /** Retry, or ask for changes, on a task that stopped before it finished. */
  function stoppedActions() {
    const review = isCodeReviewTask(task);
    return h(
      "div",
      { class: "row wrap hero-actions" },
      h("button", { class: "btn btn-sm btn-primary", onclick: () => retryTask(false) }, "Retry"),
      h(
        "button",
        {
          class: "btn btn-sm",
          title: review ? "The reviewers revise the review for your request" : "The manager re-evaluates the task and assigns the teams to handle your changes",
          onclick: requestChanges,
        },
        "✎ Request changes",
      ),
      review && task.review?.curated ? h("button", { class: "btn btn-sm", onclick: () => selectTab("review") }, "Review & publish the comments") : null,
    );
  }

  /** A finished code review: what changed, how many comments, whether the reviewers agree, and where it was published. */
  function renderReviewHero() {
    const review = task.review ?? {};
    const final = review.final;
    const kept = (review.curated ?? []).filter((comment) => comment.decision === "keep");
    const signoff = review.signoff;
    const main = review.publications?.find((publication) => publication.main);
    const pr = review.target?.pullRequest;
    const tookText =
      task.attempt > 1 && task.attemptStartedAt ? `this run took ${duration(task.attemptStartedAt, task.finishedAt)}` : `took ${duration(task.startedAt, task.finishedAt)}`;
    const consensus = signoff?.agreed
      ? chip("Both reviewers agree", "success")
      : signoff?.fallback
        ? chip("The peer reviewer did not sign off", "warning")
        : signoff
          ? chip(`The peer reviewer objects to ${signoff.objections.length} item(s)`, "warning")
          : null;
    // The latest revision for the user's change requests, and whether the pull request shows it yet.
    const revision = latestRevision(task);
    const revisedIds = revision?.requests.map((request) => request.id).join(", ");
    const unpublished = Boolean(revision && main && revision.outcome.at > (review.lastPublish?.at ?? main.updatedAt ?? main.at));
    setContent(
      heroBox,
      h(
        "div",
        { class: `card hero hero-result ${signoff && !signoff.agreed ? "hero-warn" : "hero-ok"}` },
        h("div", { class: "hero-top" }, h("span", { class: "hero-kicker" }, "CODE REVIEW"), h("span", { class: "spacer" }), h("span", { class: "muted small" }, tookText)),
        h(
          "div",
          { class: "hero-title" },
          unpublished
            ? `Review revised for ${revisedIds}: publish the updates to ${pr ? `pull request #${pr.number}` : "the pull request"}`
            : main
              ? `✓ Review published on ${pr ? `pull request #${pr.number}` : "the pull request"}`
              : `Code review ready: ${kept.length} comment${kept.length === 1 ? "" : "s"} to publish`,
        ),
        h(
          "div",
          { class: "result-stats" },
          consensus,
          severityChips(kept),
          final ? h("span", {}, `verdict: ${final.verdict === "approve" ? "approve" : "request changes"}`) : null,
          review.shortStat ? h("span", {}, review.shortStat) : null,
          main?.url ? h("a", { href: main.url, target: "_blank", rel: "noopener noreferrer" }, "View on the pull request ↗") : null,
        ),
        revision
          ? h(
              "div",
              { class: "hero-request" },
              h("span", { class: "mono comment-id" }, revisedIds),
              h("span", { class: "muted" }, ` Revised for your change request${revision.requests.length === 1 ? "" : "s"}: `),
              describeChanges(revision.outcome.changes),
            )
          : null,
        final?.changeSummary ? h("div", { class: "hero-summary" }, h("div", { class: "label" }, "What the change does"), renderMarkdown(final.changeSummary)) : null,
        h(
          "div",
          { class: "row wrap" },
          h("button", { class: "btn btn-sm btn-primary", onclick: () => selectTab("review") }, main ? "Review & update the comments" : "Review & publish the comments"),
          h("button", { class: "btn btn-sm", onclick: () => selectTab("discussion") }, "Reviewers' discussion"),
          h("button", { class: "btn btn-sm", onclick: () => selectTab("changes") }, "View changes"),
          h(
            "button",
            { class: "btn btn-sm", title: "Ask the reviewers to change the review: the lead reviewer revises it, the peer reviewer checks the revision", onclick: requestChanges },
            "✎ Request changes",
          ),
        ),
      ),
    );
  }

  /** "2 major · 1 minor" as chips, most severe first. */
  function severityChips(comments) {
    return SEVERITY_ORDER.map((severity) => [severity, comments.filter((comment) => comment.severity === severity).length])
      .filter(([, count]) => count)
      .map(([severity, count]) => chip(`${count} ${severity}`, SEVERITY_CLASS[severity]));
  }

  /** Every document the task's design/document stages wrote, deliverables first, with the rounds each one changed in. */
  function documentsOfTask() {
    const documents = [];
    for (const stage of task.stages.filter((candidate) => isDocStage(candidate.kind))) {
      const rounds = new Map();
      if (stage.docPath) rounds.set(stage.docPath, []);
      for (const round of stage.rounds) {
        const written = round.author?.documents ?? (round.author?.docSnapshot && stage.docPath ? [{ path: stage.docPath }] : []);
        for (const doc of written) {
          if (!rounds.has(doc.path)) rounds.set(doc.path, []);
          rounds.get(doc.path).push(round.n);
        }
      }
      for (const [path, versions] of rounds) {
        if (!versions.length) continue;
        const primary = path === stage.docPath;
        documents.push({
          stage,
          path,
          primary,
          versions,
          format: primary && stage.docFormat ? stage.docFormat : /\.html?$/i.test(path) ? "html" : "markdown",
        });
      }
    }
    return documents;
  }

  /** Where the task's work stands on the remote, plus the push and pull request actions (hero and Result tab). */
  function renderDelivery() {
    if (!task || isCodeReviewTask(task) || ACTIVE.includes(task.status)) return;
    if (task.status === "completed" && !task.result) return;
    refreshRemoteInfo();
    setContent(deliveryHero, deliveryContent());
    setContent(deliveryResult, deliveryContent());
  }

  function refreshRemoteInfo() {
    const key = JSON.stringify([task.id, task.status, task.attempt, task.result?.headSha, task.push?.status, task.push?.sha, task.push?.at, task.pullRequest?.url]);
    if (remoteInfoKey === key) return;
    remoteInfoKey = key;
    get(`/api/tasks/${encodeURIComponent(task.id)}/pull-request`)
      .catch((error) => ({ remote: null, direct: false, supported: false, deliverable: null, error: error.message }))
      .then((info) => {
        if (disposed || remoteInfoKey !== key) return;
        remoteInfo = info;
        renderDelivery();
      });
  }

  function deliveryContent() {
    const completed = task.status === "completed";
    // A task that did not finish delivers only its latest approved work (code or documents).
    const deliverable = remoteInfo?.deliverable;
    if (!completed && !remoteInfo) return h("div", { class: "muted small" }, spinner("Checking the approved work…"));
    if (!completed && !deliverable) {
      return h("div", { class: "muted small" }, "None of this task's work was approved yet, so there is nothing to open a pull request with: retry it or request changes.");
    }
    const target = completed
      ? { sha: task.result.headSha, approved: task.result.approved, changes: Boolean(task.result.commits) }
      : { sha: deliverable.sha, approved: false, changes: deliverable.sha !== task.baseSha };
    const approvedWork = !completed ? deliverable.approved : null;
    // Where the remote branch really stands beyond the approved work: "later" - later, unapproved work of this task
    // pushed earlier (the user can rewind it); "foreign" - commits the local task branch does not have (never replaced).
    const ahead = approvedWork ? (deliverable.remoteAhead ?? null) : null;
    const push = task.push;
    const pullRequest = task.pullRequest ?? remoteInfo?.pullRequest;
    const remote = remoteInfo?.remote ?? null;
    const noChanges = !target.changes;
    const pushing = pushBusy || push?.status === "pushing";
    const behind = !ahead && push?.status === "pushed" && push.sha && target.sha && push.sha !== target.sha;
    const where = push?.remote ? `${push.remote}/${push.branch}` : push?.branch;
    const remoteBranch = `${remote?.name ?? push?.remote ?? "origin"}/${task.branch}`;
    const link = (href, label) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label);

    let status;
    if (pushing) {
      status = [spinner(), h("span", {}, `Pushing ${task.branch} to ${push?.remote ?? remote?.name ?? "the remote"}…`)];
    } else if (ahead) {
      status = [
        h("span", { class: "delivery-icon delivery-bad" }, "⚠"),
        h(
          "span",
          {},
          h("span", { class: "mono" }, remoteBranch),
          ahead.kind === "later" ? " holds later work that was not approved" : " has commits that are not on the local task branch",
        ),
        h("span", { class: "muted" }, `up to ${shortSha(ahead.head)}`),
      ];
    } else if (push?.status === "pushed") {
      status = [
        h("span", { class: "delivery-icon delivery-ok" }, "✓"),
        h("span", {}, push.approved ? "Pushed the approved work to " : "Pushed to ", h("span", { class: "mono" }, where)),
        h("span", { class: "muted" }, `${shortSha(push.sha)} · ${relTime(push.at)}${push.auto ? " · automatically" : ""}`),
        push.webUrl ? link(push.webUrl, "View branch ↗") : null,
        behind ? h("span", { class: "delivery-warn" }, "the branch has newer commits") : null,
      ];
    } else if (push?.status === "failed") {
      status = [h("span", { class: "delivery-icon delivery-bad" }, "✕"), h("span", {}, "Push to ", h("span", { class: "mono" }, where ?? task.branch), " failed")];
    } else if (push?.status === "skipped") {
      status = [h("span", { class: "delivery-icon" }, "–"), h("span", { class: "muted" }, `Not pushed: ${push.reason}`)];
    } else {
      status = [
        h("span", { class: "delivery-icon" }, "–"),
        h("span", { class: "muted" }, !completed ? "Not pushed" : state.settings?.pushOnComplete === false ? "Not pushed (automatic pushes are off)" : "Not pushed yet"),
      ];
    }

    let pushButton = null;
    if (ahead?.kind === "later" && remote && !pushing) {
      pushButton = h(
        "button",
        {
          class: "btn btn-sm",
          title: "Moves the task branch on the remote back to the approved work; the later, unapproved work stays on the local task branch",
          onclick: () => rewindToApprovedWork(ahead, remoteBranch, Boolean(pullRequest)),
        },
        "Rewind to approved work",
      );
    } else if (!ahead && remote && !pushing && !noChanges && (push?.status !== "pushed" || behind)) {
      pushButton = h(
        "button",
        { class: "btn btn-sm", onclick: () => pushTaskBranch(), title: approvedWork ? "Pushes only the approved work to the task branch on the remote" : null },
        push?.status === "failed" ? "Retry push" : behind ? "Push again" : approvedWork ? "Push approved work" : "Push branch",
      );
    }

    let prButton;
    if (pullRequest) {
      prButton = [
        h("a", { class: "btn btn-sm btn-primary", href: pullRequest.url, target: "_blank", rel: "noopener noreferrer" }, `Pull request${pullRequest.number ? ` #${pullRequest.number}` : ""} ↗`),
        pullRequest.draft ? chip("Draft", "neutral") : null,
      ];
    } else {
      const direct = Boolean(remoteInfo?.direct);
      const disabledReason = !remoteInfo
        ? "Checking the repository's remote…"
        : !remote
          ? "No git remote is configured for this repository"
          : !remoteInfo.supported
            ? `Pull requests are not supported for ${remote.url}`
            : noChanges
              ? approvedWork
                ? "The approved work makes no changes"
                : "The task made no changes"
              : ahead?.kind === "later"
                ? "The remote branch holds later work that was not approved: rewind it to the approved work first"
                : ahead
                  ? "The remote branch has commits that are not on the local task branch; the hub does not replace them"
                  : pushing
                    ? "Wait for the push to finish"
                    : null;
      const label = prBusy ? "Creating…" : `Create ${direct && !target.approved ? "draft " : ""}pull request${direct ? "" : " ↗"}`;
      prButton = h(
        "button",
        {
          class: `btn btn-sm ${target.approved || approvedWork ? "btn-primary" : ""}`,
          disabled: Boolean(disabledReason) || prBusy,
          title:
            disabledReason ??
            (approvedWork
              ? "Pushes the approved work and opens a pull request with it (a draft: validate it before merging)"
              : direct
                ? "Pushes the branch if needed and opens the pull request"
                : "Pushes the branch if needed and opens the page to create the pull request"),
          onclick: createPullRequest,
        },
        label,
      );
    }

    const host = remote ? (PROVIDER_NAMES[remote.provider] ?? remote.host ?? "the remote") : null;
    let hint = null;
    if (remoteInfo?.error) hint = `Could not check the remote: ${remoteInfo.error}`;
    else if (remoteInfo && !remote) hint = "No git remote is configured for this repository; add one (git remote add origin <url>) to push the branch and open pull requests.";
    else if (remote && !pullRequest && remoteInfo.supported && !remoteInfo.direct && !noChanges)
      hint = `The pull request button opens ${host}'s create page with the branches filled in${remote.provider === "github" ? "; sign the GitHub CLI in (gh auth login) to have the hub create it directly" : ""}.`;

    return [
      approvedWork
        ? h(
            "div",
            { class: "delivery-approved small" },
            h("strong", {}, "Approved work: "),
            `the ${STAGE_LABELS[approvedWork.stage]} stage, approved in round ${approvedWork.round} (`,
            h("span", { class: "mono" }, shortSha(approvedWork.sha)),
            "). A push or pull request holds only this; later, unreviewed work stays local.",
            ahead?.kind === "later"
              ? " The remote branch holds later work of this task that was not approved (pushed earlier): rewind it to deliver only the approved work; that work stays on the local task branch."
              : null,
          )
        : null,
      h("div", { class: "delivery-row" }, h("div", { class: "delivery-status" }, status), h("span", { class: "spacer" }), pushButton, prButton),
      push?.status === "failed" && push.reason && !pushing && !ahead ? h("div", { class: "delivery-error" }, push.reason) : null,
      push?.status === "pushed" && push.note && !pushing && !ahead ? h("div", { class: "muted small" }, `Note: ${push.note}.`) : null,
      createPageUrl && !pullRequest ? h("div", { class: "small" }, "If the page didn't open: ", link(createPageUrl, `create the pull request on ${host ?? "the remote"} ↗`)) : null,
      hint ? h("div", { class: "muted small" }, hint) : null,
    ];
  }

  /** One card per sub-agent: role, model, status, own branch/workspace, current assignment and activity. */
  function renderAgents() {
    const byRole = new Map((task.agents ?? []).map((agent) => [agent.role, agent]));
    const signature = JSON.stringify([task.status, task.agents, task.activity?.text, task.plan?.stages, task.context?.agentProfiles]);
    if (signatures.agents === signature) return;
    signatures.agents = signature;
    if (!task.agents?.length && task.layout !== 2 && !ACTIVE.includes(task.status)) {
      setContent(
        agentsBox,
        h("h2", { class: "section-title" }, "Agents"),
        h("div", { class: "callout" }, "This task ran before per-agent branches and tracking were added; see Review rounds and Timeline for what each agent did."),
      );
      return;
    }
    setContent(
      agentsBox,
      h("h2", { class: "section-title" }, "Agents"),
      task.kind === "auto" && !task.plan && ACTIVE.includes(task.status)
        ? h("p", { class: "muted small" }, "The manager creates the other sub-agents once it has planned the task.")
        : null,
      h(
        "div",
        { class: "agent-grid" },
        rolesForTask(task).map((role) => {
          const agent = byRole.get(role);
          const notNeeded = !agent && !ACTIVE.includes(task.status) && task.status === "completed";
          const info = notNeeded ? { label: "Not needed", cls: "neutral" } : agentStatusInfo(agent);
          const detached = worksDetached(role);
          const tokens = agent ? (agent.usage?.inputTokens ?? 0) + (agent.usage?.outputTokens ?? 0) : 0;
          const skills = agent?.skills ?? ROLE_SKILLS[role];
          const loadedSkills = new Set(agent?.loadedSkills ?? []);
          const repoSkills = agent?.repoSkills ?? [];
          // Repository skills the agent loaded on its own, besides the ones its task requires.
          const otherSkills = [...loadedSkills].filter((skill) => !skills.includes(skill) && !repoSkills.includes(skill));
          // A started agent shows the profiles its session loaded; before that, the ones its role is mapped to.
          const profiles = agent?.sessionId ? (agent.profiles ?? []) : profilesForRole(role);
          const recoveries = agent?.recoveries ? ` · recovered ${agent.recoveries}×` : "";
          const workspace = agent?.workspace
            ? agent.workspaceRemoved
              ? h("span", { class: "muted small" }, "worktree removed after completion")
              : [h("span", { class: "mono small break" }, agent.workspace), " ", copyButton(agent.workspace)]
            : h("span", { class: "muted small" }, "—");
          const checkout =
            role === "executor"
              ? "detached at the commit under test (runs commands, cannot edit files)"
              : role === "planner"
                ? "read-only checkout at the base commit"
                : "detached at the reviewed commit (read-only)";
          const branch = detached
            ? h("span", { class: "muted small" }, checkout)
            : agent?.branch
              ? [h("span", { class: "mono small break" }, agent.branch), " ", copyButton(agent.branch)]
              : h("span", { class: "muted small" }, notNeeded ? "—" : "created when the agent starts");
          const unusedText =
            role === "resolver" ? "approved without review comments to resolve" : role === "fixer" ? "tests passed without failures to fix" : "not used by this run";
          return h(
            "div",
            { class: `agent-card agent-${agent?.status ?? (notNeeded ? "unused" : "pending")}` },
            h(
              "div",
              { class: "agent-head" },
              h("span", { class: `agent-icon role-${role}`, "aria-hidden": "true" }, ROLE_ICONS[role]),
              h("div", { class: "grow" }, h("div", { class: "agent-name" }, ROLE_LABELS[role]), h("div", { class: "muted small" }, ROLE_DESCRIPTIONS[role])),
              chip(info.label, info.cls),
            ),
            agent?.status === "working" && agent.assignment ? h("div", { class: "agent-now" }, agent.assignment) : null,
            agent?.lastActivity && agent.status === "working" ? h("div", { class: "agent-activity mono ellipsis", title: agent.lastActivity }, `› ${agent.lastActivity}`) : null,
            agent?.lastMessage ? h("div", { class: "agent-message", title: agent.lastMessage }, `“${excerpt(agent.lastMessage, 180)}”`) : null,
            h(
              "dl",
              { class: "agent-meta" },
              h("dt", {}, "Model"),
              h("dd", { class: "mono small" }, agent?.model ?? modelForRole(role)),
              h("dt", {}, detached ? "Checkout" : "Branch"),
              h("dd", {}, branch),
              h("dt", {}, "Worktree"),
              h("dd", {}, workspace),
              h("dt", {}, "Progress"),
              h(
                "dd",
                { class: "small" },
                agent
                  ? `${agent.rounds.length ? `round${agent.rounds.length > 1 ? "s" : ""} ${agent.rounds.join(", ")} · ` : ""}${agent.turns} turn(s) · ${compactNumber(tokens)} tokens${recoveries}`
                  : notNeeded
                    ? unusedText
                    : "not started",
              ),
              skills.length ? h("dt", {}, "Skills") : null,
              skills.length ? h("dd", { class: "small" }, skills.map((skill) => skillChip(skill, loadedSkills.has(skill), false))) : null,
              repoSkills.length || otherSkills.length ? h("dt", {}, "Repo skills") : null,
              repoSkills.length || otherSkills.length
                ? h(
                    "dd",
                    { class: "small" },
                    repoSkills.map((skill) => skillChip(skill, loadedSkills.has(skill), true, agent?.relatedSkills?.[skill])),
                    otherSkills.map((skill) => skillChip(skill, true, false, agent?.relatedSkills?.[skill])),
                  )
                : null,
              profiles.length ? h("dt", {}, "Profile") : null,
              profiles.length
                ? h(
                    "dd",
                    { class: "small" },
                    profiles.map((profile) => h("span", { class: "profile-chip", title: `The repository's agent profile ${profile.path}` }, profile.name)),
                  )
                : null,
            ),
          );
        }),
      ),
    );
  }

  /** The repository's agent profiles the task's context maps the role to. */
  function profilesForRole(role) {
    const agents = task.context?.agents ?? [];
    return (task.context?.agentProfiles?.[role] ?? []).map((file) => ({ name: agents.find((agent) => agent.path === file)?.name ?? file, path: file }));
  }

  function modelForRole(role) {
    if (role === "planner") return task.managerModel || task.authorModel;
    if (role === "peer-reviewer") return task.peerReviewerModel || task.authorModel;
    if (isReviewerRole(role) || role === "executor") return task.reviewerModel;
    if (role === "resolver" || role === "fixer") return task.resolverModel || task.authorModel;
    return task.authorModel;
  }

  function renderInput() {
    const pending = task.pendingInput;
    if (!pending) {
      renderedInputId = null;
      setContent(inputBox);
      return;
    }
    if (renderedInputId === pending.id) return;
    renderedInputId = pending.id;
    const answerInput = h("textarea", { class: "input", rows: "3", placeholder: "Type your answer…" });
    const send = async (answer) => {
      if (!answer.trim()) return;
      try {
        await post(`/api/tasks/${encodeURIComponent(task.id)}/input`, { inputId: pending.id, answer });
        toast("Answer sent", "success");
      } catch (error) {
        toast(error.message, "error");
      }
    };
    setContent(
      inputBox,
      h(
        "div",
        { class: "card input-card" },
        h("div", { class: "input-head" }, chip("Needs your input", "attention"), roleTag(pending.role), h("span", { class: "muted small" }, clock(pending.askedAt))),
        renderMarkdown(pending.question),
        pending.choices.length ? h("div", { class: "row wrap" }, pending.choices.map((choice) => h("button", { class: "btn", onclick: () => send(choice) }, choice))) : null,
        pending.allowFreeform || !pending.choices.length
          ? h("div", { class: "stack" }, answerInput, h("div", { class: "row end" }, h("button", { class: "btn btn-primary", onclick: () => send(answerInput.value) }, "Send answer")))
          : null,
      ),
    );
  }

  /** The change request the user queued while the task runs: what it asks, and when the manager sends it. */
  function renderQueued() {
    const queued = task.queuedRequest;
    // The minute keeps "queued 5m ago" current as the task updates.
    const signature = JSON.stringify([queued ?? null, task.status, task.changeRequests?.length ?? 0, Math.floor(Date.now() / 60_000)]);
    if (signatures.queued === signature) return;
    signatures.queued = signature;
    if (!queued) {
      setContent(queuedBox);
      return;
    }
    setContent(
      queuedBox,
      h(
        "section",
        { class: `card queued-card${RUNNING.includes(task.status) ? "" : " queued-held"}` },
        queuedHead(queued, true),
        h("p", { class: "muted small queued-note" }, queuedNote()),
        renderMarkdown(queued.text),
      ),
    );
  }

  /** The queued request's heading: who it goes to, when it was queued, and what can be done with it. */
  function queuedHead(queued, title) {
    const running = RUNNING.includes(task.status);
    return h(
      "div",
      { class: "comment-head" },
      chip(running ? "⏳ Queued" : "⏳ Queued · not sent", running ? "info" : "warning"),
      title ? h("strong", {}, "Your next change request") : h("span", { class: "mono comment-id" }, "next"),
      queued.stage ? chip(`${STAGE_LABELS[queued.stage]} stage`, "outline") : chip(isCodeReviewTask(task) ? "the reviewers" : "the manager decides", "outline"),
      h("span", { class: "muted small", title: queued.queuedAt }, `queued ${relTime(queued.queuedAt)}${queued.version > 1 ? ` · edited ${relTime(queued.updatedAt)}` : ""}`),
      h("span", { class: "spacer" }),
      running ? null : h("button", { class: "btn btn-sm btn-primary", title: "Send it to the manager now, as the next change request", onclick: sendQueued }, "Send now"),
      h("button", { class: "btn btn-sm", onclick: queueChanges }, "✎ Edit"),
      h("button", { class: "btn btn-sm btn-ghost-danger", onclick: discardQueued }, "Discard"),
    );
  }

  /** When the queued request goes to the manager, or why it waits. */
  function queuedNote() {
    const nextId = `U${(task.changeRequests?.length ?? 0) + 1}`;
    if (RUNNING.includes(task.status)) {
      return `When this run ends - finished or failed - the manager sends it as change request ${nextId}${
        isCodeReviewTask(task) ? ": the reviewers then revise the review for it" : ", and re-evaluates the task for it"
      }. Until then you can edit or discard it.`;
    }
    const why =
      task.status === "cancelled"
        ? "Not sent, as you cancelled the task"
        : task.status === "interrupted"
          ? "Not sent: the hub stopped while the task was running"
          : task.status === "queued"
            ? "The task waits to start"
            : "Not sent, as you cancelled the task as its run ended";
    return `${why}. It goes to the manager when the task's next run ends, or send it now${task.status === "queued" ? ": the task then starts with it" : ""}.`;
  }

  function renderPipeline() {
    if (isCodeReviewTask(task)) {
      renderReviewPipeline();
      return;
    }
    const signature = JSON.stringify([task.status, task.phase, task.currentStage, task.currentRound, task.stages.map((s) => [s.status, s.rounds.map((r) => [Boolean(r.author), r.review?.verdict, r.review?.comments.length])])]);
    if (signatures.pipeline === signature) return;
    signatures.pipeline = signature;
    const running = ["running", "needs-input"].includes(task.status);
    if (!task.stages.length) {
      setContent(pipelineBox, task.kind === "auto" ? h("div", { class: "card pipeline muted small" }, running ? spinner("Stages appear once the manager has planned the task…") : "Not planned yet.") : null);
      return;
    }
    setContent(
      pipelineBox,
      h(
        "div",
        { class: "card pipeline" },
        task.stages.map((stage, index) => {
          const [label, cls] =
            stage.status === "pending" && (task.result?.notRun ?? []).includes(stage.kind) && !ACTIVE.includes(task.status) ? ["Waits for approved code", "neutral"] : stageStatus(stage);
          const testing = stage.kind === "testing";
          return [
            index > 0 ? h("div", { class: "stage-arrow", "aria-hidden": "true" }, "→") : null,
            h(
              "div",
              { class: `stage stage-${stage.status}` },
              h("div", { class: "stage-head" }, h("span", { class: "stage-name" }, `${STAGE_LABELS[stage.kind]} stage`), chip(label, cls)),
              h(
                "div",
                { class: "rounds" },
                stage.rounds.length
                  ? stage.rounds.map((round) => {
                      if (round.review?.by === "user") {
                        const ids = round.review.comments.map((comment) => comment.id).join(", ");
                        return h(
                          "div",
                          { class: "round-node round-node-user" },
                          h("div", { class: "rn-title" }, `Round ${round.n}`),
                          h("div", { class: "rn-steps" }, h("span", { class: "rn-step rn-user", title: round.review.comments.map((comment) => `${comment.id}: ${excerpt(comment.body, 200)}`).join("\n") }, `✎ Your request ${ids}`)),
                        );
                      }
                      const current = running && task.currentStage === stage.kind && task.currentRound === round.n;
                      const authorState = round.author ? "done" : current && task.phase !== "reviewing" ? "active" : "pending";
                      const reviewState = round.review ? (round.review.verdict === "approve" ? "approved" : "changes") : current && task.phase === "reviewing" ? "active" : "pending";
                      const run = round.review?.testRun;
                      const reviewLabel = round.review
                        ? testing
                          ? run?.status === "passed"
                            ? "✓ Passed"
                            : run?.status === "blocked"
                              ? "⛔ Blocked"
                              : `✕ ${round.review.comments.length} failing`
                          : round.review.verdict === "approve"
                            ? "✓ Approved"
                            : `✕ ${round.review.comments.length} comment${round.review.comments.length === 1 ? "" : "s"}`
                        : reviewState === "active"
                          ? testing
                            ? "Running…"
                            : "Reviewing…"
                          : testing
                            ? "▶ Run"
                            : "Review";
                      const authorLabel = authorState === "active"
                        ? testing
                          ? "Fixing…"
                          : `${isDocStage(stage.kind) ? "Writing" : "Coding"}…`
                        : testing
                          ? "✚ Fix"
                          : isDocStage(stage.kind)
                            ? "✎ Draft"
                            : "✎ Code";
                      // The first test run has no fix step before it.
                      const showAuthor = !testing || Boolean(round.author) || authorState === "active";
                      return h(
                        "div",
                        { class: `round-node ${current ? "current" : ""}` },
                        h("div", { class: "rn-title" }, `Round ${round.n}`),
                        h(
                          "div",
                          { class: "rn-steps" },
                          showAuthor ? h("span", { class: `rn-step rn-${authorState}` }, authorLabel) : null,
                          showAuthor ? h("span", { class: "rn-sep" }, "→") : null,
                          h("span", { class: `rn-step rn-${reviewState}` }, reviewLabel),
                        ),
                      );
                    })
                  : h("span", { class: "muted small" }, task.status === "queued" ? "Waiting to start" : "Not started"),
              ),
            ),
          ];
        }),
      ),
    );
  }

  /** Code review progress: independent reviews → discussion → final review ↔ sign-off → your curation and publishing. */
  function renderReviewPipeline() {
    const review = task.review;
    const kept = (review?.curated ?? []).filter((comment) => comment.decision === "keep").length;
    const published = Boolean(review?.publications?.some((publication) => publication.main));
    const signature = JSON.stringify([
      task.status,
      task.phase,
      task.currentRound,
      review?.rounds.map((round) => [round.phase, round.requests, round.entries.map((entry) => [entry.role, entry.signoff?.agreed, entry.final?.comments.length, entry.comments?.length])]),
      published,
      kept,
    ]);
    if (signatures.pipeline === signature) return;
    signatures.pipeline = signature;
    const running = ["running", "needs-input"].includes(task.status);
    const rounds = review?.rounds ?? [];
    const rolesIn = (phase) => (phase === "findings" || phase === "positions" ? ["lead-reviewer", "peer-reviewer"] : phase === "final" ? ["lead-reviewer"] : ["peer-reviewer"]);
    const step = (round, role) => {
      const entry = round.entries.find((candidate) => candidate.role === role);
      const who = role === "lead-reviewer" ? "Lead" : "Peer";
      if (!entry) {
        const active = running && task.currentRound === round.n;
        return h("span", { class: `rn-step ${active ? "rn-active" : "rn-pending"}` }, active ? `${who}…` : who);
      }
      const text =
        round.phase === "findings"
          ? `✓ ${who}: ${entry.comments?.length ?? 0} comment(s)`
          : round.phase === "positions"
            ? `✓ ${who}: ${entry.positions?.length ?? 0} response(s)`
            : round.phase === "final"
              ? `✓ ${who}: ${entry.final?.comments.length ?? 0} comment(s)`
              : entry.signoff?.agreed
                ? `✓ ${who} agrees`
                : `✕ ${who}: ${entry.signoff?.objections.length ?? 0} objection(s)`;
      const cls = round.phase === "signoff" ? (entry.signoff?.agreed ? "rn-approved" : "rn-changes") : "rn-done";
      return h("span", { class: `rn-step ${cls}`, title: excerpt(entry.summary, 300) }, text);
    };
    const nodes = rounds.map((round) =>
      h(
        "div",
        { class: `round-node ${running && task.currentRound === round.n ? "current" : ""}` },
        h("div", { class: "rn-title" }, `Round ${round.n} · ${REVIEW_PHASE_TITLES[round.phase]}${round.requests?.length ? ` · ${round.requests.join(", ")}` : ""}`),
        h("div", { class: "rn-steps" }, rolesIn(round.phase).map((role) => step(round, role))),
      ),
    );
    const yours =
      task.status === "completed" && review?.curated
        ? h(
            "div",
            { class: "round-node round-node-user" },
            h("div", { class: "rn-title" }, "You"),
            h("div", { class: "rn-steps" }, h("span", { class: `rn-step ${published ? "rn-approved" : "rn-user"}` }, published ? `✓ Published ${kept} comment(s)` : `✎ Keep, drop or edit ${kept}, then publish`)),
          )
        : null;
    const [label, cls] =
      task.status === "completed" ? (published ? ["Published", "success"] : ["Ready for you", "success"]) : running ? ["In progress", "running"] : [statusInfo(task).label, statusInfo(task).cls];
    setContent(
      pipelineBox,
      h(
        "div",
        { class: "card pipeline" },
        h(
          "div",
          { class: `stage stage-${task.status === "completed" ? "approved" : running ? "running" : "pending"}` },
          h("div", { class: "stage-head" }, h("span", { class: "stage-name" }, "Code review"), chip(label, cls)),
          h("div", { class: "rounds" }, nodes.length ? [nodes, yours] : h("span", { class: "muted small" }, task.status === "queued" ? "Waiting to start" : "Not started")),
        ),
      ),
    );
  }

  function renderLive() {
    const running = ["running", "needs-input"].includes(task.status);
    liveBox.hidden = !running;
    if (!running) return;
    renderLiveHead();
    renderLiveTools();
  }

  function renderLiveHead() {
    const role = task.activity?.role;
    setContent(
      liveHead,
      h("span", { class: "pulse", "aria-hidden": "true" }),
      h("strong", {}, "Live"),
      h("span", { class: "muted" }, `· ${phaseLabel(task.currentStage, task.phase)}${task.currentRound ? ` · round ${task.currentRound}` : ""}`),
      role ? roleTag(role) : null,
    );
    setContent(liveActivity, task.activity ? [h("span", { class: "muted small" }, "Now: "), h("span", { class: "mono" }, task.activity.text)] : h("span", { class: "muted small" }, "Waiting for agent activity…"));
  }

  function renderLiveTools() {
    if (liveBox.hidden) return;
    // From the end: a long run has tens of thousands of events.
    const recent = [];
    for (let index = events.length - 1; index >= 0 && recent.length < 8; index--) if (events[index].type === "tool.start") recent.push(events[index]);
    setContent(
      liveTools,
      recent.length
        ? recent.map((event) => {
            const status = toolStatus.get(event.data?.toolCallId);
            return h(
              "div",
              { class: "live-tool" },
              h("span", { class: `tool-status ${status ? (status.success ? "ok" : "fail") : "run"}` }, status ? (status.success ? "✓" : "✕") : "…"),
              event.role ? roleTag(event.role) : null,
              h("span", { class: "mono ellipsis", title: event.text }, event.text),
            );
          })
        : h("div", { class: "muted small" }, "No tool calls yet."),
    );
  }

  function renderTabs() {
    const docStage = task.stages.find((stage) => isDocStage(stage.kind));
    const documentCount = documentsOfTask().length;
    const retroTab = task.retro || canLookBack(task) ? ["retro", retroTabLabel(task)] : null;
    const tabs =
      isCodeReviewTask(task)
        ? [
            ["review", "Review"],
            ["discussion", "Discussion"],
            ["requests", requestsTabLabel(task)],
            ["changes", "Changes"],
            ["timeline", "Timeline"],
            ["context", "Context"],
            retroTab,
          ].filter(Boolean)
        : [
            ["conversation", roundsTabLabel(task)],
            ["requests", requestsTabLabel(task)],
            ["timeline", "Timeline"],
            docStage ? ["document", documentCount > 1 ? `Documents (${documentCount})` : docStage.kind === "document" ? "Document" : "Design doc"] : null,
            ["changes", "Changes"],
            ["context", "Context"],
            ["result", "Result"],
            retroTab,
          ].filter(Boolean);
    if (!tabs.some(([tabId]) => tabId === activeTab)) activeTab = tabs[0][0];
    setContent(
      tabsBar,
      tabs.map(([tabId, label]) =>
        h(
          "button",
          {
            class: `tab ${activeTab === tabId ? "active" : ""}`,
            role: "tab",
            "aria-selected": String(activeTab === tabId),
            onclick: () => selectTab(tabId, false),
          },
          label,
        ),
      ),
    );
  }

  function selectTab(tabId, scroll = true) {
    if (activeTab !== tabId) {
      activeTab = tabId;
      renderTabs();
      renderActiveTab(true);
    }
    if (scroll) tabsBar.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderActiveTab(force) {
    const renderers = {
      conversation: renderConversation,
      timeline: renderTimeline,
      document: renderDocument,
      changes: renderChanges,
      context: renderContext,
      result: renderResult,
      review: renderReview,
      discussion: renderDiscussion,
      requests: renderRequests,
      retro: renderRetro,
    };
    renderers[activeTab]?.(force);
  }

  // ---- tabs ------------------------------------------------------------------------------

  /** What the user asked for: the original request, then every change request after it with how it was handled. */
  function renderRequests(force) {
    const requests = task.changeRequests ?? [];
    // How the stages' agents answered the requests (stage requests), kept small: tasks update often while they run.
    const answers = task.stages.map((stage) => [
      stage.kind,
      stage.status,
      stage.rounds.flatMap((round) => (round.review?.comments ?? []).filter((comment) => /^U\d+$/.test(comment.id)).map((comment) => [round.n, comment.id, comment.status, comment.response])),
    ]);
    const signature = JSON.stringify([task.title, task.description, task.kind, task.status, task.attempt, task.review?.target?.input, requests, answers, task.queuedRequest ?? null]);
    if (!force && signatures.requests === signature) return;
    signatures.requests = signature;
    const canRequest = !RUNNING.includes(task.status);
    const queued = task.queuedRequest;
    const target = task.review?.target;
    const review = isCodeReviewTask(task);
    setContent(
      tabBody,
      h(
        "section",
        { class: "card request-card" },
        h(
          "div",
          { class: "comment-head" },
          h("strong", {}, "Original request"),
          chip(KIND_LABELS[task.kind], "outline"),
          h("span", { class: "muted small", title: task.createdAt }, `created ${relTime(task.createdAt)}`),
          task.todoId ? h("a", { class: "chip chip-info-soft", href: "#/todos", title: "This task was sent from the to-do list" }, `from to-do ${task.todoId}`) : null,
          h("span", { class: "spacer" }),
          task.description.trim() ? h("button", { class: "btn btn-xs btn-ghost", type: "button", title: "Copy the request", onclick: () => copyText(task.description) }, "Copy") : null,
        ),
        target ? h("div", { class: "small request-target" }, h("span", { class: "muted" }, "Asked to review: "), h("span", { class: "mono" }, target.input)) : null,
        task.description.trim() ? renderMarkdown(task.description) : h("p", { class: "muted" }, "(no description)"),
      ),
      h(
        "section",
        { class: "card" },
        h(
          "div",
          { class: "row between wrap" },
          h("h3", {}, requests.length ? `Change requests (${requests.length})` : "Change requests"),
          canRequest
            ? h("button", { class: "btn btn-sm", onclick: requestChanges }, "✎ Request changes")
            : h("button", { class: "btn btn-sm", onclick: queueChanges }, queued ? "✎ Edit queued request" : "⏳ Queue a change request"),
        ),
        requests.length || queued
          ? h(
              "div",
              { class: "change-requests" },
              requests.map(changeRequestRow),
              queued
                ? h("div", { class: "comment comment-user comment-queued" }, queuedHead(queued, false), h("div", { class: "muted small queued-note" }, queuedNote()), renderMarkdown(queued.text))
                : null,
            )
          : h(
              "p",
              { class: "muted small" },
              review
                ? "None yet. Ask the reviewers to change the review whenever it is not running: the lead reviewer revises it, the peer reviewer checks the revision."
                : "None yet. Ask for changes whenever the task is not running: the manager re-evaluates the task and assigns the teams to handle them.",
            ),
        canRequest || queued
          ? null
          : h("p", { class: "muted small" }, "While the task runs, you can queue one change request: the manager sends it when this run ends, and you can edit or discard it until then."),
      ),
    );
  }

  function renderContext(force) {
    const context = task.context;
    const signature = JSON.stringify(context ?? null);
    if (!force && signatures.context === signature) return;
    signatures.context = signature;
    const roles = rolesForTask(task).filter((role) => ROLE_SKILLS[role].length);
    const hubSkills = h(
      "div",
      { class: "context-section" },
      h("h3", {}, "Hub best-practice skills"),
      h("p", { class: "muted small" }, "Each agent loads its role's skills; repository instructions and skills take precedence where they differ."),
      h(
        "ul",
        { class: "context-list" },
        roles.map((role) => h("li", {}, roleTag(role), " ", ROLE_SKILLS[role].map((skill) => h("span", { class: "skill-chip" }, skill)))),
      ),
      context?.techSkills?.length
        ? h(
            "p",
            { class: "small" },
            "Technology best practices (for the agents that design, write, review or test code): ",
            context.techSkills.map((skill) => h("span", { class: "skill-chip" }, skill)),
          )
        : null,
    );
    if (!context) {
      setContent(
        tabBody,
        h("div", { class: "card" }, h("p", { class: "muted" }, ACTIVE.includes(task.status) ? "Repository context is discovered when the task starts." : "No repository context was recorded for this task."), hubSkills),
      );
      return;
    }
    const files = (title, items, help) =>
      h(
        "div",
        { class: "context-section" },
        h("h3", {}, title, " ", h("span", { class: "count" }, String(items.length))),
        help ? h("p", { class: "muted small" }, help) : null,
        items.length ? h("ul", { class: "context-list" }, items.map((item) => h("li", { class: "mono small" }, item))) : h("p", { class: "muted small" }, "None found."),
      );
    const scopes = new Map((context.instructionScopes ?? []).map((scope) => [scope.path, scope]));
    const instruction = (file) => {
      const scope = scopes.get(file);
      return h(
        "li",
        {},
        h("span", { class: "mono small" }, file),
        scope?.applyTo?.length ? h("span", { class: "scope-chip", title: "Applies to the files matching these globs" }, `applies to ${scope.applyTo.join(", ")}`) : null,
        scope?.excludeAgent === "coding-agent" ? h("span", { class: "scope-chip review", title: "excludeAgent: coding-agent" }, "code review only") : null,
        scope?.excludeAgent === "code-review" ? h("span", { class: "scope-chip", title: "excludeAgent: code-review" }, "not for code review") : null,
      );
    };
    const agents = context.agents ?? [];
    const usedBy = (file) => Object.entries(context.agentProfiles ?? {}).filter(([, paths]) => paths.includes(file)).map(([role]) => role);
    const empty = !context.instructions.length && !context.guides.length && !context.designDocs.length && !context.skills.length && !agents.length && !context.prompts?.length;
    setContent(
      tabBody,
      h(
        "div",
        { class: "card" },
        h("p", { class: "muted small" }, `Discovered at the base commit ${shortSha(task.baseSha)} on ${new Date(context.discoveredAt).toLocaleString()}.`),
        empty ? h("div", { class: "callout callout-info" }, "No repository-specific guidance was found, so the agents follow the code's visible conventions and the hub best-practice skills.") : null,
        h(
          "div",
          { class: "context-section" },
          h("h3", {}, "Instruction files ", h("span", { class: "count" }, String(context.instructions.length))),
          h(
            "p",
            { class: "muted small" },
            "The Copilot runtime loads AGENTS.md, CLAUDE.md, GEMINI.md, .github/copilot-instructions.md, .github/instructions and .claude/rules from each agent's worktree; path-specific files apply to the files they name, and an AGENTS.md in a subfolder loads when an agent reads files there. Files for code review only go to the reviewers, and reviewers skip the files excluded from code review.",
          ),
          context.instructions.length ? h("ul", { class: "context-list" }, context.instructions.map(instruction)) : h("p", { class: "muted small" }, "None found."),
        ),
        h(
          "div",
          { class: "context-section" },
          h("h3", {}, "Custom agents ", h("span", { class: "count" }, String(agents.length))),
          h(
            "p",
            { class: "muted small" },
            "Agent profiles from .github/agents, .claude/agents and .github/chatmodes. Each role follows the profiles assigned to it with metadata: { agent-hub-roles: … } in their frontmatter, otherwise the one profile whose name clearly fits it (coder, code-reviewer, tester…). The agent gets the profile's instructions on top of its own; the hub keeps the task's models and its own permissions, so a profile's model, tools and MCP servers are not applied.",
          ),
          agents.length
            ? h(
                "ul",
                { class: "context-list" },
                agents.map((agent) => {
                  const roles = usedBy(agent.path);
                  return h(
                    "li",
                    {},
                    h("span", { class: "profile-chip" }, agent.name),
                    " ",
                    h("span", { class: "mono small" }, agent.path),
                    agent.description ? h("div", { class: "muted small" }, agent.description) : null,
                    roles.length
                      ? h("div", { class: "small" }, "Used by ", roles.map((role) => [roleTag(role), " "]))
                      : h("div", { class: "muted small" }, `Not used: ${agent.note ?? "no role fits it"}.`),
                  );
                }),
              )
            : h("p", { class: "muted small" }, context.agents ? "None found." : "Discovered when the task runs again."),
        ),
        files("Guides", context.guides, "Agents are asked to read the relevant ones before starting."),
        files("Design docs and ADRs", context.designDocs, "Designers follow their format and prior decisions; coders respect them."),
        h(
          "div",
          { class: "context-section" },
          h("h3", {}, "Repository skills ", h("span", { class: "count" }, String(context.skills.length))),
          h("p", { class: "muted small" }, "From .github/skills, .agents/skills, .claude/skills, .copilot/skills or skills. Passed to every agent; loaded on demand with the skill tool."),
          context.skills.length
            ? h(
                "ul",
                { class: "context-list" },
                context.skills.map((skill) => h("li", {}, h("span", { class: "skill-chip" }, skill.name), " ", h("span", { class: "muted small" }, skill.description || skill.path))),
              )
            : h("p", { class: "muted small" }, "None found."),
        ),
        relatedSection(context.related),
        h(
          "div",
          { class: "context-section" },
          h("h3", {}, "Coding standards"),
          h(
            "p",
            { class: "muted small" },
            "Where the code reviewer's coding standards live, as the hub found them: the repository's retro routing skill, the setting on the Repositories page, the files the reviewer's agent profile names, a standards document such as CODING_STANDARDS.md, or its instruction files - the first that names any (with none, CODING_STANDARDS.md is proposed). Coders and reviewers are pointed at them when nothing else does, and retrospectives send coding-standards proposals there.",
          ),
          context.standards ? standardsView(context.standards) : h("p", { class: "muted small" }, "Discovered when the task runs again."),
        ),
        context.prompts?.length
          ? h(
              "div",
              { class: "context-section" },
              h("h3", {}, "Prompt files ", h("span", { class: "count" }, String(context.prompts.length))),
              h("p", { class: "muted small" }, "Reusable prompts from .github/prompts; agents read one when their work matches it."),
              h(
                "ul",
                { class: "context-list" },
                context.prompts.map((prompt) => h("li", {}, h("span", { class: "mono small" }, prompt.path), prompt.description ? h("span", { class: "muted small" }, ` — ${prompt.description}`) : null)),
              ),
            )
          : null,
        h(
          "div",
          { class: "context-section" },
          h("h3", {}, "Build and test commands"),
          context.validation.length ? h("div", { class: "row wrap" }, context.validation.map((command) => h("code", { class: "cmd" }, command))) : h("p", { class: "muted small" }, "None detected; agents look for them in the repository."),
          context.stack.length ? h("p", { class: "muted small" }, `Stack: ${context.stack.join(", ")}`) : null,
          context.setupSteps
            ? h(
                "p",
                { class: "small" },
                "Copilot setup steps: ",
                h("span", { class: "mono" }, context.setupSteps),
                h("span", { class: "muted" }, " — the agents that build and test read it to prepare their environment."),
              )
            : null,
        ),
        hubSkills,
      ),
    );
  }

  /** The other registered repositories the task concerns, and the guidance its agents may use from each. */
  function relatedSection(related) {
    // A task loaded from another hub (Data sync) may carry anything here: lists are lists, or empty.
    const items = (value) => (Array.isArray(value) ? value : []);
    const text = (value) => (typeof value === "string" ? value : "");
    const repos = items(related).filter((repo) => repo && typeof repo === "object");
    if (!repos.length) return null;
    const list = (values, max = 8) => `${values.slice(0, max).join(", ")}${values.length > max ? `, … (${values.length - max} more)` : ""}`;
    return h(
      "div",
      { class: "context-section" },
      h("h3", {}, "Related repositories ", h("span", { class: "count" }, String(repos.length))),
      h(
        "p",
        { class: "muted small" },
        "Other registered repositories the task concerns: the request names them (by name, folder or remote), or the manager named them while planning. Every agent may read them and load their skills - a skill whose name the task's repository or the hub already uses is read from its file instead - and must load the ones the request names or the manager chose. Their instruction files are listed for the agents to read where the work uses that repository's code; the agents change only the task's repository.",
      ),
      h(
        "ul",
        { class: "context-list" },
        repos.map((repo) => {
          const other = repo.context && typeof repo.context === "object" ? repo.context : {};
          const instructions = items(other.instructions).map(text).filter(Boolean);
          const skills = items(other.skills).filter((skill) => skill && typeof skill === "object" && text(skill.name));
          const more = [
            items(other.guides).length ? `${items(other.guides).length} guide(s)` : "",
            items(other.designDocs).length ? `${items(other.designDocs).length} design doc(s)` : "",
            items(other.agents).length ? `custom agents: ${list(items(other.agents).map((agent) => text(agent?.name)).filter(Boolean))}` : "",
            items(other.stack).length ? `stack: ${items(other.stack).map(text).filter(Boolean).join(", ")}` : "",
          ].filter(Boolean);
          return h(
            "li",
            {},
            h("span", { class: "profile-chip" }, text(repo.name) || text(repo.repoId)),
            " ",
            h(
              "span",
              { class: "muted small" },
              `${repo.reason === "manager" ? "named by the manager" : `named in the request${text(repo.match) ? ` as “${text(repo.match)}”` : ""}`} · ${text(repo.ref) ? `${text(repo.ref)} at ` : ""}${shortSha(text(repo.sha))}`,
            ),
            instructions.length ? h("div", { class: "small" }, "Instruction files: ", h("span", { class: "mono" }, list(instructions))) : null,
            skills.length
              ? h("div", { class: "small" }, "Skills: ", skills.map((skill) => h("span", { class: "skill-chip", title: text(skill.description) || text(skill.path) }, text(skill.name))))
              : null,
            more.length ? h("div", { class: "muted small" }, more.join(" · ")) : null,
            !instructions.length && !skills.length && !more.length ? h("div", { class: "muted small" }, "No guidance of its own; the agents read its code.") : null,
          );
        }),
      ),
    );
  }

  function renderConversation(force) {
    const signature = JSON.stringify([task.status, task.phase, task.currentRound, task.stages]);
    if (!force && signatures.conversation === signature) return;
    signatures.conversation = signature;
    const stages = task.stages.filter((stage) => stage.rounds.length);
    if (!stages.length) {
      setContent(
        tabBody,
        h(
          "div",
          { class: "empty card muted" },
          ACTIVE.includes(task.status) ? spinner(task.phase === "planning" ? "The manager is planning which agents to create…" : "Agents are starting…") : "No rounds were recorded.",
        ),
      );
      return;
    }
    setContent(
      tabBody,
      stages.map((stage) =>
        h(
          "section",
          { class: "conv-stage" },
          h("h2", { class: "section-title" }, `${STAGE_LABELS[stage.kind]} stage`, " ", chip(...stageStatus(stage))),
          stage.rounds.map((round) => roundCard(stage, round)),
        ),
      ),
    );
  }

  function roundCard(stage, round) {
    const current = ["running", "needs-input"].includes(task.status) && task.currentStage === stage.kind && task.currentRound === round.n;
    const testing = stage.kind === "testing";
    const author = round.author;
    const review = round.review;
    if (review?.by === "user") {
      return h(
        "div",
        { class: "card round-card round-user" },
        h(
          "div",
          { class: "round-head" },
          h("strong", {}, `Round ${round.n}`),
          chip("Your change request", "info"),
          round.attempt > 1 ? chip(`attempt ${round.attempt}`, "outline") : null,
          h("span", { class: "muted small" }, clock(round.startedAt)),
        ),
        h(
          "div",
          { class: "conv-block user-request" },
          h("div", { class: "conv-block-head" }, h("span", { class: "role-tag role-user" }, "You"), h("span", { class: "muted small" }, review.summary)),
          review.comments.map((comment) => commentCard(comment, true)),
        ),
      );
    }
    const authorRole =
      author?.role ??
      (isDocStage(stage.kind) || testing ? AUTHOR_ROLE[stage.kind] : round.n > 1 || (current && task.phase === "revising") ? "resolver" : "coder");
    const reviewerRole = REVIEWER_ROLE[stage.kind];
    const run = review?.testRun;
    return h(
      "div",
      { class: `card round-card ${current ? "current" : ""}` },
      h(
        "div",
        { class: "round-head" },
        h("strong", {}, `Round ${round.n}`),
        testing && !author ? h("span", { class: "muted small" }, round.n > 1 ? "re-run" : "initial run") : null,
        round.attempt > 1 ? chip(`attempt ${round.attempt}`, "outline") : null,
        h("span", { class: "muted small" }, clock(round.startedAt)),
      ),
      author
        ? h(
            "div",
            { class: "conv-block" },
            h(
              "div",
              { class: "conv-block-head" },
              roleTag(authorRole),
              author.commit ? h("span", { class: "mono small" }, `commit ${shortSha(author.commit)}`) : chip("no file changes", "outline"),
              author.branch ? h("span", { class: "mono small muted" }, `on ${author.branch}`) : null,
              author.shortStat ? h("span", { class: "muted small" }, author.shortStat) : null,
              author.fallback ? chip("no structured submission", "warning") : null,
            ),
            renderMarkdown(author.summary),
            author.validation ? h("div", { class: "sub-block" }, h("div", { class: "label" }, "Validation"), h("pre", { class: "pre-wrap" }, author.validation)) : null,
            unitTestsBlock(author.unitTests),
            author.responses?.length
              ? h(
                  "div",
                  { class: "sub-block" },
                  h("div", { class: "label" }, testing ? "Responses to test failures" : "Responses to review comments"),
                  author.responses.map((response) =>
                    h(
                      "div",
                      { class: "response" },
                      h("span", { class: "mono comment-id" }, response.commentId),
                      chip(response.status === "addressed" && testing ? "fixed" : response.status, response.status === "addressed" ? "success" : "warning"),
                      h("span", {}, response.note),
                    ),
                  ),
                )
              : null,
          )
        : current && task.phase !== "reviewing"
          ? h("div", { class: "conv-block" }, spinner(task.phase === "verifying" ? "The manager is running the unit tests before the review…" : `${ROLE_LABELS[authorRole]} is working…`))
          : null,
      review
        ? h(
            "div",
            { class: `conv-block review ${run ? `test-run test-${run.status}` : ""}` },
            h(
              "div",
              { class: "conv-block-head" },
              roleTag(reviewerRole),
              run
                ? chip(...(TEST_STATUS[run.status] ?? [run.status, "neutral"]))
                : review.verdict === "approve"
                  ? chip("Approved", "success")
                  : chip("Changes requested", "warning"),
              run ? h("span", { class: "small" }, testCounts(run)) : null,
              review.reviewedSha ? h("span", { class: "mono small muted" }, `${run ? "tested" : "reviewed"} ${shortSha(review.reviewedSha)}`) : null,
              review.fallback ? chip(run ? "no structured results" : "no structured review", "warning") : null,
            ),
            renderMarkdown(review.summary),
            run?.commands.length
              ? h("div", { class: "sub-block" }, h("div", { class: "label" }, "Commands run"), h("pre", { class: "pre-wrap test-commands" }, run.commands.join("\n")))
              : null,
            run?.logExcerpt ? h("details", { class: "sub-block" }, h("summary", { class: "label" }, "Output excerpt"), h("pre", { class: "pre-wrap" }, run.logExcerpt)) : null,
            unrelatedFailuresBlock(run?.unrelatedFailures),
            review.comments.length && run ? h("div", { class: "label sub-block" }, `Failures (${review.comments.length})`) : null,
            review.comments.map((comment) => commentCard(comment)),
          )
        : current && (author || testing) && task.phase === "reviewing"
          ? h("div", { class: "conv-block review" }, spinner(testing ? `${ROLE_LABELS[reviewerRole]} is running the tests…` : `${ROLE_LABELS[reviewerRole]} is reviewing…`))
          : null,
    );
  }

  /** A coding round's unit tests: what the author reported and whether the manager's own run passed. */
  function unitTestsBlock(check) {
    if (!check) return null;
    const [label, cls] = UNIT_TEST_STATUS[check.status] ?? [check.status, "neutral"];
    return h(
      "div",
      { class: "sub-block" },
      h("div", { class: "label" }, "Unit tests"),
      h(
        "div",
        { class: "row wrap small" },
        chip(label, cls),
        check.verified ? h("span", { class: "muted" }, "re-run by the manager before the review") : null,
        check.total !== undefined ? h("span", {}, testCounts(check)) : null,
        check.fixAttempts ? h("span", { class: "muted" }, `${check.fixAttempts} fix attempt(s) after failing runs`) : null,
        check.flaky?.length ? chip("flaky", "warning") : null,
      ),
      check.flaky?.length ? h("p", { class: "small muted" }, `Failed once, passed when the manager ran it again: ${check.flaky.join(", ")}`) : null,
      check.reason ? h("p", { class: "small" }, check.reason) : null,
      check.commands?.length ? h("pre", { class: "pre-wrap test-commands" }, check.commands.join("\n")) : null,
      check.logExcerpt ? h("details", {}, h("summary", { class: "label" }, "Output of the failing run"), h("pre", { class: "pre-wrap" }, check.logExcerpt)) : null,
      unrelatedFailuresBlock(check.unrelatedFailures),
    );
  }

  function commentCard(comment, fromUser = false) {
    const statusChip =
      comment.status === "addressed"
        ? chip(comment.test ? "Fix submitted" : fromUser ? "Done" : "Addressed", "success")
        : comment.status === "declined"
          ? chip("Declined", "warning")
          : chip("Open", "neutral");
    return h(
      "div",
      { class: `comment ${fromUser ? "comment-user" : `sev-${comment.severity}`}` },
      h(
        "div",
        { class: "comment-head" },
        h("span", { class: "mono comment-id" }, comment.id),
        comment.test
          ? chip(comment.category ?? "unknown", CATEGORY_CLASS[comment.category] ?? "neutral")
          : fromUser
            ? chip("change request", "info")
            : chip(comment.severity, SEVERITY_CLASS[comment.severity] ?? "neutral"),
        comment.test ? h("strong", { class: "small break" }, comment.test) : null,
        comment.file ? h("span", { class: "mono small" }, comment.line ? `${comment.file}:${comment.line}` : comment.file) : null,
        h("span", { class: "spacer" }),
        statusChip,
      ),
      renderMarkdown(comment.body),
      comment.response ? h("div", { class: "comment-response" }, h("span", { class: "muted" }, fromUser ? "↳ Agent's response: " : "↳ Resolution: "), comment.response) : null,
    );
  }

  // ---- Code review: the summary of the change, the comments to curate, and publishing ---------------

  const SEVERITY_TITLES = { blocker: "Blocker", major: "Major", minor: "Minor", nit: "Nit" };
  /** The comment text as published on the pull request (mirrors the server's formatComment). */
  const publishedText = (comment) => `**${SEVERITY_TITLES[comment.severity]}:** ${comment.body.trim()}`;

  function renderReview(force) {
    if (activeTab !== "review") return;
    const review = task.review;
    const signature = JSON.stringify([
      task.status,
      task.attempt,
      task.changeRequests,
      review?.final,
      review?.curated,
      review?.body,
      review?.event,
      review?.publications,
      review?.lastPublish,
      [...commentDrafts.keys()],
      showDropped,
      publishInfo,
      reviewBusy,
    ]);
    if (!force && signatures.review === signature) return;
    signatures.review = signature;
    if (!review?.curated || !review.final) {
      setContent(
        tabBody,
        h(
          "div",
          { class: "empty card muted" },
          ACTIVE.includes(task.status)
            ? spinner(task.status === "queued" ? "Waiting to start…" : "The reviewers are at work. Their comments appear here once they agree on the final review; follow them in the Discussion tab.")
            : "The review did not finish. Retry resumes it from the last completed step.",
        ),
      );
      return;
    }
    refreshPublishInfo();
    const final = review.final;
    const curated = review.curated;
    const kept = curated.filter((comment) => comment.decision === "keep");
    const files = review.files ?? [];
    const summaryCard = h(
      "section",
      { class: "card review-summary" },
      h("h3", {}, "Summary of the change"),
      h(
        "div",
        { class: "row wrap small" },
        reviewTargetLabel(review.target),
        review.shortStat ? h("span", { class: "muted" }, `· ${review.shortStat}`) : null,
        review.commits ? h("span", { class: "muted" }, `· ${review.commits} commit(s)`) : null,
      ),
      final.changeSummary ? renderMarkdown(final.changeSummary) : h("p", { class: "muted" }, "The reviewers gave no summary."),
      files.length
        ? h(
            "details",
            { class: "sub-block" },
            h("summary", { class: "label" }, `Files changed (${files.length})`),
            h(
              "table",
              { class: "file-table" },
              h(
                "tbody",
                {},
                files.map((file) =>
                  h(
                    "tr",
                    {},
                    h("td", { class: "mono small break" }, file.path),
                    h("td", { class: "num add" }, file.additions === null ? "bin" : `+${file.additions}`),
                    h("td", { class: "num del" }, file.deletions === null ? "" : `−${file.deletions}`),
                  ),
                ),
              ),
            ),
          )
        : null,
      h("div", { class: "label sub-block" }, `Reviewers' assessment · verdict: ${final.verdict === "approve" ? "approve" : "request changes"}`),
      renderMarkdown(final.assessment),
      review.signoff
        ? review.signoff.agreed
          ? h("div", { class: "callout callout-success small" }, h("strong", {}, "Both reviewers agree on this review. "), review.signoff.summary)
          : h(
              "div",
              { class: "callout callout-warning small" },
              h("strong", {}, review.signoff.fallback ? "The peer reviewer did not sign off. " : "The peer reviewer still objects: "),
              review.signoff.summary,
              generalObjections(review).length
                ? h(
                    "ul",
                    { class: "objection-list" },
                    generalObjections(review).map((objection) =>
                      h("li", {}, objection.commentId ? [h("span", { class: "mono comment-id" }, objection.commentId), " "] : null, objection.issue),
                    ),
                  )
                : null,
              review.signoff.objections.some((objection) => objection.commentId && !/^U\d+$/.test(objection.commentId))
                ? h("div", { class: "muted" }, "Its objections to comments are shown on the comments they concern; you decide.")
                : null,
            )
        : null,
    );
    const commentsSection = h(
      "section",
      { class: "review-comments" },
      h(
        "div",
        { class: "row between wrap" },
        h("h2", { class: "section-title" }, `Comments · keeping ${kept.length} of ${curated.length}`),
        h("div", { class: "row wrap" }, severityChips(kept)),
      ),
      h("p", { class: "muted small" }, "Keep, drop or edit each comment. Publishing posts the comments as they are now; after publishing, edits and drops are applied to the pull request the next time you publish."),
      curated.length ? curated.map(curatedCard) : h("div", { class: "empty card muted" }, "The reviewers found nothing to comment on."),
    );
    setContent(tabBody, reviewStateNote(), revisionNote(), summaryCard, commentsSection, leftOutSection(), publishCard());
  }

  /** The peer reviewer's objections to the review as a whole or to how it handles a change request (U#). */
  function generalObjections(review) {
    return review.signoff && !review.signoff.agreed ? review.signoff.objections.filter((objection) => !objection.commentId || /^U\d+$/.test(objection.commentId)) : [];
  }

  /** The change requests the reviewers are working on (or that stopped before they finished). */
  function openReviewRequests() {
    return (task.changeRequests ?? []).filter((request) => request.attempt === task.attempt && !request.review);
  }

  /** While the reviewers revise the review, it is shown as it was and cannot be edited; a revision that stopped leaves it so. */
  function reviewStateNote() {
    const open = openReviewRequests().map((request) => request.id).join(", ");
    if (ACTIVE.includes(task.status)) {
      return h(
        "div",
        { class: "callout callout-info" },
        h("strong", {}, open ? `The reviewers are revising the review for your change request ${open}. ` : "The reviewers are revising the review. "),
        "Below is the review as it was: you can edit and publish it again once they finish. Follow them in the Discussion tab.",
      );
    }
    if (["failed", "cancelled", "interrupted"].includes(task.status) && open) {
      return h(
        "div",
        { class: "callout callout-warning" },
        h("strong", {}, `The revision for ${open} did not finish (${task.status}). `),
        "The review below is as it was before: you can still curate and publish it, or Retry the revision.",
      );
    }
    return null;
  }

  /** What the latest revision for the user's change requests did to the review, and the lead reviewer's answers. */
  function revisionNote() {
    const revision = latestRevision(task);
    if (!revision || ACTIVE.includes(task.status)) return null;
    const { requests, outcome } = revision;
    return h(
      "div",
      { class: `callout small revision-note ${outcome.agreed ? "callout-success" : "callout-warning"}` },
      h(
        "div",
        {},
        h("strong", {}, `Revised for your change request${requests.length === 1 ? "" : "s"} ${requests.map((request) => request.id).join(", ")}`),
        h("span", { class: "muted" }, ` · ${relTime(outcome.at)} · ${describeChanges(outcome.changes)}`),
      ),
      requests.map((request) =>
        h(
          "div",
          { class: "response" },
          h("span", { class: "mono comment-id" }, request.id),
          request.review.status ? chip(request.review.status, request.review.status === "declined" ? "warning" : "success") : null,
          h("span", {}, request.review.note ? `${ROLE_LABELS["lead-reviewer"]}: ${request.review.note}` : `${ROLE_LABELS["lead-reviewer"]} gave no answer`),
        ),
      ),
      h("div", { class: "muted" }, outcome.agreed ? "The peer reviewer agrees with the revised review." : "The peer reviewer does not agree with every part of the revised review; see below."),
    );
  }

  function sourcesLabel(sources) {
    const lead = sources.some((id) => id.startsWith("L"));
    const peer = sources.some((id) => id.startsWith("P"));
    if (lead && peer) return "found by both reviewers";
    if (lead) return "lead reviewer";
    if (peer) return "peer reviewer";
    return "added in the final review";
  }

  function curatedStatus(comment) {
    if (comment.decision === "drop") return comment.published?.inline ? ["Dropped · deleted from the PR on publish", "danger"] : ["Dropped", "neutral"];
    const published = comment.published;
    if (published?.inline && published.path !== undefined && (published.path !== comment.file || published.line !== comment.line)) return ["Moved since publishing", "warning"];
    if (published) return published.body !== publishedText(comment) ? ["Edited since publishing", "warning"] : ["Published", "success"];
    return comment.original ? ["Edited · keep", "info"] : ["Keep", "success"];
  }

  /** One comment of the final review, with keep/drop and edit controls (locked while the reviewers revise the review). */
  function curatedCard(comment) {
    const draft = commentDrafts.get(comment.id);
    const dropped = comment.decision === "drop";
    const locked = ACTIVE.includes(task.status);
    const location = comment.file ? (comment.line ? `${comment.file}:${comment.line}` : comment.file) : null;
    const revision = comment.revision;
    const requestIds = revision?.requests.join(", ");
    const head = h(
      "div",
      { class: "comment-head" },
      h("span", { class: "mono comment-id" }, comment.id),
      chip(comment.severity, SEVERITY_CLASS[comment.severity] ?? "neutral"),
      location ? h("span", { class: "mono small break" }, location) : h("span", { class: "muted small" }, "general"),
      chip(sourcesLabel(comment.sources), "outline", comment.sources.length ? `Reviewer comments: ${comment.sources.join(", ")}` : undefined),
      comment.addedByUser ? chip("added by you", "info") : null,
      revision
        ? chip(
            `${revision.restored ? "back" : REVISION_LABELS[revision.change]} for ${requestIds}`,
            revision.change === "removed" ? "neutral" : "info",
            revision.restored ? "An earlier revision had removed this comment; the latest one brought it back" : "What the latest revision for your change request did to this comment",
          )
        : null,
      h("span", { class: "spacer" }),
      chip(...curatedStatus(comment)),
    );
    if (draft) {
      const severity = h(
        "select",
        { class: "input input-inline", onchange: () => (draft.severity = severity.value) },
        SEVERITY_ORDER.map((value) => h("option", { value, selected: value === draft.severity }, value)),
      );
      const text = h("textarea", { class: "input", rows: String(Math.min(16, Math.max(4, draft.body.split("\n").length + 1))), value: draft.body, oninput: () => (draft.body = text.value) });
      return h(
        "div",
        { class: `comment review-comment sev-${comment.severity} editing` },
        head,
        h("div", { class: "row small" }, h("span", { class: "muted" }, "Severity"), severity),
        text,
        h(
          "div",
          { class: "row end" },
          h("button", { class: "btn btn-sm", disabled: reviewBusy, onclick: () => cancelEdit(comment.id) }, "Cancel"),
          h("button", { class: "btn btn-sm btn-primary", disabled: reviewBusy, onclick: () => saveEdit(comment.id) }, "Save"),
        ),
      );
    }
    const decision = (value, label) =>
      h(
        "button",
        {
          class: `seg-item ${comment.decision === value ? "active" : ""}`,
          disabled: reviewBusy || locked,
          "aria-pressed": String(comment.decision === value),
          onclick: () => comment.decision !== value && reviewRequest(() => patch(commentUrl(comment.id), { decision: value })),
        },
        label,
      );
    const previous = revision?.change === "revised" ? revision.previous : undefined;
    const previousLocation = previous?.file ? (previous.line ? `${previous.file}:${previous.line}` : previous.file) : null;
    return h(
      "div",
      { class: `comment review-comment sev-${comment.severity} ${dropped ? "is-dropped" : ""}` },
      head,
      renderMarkdown(comment.body),
      comment.objection ? h("div", { class: "callout callout-warning small" }, h("strong", {}, "Peer reviewer objects: "), comment.objection) : null,
      previous
        ? h(
            "details",
            { class: "sub-block" },
            h("summary", { class: "label" }, `Before ${requestIds} (${previous.severity}${previousLocation !== location ? ` · ${previousLocation ?? "general"}` : ""})`),
            renderMarkdown(previous.body),
          )
        : null,
      revision?.change === "removed"
        ? h("div", { class: "muted small" }, `The revision for ${requestIds} removed it${revision.reason ? ` (${revision.reason})` : ""}. Keep it to put it back.`)
        : null,
      comment.original
        ? h("details", { class: "sub-block" }, h("summary", { class: "label" }, `The reviewers' version (${comment.original.severity})`), renderMarkdown(comment.original.body))
        : null,
      h(
        "div",
        { class: "row wrap comment-actions" },
        h("div", { class: "seg seg-sm", role: "group", "aria-label": `Keep or drop ${comment.id}` }, decision("keep", "Keep"), decision("drop", "Drop")),
        h("button", { class: "btn btn-sm", disabled: reviewBusy || locked, onclick: () => startEdit(comment) }, "✎ Update"),
        comment.original
          ? h("button", { class: "btn btn-sm btn-ghost", disabled: reviewBusy || locked, onclick: () => reviewRequest(() => patch(commentUrl(comment.id), { revert: true })) }, "Undo edit")
          : null,
        h("span", { class: "spacer" }),
        comment.published
          ? comment.published.inline
            ? comment.published.url
              ? h("a", { class: "small", href: comment.published.url, target: "_blank", rel: "noopener noreferrer" }, "On the pull request ↗")
              : h("span", { class: "muted small" }, "inline on the pull request")
            : h("span", { class: "muted small" }, "in the review's text")
          : null,
      ),
    );
  }

  const commentUrl = (commentId) => `/api/tasks/${encodeURIComponent(task.id)}/review/comments/${encodeURIComponent(commentId)}`;

  function startEdit(comment) {
    commentDrafts.set(comment.id, { body: comment.body, severity: comment.severity });
    renderReview(true);
  }

  function cancelEdit(commentId) {
    commentDrafts.delete(commentId);
    renderReview(true);
  }

  async function saveEdit(commentId) {
    const draft = commentDrafts.get(commentId);
    if (!draft) return;
    if (!draft.body.trim()) {
      toast("A comment needs text; drop it instead", "error");
      return;
    }
    if (await reviewRequest(() => patch(commentUrl(commentId), { body: draft.body, severity: draft.severity }))) {
      commentDrafts.delete(commentId);
      renderReview(true);
    }
  }

  /** Runs a review edit; the response (and the live stream) carry the updated task. */
  async function reviewRequest(call, success) {
    reviewBusy = true;
    renderReview(true);
    try {
      const result = await call();
      const updated = result?.task ?? (result?.id === task.id ? result : null);
      if (updated) {
        task = updated;
        renderAll();
      }
      if (success) success(result);
      return true;
    } catch (error) {
      toast(error.message, "error");
      return false;
    } finally {
      reviewBusy = false;
      renderReview(true);
    }
  }

  /** Reviewer comments the final review leaves out (dropped, withdrawn or disputed), each one can be put back. */
  function leftOutSection() {
    const review = task.review;
    const curated = review.curated ?? [];
    const covered = new Set(curated.flatMap((comment) => comment.sources));
    const leftOut = review.comments.filter((comment) => !covered.has(comment.id));
    if (!leftOut.length) return null;
    const objections = review.signoff && !review.signoff.agreed ? review.signoff.objections : [];
    const disputed = leftOut.filter((comment) => objections.some((objection) => objection.commentId === comment.id)).length;
    return h(
      "details",
      { class: "card left-out", open: showDropped || disputed > 0, ontoggle: (event) => (showDropped = event.target.open) },
      h("summary", {}, `Left out of the final review (${leftOut.length})${disputed ? ` · the peer reviewer wants ${disputed} back` : ""}`),
      h("p", { class: "muted small" }, "Comments a reviewer raised that the final review does not include. Add one back if you think it belongs in the review."),
      leftOut.map((comment) => {
        // Why it is out: the latest final review (or revision) that dropped it says.
        const droppedReason = [...review.rounds]
          .reverse()
          .flatMap((round) => (round.phase === "final" ? round.entries : []))
          .map((entry) => entry.final?.dropped.find((item) => item.commentId === comment.id)?.reason)
          .find(Boolean);
        const reason = comment.withdrawn
          ? `Withdrawn by the ${comment.id.startsWith("L") ? "lead" : "peer"} reviewer: ${comment.withdrawn.note}`
          : (droppedReason ?? "Not included in the final review.");
        const objection = objections.filter((entry) => entry.commentId === comment.id).map((entry) => entry.issue).join(" ");
        return h(
          "div",
          { class: `comment sev-${comment.severity} is-dropped` },
          h(
            "div",
            { class: "comment-head" },
            h("span", { class: "mono comment-id" }, comment.id),
            chip(comment.severity, SEVERITY_CLASS[comment.severity] ?? "neutral"),
            comment.file ? h("span", { class: "mono small break" }, comment.line ? `${comment.file}:${comment.line}` : comment.file) : null,
            chip(comment.id.startsWith("L") ? "lead reviewer" : "peer reviewer", "outline"),
            h("span", { class: "spacer" }),
            h(
              "button",
              {
                class: "btn btn-xs",
                disabled: reviewBusy || ACTIVE.includes(task.status),
                onclick: () => reviewRequest(() => post(`/api/tasks/${encodeURIComponent(task.id)}/review/comments`, { from: comment.id })),
              },
              "+ Add to review",
            ),
          ),
          renderMarkdown(comment.body),
          h("div", { class: "muted small" }, reason),
          objection ? h("div", { class: "callout callout-warning small" }, h("strong", {}, "Peer reviewer objects to leaving it out: "), objection) : null,
        );
      }),
    );
  }

  function refreshPublishInfo() {
    const review = task.review;
    const key = JSON.stringify([task.id, ACTIVE.includes(task.status), review?.curated, review?.body, review?.publications]);
    if (publishInfoKey === key) return;
    publishInfoKey = key;
    get(`/api/tasks/${encodeURIComponent(task.id)}/review/publish`)
      .catch((error) => ({ available: false, reason: error.message, pending: null, inline: 0, inBody: 0, pullRequest: null }))
      .then((info) => {
        if (disposed || publishInfoKey !== key) return;
        publishInfo = info;
        if (activeTab === "review") renderReview(false);
      });
  }

  /** The review text, the kind of review, and the Publish / Copy as Markdown actions. */
  function publishCard() {
    const review = task.review;
    const pr = review.target.pullRequest;
    const main = review.publications?.find((publication) => publication.main);
    const info = publishInfo;
    const prName = pr ? `${pr.provider === "gitlab" ? "merge request !" : "pull request #"}${pr.number}` : "the pull request";
    const publishButton = h("button", { class: "btn btn-primary", onclick: publishComments });
    const locked = ACTIVE.includes(task.status);
    // Typing in the review text must not re-render (and lose focus), so the controls it affects update in place.
    const updatePublishButton = () => {
      const pending = info?.pending ?? null;
      const upToDate = Boolean(main) && pending === 0 && bodyDraft === null;
      const blocked = locked
        ? "The reviewers are revising the review; publish once they finish"
        : !info
          ? "Checking where the review can be published…"
          : !info.available
            ? info.reason
            : commentDrafts.size
              ? "Save or cancel the comment you are editing first"
              : upToDate
                ? "Nothing new to publish"
                : null;
      publishButton.disabled = Boolean(blocked) || reviewBusy;
      publishButton.title = blocked ?? "";
      publishButton.textContent = reviewBusy
        ? "Working…"
        : main
          ? upToDate
            ? "✓ Pull request is up to date"
            : `Publish updates${pending ? ` (${pending})` : ""}`
          : `Publish comments to ${prName}`;
    };
    const saveRow = h(
      "div",
      { class: "row end", hidden: bodyDraft === null },
      h("button", { class: "btn btn-sm", disabled: reviewBusy, onclick: () => ((bodyDraft = null), renderReview(true)) }, "Discard"),
      h("button", { class: "btn btn-sm btn-primary", disabled: reviewBusy, onclick: saveReviewText }, "Save text"),
    );
    const text = h("textarea", {
      class: "input",
      rows: "6",
      value: bodyDraft ?? review.body ?? "",
      disabled: locked,
      oninput: () => {
        bodyDraft = text.value;
        saveRow.hidden = false;
        updatePublishButton();
      },
    });
    const event = h(
      "select",
      {
        class: "input input-inline",
        disabled: Boolean(main) || reviewBusy || locked,
        title: main ? "The review was published; its kind cannot change any more" : "How the review is submitted on the pull request",
        onchange: () => reviewRequest(() => put(`/api/tasks/${encodeURIComponent(task.id)}/review/summary`, { event: event.value })),
      },
      Object.entries(REVIEW_EVENT_LABELS).map(([value, label]) => h("option", { value, selected: (review.event ?? "COMMENT") === value }, label)),
    );
    updatePublishButton();
    const pending = info?.pending ?? null;
    const status = info
      ? info.available
        ? h(
            "div",
            { class: "muted small" },
            `Publishes on ${prName}: ${info.inline} inline comment(s)${info.inBody ? `, ${info.inBody} in the review's text (not on a changed line)` : ""}.`,
            main && pending ? ` ${pending} change(s) are not on the pull request yet.` : "",
          )
        : h("div", { class: "callout callout-info small" }, info.reason)
      : spinner("Checking the pull request…");
    return h(
      "section",
      { class: "card publish-card" },
      h("h3", {}, "Publish"),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Review text (posted with the comments)"), text, saveRow),
      h("div", { class: "row wrap" }, h("span", { class: "field-label" }, "Submit as"), event, h("span", { class: "muted small" }, "GitHub does not let you approve or request changes on your own pull request.")),
      status,
      h(
        "div",
        { class: "row wrap" },
        publishButton,
        h("button", { class: "btn", onclick: copyReviewMarkdown }, "Copy as Markdown"),
        main?.url ? h("a", { class: "btn btn-ghost", href: main.url, target: "_blank", rel: "noopener noreferrer" }, "View the review ↗") : null,
      ),
      review.lastPublish
        ? h(
            "div",
            { class: `callout small ${review.lastPublish.ok ? "callout-success" : "callout-danger"}` },
            h("strong", {}, `${relTime(review.lastPublish.at)}: `),
            review.lastPublish.message,
          )
        : null,
    );
  }

  async function saveReviewText() {
    const body = bodyDraft;
    if (body === null) return;
    if (await reviewRequest(() => put(`/api/tasks/${encodeURIComponent(task.id)}/review/summary`, { body }))) {
      bodyDraft = null;
      renderReview(true);
    }
  }

  async function publishComments() {
    if (bodyDraft !== null) {
      const body = bodyDraft;
      if (!(await reviewRequest(() => put(`/api/tasks/${encodeURIComponent(task.id)}/review/summary`, { body })))) return;
      bodyDraft = null;
    }
    const main = task.review?.publications?.find((publication) => publication.main);
    const kept = (task.review?.curated ?? []).filter((comment) => comment.decision === "keep").length;
    if (!main) {
      const confirmed = await confirmDialog({
        title: "Publish the review?",
        body: h(
          "div",
          {},
          h("p", {}, `Posts the review text and ${kept} comment(s) on the pull request as ${REVIEW_EVENT_LABELS[task.review?.event ?? "COMMENT"]}.`),
          h("p", { class: "muted small" }, "Later edits, drops and comments you add are applied to the pull request when you publish again."),
        ),
        confirmText: "Publish",
      });
      if (!confirmed) return;
    }
    await reviewRequest(
      () => post(`/api/tasks/${encodeURIComponent(task.id)}/review/publish`, {}),
      (result) => toast(result.message, result.ok ? "success" : "error"),
    );
  }

  async function copyReviewMarkdown() {
    try {
      const { markdown } = await get(`/api/tasks/${encodeURIComponent(task.id)}/review/markdown`);
      await copyText(markdown);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  /** The reviewers' discussion, round by round: independent findings, positions, final review and sign-off. */
  function renderDiscussion(force) {
    const review = task.review;
    const signature = JSON.stringify([task.status, task.phase, task.currentRound, review?.rounds, review?.comments, task.changeRequests?.map((request) => [request.id, request.text])]);
    if (!force && signatures.discussion === signature) return;
    signatures.discussion = signature;
    const rounds = review?.rounds ?? [];
    if (!rounds.length) {
      setContent(tabBody, h("div", { class: "empty card muted" }, ACTIVE.includes(task.status) ? spinner("The reviewers are starting…") : "No discussion was recorded."));
      return;
    }
    const running = ["running", "needs-input"].includes(task.status);
    const byId = new Map(review.comments.map((comment) => [comment.id, comment]));
    const reviewerComment = (comment) =>
      h(
        "div",
        { class: `comment sev-${comment.severity} ${comment.withdrawn ? "is-dropped" : ""}` },
        h(
          "div",
          { class: "comment-head" },
          h("span", { class: "mono comment-id" }, comment.id),
          chip(comment.severity, SEVERITY_CLASS[comment.severity] ?? "neutral"),
          comment.file ? h("span", { class: "mono small break" }, comment.line ? `${comment.file}:${comment.line}` : comment.file) : null,
          h("span", { class: "spacer" }),
          comment.withdrawn ? chip(`withdrawn in round ${comment.withdrawn.round}`, "neutral") : comment.revised ? chip(`revised in round ${comment.revised.round}`, "info") : null,
        ),
        renderMarkdown(comment.body),
        comment.withdrawn ? h("div", { class: "muted small" }, `Withdrawn: ${comment.withdrawn.note}`) : null,
        comment.revised ? h("div", { class: "muted small" }, `Revised: ${comment.revised.note}`) : null,
      );
    const entryBlock = (round, entry) => {
      const parts = [];
      if (round.phase === "findings") {
        parts.push(
          h("div", { class: "row wrap small" }, chip(entry.verdict === "approve" ? "approve" : "request changes", entry.verdict === "approve" ? "success" : "warning"), `${entry.comments?.length ?? 0} comment(s)`),
          entry.changeSummary ? h("details", { class: "sub-block" }, h("summary", { class: "label" }, "What the change does"), renderMarkdown(entry.changeSummary)) : null,
          renderMarkdown(entry.summary),
          (entry.comments ?? []).map((commentId) => byId.get(commentId)).filter(Boolean).map(reviewerComment),
        );
      } else if (round.phase === "positions") {
        parts.push(renderMarkdown(entry.summary));
        for (const position of entry.positions ?? []) {
          parts.push(
            h(
              "div",
              { class: "response" },
              h("span", { class: "mono comment-id" }, position.commentId),
              chip(position.position, POSITION_CLASS[position.position] ?? "neutral"),
              h("span", {}, position.note),
              position.suggestedSeverity ? chip(`→ ${position.suggestedSeverity}`, "outline") : null,
            ),
            position.suggestedBody ? h("details", { class: "sub-block" }, h("summary", { class: "label" }, `Suggested text for ${position.commentId}`), renderMarkdown(position.suggestedBody)) : null,
          );
        }
        for (const update of entry.updates ?? []) {
          parts.push(h("div", { class: "response" }, h("span", { class: "mono comment-id" }, update.commentId), chip(update.action === "withdraw" ? "withdrew own" : "revised own", "neutral"), h("span", {}, update.note)));
        }
        const added = (entry.comments ?? []).map((commentId) => byId.get(commentId)).filter(Boolean);
        if (added.length) parts.push(h("div", { class: "label sub-block" }, `New comments (${added.length})`), added.map(reviewerComment));
      } else if (round.phase === "final" && entry.final) {
        const final = entry.final;
        parts.push(
          h("div", { class: "row wrap small" }, chip(final.verdict === "approve" ? "approve" : "request changes", final.verdict === "approve" ? "success" : "warning"), `${final.comments.length} comment(s), ${final.dropped.length} dropped`, final.fallback ? chip("assembled by the hub", "warning") : null),
          renderMarkdown(final.assessment),
        );
        if (final.objectionResponses?.length) {
          parts.push(h("div", { class: "label sub-block" }, "Answers to the peer reviewer's objections"), final.objectionResponses.map((answer) => h("div", { class: "response" }, h("span", { class: "muted" }, answer.objection), h("span", {}, `→ ${answer.response}`))));
        }
        if (final.requestResponses?.length) {
          parts.push(
            h("div", { class: "label sub-block" }, "Answers to your change requests"),
            final.requestResponses.map((answer) =>
              h(
                "div",
                { class: "response" },
                h("span", { class: "mono comment-id" }, answer.requestId),
                chip(answer.status, answer.status === "declined" ? "warning" : "success"),
                h("span", {}, answer.note),
              ),
            ),
          );
        }
        parts.push(
          final.comments.map((comment) =>
            h(
              "div",
              { class: `comment sev-${comment.severity}` },
              h(
                "div",
                { class: "comment-head" },
                h("span", { class: "mono comment-id" }, comment.id),
                chip(comment.severity, SEVERITY_CLASS[comment.severity] ?? "neutral"),
                comment.file ? h("span", { class: "mono small break" }, comment.line ? `${comment.file}:${comment.line}` : comment.file) : null,
                h("span", { class: "spacer" }),
                h("span", { class: "muted small" }, comment.sources.length ? `from ${comment.sources.join(", ")}` : "new"),
              ),
              renderMarkdown(comment.body),
            ),
          ),
          final.dropped.length
            ? h(
                "details",
                { class: "sub-block" },
                h("summary", { class: "label" }, `Dropped (${final.dropped.length})`),
                final.dropped.map((entryDropped) => h("div", { class: "response" }, h("span", { class: "mono comment-id" }, entryDropped.commentId), h("span", {}, entryDropped.reason))),
              )
            : null,
        );
      } else if (round.phase === "signoff" && entry.signoff) {
        const signoff = entry.signoff;
        parts.push(
          h("div", { class: "row wrap small" }, signoff.agreed ? chip("agrees", "success") : chip(signoff.fallback ? "no sign-off" : "objects", "warning")),
          renderMarkdown(signoff.summary),
          signoff.objections.map((objection) => h("div", { class: "response" }, objection.commentId ? h("span", { class: "mono comment-id" }, objection.commentId) : chip("whole review", "outline"), h("span", {}, objection.issue))),
        );
      }
      return h(
        "div",
        { class: "conv-block" },
        h("div", { class: "conv-block-head" }, roleTag(entry.role), h("span", { class: "muted small" }, clock(entry.at)), entry.fallback ? chip("no structured submission", "warning") : null),
        parts,
      );
    };
    // The user's change request opens the round in which the lead first handles it.
    const requestBlock = (requestId) => {
      const request = (task.changeRequests ?? []).find((candidate) => candidate.id === requestId);
      if (!request) return null;
      return h(
        "div",
        { class: "conv-block user-request" },
        h("div", { class: "conv-block-head" }, h("span", { class: "role-tag role-user" }, "You"), h("span", { class: "mono comment-id" }, request.id), h("span", { class: "muted small" }, `change request · ${clock(request.requestedAt)}`)),
        renderMarkdown(request.text),
      );
    };
    setContent(
      tabBody,
      rounds.map((round) => {
        const expected = round.phase === "findings" || round.phase === "positions" ? ["lead-reviewer", "peer-reviewer"] : round.phase === "final" ? ["lead-reviewer"] : ["peer-reviewer"];
        const waiting = expected.filter((role) => !round.entries.some((entry) => entry.role === role));
        const opensRequests =
          round.phase === "final" && round.requests?.length && !rounds.some((other) => other.n < round.n && other.phase === "final" && sameIds(other.requests, round.requests));
        return h(
          "div",
          { class: `card round-card ${running && task.currentRound === round.n ? "current" : ""} ${opensRequests ? "round-user" : ""}` },
          h(
            "div",
            { class: "round-head" },
            h("strong", {}, `Round ${round.n} · ${REVIEW_PHASE_TITLES[round.phase]}`),
            round.requests?.length ? chip(`for ${round.requests.join(", ")}`, "attention", "Your change requests this round handles") : null,
            round.attempt > 1 ? chip(`attempt ${round.attempt}`, "outline") : null,
            h("span", { class: "muted small" }, clock(round.startedAt)),
          ),
          opensRequests ? round.requests.map(requestBlock) : null,
          round.entries.map((entry) => entryBlock(round, entry)),
          running && task.currentRound === round.n
            ? waiting.map((role) => h("div", { class: "conv-block" }, spinner(`${ROLE_LABELS[role]} is working…`)))
            : null,
        );
      }),
    );
  }

  function renderTimeline(force) {
    if (!force && signatures.timelineRendered) return;
    signatures.timelineRendered = true;
    // The rows waiting for the next frame are among the events shown now.
    changes.rows.length = 0;
    toolRows.clear();
    const toggle = h("input", {
      type: "checkbox",
      checked: showTools,
      onchange: () => {
        showTools = toggle.checked;
        renderTimeline(true);
      },
    });
    timelineFrom = timelineStart(events.length, TIMELINE_WINDOW);
    setContent(timelineList, timelineEarlier, events.slice(timelineFrom).filter(shownInTimeline).map(eventRow));
    renderTimelineEarlier();
    setContent(
      tabBody,
      h("div", { class: "row between" }, h("span", { class: "muted small" }, `${events.length} events`), h("label", { class: "row small" }, toggle, "Show tool calls")),
      h("div", { class: "card" }, timelineList),
    );
    followTimeline = atPageEnd();
  }

  /** The Timeline tab lists messages, submissions and status changes, and tool calls unless the user hides them. */
  function shownInTimeline(event) {
    return event.type !== "tool.done" && (showTools || event.type !== "tool.start");
  }

  /** Where the last `count` events the timeline lists before index `end` start. */
  function timelineStart(end, count) {
    let start = end;
    for (let listed = 0; start > 0 && listed < count; ) if (shownInTimeline(events[--start])) listed++;
    return start;
  }

  function renderTimelineEarlier() {
    let earlier = 0;
    for (let index = 0; index < timelineFrom; index++) if (shownInTimeline(events[index])) earlier++;
    timelineEarlier.hidden = earlier === 0;
    timelineEarlierButton.textContent = `Show earlier events (${earlier})`;
  }

  /** Adds earlier events at the top of the timeline. */
  function showEarlierEvents() {
    const from = timelineStart(timelineFrom, TIMELINE_WINDOW);
    timelineEarlier.after(...events.slice(from, timelineFrom).filter(shownInTimeline).map(eventRow));
    timelineFrom = from;
    renderTimelineEarlier();
  }

  /** Adds the events that came in live. While the user follows the end, the oldest rows leave the page. */
  function appendTimelineRows(rows) {
    // After a long time in the background, most of them would leave again at once: the latest part is shown afresh.
    if (rows.length > TIMELINE_WINDOW) {
      const following = followTimeline;
      renderTimeline(true);
      followTimeline = following;
      return;
    }
    timelineList.append(...rows.map(eventRow));
    if (!followTimeline || timelineList.childElementCount - 1 <= 2 * TIMELINE_WINDOW) return;
    const from = timelineStart(events.length, TIMELINE_WINDOW);
    for (const event of events.slice(timelineFrom, from)) {
      if (!shownInTimeline(event)) continue;
      timelineEarlier.nextElementSibling?.remove();
      if (event.type === "tool.start") toolRows.delete(event.data?.toolCallId);
    }
    timelineFrom = from;
    renderTimelineEarlier();
  }

  function eventRow(event) {
    let body;
    if (event.type === "agent.message") {
      const first = event.text.split("\n").find((line) => line.trim()) ?? "";
      body = h("details", { class: "ev-details" }, h("summary", {}, first.slice(0, 160)), renderMarkdown(event.text));
    } else if (event.type === "submission") {
      body = h("details", { class: "ev-details" }, h("summary", {}, "Submitted work for review"), renderMarkdown(event.text));
    } else if (event.type === "tool.start") {
      const statusEl = h("span", { class: "tool-status" });
      toolRows.set(event.data?.toolCallId, statusEl);
      body = h("span", { class: "ev-tool" }, statusEl, h("span", { class: "mono" }, event.text), event.data?.subAgent ? chip("sub-agent", "outline") : null);
    } else {
      body = h("span", { class: "ev-text" }, event.text);
    }
    const row = h(
      "div",
      { class: `ev ev-${event.type.replace(".", "-")}` },
      h("span", { class: "ev-time mono" }, clock(event.ts)),
      h("span", { class: "ev-icon", "aria-hidden": "true" }, EVENT_ICONS[event.type] ?? "·"),
      event.role ? roleTag(event.role) : null,
      body,
    );
    if (event.type === "tool.start") updateToolRow(event.data?.toolCallId);
    return row;
  }

  function updateToolRow(toolCallId) {
    const el = toolRows.get(toolCallId);
    if (!el) return;
    const status = toolStatus.get(toolCallId);
    el.className = `tool-status ${status ? (status.success ? "ok" : "fail") : "run"}`;
    el.textContent = status ? (status.success ? "✓" : "✕") : "…";
    el.title = status && !status.success ? status.error || "failed" : "";
  }

  /** The Documents tab: every document the task wrote (a list when there are several) and the selected one, version by version. */
  async function renderDocument(force) {
    const documents = documentsOfTask();
    const selectedDoc = documents.find((doc) => doc.path === docPath) ?? documents[0];
    const signature = JSON.stringify([documents.map((doc) => [doc.path, doc.versions, doc.stage.status]), selectedDoc?.path, docRound, docMode]);
    if (!force && signatures.document === signature) return;
    signatures.document = signature;
    docFrame = null;
    const firstStage = task.stages.find((candidate) => isDocStage(candidate.kind));
    const author = ROLE_LABELS[AUTHOR_ROLE[firstStage?.kind ?? "design"]].toLowerCase();
    if (!selectedDoc) {
      setContent(tabBody, h("div", { class: "empty card muted" }, ACTIVE.includes(task.status) ? spinner(`The ${author} is writing the first draft…`) : "No document was submitted."));
      return;
    }
    const stage = selectedDoc.stage;
    const versions = selectedDoc.versions;
    const selected = docRound && versions.includes(docRound) ? docRound : versions.at(-1);
    const latest = versions.at(-1);
    const final = stage.status === "approved" || stage.status === "not-approved";
    const format = selectedDoc.format;
    const query = `round=${selected}&path=${encodeURIComponent(selectedDoc.path)}`;
    const viewUrl = `/api/tasks/${encodeURIComponent(task.id)}/doc/view?${query}`;
    const modeButton = (mode, label) =>
      h(
        "button",
        {
          class: `seg-item ${docMode === mode ? "active" : ""}`,
          onclick: () => {
            docMode = mode;
            renderDocument(true);
          },
        },
        label,
      );
    const content = h("div", { class: `doc-host ${format === "html" && docMode === "rendered" ? "doc-host-frame" : "card doc"}` });
    const toolbar = h(
      "div",
      { class: "row between wrap doc-toolbar" },
      h(
        "div",
        { class: "row wrap" },
        h(
          "div",
          { class: "seg" },
          versions.map((n) =>
            h(
              "button",
              {
                class: `seg-item ${n === selected ? "active" : ""}`,
                title: `Version written in round ${n}`,
                onclick: () => {
                  docRound = n;
                  renderDocument(true);
                },
              },
              n === latest && final ? `v${n} · final` : `v${n}`,
            ),
          ),
        ),
        format === "html" ? h("div", { class: "seg" }, modeButton("rendered", "Rendered"), modeButton("source", "HTML source")) : null,
      ),
      h(
        "div",
        { class: "row" },
        h("span", { class: "mono small" }, selectedDoc.path),
        stage.status === "approved" && selected === latest ? chip("Approved", "success") : selected === latest && final ? chip("Final (not approved)", "warning") : chip("Draft", "neutral"),
        h("a", { class: "btn btn-xs", href: viewUrl, target: "_blank", rel: "noopener noreferrer", title: "Open the document in a new tab" }, "Open ↗"),
      ),
    );
    const list =
      documents.length > 1
        ? h(
            "nav",
            { class: "doc-list card", "aria-label": "Documents" },
            h("div", { class: "label" }, `Documents (${documents.length})`),
            documents.map((doc) =>
              h(
                "button",
                {
                  class: `doc-item ${doc === selectedDoc ? "active" : ""}`,
                  "aria-current": doc === selectedDoc ? "true" : undefined,
                  title: doc.path,
                  onclick: () => {
                    docPath = doc.path;
                    docRound = null;
                    renderDocument(true);
                  },
                },
                h("span", { class: "doc-item-name" }, doc.path.split("/").at(-1)),
                h("span", { class: "mono small muted doc-item-path" }, doc.path),
                h(
                  "span",
                  { class: "row small" },
                  chip(doc.stage.kind === "design" ? "Design" : "Document", "outline"),
                  doc.primary ? chip("main", "info") : null,
                  h("span", { class: "muted" }, `${doc.versions.length} version${doc.versions.length === 1 ? "" : "s"}`),
                ),
              ),
            ),
          )
        : null;
    setContent(tabBody, list ? h("div", { class: "doc-layout" }, list, h("div", { class: "doc-main" }, toolbar, content)) : [toolbar, content]);
    if (format === "html" && docMode === "rendered") {
      // Sandboxed (no same-origin): the document's scripts cannot reach the hub UI or its API.
      docFrame = h("iframe", {
        class: "doc-frame",
        sandbox: "allow-scripts allow-popups",
        referrerpolicy: "no-referrer",
        title: `${selectedDoc.path} (version ${selected})`,
        height: "720",
        src: viewUrl,
      });
      setContent(content, docFrame);
      return;
    }
    setContent(content, spinner("Loading document…"));
    try {
      const doc = await get(`/api/tasks/${encodeURIComponent(task.id)}/doc?${query}`);
      if (!doc.content) setContent(content, h("div", { class: "muted" }, "Document not available."));
      else if (format === "html") setContent(content, h("div", { class: "code-block" }, h("pre", { class: "doc-source" }, doc.content), copyButton(doc.content, "Copy HTML")));
      else setContent(content, renderMarkdown(doc.content));
    } catch (error) {
      setContent(content, h("div", { class: "callout callout-danger" }, error.message));
    }
  }

  async function renderChanges(force) {
    const ranges = [{ key: "all", label: isCodeReviewTask(task) ? "The change under review (merge-base → head)" : "All changes (base → branch)", from: "", to: "" }];
    for (const stage of task.stages) {
      for (const round of stage.rounds) {
        if (round.author?.commit) {
          ranges.push({
            key: round.author.commit,
            label: `${STAGE_LABELS[stage.kind]} round ${round.n} (${shortSha(round.author.commit)})`,
            from: round.author.prevCommit ?? "",
            to: round.author.commit,
          });
        }
      }
    }
    const signature = JSON.stringify([ranges.map((range) => range.key), diffSelection]);
    if (!force && signatures.changes === signature) return;
    signatures.changes = signature;
    if (!task.branch) {
      setContent(tabBody, h("div", { class: "empty card muted" }, "No changes yet."));
      return;
    }
    const selected = ranges.find((range) => range.key === diffSelection) ?? ranges[0];
    const select = h(
      "select",
      {
        class: "input input-inline",
        onchange: () => {
          diffSelection = select.value;
          renderChanges(true);
        },
      },
      ranges.map((range) => h("option", { value: range.key, selected: range.key === selected.key }, range.label)),
    );
    const content = h("div", {}, spinner("Loading diff…"));
    setContent(
      tabBody,
      h("div", { class: "row between wrap" }, select, h("button", { class: "btn btn-sm", onclick: () => renderChanges(true) }, "Refresh")),
      content,
    );
    try {
      const query = new URLSearchParams();
      if (selected.from) query.set("from", selected.from);
      if (selected.to) query.set("to", selected.to);
      const diff = await get(`/api/tasks/${encodeURIComponent(task.id)}/diff?${query}`);
      setContent(
        content,
        diff.stat ? h("pre", { class: "card stat" }, diff.stat) : h("div", { class: "empty card muted" }, "No differences."),
        diff.truncated ? h("div", { class: "callout callout-warning" }, "The diff is large and was truncated. Inspect the branch with git for the full change.") : null,
        diff.text ? h("div", { class: "card diff-card" }, renderDiff(diff.text)) : null,
      );
    } catch (error) {
      setContent(content, h("div", { class: "callout callout-danger" }, error.message));
    }
  }

  function renderResult(force) {
    const signature = JSON.stringify([task.status, task.result, task.changeRequests]);
    if (!force && signatures.result === signature) return;
    signatures.result = signature;
    const result = task.result;
    if (!result) {
      const canRequest = !RUNNING.includes(task.status) && !isCodeReviewTask(task);
      setContent(
        tabBody,
        h("div", { class: "empty card muted" }, ACTIVE.includes(task.status) ? "The result appears here when the workflow finishes." : "This task has no result."),
        !ACTIVE.includes(task.status) && !isCodeReviewTask(task) && task.branch
          ? h("div", { class: "card" }, h("h3", {}, "Remote & pull request"), deliveryResult)
          : null,
        task.changeRequests?.length || canRequest
          ? h(
              "div",
              { class: "card" },
              h("h3", {}, "Change requests"),
              task.changeRequests?.length
                ? h("div", { class: "change-requests" }, [...task.changeRequests].reverse().map(changeRequestRow))
                : h("p", { class: "muted small" }, "Want the task to go differently? Request changes: the manager re-evaluates the task and assigns the teams to handle them."),
              canRequest ? h("div", { class: "row" }, h("button", { class: "btn btn-sm", onclick: requestChanges }, "✎ Request changes")) : null,
            )
          : null,
      );
      renderDelivery();
      return;
    }
    const repo = state.repos.find((candidate) => candidate.id === task.repoId);
    const repoPath = repo?.path ?? "<repo>";
    const commands = [
      `git -C "${repoPath}" log --oneline ${shortSha(task.baseSha)}..${task.branch}`,
      `git -C "${repoPath}" diff ${shortSha(task.baseSha)}...${task.branch}`,
      `git -C "${repoPath}" merge --no-ff ${task.branch}`,
    ].join("\n");
    const testsLast = outcomeStage(task)?.kind === "testing";
    setContent(
      tabBody,
      result.notRun?.length
        ? h(
            "div",
            { class: "callout callout-warning" },
            h("strong", {}, "Coding not approved. "),
            `${result.openComments} review comment(s) remain open, so the tests did not run: they wait for approved code. Use “Continue review loop” to finish the coding stage; the tests then run.`,
          )
        : result.testsUnverified
          ? h(
              "div",
              { class: "callout callout-warning" },
              h("strong", {}, "The tests could not verify the change. "),
              "Validate it yourself before merging, or fix the environment and use “Run the tests again”.",
            )
          : result.approved
            ? h(
                "div",
                { class: "callout callout-success" },
                h("strong", {}, testsLast ? "All tests pass. " : "Approved. "),
                testsLast ? "The test executor verified the final version." : "The reviewer approved the final version.",
              )
            : h(
                "div",
                { class: "callout callout-warning" },
                h("strong", {}, testsLast ? "Tests still failing. " : "Finished without approval. "),
                testsLast
                  ? `${result.openComments} failure(s) remain. Use “Continue fixing” to run more fix-and-verify rounds.`
                  : `${result.openComments} review comment(s) remain open. Use “Continue review loop” to run more rounds.`,
              ),
      result.warning ? h("div", { class: "callout callout-warning small" }, h("strong", {}, "⚠ Check before merging: "), result.warning) : null,
      h(
        "div",
        { class: "card" },
        h(
          "div",
          { class: "meta-grid" },
          meta("Branch", h("span", { class: "mono" }, task.branch ?? "—"), " ", task.branch ? copyButton(task.branch) : null),
          meta("Head commit", h("span", { class: "mono" }, shortSha(result.headSha))),
          meta("Commits", String(result.commits ?? 0)),
          meta("Changes", result.shortStat || "—"),
          result.tests ? meta("Tests", chip(...(TEST_STATUS[result.tests.status] ?? [result.tests.status, "neutral"])), " ", testCounts(result.tests)) : null,
          result.unitTests
            ? meta(
                "Unit tests",
                chip(...(UNIT_TEST_STATUS[result.unitTests.status] ?? [result.unitTests.status, "neutral"])),
                " ",
                h("span", { class: "mono small" }, result.unitTests.commands.join(", ")),
              )
            : null,
          (result.docPath ?? result.designDocPath) ? meta(task.kind === "document" ? "Document" : "Design document", h("span", { class: "mono" }, result.docPath ?? result.designDocPath)) : null,
        ),
        h("h3", {}, "Final summary"),
        result.summary ? renderMarkdown(result.summary) : h("p", { class: "muted" }, "No summary."),
        h("h3", {}, "Change requests"),
        task.changeRequests?.length
          ? h("div", { class: "change-requests" }, [...task.changeRequests].reverse().map(changeRequestRow))
          : h("p", { class: "muted small" }, "Want something adjusted? Request changes: the manager re-evaluates the task and assigns the teams to rework, extend or verify the result."),
        h("div", { class: "row" }, h("button", { class: "btn btn-sm", onclick: requestChanges }, "✎ Request changes")),
        h("h3", {}, "Remote & pull request"),
        deliveryResult,
        h("h3", {}, "Next steps"),
        h("p", { class: "muted small" }, "Review and merge the task branch: open a pull request above, or merge it into your checkout locally. The worktree is kept until you delete the task."),
        h("div", { class: "code-block" }, h("pre", {}, commands), copyButton(commands, "Copy commands")),
      ),
    );
    renderDelivery();
  }

  /** One change request: what the user asked for, who handles it (the manager's decision), its state and the agent's response. */
  function changeRequestRow(request) {
    if (request.routing === "reviewers" || request.review) return reviewRequestRow(request);
    const stage = request.stage ? task.stages.find((candidate) => candidate.kind === request.stage) : undefined;
    const comment = request.round ? stage?.rounds.find((round) => round.n === request.round)?.review?.comments.find((candidate) => candidate.id === request.id) : undefined;
    const active = ACTIVE.includes(task.status);
    const working = active && task.attempt === request.attempt;
    const [label, cls] = request.pending
      ? active
        ? ["Manager re-planning", "running"]
        : ["Waiting for the manager", "neutral"]
      : working
        ? ["In progress", "running"]
        : comment?.status === "addressed"
          ? ["Done", "success"]
          : comment?.status === "declined"
            ? ["Declined", "warning"]
            : !comment && stage?.status === "approved"
              ? ["Done", "success"]
              : !comment && stage?.status === "not-approved"
                ? ["Not approved", "warning"]
                : ["Open", "neutral"];
    const responder = request.round ? stage?.rounds.find((round) => round.n === request.round + 1)?.author?.role : undefined;
    const plan = request.plan;
    return h(
      "div",
      { class: "comment comment-user" },
      h(
        "div",
        { class: "comment-head" },
        h("span", { class: "mono comment-id" }, request.id),
        request.stage && !request.pending ? chip(`${STAGE_LABELS[request.stage]} stage`, "outline") : chip("the manager decides", "outline"),
        h("span", { class: "muted small", title: request.requestedAt }, `${requestedText(request)}${request.from && request.from !== "completed" ? ` (the task was ${request.from === "queued" ? "waiting to start" : request.from})` : ""}`),
        h("span", { class: "spacer" }),
        chip(label, cls),
      ),
      renderMarkdown(request.text),
      plan
        ? h(
            "div",
            { class: "change-plan small" },
            h("span", { class: "muted" }, plan.fallback ? "The manager could not re-plan: " : "Manager: "),
            plan.fallback && request.stage ? `the ${STAGE_LABELS[request.stage]} team revises its work` : describeChangePlan(request),
            !plan.fallback && !plan.initial && plan.rationale ? h("div", { class: "muted" }, plan.rationale) : null,
          )
        : null,
      comment?.response ? h("div", { class: "comment-response" }, h("span", { class: "muted" }, `↳ ${responder ? ROLE_LABELS[responder] : "Agent"}: `), comment.response) : null,
    );
  }

  /** A change request to a code review: its state, the lead reviewer's answer and what the revision changed in the review. */
  function reviewRequestRow(request) {
    const outcome = request.review;
    const working = ACTIVE.includes(task.status) && task.attempt === request.attempt;
    const [label, cls] = outcome
      ? outcome.status === "declined"
        ? ["Declined", "warning"]
        : outcome.status === "addressed"
          ? ["Done", "success"]
          : ["Handled", "neutral"]
      : working
        ? [task.status === "queued" ? "Waiting to start" : "Reviewers at work", "running"]
        : ["Open", "neutral"];
    const peer = outcome ? (outcome.agreed ? "the peer reviewer agrees" : "the peer reviewer objects to part of it") : "";
    return h(
      "div",
      { class: "comment comment-user" },
      h(
        "div",
        { class: "comment-head" },
        h("span", { class: "mono comment-id" }, request.id),
        chip("the reviewers", "outline", "The lead reviewer revises the review for it, the peer reviewer checks the revision"),
        h(
          "span",
          { class: "muted small", title: request.requestedAt },
          `${requestedText(request)}${request.from && request.from !== "completed" ? ` (the review was ${request.from === "queued" ? "waiting to start" : request.from})` : ""}`,
        ),
        h("span", { class: "spacer" }),
        chip(label, cls),
      ),
      renderMarkdown(request.text),
      outcome
        ? h(
            "div",
            { class: "comment-response" },
            h("span", { class: "muted" }, `↳ ${ROLE_LABELS["lead-reviewer"]}: `),
            outcome.note ?? h("span", { class: "muted" }, "no answer"),
            h(
              "div",
              { class: "muted small" },
              outcome.changes ? `Revision in round ${outcome.round}: ${describeChanges(outcome.changes)} · ${peer}` : `Handled in the final review (round ${outcome.round}) · ${peer}`,
            ),
          )
        : null,
    );
  }

  // ---- actions ---------------------------------------------------------------------------

  /**
   * Asks for changes to the task in any state but running. By default the manager re-evaluates the task for the request
   * and decides which teams handle it (and so the task type); the user may also hand it to one stage directly. A code
   * review's request goes to its reviewers.
   */
  async function requestChanges() {
    if (!task || RUNNING.includes(task.status)) return;
    await changeDialog(null);
  }

  /**
   * While the task runs: queues a change request - one can wait - that the manager sends when the run ends, or edits the
   * one queued (also one the task holds after it was stopped).
   */
  async function queueChanges() {
    if (!task) return;
    if (!task.queuedRequest && !RUNNING.includes(task.status)) {
      await requestChanges();
      return;
    }
    await changeDialog({ editing: task.queuedRequest ?? null });
  }

  /**
   * The Request changes dialog. With `queue`, the request waits for the run to end (`queue.editing`: the queued request
   * being changed); without it, the request becomes U<n> now.
   */
  async function changeDialog(queue) {
    const review = isCodeReviewTask(task);
    const editing = queue?.editing ?? null;
    const nextId = `U${(task.changeRequests?.length ?? 0) + 1}`;
    const draftKey = editing ? `${editing.queuedAt}#${editing.version}` : "new";
    const text = h("textarea", {
      class: "input",
      rows: "7",
      value: queue ? (queuedDraft?.key === draftKey ? queuedDraft.text : (editing?.text ?? "")) : requestDraft,
      placeholder: review
        ? "Describe how the review should change, e.g. “Also check the error handling in retry.ts”, “R2 is a false positive: the caller validates the input”, “Make the comments shorter” or “Focus on security issues only”."
        : "Describe what you want changed, e.g. “Rename hello() to greet() and add a unit test for an empty name”, “Now implement the design”, “Skip the design and code it directly” or “Also run the e2e tests”.",
    });
    let handler = null;
    let teamNote = null;
    if (!review) {
      const kinds = task.plan?.stages ?? task.stages.filter((stage) => stage.status !== "skipped").map((stage) => stage.kind);
      // A stage chosen directly would bypass the manager's re-plan an earlier request is waiting for.
      const waiting = (task.changeRequests ?? []).filter((request) => request.pending).map((request) => request.id);
      handler = h(
        "select",
        { class: "input" },
        h("option", { value: "" }, "The manager decides (re-evaluates the task)"),
        waiting.length ? null : kinds.map((kind) => h("option", { value: kind }, `The ${STAGE_LABELS[kind]} stage only`)),
      );
      if (editing?.stage && !waiting.length && kinds.includes(editing.stage)) handler.value = editing.stage;
      teamNote = h("small", { class: "muted" });
      const updateNote = () => {
        const kind = handler.value;
        if (!kind) {
          teamNote.textContent =
            "The manager reads where the task stands and your request, then decides which teams handle it: the team that revises its work, new teams (e.g. coding to implement a finished design, testing to run the tests) or fewer (a stage your request makes unnecessary). The task type follows its teams." +
            (waiting.length ? ` It also re-plans for ${waiting.join(", ")}, which is still waiting for it.` : "");
          return;
        }
        const later = kinds.slice(kinds.indexOf(kind) + 1);
        teamNote.textContent =
          `${STAGE_LABELS[kind]} stage: ${CHANGE_TEAMS[kind] ?? "its agents make and verify the change"}.` +
          (later.length ? ` Then ${later.map((other) => (other === "testing" ? "the tests run again" : `the ${STAGE_LABELS[other]} stage updates to match`)).join(", then ")}.` : "");
      };
      handler.addEventListener("change", updateNote);
      updateNote();
    }
    const rounds = h("input", { class: "input", type: "number", min: "1", max: "10", value: String(editing?.rounds ?? task.maxRounds) });
    const situation = {
      failed: " The task failed: the agents continue from where it stopped.",
      cancelled: " The task was cancelled: the agents continue from where it stopped.",
      interrupted: " The task was interrupted: the agents continue from where it stopped.",
      queued: " The task has not started yet: it starts with your request.",
    };
    const finished = Boolean(task.review?.curated);
    const published = Boolean(task.review?.publications?.some((publication) => publication.main));
    const intro = editing
      ? `Queued ${relTime(editing.queuedAt)}. ${queuedNote()}`
      : queue
        ? review
          ? `The reviewers are at work. Your request waits in the queue: when they finish - or the review fails - the manager sends it to them as change request ${nextId}: the lead reviewer revises the review for it, the peer reviewer checks the revision. One request can wait at a time; you can edit or discard it until then.`
          : `The task is running. Your request waits in the queue: when this run ends - finished or failed - the manager sends it as change request ${nextId} and re-evaluates the task for it, as if you had asked then. One request can wait at a time; you can edit or discard it until then.`
        : review
          ? [
              `This becomes change request ${nextId}. `,
              finished
                ? "The lead reviewer revises the review for it - checking the code, adding, changing or removing comments - and answers it; the peer reviewer checks the revision and signs off or objects. Your keep, drop and edit decisions stay unless the request changes those comments."
                : "The reviewers take it into account as they finish the review, and the lead reviewer answers it in the final review.",
              published ? " The pull request is not touched until you publish again: then changed comments are updated, removed ones deleted and new ones added." : "",
            ]
          : `This becomes change request ${nextId}.${situation[task.status] ?? ""} The agents make the change on their own branches and reviewers verify it, round by round; then the task branch is pushed again.`;
    const what = review ? " to the review" : "";
    const pending = confirmDialog({
      title: editing ? `Edit the queued change request · ${task.id}` : queue ? `Queue a change request${what} · ${task.id}` : `Request changes${what} · ${task.id}`,
      body: h(
        "div",
        { class: "stack" },
        h("p", { class: "muted small" }, intro),
        !queue && task.queuedRequest
          ? h("p", { class: "muted small" }, "Your queued change request still waits: the manager sends it once the run for this request ends. To send it instead, use Send now on it.")
          : null,
        h("label", { class: "field" }, h("span", { class: "field-label" }, review ? "What should change in the review?" : "What should change?"), text),
        handler ? h("label", { class: "field" }, h("span", { class: "field-label" }, "Who handles it"), handler, teamNote) : null,
        h("label", { class: "field" }, h("span", { class: "field-label" }, review ? "Final-review rounds (revision and sign-off)" : "Rounds (review rounds or test runs per stage)"), rounds),
      ),
      confirmText: editing ? "Save" : queue ? "Queue request" : "Request changes",
      wide: true,
    });
    text.focus();
    const ok = await pending;
    if (queue) queuedDraft = { key: draftKey, text: text.value };
    else requestDraft = text.value;
    if (!ok) return;
    if (!text.value.trim()) {
      toast("Describe the changes you want first", "error");
      return;
    }
    const body = { request: text.value, ...(handler?.value ? { stage: handler.value } : {}), rounds: Number(rounds.value) || undefined };
    try {
      if (queue) {
        await put(`/api/tasks/${encodeURIComponent(task.id)}/queued-request`, editing ? { ...body, version: editing.version, queuedAt: editing.queuedAt } : body);
        queuedDraft = null;
        toast(editing ? "Queued change request updated" : "Queued: the manager sends it when this run ends", "success");
        return;
      }
      await post(`/api/tasks/${encodeURIComponent(task.id)}/change-request`, body);
      requestDraft = "";
      if (review) {
        toast(`Change request ${nextId} sent to the reviewers`, "success");
        selectTab("discussion", false);
      } else {
        toast(handler.value ? `Change request ${nextId} sent to the ${STAGE_LABELS[handler.value]} stage` : `Change request ${nextId} sent to the manager`, "success");
        selectTab("conversation", false);
      }
    } catch (error) {
      // The task started or stopped running meanwhile, or the queued request was sent: keep the text for the next try.
      if (queue && (editing ? task.queuedRequest?.queuedAt !== editing.queuedAt : !RUNNING.includes(task.status))) {
        if (RUNNING.includes(task.status)) queuedDraft = { key: "new", text: text.value };
        else requestDraft = text.value;
      } else if (!queue && RUNNING.includes(task.status)) {
        queuedDraft = { key: "new", text: text.value };
      }
      toast(error.message, "error");
    }
  }

  /** Sends the queued change request to the manager now (the task is not running). */
  async function sendQueued() {
    if (!task?.queuedRequest) return;
    try {
      const updated = await post(`/api/tasks/${encodeURIComponent(task.id)}/queued-request/send`);
      const sent = updated?.changeRequests?.at(-1);
      queuedDraft = null;
      toast(sent ? `Sent as change request ${sent.id}` : "Sent to the manager", "success");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function discardQueued() {
    const queued = task?.queuedRequest;
    if (!queued) return;
    const ok = await confirmDialog({
      title: "Discard the queued change request?",
      body: h("div", { class: "stack" }, h("p", { class: "muted small" }, "The manager will not send it."), h("blockquote", { class: "queued-quote" }, excerpt(queued.text, 600))),
      confirmText: "Discard",
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/tasks/${encodeURIComponent(task.id)}/queued-request`, { queuedAt: queued.queuedAt });
      queuedDraft = null;
      toast("Queued change request discarded", "success");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function pushTaskBranch(rewind = false) {
    if (pushBusy) return;
    pushBusy = true;
    renderDelivery();
    try {
      const updated = await post(`/api/tasks/${encodeURIComponent(task.id)}/push`, rewind ? { rewind: true } : undefined);
      const push = updated?.push;
      if (push?.status === "pushed") toast(rewind ? `Rewound ${push.remote}/${push.branch} to the approved work` : `Pushed ${push.branch} to ${push.remote}`, "success");
      else if (push?.status === "failed") toast(`Push failed: ${push.reason ?? "unknown error"}`, "error");
      else if (push?.reason) toast(push.reason);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      pushBusy = false;
      // Where the remote branch stands now (a push may also have found it holding later work).
      remoteInfoKey = null;
      renderDelivery();
    }
  }

  /** Moves the remote branch back from later, unapproved work of this task to the approved work, once the user confirms. */
  async function rewindToApprovedWork(ahead, remoteBranch, hasPullRequest) {
    const approved = remoteInfo?.deliverable?.approved;
    const ok = await confirmDialog({
      title: "Rewind the remote branch to the approved work?",
      body: h(
        "div",
        { class: "stack" },
        h(
          "p",
          {},
          h("span", { class: "mono" }, remoteBranch),
          ` holds later work of this task that was not approved (up to ${shortSha(ahead.head)}). Rewinding force-pushes the branch back to the approved work`,
          approved ? ` (${shortSha(approved.sha)})` : "",
          " - only while it still holds that later work - so a push or pull request delivers only the approved work.",
        ),
        h("p", {}, "The later work stays on the local task branch; the task's next completed run pushes it again."),
        hasPullRequest ? h("p", {}, "The open pull request from this branch then shows only the approved work.") : null,
      ),
      confirmText: "Rewind",
      danger: true,
    });
    if (ok) await pushTaskBranch(true);
  }

  async function createPullRequest() {
    if (prBusy) return;
    // The host's create page opens in a tab that must be opened during the click, or popup blockers stop it.
    const popup = remoteInfo?.direct ? null : window.open("about:blank", "_blank");
    if (popup) {
      popup.opener = null;
      try {
        popup.document.title = "Opening pull request…";
        popup.document.body.textContent = "Pushing the branch and opening the pull request page…";
      } catch {
        // Cosmetic only.
      }
    }
    const navigate = (url) => {
      if (popup && !popup.closed) popup.location.href = url;
      else window.open(url, "_blank", "noopener,noreferrer");
    };
    prBusy = true;
    renderDelivery();
    try {
      const outcome = await post(`/api/tasks/${encodeURIComponent(task.id)}/pull-request`);
      if (outcome.pullRequest) {
        if (popup) navigate(outcome.pullRequest.url);
        task.pullRequest = outcome.pullRequest;
        toast(outcome.message, "success");
      } else if (outcome.createUrl) {
        createPageUrl = outcome.createUrl;
        navigate(outcome.createUrl);
        toast(outcome.message);
      } else {
        popup?.close();
      }
    } catch (error) {
      popup?.close();
      toast(error.message, "error");
    } finally {
      prBusy = false;
      renderDelivery();
    }
  }

  // ---- Retrospective -----------------------------------------------------------------------

  /** The task's retrospective: proposals for the agents' environment, grouped by what they change, for the user to triage. */
  function renderRetro(force) {
    const retro = task.retro;
    const listed = (retro?.candidates ?? []).filter((candidate) => candidate.todoId && onTodoList(candidate.todoId)).map((candidate) => candidate.id);
    const signature = JSON.stringify([task.status, retro ?? null, retroBusy, canLookBack(task), listed]);
    if (!force && signatures.retro === signature) return;
    signatures.retro = signature;
    if (!retro) {
      setContent(
        tabBody,
        h(
          "section",
          { class: "card retro-intro" },
          h("h2", { class: "section-title" }, "Retrospective"),
          h(
            "p",
            {},
            "Look back on how the agents worked on this task. A retrospective agent proposes changes to their environment - the repository's instructions, profiles and skills, its CI checks, and Agent Hub's own skills and prompts - so that the next task runs with less friction. It changes nothing: you decide what to apply.",
          ),
          retroHowItWorks(),
          h(
            "div",
            { class: "row" },
            h("button", { class: "btn btn-primary", disabled: retroBusy || !canLookBack(task), onclick: startRetro }, "🔍 Start a retrospective"),
            canLookBack(task) ? null : h("span", { class: "muted small" }, ACTIVE.includes(task.status) ? "Available once the task has finished." : "The task never ran."),
          ),
        ),
      );
      return;
    }
    const [label, cls] = labelOf(RETRO_STATUS, retro.status) ?? [retro.status, "neutral"];
    const running = retro.status === "running";
    const tokens = (retro.usage?.inputTokens ?? 0) + (retro.usage?.outputTokens ?? 0);
    const decided = retro.candidates.filter((candidate) => candidate.decision).length;
    const header = h(
      "section",
      { class: "card retro-card" },
      h(
        "div",
        { class: "retro-head" },
        h("span", { class: "retro-badge", "aria-hidden": "true" }, "🔍"),
        h("strong", {}, "Retrospective"),
        chip(label, cls),
        h("span", { class: "spacer" }),
        running
          ? h("button", { class: "btn btn-sm btn-danger-outline", disabled: retroBusy, onclick: stopRetro }, "Stop")
          : [
              retro.status === "done" ? h("button", { class: "btn btn-sm", disabled: retroBusy, onclick: copyRetro }, "Copy as Markdown") : null,
              retro.status === "done"
                ? RETRO_LEVELS.filter(({ targets }) => retro.candidates.some((candidate) => targets.includes(candidate.target))).map(({ level, label }) =>
                    h(
                      "button",
                      {
                        class: "btn btn-sm",
                        disabled: retroBusy,
                        title: `Download ${level === "hub" ? "Agent Hub's" : `${task.repoName}'s`} proposals as a .zip that an agent can apply`,
                        onclick: () => downloadRetro(level),
                      },
                      `⬇ ${label} .zip`,
                    ),
                  )
                : null,
              h(
                "button",
                {
                  class: "btn btn-sm",
                  disabled: retroBusy || !canLookBack(task),
                  title: canLookBack(task) ? "Run a new retrospective; it replaces this one" : "Available once the task has finished",
                  onclick: startRetro,
                },
                "Run again",
              ),
            ],
      ),
      h(
        "div",
        { class: "muted small" },
        `${retro.model} · started ${relTime(retro.startedAt)}${retro.finishedAt ? ` · took ${duration(retro.startedAt, retro.finishedAt)}` : ""} · read ${task.repoName} at `,
        h("span", { class: "mono" }, shortSha(retro.sha)),
        ` · ${retro.toolCalls} tool call${retro.toolCalls === 1 ? "" : "s"} · ${compactNumber(tokens)} tokens`,
      ),
      running ? spinner(retro.activity || "Working…") : null,
      retro.status === "failed" ? h("div", { class: "callout callout-danger retro-error" }, retro.error || "The retrospective failed.") : null,
      retro.status === "cancelled" ? h("div", { class: "callout retro-error" }, "The retrospective was stopped before it finished.") : null,
      retro.summary ? h("div", { class: "retro-summary" }, renderMarkdown(retro.summary)) : null,
      retro.metrics ? retroMetrics(retro.metrics) : null,
      retro.gaps?.length
        ? h(
            "details",
            { class: "sub-block" },
            h("summary", { class: "label" }, `Evidence the hub withheld or could not find (${retro.gaps.length})`),
            h("ul", { class: "small" }, retro.gaps.map((gap) => h("li", {}, gap))),
          )
        : null,
      retro.standards
        ? h(
            "details",
            { class: "sub-block retro-standards" },
            h("summary", { class: "label" }, `Coding standards: ${standardsSourceLabel(retro.standards)}`),
            h("p", { class: "muted small" }, "Where the code reviewer loads its coding standards from. A coding-standards rule the agent proposes goes in one of these, or it is refused."),
            standardsView(retro.standards),
          )
        : null,
      Array.isArray(retro.history) && retro.history.length
        ? h(
            "p",
            { class: "muted small retro-history" },
            `Also read the review comments of ${retro.history.length} other task${retro.history.length === 1 ? "" : "s"} of ${task.repoName}, for what recurs: `,
            retro.history.map((id, index) => [index ? ", " : "", taskLink(id)]),
          )
        : null,
      retro.status === "done"
        ? h(
            "p",
            { class: "muted small retro-hint" },
            retro.candidates.length
              ? `${retro.candidates.length} proposal${retro.candidates.length === 1 ? "" : "s"}, most severe first${decided ? ` · ${decided} decided` : ""}. Accept, defer or reject each; make a to-do of the ones to carry out, or download them as a .zip for an agent to apply.`
              : "No proposals: the agent found nothing in this run worth changing.",
          )
        : null,
    );
    const groups = RETRO_TARGETS.map(([target, title, about]) => {
      const candidates = retro.candidates.filter((candidate) => candidate.target === target);
      return candidates.length
        ? h(
            "section",
            { class: "retro-group" },
            h("h3", { class: "retro-group-title", title: about }, `${title} `, h("span", { class: "count" }, String(candidates.length))),
            candidates.map(retroCandidate),
          )
        : null;
    });
    setContent(tabBody, header, groups);
  }

  function retroHowItWorks() {
    return h(
      "ul",
      { class: "small muted retro-how" },
      h(
        "li",
        {},
        "The hub first takes the run's numbers and short excerpts from the task's record and timeline, and removes secrets, identifiers and personal data. The agent sees only that - never the raw logs or session files.",
      ),
      h("li", {}, "It reads a copy of the repository's files at the commit the task started from, and the hub's skills and prompts - it runs no commands, has no web access and reads nothing else on this machine."),
      h(
        "li",
        {},
        "It looks for coding-standards improvements: review comments that repeat - in this run or in the repository's other tasks - and those you dropped, edited or added. It proposes rules where the code reviewer loads its standards (found by the hub, or set on the Repositories page), or checks for mechanical ones.",
      ),
      h("li", {}, "The repository needs nothing for it: no retro skill or setup of its own. Changes it should make come back as proposals for you to decide on."),
    );
  }

  function retroMetrics(metrics) {
    const facts = [
      ["Rounds", metrics.rounds],
      ["Reviews asking for changes", metrics.changesRequested],
      ["Review comments", metrics.reviewComments],
      ["Test runs", metrics.testRuns],
      ["Unit-test fix loops", metrics.unitTestFixes],
      ["Tool calls", metrics.failedToolCalls ? `${metrics.toolCalls} (${metrics.failedToolCalls} failed)` : metrics.toolCalls],
      ["Recoveries", metrics.recoveries],
      ["Warnings · errors", `${metrics.warnings} · ${metrics.errors}`],
      ["Tokens", compactNumber(metrics.tokens)],
      ["Redacted from excerpts", metrics.redactions],
    ];
    return h(
      "div",
      { class: "retro-metrics", "aria-label": "The run in numbers" },
      facts.map(([name, value]) => h("div", { class: "retro-metric" }, h("div", { class: "retro-metric-value" }, String(value)), h("div", { class: "muted small" }, name))),
    );
  }

  function retroCandidate(candidate) {
    const decision = (value, text) =>
      h(
        "button",
        {
          class: `seg-item ${candidate.decision === value ? "active" : ""}`,
          disabled: retroBusy,
          "aria-pressed": String(candidate.decision === value),
          title: candidate.decision === value ? "Click again to undo" : undefined,
          onclick: () => decideRetro(candidate, candidate.decision === value ? null : value),
        },
        text,
      );
    const net = candidate.netLines;
    return h(
      "article",
      { class: `comment retro-candidate retro-${candidate.severity}${candidate.decision ? ` is-${candidate.decision}` : ""}` },
      h(
        "div",
        { class: "comment-head" },
        h("span", { class: "mono comment-id" }, candidate.id),
        chip(candidate.severity, labelOf(RETRO_SEVERITY, candidate.severity) ?? "neutral"),
        chip(labelOf(RETRO_CATEGORIES, candidate.category) ?? candidate.category, "outline"),
        chip(candidate.fixType, "outline"),
        h("strong", { class: "retro-title" }, candidate.title),
      ),
      h(
        "div",
        { class: "small retro-artifact" },
        h("span", { class: "muted" }, "Change "),
        h("span", { class: "mono break" }, candidate.artifact),
        net !== undefined && net !== null ? h("span", { class: "muted" }, ` · net ${net > 0 ? "+" : ""}${net} line${Math.abs(net) === 1 ? "" : "s"}`) : null,
        " ",
        copyButton(candidate.artifact),
      ),
      renderMarkdown(candidate.proposal),
      h("div", { class: "small" }, h("span", { class: "muted" }, "Expected effect: "), candidate.expectedEffect),
      candidate.dedupe ? h("div", { class: "small muted" }, `Related: ${candidate.dedupe}`) : null,
      h(
        "details",
        { class: "sub-block" },
        h("summary", { class: "label" }, `Evidence (${candidate.evidence.length})`),
        h(
          "ul",
          { class: "small retro-evidence" },
          candidate.evidence.map((ref) =>
            h(
              "li",
              {},
              ref.role ? roleTag(ref.role) : null,
              ref.task ? [" ", taskLink(ref.task)] : null,
              ref.seq ? h("span", { class: "mono muted" }, ` event #${ref.seq}`) : null,
              ` ${ref.note}`,
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "row wrap comment-actions" },
        h("div", { class: "seg seg-sm", role: "group", "aria-label": `Decide on ${candidate.id}` }, RETRO_DECISIONS.map(([value, text]) => decision(value, text))),
        h("span", { class: "spacer" }),
        candidate.todoId && onTodoList(candidate.todoId)
          ? h("a", { class: "small", href: "#/todos", title: "The to-do made of this proposal" }, `On the to-do list as ${candidate.todoId} ↗`)
          : h(
              "button",
              {
                class: "btn btn-sm",
                disabled: retroBusy,
                title:
                  candidate.target === "hub"
                    ? "Note it on the to-do list (for no repository yet: choose Agent Hub's repository when you send it)"
                    : `Note it on the to-do list for ${task.repoName}; this accepts the proposal`,
                onclick: () => retroTodo(candidate),
              },
              "＋ Add to to-do list",
            ),
      ),
    );
  }

  /** The title's Retrospective button: shows the retrospective, or offers to start one. */
  function openRetro() {
    if (task.retro) selectTab("retro");
    else startRetro();
  }

  async function startRetro() {
    if (!task || !canLookBack(task) || retroBusy) return;
    const fallback = state.settings?.managerModel || task.managerModel || task.authorModel;
    const select = h("select", { class: "input", "aria-label": "Model" }, h("option", { value: fallback }, fallback));
    loadModels()
      .then((models) => {
        const chosen = select.value;
        setContent(select, modelOptions(models, chosen));
        if (!models.some((model) => model.id === chosen)) select.prepend(h("option", { value: chosen, selected: true }, chosen));
      })
      .catch(() => undefined);
    const previous = task.retro;
    const decided = previous?.candidates?.filter((candidate) => candidate.decision).length ?? 0;
    const ok = await confirmDialog({
      title: `Retrospective · ${task.id}`,
      body: h(
        "div",
        { class: "stack" },
        h(
          "p",
          {},
          "An agent looks back on this task and proposes changes to the agents' environment: the repository's instructions, profiles and skills, its CI checks, and Agent Hub's own skills and prompts. It changes nothing; you decide what to apply.",
        ),
        retroHowItWorks(),
        previous
          ? h("div", { class: "callout callout-warning small" }, `This replaces the current retrospective${decided ? ` and your decisions on ${decided} of its proposals` : ""}. To-dos made from it stay on the list.`)
          : null,
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Model"), select, h("small", { class: "muted" }, "A strong reasoning model gives better proposals. A run takes a few minutes.")),
      ),
      confirmText: "Start retrospective",
    });
    if (!ok) return;
    await retroRequest(() => post(`/api/tasks/${encodeURIComponent(task.id)}/retro`, { model: select.value || undefined }));
    if (task.retro) selectTab("retro", false);
  }

  const retroUrl = (suffix = "") => `/api/tasks/${encodeURIComponent(task.id)}/retro${suffix}`;

  /** Sends a retrospective request; the task it returns (or `pick` finds in the response) is shown right away. */
  async function retroRequest(send, pick = (result) => result) {
    retroBusy = true;
    if (activeTab === "retro") renderRetro(true);
    try {
      const updated = pick(await send());
      if (updated?.id === task.id) {
        task = updated;
        renderAll();
      }
    } catch (error) {
      toast(error.message, "error");
    } finally {
      retroBusy = false;
      if (activeTab === "retro") renderRetro(true);
    }
  }

  function decideRetro(candidate, decision) {
    return retroRequest(() => patch(retroUrl(`/candidates/${encodeURIComponent(candidate.id)}`), { decision }));
  }

  function stopRetro() {
    return retroRequest(() => post(retroUrl("/cancel"), {}));
  }

  function retroTodo(candidate) {
    return retroRequest(
      () => post(retroUrl(`/candidates/${encodeURIComponent(candidate.id)}/todo`), {}),
      (result) => {
        toast(`Added ${result.todo.id} to the to-do list`, "success");
        return result.task;
      },
    );
  }

  async function copyRetro() {
    try {
      const { markdown } = await get(retroUrl("/markdown"));
      await copyText(markdown);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  /** Downloads the proposals of a level the user picks (not the deferred or rejected ones, to begin with) as a .zip. */
  async function downloadRetro(level) {
    const { targets, title, about } = RETRO_LEVELS.find((entry) => entry.level === level);
    const candidates = (task.retro?.candidates ?? []).filter((candidate) => targets.includes(candidate.target));
    if (!candidates.length) return;
    const picks = candidates.map((candidate) => ({
      candidate,
      box: h("input", { type: "checkbox", checked: candidate.decision !== "deferred" && candidate.decision !== "rejected" }),
    }));
    const ok = await confirmDialog({
      title,
      wide: true,
      body: h(
        "div",
        { class: "stack" },
        h(
          "p",
          {},
          about(task),
          " The .zip holds the agent's instructions with the proposals in full (APPLY.md), a README on how to have an agent apply them, and the proposals as JSON.",
        ),
        h(
          "div",
          { class: "retro-pick", role: "group", "aria-label": "Proposals to download" },
          picks.map(({ candidate, box }) =>
            h(
              "label",
              { class: "retro-pick-item" },
              box,
              h("span", { class: "mono" }, candidate.id),
              chip(candidate.severity, labelOf(RETRO_SEVERITY, candidate.severity) ?? "neutral"),
              h("span", { class: "retro-pick-title" }, candidate.title),
              h("span", { class: "muted small" }, candidate.decision ?? "undecided"),
            ),
          ),
        ),
        h("p", { class: "muted small" }, "Deferred and rejected proposals start unchecked."),
      ),
      confirmText: "Download .zip",
    });
    if (!ok) return;
    const ids = picks.filter(({ box }) => box.checked).map(({ candidate }) => candidate.id);
    if (!ids.length) {
      toast("Pick at least one proposal to download", "error");
      return;
    }
    try {
      const name = await download(retroUrl(`/zip?level=${level}&proposals=${encodeURIComponent(ids.join(","))}`));
      toast(`Downloaded ${name}`, "success");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function cancelTask() {
    const ok = await confirmDialog({ title: `Cancel ${task.id}?`, body: h("p", {}, "Running agents are stopped. Work committed so far stays on the branch."), confirmText: "Cancel task", danger: true });
    if (!ok) return;
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/cancel`);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function retryTask(continuing) {
    const rounds = h("input", { class: "input", type: "number", min: "1", max: "10", value: String(continuing ? 2 : task.maxRounds) });
    const ok = await confirmDialog({
      title: continuing ? "Continue the review loop" : `Retry ${task.id}`,
      body: h(
        "div",
        { class: "stack" },
        h("p", {}, continuing ? "The author addresses the open comments and the reviewer re-reviews, in fresh agent sessions." : "The task resumes from its last completed step in the existing worktree."),
        task.queuedRequest
          ? h("p", { class: "muted small" }, "Your queued change request waits until this run ends; then the manager sends it. To have this run take it on, use Send now on it instead.")
          : null,
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Review rounds for this attempt"), rounds),
      ),
      confirmText: continuing ? "Continue" : "Retry",
    });
    if (!ok) return;
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/retry`, { extraRounds: Number(rounds.value) || 1 });
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function deleteTask() {
    const deleteBranch = h("input", { type: "checkbox" });
    const ok = await confirmDialog({
      title: `Delete ${task.id}?`,
      body: h(
        "div",
        { class: "stack" },
        h("p", {}, "Removes the task, its history and its worktree."),
        task.branch ? h("label", { class: "row small" }, deleteBranch, `Also delete branch ${task.branch} (unmerged work is lost)`) : null,
      ),
      confirmText: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await del(`/api/tasks/${encodeURIComponent(task.id)}`, { deleteBranch: deleteBranch.checked });
      toast(`Deleted ${task.id}`, "success");
      location.hash = "#/tasks";
    } catch (error) {
      toast(error.message, "error");
    }
  }

  return () => {
    disposed = true;
    unsubscribe();
    clearInterval(ticker);
    clearInterval(heroTicker);
    clearTimeout(reconnectTimer);
    cancelAnimationFrame(frame);
    window.removeEventListener("message", onFrameMessage);
    window.removeEventListener("scroll", onWindowScroll);
    stream?.close();
  };
}
