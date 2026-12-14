import {
  TurnTimeoutError,
  type AgentDriver,
  type AgentHandle,
  type AgentObserver,
  type CodeReviewTool,
  type PlanSubmissionInput,
  type ReviewSubmissionInput,
  type SubmitChannel,
  type TestRunSubmissionInput,
  type TurnResult,
  type UserQuestion,
  type WorkSubmissionInput,
} from "../agents/driver.ts";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import {
  authorPrompt,
  changePlannerPrompt,
  executionPrompt,
  MAX_INLINE_DIFF,
  NUDGE_PLAN,
  NUDGE_REVIEW,
  NUDGE_TEST,
  NUDGE_WORK,
  plannerPrompt,
  recoveryPrompt,
  restartNote,
  reviewPrompt,
  systemPromptFor,
  unitTestFailurePrompt,
  type DesignContext,
} from "../agents/prompts.ts";
import { findingsPrompt, finalPrompt, MAX_REVIEW_DIFF, nudgeFor, positionsPrompt, signoffPrompt, type ReviewTurnBase } from "../agents/reviewPrompts.ts";
import type { ResolvedReviewTarget } from "../review/target.ts";
import { evaluatePermission } from "../agents/policy.ts";
import {
  assignmentText,
  availableSkillsForRole,
  MAX_RELATED_REPOS,
  relatedRepoViews,
  relatedSummary,
  requiredRepoSkills,
  roleGuidance,
  skillRootsIn,
  skillsForRole,
  type HubSkills,
  type RelatedRepoView,
  type RelatedSkill,
  type RepoIdentity,
  type RequiredSkill,
} from "../context.ts";
import { DOC_EXTENSIONS, documentProblem, formatOfPath, isDocumentPath, placeholderProblem, renderDocTemplate, type DocTemplates } from "../docs.ts";
import type { AgentWorkspace, TaskWorkspace } from "../git.ts";
import {
  curate,
  defaultReviewBody,
  fallbackFinal,
  fallbackFindings,
  fallbackRevision,
  fallbackSignoff,
  finalAsInput,
  nextCommentNumber,
  normalizeFinal,
  normalizeFindings,
  normalizePositions,
  normalizeSignoff,
  reviseCurated,
  revisionChanges,
  toFinalReview,
  workingCopyBasis,
  type CarriedComment,
  type FinalInput,
  type FindingsInput,
  type PositionsInput,
  type RevisionChanges,
  type SignoffInput,
} from "../review/discussion.ts";
import {
  authorRoleFor,
  CODE_REVIEW_ROLES,
  isCodeReview,
  isCodeReviewRole,
  isDocStage,
  isReviewerRole,
  resolverRoleFor,
  reviewerRoleFor,
  ROLE_LABELS,
  rolesForStages,
  stageKindsOf,
  type AgentInfo,
  type AgentRole,
  type AgentStatus,
  type AuthorSubmission,
  type ChangeRequest,
  type CodeReview,
  type CuratedComment,
  type DocumentSnapshot,
  type NewCommEntry,
  type NewTaskEvent,
  type Phase,
  type ReviewComment,
  type ReviewerComment,
  type ReviewerEntry,
  type ReviewPhase,
  type PlannedReview,
  type RelatedRepo,
  type ReviewTarget,
  type ReviewRound,
  type ReviewSubmission,
  type Round,
  type Settings,
  type Stage,
  type StageKind,
  type Task,
  type TestRunInfo,
  type UnitTestCheck,
} from "../types.ts";
import { BUILD_ENVIRONMENT, runShellCommand, type CommandRunner } from "../shell.ts";
import { CancelledError, errorMessage, firstLine, nowIso, settledWithin, slugify, truncate } from "../util.ts";
import {
  applyChangePlan,
  defaultChangeStage,
  describeChange,
  foldIntoPlan,
  normalizeChangePlan,
  pendingChangeRequests,
  STAGE_TITLES,
  type ChangeDecision,
} from "./changes.ts";
import {
  fallbackReview,
  fallbackTestRun,
  heuristicPlan,
  mergeWork,
  missingCommandFile,
  normalizePlan,
  normalizeRelatedRepos,
  normalizeReview,
  normalizeTestRun,
  normalizeWork,
  reviewRequestIn,
  severityForCategory,
} from "./submissions.ts";

/** Side effects the engine needs from its host (persistence, live updates, user prompts). */
export interface EngineHooks {
  readonly signal: AbortSignal;
  emit(event: NewTaskEvent): void;
  update(): void;
  observer(role: AgentRole, stage?: StageKind): AgentObserver;
  askUser(role: AgentRole, question: UserQuestion): Promise<string>;
  saveArtifact(name: string, content: string): Promise<void>;
  readArtifact(name: string): Promise<string | null>;
  trackSession(role: AgentRole, sessionId: string): void;
  /** Mutates the live state of a sub-agent (created on first use) and publishes it. */
  agent(role: AgentRole, mutate: (agent: AgentInfo) => void): void;
  /** Records a message between the manager and a sub-agent (assignments, submissions, verdicts...). */
  comm(entry: NewCommEntry): void;
}

export interface EngineOptions {
  driver: AgentDriver;
  workspace: TaskWorkspace;
  settings: Pick<Settings, "designDocDir" | "documentDir" | "docFormat" | "turnTimeoutMinutes" | "stuckAgentMinutes" | "cleanupWorktrees">;
  hooks: EngineHooks;
  hubSkills?: HubSkills;
  docTemplates?: DocTemplates | null;
  /** Runs the coding agents' unit test commands when the manager verifies them (default: the real shell). */
  runCommand?: CommandRunner;
  /**
   * One unit-test verification at a time on the task's repository, across tasks: test runs of different tasks
   * may still share ports, databases or fixed paths outside their worktrees.
   */
  testRuns?: { busy(): boolean; run<T>(work: () => Promise<T>): Promise<T> };
  /**
   * Code reviews the manager plans for Auto tasks: `resolve` finds the change to review (fetching a pull request);
   * `adopt` points the task at it (its branch, base and repository context) and returns the reviewers' workspace.
   */
  codeReviews?: {
    resolve(target: string, base?: string): Promise<ResolvedReviewTarget>;
    adopt(resolved: ResolvedReviewTarget): Promise<TaskWorkspace>;
  };
  /**
   * The other repositories registered in the hub, which a task may concern besides its own (see {@link RelatedRepo}):
   * `candidates` lists them for the manager's planner, `relate` reads the guidance of those it names, and `folder` is
   * where one is on this machine (from the hub's registry).
   */
  repos?: {
    candidates(): RepoIdentity[];
    relate(ids: readonly string[]): Promise<RelatedRepo[]>;
    folder(id: string): string | null;
  };
}

interface ActiveAgent {
  role: AgentRole;
  stageKind: StageKind | undefined;
  workingDirectory: string;
  handle: AgentHandle;
  /** Set while a turn is in flight: interrupts it so the manager can recover the agent. */
  interrupt?: (reason: string) => void;
  /** Rebuilds the current assignment with full context, for a fresh session that replaces a stuck one. */
  restartPrompt?: () => Promise<string>;
  /** Code review reviewers: the submit tool the current turn asks for (named in recovery prompts). */
  tool?: CodeReviewTool;
}

/** What a code review reviewer's current turn must submit, and how the submission is validated. */
interface ReviewStep {
  tool: CodeReviewTool;
  normalize: (input: unknown) => unknown;
}

/** One agent session's repository skills: those it must load and the skills it loaded (a fresh session starts over). */
interface SkillCheck {
  required: RequiredSkill[];
  loaded: Set<string>;
  /** Tool calls that load a skill, until they finish. */
  loading: Map<string, string>;
  /** The agent was sent back once to load the missing skills. */
  reminded: boolean;
  /** It submitted again without them: accepted, and not checked again in this session. */
  waived: boolean;
}

const REVIEW_TOOLS: Record<ReviewPhase, CodeReviewTool> = {
  findings: "submit_findings",
  positions: "submit_positions",
  final: "submit_final_review",
  signoff: "submit_signoff",
};
const REVIEW_PHASES: Record<ReviewPhase, Phase> = { findings: "reviewing", positions: "discussing", final: "consolidating", signoff: "consolidating" };
const COMMENT_PREFIXES: Partial<Record<AgentRole, string>> = { "lead-reviewer": "L", "peer-reviewer": "P" };

type AuthorWork = { input: WorkSubmissionInput; fallback: boolean };

/** The manager's run of a round's unit test commands; on failure, the command that failed and how. */
interface UnitTestRun {
  passed: boolean;
  command: string;
  problem: string;
  output: string;
  durationMs: number;
  exitCode: number | null;
  stopped?: UnitTestCheck["stopped"];
  /** Commands that failed once and passed when run again. */
  flaky?: string[];
}

const MAX_SUBMIT_NUDGES = 2;
/** Recoveries per turn: interrupt and continue, then fresh sessions; after that the task fails (Retry resumes it). */
export const MAX_RECOVERIES = 3;
/** How long a stuck session gets to let go of its turn (abort, disconnect) before the manager moves on. */
const STOP_GRACE_MS = 30_000;
/** Times failing unit tests go back to the coding agent before the round goes to review anyway (flagged). */
export const MAX_TEST_FIX_ATTEMPTS = 3;
const MAX_ROUND_DIFF_BYTES = 60_000;
const CO_AUTHOR = "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>";
const COMMENT_PREFIX: Record<StageKind, string> = { design: "D", document: "W", coding: "C", testing: "T" };

export const STAGE_LABELS: Record<StageKind, string> = { design: "Design", document: "Document", coding: "Coding", testing: "Execute & verify" };

/** A sub-agent stayed stuck, or its session kept failing, through every recovery. */
export class AgentUnrecoverableError extends Error {
  readonly reason: string;
  constructor(role: AgentRole, reason: string) {
    super(
      `${ROLE_LABELS[role]} could not be recovered after ${MAX_RECOVERIES} attempts; last problem: ${reason}. Retry the task to resume from the last completed step.`,
    );
    this.name = "AgentUnrecoverableError";
    this.reason = reason;
  }
}

export function modelFor(task: Pick<Task, "authorModel" | "reviewerModel" | "resolverModel" | "managerModel" | "peerReviewerModel">, role: AgentRole): string {
  if (role === "planner") return task.managerModel || task.authorModel;
  if (role === "peer-reviewer") return task.peerReviewerModel || task.authorModel;
  // The executor verifies the fixer's work, so it gets the reviewer model (a second opinion).
  if (isReviewerRole(role) || role === "executor") return task.reviewerModel;
  if (role === "resolver" || role === "fixer") return task.resolverModel || task.authorModel;
  return task.authorModel;
}

/**
 * Runs a task's stages. Auto tasks start with the manager's planner, which decides the stages (and so
 * the sub-agents). Each stage is a loop between sub-agents that each work in their own place: authors
 * on their own branch, reviewers and the test executor in a worktree pinned to the commit under
 * review/test. After each author round the hub commits and fast-forwards the task branch; open review
 * comments go to the comment resolver (code), test failures to the test fixer, and document comments
 * back to the author, until the reviewer approves or the tests pass.
 */
export class WorkflowEngine {
  private readonly task: Task;
  private readonly options: EngineOptions;
  private readonly agents = new Map<AgentRole, ActiveAgent>();
  private pendingWork: WorkSubmissionInput | null = null;
  private pendingReview: ReviewSubmissionInput | null = null;
  private pendingTest: TestRunSubmissionInput | null = null;
  private pendingPlan: PlanSubmissionInput | null = null;
  private expectedCommentIds: string[] = [];
  /** A resubmission after failing unit tests need not repeat comment responses. */
  private partialResponses = false;
  /** The round under review failed the unit-test gate, so it cannot be approved. */
  private unitTestsFailing = false;
  private currentAuthorWorkspace: AgentWorkspace | null = null;
  /** Template content the current document was seeded with (to detect an unmodified template). */
  private seededDoc: string | null = null;
  /**
   * Each author's current round: the files it wrote with its file tools, when the round started, and what the hub
   * already asked it once (about ignored files, about unit test commands) - a second submission is accepted.
   */
  private readonly authorRounds = new Map<AgentRole, { files: Set<string>; since: number; askedAboutIgnored?: boolean; askedAboutCommands?: boolean }>();
  /** Code review reviewers work in parallel: what each one's current turn must submit, and what it submitted. */
  private readonly reviewSteps = new Map<AgentRole, ReviewStep>();
  private readonly reviewSubmissions = new Map<AgentRole, unknown>();
  /** The change a planned code review reviews, found when the planner submitted its plan. */
  private plannedReview: ResolvedReviewTarget | null = null;
  /** The request reads as a review of a named change, but also asks for more: the planner must confirm a non-review plan. */
  private reviewRequest: { target: string; base?: string } | null = null;
  private reviewRequestChallenged = false;
  /** While the manager re-plans the task for change requests: its validated decision once the planner submits. */
  private replanning = false;
  private pendingChange: ChangeDecision | null = null;
  /** The guidance of the repositories the planner's accepted plan names in `related_repos` that the task did not concern yet. */
  private pendingRelated: RelatedRepo[] = [];
  private readonly skillChecks = new Map<AgentRole, SkillCheck>();

  constructor(task: Task, options: EngineOptions) {
    this.task = task;
    this.options = options;
  }

  async run(): Promise<void> {
    if (this.task.kind === "auto" && !this.task.plan) await this.plan();
    else if (pendingChangeRequests(this.task).length) await this.replan();
    // A Code review task, or an Auto task the manager planned as a code review: the two reviewers, no stages.
    if (isCodeReview(this.task)) {
      await this.runCodeReview();
      return;
    }
    const kinds = stageKindsOf(this.task);
    for (const kind of kinds) {
      if (!this.task.stages.some((stage) => stage.kind === kind)) {
        this.task.stages.push({ kind, status: "pending", rounds: [], nextCommentNumber: 1 });
      }
    }
    const start = this.resumeIndex(kinds);
    const startHead = await this.options.workspace.taskHead();
    let notRun: StageKind[] = [];
    for (let index = start; index < kinds.length; index++) {
      this.throwIfAborted();
      const stage = this.stage(kinds[index]!);
      // The tests run on approved code only: they (and the stages after them) wait until the coding stage is approved,
      // whatever an earlier run of them found.
      if (stage.kind === "testing" && this.codingNotApproved(kinds)) {
        notRun = kinds.slice(index);
        const text = `The coding stage is not approved, so the tests do not run: they wait for approved code. Continue the review loop (or request changes) to finish the coding stage; the tests then run.`;
        this.options.hooks.emit({ type: "warning", stage: "testing", text });
        this.options.hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", stage: "testing", text: "Not running the tests: the coding stage is not approved; they wait for approved code" });
        break;
      }
      // A later stage that already ran (the first one is being continued): its tests run again when this run changed the
      // code; a stage that is not approved continues its review loop; an approved one has nothing new to do.
      if (index > start && (stage.status === "approved" || stage.status === "not-approved")) {
        if (stage.kind === "testing" && (await this.options.workspace.taskHead()) !== startHead) stage.rerun = true;
        else if (stage.status === "approved") continue;
      }
      const previous = index > 0 ? this.stage(kinds[index - 1]!) : undefined;
      if (previous?.status === "not-approved") {
        this.options.hooks.emit({
          type: "warning",
          text: previous.unverified
            ? `The tests could not verify the change (${previous.unverified.reason === "blocked" ? "the run was blocked" : "only the environment failed"}); continuing with the latest version.`
            : `${STAGE_LABELS[previous.kind]} stage was not approved within its round budget; continuing with the latest version.`,
        });
      }
      await this.runStage(stage);
    }
    await this.finalize(notRun);
  }

  /** The task has a coding stage, and its reviewer has not approved it (it ran out of review rounds). */
  private codingNotApproved(kinds: readonly StageKind[]): boolean {
    return kinds.includes("coding") && this.stage("coding").status === "not-approved";
  }

  /** Interrupts in-flight agent turns (used when the task is cancelled or the hub shuts down). */
  async abortAgents(): Promise<void> {
    await Promise.all([...this.agents.values()].map((agent) => agent.handle.abort()));
  }

  /**
   * Called by the manager's monitor when a working agent shows no sign of life: interrupts its turn so
   * `send` can recover it. False when the agent has no turn in flight.
   */
  recover(role: AgentRole, reason: string): boolean {
    const agent = this.agents.get(role);
    if (!agent?.interrupt || this.options.hooks.signal.aborted) return false;
    agent.interrupt(reason);
    agent.interrupt = undefined;
    return true;
  }

  /**
   * The manager plans an Auto task: its planner reads the request and the repository and decides which
   * stages (and so which sub-agents) to create, with an assignment for each. A request that names a pull
   * request or branch to review, and asks for nothing else, goes straight to the two code reviewers.
   */
  private async plan(): Promise<void> {
    const { hooks, workspace } = this.options;
    const task = this.task;
    const role: AgentRole = "planner";
    const reviewRequest = this.options.codeReviews ? reviewRequestIn(task.description) : null;
    // With change requests waiting, the planner reads them all before anything is decided.
    if (reviewRequest?.direct && !pendingChangeRequests(task).length) {
      await this.assignReview(reviewRequest);
      return;
    }
    this.reviewRequest = reviewRequest;
    this.reviewRequestChallenged = false;
    this.setPhase(undefined, "planning", 0);
    hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", text: "Planning: reading the request and the repository to decide which sub-agents to create" });
    let status: AgentStatus = "done";
    try {
      const ws = await workspace.prepareReviewer(role, workspace.baseSha);
      const agent = await this.agentFor(role, undefined, ws.path);
      hooks.agent(role, (info) => {
        info.status = "working";
        info.workspace = ws.path;
        info.workspaceRemoved = false;
        info.branch = null;
        info.assignment = assignmentFor(role, 0, 0);
      });
      hooks.comm({ from: "manager", to: role, kind: "assign", text: "Plan the task: choose the sub-agent teams to create and write their assignments" });
      this.pendingPlan = null;
      this.plannedReview = null;
      this.pendingRelated = [];
      const prompt = plannerPrompt(task, task.context, this.options.repos?.candidates() ?? []);
      let result: TurnResult = {};
      let lost: AgentUnrecoverableError | null = null;
      try {
        result = await this.send(agent, prompt, async () => prompt);
        for (let nudge = 0; !this.submittedPlan() && nudge < MAX_SUBMIT_NUDGES; nudge++) {
          this.throwIfAborted();
          hooks.emit({ type: "warning", role, text: "Planner ended its turn without calling submit_plan; asking it to submit." });
          hooks.comm({ from: "manager", to: role, kind: "nudge", text: "Your turn ended without submit_plan - submit the plan" });
          result = await this.send(agent, NUDGE_PLAN);
        }
      } catch (error) {
        // The manager can still plan without its planner: fall back to the stages the request names.
        if (!(error instanceof AgentUnrecoverableError)) throw error;
        lost = error;
        status = "failed";
      }
      this.throwIfAborted();
      let plan = this.submittedPlan();
      let resolved: ResolvedReviewTarget | null = plan ? this.plannedReview : null;
      const fallback = !plan;
      if (!plan) {
        hooks.emit({
          type: "warning",
          role,
          text: lost
            ? `The planner could not be recovered (${lost.reason}); choosing stages from the request.`
            : `Planner never called submit_plan (last message: ${truncate(firstLine(result.lastMessage ?? ""), 200) || "none"}); choosing stages from the request.`,
        });
        plan = heuristicPlan(task.description);
      }
      if (plan.review) {
        // A code review: the hub fetches the change, and the task becomes that review (the two reviewers, no stages).
        if (!resolved) {
          try {
            resolved = await this.resolvePlannedReview(plan.review);
          } catch (error) {
            throw new Error(`The request asks to review ${plan.review.target}, but the hub cannot find it: ${errorMessage(error)}`);
          }
        }
        this.options.workspace = await this.options.codeReviews!.adopt(resolved);
      }
      task.plan = {
        stages: plan.stages,
        rationale: plan.rationale,
        instructions: plan.instructions,
        briefing: plan.briefing,
        ...(plan.skills ? { skills: plan.skills } : {}),
        ...(plan.relatedRepos?.length ? { relatedRepos: plan.relatedRepos } : {}),
        ...(plan.review ? { review: plan.review } : {}),
        fallback: fallback || undefined,
        plannedAt: nowIso(),
      };
      if (!fallback) this.addRelated(this.pendingRelated);
      task.stages = plan.stages.map((kind) => ({ kind, status: "pending", rounds: [], nextCommentNumber: 1 }));
      this.announcePlan(role);
      const early = pendingChangeRequests(task);
      if (early.length) foldIntoPlan(task, early, nowIso());
    } catch (error) {
      status = hooks.signal.aborted || error instanceof CancelledError ? "cancelled" : "failed";
      throw error;
    } finally {
      await this.releaseAgent(role, status);
      hooks.update();
    }
  }

  /**
   * The request names a pull request or branch to review and asks for nothing else: no planning is needed. The
   * manager fetches the change and assigns the lead and the peer reviewer; the task becomes that code review.
   */
  private async assignReview(request: { target: string; base?: string }): Promise<void> {
    const { hooks } = this.options;
    const task = this.task;
    this.setPhase(undefined, "planning", 0);
    hooks.comm({
      from: "manager",
      to: "manager",
      kind: "lifecycle",
      text: `The request asks to review ${request.target}: fetching it and assigning the code review team (no planning needed)`,
    });
    const review: PlannedReview = { target: request.target, ...(request.base ? { base: request.base } : {}) };
    let resolved: ResolvedReviewTarget;
    try {
      resolved = await this.resolvePlannedReview(review);
    } catch (error) {
      throw new Error(`The request asks to review ${request.target}, but the hub cannot find it: ${errorMessage(error)}`);
    }
    this.throwIfAborted();
    this.options.workspace = await this.options.codeReviews!.adopt(resolved);
    task.plan = {
      stages: [],
      rationale: `The request asks to review ${reviewedChange(resolved.target)}, so the manager assigned the code review team directly: a lead and a peer reviewer review the change independently, discuss each other's findings and agree on the final review for you to curate and publish.`,
      instructions: {},
      review,
      direct: true,
      plannedAt: nowIso(),
    };
    task.stages = [];
    this.announcePlan("manager");
    const early = pendingChangeRequests(task);
    if (early.length) foldIntoPlan(task, early, nowIso());
    hooks.update();
  }

  /** Reports the plan: the timeline, the manager's log and the sub-agents it creates. */
  private announcePlan(from: AgentRole | "manager"): void {
    const { hooks } = this.options;
    const task = this.task;
    const plan = task.plan!;
    const flow = task.review ? `Code review of ${reviewedChange(task.review.target)}` : plan.stages.map((kind) => STAGE_LABELS[kind]).join(" → ");
    hooks.emit({ type: "info", ...(from === "manager" ? {} : { role: from }), text: `Manager's plan: ${flow}. ${plan.rationale}`, data: { plan } });
    hooks.comm({ from, to: "manager", kind: "plan", text: `Plan: ${flow} - ${truncate(plan.rationale, 240)}` });
    // The resolver and the fixer only start when a review requests changes or a test run fails.
    const team = task.review ? [...CODE_REVIEW_ROLES] : rolesForStages(plan.stages);
    const onDemand: AgentRole[] = team.filter((candidate) => candidate === "resolver" || candidate === "fixer");
    hooks.comm({
      from: "manager",
      to: "manager",
      kind: "lifecycle",
      text: `Creating sub-agents: ${team.filter((candidate) => !onDemand.includes(candidate)).map((candidate) => ROLE_LABELS[candidate]).join(", ")}${onDemand.length ? `; on demand: ${onDemand.map((candidate) => ROLE_LABELS[candidate]).join(", ")}` : ""}`,
    });
  }

  private stage(kind: StageKind): Stage {
    const stage = this.task.stages.find((candidate) => candidate.kind === kind);
    if (!stage) throw new Error(`Stage ${kind} missing`);
    return stage;
  }

  /**
   * The manager re-evaluates the task for the user's change requests: its planner reads where the task stands and the
   * requests, then decides which teams handle them - the stage that revises its work, new stages (e.g. coding for a
   * finished design), unfinished stages the requests make unnecessary - and the task type follows its stages. When it
   * cannot (the planner fails or never submits), the requests go to the latest stage that has work.
   */
  private async replan(): Promise<void> {
    const { hooks, workspace } = this.options;
    const task = this.task;
    const requests = pendingChangeRequests(task);
    const ids = requests.map((request) => request.id).join(", ");
    const role: AgentRole = "planner";
    this.setPhase(undefined, "planning", 0);
    hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", text: `Re-evaluating the task for change request ${ids}: which teams handle it` });
    let status: AgentStatus = "done";
    let problem = "";
    this.pendingChange = null;
    this.pendingRelated = [];
    try {
      const head = await workspace.taskHead();
      const ws = await workspace.prepareReviewer(role, head);
      const agent = await this.agentFor(role, undefined, ws.path);
      hooks.agent(role, (info) => {
        info.status = "working";
        info.workspace = ws.path;
        info.workspaceRemoved = false;
        info.branch = null;
        info.assignment = `Re-evaluating the task for change request ${ids}`;
      });
      hooks.comm({ from: "manager", to: role, kind: "assign", text: `Re-plan the task for change request ${ids}: decide which teams handle it and write their assignments` });
      const prompt = changePlannerPrompt(
        task,
        requests,
        task.context,
        {
          head,
          commits: await workspace.commitCount(workspace.baseSha, head),
          shortStat: await workspace.shortStat(workspace.baseSha, head),
        },
        this.options.repos?.candidates() ?? [],
      );
      this.replanning = true;
      let result: TurnResult = {};
      try {
        result = await this.send(agent, prompt, async () => prompt);
        for (let nudge = 0; !this.submittedChange() && nudge < MAX_SUBMIT_NUDGES; nudge++) {
          this.throwIfAborted();
          hooks.emit({ type: "warning", role, text: "Planner ended its turn without calling submit_plan; asking it to submit." });
          hooks.comm({ from: "manager", to: role, kind: "nudge", text: "Your turn ended without submit_plan - submit the plan" });
          result = await this.send(agent, NUDGE_PLAN);
        }
      } catch (error) {
        // The manager can still route the requests without its planner: to the latest stage.
        if (!(error instanceof AgentUnrecoverableError)) throw error;
        problem = `the planner could not be recovered: ${error.reason}`;
        status = "failed";
      }
      this.throwIfAborted();
      if (!this.submittedChange() && !problem) problem = `the planner never called submit_plan; last message: ${truncate(firstLine(result.lastMessage ?? ""), 200) || "none"}`;
    } catch (error) {
      status = hooks.signal.aborted || error instanceof CancelledError ? "cancelled" : "failed";
      throw error;
    } finally {
      this.replanning = false;
      await this.releaseAgent(role, status);
    }

    let decision = this.submittedChange();
    if (!decision) {
      const target = defaultChangeStage(task);
      decision = {
        stages: stageKindsOf(task),
        ...(target ? { changeStage: target } : {}),
        instructions: {},
        rationale: `The manager could not re-plan the task (${problem}), so the change goes to the ${target ? `${STAGE_TITLES[target]} stage` : "remaining stages"}.`,
        routing: "manager",
        fallback: true,
      };
      hooks.emit({ type: "warning", text: decision.rationale });
    }
    const applied = applyChangePlan(task, requests, decision, nowIso());
    if (!decision.fallback) this.addRelated(this.pendingRelated);
    const flow = describeChange(applied);
    hooks.emit({
      type: "info",
      ...(decision.fallback ? {} : { role }),
      text: `Manager's re-plan for ${ids}: ${flow}. ${decision.fallback ? "" : decision.rationale}`.trim(),
      data: { changePlan: requests[0]?.plan },
    });
    hooks.comm({ from: decision.fallback ? "manager" : role, to: "manager", kind: "plan", text: `Re-plan for ${ids}: ${flow} - ${truncate(decision.rationale, 240)}` });
    if (applied.added.length) {
      const team = rolesForStages(applied.added);
      const onDemand: AgentRole[] = team.filter((candidate) => candidate === "resolver" || candidate === "fixer");
      hooks.comm({
        from: "manager",
        to: "manager",
        kind: "lifecycle",
        text: `Creating sub-agents: ${team.filter((candidate) => !onDemand.includes(candidate)).map((candidate) => ROLE_LABELS[candidate]).join(", ")}${onDemand.length ? `; on demand: ${onDemand.map((candidate) => ROLE_LABELS[candidate]).join(", ")}` : ""}`,
      });
    }
    hooks.update();
  }

  // ---- Code review tasks -------------------------------------------------------------------------

  /**
   * Two reviewers, usually on different models, review someone else's change: each reviews it on its own (in
   * parallel), then each responds to the other's comments and revises its own (in parallel), then the lead
   * reviewer writes the final review and the peer reviewer signs off on it or objects - the lead revises until
   * the peer agrees or the round budget runs out. Every step is recorded, so a retry resumes where it stopped.
   */
  private async runCodeReview(): Promise<void> {
    const { hooks, workspace } = this.options;
    const task = this.task;
    const review = task.review;
    if (!review) throw new Error("This code review task has no change to review; create it again.");
    const head = review.target.headSha;
    const base = workspace.baseSha;
    review.files ??= await workspace.numstat(base, head);
    review.shortStat ??= await workspace.shortStat(base, head);
    review.commits ??= await workspace.commitCount(base, head);
    const change = { stat: await workspace.diffStat(base, head), diff: await workspace.diff(base, head, MAX_REVIEW_DIFF) };
    const what = reviewedChange(review.target);
    hooks.comm({
      from: "manager",
      to: "manager",
      kind: "lifecycle",
      text: `Code review of ${what} (${review.shortStat || "no changes"}): ${ROLE_LABELS["lead-reviewer"]} on ${modelFor(task, "lead-reviewer")} and ${ROLE_LABELS["peer-reviewer"]} on ${modelFor(task, "peer-reviewer")} review it independently, discuss each other's findings, then agree on the final review`,
    });
    hooks.update();

    const budget = Math.max(1, task.roundsBudget ?? task.maxRounds);
    // The user's change requests this run handles: the final review answers them, and a finished review is revised for them.
    const requests = (task.changeRequests ?? []).filter((request) => request.attempt === task.attempt && !request.review).map((request) => request.id);
    let status: AgentStatus = "done";
    try {
      for (const phase of ["findings", "positions"] as const) {
        const round = review.rounds.find((candidate) => candidate.phase === phase) ?? this.openReviewRound(review, phase);
        const missing = CODE_REVIEW_ROLES.filter((role) => !round.entries.some((entry) => entry.role === role));
        if (!missing.length) continue;
        this.setPhase(undefined, REVIEW_PHASES[phase], round.n);
        // Both reviewers work at the same time; a reviewer that finished keeps its entry when the other fails.
        const results = await Promise.allSettled(missing.map((role) => this.codeReviewTurn(role, round, change)));
        const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failure) throw failure.reason;
      }
      let finals = review.rounds.filter((round) => round.phase === "final" && round.attempt === task.attempt && round.entries.length).length;
      // The lead writes a final review for the requests first, unless an earlier run did before it stopped - from the
      // review as the user still has it: a revision written before the user changed the review is written again.
      const basis = requests.length && review.curated ? workingCopyBasis(review.curated) : undefined;
      const written = review.rounds.findLast((round) => round.phase === "final" && round.entries.length && sameIds(round.requests, requests));
      let revise = requests.length > 0 && (!written || written.basis !== basis);
      if (revise && written) {
        const text = `The user changed the review since the lead reviewer revised it for ${requests.join(", ")}: the lead reviewer revises it again, from the review as the user has it now.`;
        hooks.emit({ type: "info", text });
        hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", text });
      }
      for (;;) {
        this.throwIfAborted();
        const last = review.rounds.at(-1)!;
        if (!revise) {
          if (last.phase === "final" && last.entries.length) {
            const round = this.openReviewRound(review, "signoff", last.requests);
            this.setPhase(undefined, REVIEW_PHASES.signoff, round.n);
            await this.codeReviewTurn("peer-reviewer", round, change);
            continue;
          }
          if (last.phase === "signoff" && last.entries.length) {
            const signoff = last.entries[0]!.signoff!;
            if (signoff.agreed || !signoff.objections.length) break;
            if (finals >= budget) {
              const text = `The peer reviewer still objects after ${finals} final review round(s); its objections are shown with the comments for you to decide.`;
              hooks.emit({ type: "warning", round: last.n, text });
              hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", round: last.n, text });
              break;
            }
          }
        }
        const unfinishedSignoff = !revise && last.phase === "signoff" && !last.entries.length;
        const round = unfinishedSignoff ? last : this.openReviewRound(review, "final", requests, basis);
        const role: AgentRole = unfinishedSignoff ? "peer-reviewer" : "lead-reviewer";
        this.setPhase(undefined, REVIEW_PHASES[round.phase], round.n);
        await this.codeReviewTurn(role, round, change);
        if (!unfinishedSignoff) {
          finals++;
          revise = false;
        }
      }
    } catch (error) {
      status = hooks.signal.aborted || error instanceof CancelledError ? "cancelled" : "failed";
      throw error;
    } finally {
      for (const role of CODE_REVIEW_ROLES) await this.releaseAgent(role, status);
      hooks.update();
    }
    await this.finalizeCodeReview();
  }

  /**
   * The round a step runs in: the last round when none of its reviewers submitted yet (an unstarted step, also of
   * another kind), otherwise a new one. `requests`: the user's change requests the step handles; `basis`: the working
   * copy a revision is written from.
   */
  private openReviewRound(review: CodeReview, phase: ReviewPhase, requests: readonly string[] = [], basis?: string): ReviewRound {
    const last = review.rounds.at(-1);
    if (last && !last.entries.length) {
      last.phase = phase;
      last.attempt = this.task.attempt;
      last.startedAt = nowIso();
      if (requests.length) last.requests = [...requests];
      else delete last.requests;
      if (basis) last.basis = basis;
      else delete last.basis;
      return last;
    }
    const round: ReviewRound = {
      n: review.rounds.length + 1,
      phase,
      attempt: this.task.attempt,
      startedAt: nowIso(),
      entries: [],
      ...(requests.length ? { requests: [...requests] } : {}),
      ...(basis ? { basis } : {}),
    };
    review.rounds.push(round);
    return round;
  }

  /** One reviewer's turn in a discussion round: prompt, wait for its submit tool (nudging it), record the result. */
  private async codeReviewTurn(role: AgentRole, round: ReviewRound, change: ReviewTurnBase["change"]): Promise<void> {
    const { hooks, workspace } = this.options;
    const task = this.task;
    const review = task.review!;
    const phase = round.phase;
    const tool = REVIEW_TOOLS[phase];
    const prefix = COMMENT_PREFIXES[role]!;
    const otherRole: AgentRole = role === "lead-reviewer" ? "peer-reviewer" : "lead-reviewer";
    const otherPrefix = COMMENT_PREFIXES[otherRole]!;
    const ws = await workspace.prepareReviewer(role, review.target.headSha);
    const fresh = !this.agents.has(role);
    const agent = await this.agentFor(role, undefined, ws.path);
    agent.tool = tool;
    // What the reviewer is shown, fixed for the turn: the other reviewer may change its comments meanwhile.
    const own = review.comments.filter((comment) => comment.id.startsWith(prefix) && !comment.withdrawn);
    const theirs = review.comments.filter((comment) => comment.id.startsWith(otherPrefix) && !comment.withdrawn);
    const previousFinalRound = [...review.rounds].reverse().find((candidate) => candidate.n < round.n && candidate.phase === "final" && candidate.entries.length);
    const previousFinal = previousFinalRound?.entries[0]?.final;
    const lastSignoff = [...review.rounds].reverse().find((candidate) => candidate.n < round.n && candidate.phase === "signoff" && candidate.entries.length)?.entries[0]?.signoff;
    // The user's change requests this round handles. A finished review is revised for them, starting from the review
    // as the user has it (their working copy); the earlier versions of this revision are those of the same requests,
    // written from the same working copy.
    const requests = (round.requests ?? []).map((requestId) => task.changeRequests?.find((request) => request.id === requestId)).filter((request): request is ChangeRequest => Boolean(request));
    const requestIds = requests.map((request) => request.id);
    const workingCopy = requests.length ? review.curated : undefined;
    const sameRequests = Boolean(previousFinalRound && requests.length && sameIds(previousFinalRound.requests, round.requests) && previousFinalRound.basis === round.basis);
    const revising = phase === "final" && Boolean(workingCopy) && !sameRequests;
    const objecting = phase === "final" && !revising && previousFinal && lastSignoff && !lastSignoff.agreed ? lastSignoff : undefined;
    const accountable = workingCopy
      ? workingCopy.filter((comment) => comment.decision === "keep").map((comment) => comment.id)
      : review.comments.filter((comment) => !comment.withdrawn).map((comment) => comment.id);
    const carried = workingCopy && phase === "final" ? carriedComments(workingCopy, review, round) : undefined;
    const requestList = requestIds.join(", ");

    const assignment =
      phase === "findings"
        ? `Reviewing the change independently (round ${round.n})`
        : phase === "positions"
          ? `Discussing the ${ROLE_LABELS[otherRole].toLowerCase()}'s ${theirs.length} comment(s) (round ${round.n})`
          : phase === "final"
            ? revising
              ? `Revising the review for change request ${requestList} (round ${round.n})`
              : objecting
                ? `Revising the final review for ${objecting.objections.length} objection(s) (round ${round.n})`
                : `Writing the final review (round ${round.n})`
            : workingCopy
              ? `Checking the revised review (round ${round.n})`
              : `Checking the final review (round ${round.n})`;
    hooks.agent(role, (info) => {
      info.status = "working";
      info.workspace = ws.path;
      info.workspaceRemoved = false;
      info.branch = null;
      info.assignment = assignment;
      if (!info.rounds.includes(round.n)) info.rounds.push(round.n);
    });
    hooks.comm({
      from: "manager",
      to: role,
      kind: phase === "findings" ? "assign" : "relay",
      round: round.n,
      text:
        phase === "findings"
          ? `Review ${reviewedChange(review.target)} at ${review.target.headSha.slice(0, 10)} independently`
          : phase === "positions"
            ? `Respond to the ${ROLE_LABELS[otherRole].toLowerCase()}'s comments${theirs.length ? ` ${theirs.map((comment) => comment.id).join(", ")}` : " (none)"} and re-check your own`
            : phase === "final"
              ? revising
                ? `The user asks for changes to the review (${requestList}); revise it and answer the request${requests.length === 1 ? "" : "s"}`
                : objecting
                  ? `The ${ROLE_LABELS[otherRole].toLowerCase()} objects (${objecting.objections.length}); revise the final review`
                  : `Write the final review from ${review.comments.length} comment(s) and the discussion${requests.length ? `; answer ${requestList}` : ""}`
              : `Sign off on the ${workingCopy ? "revised" : "final"} review (${previousFinal?.comments.length ?? 0} comment(s)) or object`,
    });

    const known = review.comments.map((comment) => comment.id);
    const normalize: (input: unknown) => unknown =
      phase === "findings"
        ? normalizeFindings
        : phase === "positions"
          ? (input) => normalizePositions(input, theirs.map((comment) => comment.id), own.map((comment) => comment.id))
          : phase === "final"
            ? (input) => normalizeFinal(input, accountable, known, { carried, requests: requestIds, answered: sameRequests ? previousFinal?.requestResponses : undefined })
            : (input) =>
                normalizeSignoff(input, [
                  ...(previousFinal?.comments.map((comment) => comment.id) ?? []),
                  ...known,
                  ...(workingCopy?.map((comment) => comment.id) ?? []),
                  ...requestIds,
                ]);
    const base = (includeContext: boolean): ReviewTurnBase => ({
      task,
      role,
      context: task.context,
      includeContext,
      round: round.n,
      change,
      otherModel: modelFor(task, otherRole),
    });
    const build = async (includeContext: boolean): Promise<string> => {
      switch (phase) {
        case "findings":
          return findingsPrompt(base(includeContext));
        case "positions": {
          const theirEntry = review.rounds.find((candidate) => candidate.phase === "findings")?.entries.find((entry) => entry.role === otherRole);
          return positionsPrompt({ ...base(includeContext), own, theirs, theirEntry });
        }
        case "final":
          return finalPrompt({
            ...base(includeContext),
            review,
            previous: objecting ? previousFinal : undefined,
            signoff: objecting,
            requests,
            revision: workingCopy ? { workingCopy, finalized: review.final, accountable } : undefined,
          });
        case "signoff":
          return signoffPrompt({ ...base(includeContext), review, final: previousFinal!, requests, changes: workingCopy ? revisionChanges(workingCopy, previousFinal!) : undefined });
      }
    };

    this.reviewSubmissions.delete(role);
    this.reviewSteps.set(role, { tool, normalize });
    let result: TurnResult;
    try {
      result = await this.send(agent, await build(fresh), () => build(true));
      for (let nudge = 0; !this.reviewSubmissions.has(role) && nudge < MAX_SUBMIT_NUDGES; nudge++) {
        this.throwIfAborted();
        hooks.emit({ type: "warning", role, round: round.n, text: `${ROLE_LABELS[role]} ended its turn without calling ${tool}; asking it to submit.` });
        hooks.comm({ from: "manager", to: role, kind: "nudge", round: round.n, text: `Your turn ended without ${tool} - submit it` });
        result = await this.send(agent, nudgeFor(tool));
      }
    } finally {
      this.reviewSteps.delete(role);
    }
    const submitted = this.reviewSubmissions.get(role);
    this.reviewSubmissions.delete(role);
    const fallback = submitted === undefined;
    if (fallback) hooks.emit({ type: "warning", role, round: round.n, text: `${ROLE_LABELS[role]} never called ${tool}; the hub derived its result.` });
    const at = nowIso();
    const label = ROLE_LABELS[role];
    let entry: ReviewerEntry;
    let summary: string;
    switch (phase) {
      case "findings": {
        const input = (submitted as FindingsInput | undefined) ?? fallbackFindings(result.lastMessage);
        const ids = this.addReviewerComments(review, prefix, input.comments, round.n);
        entry = { role, summary: input.assessment, changeSummary: input.changeSummary, verdict: input.verdict, comments: ids, at };
        summary = `${label}'s independent review: ${ids.length} comment(s), verdict ${input.verdict.replace("_", " ")}`;
        break;
      }
      case "positions": {
        const input = (submitted as PositionsInput | undefined) ?? { summary: "The reviewer did not respond to the other review.", responses: [], updates: [], newComments: [] };
        for (const update of input.updates) {
          const comment = review.comments.find((candidate) => candidate.id === update.commentId);
          if (!comment) continue;
          if (update.action === "withdraw") {
            comment.withdrawn = { note: update.note, round: round.n };
          } else {
            comment.revised = { note: update.note, round: round.n, previous: { body: comment.body, severity: comment.severity, line: comment.line } };
            if (update.body) comment.body = update.body;
            if (update.severity) comment.severity = update.severity;
            if (update.line) comment.line = update.line;
          }
        }
        const ids = this.addReviewerComments(review, prefix, input.newComments, round.n);
        entry = {
          role,
          summary: input.summary,
          positions: input.responses,
          updates: input.updates.map(({ commentId, action, note }) => ({ commentId, action, note })),
          comments: ids,
          at,
        };
        const count = (position: string) => input.responses.filter((response) => response.position === position).length;
        const withdrawn = input.updates.filter((update) => update.action === "withdraw").length;
        const revised = input.updates.length - withdrawn;
        summary = `${label} on the ${ROLE_LABELS[otherRole].toLowerCase()}'s comments: ${count("agree")} agree, ${count("disagree")} disagree, ${count("refine")} refine${withdrawn ? `; withdrew ${withdrawn}` : ""}${revised ? `; revised ${revised}` : ""}${ids.length ? `; ${ids.length} new` : ""}`;
        break;
      }
      case "final": {
        const leadSummary = review.rounds.find((candidate) => candidate.phase === "findings")?.entries.find((candidate) => candidate.role === "lead-reviewer")?.changeSummary;
        // Without a submission a revision keeps its last version (or the review as the user had it).
        const input =
          (submitted as FinalInput | undefined) ??
          (workingCopy ? (sameRequests && previousFinal ? finalAsInput(previousFinal) : fallbackRevision(workingCopy, review.final)) : fallbackFinal(review, leadSummary));
        const final = toFinalReview(input, fallback, workingCopy ? usedFinalIds(review) : undefined);
        entry = { role, summary: final.assessment, final, at };
        const answers = final.requestResponses?.length ? `; ${final.requestResponses.map((answer) => `${answer.requestId} ${answer.status}`).join(", ")}` : "";
        summary = workingCopy
          ? `Revised review for ${requestList}: ${final.comments.length} comment(s)${describeSeverities(final.comments)} - ${describeRevision(revisionChanges(workingCopy, final))}${answers}`
          : `Final review: ${final.comments.length} comment(s)${describeSeverities(final.comments)}, ${final.dropped.length} dropped, verdict ${final.verdict.replace("_", " ")}${answers}`;
        break;
      }
      case "signoff": {
        const signoff = (submitted as SignoffInput | undefined) ? { ...(submitted as SignoffInput) } : fallbackSignoff();
        entry = { role, summary: signoff.summary, signoff, at };
        summary = signoff.agreed
          ? `${label} signed off on the final review`
          : signoff.fallback
            ? `${label} did not sign off`
            : `${label} objects to the final review (${signoff.objections.length}): ${truncate(signoff.objections.map((objection) => `${objection.commentId ? `${objection.commentId}: ` : ""}${objection.issue}`).join("; "), 300)}`;
        break;
      }
    }
    if (fallback) entry.fallback = true;
    round.entries.push(entry);
    hooks.agent(role, (info) => {
      info.status = "idle";
      info.assignment = undefined;
    });
    hooks.emit({ type: "review", role, round: round.n, text: `${summary} - ${truncate(firstLine(entry.summary), 300)}`, data: { phase, fallback } });
    hooks.comm({ from: role, to: "manager", kind: phase === "signoff" || phase === "final" ? "verdict" : "submit", round: round.n, text: summary });
    hooks.update();
  }

  private addReviewerComments(review: CodeReview, prefix: string, comments: readonly Omit<ReviewerComment, "id" | "round">[], round: number): string[] {
    let next = nextCommentNumber(review.comments, prefix);
    return comments.map((comment) => {
      const id = `${prefix}${next++}`;
      review.comments.push({ id, severity: comment.severity, file: comment.file, line: comment.line, body: comment.body, round });
      return id;
    });
  }

  /**
   * Turns the agreed final review into the user's working copy and the task's result. A revision for the user's change
   * requests is merged into the working copy they had (keeping their decisions, edits and what is on the pull request),
   * and each request records how the reviewers handled it.
   */
  private async finalizeCodeReview(): Promise<void> {
    const { workspace, hooks, settings } = this.options;
    const task = this.task;
    const review = task.review!;
    this.setPhase(undefined, "finalizing", task.currentRound);
    const finalIndex = review.rounds.findLastIndex((round) => round.phase === "final" && round.entries.length);
    const finalRound = review.rounds[finalIndex];
    const final = finalRound?.entries[0]?.final;
    if (!finalRound || !final) throw new Error("The reviewers produced no final review.");
    const signoff = review.rounds.slice(finalIndex + 1).findLast((round) => round.phase === "signoff" && round.entries.length)?.entries[0]?.signoff;
    const head = review.target.headSha;
    // What can fail comes first: a retry must not merge the same revision into the working copy twice.
    const diffStat = await workspace.diffStat(workspace.baseSha, head);
    if (settings.cleanupWorktrees) await this.removeAgentWorktrees(false);
    const requests = finalRound.requests ?? [];
    // Finalizing the same revision again (e.g. the hub stopped right after it) keeps the working copy as it was merged.
    const merged = requests.length > 0 && requests.every((requestId) => task.changeRequests?.find((candidate) => candidate.id === requestId)?.review?.round === finalRound.n);
    const workingCopy = requests.length && !merged ? review.curated : undefined;
    // The text published with the comments follows the assessment, unless the user wrote their own.
    const ownText = (merged && review.body !== undefined) || (Boolean(workingCopy && review.body) && !review.rounds.some((round) => round.entries.some((entry) => entry.final && defaultReviewBody(entry.final) === review.body)));
    let changes: RevisionChanges | undefined;
    if (workingCopy) {
      const revised = reviseCurated(workingCopy, final, signoff, requests);
      review.curated = revised.curated;
      changes = revised.changes;
    } else if (!merged || !review.curated) {
      review.curated = curate(final, signoff);
    }
    review.final = final;
    review.signoff = signoff;
    if (!ownText) review.body = defaultReviewBody(final);
    review.event ??= "COMMENT";
    const now = nowIso();
    for (const requestId of merged ? [] : requests) {
      const request = task.changeRequests?.find((candidate) => candidate.id === requestId);
      if (!request) continue;
      const answer = final.requestResponses?.find((response) => response.requestId === requestId);
      request.review = {
        round: finalRound.n,
        ...(answer ? { status: answer.status, note: answer.note } : {}),
        ...(changes
          ? { changes: { added: changes.added.map((comment) => comment.id), revised: changes.revised.map(({ comment }) => comment.id), removed: changes.removed.map((comment) => comment.id) } }
          : {}),
        agreed: signoff?.agreed === true,
        at: now,
      };
    }
    const kept = review.curated.filter((comment) => comment.decision === "keep").length;
    task.result = {
      approved: signoff?.agreed === true,
      summary: final.changeSummary || final.assessment,
      headSha: head,
      diffStat,
      shortStat: review.shortStat,
      commits: review.commits,
      openComments: kept,
    };
    task.phase = "done";
    const objections = signoff && !signoff.agreed ? signoff.objections.length : 0;
    const agreement = signoff?.agreed ? "both reviewers agree on the final review" : objections ? `the peer reviewer still objects to ${objections} item(s)` : "the peer reviewer did not sign off";
    hooks.emit({
      type: "info",
      text: workingCopy
        ? `Revised the code review for ${requests.join(", ")}: ${describeRevision(changes)}; ${kept} comment(s) to publish; ${agreement}. Review the comments, then publish them.`
        : `Code review complete: ${final.comments.length} comment(s)${describeSeverities(final.comments)}; ${agreement}. Review the comments, then publish them.`,
    });
    hooks.update();
  }

  /**
   * First unfinished stage; when all are finished, continue the code's stages that are not approved (coding, then its
   * tests), else the last stage if it was not approved. A coding stage that is not approved is continued before the
   * tests it holds back.
   */
  private resumeIndex(kinds: StageKind[]): number {
    const isFinished = (kind: StageKind) => ["approved", "not-approved"].includes(this.stage(kind).status);
    const notApproved = (index: number) => index >= 0 && this.stage(kinds[index]!).status === "not-approved";
    const unfinished = kinds.findIndex((kind) => !isFinished(kind));
    const coding = kinds.indexOf("coding");
    const testing = kinds.indexOf("testing");
    if (coding >= 0 && testing > coding && notApproved(coding) && (unfinished < 0 || unfinished >= testing)) return coding;
    if (unfinished >= 0) return unfinished;
    if (notApproved(coding)) return coding;
    if (notApproved(testing)) return testing;
    const last = kinds.length - 1;
    return notApproved(last) ? last : kinds.length;
  }

  private throwIfAborted(): void {
    if (this.options.hooks.signal.aborted) throw new CancelledError();
  }

  private setPhase(stage: StageKind | undefined, phase: Phase, round: number): void {
    const task = this.task;
    task.currentStage = stage;
    task.phase = phase;
    task.currentRound = round;
    task.phaseStartedAt = nowIso();
    this.options.hooks.emit({ type: "phase", stage, round: round || undefined, text: phaseLabel(stage, phase), data: { phase } });
    this.options.hooks.update();
  }

  private async runStage(stage: Stage): Promise<void> {
    const { hooks } = this.options;
    const task = this.task;
    const kind = stage.kind;
    stage.status = "running";
    stage.startedAt ??= nowIso();
    stage.finishedAt = undefined;
    if (isDocStage(kind)) {
      stage.docFormat ??= stage.docPath ? formatOfPath(stage.docPath) : this.options.settings.docFormat;
      stage.docPath ??= this.docPathFor(kind, stage.docFormat);
    }
    task.currentStage = kind;
    const testing = kind === "testing";
    hooks.emit({ type: "info", stage: kind, text: `${STAGE_LABELS[kind]} stage started` });
    hooks.comm({
      from: "manager",
      to: "manager",
      kind: "lifecycle",
      stage: kind,
      text: testing
        ? `${STAGE_LABELS[kind]} stage started: ${ROLE_LABELS.executor} runs and verifies the tests, ${ROLE_LABELS.fixer} fixes failures`
        : `${STAGE_LABELS[kind]} stage started: ${ROLE_LABELS[authorRoleFor(kind)]} writes, ${ROLE_LABELS[reviewerRoleFor(kind)]} reviews${stage.docPath ? ` (${stage.docPath})` : ""}`,
    });
    hooks.update();

    const budget = Math.max(1, task.roundsBudget ?? task.maxRounds);
    const design = kind === "coding" || testing ? await this.designContext() : undefined;
    const resumed = stage.rounds.some((round) => round.author);

    let last = stage.rounds.at(-1);
    if (last && !last.author && !last.review) {
      stage.rounds.pop();
      last = stage.rounds.at(-1);
    }
    // A round whose author work finished but whose review did not (e.g. after a restart) is reviewed first.
    let reviewOnly: Round | null = last?.author && !last.review ? last : null;
    let lastReview = reviewOnly ? undefined : last?.review;
    let open = lastReview?.verdict === "request_changes" ? lastReview.comments.filter((comment) => comment.status === "open") : [];
    if (lastReview?.by === "user") {
      // The user's request came after review comments nobody resolved yet (the task stopped): they are resolved too
      // (except environment failures, which are for the user to sort out).
      const reviewed = [...stage.rounds].reverse().find((round) => round !== last && round.review && round.review.by !== "user");
      const unresolved =
        reviewed?.review?.verdict === "request_changes"
          ? reviewed.review.comments.filter((comment) => comment.status === "open" && !(testing && comment.category === "environment"))
          : [];
      open = [...unresolved, ...open];
    }
    if (testing && !reviewOnly && lastReview && lastReview.by !== "user") {
      // Environment failures are for the user to sort out, not the test fixer.
      open = open.filter((comment) => comment.category !== "environment");
      // Run the tests again before fixing anything when an earlier stage changed for a change request, when the last
      // run could not verify the change (blocked, environment), or when nothing is left for the fixer. A request round
      // waiting in this stage is handled first: its fixer's round is re-run and verified anyway.
      if (stage.rerun || stage.unverified || !open.length) {
        lastReview = undefined;
        open = [];
      }
    }
    delete stage.unverified;

    const used = new Set<AgentRole>();
    let reviews = 0;
    try {
      for (;;) {
        this.throwIfAborted();
        let round: Round;
        if (reviewOnly) {
          round = reviewOnly;
          reviewOnly = null;
        } else if (testing && !lastReview) {
          // A testing stage starts by running the automation on the task branch as it is.
          round = { n: stage.rounds.length + 1, attempt: task.attempt, startedAt: nowIso() };
          stage.rounds.push(round);
        } else {
          const role = open.length ? resolverRoleFor(kind) : authorRoleFor(kind);
          used.add(role);
          round = { n: stage.rounds.length + 1, attempt: task.attempt, startedAt: nowIso() };
          stage.rounds.push(round);
          this.setPhase(kind, open.length ? "revising" : "authoring", round.n);
          round.author = await this.authorTurn(stage, round, role, { design, resumed, lastReview, open });
          hooks.update();
          const responses = round.author.responses;
          if (testing && !round.author.commit && responses.length && responses.every((response) => response.status === "declined")) {
            // Re-running unchanged code cannot change the outcome.
            stage.status = "not-approved";
            const text =
              lastReview?.by === "user"
                ? `The test fixer declined the requested change(s) ${responses.map((response) => response.commentId).join(", ")} without changing any files; stopped without re-running unchanged code.`
                : `The test fixer could not fix the remaining ${responses.length} failure(s) in code; stopped without re-running unchanged code.`;
            hooks.emit({ type: "warning", stage: kind, round: round.n, text });
            hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", stage: kind, round: round.n, text });
            break;
          }
        }

        this.throwIfAborted();
        const reviewerRole = reviewerRoleFor(kind);
        used.add(reviewerRole);
        this.setPhase(kind, "reviewing", round.n);
        const review = await this.reviewTurn(stage, round, reviewerRole, design);
        reviews++;
        round.review = review;
        stage.rerun = undefined;
        const verdictText = review.testRun
          ? describeTestRun(review.testRun, review.comments)
          : review.verdict === "approve"
            ? "Approved"
            : `Changes requested (${review.comments.length} comment(s))`;
        hooks.emit({
          type: "review",
          role: reviewerRole,
          stage: kind,
          round: round.n,
          text: `${verdictText}: ${truncate(review.summary, 600)}`,
          data: { verdict: review.verdict, comments: review.comments.length, fallback: review.fallback ?? false, testRun: review.testRun },
        });
        hooks.comm({
          from: reviewerRole,
          to: "manager",
          kind: "verdict",
          stage: kind,
          round: round.n,
          text: review.testRun
            ? `${verdictText} - ${truncate(firstLine(review.summary), 200)}`
            : `${review.verdict === "approve" ? "Approved" : `Requested changes: ${describeComments(review.comments)}`} - ${truncate(firstLine(review.summary), 200)}`,
        });
        hooks.update();

        if (review.verdict === "approve") {
          stage.status = "approved";
          break;
        }
        lastReview = review;
        open = review.comments.filter((comment) => comment.status === "open");
        if (testing) {
          // Failures the test fixer cannot fix in code end the stage early: the user validates the change.
          const unverified = unverifiedRun(review);
          if (unverified) {
            stage.status = "not-approved";
            stage.unverified = unverified;
            hooks.emit({
              type: "warning",
              stage: kind,
              round: round.n,
              text: `${unverified.text} Stopped without the test fixer: validate the change yourself before merging, or fix the environment and run the tests again.`,
            });
            hooks.comm({
              from: "manager",
              to: "manager",
              kind: "lifecycle",
              stage: kind,
              round: round.n,
              text: `Stopped the tests early (${unverified.reason === "blocked" ? "the run was blocked" : "only environment failures"}); the user validates the change`,
            });
            break;
          }
          // Environment failures are for the user to sort out; the test fixer gets the failures the code can fix.
          open = open.filter((comment) => comment.category !== "environment");
        }
        if (reviews >= budget) {
          stage.status = "not-approved";
          hooks.emit({
            type: "warning",
            stage: kind,
            text: testing
              ? `Stopped after ${reviews} test run(s); ${open.length} failure(s) remain.`
              : `Stopped after ${reviews} review round(s) without approval; ${open.length} comment(s) remain open.`,
          });
          break;
        }
      }
    } catch (error) {
      stage.status = hooks.signal.aborted || error instanceof CancelledError ? "cancelled" : "failed";
      throw error;
    } finally {
      stage.finishedAt = nowIso();
      const status: AgentStatus = stage.status === "failed" ? "failed" : stage.status === "cancelled" ? "cancelled" : "done";
      for (const role of used) await this.releaseAgent(role, status);
      hooks.update();
    }
    const finalRound = stage.rounds.at(-1)?.n ?? 0;
    const outcome =
      kind === "testing"
        ? stage.status === "approved"
          ? `${STAGE_LABELS[kind]}: all tests pass, verified in round ${finalRound}`
          : stage.unverified
            ? `${STAGE_LABELS[kind]} stopped after round ${finalRound}: the tests could not verify the change (${stage.unverified.reason === "blocked" ? "blocked" : "environment failures"})`
            : `${STAGE_LABELS[kind]} finished with failing tests after round ${finalRound}`
        : stage.status === "approved"
          ? `${STAGE_LABELS[kind]} approved in round ${finalRound}`
          : `${STAGE_LABELS[kind]} finished without approval after round ${finalRound}`;
    hooks.emit({ type: "info", stage: kind, text: outcome });
    hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", stage: kind, round: finalRound, text: outcome });
  }

  private async authorTurn(
    stage: Stage,
    round: Round,
    role: AgentRole,
    context: { design?: DesignContext; resumed: boolean; lastReview?: ReviewSubmission; open: ReviewComment[] },
  ): Promise<AuthorSubmission> {
    const { hooks, workspace } = this.options;
    const kind = stage.kind;
    const ws = await workspace.prepareAuthor(role);
    if (ws.notice) hooks.emit({ type: "warning", role, stage: kind, text: ws.notice });
    this.seededDoc = null;
    if (isDocStage(kind) && stage.docPath) {
      await ws.ensureDir(path.posix.dirname(stage.docPath));
      if (stage.docFormat === "html" && !(await ws.readFile(stage.docPath))?.trim()) {
        const seeded = this.renderTemplate(stage);
        if (seeded) {
          await ws.writeFile(stage.docPath, seeded);
          this.seededDoc = seeded;
          hooks.emit({ type: "info", role, stage: kind, text: `Seeded ${stage.docPath} with the light-themed HTML document template` });
        }
      }
    }
    const startHead = await ws.head();
    this.authorRounds.set(role, { files: new Set(), since: Date.now() });
    const fresh = !this.agents.has(role);
    const agent = await this.agentFor(role, kind, ws.path);
    const fromUser = context.lastReview?.by === "user";
    const assignment = assignmentFor(role, round.n, context.open.length, fromUser);
    hooks.agent(role, (info) => {
      info.status = "working";
      info.workspace = ws.path;
      info.workspaceRemoved = false;
      info.branch = ws.branch;
      info.assignment = assignment;
      if (!info.rounds.includes(round.n)) info.rounds.push(round.n);
    });
    hooks.emit({ type: "info", role, stage: kind, text: `${assignment} on branch ${ws.branch}` });
    hooks.comm({
      from: "manager",
      to: role,
      kind: "assign",
      stage: kind,
      round: round.n,
      text: context.open.length
        ? `${assignment}: ${context.open.map((comment) => comment.id).join(", ")} on ${ws.branch}`
        : `${assignment} on ${ws.branch}${kind === "coding" && context.design ? ` following ${context.design.approved ? "the approved" : "the latest"} design` : ""}`,
    });

    const buildPrompt = async (includeContext: boolean): Promise<string> => {
      let previousWork: { summary: string; stat: string; diff: { text: string; truncated: boolean } } | undefined;
      if (includeContext && (role === "resolver" || role === "fixer") && startHead !== workspace.baseSha) {
        // A fresh resolver/fixer did not see earlier rounds (or an earlier coding stage): give it the change so far.
        const prior =
          [...stage.rounds].reverse().find((candidate) => candidate !== round && candidate.author)?.author ??
          this.task.stages.flatMap((candidate) => candidate.rounds).filter((candidate) => candidate.author).at(-1)?.author;
        previousWork = {
          summary: prior?.summary ?? "",
          stat: await workspace.diffStat(workspace.baseSha, startHead),
          diff: await workspace.diff(workspace.baseSha, startHead, MAX_INLINE_DIFF),
        };
      }
      return authorPrompt({
        task: this.task,
        role,
        stage: kind,
        round: round.n,
        docPath: stage.docPath,
        docFormat: stage.docFormat,
        seeded: this.seededDoc !== null,
        design: context.design,
        context: this.task.context,
        includeContext,
        resumed: context.resumed && includeContext,
        review: context.lastReview,
        openComments: context.open,
        previousWork,
      });
    };
    const prompt = await buildPrompt(fresh);
    this.currentAuthorWorkspace = ws;
    let submission = await this.runAuthorTurn(agent, prompt, () => buildPrompt(true), context.open);
    let unitTests: UnitTestCheck | undefined;
    if (kind === "coding") ({ submission, unitTests } = await this.unitTestGate(agent, stage, round, ws, submission));
    hooks.agent(role, (info) => {
      info.status = "idle";
    });
    return this.recordAuthorRound(stage, round, role, ws, startHead, submission.input, submission.fallback, context.open, fromUser, unitTests);
  }

  private async reviewTurn(stage: Stage, round: Round, role: AgentRole, design: DesignContext | undefined): Promise<ReviewSubmission> {
    const { hooks, workspace } = this.options;
    const reviewedSha = round.author?.commit ?? (await workspace.taskHead());
    const ws = await workspace.prepareReviewer(role, reviewedSha);
    const fresh = !this.agents.has(role);
    const agent = await this.agentFor(role, stage.kind, ws.path);
    const authorRole = round.author?.role ?? authorRoleFor(stage.kind);
    const executor = role === "executor";
    const sha = reviewedSha.slice(0, 10);
    hooks.agent(role, (info) => {
      info.status = "working";
      info.workspace = ws.path;
      info.workspaceRemoved = false;
      info.branch = null;
      info.assignment = executor
        ? round.author
          ? `Verifying the fixes: re-running the tests at ${sha} (round ${round.n})`
          : `Running the test automation at ${sha} (round ${round.n})`
        : `Reviewing round ${round.n} at ${sha}`;
      if (!info.rounds.includes(round.n)) info.rounds.push(round.n);
    });
    hooks.comm({
      from: "manager",
      to: role,
      kind: "relay",
      stage: stage.kind,
      round: round.n,
      text: executor
        ? round.author
          ? `Re-run the tests at ${sha} and verify the ${ROLE_LABELS[authorRole].toLowerCase()}'s fixes${round.author.shortStat ? ` (${round.author.shortStat})` : ""}`
          : `Run the test automation at ${sha} and verify the results`
        : `Review the ${ROLE_LABELS[authorRole].toLowerCase()}'s round ${round.n} at ${sha}${round.author?.shortStat ? ` (${round.author.shortStat})` : ""}`,
    });
    const build = (includeContext: boolean) =>
      executor
        ? this.buildExecutionPrompt(stage, round, includeContext, design, reviewedSha)
        : this.buildReviewPrompt(stage, round, includeContext, design, reviewedSha);
    const prompt = await build(fresh);
    this.unitTestsFailing = round.author?.unitTests?.status === "failed";
    const review = executor
      ? await this.runTestTurn(agent, prompt, () => build(true), stage, reviewedSha)
      : await this.runReviewTurn(agent, prompt, () => build(true), stage, reviewedSha);
    hooks.agent(role, (info) => {
      info.status = "idle";
    });
    return review;
  }

  private async agentFor(role: AgentRole, stageKind: StageKind | undefined, workingDirectory: string): Promise<ActiveAgent> {
    const existing = this.agents.get(role);
    if (existing) return existing;
    const agent: ActiveAgent = { role, stageKind, workingDirectory, handle: await this.startSession(role, stageKind, workingDirectory) };
    this.agents.set(role, agent);
    return agent;
  }

  /** Starts a Copilot session for a sub-agent; `replacing` says why when it replaces a stuck session. */
  private async startSession(role: AgentRole, stageKind: StageKind | undefined, workingDirectory: string, replacing?: string): Promise<AgentHandle> {
    const { driver, workspace, settings, hooks, hubSkills } = this.options;
    const task = this.task;
    const readOnly = isReviewerRole(role) || role === "planner";
    const executeOnly = role === "executor";
    const model = modelFor(task, role);
    const hubNames = (hubSkills?.skills ?? []).map((skill) => skill.name);
    const work = { changed: await this.changedSoFar(), assignment: assignmentText(task, stageKind) };
    const skills = skillsForRole(role, task.context, work).filter((name) => hubNames.includes(name));
    const available = availableSkillsForRole(role, task.context, skills);
    const guidance = await roleGuidance(task.context, role, workingDirectory);
    const related = this.relatedViews();
    const relatedSkills = related.flatMap((view) => view.skills);
    const repoSkills = requiredRepoSkills(task, role, stageKind, guidance.profiles.flatMap((profile) => profile.skills ?? []), relatedSkills);
    const check: SkillCheck = { required: repoSkills, loaded: new Set(), loading: new Map(), reminded: false, waived: false };
    this.skillChecks.set(role, check);
    const handle = await driver.start({
      taskId: task.id,
      role,
      model,
      title: task.title,
      workingDirectory,
      systemPrompt: systemPromptFor(
        role,
        { worktree: workingDirectory, branch: workspace.branchFor(role), taskBranch: workspace.taskBranch, baseSha: workspace.baseSha },
        skills,
        {
          docFormat:
            stageKind && isDocStage(stageKind) ? (this.task.stages.find((stage) => stage.kind === stageKind)?.docFormat ?? "markdown") : undefined,
          guidance,
          repoSkills,
          related,
        },
      ),
      readOnly,
      executeOnly,
      skillDirectories: [
        ...(task.context?.skillRoots ?? []).map((root) => path.join(workingDirectory, root)),
        ...(hubSkills?.dir ? [hubSkills.dir] : []),
        // Last: the runtime takes the first skill of a name, so a related repository's skill never replaces the task's or the hub's.
        ...related.flatMap((view) => skillRootsIn(view.folder)),
      ],
      disabledSkills: hubNames.filter((name) => !available.includes(name)),
      // The related repositories may be read (never written): the agent works with their code and guidance.
      ...(related.length ? { readRoots: related.map((view) => view.folder) } : {}),
      ...(guidance.excludedInstructions.length ? { excludedInstructions: guidance.excludedInstructions } : {}),
      submit: this.submitChannelFor(role, stageKind),
      observer: this.trackWrites(role, this.watchSkills(role, check, hooks.observer(role, stageKind), workingDirectory, relatedSkills)),
      askUser: (question) => hooks.askUser(role, question),
      turnTimeoutMs: settings.turnTimeoutMinutes * 60_000,
    });
    const profiles = guidance.profiles.map((profile) => ({ name: profile.name, path: profile.path }));
    const fromRelated = Object.fromEntries(repoSkills.filter((skill) => skill.repo).map((skill) => [skill.name, skill.repo!]));
    hooks.trackSession(role, handle.sessionId);
    hooks.agent(role, (info) => {
      info.model = model;
      info.sessionId = handle.sessionId;
      info.skills = skills;
      if (repoSkills.length) info.repoSkills = repoSkills.map((skill) => skill.name);
      else delete info.repoSkills;
      if (check.loaded.size) info.loadedSkills = [...check.loaded];
      else delete info.loadedSkills;
      if (Object.keys(fromRelated).length) info.relatedSkills = fromRelated;
      else delete info.relatedSkills;
      if (profiles.length) info.profiles = profiles;
      else delete info.profiles;
    });
    const label = ROLE_LABELS[role].toLowerCase();
    hooks.emit({
      type: replacing ? "warning" : "info",
      role,
      stage: stageKind,
      text: replacing ? `Restarted the ${label} in a fresh session on ${model} (${replacing})` : `${ROLE_LABELS[role]} agent started on ${model}`,
      data: { sessionId: handle.sessionId },
    });
    const access = readOnly ? " (read-only)" : executeOnly ? " (runs commands, no file edits)" : "";
    hooks.comm({
      from: "manager",
      to: role,
      kind: "spawn",
      stage: stageKind,
      text: `Started a ${replacing ? "fresh " : ""}${label} session on ${model}${access}${skills.length ? `; skills: ${skills.join(", ")}` : ""}${repoSkills.length ? `; repository skills it must load: ${repoSkills.map((skill) => skill.name).join(", ")}` : ""}${profiles.length ? `; follows the repository's ${profiles.map((profile) => profile.name).join(", ")} agent profile${profiles.length > 1 ? "s" : ""}` : ""}${related.length ? `; may read the related ${related.length > 1 ? "repositories" : "repository"} ${related.map((view) => view.related.name).join(", ")} and load ${related.length > 1 ? "their" : "its"} skills` : ""}${replacing ? "; it replaces the stuck session and gets the full assignment" : ""}`,
    });
    return handle;
  }

  /** Records the files an author writes with its file tools during its round (see {@link recordAuthorRound}). */
  private trackWrites(role: AgentRole, observer: AgentObserver): AgentObserver {
    return { ...observer, onWrite: (file) => this.authorRounds.get(role)?.files.add(file) };
  }

  /**
   * What the author wrote this round that the repository's ignore rules (a `.gitignore` rule for `docs/`, say) leave out
   * of its commit, as repository-relative paths. `deliverables` the hub commits anyway: the stage's document and the
   * documents written next to it. The `others` may be local files - scratch output, a `.env` - so the author decides.
   */
  private async ignoredWrites(ws: AgentWorkspace, stage: Stage): Promise<{ deliverables: string[]; others: string[] }> {
    const written = this.authorRounds.get(ws.role);
    const files = written ? await ws.ignoredFiles([...written.files], written.since) : [];
    const doc = isDocStage(stage.kind) ? stage.docPath : undefined;
    if (!doc) return { deliverables: [], others: files };
    const folder = path.posix.dirname(doc);
    const nextToDoc = (file: string) => isDocumentPath(file) && path.posix.dirname(file) === folder;
    const deliverables = [...new Set([...(await ws.ignoredFiles([path.resolve(ws.path, doc)])), ...files.filter(nextToDoc)])];
    return { deliverables, others: files.filter((file) => !deliverables.includes(file)) };
  }

  /** The files the task's change touches so far (base to task head), or none when that cannot be told. */
  private async changedSoFar(): Promise<string[]> {
    const { workspace } = this.options;
    try {
      return await workspace.changedPaths(workspace.baseSha, await workspace.taskHead());
    } catch {
      return [];
    }
  }

  /**
   * The task's related repositories as this hub has them: their folders, from the hub's registry (a repository no longer
   * registered is left out), and their skills - shadowed where the task's repository or the hub uses the name.
   */
  private relatedViews(): RelatedRepoView[] {
    const related = this.task.context?.related ?? [];
    const repos = this.options.repos;
    if (!related.length || !repos) return [];
    const taken = [...(this.task.context?.skills ?? []).map((skill) => skill.name), ...(this.options.hubSkills?.skills ?? []).map((skill) => skill.name)];
    return relatedRepoViews(related, (id) => repos.folder(id), taken);
  }

  /** Follows the skills an agent session loads: with the skill tool, by viewing a skill's SKILL.md, or as the runtime reports it. */
  private watchSkills(role: AgentRole, check: SkillCheck, observer: AgentObserver, worktree: string, related: readonly RelatedSkill[] = []): AgentObserver {
    const repoSkills = (this.task.context?.skills ?? []).filter((skill) => skill.source === "repo");
    const hubSkills = this.options.hubSkills;
    // A shadowed skill of a related repository shares its name with another skill, so reading it loads nothing the hub tracks.
    const relatedSkills = related.filter((skill) => !skill.shadowed);
    const fileKey = (file: string) => (process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file));
    const relatedFiles = new Map(relatedSkills.map((skill) => [fileKey(skill.file), skill]));
    const skillAt = (file: string | undefined): string | undefined => {
      if (!file) return undefined;
      const relative = path.relative(worktree, file).replace(/\\/g, "/").toLowerCase();
      const repo = repoSkills.find((skill) => skill.path.toLowerCase() === relative);
      if (repo) return repo.name;
      const other = relatedFiles.get(fileKey(path.resolve(worktree, file)));
      if (other || !hubSkills?.dir) return other?.name;
      const [folder, name, ...rest] = path.relative(hubSkills.dir, file).replace(/\\/g, "/").split("/");
      return name?.toLowerCase() === "skill.md" && !rest.length ? hubSkills.skills.find((skill) => skill.path === folder)?.name : undefined;
    };
    const known = [...repoSkills, ...(hubSkills?.skills ?? []), ...relatedSkills];
    const canonical = (name: string) => known.find((skill) => skill.name.toLowerCase() === name.toLowerCase())?.name ?? name;
    const loaded = (skill: string) => {
      if (check.loaded.has(skill)) return;
      check.loaded.add(skill);
      // A late event of a session that was replaced does not change the agent's state.
      if (this.skillChecks.get(role) !== check) return;
      const from = relatedSkills.find((candidate) => candidate.name === skill)?.repo;
      this.options.hooks.agent(role, (agent) => {
        agent.loadedSkills = [...check.loaded];
        if (from) agent.relatedSkills = { ...agent.relatedSkills, [skill]: from };
      });
    };
    return {
      onDelta: (messageId, text) => observer.onDelta(messageId, text),
      onMessage: (text) => observer.onMessage(text),
      onIntent: (text) => observer.onIntent(text),
      onToolStart: (info) => {
        if (!info.subAgent) {
          const skill = info.skill ? canonical(info.skill) : skillAt(info.file);
          if (skill) check.loading.set(info.id, skill);
        }
        observer.onToolStart(info);
      },
      onToolDone: (info) => {
        const skill = check.loading.get(info.id);
        check.loading.delete(info.id);
        if (skill && info.success) loaded(skill);
        observer.onToolDone(info);
      },
      onSkill: (info) => loaded(canonical(info.name)),
      onUsage: (usage) => observer.onUsage(usage),
      onError: (message) => observer.onError(message),
      onInfo: (message) => observer.onInfo(message),
      onHeartbeat: () => observer.onHeartbeat(),
    };
  }

  /**
   * An agent that submits without loading the repository skills its task requires is sent back once, to load them and
   * check its work against them; a second submission without them is accepted with a warning.
   */
  private requireSkills(role: AgentRole, tool: string): void {
    const check = this.skillChecks.get(role);
    if (!check || check.waived) return;
    const missing = check.required.filter((skill) => !check.loaded.has(skill.name));
    if (!missing.length) return;
    const { hooks } = this.options;
    const names = missing.map((skill) => skill.name).join(", ");
    const many = missing.length > 1;
    const them = many ? "them" : "it";
    if (check.reminded) {
      check.waived = true;
      hooks.emit({ type: "warning", role, text: `${ROLE_LABELS[role]} still did not load the repository skill${many ? "s" : ""} ${names}; accepted its submission anyway.` });
      return;
    }
    check.reminded = true;
    hooks.emit({ type: "warning", role, text: `${ROLE_LABELS[role]} submitted without loading the repository skill${many ? "s" : ""} ${names}; sent it back to load ${them} first.` });
    hooks.comm({ from: "manager", to: role, kind: "nudge", text: `Load the repository skill${many ? "s" : ""} ${names}, check your work against ${them}, then submit again` });
    throw new Error(
      `Not accepted yet: this task requires the repository skill${many ? "s" : ""} ${missing.map((skill) => `\`${skill.name}\``).join(", ")} and you have not loaded ${them}. Load ${them} with the skill tool (or open ${missing.map((skill) => `\`${skill.path}\``).join(", ")} with the view tool), check your work against ${them} and fix what does not follow ${them}, then call \`${tool}\` again.`,
    );
  }

  /** The terminal tool through which each kind of agent hands back its structured result. */
  private submitChannelFor(role: AgentRole, stageKind: StageKind | undefined): SubmitChannel {
    if (role === "planner") return { kind: "plan", onSubmit: (input) => this.acceptPlan(input) };
    if (role === "executor") {
      return {
        kind: "test",
        onSubmit: (input) => {
          this.requireSkills(role, "submit_test_results");
          this.pendingTest = normalizeTestRun(input);
        },
      };
    }
    if (isCodeReviewRole(role)) {
      return {
        kind: "code-review",
        tools: role === "lead-reviewer" ? ["submit_findings", "submit_positions", "submit_final_review"] : ["submit_findings", "submit_positions", "submit_signoff"],
        onSubmit: (tool, input) => {
          const step = this.reviewSteps.get(role);
          if (!step) throw new Error("No submission is expected from you right now.");
          if (step.tool !== tool) throw new Error(`This turn asks for \`${step.tool}\`, not \`${tool}\`. Call \`${step.tool}\`.`);
          if (tool === "submit_findings") this.requireSkills(role, tool);
          this.reviewSubmissions.set(role, step.normalize(input));
        },
      };
    }
    if (isReviewerRole(role)) {
      return {
        kind: "review",
        onSubmit: (input) => {
          this.requireSkills(role, "submit_review");
          this.pendingReview = this.checkVerdict(normalizeReview(input));
        },
      };
    }
    if (!stageKind) throw new Error(`${role} needs a stage`);
    return {
      kind: "work",
      unitTests: stageKind === "coding",
      onSubmit: (input) => {
        this.requireSkills(role, "submit_work");
        return this.acceptWork(input, stageKind);
      },
    };
  }

  private checkVerdict(review: ReviewSubmissionInput): ReviewSubmissionInput {
    if (review.verdict === "approve" && this.unitTestsFailing) {
      throw new Error(
        "The unit tests of this round fail, so it cannot be approved. Call submit_review with request_changes and a blocker comment about the failing tests.",
      );
    }
    return review;
  }

  /**
   * Validates the planner's plan. A planned code review must name a change the hub can find, so the hub fetches it
   * now: a wrong pull request or branch goes back to the planner to fix.
   */
  private async acceptPlan(input: PlanSubmissionInput): Promise<void> {
    // Repositories the planner names in `related_repos`: their skills may be named in `skills` too.
    const related = await this.plannedRelated(input);
    const relatedSkills = this.relatedSkillNames(related.found);
    if (this.replanning) {
      const decision = normalizeChangePlan(input, this.task, relatedSkills);
      if (related.ids.length) decision.relatedRepos = related.ids;
      this.pendingChange = decision;
      this.pendingRelated = related.found;
      return;
    }
    const plan = normalizePlan(input, [...(this.task.context?.skills ?? []).filter((skill) => skill.source === "repo").map((skill) => skill.name), ...relatedSkills]);
    if (related.ids.length) plan.relatedRepos = related.ids;
    // A request that reads as a review goes to the review team unless the planner, told so, confirms otherwise.
    const request = this.reviewRequest;
    if (request && !plan.review && !this.reviewRequestChallenged) {
      this.reviewRequestChallenged = true;
      throw new Error(
        `The request reads as a request to review ${request.target}, an existing change. A code review goes to the review team: call submit_plan with stages ["review"], review_target "${request.target}" and the reviewers' focus in instructions.review - the reviewers read the change and comment on it; they do not change code or run tests. If the request really asks for changes rather than a review, call submit_plan again with your plan unchanged.`,
      );
    }
    let resolved: ResolvedReviewTarget | null = null;
    if (plan.review) {
      try {
        resolved = await this.resolvePlannedReview(plan.review);
      } catch (error) {
        throw new Error(
          `The hub cannot review '${plan.review.target}': ${errorMessage(error)}. Check \`review_target\` (and \`review_base\`) against the request and the repository (git branch -a, git remote -v), then call submit_plan again.`,
        );
      }
    }
    this.plannedReview = resolved;
    this.pendingPlan = plan;
    this.pendingRelated = related.found;
  }

  /**
   * The registered repositories a plan names in `related_repos`: their ids (an unknown name goes back to the planner),
   * and the guidance of those the task does not concern yet.
   */
  private async plannedRelated(input: PlanSubmissionInput): Promise<{ ids: string[]; found: RelatedRepo[] }> {
    const repos = this.options.repos;
    const value = (input as unknown as Record<string, unknown>).related_repos;
    if (!repos || value === undefined || value === null) return { ids: [], found: [] };
    const ids = normalizeRelatedRepos(value, repos.candidates(), this.task.repoId);
    const known = new Set((this.task.context?.related ?? []).map((related) => related.repoId));
    const fresh = ids.filter((id) => !known.has(id));
    return { ids, found: fresh.length ? await repos.relate(fresh) : [] };
  }

  /** The related repositories' skills a plan may name (with `extra`, repositories it names now): those no other skill shadows. */
  private relatedSkillNames(extra: readonly RelatedRepo[]): string[] {
    const repos = this.options.repos;
    const related = [...(this.task.context?.related ?? []), ...extra];
    if (!repos || !related.length) return [];
    const taken = [...(this.task.context?.skills ?? []).map((skill) => skill.name), ...(this.options.hubSkills?.skills ?? []).map((skill) => skill.name)];
    return relatedRepoViews(related, (id) => repos.folder(id), taken).flatMap((view) => view.skills.filter((skill) => !skill.shadowed).map((skill) => skill.name));
  }

  /** Adds the repositories the manager found the task concerns to its context: the agents it starts from now on get them. */
  private addRelated(found: readonly RelatedRepo[]): void {
    const context = this.task.context;
    if (!found.length || !context) return;
    const known = new Set((context.related ?? []).map((related) => related.repoId));
    const fresh = found.filter((related) => !known.has(related.repoId)).slice(0, Math.max(0, MAX_RELATED_REPOS - known.size));
    if (!fresh.length) return;
    context.related = [...(context.related ?? []), ...fresh];
    for (const related of fresh) this.options.hooks.emit({ type: "info", text: relatedSummary(related), data: { relatedRepo: related.repoId } });
    this.options.hooks.update();
  }

  private resolvePlannedReview(review: PlannedReview): Promise<ResolvedReviewTarget> {
    if (!this.options.codeReviews) return Promise.reject(new Error("this hub cannot run code reviews"));
    return this.options.codeReviews.resolve(review.target, review.base);
  }

  private async releaseAgent(role: AgentRole, status: AgentStatus): Promise<void> {
    const agent = this.agents.get(role);
    if (!agent) return;
    this.agents.delete(role);
    await agent.handle.dispose();
    this.options.hooks.agent(role, (info) => {
      info.status = status;
      info.assignment = undefined;
    });
    this.options.hooks.comm({ from: "manager", to: role, kind: "release", text: `Closed the session (${status})` });
  }

  /**
   * Runs one agent turn under the manager's supervision. A turn the manager's monitor finds stuck, that
   * runs past the turn timeout or whose session fails is recovered: first by interrupting it and asking
   * the agent to carry on without repeating what hung, then by killing the session and starting a fresh
   * one with the full assignment. After MAX_RECOVERIES the turn fails (Retry resumes the task).
   */
  private async send(agent: ActiveAgent, prompt: string, restartPrompt?: () => Promise<string>): Promise<TurnResult> {
    const { hooks } = this.options;
    const role = agent.role;
    if (restartPrompt) agent.restartPrompt = restartPrompt;
    let message = prompt;
    for (let recovery = 0; ; recovery++) {
      this.throwIfAborted();
      hooks.agent(role, (info) => {
        info.turns += 1;
      });
      const handle = agent.handle;
      const interrupted = new Promise<string>((resolve) => {
        agent.interrupt = resolve;
      });
      const turn = handle.send(message);
      const outcome = await Promise.race([
        turn.then(
          (result) => ({ kind: "done" as const, result }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        ),
        interrupted.then((reason) => ({ kind: "stuck" as const, reason })),
      ]);
      agent.interrupt = undefined;
      if (outcome.kind === "done") return outcome.result;
      this.throwIfAborted();
      const timedOut = outcome.kind === "failed" && outcome.error instanceof TurnTimeoutError;
      // A stuck or timed-out turn may still be running in the session: stop it first.
      const stopped = outcome.kind === "stuck" || timedOut ? await settledWithin(Promise.all([handle.abort(), turn]), STOP_GRACE_MS) : false;
      this.throwIfAborted();
      // The agent delivered its result before it got stuck: nothing to recover.
      if (this.hasSubmission(role)) return {};
      const problem =
        outcome.kind === "stuck" ? outcome.reason : timedOut ? errorMessage(outcome.error) : `its session failed: ${truncate(errorMessage(outcome.error), 300)}`;
      const label = ROLE_LABELS[role];
      if (recovery >= MAX_RECOVERIES) {
        hooks.comm({ from: "manager", to: role, kind: "recover", text: `Gave up: ${label} could not be recovered after ${MAX_RECOVERIES} attempts; last problem: ${problem}` });
        throw new AgentUnrecoverableError(role, problem);
      }
      const restart = !stopped || recovery > 0;
      const attempt = `recovery ${recovery + 1} of ${MAX_RECOVERIES}`;
      hooks.agent(role, (info) => {
        info.recoveries = (info.recoveries ?? 0) + 1;
      });
      hooks.emit({
        type: "warning",
        role,
        text: `${label} stopped making progress (${problem}); ${restart ? "killing its session and restarting it with the full assignment" : "interrupted the turn and asked it to continue"} (${attempt}).`,
      });
      hooks.comm({
        from: "manager",
        to: role,
        kind: "recover",
        text: `No progress: ${problem}. ${restart ? "Killing the session and restarting the agent" : "Interrupted the turn; continue without repeating what hung"} (${attempt})`,
      });
      message = restart ? await this.restartAgent(agent, problem) : recoveryPrompt(role, problem, agent.tool);
    }
  }

  /** Kills a stuck agent's session and starts a fresh one; returns the prompt that hands it the assignment again. */
  private async restartAgent(agent: ActiveAgent, problem: string): Promise<string> {
    const old = agent.handle;
    await settledWithin(old.abort(), STOP_GRACE_MS);
    await settledWithin(old.dispose(), STOP_GRACE_MS);
    agent.handle = await this.startSession(agent.role, agent.stageKind, agent.workingDirectory, problem);
    return restartNote(agent.role, problem) + (agent.restartPrompt ? await agent.restartPrompt() : "");
  }

  private hasSubmission(role: AgentRole): boolean {
    if (role === "planner") return this.pendingPlan !== null;
    if (role === "executor") return this.pendingTest !== null;
    if (isCodeReviewRole(role)) return this.reviewSubmissions.has(role);
    return isReviewerRole(role) ? this.pendingReview !== null : this.pendingWork !== null;
  }

  private async acceptWork(input: WorkSubmissionInput, stageKind: StageKind): Promise<void> {
    const normalized = normalizeWork(input, this.expectedCommentIds, { unitTests: stageKind === "coding", partialResponses: this.partialResponses });
    const author = this.currentAuthorWorkspace;
    const round = author ? this.authorRounds.get(author.role) : undefined;
    // Asked once: an author sure of its command submits it again unchanged, and the manager's run shows what happens.
    if (author && round && !round.askedAboutCommands && normalized.unit_tests?.status === "passed") {
      for (const [index, command] of normalized.unit_tests.commands.entries()) {
        const missing = missingCommandFile(command, (file) => fs.existsSync(path.resolve(author.path, file)));
        if (missing) {
          round.askedAboutCommands = true;
          throw new Error(
            `\`unit_tests.commands[${index}]\` names \`${missing}\`, which is not there when the command runs from the root of your working directory (${author.path}). The manager re-runs each command from there, not from the folder your shell is in: report the command as it runs from the root, naming files by their path from there, then call submit_work again. If the command is right as it is, submit it again unchanged.`,
          );
        }
      }
    }
    if (isDocStage(stageKind)) {
      const stage = this.stage(stageKind);
      const ws = this.currentAuthorWorkspace;
      const content = await ws?.readFile(stage.docPath!);
      const problem = documentProblem(content, stage.docFormat ?? "markdown", this.seededDoc);
      if (problem) {
        throw new Error(`The document '${stage.docPath}' ${problem}. Fix the file at that exact path, then call submit_work again.`);
      }
      // Further HTML documents written this round must not keep template placeholders (also where the repository's
      // ignore rules reach, which git status does not list).
      const extras = ws ? [...(await ws.changedPaths()), ...(await ws.ignoredFiles([...(this.authorRounds.get(ws.role)?.files ?? [])]))] : [];
      for (const file of new Set(extras)) {
        if (file === stage.docPath || formatOfPath(file) !== "html" || !isDocumentPath(file)) continue;
        const extra = await ws!.readFile(file);
        if (extra === null) continue;
        const extraProblem = placeholderProblem(extra);
        if (extraProblem) throw new Error(`The document '${file}' ${extraProblem}. Fix it (or remove the file if it is not needed), then call submit_work again.`);
      }
    }
    // Files the repository's ignore rules leave out of the commit: the author says once whether they belong in it.
    if (author && round && !round.askedAboutIgnored) {
      const { others } = await this.ignoredWrites(author, this.stage(stageKind));
      if (others.length) {
        round.askedAboutIgnored = true;
        const one = others.length === 1;
        throw new Error(
          `Not submitted yet: the repository's ignore rules exclude ${one ? "a file" : `${others.length} files`} you wrote, so ${one ? "it" : "they"} would be left out of your commit and the reviewer would not see ${one ? "it" : "them"}: ${others.map((file) => `\`${file}\``).join(", ")}. Stage the ones that belong in the change with \`git add -f -- <path>\`; leave local files (scratch output, secrets, build output) out, or delete them. Then call submit_work again.`,
        );
      }
    }
    this.pendingWork = normalized;
  }

  private async runAuthorTurn(agent: ActiveAgent, prompt: string, restartPrompt: () => Promise<string>, open: ReviewComment[]): Promise<AuthorWork> {
    this.expectedCommentIds = open.map((comment) => comment.id);
    const { input, lastMessage } = await this.collectWork(agent, prompt, restartPrompt);
    if (input) return { input, fallback: false };
    this.options.hooks.emit({ type: "warning", role: agent.role, text: "Agent never called submit_work; using its last message as the round summary." });
    return { input: { summary: lastMessage?.trim() || "(no summary provided)" }, fallback: true };
  }

  /** Sends a prompt and waits for submit_work, nudging an agent that ends its turn without it. */
  private async collectWork(
    agent: ActiveAgent,
    prompt: string,
    restartPrompt?: () => Promise<string>,
  ): Promise<{ input: WorkSubmissionInput | null; lastMessage?: string }> {
    const role = agent.role;
    this.pendingWork = null;
    let result = await this.send(agent, prompt, restartPrompt);
    for (let nudge = 0; !this.submittedWork() && nudge < MAX_SUBMIT_NUDGES; nudge++) {
      this.throwIfAborted();
      this.options.hooks.emit({ type: "warning", role, text: "Agent ended its turn without calling submit_work; asking it to submit." });
      this.options.hooks.comm({ from: "manager", to: role, kind: "nudge", text: "Your turn ended without submit_work - finish the round and submit" });
      result = await this.send(agent, NUDGE_WORK);
    }
    return { input: this.submittedWork(), lastMessage: result.lastMessage };
  }

  /**
   * The unit-test gate between a coding round and its review: the manager re-runs the unit tests the author
   * reported in the author's worktree and hands failures back to the same agent until they pass (at most
   * MAX_TEST_FIX_ATTEMPTS times). The reviewer then gets a round whose unit tests pass, or one flagged as
   * failing that it cannot approve.
   */
  private async unitTestGate(
    agent: ActiveAgent,
    stage: Stage,
    round: Round,
    ws: AgentWorkspace,
    submission: AuthorWork,
  ): Promise<{ submission: AuthorWork; unitTests: UnitTestCheck }> {
    const { hooks } = this.options;
    const role = agent.role;
    const label = ROLE_LABELS[role];
    const roundRestart = agent.restartPrompt;
    let current = submission;
    for (let attempt = 0; ; attempt++) {
      this.throwIfAborted();
      const report = current.input.unit_tests;
      const counts = { total: report?.total, passed: report?.passed, failed: report?.failed, skipped: report?.skipped };
      const unrelated = report?.unrelated_failures?.length ? { unrelatedFailures: report.unrelated_failures } : {};
      if (report?.status === "blocked") {
        hooks.emit({ type: "warning", role, text: `${label} reports that the unit tests cannot pass (${truncate(report.reason ?? "", 400)}); the reviewer weighs the reason.` });
        return { submission: current, unitTests: { status: "blocked", commands: report.commands, ...counts, ...unrelated, reason: report.reason, fixAttempts: attempt } };
      }
      const commands = report?.commands.length ? report.commands : this.knownUnitTestCommands(stage);
      if (!commands.length) {
        const reason = `the ${label.toLowerCase()} did not report which unit tests it ran`;
        hooks.emit({ type: "warning", role, text: `Unit tests not verified: ${reason}. The reviewer cannot approve the round.` });
        return { submission: current, unitTests: { status: "failed", commands: [], reason, fixAttempts: attempt } };
      }
      this.setPhase(stage.kind, "verifying", round.n);
      const run = await this.runUnitTests(role, ws, commands);
      this.throwIfAborted();
      const unitTests: UnitTestCheck = {
        status: run.passed ? "passed" : "failed",
        commands,
        ...counts,
        ...unrelated,
        verified: run.passed,
        fixAttempts: attempt,
        ...(run.flaky?.length ? { flaky: run.flaky } : {}),
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        stopped: run.stopped,
        logExcerpt: run.passed ? undefined : run.output.slice(-6000) || undefined,
      };
      const list = commands.map((command) => `\`${command}\``).join(", ");
      if (run.passed) {
        const left = report?.unrelated_failures?.length ? `; ${plural(report.unrelated_failures.length, "failing test")} unrelated to the change left for their owners` : "";
        hooks.emit({ type: "info", text: `Unit tests pass: ${list} (${Math.round(run.durationMs / 1000)} s)${left}. Round ${round.n} goes to review.` });
        hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", text: `Unit tests pass for round ${round.n} (${commands.join(", ")}); handing it to the reviewer` });
        return { submission: current, unitTests };
      }
      const failure = `\`${run.command}\` ${run.problem}`;
      if (attempt >= MAX_TEST_FIX_ATTEMPTS) {
        hooks.emit({ type: "warning", role, text: `Unit tests still fail after ${attempt} fix attempt(s) (${failure}); the round goes to review flagged as failing.` });
        hooks.comm({ from: "manager", to: "manager", kind: "lifecycle", text: `Unit tests still fail after ${attempt} fix attempt(s); the reviewer gets round ${round.n} flagged and cannot approve it` });
        return { submission: current, unitTests };
      }
      const next = `fix attempt ${attempt + 1} of ${MAX_TEST_FIX_ATTEMPTS}`;
      hooks.emit({ type: "warning", role, text: `Unit tests fail: ${failure}. Sending the failures back to the ${label.toLowerCase()} (${next}).` });
      hooks.comm({ from: "manager", to: role, kind: "relay", text: `Unit tests fail (${run.command} ${run.problem}) - fix them and submit again (${next})` });
      this.setPhase(stage.kind, role === "resolver" ? "revising" : "authoring", round.n);
      hooks.agent(role, (info) => {
        info.status = "working";
        info.assignment = `Fixing failing unit tests (${next})`;
      });
      const prompt = unitTestFailurePrompt(run, attempt + 1, MAX_TEST_FIX_ATTEMPTS);
      this.partialResponses = true;
      let fixed: { input: WorkSubmissionInput | null };
      try {
        fixed = await this.collectWork(agent, prompt, roundRestart && (async () => `${await roundRestart()}\n\n${prompt}`));
      } finally {
        this.partialResponses = false;
      }
      if (!fixed.input) {
        hooks.emit({ type: "warning", role, text: "Agent did not resubmit after the unit test failures; the round goes to review flagged as failing." });
        return { submission: current, unitTests };
      }
      current = { input: current.fallback ? fixed.input : mergeWork(current.input, fixed.input), fallback: false };
    }
  }

  /** Runs unit test commands in the author's worktree, stopping at the first failure, and removes what the run left behind. */
  private async runUnitTests(role: AgentRole, ws: AgentWorkspace, commands: string[]): Promise<UnitTestRun> {
    const { hooks } = this.options;
    const runs = this.options.testRuns;
    hooks.agent(role, (info) => {
      info.status = "idle";
      info.assignment = `Waiting while the manager runs the unit tests: ${commands.join(", ")}`;
    });
    this.throwIfAborted();
    if (!runs) return this.runUnitTestCommands(ws, commands);
    if (runs.busy()) hooks.emit({ type: "info", text: "Another task is running unit tests on this repository; waiting for it to finish so the runs cannot interfere." });
    const queued = runs.run(() => (hooks.signal.aborted ? Promise.resolve(CANCELLED_RUN) : this.runUnitTestCommands(ws, commands)));
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new CancelledError());
      hooks.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([queued, cancelled]);
    } finally {
      hooks.signal.removeEventListener("abort", onAbort);
    }
  }

  private async runUnitTestCommands(ws: AgentWorkspace, commands: string[]): Promise<UnitTestRun> {
    const { hooks, settings, workspace } = this.options;
    const runCommand = this.options.runCommand ?? runShellCommand;
    // A temp folder per task, emptied before every run, so leftovers of other tasks' runs cannot affect this one.
    const tempDir = path.join(workspace.root, "tmp");
    const freshTempDir = async () => {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.mkdir(tempDir, { recursive: true });
    };
    await freshTempDir();
    const env = testRunEnv(ws.path, tempDir);
    const before = await ws.changedPaths();
    const discarded = new Set<string>();
    const flaky: string[] = [];
    let durationMs = 0;
    const run = async (command: string) => {
      const result = await runCommand(command, {
        cwd: ws.path,
        timeoutMs: settings.turnTimeoutMinutes * 60_000,
        silenceMs: settings.stuckAgentMinutes * 60_000,
        signal: hooks.signal,
        env,
      });
      durationMs += result.durationMs;
      return result;
    };
    try {
      for (const command of commands) {
        // The hub runs what the agent reported, so the agent's own command restrictions (no push, no global installs) apply.
        const policy = evaluatePermission({ kind: "shell", fullCommandText: command }, { readOnly: false, workingDirectory: ws.path });
        if (policy.kind === "reject") return { passed: false, command, problem: `was not run: ${policy.feedback}`, output: "", durationMs, exitCode: null, flaky };
        hooks.emit({ type: "info", text: `Running the unit tests to verify them before review: ${command}` });
        let result = await run(command);
        let again = false;
        if (!result.stopped && result.exitCode !== 0) {
          // Flaky tests must not send the agent into fix cycles: run the command once more from a clean state first.
          hooks.emit({ type: "info", text: `\`${command}\` exited with code ${result.exitCode}; running it again to rule out a flaky test.` });
          for (const file of await ws.discardChangesSince(before)) discarded.add(file);
          await freshTempDir();
          const retry = await run(command);
          if (!retry.stopped && retry.exitCode === 0) {
            flaky.push(command);
            hooks.emit({ type: "warning", text: `\`${command}\` passed when run again: a flaky test, so it is not sent back to the agent. The reviewer is told.` });
            continue;
          }
          result = retry;
          again = true;
        }
        if (result.stopped || result.exitCode !== 0) {
          const problem =
            result.stopped === "silent"
              ? `printed nothing for ${settings.stuckAgentMinutes} min and was stopped (a test probably hangs)`
              : result.stopped === "timeout"
                ? `ran longer than ${settings.turnTimeoutMinutes} min and was stopped`
                : result.stopped === "cancelled"
                  ? "was cancelled"
                  : `exited with code ${result.exitCode} after ${Math.round(result.durationMs / 1000)} s${again ? ", twice in a row" : ""}`;
          return { passed: false, command, problem, output: result.output, durationMs, exitCode: result.exitCode, stopped: result.stopped, flaky };
        }
      }
      return { passed: true, command: commands.at(-1)!, problem: "", output: "", durationMs, exitCode: 0, flaky };
    } finally {
      for (const file of await ws.discardChangesSince(before)) discarded.add(file);
      if (discarded.size) hooks.emit({ type: "info", text: `Discarded ${discarded.size} file(s) the test run created or changed: ${truncate([...discarded].join(", "), 300)}` });
    }
  }

  /** Unit test commands an earlier round of the stage reported, for an author that does not report its own. */
  private knownUnitTestCommands(stage: Stage): string[] {
    return [...stage.rounds].reverse().find((round) => round.author?.unitTests?.commands.length)?.author?.unitTests?.commands ?? [];
  }

  /** Submissions arrive through tool callbacks while `send` is awaited, so read them via accessors. */
  private submittedWork(): WorkSubmissionInput | null {
    return this.pendingWork;
  }

  private submittedReview(): ReviewSubmissionInput | null {
    return this.pendingReview;
  }

  private submittedTest(): TestRunSubmissionInput | null {
    return this.pendingTest;
  }

  private submittedChange(): ChangeDecision | null {
    return this.pendingChange;
  }

  private submittedPlan(): PlanSubmissionInput | null {
    return this.pendingPlan;
  }

  /** The executor runs the test automation; its failures become comment-like items (T1, T2, ...) for the fixer. */
  private async runTestTurn(agent: ActiveAgent, prompt: string, restartPrompt: () => Promise<string>, stage: Stage, testedSha: string): Promise<ReviewSubmission> {
    const { hooks } = this.options;
    const role = agent.role;
    this.pendingTest = null;
    let result = await this.send(agent, prompt, restartPrompt);
    for (let nudge = 0; !this.submittedTest() && nudge < MAX_SUBMIT_NUDGES; nudge++) {
      this.throwIfAborted();
      hooks.emit({ type: "warning", role, text: "Test executor ended its turn without calling submit_test_results; asking it to submit." });
      hooks.comm({ from: "manager", to: role, kind: "nudge", text: "Your turn ended without submit_test_results - report the run" });
      result = await this.send(agent, NUDGE_TEST);
    }
    let input = this.submittedTest();
    const fallback = !input;
    if (!input) {
      hooks.emit({ type: "warning", role, text: "Test executor never called submit_test_results; treating the run as blocked." });
      input = fallbackTestRun(result.lastMessage);
    }
    const testRun: TestRunInfo = {
      status: input.status,
      commands: input.commands,
      total: input.total,
      passed: input.passed,
      failed: input.failed,
      skipped: input.skipped,
      logExcerpt: input.log_excerpt,
      ...(input.unrelated_failures?.length ? { unrelatedFailures: input.unrelated_failures } : {}),
    };
    return {
      verdict: input.status === "passed" ? "approve" : "request_changes",
      summary: input.summary,
      comments: input.failures.map((failure) => ({
        id: `${COMMENT_PREFIX[stage.kind]}${stage.nextCommentNumber++}`,
        severity: severityForCategory(failure.category),
        file: failure.file,
        line: failure.line,
        body: [`\`\`\`\n${failure.error}\n\`\`\``, failure.suggestion ? `**Suggested fix:** ${failure.suggestion}` : ""].filter(Boolean).join("\n\n"),
        status: "open" as const,
        test: failure.test,
        category: failure.category,
      })),
      reviewedSha: testedSha,
      testRun,
      fallback: fallback || undefined,
      at: nowIso(),
    };
  }

  private async runReviewTurn(agent: ActiveAgent, prompt: string, restartPrompt: () => Promise<string>, stage: Stage, reviewedSha: string): Promise<ReviewSubmission> {
    const role = agent.role;
    this.pendingReview = null;
    let result = await this.send(agent, prompt, restartPrompt);
    for (let nudge = 0; !this.submittedReview() && nudge < MAX_SUBMIT_NUDGES; nudge++) {
      this.throwIfAborted();
      this.options.hooks.emit({ type: "warning", role, text: "Reviewer ended its turn without calling submit_review; asking it to submit." });
      this.options.hooks.comm({ from: "manager", to: role, kind: "nudge", text: "Your turn ended without submit_review - submit your verdict" });
      result = await this.send(agent, NUDGE_REVIEW);
    }
    let input = this.submittedReview();
    const fallback = !input;
    if (!input) {
      this.options.hooks.emit({ type: "warning", role, text: "Reviewer never called submit_review; deriving the verdict from its last message." });
      input = fallbackReview(result.lastMessage);
    }
    if (input.verdict === "approve" && this.unitTestsFailing) {
      input = { verdict: "request_changes", summary: input.summary, comments: [{ severity: "blocker", body: "The unit tests of this round fail; make them pass." }] };
    }
    const prefix = COMMENT_PREFIX[stage.kind];
    return {
      verdict: input.verdict,
      summary: input.summary,
      comments: input.comments.map((comment) => ({ id: `${prefix}${stage.nextCommentNumber++}`, ...comment, status: "open" as const })),
      reviewedSha,
      fallback: fallback || undefined,
      at: nowIso(),
    };
  }

  private async recordAuthorRound(
    stage: Stage,
    round: Round,
    role: AgentRole,
    ws: AgentWorkspace,
    startHead: string,
    input: WorkSubmissionInput,
    fallback: boolean,
    open: ReviewComment[],
    fromUser = false,
    unitTests?: UnitTestCheck,
  ): Promise<AuthorSubmission> {
    const { workspace, hooks } = this.options;
    const task = this.task;
    for (const comment of open) {
      const response = input.comment_responses?.find((candidate) => candidate.comment_id === comment.id);
      if (response) {
        comment.status = response.status;
        comment.response = response.note;
      }
    }

    let docSnapshot: string | undefined;
    if (isDocStage(stage.kind) && stage.docPath) {
      const content = await ws.readFile(stage.docPath);
      if (content !== null) {
        docSnapshot = `doc-r${round.n}${DOC_EXTENSIONS[stage.docFormat ?? formatOfPath(stage.docPath)]}`;
        await hooks.saveArtifact(docSnapshot, content);
      } else {
        hooks.emit({ type: "warning", role, text: `Document ${stage.docPath} was not found after round ${round.n}.` });
      }
    }

    const label = fromUser
      ? `requested changes ${open.map((comment) => comment.id).join(", ")}`
      : stage.kind === "coding"
        ? role === "resolver"
          ? "review fixes"
          : "code"
        : stage.kind === "testing"
          ? "test fixes"
          : stage.kind;
    const subject = `[agent-hub] ${task.id} ${label} round ${round.n}: ${truncate(firstLine(input.summary), 72)}`;
    // What the author wrote where the repository's ignore rules reach would be missing from the commit the reviewer
    // reviews. The stage's documents go in; the author was asked about the rest when it submitted (see acceptWork).
    const { deliverables: ignoredFiles, others: leftOut } = await this.ignoredWrites(ws, stage);
    // The body carries the author's summary: what a reviewer asks to see in the commit message can be answered there.
    const body = [task.title, truncate(input.summary.replace(/\0/g, "").trim(), 6000), `Author agent: ${ROLE_LABELS[role]}`, CO_AUTHOR].join("\n\n");
    await ws.commitAll(subject.replace(/\0/g, ""), body, ignoredFiles);
    const who = ROLE_LABELS[role].toLowerCase();
    if (ignoredFiles.length) {
      const one = ignoredFiles.length === 1;
      hooks.emit({
        type: "warning",
        role,
        text: `The repository's ignore rules exclude ${plural(ignoredFiles.length, "document")} the ${who} wrote; committed ${one ? "it" : "them"} anyway so the reviewer sees the whole change: ${truncate(ignoredFiles.join(", "), 400)}.`,
        data: { files: ignoredFiles },
      });
    }
    if (leftOut.length) {
      const one = leftOut.length === 1;
      hooks.emit({
        type: "warning",
        role,
        text: `Left out of the commit, as the repository's ignore rules exclude ${one ? "it" : "them"}: ${truncate(leftOut.join(", "), 400)}, written by the ${who}. If ${one ? "it belongs" : "they belong"} in the change, ask in a change request for ${one ? "it" : "them"} to be staged with git add -f.`,
        data: { files: leftOut },
      });
    }
    // Also picks up commits an agent made itself despite the instructions.
    const head = await ws.head();
    const commit = head !== startHead ? head : null;
    let shortStat = "";
    if (commit) {
      await workspace.advance(startHead, commit);
      shortStat = await workspace.shortStat(startHead, commit);
      hooks.emit({
        type: "commit",
        role,
        text: `Committed ${commit.slice(0, 10)} on ${ws.branch}${shortStat ? ` (${shortStat})` : ""}; fast-forwarded ${workspace.taskBranch}`,
        data: { sha: commit, branch: ws.branch },
      });
    } else {
      hooks.emit({ type: "warning", role, text: "The author made no file changes in this round." });
    }
    const documents = isDocStage(stage.kind) ? await this.snapshotDocuments(stage, round, docSnapshot, startHead, commit) : undefined;
    hooks.emit({
      type: "submission",
      role,
      text: truncate(input.summary, 4000),
      data: { responses: input.comment_responses?.length ?? 0, fallback },
    });
    const addressed = input.comment_responses?.filter((response) => response.status === "addressed").length ?? 0;
    const declined = (input.comment_responses?.length ?? 0) - addressed;
    hooks.comm({
      from: role,
      to: "manager",
      kind: "submit",
      stage: stage.kind,
      round: round.n,
      text: [
        `Submitted round ${round.n}`,
        commit ? `commit ${commit.slice(0, 10)}${shortStat ? ` (${shortStat})` : ""}` : "no file changes",
        open.length ? `${addressed} addressed, ${declined} declined` : "",
        unitTests ? `unit tests ${unitTests.status}` : "",
        fallback ? "no submit_work call (summary derived)" : "",
      ]
        .filter(Boolean)
        .join("; ") + ` - ${truncate(firstLine(input.summary), 160)}`,
    });
    return {
      role,
      branch: ws.branch ?? undefined,
      summary: input.summary,
      validation: input.validation,
      responses: (input.comment_responses ?? []).map((response) => ({
        commentId: response.comment_id,
        status: response.status,
        note: response.note,
      })),
      fallback: fallback || undefined,
      commit,
      prevCommit: startHead,
      shortStat,
      docSnapshot,
      ...(documents?.length ? { documents } : {}),
      unitTests,
      ...(ignoredFiles.length ? { ignoredFiles } : {}),
      at: nowIso(),
    };
  }

  /**
   * The documents a document-stage round wrote: the deliverable plus any further documents the author created or
   * changed next to it (a request can call for several). Each is saved as it stands after the round.
   */
  private async snapshotDocuments(stage: Stage, round: Round, docSnapshot: string | undefined, startHead: string, commit: string | null): Promise<DocumentSnapshot[]> {
    const { workspace, hooks } = this.options;
    const documents: DocumentSnapshot[] = docSnapshot && stage.docPath ? [{ path: stage.docPath, snapshot: docSnapshot }] : [];
    if (!commit) return documents;
    const extra = (await workspace.changedPaths(startHead, commit)).filter((file) => isDocumentPath(file) && file !== stage.docPath).slice(0, 30);
    for (const [index, file] of extra.entries()) {
      const content = await workspace.readAt(commit, file);
      if (content === null) continue;
      const snapshot = `doc-r${round.n}-${index + 1}${DOC_EXTENSIONS[formatOfPath(file)]}`;
      await hooks.saveArtifact(snapshot, content);
      documents.push({ path: file, snapshot });
    }
    if (extra.length) {
      stage.extraDocs = [...new Set([...(stage.extraDocs ?? []), ...extra])];
      hooks.emit({ type: "info", stage: stage.kind, round: round.n, text: `Round ${round.n} also wrote ${extra.length} further document(s): ${extra.join(", ")}` });
    }
    return documents;
  }

  private async buildExecutionPrompt(
    stage: Stage,
    round: Round,
    includeContext: boolean,
    design: DesignContext | undefined,
    headSha: string,
  ): Promise<string> {
    const { workspace } = this.options;
    const fix = round.author;
    const previousRun = stage.rounds.find((candidate) => candidate.n === round.n - 1)?.review;
    // After a user's request round, the fixer's changes are checked since the last test run, including any work the
    // task stopped before it was verified.
    const verified = previousRun?.by === "user" ? this.lastReviewBefore(stage, round.n - 1) : undefined;
    const fixBase = verified?.review?.reviewedSha ?? fix?.prevCommit ?? workspace.baseSha;
    const fixDiff = fix?.commit ? await workspace.diff(fixBase, headSha, MAX_ROUND_DIFF_BYTES) : undefined;
    return executionPrompt({
      task: this.task,
      round: round.n,
      includeContext,
      design,
      context: this.task.context,
      baseSha: workspace.baseSha,
      headSha,
      totalStat: await workspace.diffStat(workspace.baseSha, headSha),
      fix,
      fixDiff,
      previousRun,
    });
  }

  private async buildReviewPrompt(
    stage: Stage,
    round: Round,
    includeContext: boolean,
    design: DesignContext | undefined,
    headSha: string,
  ): Promise<string> {
    const { workspace, hooks } = this.options;
    const submission = round.author!;
    const previousReview = stage.rounds.find((candidate) => candidate.n === round.n - 1)?.review;
    const previousComments = previousReview?.comments ?? [];
    // After a user's request round, the reviewer sees everything since its own last review - including work the task
    // stopped before it was reviewed - and its own comments from that review with the author's responses.
    const sinceReview = previousReview?.by === "user" ? this.lastReviewBefore(stage, round.n - 1) : undefined;
    const reviewerComments = sinceReview?.review?.verdict === "request_changes" ? sinceReview.review.comments : [];
    const prevSha =
      previousReview?.by === "user"
        ? (sinceReview?.review?.reviewedSha ?? sinceReview?.author?.commit ?? stage.rounds.find((candidate) => candidate.author?.prevCommit)?.author?.prevCommit ?? workspace.baseSha)
        : (submission.prevCommit ?? workspace.baseSha);
    const totalStat = await workspace.diffStat(workspace.baseSha, headSha);
    let docContent: string | undefined;
    let roundDiff: { text: string; truncated: boolean } | undefined;
    let extraDocs: Array<{ path: string; content: string | null }> | undefined;
    if (isDocStage(stage.kind)) {
      docContent =
        (stage.docPath ? await workspace.readAt(headSha, stage.docPath) : null) ??
        (submission.docSnapshot ? await hooks.readArtifact(submission.docSnapshot) : null) ??
        undefined;
      if (round.n > 1 && stage.docPath) roundDiff = await workspace.diff(prevSha, headSha, MAX_ROUND_DIFF_BYTES, [stage.docPath]);
      if (stage.extraDocs?.length) {
        extraDocs = [];
        for (const file of stage.extraDocs) extraDocs.push({ path: file, content: await workspace.readAt(headSha, file) });
      }
    } else {
      roundDiff = await workspace.diff(prevSha, headSha, MAX_ROUND_DIFF_BYTES);
    }
    return reviewPrompt({
      task: this.task,
      role: reviewerRoleFor(stage.kind),
      stage: stage.kind,
      round: round.n,
      includeContext,
      design,
      context: this.task.context,
      docPath: stage.docPath,
      docFormat: stage.docFormat,
      docContent,
      extraDocs,
      submission,
      authorLabel: ROLE_LABELS[submission.role ?? authorRoleFor(stage.kind)],
      baseSha: workspace.baseSha,
      prevSha,
      headSha,
      totalStat,
      roundDiff,
      previousComments,
      userRequests: previousReview?.by === "user",
      reviewerComments,
    });
  }

  /** The latest round before round `n` that a reviewer (or the test executor) checked: what its next check starts from. */
  private lastReviewBefore(stage: Stage, n: number): Round | undefined {
    return [...stage.rounds].reverse().find((candidate) => candidate.n < n && candidate.review && candidate.review.by !== "user");
  }

  private docPathFor(kind: StageKind, format: "html" | "markdown"): string {
    const { settings } = this.options;
    const fallback = kind === "design" ? "docs/designs" : "docs";
    const configured = kind === "design" ? settings.designDocDir : settings.documentDir;
    const dir = (configured ?? fallback).replaceAll("\\", "/").replace(/\/+$/, "") || fallback;
    return `${dir}/${this.task.id.toLowerCase()}-${slugify(this.task.title, 48)}${DOC_EXTENSIONS[format]}`;
  }

  private renderTemplate(stage: Stage): string | null {
    const templates = this.options.docTemplates;
    if (!templates) return null;
    return renderDocTemplate(templates, stage.kind, {
      title: this.task.title,
      taskId: this.task.id,
      repo: this.task.repoName,
      date: new Date().toISOString().slice(0, 10),
      author: authorRoleFor(stage.kind),
      reviewer: reviewerRoleFor(stage.kind),
    });
  }

  private async designContext(): Promise<DesignContext | undefined> {
    // A design the manager dropped (for a change request) is not what the code follows.
    const designStage = this.task.stages.find((stage) => stage.kind === "design" && stage.status !== "skipped");
    if (!designStage?.docPath) return undefined;
    let content = await this.options.workspace.readAt(await this.options.workspace.taskHead(), designStage.docPath);
    if (!content) {
      const snapshot = [...designStage.rounds].reverse().find((round) => round.author?.docSnapshot)?.author?.docSnapshot;
      content = snapshot ? await this.options.hooks.readArtifact(snapshot) : null;
    }
    if (!content) return undefined;
    const approved = designStage.status === "approved";
    const lastReview = [...designStage.rounds].reverse().find((round) => round.review)?.review;
    return {
      path: designStage.docPath,
      format: designStage.docFormat ?? formatOfPath(designStage.docPath),
      content,
      approved,
      openComments: approved ? [] : (lastReview?.comments.filter((comment) => comment.status === "open") ?? []),
    };
  }

  /**
   * Removes the agents' worktrees once the task's work is done. A folder a process still holds open (one the hub could
   * not stop) stays, with a warning: the work is on the branches, and the folder goes when the task runs again or is deleted.
   */
  private async removeAgentWorktrees(announce: boolean): Promise<void> {
    const { workspace, hooks } = this.options;
    try {
      await workspace.removeWorktrees();
    } catch (error) {
      hooks.emit({
        type: "warning",
        text: `Could not remove the agents' worktrees (${truncate(errorMessage(error), 300)}): a process still holds files in them. The work is on the task branch; the folders are removed when the task runs again or is deleted.`,
      });
      return;
    }
    for (const info of this.task.agents ?? []) {
      hooks.agent(info.role, (agent) => {
        agent.workspaceRemoved = true;
      });
    }
    if (announce) hooks.emit({ type: "info", text: `Removed the agents' worktrees; the task branch ${workspace.taskBranch} and agent branches are kept.` });
  }

  /** Records the task's result. `notRun`: stages that did not run because the coding stage is not approved. */
  private async finalize(notRun: readonly StageKind[] = []): Promise<void> {
    const { workspace, hooks, settings } = this.options;
    const task = this.task;
    const kinds = stageKindsOf(task).filter((kind) => !notRun.includes(kind));
    const lastStage = this.stage(kinds[kinds.length - 1]!);
    this.setPhase(lastStage.kind, "finalizing", task.currentRound);
    const head = await workspace.taskHead();
    const lastReview = [...lastStage.rounds].reverse().find((round) => round.review)?.review;
    const stages = kinds.map((kind) => this.stage(kind));
    // Stages the manager dropped for a change request no longer count (their history stays on the task), nor do the
    // stages that wait for approved code (a run of an earlier attempt tested other code).
    const docStage = stages.find((stage) => isDocStage(stage.kind));
    const testStage = stages.find((stage) => stage.kind === "testing");
    const codingStage = stages.find((stage) => stage.kind === "coding");
    const summary =
      stages.length > 1
        ? stages
            .map((stage) => [stage, stageSummary(stage)] as const)
            .filter(([, text]) => text)
            .map(([stage, text]) => `**${STAGE_LABELS[stage.kind]}:** ${text}`)
            .join("\n\n")
        : stageSummary(lastStage);
    const tests = testStage ? [...testStage.rounds].reverse().find((round) => round.review?.testRun)?.review?.testRun : undefined;
    const unitTests = codingStage ? [...codingStage.rounds].reverse().find((round) => round.author?.unitTests)?.author?.unitTests : undefined;
    const unverified = testStage?.unverified;
    // The task is approved once its last stage is - and its code: the coding stage's reviewer approved it and its tests
    // pass. The outcome describes the code's stage that holds the approval back (coding, then the tests), else the last.
    const outcome = stages.find((stage) => (stage.kind === "coding" || stage.kind === "testing") && stage.status !== "approved") ?? lastStage;
    const outcomeReview = outcome === lastStage ? lastReview : [...outcome.rounds].reverse().find((round) => round.review)?.review;
    task.result = {
      approved: outcome.status === "approved",
      outcomeStage: outcome.kind,
      summary,
      headSha: head,
      diffStat: await workspace.diffStat(workspace.baseSha, head),
      shortStat: await workspace.shortStat(workspace.baseSha, head),
      commits: await workspace.commitCount(workspace.baseSha, head),
      designDocPath: stages.find((stage) => stage.kind === "design")?.docPath,
      docPath: docStage?.docPath,
      docFormat: docStage?.docFormat,
      tests,
      unitTests,
      // Failures of the last run stay unresolved until a run passes, whatever the fixer answered.
      openComments:
        outcome.kind === "testing"
          ? outcomeReview?.verdict === "approve"
            ? 0
            : (outcomeReview?.comments.length ?? 0)
          : (outcomeReview?.comments.filter((comment) => comment.status === "open").length ?? 0),
      ...(notRun.length ? { notRun: [...notRun] } : {}),
      ...(unverified ? { testsUnverified: unverified.reason } : {}),
    };
    const warning = resultWarning(unverified, tests, unitTests);
    if (warning) task.result.warning = warning;
    if (settings.cleanupWorktrees) await this.removeAgentWorktrees(true);
    task.phase = "done";
    hooks.emit({
      type: "info",
      text: notRun.length
        ? "Workflow stopped: the coding stage is not approved, so the tests did not run."
        : unverified
          ? "Workflow complete: the tests could not verify the change; validate it yourself."
          : task.result.approved
            ? lastStage.kind === "testing"
              ? "Workflow complete: all tests pass, verified by the test executor."
              : "Workflow complete: final version approved by the reviewer."
            : "Workflow complete without final approval.",
    });
    if (warning) hooks.emit({ type: "warning", text: warning });
    hooks.update();
  }
}

/** What the user should check before merging: tests that did not verify the change, and failing tests left for their owners. */
export function resultWarning(unverified: Stage["unverified"], tests: TestRunInfo | undefined, unitTests: UnitTestCheck | undefined): string | undefined {
  const parts: string[] = [];
  if (unverified) parts.push(`${unverified.text} Validate the change yourself before merging (or fix the environment and run the tests again).`);
  const unrelated = [...new Set([...(tests?.unrelatedFailures ?? []), ...(unitTests?.unrelatedFailures ?? [])].map((failure) => failure.test))];
  if (unrelated.length) {
    parts.push(
      `${plural(unrelated.length, "failing test")} ${unrelated.length === 1 ? "is" : "are"} unrelated to the change and ${unrelated.length === 1 ? "was" : "were"} left for ${unrelated.length === 1 ? "its" : "their"} owners: ${truncate(unrelated.join(", "), 300)}. Check ${unrelated.length === 1 ? "it" : "them"} yourself before merging.`,
    );
  }
  return parts.length ? parts.join(" ") : undefined;
}

/** A test run that never started because its task was cancelled while it waited for another task's run. */
const CANCELLED_RUN: UnitTestRun = { passed: false, command: "", problem: "was cancelled", output: "", durationMs: 0, exitCode: null, stopped: "cancelled" };

/**
 * Environment of the manager's unit test runs: a per-task temp folder, no MSBuild nodes or compiler server outliving the
 * run, and the worktree's own Python virtual environment and node_modules/.bin first on PATH, as if the agent had
 * activated them.
 */
export function testRunEnv(worktree: string, tempDir: string): Record<string, string> {
  const env: Record<string, string> = { TMP: tempDir, TEMP: tempDir, TMPDIR: tempDir, ...BUILD_ENVIRONMENT };
  const bins: string[] = [];
  const venv = [".venv", "venv"].map((name) => path.join(worktree, name)).find((dir) => fs.existsSync(path.join(dir, "pyvenv.cfg")));
  if (venv) {
    env.VIRTUAL_ENV = venv;
    bins.push(path.join(venv, process.platform === "win32" ? "Scripts" : "bin"));
  }
  const nodeBin = path.join(worktree, "node_modules", ".bin");
  if (fs.existsSync(nodeBin)) bins.push(nodeBin);
  if (bins.length) env.PATH = [...bins, process.env.PATH ?? ""].join(path.delimiter);
  return env;
}

export function assignmentFor(role: AgentRole, round: number, openComments: number, fromUser = false): string {
  const comments = `${openComments} review comment${openComments === 1 ? "" : "s"}`;
  if (fromUser) {
    switch (role) {
      case "designer":
        return `Revising the design for your change request (round ${round})`;
      case "writer":
        return `Revising the document for your change request (round ${round})`;
      case "coder":
      case "resolver":
      case "fixer":
        return `Making the changes you requested (round ${round})`;
    }
  }
  switch (role) {
    case "planner":
      return "Planning: deciding which sub-agents to create and what each should do";
    case "coder":
      return `Implementing the request (round ${round})`;
    case "resolver":
      return `Resolving ${comments} (round ${round})`;
    case "fixer":
      return `Fixing ${openComments} test failure${openComments === 1 ? "" : "s"} (round ${round})`;
    case "designer":
      return openComments ? `Revising the design for ${comments} (round ${round})` : `Writing the design (round ${round})`;
    case "writer":
      return openComments ? `Revising the document for ${comments} (round ${round})` : `Writing the document (round ${round})`;
    default:
      return `Reviewing round ${round}`;
  }
}

export function phaseLabel(stage: StageKind | undefined, phase: Phase): string {
  if (phase === "planning") return "Planning";
  if (phase === "verifying") return "Verifying unit tests";
  if (stage === "testing") {
    if (phase === "reviewing") return "Running tests";
    if (phase === "authoring" || phase === "revising") return "Fixing test failures";
  }
  const noun = stage === "design" ? "design" : stage === "document" ? "document" : "code";
  if (phase === "authoring") return stage === "design" ? "Designing" : stage === "document" ? "Writing" : "Coding";
  if (phase === "reviewing") return `Reviewing ${noun}`;
  if (phase === "revising") return stage === "coding" || !stage ? "Resolving review comments" : `Revising ${noun}`;
  if (phase === "discussing") return "Discussing the findings";
  if (phase === "consolidating") return "Agreeing on the final review";
  if (phase === "preparing") return "Preparing workspace";
  if (phase === "finalizing") return "Finalizing";
  if (phase === "done") return "Done";
  return "Queued";
}

/** What a stage produced: the last author's summary; for testing, the executor's verdict plus the fixes. */
function stageSummary(stage: Stage): string {
  const lastAuthor = [...stage.rounds].reverse().find((round) => round.author)?.author;
  if (stage.kind !== "testing") return lastAuthor?.summary ?? "";
  const lastRun = [...stage.rounds].reverse().find((round) => round.review)?.review;
  return [lastRun?.summary ?? "", lastAuthor ? `Fixes: ${lastAuthor.summary}` : ""].filter(Boolean).join("\n\n");
}

/**
 * A test run the test fixer cannot help with: the automation was blocked by something outside the code (a missing
 * tool, service or credential), or every failure comes from the environment. Null when there is code to fix.
 */
export function unverifiedRun(review: ReviewSubmission): { reason: "blocked" | "environment"; text: string } | null {
  const run = review.testRun;
  if (!run || review.verdict === "approve" || !review.comments.length) return null;
  const inCode = review.comments.some((comment) => comment.category === "product-bug" || comment.category === "test-bug" || comment.category === "integrity");
  const first = review.comments[0]!;
  if (run.status === "blocked" && !inCode) {
    return {
      reason: "blocked",
      text: review.fallback
        ? "The test executor did not report its results, so the tests did not verify the change."
        : `The tests could not run: ${failureLine(first)}.`,
    };
  }
  if (run.status === "failed" && review.comments.every((comment) => comment.category === "environment")) {
    const names = review.comments.map((comment) => comment.test ?? comment.id);
    return {
      reason: "environment",
      text: `${plural(review.comments.length, "test failure")} ${review.comments.length === 1 ? "comes" : "come"} from the environment, not the change: ${truncate(names.join(", "), 300)} (${failureLine(first)}).`,
    };
  }
  return null;
}

/** "Pester tests: Invoke-Pester is not recognized" - a failure's name and the first line of its error. */
function failureLine(comment: ReviewComment): string {
  const error = comment.body.replace(/^```[^\n]*\n?/, "").split(/\r?\n/).find((line) => line.trim() && !line.startsWith("```")) ?? "";
  return truncate(`${comment.test ?? comment.id}${error ? `: ${error.trim()}` : ""}`, 240);
}

/** "Passed: 12 tests" / "Failed: 2 of 12 (1 product-bug, 1 test-bug)" / "Blocked: ...". */
export function describeTestRun(run: TestRunInfo, failures: readonly ReviewComment[]): string {
  const left = run.unrelatedFailures?.length ? `; ${plural(run.unrelatedFailures.length, "unrelated failure")} left for their owners` : "";
  if (run.status === "passed") return `Passed${run.total !== undefined ? `: ${run.total} test${run.total === 1 ? "" : "s"}` : ""}${run.skipped ? `, ${run.skipped} skipped` : ""}${left}`;
  const counts = new Map<string, number>();
  for (const failure of failures) counts.set(failure.category ?? "unknown", (counts.get(failure.category ?? "unknown") ?? 0) + 1);
  const breakdown = [...counts].map(([category, count]) => `${count} ${category}`).join(", ");
  if (run.status === "blocked") return `Blocked: ${truncate(failures[0]?.test ?? "the automation could not run", 120)}`;
  const failed = run.failed ?? failures.length;
  return `Failed: ${failed}${run.total !== undefined ? ` of ${run.total}` : ""} (${breakdown})${left}`;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function describeComments(comments: readonly ReviewComment[]): string {
  if (!comments.length) return "no specific comments";
  const counts = new Map<string, number>();
  for (const comment of comments) counts.set(comment.severity, (counts.get(comment.severity) ?? 0) + 1);
  return `${comments.length} comment${comments.length === 1 ? "" : "s"} (${[...counts].map(([severity, count]) => `${count} ${severity}`).join(", ")})`;
}

/** "pull request #12", "merge request !5", or the reviewed branch. */
export function reviewedChange(target: ReviewTarget): string {
  const pr = target.pullRequest;
  if (!pr) return target.headRef;
  return pr.provider === "gitlab" ? `merge request !${pr.number}` : `pull request #${pr.number}`;
}

/** " (1 blocker, 2 minor)" in severity order, or "" for no comments. */
function describeSeverities(comments: ReadonlyArray<{ severity: string }>): string {
  const order = ["blocker", "major", "minor", "nit"];
  const parts = order.map((severity) => [severity, comments.filter((comment) => comment.severity === severity).length] as const).filter(([, count]) => count);
  return parts.length ? ` (${parts.map(([severity, count]) => `${count} ${severity}`).join(", ")})` : "";
}

/** "1 added (R5), 1 changed (R2), 1 removed (R3)", or "no comment changed". */
export function describeRevision(changes: RevisionChanges | undefined): string {
  const parts = [
    [changes?.added.map((comment) => comment.id) ?? [], "added"],
    [changes?.revised.map(({ comment }) => comment.id) ?? [], "changed"],
    [changes?.removed.map((comment) => comment.id) ?? [], "removed"],
  ] as const;
  const text = parts.filter(([list]) => list.length).map(([list, verb]) => `${list.length} ${verb} (${list.join(", ")})`);
  return text.length ? text.join(", ") : "no comment changed";
}

/** The same change requests (IDs), in any order. */
function sameIds(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return a.length === b.length && a.every((value) => b.includes(value));
}

/** Every final-review comment ID the review has had (the user's working copy and each final review), never reused. */
function usedFinalIds(review: CodeReview): string[] {
  return [
    ...(review.curated ?? []).map((comment) => comment.id),
    ...review.rounds.flatMap((round) => (round.phase === "final" ? (round.entries[0]?.final?.comments.map((comment) => comment.id) ?? []) : [])),
  ];
}

/**
 * The comments a revision of a finished review may keep by their ID: the user's working copy, and the versions of the
 * revision written before this round from the same working copy (a later version of a comment wins).
 */
function carriedComments(workingCopy: readonly CuratedComment[], review: CodeReview, round: ReviewRound): CarriedComment[] {
  const carried = new Map<string, CarriedComment>(workingCopy.map((comment) => [comment.id, { id: comment.id, file: comment.file, body: comment.body, sources: comment.sources }]));
  for (const candidate of review.rounds) {
    if (candidate.n >= round.n || candidate.phase !== "final" || !sameIds(candidate.requests, round.requests) || candidate.basis !== round.basis) continue;
    for (const comment of candidate.entries[0]?.final?.comments ?? []) carried.set(comment.id, { id: comment.id, file: comment.file, body: comment.body, sources: comment.sources });
  }
  return [...carried.values()];
}
