import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AgentDriver, AgentHandle, AgentObserver } from "../agents/driver.ts";
import { discoverContext, readFrontmatter, ROLE_SKILLS, skillRootsIn, type HubSkills } from "../context.ts";
import { exportTree } from "../git.ts";
import type { Store } from "../store.ts";
import {
  RETRO_DECISIONS,
  type NewCommEntry,
  type Repo,
  type RetroCandidate,
  type RetroDecision,
  type RetroTarget,
  type Task,
  type TaskRetro,
} from "../types.ts";
import { CancelledError, errorMessage, firstLine, HttpError, nowIso, randomId, settledWithin, truncate } from "../util.ts";
import { createZip } from "../zip.ts";
import { isRetroLevel, pickProposals, retroBundle } from "./bundle.ts";
import { collectEvidence, setupEvidence } from "./evidence.ts";
import { NUDGE_RETRO, retroPrompt, retroSystemPrompt, type RetroEnvironment } from "./prompts.ts";
import { normalizeRetro, retroTodo } from "./report.ts";

const HUB_ROOT = path.join(import.meta.dirname, "..", "..");
/** The hub's retro skill: kept outside skills/, so only the Retrospective action loads it - never a task's agent. */
export const RETRO_SKILL_FILE = path.join(HUB_ROOT, "manual-skills", "retro", "SKILL.md");
/** What the retro agent may read of the hub itself, for proposals to the hub: its agent prompts and its README. */
export const HUB_READ_ROOTS = [path.join(HUB_ROOT, "src", "agents"), path.join(HUB_ROOT, "README.md")];
const STOP_GRACE_MS = 30_000;
/** How often the retro agent's last sign of life is published while it streams (as for task agents). */
const HEARTBEAT_PUBLISH_MS = 30_000;
const TARGET_NAMES: Record<RetroTarget, string> = { repo: "repository", ci: "CI", hub: "Agent Hub" };
/** The repository's other tasks the evidence picks its history from (it keeps those with review comments). */
const HISTORY_CANDIDATES = 40;
const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** The repository's other finished tasks, most recently finished first. */
function historyOf(tasks: readonly Task[], task: Task, isActive: (id: string) => boolean): Task[] {
  const when = (other: Task) => String(other.finishedAt ?? other.updatedAt ?? "");
  return tasks
    .filter((other) => other && other.id !== task.id && other.repoId === task.repoId && FINISHED.has(other.status) && !isActive(other.id))
    .sort((a, b) => when(b).localeCompare(when(a)))
    .slice(0, HISTORY_CANDIDATES);
}

export interface RetroDeps {
  store: Store;
  driver: AgentDriver;
  /** `deleteSessions` resolves to false when no running runtime could delete them (they are kept for a retry). */
  runtime: { isReady(): boolean; deleteSessions(sessionIds: readonly string[]): Promise<boolean> };
  worktreesDir: string;
  hubSkills?: HubSkills;
  skillFile?: string;
  hubReadRoots?: readonly string[];
  /** The task is queued or running (its retrospective waits until it has finished). */
  isTaskActive(id: string): boolean;
  publish(task: Task): void;
  scheduleUpdate(task: Task): void;
  /** Posts on the manager's message log, which the Agents page shows (a retrospective is outside the task's stages). */
  comm(task: Task, entry: NewCommEntry): void;
}

/**
 * Retrospectives of finished tasks, run when the user asks: the hub extracts sanitized evidence from the task's record
 * and timeline, and a separate, confined agent - reading only that evidence, a copy of the repository's files and the
 * hub's skills and prompts - proposes changes to the agents' environment for the user to triage.
 */
export class RetroRunner {
  private readonly deps: RetroDeps;
  private readonly runs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** Sessions `sweep` is deleting. */
  private readonly deleting = new Set<string>();

  constructor(deps: RetroDeps) {
    this.deps = deps;
  }

  /** Each retrospective works in a copy of the repository's files in here. */
  private get folder(): string {
    return path.join(this.deps.worktreesDir, "retro");
  }

  isRunning(id: string): boolean {
    return this.runs.has(id);
  }

  /**
   * A retrospective the last hub stop interrupted is over: the user can run it again. Nothing runs yet, so every copy
   * left in the retrospectives' folder is a leftover; their sessions stay on record until `sweep` deletes them.
   */
  init(): void {
    for (const task of this.deps.store.tasks) {
      if (task.retro?.status !== "running") continue;
      task.retro.status = "failed";
      task.retro.error = "The hub stopped while the retrospective ran. Run it again.";
      task.retro.finishedAt ??= nowIso();
      delete task.retro.activity;
      delete task.retro.heartbeatAt;
      this.deps.store.saveTask(task);
      this.deps.comm(task, { from: "manager", to: "user", kind: "lifecycle", text: outcome(task.retro) });
    }
    try {
      fs.rmSync(this.folder, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.warn(`[retro] Could not remove ${this.folder}: ${errorMessage(error)}`);
    }
  }

  /**
   * Deletes the sessions of retrospectives that are over but whose session is still on record - a hub stop cut them
   * short, or the runtime was not running when they ended - once the runtime is signed in. A session stays on record
   * until a running runtime deleted it.
   */
  sweep(): void {
    if (!this.deps.runtime.isReady()) return;
    for (const task of this.deps.store.tasks) {
      const retro = task.retro;
      const sessionId = retro?.sessionId;
      if (!retro || !sessionId || this.runs.has(task.id) || this.deleting.has(sessionId)) continue;
      this.deleting.add(sessionId);
      void this.deps.runtime
        .deleteSessions([sessionId])
        .catch(() => false)
        .then((deleted) => {
          this.deleting.delete(sessionId);
          if (!deleted || retro.sessionId !== sessionId) return;
          delete retro.sessionId;
          if (task.retro === retro && this.deps.store.getTask(task.id) === task) this.deps.store.saveTask(task);
        });
    }
  }

  start(task: Task, input: { model?: unknown }): Task {
    const { store, runtime } = this.deps;
    if (this.runs.has(task.id)) throw new HttpError(409, "A retrospective of this task is already running");
    if (this.deps.isTaskActive(task.id)) throw new HttpError(409, "The task is still in progress: look back on it once it has finished");
    if (!task.baseSha || !(task.agents?.length || task.sessions.length)) throw new HttpError(400, "The task never ran, so there is nothing to look back on");
    if (input.model !== undefined && input.model !== null && typeof input.model !== "string") throw new HttpError(400, "'model' must be a string");
    const repo = store.getRepo(task.repoId);
    if (!repo) throw new HttpError(400, `The task's repository (${task.repoName}) is no longer registered`);
    if (!runtime.isReady()) throw new HttpError(401, "Sign in to GitHub Copilot first");
    const model = (typeof input.model === "string" ? input.model.trim() : "") || store.settings.managerModel || task.managerModel || task.authorModel;
    if (model.length > 200) throw new HttpError(400, "'model' is too long");
    // The session of the retrospective this one replaces goes first, if a hub stop left it behind.
    this.sweep();
    task.retro = {
      status: "running",
      model,
      startedAt: nowIso(),
      sha: task.baseSha,
      activity: "Collecting the evidence",
      gaps: [],
      candidates: [],
      toolCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 },
    };
    this.deps.comm(task, { from: "user", to: "manager", kind: "lifecycle", text: `Retrospective requested on ${model}: look back on the run and propose changes to the agents' environment` });
    this.deps.publish(task);
    const controller = new AbortController();
    const done = this.run(task, repo, task.retro, controller.signal).finally(() => this.runs.delete(task.id));
    this.runs.set(task.id, { controller, done });
    return task;
  }

  cancel(task: Task): Task {
    const run = this.runs.get(task.id);
    if (run) {
      if (!run.controller.signal.aborted) this.deps.comm(task, { from: "user", to: "manager", kind: "lifecycle", text: "Stop requested; stopping the retrospective agent" });
      run.controller.abort();
      return task;
    }
    // A retrospective marked as running that no run here works on (it came with data from another hub) is over.
    if (task.retro?.status !== "running") throw new HttpError(409, "No retrospective of this task is running");
    task.retro.status = "cancelled";
    task.retro.finishedAt = nowIso();
    delete task.retro.activity;
    delete task.retro.heartbeatAt;
    this.deps.comm(task, { from: "user", to: "manager", kind: "lifecycle", text: "Stopped the retrospective (no agent was working on it on this hub)" });
    this.sweep();
    this.deps.publish(task);
    return task;
  }

  /** The user's triage of a proposal: accepted, rejected, deferred, or undecided again (null). */
  decide(task: Task, candidateId: string, value: unknown): Task {
    const candidate = this.candidate(task, candidateId);
    if (value === null || value === undefined || value === "") {
      delete candidate.decision;
      delete candidate.decidedAt;
    } else {
      if (!RETRO_DECISIONS.includes(value as RetroDecision)) throw new HttpError(400, `'decision' must be one of: ${RETRO_DECISIONS.join(", ")} (or null)`);
      candidate.decision = value as RetroDecision;
      candidate.decidedAt = nowIso();
    }
    this.deps.publish(task);
    return task;
  }

  /** What a to-do for the proposal holds; refused while one made of it is still on the list. */
  todoFor(task: Task, candidateId: string): { title: string; description: string; repoId?: string } {
    const candidate = this.candidate(task, candidateId);
    if (candidate.todoId && this.deps.store.getTodo(candidate.todoId)) throw new HttpError(409, `${candidate.id} is already on the to-do list as ${candidate.todoId}`);
    return retroTodo(task, candidate, task.retro?.standards);
  }

  /** Making a to-do of a proposal accepts it. */
  linkTodo(task: Task, candidateId: string, todoId: string): Task {
    const candidate = this.candidate(task, candidateId);
    candidate.todoId = todoId;
    candidate.decision = "accepted";
    candidate.decidedAt = nowIso();
    this.deps.publish(task);
    return task;
  }

  /**
   * The proposals for the repository (its agent setup and CI) or for Agent Hub, as a .zip an agent can apply: the ones
   * `proposals` names, by default those the user neither deferred nor rejected.
   */
  zip(task: Task, input: { level?: unknown; proposals?: unknown }): { fileName: string; data: Buffer; proposals: string[] } {
    const retro = task.retro;
    if (retro?.status !== "done") throw new HttpError(409, "The task has no finished retrospective");
    if (!isRetroLevel(input.level)) throw new HttpError(400, "'level' must be repo (the repository's agent setup and CI) or hub (Agent Hub)");
    const picked = pickProposals(retro, input.level, input.proposals);
    const bundle = retroBundle(task, retro, input.level, picked, (todoId) => Boolean(this.deps.store.getTodo(todoId)));
    const data = createZip(
      bundle.files.map((file) => ({ path: file.path, data: file.content })),
      new Date(retro.finishedAt ?? retro.startedAt),
    );
    return { fileName: bundle.fileName, data, proposals: picked.map((candidate) => candidate.id) };
  }

  async idle(): Promise<void> {
    while (this.runs.size) await Promise.all([...this.runs.values()].map((run) => run.done));
  }

  async shutdown(): Promise<void> {
    const runs = [...this.runs.values()];
    for (const run of runs) run.controller.abort();
    await settledWithin(Promise.all(runs.map((run) => run.done)), 5000);
  }

  private candidate(task: Task, id: string): RetroCandidate {
    if (task.retro?.status !== "done") throw new HttpError(409, "The task has no finished retrospective");
    const candidate = task.retro.candidates.find((item) => item.id === id);
    if (!candidate) throw new HttpError(404, `The retrospective has no proposal ${id}`);
    return candidate;
  }

  private async run(task: Task, repo: Repo, retro: TaskRetro, signal: AbortSignal): Promise<void> {
    const { store, driver, runtime, hubSkills } = this.deps;
    const hubReadRoots = this.deps.hubReadRoots ?? HUB_READ_ROOTS;
    let dir: string | null = null;
    let handle: AgentHandle | null = null;
    const result: { value: ReturnType<typeof normalizeRetro> | null } = { value: null };
    const abort = () => void handle?.abort();
    signal.addEventListener("abort", abort, { once: true });
    const check = () => {
      if (signal.aborted) throw new CancelledError("The retrospective was stopped");
    };
    try {
      const skill = readFrontmatter((await fsp.readFile(this.deps.skillFile ?? RETRO_SKILL_FILE, "utf8")).replace(/\r\n/g, "\n")).body;
      const events = await store.readEvents(task.id, { limit: Number.MAX_SAFE_INTEGER });
      // The repository's setup and coding standards, found again in the commit's files (with the hub's current setting
      // for the repository) rather than taken from the task's record.
      this.activity(task, retro, "Finding the repository's agent setup and coding standards");
      let context = task.context;
      let fresh = false;
      try {
        context = await discoverContext(repo.path, retro.sha, { standards: repo.standards });
        fresh = true;
      } catch (error) {
        console.warn(`[retro] Could not read the setup of ${repo.name} at ${retro.sha.slice(0, 10)}: ${errorMessage(error)}`);
      }
      check();
      if (context?.standards) retro.standards = context.standards;
      const evidence = collectEvidence(task, events, {
        standards: context?.standards,
        instructionScopes: context?.instructionScopes,
        history: historyOf(store.tasks, task, this.deps.isTaskActive),
      });
      retro.metrics = evidence.metrics;
      retro.gaps = evidence.gaps;
      if (evidence.history.length) retro.history = evidence.history;
      if (!fresh) {
        retro.gaps.push(
          `The hub could not read the repository's files at ${retro.sha.slice(0, 10)}: the setup shown is the one recorded with the task${context?.standards ? "" : ", and where the repository keeps its coding standards is unknown"}.`,
        );
      }
      this.activity(task, retro, "Copying the repository's files");
      check();
      // A plain copy of the commit's files (no git): nothing there leads to the repository's other branches, where a
      // Data sync branch would hold the hub's raw task data.
      const copy = path.join(this.folder, `${task.id}-${randomId(6)}`);
      dir = copy;
      await exportTree(repo.path, retro.sha, copy);
      check();
      const env: RetroEnvironment = {
        worktree: copy,
        repoName: task.repoName,
        sha: retro.sha,
        ...(hubSkills?.dir ? { hubSkillsDir: hubSkills.dir } : {}),
        hubReadRoots,
        ...(context?.standards ? { standards: context.standards } : {}),
      };
      const allowed = ROLE_SKILLS.retro;
      handle = await driver.start({
        taskId: task.id,
        role: "retro",
        model: retro.model,
        title: task.title,
        workingDirectory: copy,
        systemPrompt: retroSystemPrompt(skill, env),
        readOnly: true,
        confined: true,
        // Found in the copy, not taken from the task's record: a record loaded by Data sync could name any folder.
        skillDirectories: [...skillRootsIn(copy), ...(hubSkills?.dir ? [hubSkills.dir] : [])],
        disabledSkills: (hubSkills?.skills ?? []).map((item) => item.name).filter((name) => !allowed.includes(name)),
        readRoots: [...hubReadRoots],
        submit: {
          kind: "retro",
          onSubmit: (input) => {
            const value = normalizeRetro(input, task, { history: evidence.history, standards: context?.standards });
            result.value = value;
            this.deps.comm(task, { from: "retro", to: "manager", kind: "submit", text: `Submitted ${proposals(value.candidates)}: ${truncate(firstLine(value.summary), 160)}` });
          },
        },
        observer: this.observer(task, retro),
        askUser: async () => "Nobody can answer during a retrospective: proceed with your best judgment and say what you assumed.",
        turnTimeoutMs: store.settings.turnTimeoutMinutes * 60_000,
      });
      retro.sessionId = handle.sessionId;
      const redactions = evidence.metrics.redactions;
      this.deps.comm(task, {
        from: "manager",
        to: "retro",
        kind: "spawn",
        text: `Started a retrospective session on ${retro.model} (read-only, no commands): a copy of ${task.repoName} at ${retro.sha.slice(0, 10)} and the hub's sanitized evidence of ${events.length} timeline event${events.length === 1 ? "" : "s"}${redactions ? ` (${redactions} redacted)` : ""}${evidence.gaps.length ? `; ${evidence.gaps.length} gap${evidence.gaps.length === 1 ? "" : "s"} in it` : ""}`,
      });
      this.deps.publish(task);
      check();
      this.activity(task, retro, "Reading the evidence");
      this.deps.comm(task, { from: "manager", to: "retro", kind: "assign", text: "Look back on the run and propose changes to the agents' environment: the repository's agent setup, its CI and Agent Hub" });
      await handle.send(retroPrompt(task, evidence, setupEvidence(context), env));
      if (!result.value) {
        check();
        this.deps.comm(task, { from: "manager", to: "retro", kind: "nudge", text: "Your turn ended without submit_retro - submit your findings" });
        await handle.send(NUDGE_RETRO);
      }
      check();
      if (!result.value) throw new Error("The retrospective agent finished without submitting its findings");
      retro.summary = result.value.summary;
      retro.candidates = result.value.candidates;
      retro.status = "done";
    } catch (error) {
      retro.status = signal.aborted ? "cancelled" : "failed";
      if (!signal.aborted) retro.error = truncate(errorMessage(error), 1000);
    } finally {
      signal.removeEventListener("abort", abort);
      retro.finishedAt = nowIso();
      delete retro.activity;
      delete retro.heartbeatAt;
      if (handle) {
        await settledWithin(handle.dispose(), STOP_GRACE_MS);
        // A runtime that is not running deletes nothing: the session then stays on record for `sweep`.
        if (await runtime.deleteSessions([handle.sessionId]).catch(() => false)) delete retro.sessionId;
        this.deps.comm(task, { from: "manager", to: "retro", kind: "release", text: `Closed the session (${retro.status === "done" ? "done" : retro.status === "cancelled" ? "stopped" : "failed"})` });
      }
      if (dir) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
      this.deps.comm(task, { from: "manager", to: "user", kind: "lifecycle", text: outcome(retro) });
      if (store.getTask(task.id) === task) this.deps.publish(task);
    }
  }

  private observer(task: Task, retro: TaskRetro): AgentObserver {
    const ignore = () => undefined;
    let beatPublished = 0;
    return {
      onDelta: ignore,
      onMessage: ignore,
      onInfo: ignore,
      onError: ignore,
      onHeartbeat: () => {
        if (retro.status !== "running") return;
        retro.heartbeatAt = nowIso();
        const now = Date.now();
        if (now - beatPublished < HEARTBEAT_PUBLISH_MS) return;
        beatPublished = now;
        this.deps.scheduleUpdate(task);
      },
      onToolDone: ignore,
      onIntent: (text) => this.activity(task, retro, text),
      onToolStart: (info) => {
        if (info.subAgent) return;
        retro.toolCalls++;
        this.activity(task, retro, info.label);
      },
      onUsage: (usage) => {
        retro.usage.inputTokens += usage.inputTokens;
        retro.usage.outputTokens += usage.outputTokens;
        retro.usage.premiumRequests += usage.premiumRequests;
        retro.usage.modelCalls += 1;
        this.deps.scheduleUpdate(task);
      },
    };
  }

  private activity(task: Task, retro: TaskRetro, text: string): void {
    if (retro.status !== "running") return;
    retro.activity = truncate(firstLine(text), 200);
    this.deps.scheduleUpdate(task);
  }
}

/** "2 proposals (1 high, 1 low)" */
function proposals(candidates: readonly RetroCandidate[]): string {
  const counts = (["high", "medium", "low"] as const)
    .map((severity) => [severity, candidates.filter((candidate) => candidate.severity === severity).length] as const)
    .filter(([, count]) => count)
    .map(([severity, count]) => `${count} ${severity}`);
  return `${candidates.length} proposal${candidates.length === 1 ? "" : "s"}${counts.length ? ` (${counts.join(", ")})` : ""}`;
}

/** What the retrospective came to, for the user. */
function outcome(retro: TaskRetro): string {
  if (retro.status === "cancelled") return "Retrospective stopped before it finished";
  if (retro.status !== "done") return `Retrospective failed: ${truncate(firstLine(retro.error ?? "unknown error"), 200)}`;
  if (!retro.candidates.length) return "Retrospective ready: nothing worth changing";
  const targets = (["repo", "ci", "hub"] as const)
    .map((target) => [TARGET_NAMES[target], retro.candidates.filter((candidate) => candidate.target === target).length] as const)
    .filter(([, count]) => count)
    .map(([name, count]) => `${name} ${count}`);
  return `Retrospective ready: ${proposals(retro.candidates)} to triage - ${targets.join(", ")}`;
}
