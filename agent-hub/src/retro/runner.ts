import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AgentDriver, AgentHandle, AgentObserver } from "../agents/driver.ts";
import { readFrontmatter, ROLE_SKILLS, skillRootsIn, type HubSkills } from "../context.ts";
import { exportTree, isInside } from "../git.ts";
import type { Store } from "../store.ts";
import { RETRO_DECISIONS, type RepoContext, type Repo, type RetroCandidate, type RetroDecision, type Task, type TaskRetro } from "../types.ts";
import { CancelledError, errorMessage, firstLine, HttpError, nowIso, randomId, settledWithin, truncate } from "../util.ts";
import { collectEvidence, setupEvidence } from "./evidence.ts";
import { NUDGE_RETRO, retroPrompt, retroSystemPrompt, type RetroEnvironment } from "./prompts.ts";
import { normalizeRetro, retroTodo } from "./report.ts";

const HUB_ROOT = path.join(import.meta.dirname, "..", "..");
/** The hub's retro skill: kept outside skills/, so only the Retrospective action loads it - never a task's agent. */
export const RETRO_SKILL_FILE = path.join(HUB_ROOT, "manual-skills", "retro", "SKILL.md");
/** What the retro agent may read of the hub itself, for proposals to the hub: its agent prompts and its README. */
export const HUB_READ_ROOTS = [path.join(HUB_ROOT, "src", "agents"), path.join(HUB_ROOT, "README.md")];
/** Where repositories keep a retro routing map (design T-041), besides a skill named agent-retro or retro. */
const ROUTING_MAPS = [".github/skills/agent-retro/SKILL.md", ".agents/skills/agent-retro/SKILL.md", ".claude/skills/agent-retro/SKILL.md", "docs/agent-retro/SKILL.md"];
const STOP_GRACE_MS = 30_000;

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
      this.deps.store.saveTask(task);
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
    this.deps.publish(task);
    const controller = new AbortController();
    const done = this.run(task, repo, task.retro, controller.signal).finally(() => this.runs.delete(task.id));
    this.runs.set(task.id, { controller, done });
    return task;
  }

  cancel(task: Task): Task {
    const run = this.runs.get(task.id);
    if (run) {
      run.controller.abort();
      return task;
    }
    // A retrospective marked as running that no run here works on (it came with data from another hub) is over.
    if (task.retro?.status !== "running") throw new HttpError(409, "No retrospective of this task is running");
    task.retro.status = "cancelled";
    task.retro.finishedAt = nowIso();
    delete task.retro.activity;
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
    return retroTodo(task, candidate);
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
      const evidence = collectEvidence(task, await store.readEvents(task.id, { limit: Number.MAX_SAFE_INTEGER }));
      retro.metrics = evidence.metrics;
      retro.gaps = evidence.gaps;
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
        ...(routingMapIn(task.context, copy) ? { routingMap: routingMapIn(task.context, copy) } : {}),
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
            result.value = normalizeRetro(input, task);
          },
        },
        observer: this.observer(task, retro),
        askUser: async () => "Nobody can answer during a retrospective: proceed with your best judgment and say what you assumed.",
        turnTimeoutMs: store.settings.turnTimeoutMinutes * 60_000,
      });
      retro.sessionId = handle.sessionId;
      this.deps.publish(task);
      check();
      this.activity(task, retro, "Reading the evidence");
      await handle.send(retroPrompt(task, evidence, setupEvidence(task.context), env));
      if (!result.value) {
        check();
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
      if (handle) {
        await settledWithin(handle.dispose(), STOP_GRACE_MS);
        // A runtime that is not running deletes nothing: the session then stays on record for `sweep`.
        if (await runtime.deleteSessions([handle.sessionId]).catch(() => false)) delete retro.sessionId;
      }
      if (dir) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
      if (store.getTask(task.id) === task) this.deps.publish(task);
    }
  }

  private observer(task: Task, retro: TaskRetro): AgentObserver {
    const ignore = () => undefined;
    return {
      onDelta: ignore,
      onMessage: ignore,
      onInfo: ignore,
      onError: ignore,
      onHeartbeat: ignore,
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

/**
 * The repository's retro routing map (design T-041): a skill named agent-retro (or retro), or one of the usual files -
 * a file of the copy, whatever path the task's record names.
 */
function routingMapIn(context: RepoContext | undefined, copy: string): string | undefined {
  const named = context?.skills.find((skill) => skill.source === "repo" && /^(agent-)?retro$/i.test(skill.name))?.path;
  return [...(named ? [named] : []), ...ROUTING_MAPS].find((file) => isInside(copy, path.join(copy, file)) && fs.existsSync(path.join(copy, file)));
}
