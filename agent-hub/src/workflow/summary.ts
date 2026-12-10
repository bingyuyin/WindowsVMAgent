import {
  RETRO_DECISIONS,
  type Activity,
  type AgentInfo,
  type Phase,
  type PullRequestInfo,
  type PushInfo,
  type RetroCandidate,
  type RetroDecision,
  type StageKind,
  type StageStatus,
  type Task,
  type TaskKind,
  type TaskRetro,
  type TaskStatus,
  type TestRunInfo,
  type TestStatus,
  type Usage,
  type Verdict,
} from "../types.ts";
import { firstLine, truncate } from "../util.ts";

export interface TaskSummary {
  id: string;
  title: string;
  kind: TaskKind;
  repoId: string;
  repoName: string;
  /** The to-do the task was created from. */
  todoId?: string;
  baseRef: string;
  branch?: string;
  status: TaskStatus;
  phase: Phase;
  phaseStartedAt?: string;
  currentStage?: StageKind;
  currentRound: number;
  maxRounds: number;
  roundsBudget?: number;
  activity?: Activity;
  authorModel: string;
  reviewerModel: string;
  resolverModel?: string;
  managerModel?: string;
  agents: Array<
    Pick<AgentInfo, "role" | "status" | "model" | "assignment" | "lastActivity" | "branch" | "updatedAt" | "turns" | "rounds" | "usage">
  >;
  approved: boolean | null;
  /** The stage the outcome describes (the code's stage that holds the approval back, else the last stage). */
  outcomeStage?: StageKind;
  shortStat?: string;
  openComments?: number;
  /** Stages that did not run (the tests wait for an approved coding stage). */
  notRun?: StageKind[];
  /** The tests could not verify the change (blocked, or failing only because of the environment). */
  testsUnverified?: "blocked" | "environment";
  /** What the user should check before merging. */
  warning?: string;
  docPath?: string;
  /** Auto tasks: the stages the manager planned (agents are created per stage), or the change it planned to review. */
  plan?: { stages: StageKind[]; rationale: string; fallback?: boolean; direct?: boolean; review?: { target: string } };
  tests?: Pick<TestRunInfo, "status" | "total" | "passed" | "failed" | "skipped">;
  push?: Pick<PushInfo, "status" | "remote" | "branch" | "webUrl" | "reason">;
  pullRequest?: Pick<PullRequestInfo, "url" | "number" | "draft">;
  /** Code review tasks: what is reviewed and where the review stands. */
  review?: {
    target: string;
    pullRequest?: { number: number; url?: string };
    comments: number;
    kept: number;
    agreed: boolean | null;
    published: boolean;
  };
  peerReviewerModel?: string;
  needsInput: boolean;
  /** A change request the user queued while the task runs (the start of its text). */
  queuedRequest?: { text: string; queuedAt: string; updatedAt: string };
  /** The task's retrospective (the Agents page shows its agent at work; the Retrospectives page lists it). */
  retro?: Pick<TaskRetro, "status" | "model" | "activity" | "heartbeatAt" | "startedAt" | "finishedAt" | "toolCalls" | "error"> & {
    proposals: number;
    /** Proposals the user has not decided on yet. */
    undecided: number;
    /** The first line of the retro agent's summary. */
    summary?: string;
    /** Its proposals, briefly. */
    items: Array<Pick<RetroCandidate, "id" | "severity" | "category" | "target" | "title" | "decision" | "todoId">>;
  };
  error?: string;
  stages: Array<{
    kind: StageKind;
    status: StageStatus;
    rounds: Array<{ n: number; verdict: Verdict | null; comments: number; authored: boolean; testStatus?: TestStatus; byUser?: boolean }>;
  }>;
  usage: Usage;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export function summarizeTask(task: Task): TaskSummary {
  // A record loaded by Data sync is checked by summarizing it: a malformed retrospective must not make it fail.
  const retro = task.retro && Array.isArray(task.retro.candidates) ? task.retro : undefined;
  const retroItems = (retro?.candidates ?? [])
    .filter((candidate) => candidate && typeof candidate === "object")
    .map((candidate) => ({
      // Text only: String() throws on some JSON objects ({"toString": 1}).
      id: typeof candidate.id === "string" ? candidate.id : "",
      severity: candidate.severity,
      category: candidate.category,
      target: candidate.target,
      title: typeof candidate.title === "string" ? truncate(candidate.title, 160) : "",
      // A decision another hub's data spells otherwise is no decision: the proposal is still to triage.
      ...(RETRO_DECISIONS.includes(candidate.decision as RetroDecision) ? { decision: candidate.decision } : {}),
      ...(candidate.todoId ? { todoId: candidate.todoId } : {}),
    }));
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    repoId: task.repoId,
    repoName: task.repoName,
    todoId: task.todoId,
    baseRef: task.baseRef,
    branch: task.branch,
    status: task.status,
    phase: task.phase,
    phaseStartedAt: task.phaseStartedAt,
    currentStage: task.currentStage,
    currentRound: task.currentRound,
    maxRounds: task.maxRounds,
    roundsBudget: task.roundsBudget,
    activity: task.activity,
    authorModel: task.authorModel,
    reviewerModel: task.reviewerModel,
    resolverModel: task.resolverModel,
    managerModel: task.managerModel,
    agents: (task.agents ?? []).map(({ role, status, model, assignment, lastActivity, branch, updatedAt, turns, rounds, usage }) => ({
      role,
      status,
      model,
      assignment,
      lastActivity,
      branch,
      updatedAt,
      turns,
      rounds,
      usage,
    })),
    approved: task.result ? task.result.approved : null,
    ...(task.result?.outcomeStage ? { outcomeStage: task.result.outcomeStage } : {}),
    shortStat: task.result?.shortStat,
    openComments: task.result?.openComments,
    ...(task.result?.notRun?.length ? { notRun: task.result.notRun } : {}),
    ...(task.result?.testsUnverified ? { testsUnverified: task.result.testsUnverified } : {}),
    ...(task.result?.warning ? { warning: task.result.warning } : {}),
    docPath: task.result?.docPath ?? task.stages.find((stage) => stage.docPath)?.docPath,
    plan: task.plan
      ? {
          stages: task.plan.stages,
          rationale: task.plan.rationale,
          fallback: task.plan.fallback,
          ...(task.plan.direct ? { direct: true } : {}),
          ...(task.plan.review ? { review: { target: task.plan.review.target } } : {}),
        }
      : undefined,
    tests: task.result?.tests
      ? {
          status: task.result.tests.status,
          total: task.result.tests.total,
          passed: task.result.tests.passed,
          failed: task.result.tests.failed,
          skipped: task.result.tests.skipped,
        }
      : undefined,
    push: task.push
      ? { status: task.push.status, remote: task.push.remote, branch: task.push.branch, webUrl: task.push.webUrl, reason: task.push.reason }
      : undefined,
    pullRequest: task.pullRequest ? { url: task.pullRequest.url, number: task.pullRequest.number, draft: task.pullRequest.draft } : undefined,
    review: task.review
      ? {
          target: task.review.target.pullRequest ? `#${task.review.target.pullRequest.number}` : task.review.target.headRef,
          pullRequest: task.review.target.pullRequest ? { number: task.review.target.pullRequest.number, url: task.review.target.pullRequest.url } : undefined,
          comments: task.review.curated?.length ?? task.review.final?.comments.length ?? 0,
          kept: task.review.curated?.filter((comment) => comment.decision === "keep").length ?? 0,
          agreed: task.review.signoff ? task.review.signoff.agreed : null,
          published: Boolean(task.review.publications?.some((publication) => publication.main)),
        }
      : undefined,
    peerReviewerModel: task.peerReviewerModel,
    needsInput: Boolean(task.pendingInput),
    ...(task.queuedRequest
      ? { queuedRequest: { text: truncate(task.queuedRequest.text, 300), queuedAt: task.queuedRequest.queuedAt, updatedAt: task.queuedRequest.updatedAt } }
      : {}),
    ...(retro
      ? {
          retro: {
            status: retro.status,
            model: retro.model,
            ...(retro.activity ? { activity: retro.activity } : {}),
            ...(retro.heartbeatAt ? { heartbeatAt: retro.heartbeatAt } : {}),
            startedAt: retro.startedAt,
            ...(retro.finishedAt ? { finishedAt: retro.finishedAt } : {}),
            toolCalls: retro.toolCalls,
            ...(typeof retro.error === "string" && retro.error ? { error: truncate(retro.error, 300) } : {}),
            proposals: retroItems.length,
            undecided: retroItems.filter((item) => !item.decision).length,
            ...(typeof retro.summary === "string" && retro.summary.trim() ? { summary: truncate(firstLine(retro.summary), 240) } : {}),
            items: retroItems,
          },
        }
      : {}),
    error: task.error,
    stages: task.stages.map((stage) => ({
      kind: stage.kind,
      status: stage.status,
      rounds: stage.rounds.map((round) => ({
        n: round.n,
        verdict: round.review?.verdict ?? null,
        comments: round.review?.comments.length ?? 0,
        authored: Boolean(round.author),
        testStatus: round.review?.testRun?.status,
        byUser: round.review?.by === "user" || undefined,
      })),
    })),
    usage: task.usage,
    attempt: task.attempt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
  };
}
