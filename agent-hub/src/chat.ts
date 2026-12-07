import fs from "node:fs";
import path from "node:path";
import { evaluateChatPermission, type ChatPermissionRequest } from "./agents/policy.ts";
import type { Bus } from "./bus.ts";
import { skillRootsIn, type HubSkills } from "./context.ts";
import type { Store } from "./store.ts";
import { CHAT_ACCESS, type Chat, type ChatAccess, type ChatApproval, type ChatItem, type ChatSummary } from "./types.ts";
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
  text?: unknown;
}

export interface ChatUpdate {
  title?: unknown;
  model?: unknown;
  access?: unknown;
  allowed?: unknown;
}

const NEW_CHAT_TITLE = "New chat";
const MAX_TITLE = 200;
const MAX_RECAP = 30_000;
const SAVE_DELAY_MS = 300;
const DEFAULT_IDLE_MS = 30 * 60_000;
const STOP_GRACE_MS = 5000;
const RUNTIME_CALL_MS = 10_000;
const DENIED = "The user denied this. Do not try to do it another way: ask the user how they want to proceed.";

interface OpenSession {
  session: ChatSession;
  idleTimer: NodeJS.Timeout | null;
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

  /** Renames the chat, switches its model (from the next message), changes its access or what the user allowed. */
  async update(id: string, input: ChatUpdate): Promise<ChatSummary> {
    const chat = this.get(id);
    const title = input.title === undefined ? undefined : textField(input.title, "title", MAX_TITLE);
    if (title === "") throw new HttpError(400, "The title cannot be empty");
    const access = input.access === undefined ? undefined : parseAccess(input.access);
    const allowed = input.allowed === undefined ? undefined : parseAllowed(input.allowed);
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
      this.addItem(chat, { kind: "info", text: access === "read-only" ? "This chat is read-only now." : "The agent asks before changes now." });
      if (chat.items.some((item) => item.kind === "user")) this.note(id, `The user changed this chat's access. ${accessRules(chat)}`);
    }
    if (allowed) chat.allowed = { ...chat.allowed, ...allowed };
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
    const open = this.sessions.get(id);
    // The runtime ends an aborted turn with "idle"; end it here when that does not come (or the runtime does not answer).
    const timer = setTimeout(() => {
      if (chat.status === "running" && this.turns.get(id) === turn && this.chats.get(id) === chat) this.finishTurn(chat, { aborted: true });
    }, open ? (this.options.stopGraceMs ?? STOP_GRACE_MS) : 0);
    timer.unref?.();
    const aborting = open ? withTimeout(open.session.abort(), this.options.stopGraceMs ?? STOP_GRACE_MS) : Promise.resolve();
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
    try {
      for (let attempt = 1; ; attempt++) {
        const session = await this.session(chat);
        if (this.turns.get(chat.id) !== turn || chat.status !== "running") return;
        const notes = this.notes.get(chat.id) ?? [];
        const prompt = [
          ...notes.map((note) => `[Note from Agent Hub: ${note}]`),
          ...(notes.length ? [""] : []),
          this.recap.has(chat.id) ? withRecap(chat, text) : text,
        ].join("\n");
        try {
          await session.send(prompt);
          this.notes.delete(chat.id);
          this.recap.delete(chat.id);
          return;
        } catch (error) {
          // The runtime lost the session (it restarted): open it again once.
          this.forget(chat.id);
          if (attempt >= 2) throw error;
        }
      }
    } catch (error) {
      if (this.chats.get(chat.id) === chat && this.turns.get(chat.id) === turn && chat.status === "running") {
        this.finishTurn(chat, { error: `Could not send the message: ${errorMessage(error)}` });
      }
    }
  }

  /** The chat's open session: resumed after the hub restarted, else new. */
  private session(chat: Chat): Promise<ChatSession> {
    const open = this.sessions.get(chat.id);
    if (open) {
      if (open.idleTimer) clearTimeout(open.idleTimer);
      open.idleTimer = null;
      return Promise.resolve(open.session);
    }
    let opening = this.opening.get(chat.id);
    if (!opening) {
      opening = this.openSession(chat).finally(() => this.opening.delete(chat.id));
      this.opening.set(chat.id, opening);
    }
    return opening;
  }

  private async openSession(chat: Chat): Promise<ChatSession> {
    const { backend, hubSkills } = this.options;
    const model = chat.model;
    const spec = (resume: boolean): ChatSessionSpec => ({
      sessionId: chat.sessionId,
      name: `Chat: ${chat.title}`,
      model,
      workingDirectory: chat.workspace,
      systemPrompt: chatSystemPrompt(chat),
      // The repository's own skills first, then the hub's.
      skillDirectories: [...(chat.repoId ? skillRootsIn(chat.workspace) : []), ...(hubSkills?.dir ? [hubSkills.dir] : [])],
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
    this.sessions.set(chat.id, { session, idleTimer: null });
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
    this.touch(chat);
    this.publishMeta(chat);
    this.scheduleIdleClose(chat.id);
  }

  // ---- Approvals -------------------------------------------------------------------------------

  private onPermission(chatId: string, request: ChatPermissionRequest): Promise<ChatDecision> {
    const chat = this.chats.get(chatId);
    if (!chat) return Promise.resolve({ kind: "reject", feedback: "The chat was deleted." });
    const verdict = evaluateChatPermission(request, {
      access: chat.access,
      workingDirectory: chat.workspace,
      privateWorkspace: !chat.repoId,
      allowed: chat.allowed,
      scratchRoots: this.options.scratchRoots,
      readRoots: this.options.hubSkills?.dir ? [this.options.hubSkills.dir] : [],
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

/** The chat for the list: everything but the conversation. */
export function summarize(chat: Chat): ChatSummary {
  const { items, ...rest } = chat;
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
  return chat.access === "read-only"
    ? "This chat is read-only: read files and run read-only commands (viewing and searching files, read-only git), but do not change files or run commands that change something. Show changes and commands in your answer for the user to apply."
    : "Reading files in the working directory needs no approval. The user approves each file change and each command that can change something (or allows all edits or commands for the chat), and each read outside the working directory. When the user denies an action, do not try to do it another way: ask what they want instead.";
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
