import { stageState } from "./agents/prompts.ts";
import { docForPrompt, formatOfPath } from "./docs.ts";
import { diffBetween, diffStatBetween } from "./git.ts";
import { retroMarkdown } from "./retro/report.ts";
import type { Store } from "./store.ts";
import {
  authorRoleFor,
  isCodeReview,
  isDocStage,
  reviewerRoleFor,
  ROLE_LABELS,
  stageKindsOf,
  type AgentInfo,
  type AuthorSubmission,
  type ChangeRequest,
  type CodeReview,
  type CommEntry,
  type CommParty,
  type CuratedComment,
  type ReviewComment,
  type ReviewerComment,
  type ReviewPhase,
  type ReviewRound,
  type ReviewSubmission,
  type Stage,
  type StageKind,
  type Task,
  type TaskEvent,
  type TaskKind,
  type TaskStatus,
  type TestRunInfo,
  type UnitTestCheck,
} from "./types.ts";
import { truncate } from "./util.ts";

/** A file of a task's material: its path in the material's folder ("/"-separated), what it holds, and its text. */
export interface MaterialFile {
  path: string;
  about: string;
  content: string;
}

/**
 * One of the hub's tasks as the context of a chat: an overview the agent gets with the user's message, and files it
 * reads when it needs the details. It is what the hub keeps of the task, with the task's changes from git.
 */
export interface TaskMaterial {
  taskId: string;
  title: string;
  repoId: string;
  /** Where the task's work is in its repository: the base commit and the branch (or commit) that holds it. */
  code?: { base: string; head: string };
  /** Markdown, bounded in size. */
  overview: string;
  files: MaterialFile[];
}

const MAX_OVERVIEW = 12_000;
const MAX_OVERVIEW_REQUEST = 4000;
const MAX_DIFF_BYTES = 1_000_000;
const MAX_HISTORY = 400_000;
const MAX_EVENT_TEXT = 2000;
const MAX_MANAGER_MESSAGES = 300;

const KIND_NAMES: Record<TaskKind, string> = {
  auto: "Auto (the manager plans the stages)",
  coding: "Coding",
  design: "Design",
  document: "Document",
  testing: "Execute & verify",
  "design-coding": "Design → Coding",
  review: "Code review",
};
const STAGE_NAMES: Record<StageKind, string> = { design: "Design", coding: "Coding", testing: "Execute & verify", document: "Document" };
const PHASE_NAMES: Record<ReviewPhase, string> = {
  findings: "independent reviews",
  positions: "positions on each other's comments",
  final: "the final review",
  signoff: "the sign-off",
};
/** Where the task stood when the user made a change request. */
const REQUESTED_WHEN: Record<TaskStatus, string> = {
  queued: "had not started yet",
  running: "was running",
  "needs-input": "was waiting for an answer",
  completed: "had finished",
  failed: "had failed",
  cancelled: "had been cancelled",
  interrupted: "had been interrupted",
};

/** Changes whenever the task or its timeline does: the material is built again only then. */
export function materialVersion(task: Task): string {
  return `${task.id}|${task.updatedAt}|${task.lastSeq}`;
}

/** The material of a task, from the store (its record, timeline, document snapshots, manager messages) and git. */
export async function buildTaskMaterial(store: Store, task: Task): Promise<TaskMaterial> {
  const code = codeOf(task);
  const [documents, events, changes] = await Promise.all([
    taskDocuments(store, task),
    store.readEvents(task.id, { limit: Number.MAX_SAFE_INTEGER }),
    code ? taskChanges(store, task, code) : Promise.resolve(null),
  ]);
  const files: MaterialFile[] = [
    {
      path: "task.md",
      about: "the request in full, the change requests, the manager's plan, every round of every stage (what the authors did, the reviews and their comments, the test runs), the outcome and the agents",
      content: taskDocument(task, changes?.stat),
    },
  ];
  if (task.review) {
    files.push({
      path: "review.md",
      about: "the code review: the change reviewed, the final review and its comments as the user curated them, both reviewers' comments, their discussion and what was published",
      content: reviewDocument(task, task.review),
    });
  }
  if (task.retro?.status === "done") {
    files.push({
      path: "retro.md",
      about: "the task's retrospective: how the run went, the proposals for the agents' environment (repository, CI, Agent Hub) with their evidence, and the user's triage",
      content: retroMarkdown(task, task.retro),
    });
  }
  for (const document of documents) {
    files.push({ path: document.file, about: `\`${document.path}\` as the ${STAGE_NAMES[document.stage]} stage last wrote it (round ${document.round})`, content: document.content });
  }
  if (code && changes) {
    files.push({ path: "changes.diff", about: `the task's code changes: git diff ${short(code.base)}..${code.head}${changes.truncated ? " (cut off at 1 MB)" : ""}`, content: changes.text });
  }
  files.push({
    path: "history.md",
    about: "the task's timeline (status changes, the agents' messages, submissions and reviews; no tool calls) and the manager's messages to its agents",
    content: historyDocument(task, events, store.recentComm({ taskId: task.id, limit: MAX_MANAGER_MESSAGES })),
  });
  return { taskId: task.id, title: task.title, repoId: task.repoId, ...(code ? { code } : {}), overview: overview(task, documents), files };
}

function codeOf(task: Task): TaskMaterial["code"] {
  const head = task.branch ?? task.review?.target.headSha;
  return task.baseSha && head ? { base: task.baseSha, head } : undefined;
}

async function taskChanges(store: Store, task: Task, code: { base: string; head: string }): Promise<{ text: string; truncated: boolean; stat: string } | null> {
  const repo = store.getRepo(task.repoId);
  if (!repo) return null;
  try {
    const [diff, stat] = await Promise.all([diffBetween(repo.path, code.base, code.head, MAX_DIFF_BYTES), diffStatBetween(repo.path, code.base, code.head)]);
    return diff.text.trim() ? { ...diff, stat } : null;
  } catch {
    // The repository moved, or the branch is gone: the material has no changes.
    return null;
  }
}

// ---- Documents ---------------------------------------------------------------------------------

interface TaskDocument {
  /** Repository-relative path. */
  path: string;
  /** Its file in the material. */
  file: string;
  stage: StageKind;
  round: number;
  content: string;
}

/** The latest version of every document the task's design and document stages wrote. */
async function taskDocuments(store: Store, task: Task): Promise<TaskDocument[]> {
  const documents: TaskDocument[] = [];
  const files = new Set<string>();
  for (const stage of task.stages) {
    if (!isDocStage(stage.kind)) continue;
    const paths = new Set([
      ...(stage.docPath ? [stage.docPath] : []),
      ...(stage.extraDocs ?? []),
      ...stage.rounds.flatMap((round) => (round.author?.documents ?? []).map((document) => document.path)),
    ]);
    for (const docPath of paths) {
      const round = [...stage.rounds].reverse().find((candidate) => snapshotOf(stage, candidate.author, docPath));
      const content = round ? await store.readArtifact(task.id, snapshotOf(stage, round.author, docPath)!) : null;
      if (!round || content === null) continue;
      const format = docPath === stage.docPath ? (stage.docFormat ?? formatOfPath(docPath)) : formatOfPath(docPath);
      const file = uniqueFile(`documents/${safePath(docPath)}`, files);
      documents.push({ path: docPath, file, stage: stage.kind, round: round.n, content: docForPrompt(content, format) });
    }
  }
  return documents;
}

function snapshotOf(stage: Stage, author: AuthorSubmission | undefined, docPath: string): string | undefined {
  return author?.documents?.find((document) => document.path === docPath)?.snapshot ?? (docPath === stage.docPath ? author?.docSnapshot : undefined);
}

/** A repository-relative path as a path in the material's folder: no drive or "..", no names Windows refuses. */
function safePath(file: string): string {
  const parts = file
    .split(/[\\/]+/)
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => part.replace(/[<>:"|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "_"))
    .map((part) => (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part) ? `_${part}` : part));
  return parts.join("/") || "document";
}

function uniqueFile(file: string, taken: Set<string>): string {
  let candidate = file;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = file.replace(/(\.[^./]*)?$/, (extension) => `-${n}${extension}`);
  taken.add(candidate.toLowerCase());
  return candidate;
}

// ---- Overview ----------------------------------------------------------------------------------

/** What the agent gets with the message: the task at a glance, pointing to the files for details. */
function overview(task: Task, documents: readonly TaskDocument[]): string {
  const lines = [`# Task ${task.id}: ${task.title}`, "", ...facts(task)];
  lines.push("", "## Request", "", clip(task.description.trim() || "(no description)", MAX_OVERVIEW_REQUEST, "the full request is in task.md"));
  const requests = task.changeRequests ?? [];
  if (requests.length) {
    lines.push("", "## Change requests the user made afterwards", "", "In order; a later one wins where they differ.");
    if (requests.length > 8) lines.push(`(${requests.length - 8} earlier request(s) are in task.md.)`);
    for (const request of requests.slice(-8)) {
      const handled = handledBy(request);
      lines.push(`- [${request.id}] ${clip(oneLine(request.text), 500, "in full in task.md")}${handled ? ` (${handled.replace(/\.$/, "")})` : ""}`);
    }
  }
  if (task.queuedRequest) lines.push("", "## Change request waiting to be sent", "", clip(task.queuedRequest.text.trim(), 800, "in full in task.md"));
  if (task.plan && !task.plan.review) {
    lines.push("", "## Manager's plan", "", `${task.plan.stages.map((stage) => STAGE_NAMES[stage]).join(" → ") || "No stages"}: ${clip(oneLine(task.plan.rationale), 600, "task.md has more")}`);
  }
  if (task.stages.length) lines.push("", "## Stages", "", ...task.stages.map((stage) => stageState(task, stage)));
  if (task.review) lines.push("", "## Code review", "", ...reviewOverview(task.review));
  if (task.result) {
    const summary = task.result.summary.trim();
    lines.push("", "## Outcome", "", ...(summary ? [clip(summary, 2000, "task.md has more"), ""] : []), ...outcomeLines(task));
  }
  if (task.error && task.status === "failed") lines.push("", "## Error", "", clip(task.error.trim(), 1500, "task.md has more"));
  if (documents.length) {
    lines.push("", "## Documents", "", ...documents.map((document) => `- \`${document.path}\` (${STAGE_NAMES[document.stage]} stage, round ${document.round}): ${document.file}`));
  }
  return truncate(lines.join("\n"), MAX_OVERVIEW);
}

function facts(task: Task): string[] {
  const lines = [
    `- Type: ${KIND_NAMES[task.kind]}; status: ${statusText(task)}`,
    `- Repository: ${task.repoName}; base \`${task.baseRef}\`${task.baseSha ? ` (${short(task.baseSha)})` : ""}${task.branch ? `; task branch \`${task.branch}\`` : ""}`,
  ];
  if (task.pullRequest) lines.push(`- Pull request: ${task.pullRequest.url}${task.pullRequest.draft ? " (draft)" : ""}`);
  else if (task.push?.status === "pushed") lines.push(`- Pushed to ${task.push.remote ?? "the remote"} as \`${task.push.branch}\`${task.push.webUrl ? ` (${task.push.webUrl})` : ""}`);
  lines.push(`- Created ${when(task.createdAt)}${task.finishedAt ? `; finished ${when(task.finishedAt)}` : ""}${task.attempt > 1 ? `; attempt ${task.attempt}` : ""}`);
  if (task.pendingInput) {
    const input = task.pendingInput;
    lines.push(`- Waiting for the user: the ${ROLE_LABELS[input.role]} asks: ${clip(oneLine(input.question), 600, "")}${input.choices.length ? ` (choices: ${input.choices.join(" / ")})` : ""}`);
  }
  return lines;
}

function statusText(task: Task): string {
  switch (task.status) {
    case "queued":
      return "queued, not started yet";
    case "running":
      return `running (${task.currentStage ? `${STAGE_NAMES[task.currentStage]} stage, ${task.currentRound ? `round ${task.currentRound}, ` : ""}` : ""}${task.phase})`;
    case "needs-input":
      return "waiting for the user to answer an agent's question";
    case "completed":
      return `completed: ${outcomeText(task)}`;
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled by the user";
    case "interrupted":
      return "interrupted: the hub stopped while it ran";
  }
}

function outcomeText(task: Task): string {
  if (isCodeReview(task)) {
    if (task.review?.publications?.some((publication) => publication.main)) return "the review was published on the pull request";
    return task.review?.final ? "the final review is ready for the user to publish" : "no final review";
  }
  const result = task.result;
  if (!result) return "no result recorded";
  if (result.notRun?.length) return `the coding stage is not approved (${result.openComments} open comment(s)), so the tests did not run`;
  if (result.testsUnverified) {
    return `the tests could not verify the change (${result.testsUnverified === "blocked" ? "they were blocked" : "they failed only because of the environment"}); the user validates it`;
  }
  const testsLast = (result.outcomeStage ?? stageKindsOf(task).at(-1)) === "testing";
  if (result.approved) return testsLast ? "approved: all tests pass" : "approved by the reviewer";
  return `not approved: ${result.openComments} open ${testsLast ? "test failure" : "review comment"}(s)`;
}

function outcomeLines(task: Task): string[] {
  const result = task.result;
  if (!result) return [];
  const lines = [`- Result: ${outcomeText(task)}`];
  if (result.shortStat) lines.push(`- Changes: ${result.shortStat}${result.commits ? ` in ${result.commits} commit(s)` : ""}${result.headSha ? `; head ${short(result.headSha)}` : ""}`);
  if (result.tests) lines.push(`- Tests: ${result.tests.status}${testCounts(result.tests)}${result.tests.commands.length ? `: ${result.tests.commands.slice(0, 3).map(code).join(", ")}` : ""}`);
  if (result.unitTests) lines.push(`- Unit tests: ${result.unitTests.status}${testCounts(result.unitTests)}${result.unitTests.verified ? ", re-run by the hub" : ""}`);
  if (result.notRun?.length) lines.push(`- Stages that did not run: ${result.notRun.map((stage) => STAGE_NAMES[stage]).join(", ")}`);
  if (result.warning) lines.push(`- Check before merging: ${result.warning}`);
  return lines;
}

function reviewOverview(review: CodeReview): string[] {
  const { target } = review;
  const pr = target.pullRequest;
  const lines = [
    `- Reviewed: ${pr ? `pull request #${pr.number}${pr.title ? ` "${pr.title}"` : ""}${pr.url ? ` (${pr.url})` : ""}, ` : ""}\`${target.headRef}\` (${short(target.headSha)}) into \`${target.baseRef}\`${review.shortStat ? `; ${review.shortStat}` : ""}`,
  ];
  if (review.final) {
    const signoff = review.signoff ? (review.signoff.agreed ? "the peer reviewer agreed" : "the peer reviewer objected") : "no sign-off yet";
    const published = review.publications?.some((publication) => publication.main) ? "published" : "not published yet";
    lines.push(`- Final review: ${review.final.verdict === "approve" ? "approve" : "request changes"}; ${signoff}; ${published}`);
  }
  const comments = curatedComments(review);
  if (comments.length) {
    const dropped = comments.filter((comment) => comment.decision === "drop").length;
    lines.push(`- Comments (${comments.length - dropped} kept${dropped ? `, ${dropped} dropped by the user` : ""}):`);
    for (const comment of comments.slice(0, 25)) {
      lines.push(`  - [${comment.id}] (${comment.severity})${location(comment)}${comment.decision === "drop" ? " (dropped)" : ""}: ${clip(oneLine(comment.body), 240, "")}`);
    }
    if (comments.length > 25) lines.push(`  - … ${comments.length - 25} more in review.md`);
  }
  return lines;
}

// ---- task.md -----------------------------------------------------------------------------------

function taskDocument(task: Task, stat: string | undefined): string {
  const lines = [`# Task ${task.id}: ${task.title}`, "", ...facts(task)];
  const models = [
    `author ${task.authorModel}`,
    `reviewer ${task.reviewerModel}`,
    task.resolverModel ? `resolver ${task.resolverModel}` : "",
    task.managerModel ? `manager ${task.managerModel}` : "",
    task.peerReviewerModel ? `peer reviewer ${task.peerReviewerModel}` : "",
  ].filter(Boolean);
  lines.push(`- Models: ${models.join(", ")}`);
  lines.push(
    `- Usage: ${task.usage.inputTokens} input and ${task.usage.outputTokens} output tokens, ${task.usage.premiumRequests} premium request(s), ${task.usage.modelCalls} model call(s)`,
  );
  lines.push("", "## Request", "", task.description.trim() || "(no description)");
  const requests = task.changeRequests ?? [];
  if (requests.length) {
    lines.push("", "## Change requests", "", "The user asked for these after the task ran (or while it waited to start), oldest first; a later one wins where they differ.");
    for (const request of requests) lines.push("", ...changeRequestLines(request));
  }
  if (task.queuedRequest) {
    const queued = task.queuedRequest;
    lines.push(
      "",
      "## Change request waiting to be sent",
      "",
      `Queued ${when(queued.queuedAt)} while the task ran${queued.stage ? `, for the ${STAGE_NAMES[queued.stage]} stage` : ""}; the manager sends it when the run ends.`,
      "",
      queued.text.trim(),
    );
  }
  if (task.plan) lines.push("", ...planLines(task));
  for (const stage of task.stages) lines.push("", ...stageLines(task, stage));
  if (task.result) {
    const summary = task.result.summary.trim();
    lines.push("", "## Outcome", "", ...(summary ? [summary, ""] : []), ...outcomeLines(task));
    const unrelated = [...(task.result.unitTests?.unrelatedFailures ?? []), ...(task.result.tests?.unrelatedFailures ?? [])];
    if (unrelated.length) lines.push(`- Failing tests unrelated to the change (left for their owners): ${unrelated.map((failure) => `${failure.test} (${oneLine(failure.reason)})`).join("; ")}`);
  }
  if (stat) lines.push("", "## Changes", "", "```text", stat, "```");
  if (task.error) lines.push("", "## Error", "", task.error.trim());
  const agents = task.agents ?? [];
  if (agents.length) lines.push("", "## Agents", "", ...agents.map(agentLines).flat());
  return `${lines.join("\n")}\n`;
}

function changeRequestLines(request: ChangeRequest): string[] {
  const lines = [`### ${request.id}, ${when(request.requestedAt)}${request.from ? ` (the task ${REQUESTED_WHEN[request.from]})` : ""}`, "", request.text.trim()];
  const handled = handledBy(request);
  if (handled) lines.push("", `- ${handled}`);
  const plan = request.plan;
  if (plan) {
    const stages = (kinds: readonly StageKind[]) => kinds.map((stage) => STAGE_NAMES[stage]).join(" → ") || "none";
    lines.push(`- The manager's plan for it: ${stages(plan.previous)} became ${stages(plan.stages)}${plan.kind ? `; the task type changed from ${KIND_NAMES[plan.kind.from]} to ${KIND_NAMES[plan.kind.to]}` : ""}. ${oneLine(plan.rationale)}`);
  }
  return lines;
}

/** Who handles a change request, in words; empty while that is not decided. */
function handledBy(request: ChangeRequest): string {
  if (request.pending) return "the manager re-plans the task for it when the task next runs.";
  if (request.review) {
    const revision = request.review;
    return `the reviewers revised the review for it${revision.status ? ` (${revision.status}${revision.note ? `: ${oneLine(revision.note)}` : ""})` : ""}${revision.agreed ? "; the peer reviewer signed off" : ""}.`;
  }
  if (request.routing === "reviewers") return "the reviewers revise the review for it.";
  if (request.stage) return `handled by the ${STAGE_NAMES[request.stage]} stage${request.round ? ` (round ${request.round})` : ""}.`;
  return "";
}

function planLines(task: Task): string[] {
  const plan = task.plan!;
  const lines = ["## Manager's plan", ""];
  if (plan.review) {
    lines.push(`Review ${plan.review.target}${plan.review.base ? ` against \`${plan.review.base}\`` : ""} with two reviewers.${plan.review.instructions ? ` Focus: ${plan.review.instructions.trim()}` : ""}`);
  } else {
    lines.push(`Stages: ${plan.stages.map((stage) => STAGE_NAMES[stage]).join(" → ") || "none"}.`);
  }
  if (plan.rationale.trim()) lines.push("", `Why: ${plan.rationale.trim()}`);
  if (plan.fallback) lines.push("", "(The planner did not submit a plan; the hub derived it from the request.)");
  for (const stage of stageKindsOf(task)) {
    const text = plan.instructions[stage]?.trim();
    if (text) lines.push("", `### Assignment for the ${STAGE_NAMES[stage]} stage`, "", text);
  }
  if (plan.briefing?.trim()) lines.push("", "### Briefing on the repository", "", plan.briefing.trim());
  return lines;
}

function stageLines(task: Task, stage: Stage): string[] {
  const lines = [`## ${STAGE_NAMES[stage.kind]} stage`, "", stageState(task, stage).replace(/^- /, "")];
  for (const round of stage.rounds) {
    lines.push("", `### ${stage.kind === "testing" ? "Run" : "Round"} ${round.n}${round.attempt > 1 ? `, attempt ${round.attempt}` : ""} (${when(round.startedAt)})`);
    if (round.author) lines.push("", ...authorLines(round.author, stage));
    if (round.review) lines.push("", ...reviewLines(round.review, stage));
  }
  return lines;
}

function authorLines(author: AuthorSubmission, stage: Stage): string[] {
  const role = author.role ?? authorRoleFor(stage.kind);
  const lines = [`**${ROLE_LABELS[role]}**${author.fallback ? " (did not submit; the hub summarized its work)" : ""}: ${author.summary.trim() || "(no summary)"}`];
  if (author.validation?.trim()) lines.push(`- Validation: ${oneLine(author.validation)}`);
  if (author.commit) lines.push(`- Commit ${short(author.commit)}${author.shortStat ? ` (${author.shortStat})` : ""}${author.branch ? ` on \`${author.branch}\`` : ""}`);
  if (author.documents?.length) lines.push(`- Documents: ${author.documents.map((document) => code(document.path)).join(", ")}`);
  if (author.unitTests) lines.push(...unitTestLines(author.unitTests));
  if (author.responses.length) {
    lines.push("- Answers to the review comments:", ...author.responses.map((response) => `  - [${response.commentId}] ${response.status}: ${oneLine(response.note)}`));
  }
  return lines;
}

function unitTestLines(check: UnitTestCheck): string[] {
  const lines = [
    `- Unit tests: ${check.status}${testCounts(check)}${check.verified ? "; the hub re-ran them and they passed" : ""}${check.fixAttempts ? `; sent back to be fixed ${check.fixAttempts} time(s)` : ""}`,
  ];
  if (check.commands.length) lines.push(`  - Commands: ${check.commands.map(code).join(", ")}`);
  if (check.reason?.trim()) lines.push(`  - Why: ${oneLine(check.reason)}`);
  if (check.flaky?.length) lines.push(`  - Flaky (passed when re-run): ${check.flaky.map(code).join(", ")}`);
  return lines;
}

function reviewLines(review: ReviewSubmission, stage: Stage): string[] {
  if (review.by === "user") return ["**The user's change request** (a round of its own):", ...commentLines(review.comments, true)];
  const testing = stage.kind === "testing";
  const verdict = testing ? (review.verdict === "approve" ? "the tests pass" : "failures to fix") : review.verdict === "approve" ? "approved" : "changes requested";
  const lines = [`**${ROLE_LABELS[reviewerRoleFor(stage.kind)]}** (${verdict})${review.fallback ? " (did not submit; the hub derived its verdict)" : ""}: ${review.summary.trim() || "(no summary)"}`];
  if (review.reviewedSha) lines.push(`- Checked commit ${short(review.reviewedSha)}`);
  if (review.testRun) lines.push(...testRunLines(review.testRun));
  if (review.comments.length) lines.push(`- ${testing ? "Failures" : "Comments"}:`, ...commentLines(review.comments));
  return lines;
}

function testRunLines(run: TestRunInfo): string[] {
  const lines = [`- Test run: ${run.status}${testCounts(run)}`];
  if (run.commands.length) lines.push(`  - Commands: ${run.commands.map(code).join(", ")}`);
  if (run.unrelatedFailures?.length) {
    lines.push(`  - Failing tests unrelated to the change: ${run.unrelatedFailures.map((failure) => `${failure.test} (${oneLine(failure.reason)})`).join("; ")}`);
  }
  if (run.logExcerpt?.trim()) lines.push("  - Output:", "", "```text", truncate(run.logExcerpt.trim(), 6000), "```");
  return lines;
}

/** Review comments (test failures, or the user's change requests, which have no severity) with where they stand. */
function commentLines(comments: readonly ReviewComment[], userRequests = false): string[] {
  return comments.flatMap((comment) => {
    const head = userRequests
      ? `[${comment.id}]`
      : comment.test
        ? `[${comment.id}] (${comment.category ?? "unknown"}) ${comment.test}${location(comment)}`
        : `[${comment.id}] (${comment.severity})${location(comment)}`;
    return [`  - ${head}: ${indent(comment.body.trim(), "    ")}`, `    - ${comment.status}${comment.response?.trim() ? `: ${indent(comment.response.trim(), "      ")}` : ""}`];
  });
}

function agentLines(agent: AgentInfo): string[] {
  const facts = [
    agent.status,
    `${agent.turns} turn(s)`,
    agent.rounds.length ? `round(s) ${agent.rounds.join(", ")}` : "",
    agent.recoveries ? `recovered ${agent.recoveries} time(s)` : "",
    agent.profiles?.length ? `follows ${agent.profiles.map((profile) => profile.path).join(", ")}` : "",
  ].filter(Boolean);
  const lines = [`- ${ROLE_LABELS[agent.role]} (${agent.model}): ${facts.join("; ")}`];
  if (agent.lastMessage?.trim()) lines.push(`  - Last message: ${indent(truncate(agent.lastMessage.trim(), 1500), "    ")}`);
  return lines;
}

// ---- review.md ---------------------------------------------------------------------------------

function reviewDocument(task: Task, review: CodeReview): string {
  const { target } = review;
  const pr = target.pullRequest;
  const lines = [`# Code review of ${pr ? `pull request #${pr.number}${pr.title ? `: ${pr.title}` : ""}` : code(target.headRef)}`, ""];
  if (pr) lines.push(`- Pull request: ${pr.url ?? `#${pr.number}`}${pr.author ? ` by ${pr.author}` : ""}${pr.draft ? " (draft)" : ""}${pr.state ? `; ${pr.state}` : ""}`);
  lines.push(`- Change: \`${target.headRef}\` (${short(target.headSha)}) into \`${target.baseRef}\`${task.baseSha ? `; reviewed as git diff ${short(task.baseSha)}..${short(target.headSha)}` : ""}`);
  if (review.shortStat || review.commits) lines.push(`- Size: ${[review.shortStat, review.commits ? `${review.commits} commit(s)` : ""].filter(Boolean).join(", ")}`);
  if (review.files?.length) {
    lines.push("", "## Files", "", ...review.files.slice(0, 300).map((file) => `- ${code(file.path)} ${file.additions === null ? "(binary)" : `+${file.additions} -${file.deletions}`}`));
    if (review.files.length > 300) lines.push(`- … ${review.files.length - 300} more`);
  }
  if (pr?.body?.trim()) lines.push("", "## Pull request description", "", truncate(pr.body.trim(), 20_000));
  const final = review.final;
  if (final) {
    lines.push(
      "",
      "## Final review (by the lead reviewer)",
      "",
      `Verdict: ${final.verdict === "approve" ? "approve" : "request changes"}${final.fallback ? " (derived by the hub)" : ""}`,
      "",
      "### What the change does",
      "",
      final.changeSummary.trim(),
      "",
      "### Assessment",
      "",
      final.assessment.trim(),
    );
    if (final.requestResponses?.length) {
      lines.push("", "### Answers to the user's change requests", "", ...final.requestResponses.map((answer) => `- [${answer.requestId}] ${answer.status}: ${oneLine(answer.note)}`));
    }
    if (final.objectionResponses?.length) {
      lines.push("", "### Answers to the peer reviewer's objections", "", ...final.objectionResponses.map((answer) => `- ${oneLine(answer.objection)} -> ${oneLine(answer.response)}`));
    }
  }
  const comments = curatedComments(review);
  if (comments.length) {
    lines.push("", review.curated ? "## Comments, as the user curated them" : "## Comments", "");
    for (const comment of comments) lines.push(...curatedLines(comment));
  }
  if (final?.dropped.length) lines.push("", "## Reviewer comments left out of the final review", "", ...final.dropped.map((drop) => `- [${drop.commentId}] ${oneLine(drop.reason)}`));
  if (review.signoff) {
    lines.push(
      "",
      "## The peer reviewer's sign-off",
      "",
      `${review.signoff.agreed ? "Agreed" : "Objected"}: ${review.signoff.summary.trim()}`,
      ...review.signoff.objections.map((objection) => `- ${objection.commentId ? `[${objection.commentId}] ` : ""}${oneLine(objection.issue)}`),
    );
  }
  if (review.body?.trim()) lines.push("", "## The review's text (posted with the comments)", "", review.body.trim(), ...(review.event ? ["", `Review type: ${review.event}`] : []));
  if (review.publications?.length || review.lastPublish) {
    lines.push("", "## Published", "");
    for (const publication of review.publications ?? []) {
      lines.push(`- ${publication.main ? "The review" : "A follow-up review"}: ${publication.url ?? `#${publication.reviewId}`} (${publication.event}), ${when(publication.at)}${publication.updatedAt ? `, updated ${when(publication.updatedAt)}` : ""}`);
    }
    if (review.lastPublish && !review.lastPublish.ok) lines.push(`- The last attempt failed (${when(review.lastPublish.at)}): ${oneLine(review.lastPublish.message)}`);
  }
  if (review.comments.length) lines.push("", "## Both reviewers' comments, after the discussion", "", ...review.comments.flatMap(reviewerCommentLines));
  if (review.rounds.length) lines.push("", "## The reviewers' discussion", ...review.rounds.flatMap(discussionLines));
  return `${lines.join("\n")}\n`;
}

/** The final review's comments as the user curated them (or as the lead reviewer wrote them, before curation). */
function curatedComments(review: CodeReview): CuratedComment[] {
  return review.curated ?? (review.final?.comments ?? []).map((comment) => ({ ...comment, decision: "keep" as const }));
}

function curatedLines(comment: CuratedComment): string[] {
  const state = [
    comment.decision === "keep" ? "kept" : "dropped by the user",
    comment.addedByUser ? "added by the user" : "",
    comment.original ? "edited by the user" : "",
    comment.published ? `published ${comment.published.inline ? "inline" : "in the review's text"}` : "",
    comment.revision ? `${comment.revision.change} for ${comment.revision.requests.join(", ")}` : "",
  ].filter(Boolean);
  const lines = [`- [${comment.id}] (${comment.severity})${location(comment)}: ${state.join("; ")}${comment.sources.length ? ` (from ${comment.sources.join(", ")})` : ""}`, `  ${indent(comment.body.trim(), "  ")}`];
  if (comment.objection) lines.push(`  - The peer reviewer objected: ${oneLine(comment.objection)}`);
  if (comment.original) lines.push(`  - The reviewers' version (${comment.original.severity}): ${indent(comment.original.body.trim(), "    ")}`);
  return lines;
}

function reviewerCommentLines(comment: ReviewerComment): string[] {
  const changes = [comment.withdrawn ? `withdrawn: ${oneLine(comment.withdrawn.note)}` : "", comment.revised ? `revised: ${oneLine(comment.revised.note)}` : ""].filter(Boolean);
  return [`- [${comment.id}] (${comment.severity})${location(comment)}, round ${comment.round}${changes.length ? `; ${changes.join("; ")}` : ""}`, `  ${indent(comment.body.trim(), "  ")}`];
}

function discussionLines(round: ReviewRound): string[] {
  const lines = ["", `### Round ${round.n}: ${PHASE_NAMES[round.phase]}${round.requests?.length ? ` (for ${round.requests.join(", ")})` : ""}`];
  for (const entry of round.entries) {
    lines.push("", `**${ROLE_LABELS[entry.role]}**${entry.verdict ? ` (${entry.verdict === "approve" ? "approve" : "request changes"})` : ""}: ${entry.summary.trim()}`);
    if (entry.comments?.length) lines.push(`- Raised ${entry.comments.join(", ")}`);
    for (const position of entry.positions ?? []) lines.push(`- On ${position.commentId}: ${position.position}; ${oneLine(position.note)}`);
    for (const update of entry.updates ?? []) lines.push(`- ${update.action === "withdraw" ? "Withdrew" : "Revised"} ${update.commentId}: ${oneLine(update.note)}`);
    if (entry.signoff) {
      lines.push(`- Sign-off: ${entry.signoff.agreed ? "agreed" : "objected"}${entry.signoff.objections.length ? `: ${entry.signoff.objections.map((objection) => oneLine(objection.issue)).join("; ")}` : ""}`);
    }
  }
  return lines;
}

// ---- history.md --------------------------------------------------------------------------------

function historyDocument(task: Task, events: readonly TaskEvent[], comm: readonly CommEntry[]): string {
  const timeline = events.filter((event) => event.type !== "tool.start" && event.type !== "tool.done").map(eventLine);
  const messages = comm.map(commLine);
  // The newest entries matter most: older ones go when the file would grow too long.
  let size = messages.reduce((total, line) => total + line.length + 1, 0);
  let first = timeline.length;
  while (first > 0 && size + timeline[first - 1]!.length + 1 <= MAX_HISTORY) size += timeline[--first]!.length + 1;
  const lines = [`# History of task ${task.id}`, "", "## Timeline", "", "Oldest first (times in UTC); the agents' tool calls are left out.", ""];
  if (first > 0) lines.push(`(${first} earlier entries left out)`);
  lines.push(...timeline.slice(first));
  if (messages.length) lines.push("", "## The manager's messages", "", ...messages);
  return `${lines.join("\n")}\n`;
}

function eventLine(event: TaskEvent): string {
  const where = [event.stage ? STAGE_NAMES[event.stage] : "", event.round ? `round ${event.round}` : ""].filter(Boolean).join(", ");
  return `- ${time(event.ts)} ${event.role ? ROLE_LABELS[event.role] : "Hub"}${where ? ` (${where})` : ""} [${event.type}]: ${indent(truncate(event.text.trim(), MAX_EVENT_TEXT), "  ")}`;
}

function commLine(entry: CommEntry): string {
  const where = [entry.stage ? STAGE_NAMES[entry.stage] : "", entry.round ? `round ${entry.round}` : ""].filter(Boolean).join(", ");
  return `- ${time(entry.ts)} ${party(entry.from)} -> ${party(entry.to)} (${entry.kind}${where ? `, ${where}` : ""}): ${indent(truncate(entry.text.trim(), 600), "  ")}`;
}

// ---- Formatting ----------------------------------------------------------------------------------

const party = (who: CommParty) => (who === "manager" ? "Manager" : who === "user" ? "User" : ROLE_LABELS[who]);
const short = (ref: string) => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 10) : ref);
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const time = (iso: string) => iso.slice(0, 19).replace("T", " ");
const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, " ");
const indent = (text: string, prefix: string) => text.replace(/\n/g, `\n${prefix}`);
const code = (text: string) => `\`${text}\``;
const location = (comment: { file?: string; line?: number }) => (comment.file ? ` \`${comment.file}${comment.line ? `:${comment.line}` : ""}\`` : "");

function testCounts(run: Pick<TestRunInfo, "total" | "passed" | "failed" | "skipped">): string {
  if (run.total === undefined) return "";
  return ` (${run.passed ?? "?"}/${run.total} passed${run.failed ? `, ${run.failed} failed` : ""}${run.skipped ? `, ${run.skipped} skipped` : ""})`;
}

/** The text, cut at `max` characters with a pointer to where the rest is. */
function clip(text: string, max: number, rest: string): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…${rest ? ` (${rest})` : ""}`;
}
