/**
 * "auto": the manager agent reads the request and plans which stages (and sub-agents) to run.
 * "review": two reviewers review someone else's change (a pull request or a branch), discuss their findings
 * and agree on a final review that the user curates and publishes; no code is changed.
 */
export type TaskKind = "auto" | "coding" | "design" | "document" | "testing" | "design-coding" | "review";
export type TaskStatus = "queued" | "running" | "needs-input" | "completed" | "failed" | "cancelled" | "interrupted";
/** "testing": a test executor runs the test automation and verifies the results; a test fixer fixes failures. */
export type StageKind = "design" | "document" | "coding" | "testing";
export type AgentRole =
  | "planner"
  | "designer"
  | "design-reviewer"
  | "writer"
  | "doc-reviewer"
  | "coder"
  | "resolver"
  | "code-reviewer"
  | "executor"
  | "fixer"
  | "lead-reviewer"
  | "peer-reviewer"
  /** Looks back on a finished task when the user asks (Retrospective); never part of a task's run. */
  | "retro";
export type Phase =
  | "queued"
  | "preparing"
  | "planning"
  | "authoring"
  | "verifying"
  | "reviewing"
  | "revising"
  | "discussing"
  | "consolidating"
  | "finalizing"
  | "done";
export type Severity = "blocker" | "major" | "minor" | "nit";
export type Verdict = "approve" | "request_changes";
export type CommentStatus = "open" | "addressed" | "declined";
export type StageStatus = "pending" | "running" | "approved" | "not-approved" | "failed" | "cancelled" | "skipped";
export type AgentStatus = "idle" | "working" | "done" | "failed" | "cancelled";
/** Outcome of one test-automation run reported by the test executor. */
export type TestStatus = "passed" | "failed" | "blocked";
/** Why a test failed, as triaged by the test executor. "integrity": a fix made a test pass without fixing the cause. */
export type FailureCategory = "product-bug" | "test-bug" | "environment" | "flaky" | "integrity" | "unknown";
/** File format of design/document deliverables. HTML documents are light-themed and can embed Mermaid diagrams. */
export type DocFormat = "html" | "markdown";
/**
 * Workspace isolation inside a task. "branch": author agents share one author worktree but each
 * works on its own branch (dependencies/build output are reused); reviewers use a separate
 * read-only worktree. "worktree": every sub-agent gets its own worktree and branch.
 */
export type IsolationMode = "branch" | "worktree";

export const TASK_KINDS: readonly TaskKind[] = ["auto", "coding", "design", "document", "testing", "design-coding", "review"];
/** Most tasks the hub runs at the same time; further tasks wait in the queue until a slot frees up. */
export const MAX_PARALLEL_TASKS = 10;
/** Order in which planned stages run: design first, documentation last (it documents the final state). */
export const STAGE_ORDER: readonly StageKind[] = ["design", "coding", "testing", "document"];
export const SEVERITIES: readonly Severity[] = ["blocker", "major", "minor", "nit"];
export const ISOLATION_MODES: readonly IsolationMode[] = ["branch", "worktree"];
export const DOC_FORMATS: readonly DocFormat[] = ["html", "markdown"];
export const FAILURE_CATEGORIES: readonly FailureCategory[] = ["product-bug", "test-bug", "environment", "flaky", "integrity", "unknown"];

export interface Settings {
  authorModel: string | null;
  reviewerModel: string | null;
  /** Model for the comment-resolver agent; null means "same as the author model". */
  resolverModel: string | null;
  /** Model the manager uses to plan Auto tasks; null means "same as the author model". */
  managerModel: string | null;
  /** Code review tasks: model of the peer reviewer, who reviews alongside the lead reviewer (reviewer model); null means "same as the author model". */
  peerReviewerModel: string | null;
  maxRounds: number;
  maxConcurrency: number;
  designDocDir: string;
  /** Folder for Document tasks' deliverables, relative to the repository root. */
  documentDir: string;
  docFormat: DocFormat;
  turnTimeoutMinutes: number;
  /** Minutes without any sign of activity after which the manager recovers a working agent (interrupt, then restart). */
  stuckAgentMinutes: number;
  inputTimeoutMinutes: number;
  isolation: IsolationMode;
  /** Remove agent worktrees when a task completes (branches are always kept). */
  cleanupWorktrees: boolean;
  /** Re-queue tasks that were running when the hub stopped, once it is signed in again. */
  resumeInterruptedTasks: boolean;
  /** Push each task's branch to the repository's remote when the task completes. */
  pushOnComplete: boolean;
}

export interface Repo {
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
  remoteUrl: string | null;
  addedAt: string;
  /**
   * Where the repository keeps the coding standards its reviewer applies (repository-relative files or folders), when
   * set in the hub. It takes precedence over what the hub finds in the repository (see `CodingStandards`).
   */
  standards?: string[];
}

export interface ReviewComment {
  id: string;
  severity: Severity;
  file?: string;
  line?: number;
  body: string;
  status: CommentStatus;
  /** Test failures only: the failing test and the executor's triage. */
  test?: string;
  category?: FailureCategory;
  response?: string;
}

export interface CommentResponse {
  commentId: string;
  status: "addressed" | "declined";
  note: string;
}

export interface AuthorSubmission {
  /** Which author agent produced this round (designer, coder or resolver). */
  role?: AgentRole;
  /** The author agent's own branch the round was committed on. */
  branch?: string;
  summary: string;
  validation?: string;
  responses: CommentResponse[];
  /** True when the agent never called submit_work and the hub derived the submission. */
  fallback?: boolean;
  commit?: string | null;
  prevCommit?: string;
  shortStat?: string;
  /** Artifact file name holding the design document snapshot for this round. */
  docSnapshot?: string;
  /** Document stages: every document the round wrote or changed (the deliverable and any further documents), with its snapshot. */
  documents?: DocumentSnapshot[];
  /** Coding rounds: the author's unit tests, re-run by the manager before the review. */
  unitTests?: UnitTestCheck;
  /**
   * Documents the author wrote that the repository's ignore rules exclude (a `.gitignore` rule for `docs/`, say) - the
   * stage's document and those next to it: the hub committed them anyway, so the reviewer sees the whole change.
   */
  ignoredFiles?: string[];
  at: string;
}

export interface ReviewSubmission {
  verdict: Verdict;
  summary: string;
  comments: ReviewComment[];
  /** Commit the reviewer's worktree was pinned to. */
  reviewedSha?: string;
  /** Testing stage only: the executor's run (commands, counts); failures are the comments. */
  testRun?: TestRunInfo;
  fallback?: boolean;
  /** "user": changes the user requested after the task ran (a round of its own, without an author turn). */
  by?: "user";
  at: string;
}

/** One run of the test automation, as executed and verified by the test executor. */
export interface TestRunInfo {
  status: TestStatus;
  /** Exact commands the executor ran. */
  commands: string[];
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  /** Relevant output (failure messages, summary lines). */
  logExcerpt?: string;
  /** Failing tests the requested change has nothing to do with: reported, and left for their owners to fix. */
  unrelatedFailures?: UnrelatedFailure[];
}

export interface UnrelatedFailure {
  test: string;
  /** Why it is unrelated, e.g. it fails without the change too, or it is flaky in code the change does not touch. */
  reason: string;
}

/**
 * Unit tests of a coding round: the author's report, checked by the manager re-running the commands in the
 * author's worktree before the review. passed: the manager's run passed; failed: it still failed after the
 * fix attempts; blocked: the author says the tests cannot run or pass for a reason outside the change.
 */
export interface UnitTestCheck extends TestRunInfo {
  /** Why the tests could not pass (blocked) or could not be checked. */
  reason?: string;
  /** True when the manager's own run of the commands passed. */
  verified?: boolean;
  /** How often failing tests went back to the author before the review. */
  fixAttempts: number;
  /** Commands that failed once and passed when the manager ran them again (flaky tests, not sent back to the author). */
  flaky?: string[];
  /** The manager's last run: exit code (null when it had to stop the command), duration and why it stopped. */
  exitCode?: number | null;
  durationMs?: number;
  stopped?: "timeout" | "silent" | "cancelled";
}

export interface Round {
  n: number;
  attempt: number;
  startedAt: string;
  author?: AuthorSubmission;
  review?: ReviewSubmission;
}

export interface Stage {
  kind: StageKind;
  status: StageStatus;
  rounds: Round[];
  docPath?: string;
  docFormat?: DocFormat;
  /** Document stages: further documents the author wrote next to the deliverable (repository-relative paths). */
  extraDocs?: string[];
  nextCommentNumber: number;
  /** Testing stage: run the automation again before fixing (an earlier stage changed for a change request). */
  rerun?: boolean;
  /** Status "skipped": the change request for which the manager dropped the stage (its work stays on the task branch). */
  skippedFor?: string;
  /**
   * Testing stage that ended early (status "not-approved") without the test fixer: the automation was blocked, or its
   * only failures came from the environment. The tests did not verify the change: the user validates it. Running the
   * tests again (Continue) starts with a fresh run.
   */
  unverified?: { reason: "blocked" | "environment"; text: string };
  startedAt?: string;
  finishedAt?: string;
}

/** A document a document-stage round wrote or changed, and the artifact holding its content as of that round. */
export interface DocumentSnapshot {
  path: string;
  snapshot: string;
}

// ---- Code review tasks ---------------------------------------------------------------------------

export type RemoteProvider = "github" | "azure-devops" | "gitlab" | "bitbucket" | "other";

/** The pull request a code review task reviews (or the open pull request of the reviewed branch). */
export interface ReviewPullRequest {
  provider: RemoteProvider;
  number: number;
  url?: string;
  title?: string;
  body?: string;
  author?: string;
  headBranch?: string;
  baseBranch?: string;
  draft?: boolean;
  state?: string;
  /** GitHub host and owner/repo, used to publish the review. */
  host?: string;
  slug?: string;
  /** Head commit of the pull request when it was looked up. */
  headSha?: string;
}

/** What a code review task reviews: merge-base(base, head)..head, the same change a pull request shows. */
export interface ReviewTarget {
  /** "pr": a pull/merge request fetched from the remote; "ref": a branch, tag or commit of the repository. */
  kind: "pr" | "ref";
  /** What the user entered: a pull request number or URL, or a branch, tag or commit. */
  input: string;
  /** Where the head came from, e.g. "refs/pull/12/head" or "feature/login". */
  headRef: string;
  headSha: string;
  /** Branch the change targets. */
  baseRef: string;
  /** Tip of the base branch when the review started (the review covers task.baseSha = merge-base..headSha). */
  baseTipSha: string;
  /** Remote the pull request was fetched from. */
  remote?: string;
  pullRequest?: ReviewPullRequest;
}

export type ReviewPhase = "findings" | "positions" | "final" | "signoff";
export type Position = "agree" | "disagree" | "refine";

/** A finding one of the two reviewers raised: L1, L2... (lead reviewer) or P1, P2... (peer reviewer). */
export interface ReviewerComment {
  id: string;
  severity: Severity;
  file?: string;
  line?: number;
  body: string;
  /** Discussion round it was raised in. */
  round: number;
  /** Its reviewer withdrew it during the discussion. */
  withdrawn?: { note: string; round: number };
  /** Its reviewer revised it during the discussion; `previous` is the text before. */
  revised?: { note: string; round: number; previous: { body: string; severity: Severity; line?: number } };
}

/** One reviewer's stance on a comment of the other reviewer. */
export interface PositionEntry {
  commentId: string;
  position: Position;
  note: string;
  suggestedBody?: string;
  suggestedSeverity?: Severity;
}

/** A comment of the final review: one or more reviewer comments merged into the text the change's author sees. */
export interface FinalComment {
  /** R1, R2... */
  id: string;
  severity: Severity;
  file?: string;
  line?: number;
  body: string;
  /** Reviewer comment IDs it came from (e.g. L2 and P1 when both found it). */
  sources: string[];
}

/** The review the lead reviewer consolidates from both reviewers' findings and their discussion. */
export interface FinalReview {
  changeSummary: string;
  assessment: string;
  verdict: Verdict;
  comments: FinalComment[];
  /** Reviewer comments left out of the final review, and why (in a revision, also comments of the review it removes). */
  dropped: Array<{ commentId: string; reason: string }>;
  /** After the peer reviewer objected: the lead's answer to each objection. */
  objectionResponses?: Array<{ objection: string; response: string }>;
  /** The lead's answer to each of the user's change requests the review was written or revised for. */
  requestResponses?: RequestResponse[];
  fallback?: boolean;
}

/** The lead reviewer's answer to one of the user's change requests to a code review. */
export interface RequestResponse {
  /** e.g. "U2" */
  requestId: string;
  status: "addressed" | "declined";
  note: string;
}

export interface SignOff {
  agreed: boolean;
  summary: string;
  /** What the peer reviewer objects to: a final comment (R2), a dropped reviewer comment (P3), or the review as a whole. */
  objections: Array<{ commentId?: string; issue: string }>;
  fallback?: boolean;
}

/** One reviewer's turn in a discussion round. */
export interface ReviewerEntry {
  role: AgentRole;
  summary: string;
  at: string;
  /** The reviewer never called its submit tool; the hub derived the entry. */
  fallback?: boolean;
  /** findings: what the change does, and the reviewer's verdict. */
  changeSummary?: string;
  verdict?: Verdict;
  /** findings and positions: IDs of the comments the reviewer raised in this turn. */
  comments?: string[];
  /** positions: stances on the other reviewer's comments, and changes to its own. */
  positions?: PositionEntry[];
  updates?: Array<{ commentId: string; action: "withdraw" | "revise"; note: string }>;
  final?: FinalReview;
  signoff?: SignOff;
}

/** A discussion round: both reviewers (findings, positions), the lead (final) or the peer (signoff). */
export interface ReviewRound {
  n: number;
  phase: ReviewPhase;
  attempt: number;
  startedAt: string;
  entries: ReviewerEntry[];
  /** The user's change requests the round's final review (or its sign-off) handles, e.g. ["U2"]. */
  requests?: string[];
  /**
   * Revising a finished review: a fingerprint of the user's working copy the round's final review was written from.
   * A later run continues the revision only while the working copy is still the same.
   */
  basis?: string;
}

export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/** How a comment was last published on the pull request. */
export interface PublishedComment {
  /** Inline comment on the pull request; absent when the comment went into the review's text (no diff line to attach it to). */
  remoteId?: number;
  url?: string;
  inline: boolean;
  /** The text as published (to detect later edits). */
  body: string;
  /** Inline comments: the file and line they were posted on (a revision may move a comment). */
  path?: string;
  line?: number;
  at: string;
}

/** How the latest revision for the user's change requests changed a comment of the review. */
export interface CommentRevision {
  /** The change requests the revision was for, e.g. ["U2"]. */
  requests: string[];
  change: "added" | "revised" | "removed";
  /** added: an earlier revision had removed the comment, and this one brings it back. */
  restored?: boolean;
  /** revised: the comment as the user had it before the revision. */
  previous?: { body: string; severity: Severity; file?: string; line?: number };
  /** removed: why the lead reviewer left it out. */
  reason?: string;
}

/** A comment of the final review as the user curates it: keep, drop or edit it before publishing. */
export interface CuratedComment {
  id: string;
  severity: Severity;
  file?: string;
  line?: number;
  body: string;
  sources: string[];
  decision: "keep" | "drop";
  /** The reviewers' version, kept when the user edits the comment. */
  original?: { body: string; severity: Severity };
  /** The peer reviewer's objection to this comment when they did not agree. */
  objection?: string;
  /** Added by the user from a comment the reviewers dropped or disputed. */
  addedByUser?: boolean;
  published?: PublishedComment;
  /** What the latest revision for the user's change requests did to it (added, changed or removed). */
  revision?: CommentRevision;
}

/** A review posted on the pull request. The first one holds the review text; later ones add comments created after it. */
export interface ReviewPublication {
  number: number;
  reviewId: number;
  url?: string;
  event: ReviewEvent;
  main: boolean;
  /** The review's text as last published. */
  body: string;
  at: string;
  updatedAt?: string;
}

export interface CodeReview {
  target: ReviewTarget;
  /** Files of the change: git diff --numstat base..head (null counts for binary files). */
  files?: Array<{ path: string; additions: number | null; deletions: number | null }>;
  shortStat?: string;
  commits?: number;
  rounds: ReviewRound[];
  /** Every comment either reviewer raised, as it stands after the discussion. */
  comments: ReviewerComment[];
  /** The latest final review by the lead reviewer. */
  final?: FinalReview;
  /** The peer reviewer's latest sign-off on it. */
  signoff?: SignOff;
  /** The user's working copy of the final review's comments. */
  curated?: CuratedComment[];
  /** Text published with the comments (starts as the change summary and assessment; the user may edit it). */
  body?: string;
  event?: ReviewEvent;
  publications?: ReviewPublication[];
  lastPublish?: { at: string; ok: boolean; message: string };
}
export interface ChangeRequest {
  /** Comment ID the agents respond to and reviewers verify, e.g. "U1". */
  id: string;
  text: string;
  /**
   * Stage whose agents make the change; later stages then bring their work in line with it. Absent while the manager
   * is re-planning the task for the request, and for code reviews (the reviewers revise the review).
   */
  stage?: StageKind;
  /** Round of that stage that holds the request; absent when the stage starts (again) from scratch with it. */
  round?: number;
  /** Task attempt that works on the request. */
  attempt: number;
  /** Review rounds (or test runs) allowed per stage; for code reviews, final-review rounds. */
  rounds: number;
  requestedAt: string;
  /**
   * "manager": the manager re-evaluated the task for it; "user": the user chose the stage (also requests from before
   * re-planning); "reviewers": a code review's reviewers revise the review for it.
   */
  routing?: "manager" | "user" | "reviewers";
  /** The manager re-plans the task for it when the task next runs. */
  pending?: boolean;
  /** Status of the task when the request was made. */
  from?: TaskStatus;
  /** Why the task had failed, when it had (shown to the manager when it re-plans). */
  failure?: string;
  /** What the manager decided: the teams (stages) before and after, the task type, and why. */
  plan?: ChangePlan;
  /** Code review tasks: how the reviewers revised the review for it (once the revision finished). */
  review?: ReviewRevision;
  /** The user queued it while the task was running (when); the manager sent it once that run ended. */
  queuedAt?: string;
}

/**
 * A change request the user queued while the task was running - one at a time, editable until it is sent. The manager
 * sends it as the next change request (U<n>) when the run ends (completed or failed); a run the user cancels, or the hub
 * stops, holds it until the task's next run ends or the user sends it.
 */
export interface QueuedChangeRequest {
  text: string;
  /** The stage to hand it to directly; without one the manager decides who handles it. */
  stage?: StageKind;
  /** Review rounds (or test runs) per stage; for code reviews, final-review rounds. */
  rounds: number;
  queuedAt: string;
  updatedAt: string;
  /** Counts the user's edits: an edit of an outdated copy (another window, or a request already sent) is refused. */
  version: number;
}

/** Code review tasks: how the reviewers handled a change request. */
export interface ReviewRevision {
  /** Discussion round of the final review that handles it. */
  round: number;
  /** The lead reviewer's answer; absent when it gave none. */
  status?: "addressed" | "declined";
  note?: string;
  /** It revised the finished review: the comments it added, changed or removed (IDs). Absent when the request came before the review was first finished. */
  changes?: { added: string[]; revised: string[]; removed: string[] };
  /** The peer reviewer signed off on the review. */
  agreed: boolean;
  at: string;
}

/** How the manager re-planned a task for a change request. */
export interface ChangePlan {
  /** The task's stages before and after. */
  previous: StageKind[];
  stages: StageKind[];
  /** New teams, and stages dropped before they finished (their work stays on the task branch). */
  added: StageKind[];
  dropped: StageKind[];
  /** The task type before and after, when it changed. */
  kind?: { from: TaskKind; to: TaskKind };
  rationale: string;
  /** The manager could not re-plan (its planner failed or never submitted): the change went to the latest stage. */
  fallback?: boolean;
  /** The request arrived before the manager first planned the task, and the plan covers it. */
  initial?: boolean;
  plannedAt: string;
}

export interface PendingInput {
  id: string;
  role: AgentRole;
  question: string;
  choices: string[];
  allowFreeform: boolean;
  askedAt: string;
}

export interface Activity {
  role: AgentRole;
  text: string;
  at: string;
}

export interface TaskResult {
  /** The task's last stage is approved, and so is its code: the coding stage's reviewer approved it and its tests pass. */
  approved: boolean;
  /**
   * The stage the outcome describes: the code's stage that holds the approval back (coding, then testing), otherwise
   * the last stage. Results recorded before it existed describe the last stage.
   */
  outcomeStage?: StageKind;
  summary: string;
  headSha?: string;
  diffStat?: string;
  shortStat?: string;
  commits?: number;
  designDocPath?: string;
  /** Deliverable document of the task's document stage (design doc or documentation). */
  docPath?: string;
  docFormat?: DocFormat;
  /** Latest test run of the testing stage. */
  tests?: TestRunInfo;
  /** Unit tests of the last coding round. */
  unitTests?: UnitTestCheck;
  openComments: number;
  /** Stages that did not run: the coding stage is not approved, and the tests wait for approved code. */
  notRun?: StageKind[];
  /** The tests could not verify the change (blocked, or failing only because of the environment): the user validates it. */
  testsUnverified?: "blocked" | "environment";
  /** What the user should check before merging: tests that could not verify the change, failing tests left for their owners. */
  warning?: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Sum of model billing multipliers reported by the runtime (premium requests). */
  premiumRequests: number;
  modelCalls: number;
}

export interface SessionRef {
  role: AgentRole;
  sessionId: string;
  attempt: number;
}

/** Live state of one sub-agent working on a task (shown in the UI's Agents panel). */
export interface AgentInfo {
  role: AgentRole;
  model: string;
  status: AgentStatus;
  /** Worktree the agent works in. */
  workspace?: string;
  workspaceRemoved?: boolean;
  /** The agent's own branch; null for reviewers, which use a detached worktree at the reviewed commit. */
  branch?: string | null;
  sessionId?: string;
  turns: number;
  rounds: number[];
  /** What the agent is assigned to right now, e.g. "Addressing 2 review comments (round 2)". */
  assignment?: string;
  lastActivity?: string;
  lastMessage?: string;
  /** Last sign of life (any session event, a new turn, an answer); the manager's monitor measures silence from it. */
  updatedAt?: string;
  /** Hub best-practice skills the agent was asked to load: its role's plus those for the repository's technologies. */
  skills?: string[];
  /**
   * Repository skills the agent must load for this task (also a related repository's): the manager's choice for its
   * stage, those the request names and those its profile uses. The hub sends back a submission made without them once.
   */
  repoSkills?: string[];
  /** Skills the agent loaded in its current session (with the skill tool, or by reading the skill's SKILL.md). */
  loadedSkills?: string[];
  /** The skills among `repoSkills` and `loadedSkills` that belong to a related repository: skill name → that repository's name. */
  relatedSkills?: Record<string, string>;
  /** The repository's custom agent profiles the agent follows (its role's, from .github/agents or .claude/agents). */
  profiles?: Array<{ name: string; path: string }>;
  /** How often the manager had to recover this agent (interrupted or restarted a stuck or failed turn). */
  recoveries?: number;
  usage: Usage;
}

export interface ContextSkill {
  name: string;
  description: string;
  /** Repository-relative path for repo skills; skill folder name for hub skills. */
  path: string;
  source: "repo" | "hub";
}

/**
 * A custom agent the repository defines (a profile in .github/agents, .claude/agents or the legacy .github/chatmodes):
 * the hub gives the profile's instructions to the agents whose role it fits.
 */
export interface ContextAgent {
  /** Frontmatter `name`, else the file name without .agent.md, .chatmode.md or .md. */
  name: string;
  description: string;
  /** Repository-relative path of the profile. */
  path: string;
  /** Hub roles the profile is assigned to explicitly (frontmatter `metadata: { agent-hub-roles: ... }`). */
  roles?: AgentRole[];
  /** Frontmatter `target`: a "vscode" profile is for VS Code only, so the hub does not use it on its own. */
  target?: string;
  /** `disable-model-invocation: true` (or `infer: false`): used only where it is assigned to a role explicitly. */
  manualOnly?: boolean;
  /** Skills the profile asks its agent to use (frontmatter `skills`). */
  skills?: string[];
  /** Model and tools the profile names. The hub keeps the models chosen for the task and its own permissions. */
  model?: string;
  tools?: string[];
  /** Why no role uses it although its name fits one (several profiles fit the same role equally well). */
  note?: string;
}

/** Where a path-specific instruction file applies (frontmatter `applyTo`) and which Copilot agents it excludes. */
export interface InstructionScope {
  path: string;
  applyTo?: string[];
  /** "code-review": not for reviewers (written for the coding agent); "coding-agent" (or "cloud-agent"): for reviewers only. */
  excludeAgent?: "code-review" | "coding-agent";
}

/** A reusable prompt file the repository defines (.github/prompts/*.prompt.md). */
export interface ContextPrompt {
  path: string;
  description: string;
}

/**
 * How the hub found where a repository keeps its coding standards (design T-041: no file of a fixed name is required),
 * taken in this order: the repository's retro routing skill, the hub's setting for the repository, the files the code
 * reviewer's profile tells it to read, a standards document (CODING_STANDARDS.md and the like), the repository's
 * path-specific instruction files - and with none, CODING_STANDARDS.md at the root, proposed for creation ("default").
 */
export type StandardsSource = "routing-skill" | "hub-config" | "reviewer-profile" | "instructions" | "default";

export interface StandardsLocation {
  /** Repository-relative file or folder (a skill's SKILL.md for a skill). */
  path: string;
  kind: "skill" | "file" | "folder";
  skill?: string;
  description?: string;
  lines?: number;
  /** False: not in the repository at this commit (the default file, or a configured one): created only if a proposal is approved. */
  exists: boolean;
  /** Generated from other data (e.g. mined review comments): a source to check for duplicates, not a file to edit. */
  generated?: boolean;
}

/** Where the repository keeps the coding standards its code reviewer applies, and the checks it already has. */
export interface CodingStandards {
  source: StandardsSource;
  /** The files that name the locations: the routing skill, or the reviewer's agent profiles. */
  via?: string[];
  locations: StandardsLocation[];
  /** Path-specific instruction files the code reviewer loads as well (rules there count too). */
  reviewerInstructions?: string[];
  /** Deterministic checks: linter, analyzer and formatter configuration, and CI pipelines (`more`: left out of the lists). */
  checks: { configs: string[]; pipelines: string[]; more?: number };
  notes?: string[];
}

/** Guidance the hub found in the repository at the task's base commit. */
export interface RepoContext {
  instructions: string[];
  guides: string[];
  designDocs: string[];
  skills: ContextSkill[];
  /** Repository-relative skill folders (parents of <name>/SKILL.md) passed to agents. */
  skillRoots: string[];
  validation: string[];
  stack: string[];
  /** Hub best-practice skills for the detected technologies (given to agents that design, write, review or test code). */
  techSkills?: string[];
  /** Custom agent profiles in the repository (absent for tasks whose context was discovered before they were). */
  agents?: ContextAgent[];
  /** The profiles each hub role follows (paths into `agents`): assigned explicitly, or the one whose name clearly fits. */
  agentProfiles?: Partial<Record<AgentRole, string[]>>;
  /** Instruction files that apply to some paths only or exclude some agents. */
  instructionScopes?: InstructionScope[];
  /** Reusable prompt files. */
  prompts?: ContextPrompt[];
  /** The workflow that prepares the environment for Copilot agents (.github/workflows/copilot-setup-steps.yml). */
  setupSteps?: string;
  /** Where the repository keeps its coding standards (absent for tasks whose context was discovered before it was). */
  standards?: CodingStandards;
  /** Other registered repositories the task concerns, with their guidance (absent when there are none). */
  related?: RelatedRepo[];
  discoveredAt: string;
}

/** Why a task concerns another registered repository: its request names it, or the manager's planner named it. */
export type RelatedRepoReason = "request" | "manager";

/**
 * Another repository registered in the hub that a task concerns besides its own, and the guidance the hub found there.
 * The task's agents may read it and load its skills; they change only the task's repository.
 */
export interface RelatedRepo {
  /** Its id in the hub. Its folder comes from the hub's registry when an agent starts, never from the task. */
  repoId: string;
  name: string;
  reason: RelatedRepoReason;
  /** The words of the request that name it: its name, folder or remote. */
  match?: string;
  /** The branch its checkout was on, and the commit the guidance was read at. */
  ref?: string;
  sha: string;
  context: RepoContext;
}

/** The manager's plan for an Auto task: which stages (and so which sub-agents) to run, and their assignments. */
export interface TaskPlan {
  stages: StageKind[];
  rationale: string;
  /** The manager's assignment for each stage's agents (scope, acceptance criteria, commands to run). */
  instructions: Partial<Record<StageKind, string>>;
  /** What the manager learned about the repository while planning; every sub-agent starts with it. */
  briefing?: string;
  /** Repository skills each stage's agents must load for this request (names from `RepoContext.skills`, or a related repository's). */
  skills?: Partial<Record<StageKind, string[]>>;
  /** Other registered repositories the manager found the request concerns (their ids; see {@link RelatedRepo}). */
  relatedRepos?: string[];
  /** The request is to review an existing change: the manager assigned the two code reviewers instead of stages. */
  review?: PlannedReview;
  /** The manager assigned the team itself, without its planner: the request names the change to review and asks for nothing else. */
  direct?: boolean;
  /** True when the planner never submitted a plan and the hub derived one from the request. */
  fallback?: boolean;
  plannedAt: string;
}

/** A code review the manager planned for an Auto task. */
export interface PlannedReview {
  /** The pull request (number or URL) or the branch to review, as the manager named it. */
  target: string;
  /** Branch the change is compared with, when the manager named one (pull requests use their own target branch). */
  base?: string;
  /** The planner's assignment for the reviewers: what to focus on (the request itself is always shown to them). */
  instructions?: string;
  /** Repository skills the reviewers must load for this review. */
  skills?: string[];
}

/** Last attempt to push the task branch to the repository's remote. */
export interface PushInfo {
  status: "pushing" | "pushed" | "failed" | "skipped";
  branch: string;
  /** Remote name and URL (credentials stripped). */
  remote?: string;
  remoteUrl?: string;
  /** Web page of the pushed branch, when the host is known. */
  webUrl?: string;
  /** Commit that was pushed. */
  sha?: string;
  /** Why the push failed or was skipped. */
  reason?: string;
  /** A task that did not finish pushes only its latest approved work: the stage and round that approved it. */
  approved?: ApprovedWork;
  /** Context for a successful push, e.g. that it rewound later, unapproved work pushed earlier. */
  note?: string;
  /** True for the automatic push when the task completed. */
  auto: boolean;
  at: string;
}

/** The latest work a reviewer (or the test executor) approved: what a task that did not finish delivers. */
export interface ApprovedWork {
  sha: string;
  stage: StageKind;
  round: number;
  at: string;
}

/** A pull request opened for the task branch. */
export interface PullRequestInfo {
  url: string;
  number?: number;
  draft?: boolean;
  base: string;
  createdAt: string;
}

// ---- To-do list ----------------------------------------------------------------------------------

export type TodoStatus = "open" | "sent";

/** Work the user wants done, kept on the to-do list until it is sent to the manager agent (as an Auto task). */
export interface Todo {
  /** TD-001, TD-002, ... */
  id: string;
  /** Optional: the list shows the first line of the description when it is empty. */
  title: string;
  /** The request the manager agent gets. */
  description: string;
  /** Repository the work is for; needed to send the to-do. */
  repoId?: string;
  /** Branch to start from; the repository's checked-out branch when empty. */
  baseRef?: string;
  status: TodoStatus;
  /** The task created the last time the to-do was sent (kept when it is reopened). */
  taskId?: string;
  sentAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Identity across hubs (Data sync): `<id>@<createdAt>` of the original to-do, set when it was loaded from a data
   * branch under another id. Without it, the identity is this to-do's own `<id>@<createdAt>`.
   */
  syncId?: string;
}

/**
 * "ask": the agent asks the user before each file change or command that can change something; "read-only": it cannot
 * change anything; "allow-all": it never asks - the user allowed everything it does.
 */
export type ChatAccess = "ask" | "read-only" | "allow-all";
export const CHAT_ACCESS: readonly ChatAccess[] = ["ask", "read-only", "allow-all"];

/** Something the chat's agent wants to do that waits for the user's decision. */
export interface ChatApproval {
  kind: "edit" | "command" | "read" | "tool";
  title: string;
  /** The command, the file's path or the tool's arguments. */
  detail?: string;
  /** What the agent says the action is for. */
  intention?: string;
  /** Edits: the change as a unified diff (truncated). */
  diff?: string;
  /** Why the action needs the user's approval even when they allowed all commands (it pushes, discards changes, …). */
  warning?: string;
  /** The user may allow all edits (or commands) for the rest of the chat instead of each one. */
  allowAll?: "edits" | "commands";
  status: "pending" | "allowed" | "denied" | "cancelled";
  decidedAt?: string;
}

/** One entry of a chat's conversation. */
export interface ChatItem {
  id: string;
  kind: "user" | "assistant" | "tool" | "approval" | "error" | "info";
  at: string;
  /** user, assistant, error and info entries. */
  text?: string;
  /** Assistant entries: the model that wrote it, and the id of the message whose deltas streamed it. */
  model?: string;
  messageId?: string;
  tool?: { name: string; label: string; status: "running" | "done" | "failed"; error?: string };
  approval?: ChatApproval;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  /** Sum of model billing multipliers reported by the runtime (premium requests). */
  premiumRequests: number;
}

/** A hub task a chat answers from. */
export interface ChatTaskRef {
  id: string;
  title: string;
}

/** The task overview a chat's agent was given in its session: the agent hears when the task changes or goes. */
export interface ChatTaskDelivery {
  sessionId: string;
  taskId: string;
  title: string;
  overviewHash: string;
}

/** A live chat with a Copilot agent, optionally in a registered repository's folder. */
export interface Chat {
  id: string;
  /** The first line of the first message, until the user renames the chat. */
  title: string;
  model: string;
  /** The registered repository the chat works in; absent when the user picked no workspace. */
  repoId?: string;
  repoName?: string;
  /** The agent's working directory: the repository's checkout, or the chat's own empty folder. */
  workspace: string;
  /**
   * One of the hub's tasks the user picked as the chat's context: the agent answers from its request, plan, results,
   * review, documents, changes and history (written to the chat's `task` folder for each message).
   */
  task?: ChatTaskRef;
  /** What the agent was given of a task (kept with the chat, as its session is resumed after a restart). */
  taskDelivered?: ChatTaskDelivery;
  access: ChatAccess;
  /** What the user allowed for the rest of the chat without being asked each time. */
  allowed: { edits: boolean; commands: boolean };
  /** The Copilot session that holds the conversation (resumed after a hub restart). */
  sessionId: string;
  status: "idle" | "running";
  /** What the agent is doing right now (its intent or current tool). */
  activity?: string;
  createdAt: string;
  updatedAt: string;
  usage: ChatUsage;
  items: ChatItem[];
}

/** A chat without its conversation, for the list. */
export type ChatSummary = Omit<Chat, "items" | "taskDelivered"> & { messages: number; lastMessage?: string; pendingApprovals: number };

export interface Task {
  id: string;
  /** The user's title, or one taken from the request; the user can rename the task at any time. */
  title: string;
  description: string;
  kind: TaskKind;
  repoId: string;
  repoName: string;
  /** The to-do the task was created from (sent to the manager from the to-do list). */
  todoId?: string;
  baseRef: string;
  baseSha?: string;
  /** Final task branch; the hub fast-forwards it to each author round's commit. */
  branch?: string;
  /** Legacy single-worktree path (tasks created before per-agent workspaces). */
  worktreePath?: string;
  /** Folder holding this task's agent worktrees. */
  workspaceRoot?: string;
  isolation?: IsolationMode;
  /** 2 = per-agent branches/worktrees. */
  layout?: number;
  authorModel: string;
  reviewerModel: string;
  resolverModel?: string;
  /** Model of the manager's planner (Auto tasks). */
  managerModel?: string;
  /** Code review tasks: model of the peer reviewer (the lead reviewer uses reviewerModel). */
  peerReviewerModel?: string;
  maxRounds: number;
  status: TaskStatus;
  phase: Phase;
  phaseStartedAt?: string;
  currentStage?: StageKind;
  currentRound: number;
  activity?: Activity;
  /** Auto tasks: the manager's plan (set once the planner has run). */
  plan?: TaskPlan;
  /** Code review tasks: the change under review, the reviewers' discussion, the final review and its publication. */
  review?: CodeReview;
  stages: Stage[];
  agents?: AgentInfo[];
  context?: RepoContext;
  pendingInput?: PendingInput;
  sessions: SessionRef[];
  error?: string;
  result?: TaskResult;
  /** Pushing the task branch to the remote (after completion, or on request). */
  push?: PushInfo;
  pullRequest?: PullRequestInfo;
  /** Changes the user requested after the task ran (or while it waited to start), oldest first. */
  changeRequests?: ChangeRequest[];
  /** The change request the user queued while the task runs, waiting for the manager to send it. */
  queuedRequest?: QueuedChangeRequest;
  usage: Usage;
  attempt: number;
  /** Review rounds allowed for the current attempt (set on continue/retry). */
  roundsBudget?: number;
  /** Consecutive automatic resumes after hub restarts (reset when the task finishes). */
  autoResumes?: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  /** When the latest attempt started (retries and change requests start new attempts). */
  attemptStartedAt?: string;
  finishedAt?: string;
  lastSeq: number;
  /**
   * Identity across hubs (Data sync): `<id>@<createdAt>` of the original task, set when it was loaded from a data
   * branch under another id. Without it, the identity is this task's own `<id>@<createdAt>`.
   */
  syncId?: string;
  /** The latest retrospective of the task: what could improve the agents' environment, for the user to triage. */
  retro?: TaskRetro;
}

// ---- Retrospectives --------------------------------------------------------------------------------

export type RetroStatus = "running" | "done" | "failed" | "cancelled";
export type RetroSeverity = "high" | "medium" | "low";
/** Where the friction was: finding things, checks, review standards, always-loaded text, tools, rules without effect, missing access. */
export type RetroCategory = "navigation" | "checks" | "standards" | "always-loaded" | "tool-economy" | "no-op" | "info-access";
/** What the proposal changes: the repository's agent setup, its CI checks, or Agent Hub itself. */
export type RetroTarget = "repo" | "ci" | "hub";
export type RetroFixType = "check" | "rule" | "pointer" | "delete" | "access" | "script";
export type RetroDecision = "accepted" | "rejected" | "deferred";

export const RETRO_SEVERITIES: readonly RetroSeverity[] = ["high", "medium", "low"];
export const RETRO_CATEGORIES: readonly RetroCategory[] = ["navigation", "checks", "standards", "always-loaded", "tool-economy", "no-op", "info-access"];
export const RETRO_TARGETS: readonly RetroTarget[] = ["repo", "ci", "hub"];
export const RETRO_FIX_TYPES: readonly RetroFixType[] = ["check", "rule", "pointer", "delete", "access", "script"];
export const RETRO_DECISIONS: readonly RetroDecision[] = ["accepted", "rejected", "deferred"];

/** What a proposal is based on: an event of the task's timeline (by number), a stage round or a review comment. */
export interface RetroEvidenceRef {
  role?: AgentRole;
  /** Event number in the task's timeline. */
  seq?: number;
  /** Another task of the repository the evidence comes from (its review comments and change requests are in the bundle). */
  task?: string;
  note: string;
}

/** One proposed change to the agents' environment. */
export interface RetroCandidate {
  /** R1, R2, ... in order of severity. */
  id: string;
  severity: RetroSeverity;
  category: RetroCategory;
  target: RetroTarget;
  fixType: RetroFixType;
  /** The file to change or create (repository- or hub-relative). */
  artifact: string;
  title: string;
  proposal: string;
  evidence: RetroEvidenceRef[];
  expectedEffect: string;
  /** Net change in lines of steering text (negative: it shrinks). */
  netLines?: number;
  /** An existing rule, check or proposal it duplicates. */
  dedupe?: string;
  /** The user's triage. */
  decision?: RetroDecision;
  decidedAt?: string;
  /** The to-do the user made of it. */
  todoId?: string;
}

/** Numbers the hub computed from the task's record and timeline (no model involved). */
export interface RetroMetrics {
  attempts: number;
  minutes?: number;
  /** Author rounds across the stages (code reviews: discussion rounds). */
  rounds: number;
  /** Reviews that asked for changes, and the comments of every review. */
  changesRequested: number;
  reviewComments: number;
  testRuns: number;
  /** Times failing unit tests went back to a coding agent before the review. */
  unitTestFixes: number;
  toolCalls: number;
  failedToolCalls: number;
  /** Stuck or failed turns the manager recovered, and the warnings and errors on the timeline. */
  recoveries: number;
  warnings: number;
  errors: number;
  tokens: number;
  premiumRequests: number;
  changeRequests: number;
  /** Secrets, identifiers and personal data the hub removed from the excerpts. */
  redactions: number;
  agents: Array<{ role: AgentRole; turns: number; toolCalls: number; failedToolCalls: number; recoveries: number; tokens: number }>;
}

/** A retrospective of a finished task: a separate agent reads the hub's sanitized evidence and proposes changes. */
export interface TaskRetro {
  status: RetroStatus;
  model: string;
  startedAt: string;
  finishedAt?: string;
  /** The repository commit the retro agent read (the task's base). */
  sha: string;
  /** The retro agent's Copilot session, deleted when the retrospective ends (or, after a hub stop, once the hub can). */
  sessionId?: string;
  /** What the retro agent is doing right now. */
  activity?: string;
  /** The retro agent's last sign of life (any event of its session), while it runs. */
  heartbeatAt?: string;
  /** Where the repository keeps its coding standards, as the hub found them for this retrospective. */
  standards?: CodingStandards;
  /** Other tasks of the repository whose review comments the retrospective saw (for what recurs). */
  history?: string[];
  metrics?: RetroMetrics;
  /** Evidence the hub withheld (it could not make it safe) or could not find. */
  gaps: string[];
  /** The agent's assessment of the run. */
  summary?: string;
  candidates: RetroCandidate[];
  toolCalls: number;
  usage: Usage;
  error?: string;
}

export type TaskEventType =
  | "status"
  | "phase"
  | "info"
  | "warning"
  | "error"
  | "agent.message"
  | "tool.start"
  | "tool.done"
  | "submission"
  | "review"
  | "commit"
  | "input.request"
  | "input.answer";

export interface TaskEvent {
  seq: number;
  ts: string;
  type: TaskEventType;
  role?: AgentRole;
  stage?: StageKind;
  round?: number;
  text: string;
  data?: Record<string, unknown>;
}

export type NewTaskEvent = Omit<TaskEvent, "seq" | "ts">;

/** Kind of message in the manager's communication log with its sub-agents and the user. */
export type CommKind =
  | "lifecycle"
  | "plan"
  | "spawn"
  | "assign"
  | "submit"
  | "relay"
  | "verdict"
  | "nudge"
  | "monitor"
  | "recover"
  | "question"
  | "answer"
  | "release";

/** A participant in manager communication: the manager itself, the user, or a sub-agent role. */
export type CommParty = AgentRole | "manager" | "user";

export interface CommEntry {
  seq: number;
  ts: string;
  taskId: string;
  taskTitle: string;
  from: CommParty;
  to: CommParty;
  kind: CommKind;
  text: string;
  stage?: StageKind;
  round?: number;
}

export type NewCommEntry = Omit<CommEntry, "seq" | "ts" | "taskId" | "taskTitle">;

/** Stages of a task kind. Auto tasks have none until the manager has planned them. */
export function stagesFor(kind: TaskKind): StageKind[] {
  switch (kind) {
    case "auto":
      return [];
    case "coding":
      return ["coding"];
    case "design":
      return ["design"];
    case "document":
      return ["document"];
    case "testing":
      return ["testing"];
    case "design-coding":
      return ["design", "coding"];
    case "review":
      return [];
  }
}

/** Stages a task runs: the manager's plan for Auto tasks, otherwise fixed by the task kind. */
export function stageKindsOf(task: Pick<Task, "kind" | "plan">): StageKind[] {
  return task.plan?.stages ?? stagesFor(task.kind);
}

/** The fixed task kind that runs exactly these stages, if there is one (otherwise the manager plans: Auto). */
export function kindForStages(stages: readonly StageKind[]): TaskKind | null {
  const key = [...stages].sort((a, b) => STAGE_ORDER.indexOf(a) - STAGE_ORDER.indexOf(b)).join("+");
  const kinds: Partial<Record<string, TaskKind>> = { design: "design", coding: "coding", testing: "testing", document: "document", "design+coding": "design-coding" };
  return kinds[key] ?? null;
}

/** A code review of an existing change: a Code review task, or an Auto task the manager planned as one. */
export function isCodeReview(task: Pick<Task, "kind" | "review">): boolean {
  return task.kind === "review" || Boolean(task.review);
}

/** Stages whose deliverable is a document (design doc or other documentation) rather than code. */
export function isDocStage(kind: StageKind): boolean {
  return kind === "design" || kind === "document";
}

/** Agent that writes each round's changes (in the testing stage: the fixer). */
export function authorRoleFor(stage: StageKind): AgentRole {
  switch (stage) {
    case "design":
      return "designer";
    case "document":
      return "writer";
    case "testing":
      return "fixer";
    default:
      return "coder";
  }
}

/** Agent that addresses review comments: a dedicated resolver for code, the fixer for test failures, the document's author otherwise. */
export function resolverRoleFor(stage: StageKind): AgentRole {
  return stage === "coding" ? "resolver" : authorRoleFor(stage);
}

/** Agent that checks each round (in the testing stage: the executor, which runs and verifies the tests). */
export function reviewerRoleFor(stage: StageKind): AgentRole {
  switch (stage) {
    case "design":
      return "design-reviewer";
    case "document":
      return "doc-reviewer";
    case "testing":
      return "executor";
    default:
      return "code-reviewer";
  }
}

export function isReviewerRole(role: AgentRole): boolean {
  return role === "design-reviewer" || role === "code-reviewer" || role === "doc-reviewer" || isCodeReviewRole(role);
}

/** The two reviewers of a code review task. */
export const CODE_REVIEW_ROLES: readonly AgentRole[] = ["lead-reviewer", "peer-reviewer"];

export function isCodeReviewRole(role: AgentRole): boolean {
  return role === "lead-reviewer" || role === "peer-reviewer";
}

/** Agents that work in a checkout pinned to a commit (no branch of their own): reviewers, the executor and the planner. */
export function worksDetached(role: AgentRole): boolean {
  return isReviewerRole(role) || role === "executor" || role === "planner";
}

/** Sub-agents that run the given stages, in workflow order. */
export function rolesForStages(stages: readonly StageKind[]): AgentRole[] {
  const roles: AgentRole[] = [];
  for (const stage of stages) {
    const ordered = stage === "testing" ? ["executor", "fixer"] as AgentRole[] : [authorRoleFor(stage), reviewerRoleFor(stage), resolverRoleFor(stage)];
    for (const role of ordered) {
      if (!roles.includes(role)) roles.push(role);
    }
  }
  return roles;
}

/** Sub-agents a task of the given kind uses, in workflow order (Auto tasks start with the manager's planner). */
export function rolesFor(kind: TaskKind): AgentRole[] {
  if (kind === "review") return [...CODE_REVIEW_ROLES];
  return kind === "auto" ? ["planner"] : rolesForStages(stagesFor(kind));
}

export const ROLE_LABELS: Record<AgentRole, string> = {
  planner: "Planner",
  designer: "Designer",
  "design-reviewer": "Design reviewer",
  writer: "Technical writer",
  "doc-reviewer": "Doc reviewer",
  coder: "Coder",
  resolver: "Comment resolver",
  "code-reviewer": "Code reviewer",
  executor: "Test executor",
  fixer: "Test fixer",
  "lead-reviewer": "Lead reviewer",
  "peer-reviewer": "Peer reviewer",
  retro: "Retrospective agent",
};

export const ACTIVE_STATUSES: readonly TaskStatus[] = ["queued", "running", "needs-input"];
