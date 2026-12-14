import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { evaluateChatPermission, type ChatPermissionRequest } from "./agents/policy.ts";
import type { Bus } from "./bus.ts";
import { instructionFilesIn, MAX_RELATED_REPOS, skillRootsIn, type HubSkills } from "./context.ts";
import { isInside } from "./git.ts";
import type { Store } from "./store.ts";
import { buildTaskMaterial, materialVersion, type MaterialFile, type TaskMaterial } from "./taskContext.ts";
import { CHAT_ACCESS, type Chat, type ChatAccess, type ChatApproval, type ChatItem, type ChatSummary, type ChatTaskDelivery, type ChatTaskRef } from "./types.ts";
import { errorMessage, firstLine, HttpError, nowIso, randomId, truncate } from "./util.ts";

/** What the Copilot runtime reports while a chat's agent answers, reduced to what the chat shows. */
export type ChatEvent =
  | { type: "delta"; messageId: string; text: string }
  | { type: "message"; messageId: string; text: string }
  | { type: "intent"; text: string }
  | { type: "tool-start"; id: string; name: string; label: string }
  | { type: "tool-done"; id: string; success: boolean; error?: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; premiumRequests: number }
  | { type: "error"; message: string }
  /** The turn ended (`aborted` when the user stopped it). */
  | { type: "idle"; aborted?: boolean };

export type ChatDecision = { kind: "approve-once" } | { kind: "reject"; feedback: string };

export interface ChatSessionSpec {
  sessionId: string;
  /** The session's name in Copilot's session list. */
  name: string;
  model: string;
  workingDirectory: string;
  systemPrompt: string;
  skillDirectories: string[];
  /** Hub skills written for the hub's workflows (document templates, comment and failure IDs). */
  disabledSkills: string[];
  /** Resume the chat's saved session instead of starting a new one. */
  resume: boolean;
  onEvent(event: ChatEvent): void;
  onPermission(request: ChatPermissionRequest): Promise<ChatDecision>;
}

export interface ChatSession {
  /** Starts a turn; the answer arrives as events, ending with "idle". */
  send(prompt: string): Promise<void>;
  abort(): Promise<void>;
  setModel(model: string): Promise<void>;
  /** Disconnects from the session; its conversation stays saved, to be resumed. */
  dispose(): Promise<void>;
}

/** Runs chat sessions: the Copilot runtime in the hub, a script in tests. */
export interface ChatBackend {
  open(spec: ChatSessionSpec): Promise<ChatSession>;
  /** Deletes a session's saved conversation. */
  remove(sessionId: string): Promise<void>;
}

export interface ChatServiceOptions {
  store: Store;
  bus: Bus;
  backend: ChatBackend;
  /** Whether the hub is signed in to Copilot (chats cannot start or answer otherwise). */
  isSignedIn: () => boolean;
  /** The signed-in account's models (`policy` "disabled": the account may not use it). */
  models: () => Promise<ReadonlyArray<{ id: string; policy: string | null }>>;
  /** The hub's best-practice skills: chat agents may load the general ones (see {@link isChatSkill}). */
  hubSkills?: HubSkills;
  /** The runtime's session-state folder, where agents keep scratch files such as plans. */
  scratchRoots?: readonly string[];
  /** How long an idle chat keeps its session open before disconnecting it (it is resumed on the next message). */
  idleMs?: number;
  /** How long Stop waits for the runtime to end the answer before ending it itself (default 5 seconds). */
  stopGraceMs?: number;
  /** How long the runtime may take to switch a model, abort, disconnect or delete a session (default 10 seconds). */
  runtimeCallMs?: number;
}

/** Fields of a new chat; `text` is its first message (optional). */
export interface ChatInput {
  model?: unknown;
  repoId?: unknown;
  access?: unknown;
  /** One of the hub's tasks for the agent to answer from. */
  taskId?: unknown;
  text?: unknown;
}

export interface ChatUpdate {
  title?: unknown;
  model?: unknown;
  access?: unknown;
  allowed?: unknown;
  /** The task the agent answers from; null (or "") for none. */
  taskId?: unknown;
}

const NEW_CHAT_TITLE = "New chat";
const MAX_TITLE = 200;
const MAX_RECAP = 30_000;
const SAVE_DELAY_MS = 300;
const DEFAULT_IDLE_MS = 30 * 60_000;
const STOP_GRACE_MS = 5000;
const RUNTIME_CALL_MS = 10_000;
const DENIED = "The user denied this. Do not try to do it another way: ask the user how they want to proceed.";
/** What the conversation says when the user changes the chat's access. */
const ACCESS_CHANGED: Record<ChatAccess, string> = {
  ask: "The agent asks before changes now.",
  "read-only": "This chat is read-only now.",
  "allow-all": "Everything is allowed now: the agent no longer asks before it changes files or runs commands.",
};

interface OpenSession {
  session: ChatSession;
  idleTimer: NodeJS.Timeout | null;
  /** The skill folders it was opened with: it opens again when the chat's task needs others. */
  skillDirectories: string[];
  /** The chat task's repositories besides the chat's own, as they were when it opened. */
  taskRepos: TaskRepo[];
}

/**
 * A repository of the chat's task that is not the chat's workspace - the task's own, or one the task is related to -
 * with the guidance the agent may read without asking: its instruction files and skill folders, found on disk.
 */
interface TaskRepo {
  name: string;
  folder: string;
  related: boolean;
  instructions: string[];
  skillRoots: string[];
}

/** The material of a chat's task, as last written to the chat's `task` folder. */
interface PreparedTask {
  /** The task's version it was built from (see {@link materialVersion}). */
  version: string;
  material: TaskMaterial;
  /** Identifies the overview: the agent gets the overview again when it changes. */
  overviewHash: string;
}

/**
 * Live chats with a Copilot agent, in a registered repository's folder or in a folder of their own. Each chat has a
 * Copilot session that holds its conversation; the hub keeps the conversation it shows (`chats/<id>/chat.json`),
 * streams the answer to the page, and asks the user before the agent changes anything (see
 * {@link evaluateChatPermission}).
 */
export class ChatService {
  private readonly options: ChatServiceOptions;
  private readonly chats = new Map<string, Chat>();
  private readonly sessions = new Map<string, OpenSession>();
  /** Sessions being opened, so that concurrent callers share one. */
  private readonly opening = new Map<string, Promise<ChatSession>>();
  /** Approvals waiting for the user, by item id. */
  private readonly approvals = new Map<string, { chatId: string; resolve: (decision: ChatDecision) => void }>();
  /** Text streamed so far, per chat and message: kept when a turn ends before the message completes. */
  private readonly streaming = new Map<string, Map<string, string>>();
  private readonly saveTimers = new Map<string, NodeJS.Timeout>();
  /** Chats whose session was replaced: the next message carries the conversation so far. */
  private readonly recap = new Set<string>();
  /** What the agent must know with the next message (the user changed the chat's access). */
  private readonly notes = new Map<string, string[]>();
  /** Turn counter per chat, so that a late timer never ends a newer turn. */
  private readonly turns = new Map<string, number>();
  /** The turn the user stopped, per chat: nothing its agent asks for afterwards goes ahead. */
  private readonly stopped = new Map<string, number>();
  /** Each chat's task material as written to its folder. */
  private readonly prepared = new Map<string, PreparedTask>();
  /** The turn whose message went to the runtime, per chat: until then, Stop has nothing to abort. */
  private readonly sent = new Map<string, number>();

  constructor(options: ChatServiceOptions) {
    this.options = options;
  }

  /** Loads the saved chats. A chat that was answering when the hub stopped is idle again. */
  load(): void {
    for (const chat of this.options.store.readChats()) {
      let changed = false;
      chat.allowed ??= { edits: false, commands: false };
      chat.usage ??= { inputTokens: 0, outputTokens: 0, premiumRequests: 0 };
      for (const item of chat.items) {
        if (item.approval?.status === "pending") {
          Object.assign(item.approval, { status: "cancelled", decidedAt: nowIso() });
          changed = true;
        }
        if (item.tool?.status === "running") {
          Object.assign(item.tool, { status: "failed", error: "Did not finish" });
          changed = true;
        }
      }
      if (chat.status === "running") {
        chat.status = "idle";
        delete chat.activity;
        chat.items.push(this.newItem({ kind: "info", text: "The hub stopped while the agent was answering, so the answer may be incomplete." }));
        changed = true;
      }
      this.chats.set(chat.id, chat);
      if (changed) this.options.store.writeChat(chat);
    }
    this.options.store.pruneChatDirs(new Set(this.chats.keys()));
  }

  /** The chats, most recently active first. */
  list(): ChatSummary[] {
    return [...this.chats.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(summarize);
  }

  get(id: string): Chat {
    const chat = this.chats.get(id);
    if (!chat) throw new HttpError(404, `Chat ${id} not found`);
    return chat;
  }

  /** The text the agent has streamed so far in the current turn, by message. */
  streamingText(id: string): Record<string, string> {
    return Object.fromEntries(this.streaming.get(id) ?? []);
  }

  /**
   * Starts a chat. Without a repository it works in a new, empty folder of its own: the runtime needs no workspace,
   * but it would otherwise work in the hub's own folder.
   */
  async create(input: ChatInput): Promise<Chat> {
    this.requireSignIn();
    const access = input.access === undefined || input.access === null || input.access === "" ? "ask" : parseAccess(input.access);
    const repoId = typeof input.repoId === "string" ? input.repoId.trim() : input.repoId === undefined || input.repoId === null ? "" : null;
    if (repoId === null) throw new HttpError(400, "'repoId' must be a string");
    const repo = repoId ? this.options.store.getRepo(repoId) : undefined;
    if (repoId && !repo) throw new HttpError(400, `Repository '${repoId}' is not registered`);
    if (repo && !isDirectory(repo.path)) throw new HttpError(400, `The folder of ${repo.name} (${repo.path}) does not exist`);
    const text = input.text === undefined || input.text === null ? "" : messageText(input.text, true);
    const task = input.taskId === undefined || input.taskId === null || input.taskId === "" ? undefined : this.taskRef(input.taskId);
    const model = await this.checkModel(input.model === undefined || input.model === null || input.model === "" ? this.options.store.settings.authorModel : input.model);

    const id = `c-${randomId(12)}`;
    const workspace = repo ? path.resolve(repo.path) : path.join(this.options.store.chatDir(id), "workspace");
    if (!repo) fs.mkdirSync(workspace, { recursive: true });
    const now = nowIso();
    const chat: Chat = {
      id,
      title: NEW_CHAT_TITLE,
      model,
      ...(repo ? { repoId: repo.id, repoName: repo.name } : {}),
      workspace,
      ...(task ? { task } : {}),
      access,
      allowed: { edits: false, commands: false },
      sessionId: `hub-chat-${id}`,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0 },
      items: [],
    };
    this.chats.set(id, chat);
    this.options.store.writeChat(chat);
    this.publishMeta(chat);
    if (text) await this.send(id, text);
    return chat;
  }

  /**
   * Renames the chat, switches its model (from the next message), changes its access or what the user allowed, or
   * the task it answers from.
   */
  async update(id: string, input: ChatUpdate): Promise<ChatSummary> {
    const chat = this.get(id);
    const title = input.title === undefined ? undefined : textField(input.title, "title", MAX_TITLE);
    if (title === "") throw new HttpError(400, "The title cannot be empty");
    const access = input.access === undefined ? undefined : parseAccess(input.access);
    const allowed = input.allowed === undefined ? undefined : parseAllowed(input.allowed);
    const task = input.taskId === undefined ? undefined : input.taskId === null || input.taskId === "" ? null : this.taskRef(input.taskId);
    const model = input.model === undefined ? undefined : await this.checkModel(input.model);
    if (model && model !== chat.model) {
      // Set before anything is awaited: a session that is still opening switches once it is open (see openSession).
      const previous = chat.model;
      chat.model = model;
      const open = this.sessions.get(id);
      if (open) {
        try {
          await deadline(open.session.setModel(model), this.runtimeCallMs);
        } catch (error) {
          if (chat.model === model) chat.model = previous;
          throw new HttpError(502, `Could not switch the model: ${errorMessage(error)}`);
        }
      }
      this.addItem(chat, { kind: "info", text: `Switched to ${model}.` });
    }
    if (title) chat.title = title;
    if (access && access !== chat.access) {
      chat.access = access;
      this.addItem(chat, { kind: "info", text: ACCESS_CHANGED[access] });
      if (chat.items.some((item) => item.kind === "user")) this.note(id, `The user changed this chat's access. ${accessRules(chat)}`);
      // Requests waiting for the user are allowed along with everything else.
      if (access === "allow-all") {
        const waiting = chat.items.filter((item) => item.approval?.status === "pending");
        for (const item of waiting) this.resolveApproval(chat, item, "allowed");
        if (waiting.length && chat.status === "running") chat.activity = "Working…";
      }
    }
    if (allowed) chat.allowed = { ...chat.allowed, ...allowed };
    if (task !== undefined && task?.id !== chat.task?.id) {
      const previous = chat.task;
      // The answer in progress may still read the material it was given: then the material goes when it ends.
      if (chat.status === "running") this.prepared.delete(chat.id);
      else this.deleteTaskMaterial(chat.id);
      if (task) {
        chat.task = task;
        this.addItem(chat, { kind: "info", text: `The agent answers from task ${task.id} · ${task.title} from your next message.` });
      } else if (previous) {
        delete chat.task;
        this.addItem(chat, { kind: "info", text: `The agent no longer answers from task ${previous.id} · ${previous.title}.` });
      }
    }
    this.touch(chat);
    this.publishMeta(chat);
    return summarize(chat);
  }

  /** Sends a message. The answer streams in as the agent writes it. */
  async send(id: string, rawText: unknown): Promise<ChatItem> {
    const chat = this.get(id);
    const text = messageText(rawText, false);
    this.requireSignIn();
    if (chat.status === "running") throw new HttpError(409, "The agent is still answering. Wait for it, or stop it first.");
    if (!chat.repoId) fs.mkdirSync(chat.workspace, { recursive: true });
    else if (!isDirectory(chat.workspace)) throw new HttpError(409, `The workspace folder ${chat.workspace} no longer exists`);
    if (chat.title === NEW_CHAT_TITLE && !chat.items.some((item) => item.kind === "user")) chat.title = titleFrom(text);
    const item = this.addItem(chat, { kind: "user", text });
    chat.status = "running";
    chat.activity = "Thinking…";
    const turn = (this.turns.get(id) ?? 0) + 1;
    this.turns.set(id, turn);
    this.publishMeta(chat);
    void this.runTurn(chat, text, turn);
    return item;
  }

  /** Stops the answer: pending approvals are denied and the turn is aborted. */
  async stop(id: string): Promise<ChatSummary> {
    const chat = this.get(id);
    if (chat.status !== "running") return summarize(chat);
    const turn = this.turns.get(id);
    if (turn !== undefined) this.stopped.set(id, turn);
    const open = this.sessions.get(id);
    // Before the message went to the runtime (its session opens, or the task's material is prepared) there is nothing
    // to abort: the turn ends now, and the message is not sent.
    if (!open || this.sent.get(id) !== turn) {
      this.finishTurn(chat, { aborted: true });
      return summarize(chat);
    }
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    // The runtime ends an aborted turn with "idle"; end it here when that does not come (or the runtime does not answer).
    const timer = setTimeout(() => {
      if (chat.status === "running" && this.turns.get(id) === turn && this.chats.get(id) === chat) this.finishTurn(chat, { aborted: true });
    }, grace);
    timer.unref?.();
    const aborting = withTimeout(open.session.abort(), grace);
    this.cancelApprovals(chat, "The user stopped the answer.");
    await aborting;
    return summarize(chat);
  }

  /** The user's answer to an approval: allow it, allow all edits (or commands) for the rest of the chat, or deny it. */
  decide(id: string, itemId: string, decision: unknown): ChatSummary {
    const chat = this.get(id);
    const item = chat.items.find((candidate) => candidate.id === itemId && candidate.approval);
    if (!item?.approval) throw new HttpError(404, "No such approval in this chat");
    if (decision !== "allow" && decision !== "allow-all" && decision !== "deny") throw new HttpError(400, "'decision' must be allow, allow-all or deny");
    if (item.approval.status !== "pending" || !this.approvals.has(itemId)) throw new HttpError(409, "This request was already decided");
    const kind = item.approval.allowAll;
    if (decision === "allow-all") {
      if (!kind) throw new HttpError(400, "This request can only be allowed once");
      chat.allowed = { ...chat.allowed, [kind]: true };
    }
    this.resolveApproval(chat, item, decision === "deny" ? "denied" : "allowed");
    // The new allowance also covers the other requests of its kind that are waiting.
    if (decision === "allow-all") {
      for (const other of chat.items) if (other.approval?.status === "pending" && other.approval.allowAll === kind) this.resolveApproval(chat, other, "allowed");
    }
    if (chat.status === "running") chat.activity = this.pendingApprovals(chat) ? "Waiting for your approval" : "Working…";
    this.touch(chat);
    this.publishMeta(chat);
    return summarize(chat);
  }

  /** Deletes the chat, its Copilot session and its own folder. A repository's folder is never touched. */
  async remove(id: string): Promise<void> {
    const chat = this.get(id);
    this.chats.delete(id);
    this.cancelApprovals(chat, "The chat was deleted.");
    const open = this.sessions.get(id);
    this.forget(id);
    const timer = this.saveTimers.get(id);
    if (timer) clearTimeout(timer);
    this.saveTimers.delete(id);
    this.streaming.delete(id);
    this.recap.delete(id);
    this.notes.delete(id);
    this.turns.delete(id);
    this.stopped.delete(id);
    this.prepared.delete(id);
    this.sent.delete(id);
    // A runtime that does not answer must not keep the chat alive.
    if (open) {
      if (chat.status === "running") await withTimeout(open.session.abort(), this.runtimeCallMs);
      await withTimeout(open.session.dispose(), this.runtimeCallMs);
    }
    // The record goes first: a folder still in use (a terminal, a server the agent started) goes at the next start.
    for (const [what, remove] of [
      ["record", () => this.options.store.deleteChatRecord(id)],
      ["folder", () => this.options.store.deleteChatDir(id)],
    ] as const) {
      try {
        remove();
      } catch (error) {
        console.warn(`[chat] Could not delete the ${what} of chat ${id}: ${errorMessage(error)}`);
      }
    }
    this.options.bus.publishGlobal({ type: "chat-removed", id });
    await withTimeout(this.options.backend.remove(chat.sessionId), this.runtimeCallMs);
  }

  private get runtimeCallMs(): number {
    return this.options.runtimeCallMs ?? RUNTIME_CALL_MS;
  }

  /** The Copilot runtime stopped or restarted: its sessions are gone. Answers in progress end; the next message resumes. */
  runtimeStopped(): void {
    for (const id of [...this.sessions.keys()]) this.forget(id);
    for (const chat of this.chats.values()) {
      if (chat.status === "running") this.finishTurn(chat, { error: "The Copilot runtime restarted while the agent was answering. Send your message again." });
    }
  }

  /** Ends answers in progress, disconnects the sessions and saves every chat (the hub is shutting down). */
  async shutdown(): Promise<void> {
    const open = [...this.sessions.entries()];
    for (const id of open.map(([id]) => id)) this.forget(id);
    await Promise.all(
      open.map(async ([id, { session }]) => {
        if (this.chats.get(id)?.status === "running") await withTimeout(session.abort(), 3000);
        await withTimeout(session.dispose(), 3000);
      }),
    );
    for (const chat of this.chats.values()) {
      if (chat.status === "running") this.finishTurn(chat, { error: "The hub stopped while the agent was answering." });
    }
    for (const [id, timer] of this.saveTimers) {
      clearTimeout(timer);
      const chat = this.chats.get(id);
      if (chat) this.options.store.writeChat(chat);
    }
    this.saveTimers.clear();
  }

  // ---- Turns -----------------------------------------------------------------------------------

  private async runTurn(chat: Chat, text: string, turn: number): Promise<void> {
    // A newer message, Stop or deleting the chat ends this turn.
    const current = (): boolean => this.chats.get(chat.id) === chat && this.turns.get(chat.id) === turn && chat.status === "running";
    try {
      for (let attempt = 1; ; attempt++) {
        const session = await this.session(chat);
        if (!current()) return;
        // The material of the task the chat has when the message goes: the user may switch it while this runs.
        let task: PreparedTask | null;
        let taskId: string | undefined;
        do {
          taskId = chat.task?.id;
          task = await this.prepareTask(chat);
          if (!current()) return;
        } while (chat.task?.id !== taskId);
        const sessionId = chat.sessionId;
        const given = chat.taskDelivered;
        const known = given?.sessionId === sessionId ? given : undefined;
        // The task's overview comes with the first message of each session, and again whenever it changed. An agent that
        // was given a task the chat no longer has (the user took it away, or the hub deleted it) hears so once.
        const changed = task && (known?.taskId !== task.material.taskId || known.overviewHash !== task.overviewHash);
        const context = task && changed ? taskContextBlock(chat, task.material, this.taskFolder(chat.id), this.sessions.get(chat.id)?.taskRepos ?? []) : null;
        const dropped = !task && known && known.taskId !== chat.task?.id ? droppedTaskNote(known, !this.options.store.getTask(known.taskId)) : null;
        const notes = [...(this.notes.get(chat.id) ?? []), ...(dropped ? [dropped] : [])];
        const prompt = [
          ...notes.map((note) => `[Note from Agent Hub: ${note}]`),
          ...(context ? [context] : []),
          ...(notes.length || context ? [""] : []),
          this.recap.has(chat.id) ? withRecap(chat, text) : text,
        ].join("\n");
        this.sent.set(chat.id, turn);
        try {
          await session.send(prompt);
        } catch (error) {
          this.sent.delete(chat.id);
          // The runtime lost the session (it restarted): open it again once.
          this.forget(chat.id);
          if (attempt >= 2) throw error;
          continue;
        }
        this.notes.delete(chat.id);
        this.recap.delete(chat.id);
        if (task && context) chat.taskDelivered = { sessionId, taskId: task.material.taskId, title: task.material.title, overviewHash: task.overviewHash };
        else if (dropped) delete chat.taskDelivered;
        if (context || dropped) this.scheduleSave(chat);
        return;
      }
    } catch (error) {
      if (current()) this.finishTurn(chat, { error: `Could not send the message: ${errorMessage(error)}` });
    }
  }

  // ---- Task context ----------------------------------------------------------------------------

  /**
   * The material of the chat's task, written to the chat's `task` folder for the agent to read (again when the task
   * changed since). Null without a task, or when the material cannot be prepared (the agent answers without it).
   */
  private async prepareTask(chat: Chat): Promise<PreparedTask | null> {
    const ref = chat.task;
    const task = ref && this.options.store.getTask(ref.id);
    if (ref && !task) {
      delete chat.task;
      this.addItem(chat, { kind: "info", text: `Task ${ref.id} is no longer in the hub, so the agent answers without it.` });
      this.publishMeta(chat);
    }
    if (!task) {
      // Without a task there is no material (a hub that stopped while the user removed the task may have left it).
      this.deleteTaskMaterial(chat.id);
      return null;
    }
    if (task.title !== ref?.title) chat.task = { id: task.id, title: task.title };
    const folder = this.taskFolder(chat.id);
    const version = materialVersion(task);
    const cached = this.prepared.get(chat.id);
    if (cached?.version === version && fs.existsSync(folder)) return cached;
    try {
      const material = await buildTaskMaterial(this.options.store, task);
      // The chat was deleted, or its task changed, while the material was built.
      if (this.chats.get(chat.id) !== chat || chat.task?.id !== task.id) return null;
      writeMaterial(folder, material.files);
      const prepared: PreparedTask = { version, material, overviewHash: createHash("sha256").update(material.overview).digest("hex") };
      this.prepared.set(chat.id, prepared);
      return prepared;
    } catch (error) {
      this.addItem(chat, { kind: "error", text: `Could not prepare the context of task ${task.id} (${errorMessage(error)}); the agent answers without it.` });
      return null;
    }
  }

  /** The folder with the material of the chat's task (inside the chat's own folder, so it goes with the chat). */
  private taskFolder(id: string): string {
    return path.join(this.options.store.chatDir(id), "task");
  }

  /** Forgets the chat's task material and deletes its folder. */
  private deleteTaskMaterial(id: string): void {
    this.prepared.delete(id);
    try {
      fs.rmSync(this.taskFolder(id), { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.warn(`[chat] Could not delete the task material of chat ${id}: ${errorMessage(error)}`);
    }
  }

  private taskRef(value: unknown): ChatTaskRef {
    if (typeof value !== "string") throw new HttpError(400, "'taskId' must be a string");
    const task = this.options.store.getTask(value.trim());
    if (!task) throw new HttpError(400, `Task ${value.trim()} not found`);
    return { id: task.id, title: task.title };
  }

  /** The chat's open session: resumed after the hub restarted, else new. */
  private session(chat: Chat): Promise<ChatSession> {
    const repos = this.taskRepos(chat);
    const open = this.sessions.get(chat.id);
    if (open && sameItems(open.skillDirectories, this.skillDirectoriesFor(chat, repos))) {
      open.taskRepos = repos;
      if (open.idleTimer) clearTimeout(open.idleTimer);
      open.idleTimer = null;
      return Promise.resolve(open.session);
    }
    if (open) {
      // The chat's task is of other repositories now: the session opens again (resumed) with their skills.
      this.forget(chat.id);
      void withTimeout(open.session.dispose(), this.runtimeCallMs);
    }
    let opening = this.opening.get(chat.id);
    if (!opening) {
      opening = this.openSession(chat, repos).finally(() => this.opening.delete(chat.id));
      this.opening.set(chat.id, opening);
    }
    return opening;
  }

  /** The repository's own skills first, then the hub's, then those of the chat task's other repositories (the runtime takes the first skill of a name). */
  private skillDirectoriesFor(chat: Chat, repos: readonly TaskRepo[]): string[] {
    const hubSkills = this.options.hubSkills;
    return [...(chat.repoId ? skillRootsIn(chat.workspace) : []), ...(hubSkills?.dir ? [hubSkills.dir] : []), ...repos.flatMap((repo) => repo.skillRoots)];
  }

  /**
   * The repositories of the chat's task besides the chat's workspace: the task's own and its related repositories, as
   * the hub's registry has them (their guidance is read from disk, never from the task's record).
   */
  private taskRepos(chat: Chat): TaskRepo[] {
    const task = chat.task ? this.options.store.getTask(chat.task.id) : undefined;
    if (!task) return [];
    const ids = [...new Set([task.repoId, ...(task.context?.related ?? []).map((related) => related.repoId)])].slice(0, 1 + MAX_RELATED_REPOS);
    const repos: TaskRepo[] = [];
    for (const id of ids) {
      const repo = id === chat.repoId ? undefined : this.options.store.getRepo(id);
      if (!repo || !isDirectory(repo.path)) continue;
      repos.push({ name: repo.name, folder: repo.path, related: id !== task.repoId, instructions: instructionFilesIn(repo.path), skillRoots: skillRootsIn(repo.path) });
    }
    return repos;
  }

  private async openSession(chat: Chat, repos: TaskRepo[]): Promise<ChatSession> {
    const { backend, hubSkills } = this.options;
    const model = chat.model;
    const skillDirectories = this.skillDirectoriesFor(chat, repos);
    const spec = (resume: boolean): ChatSessionSpec => ({
      sessionId: chat.sessionId,
      name: `Chat: ${chat.title}`,
      model,
      workingDirectory: chat.workspace,
      systemPrompt: chatSystemPrompt(chat),
      skillDirectories,
      disabledSkills: (hubSkills?.skills ?? []).map((skill) => skill.name).filter((name) => !isChatSkill(name)),
      resume,
      onEvent: (event) => this.onEvent(chat.id, event),
      onPermission: (request) => this.onPermission(chat.id, request),
    });
    // The session exists once a message was sent to it: the current message is the chat's second or later.
    const resume = chat.items.filter((item) => item.kind === "user").length > 1;
    let session: ChatSession;
    if (!resume) session = await backend.open(spec(false));
    else {
      try {
        session = await backend.open(spec(true));
      } catch {
        // The saved session is gone or damaged: start a new one and give it the conversation so far.
        const previous = chat.sessionId;
        chat.sessionId = `hub-chat-${chat.id}-${randomId(6)}`;
        void backend.remove(previous).catch(() => undefined);
        session = await backend.open(spec(false));
        this.recap.add(chat.id);
        this.addItem(chat, { kind: "info", text: "Copilot could not restore this chat's session, so the agent gets the conversation so far with your message." });
      }
    }
    if (this.chats.get(chat.id) !== chat) {
      await session.dispose().catch(() => undefined);
      throw new Error("The chat was deleted");
    }
    this.sessions.set(chat.id, { session, idleTimer: null, skillDirectories, taskRepos: repos });
    // The user switched the model while the session was opening.
    if (chat.model !== model) {
      try {
        await deadline(session.setModel(chat.model), this.runtimeCallMs);
      } catch (error) {
        this.addItem(chat, { kind: "error", text: `Could not switch to ${chat.model} (${errorMessage(error)}); the agent answers on ${model}.` });
        chat.model = model;
        this.publishMeta(chat);
      }
    }
    return session;
  }

  private onEvent(chatId: string, event: ChatEvent): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    switch (event.type) {
      case "delta": {
        let streams = this.streaming.get(chatId);
        if (!streams) this.streaming.set(chatId, (streams = new Map()));
        streams.set(event.messageId, (streams.get(event.messageId) ?? "") + event.text);
        this.options.bus.publishChat(chatId, { type: "delta", messageId: event.messageId, text: event.text });
        break;
      }
      case "message":
        this.streaming.get(chatId)?.delete(event.messageId);
        if (event.text.trim()) this.addItem(chat, { kind: "assistant", text: event.text, model: chat.model, messageId: event.messageId });
        break;
      case "intent":
        if (chat.status !== "running" || this.pendingApprovals(chat)) break;
        chat.activity = truncate(event.text, 200);
        this.publishMeta(chat);
        break;
      case "tool-start":
        this.addItem(chat, { id: toolItemId(event.id), kind: "tool", tool: { name: event.name, label: truncate(event.label, 300), status: "running" } });
        if (chat.status === "running" && !this.pendingApprovals(chat)) {
          chat.activity = truncate(event.label, 200);
          this.publishMeta(chat);
        }
        break;
      case "tool-done": {
        const item = chat.items.find((candidate) => candidate.id === toolItemId(event.id));
        if (!item?.tool) break;
        item.tool.status = event.success ? "done" : "failed";
        if (!event.success && event.error) item.tool.error = truncate(event.error, 500);
        this.publishItem(chat, item);
        this.scheduleSave(chat);
        break;
      }
      case "usage":
        chat.usage.inputTokens += event.inputTokens;
        chat.usage.outputTokens += event.outputTokens;
        chat.usage.premiumRequests += event.premiumRequests;
        break;
      case "error":
        this.addItem(chat, { kind: "error", text: event.message });
        break;
      case "idle":
        if (chat.status === "running") this.finishTurn(chat, { aborted: event.aborted });
        break;
    }
  }

  private finishTurn(chat: Chat, outcome: { aborted?: boolean; error?: string }): void {
    // An answer cut off before its message completed keeps what was streamed.
    for (const [messageId, text] of this.streaming.get(chat.id) ?? []) {
      if (text.trim()) this.addItem(chat, { kind: "assistant", text, model: chat.model, messageId });
    }
    this.streaming.delete(chat.id);
    this.cancelApprovals(chat, outcome.aborted ? "The user stopped the answer." : "The answer ended.");
    for (const item of chat.items) {
      if (item.tool?.status !== "running") continue;
      Object.assign(item.tool, { status: "failed", error: outcome.aborted ? "Stopped" : "Did not finish" });
      this.publishItem(chat, item);
    }
    if (outcome.error) this.addItem(chat, { kind: "error", text: outcome.error });
    else if (outcome.aborted) this.addItem(chat, { kind: "info", text: "Stopped." });
    chat.status = "idle";
    delete chat.activity;
    // Material the answer could still read after the user changed the task goes (the next message prepares the new one).
    if (!this.prepared.has(chat.id)) this.deleteTaskMaterial(chat.id);
    this.touch(chat);
    this.publishMeta(chat);
    this.scheduleIdleClose(chat.id);
  }

  // ---- Approvals -------------------------------------------------------------------------------

  private onPermission(chatId: string, request: ChatPermissionRequest): Promise<ChatDecision> {
    const chat = this.chats.get(chatId);
    if (!chat) return Promise.resolve({ kind: "reject", feedback: "The chat was deleted." });
    // After Stop, nothing goes ahead, whatever the chat allows (the runtime may still ask while it ends the turn).
    const stopped = this.stopped.get(chatId);
    if (stopped !== undefined && stopped === this.turns.get(chatId)) return Promise.resolve({ kind: "reject", feedback: "The user stopped the answer." });
    const verdict = evaluateChatPermission(request, {
      access: chat.access,
      workingDirectory: chat.workspace,
      privateWorkspace: !chat.repoId,
      allowed: chat.allowed,
      scratchRoots: this.options.scratchRoots,
      // The hub's skills, the chat's task material (which an answer may still read after the user changed the task),
      // and the instruction files and skills of the task's other repositories may be read without asking (never written).
      readRoots: [
        ...(this.options.hubSkills?.dir ? [this.options.hubSkills.dir] : []),
        this.taskFolder(chat.id),
        ...(this.sessions.get(chatId)?.taskRepos ?? []).flatMap((repo) => [...repo.instructions, ...repo.skillRoots]),
      ],
    });
    if (verdict.kind === "approve") return Promise.resolve({ kind: "approve-once" });
    if (verdict.kind === "reject") return Promise.resolve({ kind: "reject", feedback: verdict.feedback });
    if (chat.status !== "running") return Promise.resolve({ kind: "reject", feedback: "The answer has ended." });
    const item = this.addItem(chat, { kind: "approval", approval: { ...verdict.approval, status: "pending" } });
    chat.activity = "Waiting for your approval";
    this.publishMeta(chat);
    return new Promise((resolve) => this.approvals.set(item.id, { chatId, resolve }));
  }

  private resolveApproval(chat: Chat, item: ChatItem, status: Exclude<ChatApproval["status"], "pending">, feedback?: string): void {
    const pending = this.approvals.get(item.id);
    this.approvals.delete(item.id);
    if (!item.approval) return;
    Object.assign(item.approval, { status, decidedAt: nowIso() });
    this.publishItem(chat, item);
    this.scheduleSave(chat);
    pending?.resolve(status === "allowed" ? { kind: "approve-once" } : { kind: "reject", feedback: status === "denied" ? DENIED : (feedback ?? "The request was cancelled.") });
  }

  private cancelApprovals(chat: Chat, feedback: string): void {
    for (const item of chat.items) if (item.approval?.status === "pending") this.resolveApproval(chat, item, "cancelled", feedback);
  }

  private pendingApprovals(chat: Chat): number {
    return chat.items.filter((item) => item.approval?.status === "pending").length;
  }

  // ---- Helpers ---------------------------------------------------------------------------------

  private requireSignIn(): void {
    if (!this.options.isSignedIn()) throw new HttpError(401, "Sign in to GitHub Copilot first");
  }

  private async checkModel(value: unknown): Promise<string> {
    const model = typeof value === "string" ? value.trim() : "";
    if (!model) throw new HttpError(400, "Choose a model for the chat");
    let models: ReadonlyArray<{ id: string; policy: string | null }>;
    try {
      models = await this.options.models();
    } catch (error) {
      throw new HttpError(503, `Could not load the models: ${errorMessage(error)}`);
    }
    const known = models.find((candidate) => candidate.id === model);
    if (!known) throw new HttpError(400, `Unknown model '${model}'`);
    if (known.policy === "disabled") throw new HttpError(400, `${model} is not enabled for your account`);
    return model;
  }

  private note(id: string, text: string): void {
    this.notes.set(id, [...(this.notes.get(id) ?? []), text]);
  }

  private newItem(fields: Omit<ChatItem, "id" | "at"> & { id?: string }): ChatItem {
    return { id: fields.id ?? randomId(10), at: nowIso(), ...fields } as ChatItem;
  }

  private addItem(chat: Chat, fields: Omit<ChatItem, "id" | "at"> & { id?: string }): ChatItem {
    const item = this.newItem(fields);
    chat.items.push(item);
    this.touch(chat);
    this.publishItem(chat, item);
    return item;
  }

  /** Marks the chat changed and saves it shortly. */
  private touch(chat: Chat): void {
    chat.updatedAt = nowIso();
    this.scheduleSave(chat);
  }

  private scheduleSave(chat: Chat): void {
    if (this.saveTimers.has(chat.id)) return;
    const timer = setTimeout(() => {
      this.saveTimers.delete(chat.id);
      if (this.chats.get(chat.id) === chat) this.options.store.writeChat(chat);
    }, SAVE_DELAY_MS);
    timer.unref?.();
    this.saveTimers.set(chat.id, timer);
  }

  private scheduleIdleClose(id: string): void {
    const open = this.sessions.get(id);
    if (!open) return;
    if (open.idleTimer) clearTimeout(open.idleTimer);
    open.idleTimer = setTimeout(() => {
      if (this.sessions.get(id) !== open || this.chats.get(id)?.status === "running") return;
      this.sessions.delete(id);
      void open.session.dispose().catch(() => undefined);
    }, this.options.idleMs ?? DEFAULT_IDLE_MS);
    open.idleTimer.unref?.();
  }

  /** Drops the chat's session (without disconnecting it). */
  private forget(id: string): void {
    const open = this.sessions.get(id);
    if (open?.idleTimer) clearTimeout(open.idleTimer);
    this.sessions.delete(id);
  }

  private publishItem(chat: Chat, item: ChatItem): void {
    this.options.bus.publishChat(chat.id, { type: "item", item });
  }

  private publishMeta(chat: Chat): void {
    const summary = summarize(chat);
    this.options.bus.publishChat(chat.id, { type: "meta", chat: summary });
    this.options.bus.publishGlobal({ type: "chat", chat: summary });
  }
}

/**
 * Hub skills a chat agent may load: code review and the best practices of coding and of each technology. The others
 * are written for the hub's workflows (its document templates, review comment and test failure IDs).
 */
export function isChatSkill(name: string): boolean {
  return name === "code-review" || name.endsWith("-best-practices");
}

/** The chat for the list: everything but the conversation (and the hub's own bookkeeping). */
export function summarize(chat: Chat): ChatSummary {
  const { items, taskDelivered, ...rest } = chat;
  const messages = items.filter((item) => item.kind === "user" || item.kind === "assistant");
  const last = messages.at(-1)?.text;
  return {
    ...rest,
    messages: messages.length,
    ...(last ? { lastMessage: truncate(firstLine(last), 160) } : {}),
    pendingApprovals: items.filter((item) => item.approval?.status === "pending").length,
  };
}

/** What the chat's agent is told about its workspace and what it may do (added to Copilot's own instructions). */
export function chatSystemPrompt(chat: Pick<Chat, "workspace" | "repoId" | "repoName" | "access">): string {
  const workspace = chat.repoId
    ? `Your working directory is ${chat.workspace}: the user's own checkout of the repository "${chat.repoName ?? chat.repoId}" (not a copy).`
    : `Your working directory is ${chat.workspace}: an empty folder of this chat (the user picked no repository), where you may keep scratch files. To look at other files, ask the user for their paths.`;
  return [
    "You are GitHub Copilot, chatting live with the user in Copilot Agent Hub. The user reads your answer as it streams and replies in the chat.",
    "",
    workspace,
    accessRules(chat),
    "",
    "Rules:",
    "- Answer in GitHub-flavored Markdown, concisely. Base what you say about the code on the files you read, and name their paths.",
    "- Do what the user asks, and only that. Never commit, push, switch branches, rewrite history or discard changes in the user's checkout unless the user explicitly asks you to.",
    "- Follow the repository's instruction files and conventions. Before you write or review code, load the best-practice skills for its technologies (skill tool).",
    "- Run commands non-interactively and with timeouts, and stop any process you start before you answer.",
  ].join("\n");
}

function accessRules(chat: Pick<Chat, "access">): string {
  switch (chat.access) {
    case "read-only":
      return "This chat is read-only: read files and run read-only commands (viewing and searching files, read-only git), but do not change files or run commands that change something. Show changes and commands in your answer for the user to apply.";
    case "allow-all":
      return "The user allows everything in this chat: you change files and run commands without waiting for approval, so nobody checks an action before it runs. Keep to what the user asked for, prefer steps that can be undone, and say what you changed and ran.";
    default:
      return "Reading files in the working directory needs no approval. The user approves each file change and each command that can change something (or allows all edits or commands for the chat), and each read outside the working directory. When the user denies an action, do not try to do it another way: ask what they want instead.";
  }
}

/** The message with the conversation so far, for a new session that replaced a lost one. */
function withRecap(chat: Chat, text: string): string {
  const earlier = chat.items.filter((item) => item.kind === "user" || item.kind === "assistant").slice(0, -1);
  const lines: string[] = [];
  let size = 0;
  for (const item of [...earlier].reverse()) {
    const line = `${item.kind === "user" ? "User" : "Assistant"}: ${item.text ?? ""}`;
    if (size + line.length > MAX_RECAP) {
      lines.unshift("(earlier messages omitted)");
      break;
    }
    lines.unshift(line);
    size += line.length;
  }
  if (!lines.length) return text;
  return ["Your earlier session in this chat could not be restored. The conversation so far:", "<conversation>", ...lines, "</conversation>", "", text].join("\n");
}

/**
 * What the agent gets of the chat's task with a message: where the task's material is, what each file holds, how to
 * see the task's code when its repository is the chat's workspace (where its other repositories are, otherwise), and
 * the task's overview.
 */
function taskContextBlock(chat: Chat, material: TaskMaterial, folder: string, repos: readonly TaskRepo[]): string {
  const code = material.code;
  const base = code?.base.slice(0, 10);
  const inWorkspace = code && chat.repoId === material.repoId
    ? `The task's repository is your working directory: the task's work is on \`${code.head}\` (base commit ${base}). Look at it with read-only git, e.g. \`git diff ${base}..${code.head}\`, \`git log ${base}..${code.head}\` or \`git show ${code.head}:<path>\`, whatever your working copy has checked out. `
    : "";
  const elsewhere = repos.map((repo) => {
    const guidance = [
      repo.instructions.length ? `read its instruction files ${repo.instructions.map((file) => `\`${path.relative(repo.folder, file).replace(/\\/g, "/")}\``).join(", ")}` : "",
      repo.skillRoots.length ? "load its skills with the skill tool" : "",
    ].filter(Boolean);
    const work = !repo.related && code ? ` The task's work is on \`${code.head}\` there (base commit ${base}).` : "";
    return `The task's ${repo.related ? "related " : ""}repository ${repo.name} is at ${repo.folder}, not your working directory.${work}${guidance.length ? ` Its guidance applies to its code: you can ${guidance.join(" and ")}, without approval.` : ""} `;
  });
  return [
    `[Task context from Agent Hub: The user picked task ${material.taskId} of the hub as the context of this chat: answer their questions based on this task. The overview below replaces any earlier task context. The task's full material is in ${folder}, which you can read without approval:`,
    ...material.files.map((file) => `- ${file.path}: ${file.about}`),
    `${inWorkspace}${elsewhere.join("")}Read the files you need before you answer about details, and say so when the material does not cover something.]`,
    "<task-overview>",
    material.overview,
    "</task-overview>",
  ].join("\n");
}

/** The same items in the same order. */
function sameItems(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** What an agent that was given a task the chat no longer has is told: the user took the task away, or the hub deleted it. */
function droppedTaskNote(task: ChatTaskDelivery, deleted: boolean): string {
  return deleted
    ? `Task ${task.taskId} ("${task.title}"), the context of this chat, was deleted from the hub, and its material with it. Answer without it.`
    : `The user removed task ${task.taskId} ("${task.title}") as this chat's context. From now on, answer without it unless they ask about it.`;
}

/**
 * Writes the material's files to the folder, replacing what was there. Files are overwritten in place and stale ones
 * removed one by one, so a file the user has open elsewhere does not stop the others from being written.
 */
function writeMaterial(folder: string, files: readonly MaterialFile[]): void {
  const targets = new Map(files.map((file) => [path.join(folder, ...file.path.split("/")), file.content]));
  let existing: fs.Dirent[] = [];
  try {
    existing = fs.readdirSync(folder, { recursive: true, withFileTypes: true });
  } catch {
    // No folder yet.
  }
  for (const entry of existing) {
    const file = path.join(entry.parentPath, entry.name);
    if (!entry.isFile() || targets.has(file)) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A stale file in use stays; the agent is told which files the material has.
    }
  }
  for (const [file, content] of targets) {
    if (!isInside(folder, file)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
  }
}

const toolItemId = (toolCallId: string) => `tool-${toolCallId}`;

function titleFrom(text: string): string {
  return truncate(firstLine(text), 80) || NEW_CHAT_TITLE;
}

function messageText(value: unknown, optional: boolean): string {
  if (typeof value !== "string") throw new HttpError(400, optional ? "'text' must be a string" : "Write a message first");
  if (!value.trim() && !optional) throw new HttpError(400, "Write a message first");
  return value.trim() ? value : "";
}

function textField(value: unknown, key: string, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, `'${key}' must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HttpError(400, `'${key}' is too long (max ${max} characters)`);
  return trimmed;
}

function parseAccess(value: unknown): ChatAccess {
  if (!CHAT_ACCESS.includes(value as ChatAccess)) throw new HttpError(400, `'access' must be one of: ${CHAT_ACCESS.join(", ")}`);
  return value as ChatAccess;
}

function parseAllowed(value: unknown): Partial<Chat["allowed"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "'allowed' must be an object");
  const allowed: Partial<Chat["allowed"]> = {};
  for (const [key, flag] of Object.entries(value)) {
    if (key !== "edits" && key !== "commands") throw new HttpError(400, `'allowed.${key}' is not a setting`);
    if (typeof flag !== "boolean") throw new HttpError(400, `'allowed.${key}' must be a boolean`);
    allowed[key] = flag;
  }
  return allowed;
}

function isDirectory(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** The promise's result, or an error when it takes longer than `ms`. */
async function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the Copilot runtime did not answer within ${ms / 1000} seconds`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
