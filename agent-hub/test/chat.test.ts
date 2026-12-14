import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { chatCommandRisk, evaluateChatPermission, isReadOnlyCommand, type ChatPermissionRequest } from "../src/agents/policy.ts";
import { Bus, type ChatMessage } from "../src/bus.ts";
import { ChatService, type ChatBackend, type ChatDecision, type ChatSession, type ChatSessionSpec } from "../src/chat.ts";
import { loadHubSkills } from "../src/context.ts";
import type { CopilotService } from "../src/copilot/service.ts";
import type { DataSync } from "../src/datasync.ts";
import { createApiRouter } from "../src/http/api.ts";
import { createHttpServer } from "../src/http/server.ts";
import type { RepoService } from "../src/repos.ts";
import { Store } from "../src/store.ts";
import type { TodoService } from "../src/todos.ts";
import type { ChatSummary } from "../src/types.ts";
import { HttpError, nowIso } from "../src/util.ts";
import type { TaskRunner } from "../src/workflow/runner.ts";
import {
  createHarness,
  designPathFrom,
  featureBranch,
  steps,
  submitFinal,
  submitFindings,
  submitPositions,
  submitReview,
  submitSignoff,
  submitWork,
  waitFor,
  writeFile,
} from "./helpers.ts";

const APPROVE: ChatDecision = { kind: "approve-once" };
const HUB_SKILLS = loadHubSkills(path.join(import.meta.dirname, "..", "skills"));

const httpError =
  (status: number, message: RegExp) =>
  (error: unknown): true => {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    assert.match(error.message, message);
    return true;
  };

/** Stands in for the Copilot runtime: records what the hub asks of it; tests play the agent through each spec. */
class ScriptedChatBackend implements ChatBackend {
  readonly specs: ChatSessionSpec[] = [];
  readonly prompts: string[] = [];
  readonly modelSwitches: string[] = [];
  readonly removed: string[] = [];
  aborts = 0;
  disposed = 0;
  /** The saved session cannot be resumed. */
  failResume = false;
  /** Sending fails this many more times (the runtime lost the session). */
  failSends = 0;
  /** Opening waits until this is resolved (the runtime is slow to open a session). */
  gate: Promise<void> | null = null;
  /** The runtime stops answering: abort, disconnect and delete never return. */
  hang = false;

  async open(spec: ChatSessionSpec): Promise<ChatSession> {
    if (this.gate) await this.gate;
    if (spec.resume && this.failResume) throw new Error(`Session not found: ${spec.sessionId}`);
    this.specs.push(spec);
    const never = () => new Promise<void>(() => undefined);
    return {
      send: async (prompt) => {
        if (this.failSends > 0) {
          this.failSends--;
          throw new Error("Session disconnected");
        }
        this.prompts.push(prompt);
      },
      abort: async () => {
        this.aborts++;
        if (this.hang) await never();
      },
      setModel: async (model) => {
        this.modelSwitches.push(model);
      },
      dispose: async () => {
        this.disposed++;
        if (this.hang) await never();
      },
    };
  }

  async remove(sessionId: string): Promise<void> {
    this.removed.push(sessionId);
    if (this.hang) await new Promise<void>(() => undefined);
  }

  /** The agent of the most recently opened session. */
  get agent(): ChatSessionSpec {
    return this.specs.at(-1)!;
  }
}

function setup(timeouts: { stopGraceMs?: number; runtimeCallMs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-chat-"));
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(path.join(repoPath, ".github", "skills", "house-style"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, ".github", "skills", "house-style", "SKILL.md"), "---\nname: house-style\ndescription: How we write code here\n---\n");
  // A skills folder without skills is not offered.
  fs.mkdirSync(path.join(repoPath, ".claude", "skills"), { recursive: true });
  const store = new Store(path.join(root, "data"));
  store.load();
  store.updateSettings({ authorModel: "gpt-test" });
  store.addRepo({ id: "sample", name: "sample", path: repoPath, defaultBranch: "main", remoteUrl: null, addedAt: nowIso() });
  const bus = new Bus();
  const backend = new ScriptedChatBackend();
  let signedIn = true;
  const service = () => {
    const chats = new ChatService({
      store,
      bus,
      backend,
      isSignedIn: () => signedIn,
      models: async () => [
        { id: "gpt-test", policy: "enabled" },
        { id: "claude-test", policy: null },
        { id: "blocked", policy: "disabled" },
      ],
      hubSkills: HUB_SKILLS,
      scratchRoots: [path.join(root, "session-state")],
      ...timeouts,
    });
    chats.load();
    return chats;
  };
  return {
    root,
    repoPath,
    store,
    bus,
    backend,
    chats: service(),
    /** A new service over the same data folder, as after a hub restart. */
    restart: service,
    signIn: (value: boolean) => {
      signedIn = value;
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

/** The approvals waiting for the user in a chat. */
const pending = (chats: ChatService, id: string) => chats.get(id).items.filter((item) => item.approval?.status === "pending");

/** Chats over the data of a harness that ran tasks. */
function chatsOver(store: Store, bus: Bus) {
  const backend = new ScriptedChatBackend();
  const chats = new ChatService({ store, bus, backend, isSignedIn: () => true, models: async () => [{ id: "gpt-test", policy: "enabled" }] });
  chats.load();
  return { chats, backend };
}

const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("live chat", () => {
  test("a chat works in the chosen repository's folder, or in an empty folder of its own; models and repositories are checked", async () => {
    const h = setup();
    try {
      await assert.rejects(h.chats.create({ repoId: "nope" }), httpError(400, /^Repository 'nope' is not registered$/));
      await assert.rejects(h.chats.create({ model: "unknown" }), httpError(400, /^Unknown model 'unknown'$/));
      await assert.rejects(h.chats.create({ model: "blocked" }), httpError(400, /^blocked is not enabled for your account$/));
      await assert.rejects(h.chats.create({ access: "admin" }), httpError(400, /^'access' must be one of: ask, read-only, allow-all$/));
      h.signIn(false);
      await assert.rejects(h.chats.create({}), httpError(401, /^Sign in to GitHub Copilot first$/));
      h.signIn(true);
      assert.deepEqual(h.chats.list(), [], "rejected chats are not created");

      const own = await h.chats.create({});
      assert.equal(own.model, "gpt-test", "the default author model");
      assert.equal(own.title, "New chat");
      assert.equal(own.access, "ask");
      assert.equal(own.repoId, undefined);
      assert.equal(own.workspace, path.join(h.store.chatDir(own.id), "workspace"));
      assert.deepEqual(fs.readdirSync(own.workspace), [], "an empty folder of its own, not the hub's folder");
      assert.equal(h.backend.specs.length, 0, "no session before the first message");

      const inRepo = await h.chats.create({ repoId: "sample", model: "claude-test", access: "read-only", text: "What does this repository do?\nBe brief." });
      assert.equal(inRepo.workspace, h.repoPath);
      assert.equal(inRepo.repoName, "sample");
      assert.equal(inRepo.title, "What does this repository do?");
      await waitFor(() => h.backend.prompts.length === 1);
      const agent = h.backend.agent;
      assert.equal(agent.sessionId, `hub-chat-${inRepo.id}`);
      assert.equal(agent.workingDirectory, h.repoPath);
      assert.equal(agent.model, "claude-test");
      assert.equal(agent.resume, false);
      // The repository's skills and the hub's general best practices; the hub's workflow skills stay off.
      assert.deepEqual(agent.skillDirectories, [path.join(h.repoPath, ".github", "skills"), HUB_SKILLS.dir]);
      assert.deepEqual(
        [...agent.disabledSkills].sort(),
        ["design-review", "doc-review", "review-comment-resolution", "system-design", "technical-writing", "test-execution", "test-fixing"],
      );
      assert.match(agent.systemPrompt, /load the best-practice skills for its technologies/);
      assert.match(agent.systemPrompt, /the user's own checkout of the repository "sample" \(not a copy\)/);
      assert.match(agent.systemPrompt, /This chat is read-only/);
      assert.equal(h.backend.prompts[0], "What does this repository do?\nBe brief.");

      await h.chats.send(own.id, "Hello");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.equal(h.backend.agent.workingDirectory, own.workspace);
      assert.deepEqual(h.backend.agent.skillDirectories, [HUB_SKILLS.dir]);
      assert.match(h.backend.agent.systemPrompt, /an empty folder of this chat \(the user picked no repository\)/);
      assert.match(h.backend.agent.systemPrompt, /The user approves each file change/);
      assert.equal(h.chats.get(own.id).title, "Hello", "named after its first message");
    } finally {
      h.cleanup();
    }
  });

  test("the answer streams to the page, and the conversation is saved and survives a restart", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ text: "Explain the store" });
      await waitFor(() => h.backend.prompts.length === 1);
      const live: ChatMessage[] = [];
      h.bus.onChat(chat.id, (message) => live.push(message));
      const listed: ChatSummary[] = [];
      h.bus.onGlobal((message) => message.type === "chat" && listed.push(message.chat));
      assert.equal(h.chats.get(chat.id).status, "running");
      await assert.rejects(h.chats.send(chat.id, "And?"), httpError(409, /^The agent is still answering/));

      const agent = h.backend.agent;
      agent.onEvent({ type: "intent", text: "Exploring the code" });
      agent.onEvent({ type: "tool-start", id: "call-1", name: "view", label: "view: src/store.ts" });
      agent.onEvent({ type: "tool-done", id: "call-1", success: true });
      agent.onEvent({ type: "tool-start", id: "call-2", name: "grep", label: "grep: flushChain" });
      agent.onEvent({ type: "tool-done", id: "call-2", success: false, error: "No matches" });
      agent.onEvent({ type: "delta", messageId: "m1", text: "The store " });
      agent.onEvent({ type: "delta", messageId: "m1", text: "keeps the data." });
      assert.deepEqual(h.chats.streamingText(chat.id), { m1: "The store keeps the data." });
      agent.onEvent({ type: "message", messageId: "m1", text: "The store keeps the data." });
      agent.onEvent({ type: "usage", inputTokens: 100, outputTokens: 20, premiumRequests: 1 });
      agent.onEvent({ type: "idle" });

      const answered = h.chats.get(chat.id);
      assert.equal(answered.status, "idle");
      assert.equal(answered.activity, undefined);
      assert.deepEqual(
        answered.items.map((item) => [item.kind, item.text ?? item.tool?.label, item.tool?.status, item.tool?.error]),
        [
          ["user", "Explain the store", undefined, undefined],
          ["tool", "view: src/store.ts", "done", undefined],
          ["tool", "grep: flushChain", "failed", "No matches"],
          ["assistant", "The store keeps the data.", undefined, undefined],
        ],
      );
      assert.equal(answered.items[3]!.model, "gpt-test");
      assert.equal(answered.items[3]!.messageId, "m1");
      assert.deepEqual(answered.usage, { inputTokens: 100, outputTokens: 20, premiumRequests: 1 });
      assert.deepEqual(h.chats.streamingText(chat.id), {});
      assert.deepEqual(
        live.flatMap((message) => (message.type === "delta" ? [message.text] : [])),
        ["The store ", "keeps the data."],
      );
      assert.ok(live.some((message) => message.type === "meta" && message.chat.activity === "Exploring the code"));
      assert.ok(live.some((message) => message.type === "item" && message.item.kind === "assistant"));
      const last = listed.at(-1)!;
      assert.deepEqual([last.status, last.messages, last.lastMessage, last.pendingApprovals], ["idle", 2, "The store keeps the data.", 0]);
      assert.equal("items" in last, false, "the list gets no conversations");

      await h.chats.shutdown();
      const after = h.restart();
      assert.deepEqual(after.get(chat.id), answered);
      assert.deepEqual(after.list().map((summary) => summary.id), [chat.id]);
    } finally {
      h.cleanup();
    }
  });

  test("edits and commands wait for the user's approval; allowing all covers the rest of the chat, except risky commands", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ repoId: "sample", text: "Fix the bug" });
      await waitFor(() => h.backend.prompts.length === 1);
      const ask = (request: ChatPermissionRequest) => h.backend.agent.onPermission(request);
      const approval = () => pending(h.chats, chat.id).at(-1)!;

      // Reading the workspace, read-only commands and web pages need no approval; persistent memory is off.
      assert.deepEqual(await ask({ kind: "read", path: path.join(h.repoPath, "src", "a.ts") }), APPROVE);
      assert.deepEqual(await ask({ kind: "shell", fullCommandText: "git log --oneline -5 | Select-String fix", commands: [] }), APPROVE);
      assert.deepEqual(await ask({ kind: "url", url: "https://example.com" }), APPROVE);
      assert.deepEqual(await ask({ kind: "write", fileName: path.join(h.root, "session-state", "plan.md") }), APPROVE, "the session's scratch folder");
      assert.deepEqual(await ask({ kind: "read", path: path.join(HUB_SKILLS.dir!, "code-review", "SKILL.md") }), APPROVE, "the hub's skills");
      assert.deepEqual(await ask({ kind: "memory" }), { kind: "reject", feedback: "Persistent memory is disabled in hub chats." });
      assert.deepEqual(await ask({ kind: "write", fileName: path.join(h.root, "elsewhere.txt") }), {
        kind: "reject",
        feedback: `Writes are limited to the chat's workspace (${h.repoPath}).`,
      });
      assert.deepEqual(pending(h.chats, chat.id), []);

      // An edit waits for the user.
      const edit = ask({ kind: "write", fileName: "src/a.ts", diff: "@@ -1 +1 @@\n-a\n+b", intention: "Rename a to b" });
      assert.deepEqual(approval().approval, {
        kind: "edit",
        title: "Edit src/a.ts",
        detail: "src/a.ts",
        intention: "Rename a to b",
        diff: "@@ -1 +1 @@\n-a\n+b",
        allowAll: "edits",
        status: "pending",
      });
      assert.equal(h.chats.get(chat.id).activity, "Waiting for your approval");
      assert.equal(h.chats.list()[0]!.pendingApprovals, 1);
      const editItem = approval();
      assert.throws(() => h.chats.decide(chat.id, editItem.id, "maybe"), httpError(400, /'decision' must be allow, allow-all or deny/));
      h.chats.decide(chat.id, editItem.id, "allow");
      assert.deepEqual(await edit, APPROVE);
      assert.equal(h.chats.get(chat.id).items.find((item) => item.id === editItem.id)!.approval!.status, "allowed");
      assert.throws(() => h.chats.decide(chat.id, editItem.id, "deny"), httpError(409, /already decided/));
      assert.throws(() => h.chats.decide(chat.id, "nope", "deny"), httpError(404, /No such approval/));

      // A denied command tells the agent not to work around it.
      const install = ask({ kind: "shell", fullCommandText: "npm install left-pad", commands: [{ identifier: "npm", readOnly: false }], intention: "Add a dependency" });
      assert.deepEqual(approval().approval, {
        kind: "command",
        title: "Run a command",
        detail: "npm install left-pad",
        intention: "Add a dependency",
        allowAll: "commands",
        status: "pending",
      });
      h.chats.decide(chat.id, approval().id, "deny");
      assert.deepEqual(await install, { kind: "reject", feedback: "The user denied this. Do not try to do it another way: ask the user how they want to proceed." });

      // Allowing all edits approves the edits that are waiting and the ones to come.
      const first = ask({ kind: "write", fileName: "a.ts" });
      const second = ask({ kind: "write", fileName: "b.ts" });
      h.chats.decide(chat.id, pending(h.chats, chat.id)[0]!.id, "allow-all");
      assert.deepEqual(await Promise.all([first, second]), [APPROVE, APPROVE]);
      assert.deepEqual(h.chats.get(chat.id).allowed, { edits: true, commands: false });
      assert.deepEqual(await ask({ kind: "write", fileName: "c.ts" }), APPROVE);
      assert.deepEqual(pending(h.chats, chat.id), []);

      // Allowing all commands still asks for the ones that push, discard changes, delete folders or install machine-wide.
      const tests = ask({ kind: "shell", fullCommandText: "npm test", commands: [{ identifier: "npm", readOnly: false }] });
      h.chats.decide(chat.id, approval().id, "allow-all");
      assert.deepEqual(await tests, APPROVE);
      assert.deepEqual(await ask({ kind: "shell", fullCommandText: "npm run build", commands: [{ identifier: "npm", readOnly: false }] }), APPROVE);
      const push = ask({ kind: "shell", fullCommandText: "git add -A && git push origin main", commands: [{ identifier: "git", readOnly: false }] });
      assert.equal(approval().approval!.warning, "It pushes to a remote repository.");
      assert.equal(approval().approval!.allowAll, undefined);
      assert.throws(() => h.chats.decide(chat.id, approval().id, "allow-all"), httpError(400, /can only be allowed once/));
      h.chats.decide(chat.id, approval().id, "allow");
      assert.deepEqual(await push, APPROVE);

      // Reads outside the workspace are the user's call too.
      const secret = ask({ kind: "read", path: path.join(h.root, "secret.txt"), intention: "Check the config" });
      assert.deepEqual(approval().approval, { kind: "read", title: "Read outside the workspace", detail: path.join(h.root, "secret.txt"), intention: "Check the config", status: "pending" });
      h.chats.decide(chat.id, approval().id, "deny");
      assert.equal((await secret).kind, "reject");

      // The user can take an allowance back; an approval still waiting when the answer ends is cancelled.
      await h.chats.update(chat.id, { allowed: { edits: false } });
      assert.deepEqual(h.chats.get(chat.id).allowed, { edits: false, commands: true });
      const late = ask({ kind: "write", fileName: "d.ts" });
      assert.equal(pending(h.chats, chat.id).length, 1);
      h.backend.agent.onEvent({ type: "idle" });
      assert.deepEqual(await late, { kind: "reject", feedback: "The answer ended." });
      assert.equal(h.chats.get(chat.id).items.find((item) => item.approval?.title === "Edit d.ts")!.approval!.status, "cancelled");
      await assert.rejects(h.chats.update(chat.id, { allowed: { all: true } }), httpError(400, /'allowed.all' is not a setting/));
    } finally {
      h.cleanup();
    }
  });

  test("a read-only chat changes nothing, and the agent hears when the user changes the chat's access", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ repoId: "sample", access: "read-only", text: "Review src" });
      await waitFor(() => h.backend.prompts.length === 1);
      const ask = (request: ChatPermissionRequest) => h.backend.agent.onPermission(request);
      assert.match(((await ask({ kind: "write", fileName: "a.ts" })) as { feedback: string }).feedback, /^This chat is read-only: do not create or change files/);
      assert.match(((await ask({ kind: "shell", fullCommandText: "npm test", commands: [{ identifier: "npm", readOnly: false }] })) as { feedback: string }).feedback, /^This chat is read-only: only read-only commands/);
      assert.equal((await ask({ kind: "mcp", toolName: "create_issue", readOnly: false })).kind, "reject");
      assert.deepEqual(await ask({ kind: "shell", fullCommandText: "git diff HEAD~1", commands: [] }), APPROVE);
      assert.deepEqual(pending(h.chats, chat.id), [], "a read-only chat never asks");
      h.backend.agent.onEvent({ type: "idle" });

      await h.chats.update(chat.id, { access: "ask" });
      assert.equal(h.chats.get(chat.id).items.at(-1)!.text, "The agent asks before changes now.");
      await h.chats.send(chat.id, "Now fix it");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.equal(h.backend.specs.length, 1, "the same session");
      assert.match(h.backend.prompts[1]!, /^\[Note from Agent Hub: The user changed this chat's access\. Reading files in the working directory needs no approval\./);
      assert.match(h.backend.prompts[1]!, /\]\n\nNow fix it$/);
      const edit = ask({ kind: "write", fileName: "a.ts" });
      assert.equal(pending(h.chats, chat.id).length, 1, "now the edit waits for the user");
      h.chats.decide(chat.id, pending(h.chats, chat.id)[0]!.id, "allow");
      assert.deepEqual(await edit, APPROVE);
      h.backend.agent.onEvent({ type: "idle" });
      await h.chats.send(chat.id, "Thanks");
      await waitFor(() => h.backend.prompts.length === 3);
      assert.equal(h.backend.prompts[2], "Thanks", "the note is given once");
    } finally {
      h.cleanup();
    }
  });

  test("a chat that allows everything never asks: switching to it allows what waits for the user, and switching back asks again", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ repoId: "sample", text: "Fix the build" });
      await waitFor(() => h.backend.prompts.length === 1);
      const ask = (request: ChatPermissionRequest) => h.backend.agent.onPermission(request);
      const push: ChatPermissionRequest = { kind: "shell", fullCommandText: "git push --force origin main", commands: [{ identifier: "git", readOnly: false }] };
      const waiting = [ask({ kind: "write", fileName: "a.ts" }), ask(push)];
      assert.equal(pending(h.chats, chat.id).length, 2);
      assert.equal(h.chats.get(chat.id).activity, "Waiting for your approval");

      await h.chats.update(chat.id, { access: "allow-all" });
      assert.deepEqual(pending(h.chats, chat.id), [], "nothing waits");
      assert.deepEqual(await Promise.all(waiting), [APPROVE, APPROVE], "what waited is allowed");
      const allowed = h.chats.get(chat.id);
      assert.deepEqual(allowed.items.filter((item) => item.approval).map((item) => item.approval!.status), ["allowed", "allowed"]);
      assert.equal(allowed.items.at(-1)!.text, "Everything is allowed now: the agent no longer asks before it changes files or runs commands.");
      assert.equal(allowed.activity, "Working…");
      // Nothing waits for the user any more: risky commands, files outside the workspace, tools.
      const outside = path.join(h.root, "elsewhere", "notes.txt");
      const verdicts = await Promise.all([ask(push), ask({ kind: "write", fileName: outside }), ask({ kind: "read", path: outside }), ask({ kind: "mcp", toolName: "create_issue", readOnly: false })]);
      assert.deepEqual(verdicts, [APPROVE, APPROVE, APPROVE, APPROVE]);
      assert.equal((await ask({ kind: "memory" })).kind, "reject", "persistent memory stays off");
      assert.deepEqual(pending(h.chats, chat.id), []);
      h.backend.agent.onEvent({ type: "idle" });

      // The agent hears it with the next message.
      await h.chats.send(chat.id, "Go on");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.match(h.backend.prompts[1]!, /^\[Note from Agent Hub: The user changed this chat's access\. The user allows everything in this chat: you change files and run commands without waiting for approval/);
      // Back to asking, while the agent answers.
      await h.chats.update(chat.id, { access: "ask" });
      assert.equal(h.chats.get(chat.id).items.at(-1)!.text, "The agent asks before changes now.");
      const again = ask(push);
      assert.equal(pending(h.chats, chat.id).length, 1, "asked again");
      h.chats.decide(chat.id, pending(h.chats, chat.id)[0]!.id, "deny");
      assert.equal((await again).kind, "reject");
      // With nothing waiting, allowing everything leaves what the agent is doing as it was.
      h.backend.agent.onEvent({ type: "tool-start", id: "call-9", name: "powershell", label: "powershell: npm run build" });
      await h.chats.update(chat.id, { access: "allow-all" });
      assert.equal(h.chats.get(chat.id).activity, "powershell: npm run build");
      h.backend.agent.onEvent({ type: "idle" });

      // A chat can allow everything from its start: its agent knows it from the beginning.
      const auto = await h.chats.create({ repoId: "sample", access: "allow-all", text: "Clean up the build output" });
      await waitFor(() => h.backend.prompts.length === 3);
      assert.equal(auto.access, "allow-all");
      assert.match(h.backend.agent.systemPrompt, /\nThe user allows everything in this chat: /);
      assert.deepEqual(await h.backend.agent.onPermission(push), APPROVE);
      assert.deepEqual(pending(h.chats, auto.id), []);
      // Stop stops: nothing the agent asks for after it goes ahead, until the next message.
      await h.chats.stop(auto.id);
      assert.deepEqual(await h.backend.agent.onPermission(push), { kind: "reject", feedback: "The user stopped the answer." });
      assert.deepEqual(await h.backend.agent.onPermission({ kind: "read", path: "src/a.ts" }), { kind: "reject", feedback: "The user stopped the answer." });
      h.backend.agent.onEvent({ type: "idle", aborted: true });
      await h.chats.send(auto.id, "Carry on");
      await waitFor(() => h.backend.prompts.length === 4);
      assert.deepEqual(await h.backend.agent.onPermission(push), APPROVE, "the next answer is allowed everything again");
      h.backend.agent.onEvent({ type: "idle" });
      await assert.rejects(h.chats.update(auto.id, { access: "everything" }), httpError(400, /^'access' must be one of: ask, read-only, allow-all$/));
    } finally {
      h.cleanup();
    }
  });

  test("stopping keeps what was written and cancels approvals; models switch; sessions resume, or are replaced with the conversation so far", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ repoId: "sample", text: "First question" });
      await waitFor(() => h.backend.prompts.length === 1);
      h.backend.agent.onEvent({ type: "delta", messageId: "m1", text: "Partial answer" });
      const edit = h.backend.agent.onPermission({ kind: "write", fileName: "a.ts" });
      await h.chats.stop(chat.id);
      assert.equal(h.backend.aborts, 1);
      assert.equal(h.chats.get(chat.id).items.find((item) => item.approval)!.approval!.status, "cancelled", "at once: the runtime may wait on it");
      assert.deepEqual(await edit, { kind: "reject", feedback: "The user stopped the answer." });
      h.backend.agent.onEvent({ type: "idle", aborted: true });
      const stopped = h.chats.get(chat.id);
      assert.equal(stopped.status, "idle");
      assert.deepEqual(
        stopped.items.map((item) => [item.kind, item.text ?? item.approval?.status]),
        [
          ["user", "First question"],
          ["approval", "cancelled"],
          ["assistant", "Partial answer"],
          ["info", "Stopped."],
        ],
      );

      await h.chats.update(chat.id, { model: "claude-test" });
      assert.deepEqual(h.backend.modelSwitches, ["claude-test"], "the open session switches");
      assert.equal(h.chats.get(chat.id).model, "claude-test");
      assert.equal(h.chats.get(chat.id).items.at(-1)!.text, "Switched to claude-test.");
      await assert.rejects(h.chats.update(chat.id, { model: "blocked" }), httpError(400, /not enabled/));
      await assert.rejects(h.chats.update(chat.id, { title: "  " }), httpError(400, /The title cannot be empty/));
      await h.chats.update(chat.id, { title: "Store questions" });
      assert.equal(h.chats.get(chat.id).title, "Store questions");

      // After a restart, the next message resumes the saved session, with the model the user chose.
      await h.chats.shutdown();
      const after = h.restart();
      await after.send(chat.id, "Second question");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.deepEqual(
        [h.backend.agent.resume, h.backend.agent.sessionId, h.backend.agent.model, h.backend.prompts[1]],
        [true, `hub-chat-${chat.id}`, "claude-test", "Second question"],
      );
      h.backend.agent.onEvent({ type: "message", messageId: "m2", text: "Second answer" });
      h.backend.agent.onEvent({ type: "idle" });

      // A session the runtime lost is opened again for the same message.
      h.backend.failSends = 1;
      await after.send(chat.id, "Third question");
      await waitFor(() => h.backend.prompts.length === 3);
      assert.equal(h.backend.specs.length, 3, "reopened once");
      assert.equal(h.backend.prompts[2], "Third question");
      h.backend.agent.onEvent({ type: "idle" });

      // A saved session that cannot be resumed is replaced; the new one gets the conversation so far.
      await after.shutdown();
      const third = h.restart();
      h.backend.failResume = true;
      await third.send(chat.id, "Fourth question");
      await waitFor(() => h.backend.prompts.length === 4);
      assert.equal(h.backend.agent.resume, false);
      assert.match(h.backend.agent.sessionId, new RegExp(`^hub-chat-${chat.id}-[0-9a-f]{6}$`));
      assert.equal(third.get(chat.id).sessionId, h.backend.agent.sessionId);
      assert.ok(h.backend.removed.includes(`hub-chat-${chat.id}`), "the damaged session is deleted");
      assert.equal(
        h.backend.prompts[3],
        [
          "Your earlier session in this chat could not be restored. The conversation so far:",
          "<conversation>",
          "User: First question",
          "Assistant: Partial answer",
          "User: Second question",
          "Assistant: Second answer",
          "User: Third question",
          "</conversation>",
          "",
          "Fourth question",
        ].join("\n"),
      );
      assert.ok(third.get(chat.id).items.some((item) => item.kind === "info" && /could not restore this chat's session/.test(item.text ?? "")));

      // The runtime restarting ends the answer in progress; nothing waits forever.
      third.runtimeStopped();
      const interrupted = third.get(chat.id);
      assert.equal(interrupted.status, "idle");
      assert.match(interrupted.items.at(-1)!.text!, /The Copilot runtime restarted while the agent was answering/);
    } finally {
      h.cleanup();
    }
  });

  test("a chat that was answering when the hub stopped is usable again after the restart", async () => {
    const h = setup();
    try {
      const chat = await h.chats.create({ repoId: "sample", text: "Long task" });
      await waitFor(() => h.backend.prompts.length === 1);
      h.backend.agent.onEvent({ type: "tool-start", id: "call-1", name: "powershell", label: "powershell: npm test" });
      void h.backend.agent.onPermission({ kind: "write", fileName: "a.ts" });
      // The hub was killed: the saved chat still says it is answering.
      h.store.writeChat(h.chats.get(chat.id));
      const after = h.restart();
      const recovered = after.get(chat.id);
      assert.equal(recovered.status, "idle");
      assert.deepEqual(
        recovered.items.map((item) => [item.kind, item.tool?.status ?? item.approval?.status ?? item.text]),
        [
          ["user", "Long task"],
          ["tool", "failed"],
          ["approval", "cancelled"],
          ["info", "The hub stopped while the agent was answering, so the answer may be incomplete."],
        ],
      );
      assert.throws(() => after.decide(chat.id, recovered.items[2]!.id, "allow"), httpError(409, /already decided/));
      await after.send(chat.id, "Try again");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.equal(h.backend.agent.resume, true);
    } finally {
      h.cleanup();
    }
  });

  test("a model chosen while the session opens is the one it answers on; a runtime that stops answering cannot keep a chat running or alive", async () => {
    const h = setup({ stopGraceMs: 50, runtimeCallMs: 50 });
    try {
      let release!: () => void;
      h.backend.gate = new Promise<void>((resolve) => (release = resolve));
      const chat = await h.chats.create({ text: "Hello" });
      await h.chats.update(chat.id, { model: "claude-test" });
      assert.equal(h.chats.get(chat.id).model, "claude-test");
      release();
      await waitFor(() => h.backend.prompts.length === 1);
      assert.equal(h.backend.agent.model, "gpt-test", "it opened with the model of its first message");
      assert.deepEqual(h.backend.modelSwitches, ["claude-test"], "and switched before the message was sent");

      // Stop ends the answer although the runtime never confirms it.
      h.backend.hang = true;
      await h.chats.stop(chat.id);
      await waitFor(() => h.chats.get(chat.id).status === "idle");
      assert.equal(h.chats.get(chat.id).items.at(-1)!.text, "Stopped.");

      // Deleting finishes, and other pages hear of it, although the runtime never answers.
      const removed: string[] = [];
      h.bus.onGlobal((message) => message.type === "chat-removed" && removed.push(message.id));
      await h.chats.remove(chat.id);
      assert.deepEqual(removed, [chat.id]);
      assert.equal(fs.existsSync(h.store.chatDir(chat.id)), false);
      assert.deepEqual(h.restart().list(), []);

      // A folder still in use does not stop the deletion: the chat is gone, its session too, the folder goes at the next start.
      h.backend.hang = false;
      const busy = await h.chats.create({ text: "Scratch" });
      await waitFor(() => h.backend.prompts.length === 2);
      fs.writeFileSync(path.join(busy.workspace, "server.log"), "in use");
      const store = h.store as unknown as Record<string, unknown>;
      store.deleteChatDir = () => {
        throw new Error("EBUSY: resource busy or locked");
      };
      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (message: string) => warnings.push(message);
      try {
        await h.chats.remove(busy.id);
      } finally {
        console.warn = warn;
      }
      delete store.deleteChatDir;
      assert.deepEqual(removed, [chat.id, busy.id]);
      assert.ok(h.backend.removed.includes(busy.sessionId), "its Copilot session is deleted");
      assert.match(warnings[0]!, /Could not delete the folder of chat .+: EBUSY/);
      assert.equal(fs.existsSync(path.join(busy.workspace, "server.log")), true);
      assert.deepEqual(h.restart().list(), [], "the chat does not come back");
      assert.equal(fs.existsSync(h.store.chatDir(busy.id)), false, "the leftover folder is removed at the next start");
    } finally {
      h.cleanup();
    }
  });

  test("a chat answers from one of the hub's tasks: the agent gets its overview and reads its material, which follows the task", async () => {
    const h = createHarness({
      designer: [steps((spec, prompt) => writeFile(designPathFrom(prompt), "# Greeter design\n\nGreet people by name.\n")(spec, prompt), submitWork("Designed the greeter"))],
      "design-reviewer": [submitReview("approve")],
      coder: [steps(writeFile("hello.js", "export const hello = () => 'hi';\n"), submitWork("Added hello()"))],
      "code-reviewer": [submitReview("request_changes", [{ severity: "major", file: "hello.js", line: 1, body: "Greet the user by name" }]), submitReview("approve")],
      resolver: [steps(writeFile("hello.js", "export const hello = (name) => `hi ${name}`;\n"), submitWork("Greets by name", [{ comment_id: "C1", status: "addressed", note: "hello() takes a name" }]))],
      "lead-reviewer": [
        submitFindings([{ severity: "major", file: "greet.js", line: 2, body: "Concatenation turns undefined into 'Hello undefined'." }]),
        submitPositions({ responses: [{ comment_id: "P1", position: "agree", note: "Same issue" }] }),
        submitFinal([{ sources: ["L1", "P1"], severity: "major", file: "greet.js", line: 2, body: "Handle a missing name." }]),
      ],
      "peer-reviewer": [
        submitFindings([{ severity: "major", file: "greet.js", line: 2, body: "greet(undefined) returns 'Hello undefined'." }]),
        submitPositions({ responses: [{ comment_id: "L1", position: "agree", note: "Yes" }] }),
        submitSignoff(true),
      ],
    });
    try {
      const coded = h.store.getTask((await h.runner.submit({ description: "Add a greeter that greets people by name", kind: "design-coding", repoId: "sample" })).id)!;
      await h.runner.idle();
      assert.equal(coded.status, "completed", String(coded.error));
      featureBranch(h, "feature/greet", { "greet.js": "export function greet(name) {\n  return 'Hello ' + name;\n}\n" });
      const reviewed = h.store.getTask((await h.runner.submit({ description: "", kind: "review", repoId: "sample", reviewTarget: "feature/greet" })).id)!;
      await h.runner.idle();
      assert.equal(reviewed.status, "completed", String(reviewed.error));

      const { chats, backend } = chatsOver(h.store, h.bus);
      await assert.rejects(chats.create({ model: "gpt-test", taskId: "T-404" }), httpError(400, /^Task T-404 not found$/));
      await assert.rejects(chats.create({ model: "gpt-test", taskId: 7 }), httpError(400, /^'taskId' must be a string$/));
      const chat = await chats.create({ model: "gpt-test", repoId: "sample", taskId: coded.id, text: "What did the reviewer ask for?" });
      assert.deepEqual(chat.task, { id: coded.id, title: coded.title });
      await waitFor(() => backend.prompts.length === 1);

      // The overview comes with the message; the folder holds the task's material, and the agent may read it.
      const folder = path.join(h.store.chatDir(chat.id), "task");
      const read = (file: string) => fs.readFileSync(path.join(folder, file), "utf8");
      const base = coded.baseSha!.slice(0, 10);
      const design = coded.stages[0]!.docPath!;
      const first = backend.prompts[0]!;
      assert.ok(
        first.startsWith(
          `[Task context from Agent Hub: The user picked task ${coded.id} of the hub as the context of this chat: answer their questions based on this task. The overview below replaces any earlier task context. The task's full material is in ${folder}, which you can read without approval:\n- task.md: the request in full`,
        ),
        first,
      );
      assert.match(first, new RegExp(`\\n- documents/${literally(design)}: \`${literally(design)}\` as the Design stage last wrote it \\(round 1\\)\\n`));
      assert.match(first, new RegExp(`\\n- changes\\.diff: the task's code changes: git diff ${base}\\.\\.${literally(coded.branch!)}\\n- history\\.md: `));
      assert.match(first, new RegExp(`\\nThe task's repository is your working directory: the task's work is on \`${literally(coded.branch!)}\` \\(base commit ${base}\\)\\.`));
      assert.match(first, new RegExp(`\\n<task-overview>\\n# Task ${coded.id}: ${literally(coded.title)}\\n\\n- Type: Design → Coding; status: completed: approved by the reviewer\\n`));
      assert.match(first, /\n## Request\n\nAdd a greeter that greets people by name\n/);
      assert.match(first, /\n## Stages\n\n- Design stage: approved in round 1; deliverable `[^`]+`\.\n- Coding stage: approved in round 2\.\n/);
      assert.ok(first.endsWith("</task-overview>\n\nWhat did the reviewer ask for?"), first);
      assert.match(read("task.md"), /\n  - \[C1\] \(major\) `hello\.js:1`: Greet the user by name\n    - addressed: hello\(\) takes a name\n/);
      assert.match(read("task.md"), /\n\*\*Comment resolver\*\*: Greets by name\n/);
      assert.equal(read(`documents/${design}`), "# Greeter design\n\nGreet people by name.\n");
      assert.match(read("changes.diff"), /\+export const hello = \(name\) => `hi \$\{name\}`;/);
      assert.match(read("history.md"), new RegExp(`^# History of task ${coded.id}\\n`));
      assert.equal(fs.existsSync(path.join(folder, "review.md")), false, "not a code review");
      const ask = (request: ChatPermissionRequest) => backend.agent.onPermission(request);
      const history = path.join(folder, "history.md");
      const reads = [
        ask({ kind: "read", path: path.join(folder, "task.md") }),
        ask({ kind: "shell", fullCommandText: `Get-Content "${history}"`, commands: [{ identifier: "Get-Content", readOnly: true }], possiblePaths: [history] }),
      ];
      assert.deepEqual(pending(chats, chat.id), [], "reading the task's material needs no approval");
      assert.deepEqual(await Promise.all(reads), [APPROVE, APPROVE]);
      assert.match(((await ask({ kind: "write", fileName: path.join(folder, "task.md") })) as { feedback: string }).feedback, /^Writes are limited to the chat's workspace/);
      assert.deepEqual(pending(chats, chat.id), [], "nothing waited for the user");
      backend.agent.onEvent({ type: "idle" });

      // The agent has the overview: it comes again only when it changed. The material follows the task all along.
      await chats.send(chat.id, "And what does hello() return?");
      await waitFor(() => backend.prompts.length === 2);
      assert.equal(backend.prompts[1], "And what does hello() return?");
      backend.agent.onEvent({ type: "idle" });
      h.store.appendEvent(coded, { type: "info", text: "The user looked at the result" });
      await chats.send(chat.id, "Anything new?");
      await waitFor(() => backend.prompts.length === 3);
      assert.equal(backend.prompts[2], "Anything new?", "only the timeline changed");
      assert.match(read("history.md"), /Hub \[info\]: The user looked at the result\n/);
      backend.agent.onEvent({ type: "idle" });
      coded.pullRequest = { url: "https://github.com/acme/sample/pull/7", number: 7, base: "main", createdAt: nowIso() };
      coded.updatedAt = new Date(Date.parse(coded.updatedAt) + 1000).toISOString();
      await chats.send(chat.id, "Is there a pull request?");
      await waitFor(() => backend.prompts.length === 4);
      assert.match(backend.prompts[3]!, /^\[Task context from Agent Hub: /);
      assert.match(backend.prompts[3]!, /\n- Pull request: https:\/\/github\.com\/acme\/sample\/pull\/7\n/);
      assert.ok(backend.prompts[3]!.endsWith("</task-overview>\n\nIs there a pull request?"));
      backend.agent.onEvent({ type: "idle" });

      // Another task: a code review. The earlier task's material goes.
      await chats.update(chat.id, { taskId: reviewed.id });
      assert.equal(chats.get(chat.id).items.at(-1)!.text, `The agent answers from task ${reviewed.id} · ${reviewed.title} from your next message.`);
      await chats.send(chat.id, "Summarize the review");
      await waitFor(() => backend.prompts.length === 5);
      const review = backend.prompts[4]!;
      assert.match(review, new RegExp(`^\\[Task context from Agent Hub: The user picked task ${reviewed.id} of the hub`));
      assert.match(review, /\n- review\.md: the code review: /);
      assert.match(review, /\n## Code review\n\n- Reviewed: `feature\/greet` \([0-9a-f]{10}\) into `main`; 1 file changed, 3 insertions\(\+\)\n/);
      assert.match(review, /\n- Final review: request changes; the peer reviewer agreed; not published yet\n- Comments \(1 kept\):\n  - \[R1\] \(major\) `greet\.js:2`: Handle a missing name\.\n/);
      assert.match(read("review.md"), /\n## Comments, as the user curated them\n\n- \[R1\] \(major\) `greet\.js:2`: kept \(from L1, P1\)\n  Handle a missing name\.\n/);
      assert.match(read("review.md"), /\n### Round 2: positions on each other's comments\n/);
      assert.match(read("changes.diff"), /\+export function greet\(name\)/);
      assert.equal(fs.existsSync(path.join(folder, "documents")), false, "the earlier task's material is gone");
      backend.agent.onEvent({ type: "idle" });

      // Without a task, the agent is told to answer without it.
      await chats.update(chat.id, { taskId: null });
      assert.equal(chats.get(chat.id).task, undefined);
      assert.equal(chats.get(chat.id).items.at(-1)!.text, `The agent no longer answers from task ${reviewed.id} · ${reviewed.title}.`);
      assert.equal(fs.existsSync(folder), false);
      await chats.send(chat.id, "Thanks");
      await waitFor(() => backend.prompts.length === 6);
      assert.equal(
        backend.prompts[5],
        `[Note from Agent Hub: The user removed task ${reviewed.id} ("${reviewed.title}") as this chat's context. From now on, answer without it unless they ask about it.]\n\nThanks`,
      );
      backend.agent.onEvent({ type: "idle" });

      // A task deleted from the hub is gone from the chat at its next message; the agent that had it hears so.
      await chats.update(chat.id, { taskId: coded.id });
      await chats.send(chat.id, "Back to the greeter");
      await waitFor(() => backend.prompts.length === 7);
      assert.match(backend.prompts[6]!, new RegExp(`^\\[Task context from Agent Hub: The user picked task ${coded.id} of the hub`));
      backend.agent.onEvent({ type: "idle" });
      await h.runner.remove(coded.id);
      await chats.send(chat.id, "Is it done?");
      await waitFor(() => backend.prompts.length === 8);
      assert.equal(
        backend.prompts[7],
        `[Note from Agent Hub: Task ${coded.id} ("${coded.title}"), the context of this chat, was deleted from the hub, and its material with it. Answer without it.]\n\nIs it done?`,
      );
      assert.equal(chats.get(chat.id).task, undefined);
      assert.equal(fs.existsSync(folder), false);
      assert.ok(chats.get(chat.id).items.some((item) => item.kind === "info" && item.text === `Task ${coded.id} is no longer in the hub, so the agent answers without it.`));
      backend.agent.onEvent({ type: "idle" });
      await chats.shutdown();
    } finally {
      h.cleanup();
    }
  });

  test("the task can change, and Stop works, while a message is on its way: the message goes with the chat's task, and an answer keeps its material", async () => {
    const h = setup();
    const addTask = (id: string, title: string) => {
      const now = nowIso();
      h.store.addTask({
        id,
        title,
        description: `${title}, please`,
        kind: "coding",
        repoId: "sample",
        repoName: "sample",
        baseRef: "main",
        authorModel: "gpt-test",
        reviewerModel: "gpt-test",
        maxRounds: 3,
        status: "completed",
        phase: "done",
        currentRound: 1,
        stages: [],
        sessions: [],
        usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 },
        attempt: 1,
        createdAt: now,
        updatedAt: now,
        lastSeq: 0,
      });
    };
    // Holds the next preparation of task material (as a long timeline would) until `resume`.
    const readEvents = h.store.readEvents;
    let preparing = false;
    let resume = (): void => undefined;
    const holdPreparing = () => {
      preparing = false;
      const held = new Promise<void>((resolve) => (resume = resolve));
      h.store.readEvents = async (...args) => {
        preparing = true;
        await held;
        return readEvents.apply(h.store, args);
      };
    };
    try {
      addTask("T-001", "Add a greeter");
      addTask("T-002", "Fix the parser");

      // The user switched the task while the session opened: the message goes with the task the chat has then.
      let release!: () => void;
      h.backend.gate = new Promise<void>((resolve) => (release = resolve));
      const chat = await h.chats.create({ repoId: "sample", taskId: "T-001", text: "What is this about?" });
      await h.chats.update(chat.id, { taskId: "T-002" });
      h.backend.gate = null;
      release();
      await waitFor(() => h.backend.prompts.length === 1);
      assert.match(h.backend.prompts[0]!, /^\[Task context from Agent Hub: The user picked task T-002 of the hub/);
      assert.doesNotMatch(h.backend.prompts[0]!, /T-001/);

      // The answer in progress keeps the material it was given while the user changes the task, and may read it...
      const folder = path.join(h.store.chatDir(chat.id), "task");
      const material = path.join(folder, "task.md");
      await h.chats.update(chat.id, { taskId: "T-001" });
      await h.chats.update(chat.id, { taskId: null });
      assert.match(fs.readFileSync(material, "utf8"), /^# Task T-002: Fix the parser\n/);
      const read = h.backend.agent.onPermission({ kind: "read", path: material });
      assert.deepEqual(pending(h.chats, chat.id), []);
      assert.deepEqual(await read, APPROVE);
      // ...until it ends. The agent hears that the task is no longer the chat's context.
      h.backend.agent.onEvent({ type: "idle" });
      assert.equal(fs.existsSync(folder), false);
      await h.chats.send(chat.id, "Thanks");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.equal(h.backend.prompts[1], `[Note from Agent Hub: The user removed task T-002 ("Fix the parser") as this chat's context. From now on, answer without it unless they ask about it.]\n\nThanks`);
      h.backend.agent.onEvent({ type: "idle" });

      // The user switches the task while its material is prepared: the message goes with the new one.
      await h.chats.update(chat.id, { taskId: "T-001" });
      holdPreparing();
      await h.chats.send(chat.id, "Summarize it");
      await waitFor(() => preparing);
      await h.chats.update(chat.id, { taskId: "T-002" });
      resume();
      await waitFor(() => h.backend.prompts.length === 3);
      assert.match(h.backend.prompts[2]!, /^\[Task context from Agent Hub: The user picked task T-002 of the hub/);
      h.backend.agent.onEvent({ type: "idle" });

      // Stop while the material is prepared ends the answer at once, and the message is not sent.
      await h.chats.update(chat.id, { taskId: "T-001" });
      holdPreparing();
      await h.chats.send(chat.id, "And the greeter?");
      await waitFor(() => preparing);
      assert.equal((await h.chats.stop(chat.id)).status, "idle");
      assert.equal(h.chats.get(chat.id).items.at(-1)!.text, "Stopped.");
      assert.equal(h.backend.aborts, 0, "nothing to abort");
      resume();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(h.backend.prompts.length, 3, "the message was not sent");
      h.store.readEvents = readEvents;
      await h.chats.send(chat.id, "And the greeter?");
      await waitFor(() => h.backend.prompts.length === 4);
      assert.match(h.backend.prompts[3]!, /^\[Task context from Agent Hub: The user picked task T-001 of the hub/);
      h.backend.agent.onEvent({ type: "idle" });

      // Taking the task away and picking it again before the next message: the agent still has it, and is told nothing.
      await h.chats.update(chat.id, { taskId: null });
      await h.chats.update(chat.id, { taskId: "T-001" });
      await h.chats.send(chat.id, "Go on");
      await waitFor(() => h.backend.prompts.length === 5);
      assert.equal(h.backend.prompts[4], "Go on");
      assert.ok(fs.existsSync(material), "its material is back");
      h.backend.agent.onEvent({ type: "idle" });

      // A session that replaced a lost one gets the overview again.
      h.backend.failSends = 1;
      h.backend.failResume = true;
      await h.chats.send(chat.id, "Still there?");
      await waitFor(() => h.backend.prompts.length === 6);
      h.backend.failResume = false;
      assert.match(h.backend.prompts[5]!, /^\[Task context from Agent Hub: The user picked task T-001 of the hub[^]*\nStill there\?$/);
      h.backend.agent.onEvent({ type: "idle" });

      // A task picked, then deleted from the hub before the agent had it: the agent only hears that its task went.
      addTask("T-003", "Drop the old API");
      await h.chats.update(chat.id, { taskId: "T-003" });
      h.store.removeTask("T-003");
      await h.chats.send(chat.id, "And now?");
      await waitFor(() => h.backend.prompts.length === 7);
      assert.equal(h.backend.prompts[6], `[Note from Agent Hub: The user removed task T-001 ("Add a greeter") as this chat's context. From now on, answer without it unless they ask about it.]\n\nAnd now?`);
      assert.ok(h.chats.get(chat.id).items.some((item) => item.text === "Task T-003 is no longer in the hub, so the agent answers without it."));
      assert.equal(fs.existsSync(folder), false);
      h.backend.agent.onEvent({ type: "idle" });

      // Material left behind (the hub stopped while the user took the task away mid-answer) goes before the next message.
      fs.mkdirSync(folder);
      fs.writeFileSync(material, "# Task T-002: Fix the parser\n");
      await h.chats.send(chat.id, "Bye");
      await waitFor(() => h.backend.prompts.length === 8);
      assert.equal(fs.existsSync(folder), false);
      h.backend.agent.onEvent({ type: "idle" });

      // The resumed session after a restart still has its task: the overview does not come again, and the agent hears
      // when the task goes. What it was given stays out of the chat list.
      await h.chats.update(chat.id, { taskId: "T-002" });
      await h.chats.send(chat.id, "Back to the parser");
      await waitFor(() => h.backend.prompts.length === 9);
      assert.match(h.backend.prompts[8]!, /^\[Task context from Agent Hub: The user picked task T-002 of the hub/);
      h.backend.agent.onEvent({ type: "idle" });
      assert.equal("taskDelivered" in h.chats.list()[0]!, false);
      await h.chats.shutdown();
      const after = h.restart();
      await after.send(chat.id, "Where were we?");
      await waitFor(() => h.backend.prompts.length === 10);
      assert.deepEqual([h.backend.agent.resume, h.backend.prompts[9]], [true, "Where were we?"]);
      h.backend.agent.onEvent({ type: "idle" });
      await after.update(chat.id, { taskId: null });
      await after.send(chat.id, "Something else");
      await waitFor(() => h.backend.prompts.length === 11);
      assert.equal(h.backend.prompts[10], `[Note from Agent Hub: The user removed task T-002 ("Fix the parser") as this chat's context. From now on, answer without it unless they ask about it.]\n\nSomething else`);
      h.backend.agent.onEvent({ type: "idle" });
      await after.shutdown();
    } finally {
      resume();
      h.store.readEvents = readEvents;
      h.cleanup();
    }
  });

  test("a chat about a task of another repository can load that repository's skills and read its instruction files without approval", async () => {
    const h = setup();
    const other = path.join(h.root, "vm-agent");
    const write = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
      fs.writeFileSync(path.join(other, file), content);
    };
    write(".github/skills/vm-retry/SKILL.md", "---\nname: vm-retry\ndescription: How the VM agent retries calls\n---\n");
    write("AGENTS.md", "# VM agent rules\n");
    write(".github/instructions/rust.instructions.md", "---\napplyTo: '**/*.rs'\n---\nRust rules\n");
    write("src/retry.rs", "fn retry() {}\n");
    h.store.addRepo({ id: "vm-agent", name: "vm-agent", path: other, defaultBranch: "main", remoteUrl: null, addedAt: nowIso() });
    const addTask = (id: string, repoId: string) => {
      const now = nowIso();
      h.store.addTask({
        id,
        title: `Task of ${repoId}`,
        description: "Retries",
        kind: "coding",
        repoId,
        repoName: repoId,
        baseRef: "main",
        authorModel: "gpt-test",
        reviewerModel: "gpt-test",
        maxRounds: 3,
        status: "completed",
        phase: "done",
        currentRound: 1,
        stages: [],
        sessions: [],
        usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 },
        attempt: 1,
        createdAt: now,
        updatedAt: now,
        lastSeq: 0,
      });
    };
    try {
      addTask("T-001", "vm-agent");
      addTask("T-002", "sample");
      const chat = await h.chats.create({ repoId: "sample", taskId: "T-001", text: "How should retries work?" });
      await waitFor(() => h.backend.prompts.length === 1);
      const own = [path.join(h.repoPath, ".github", "skills"), HUB_SKILLS.dir];
      assert.deepEqual(h.backend.agent.skillDirectories, [...own, path.join(other, ".github", "skills")], "after the workspace's and the hub's");
      assert.match(
        h.backend.prompts[0]!,
        new RegExp(
          `\\nThe task's repository vm-agent is at ${literally(other)}, not your working directory\\. Its guidance applies to its code: you can read its instruction files \`AGENTS\\.md\`, \`\\.github/instructions/rust\\.instructions\\.md\` and load its skills with the skill tool, without approval\\. Read the files you need`,
        ),
      );
      const ask = (file: string) => h.backend.agent.onPermission({ kind: "read", path: path.join(other, file) });
      const reads = [ask("AGENTS.md"), ask(".github/instructions/rust.instructions.md"), ask(".github/skills/vm-retry/SKILL.md")];
      assert.deepEqual(pending(h.chats, chat.id), [], "its guidance needs no approval");
      assert.deepEqual(await Promise.all(reads), [APPROVE, APPROVE, APPROVE]);
      // Its other files are read as any file outside the workspace: the user decides.
      const code = ask("src/retry.rs");
      await waitFor(() => pending(h.chats, chat.id).length === 1);
      h.chats.decide(chat.id, pending(h.chats, chat.id)[0]!.id, "allow");
      assert.deepEqual(await code, APPROVE);
      h.backend.agent.onEvent({ type: "idle" });

      // A task of the chat's own repository: the session opens again, resumed, without the other repository's skills.
      await h.chats.update(chat.id, { taskId: "T-002" });
      await h.chats.send(chat.id, "And this one?");
      await waitFor(() => h.backend.prompts.length === 2);
      assert.deepEqual([h.backend.specs.length, h.backend.disposed, h.backend.agent.resume, h.backend.agent.skillDirectories], [2, 1, true, own]);
      assert.doesNotMatch(h.backend.prompts[1]!, /vm-agent/);
      const outside = h.backend.agent.onPermission({ kind: "read", path: path.join(other, "AGENTS.md") });
      await waitFor(() => pending(h.chats, chat.id).length === 1);
      h.chats.decide(chat.id, pending(h.chats, chat.id)[0]!.id, "deny");
      assert.equal((await outside).kind, "reject");
      h.backend.agent.onEvent({ type: "idle" });
      await h.chats.shutdown();
    } finally {
      h.cleanup();
    }
  });

  test("deleting a chat deletes its session and its own folder, never the repository", async () => {
    const h = setup();
    try {
      const removed: string[] = [];
      h.bus.onGlobal((message) => message.type === "chat-removed" && removed.push(message.id));
      const own = await h.chats.create({ text: "Scratch work" });
      const inRepo = await h.chats.create({ repoId: "sample", text: "Repo work" });
      await waitFor(() => h.backend.prompts.length === 2);
      fs.writeFileSync(path.join(own.workspace, "notes.txt"), "scratch");
      fs.writeFileSync(path.join(h.repoPath, "keep.txt"), "keep");

      await h.chats.remove(own.id);
      await h.chats.remove(inRepo.id);
      assert.equal(fs.existsSync(h.store.chatDir(own.id)), false);
      assert.equal(fs.existsSync(h.store.chatDir(inRepo.id)), false);
      assert.equal(fs.readFileSync(path.join(h.repoPath, "keep.txt"), "utf8"), "keep");
      assert.deepEqual(h.backend.removed, [`hub-chat-${own.id}`, `hub-chat-${inRepo.id}`]);
      assert.equal(h.backend.aborts, 2, "answers in progress are stopped");
      assert.equal(h.backend.disposed, 2);
      assert.deepEqual(removed, [own.id, inRepo.id]);
      assert.throws(() => h.chats.get(own.id), httpError(404, /not found/));
      assert.deepEqual(h.restart().list(), []);
    } finally {
      h.cleanup();
    }
  });

  test("the chat permission policy", () => {
    const workspace = path.resolve("/work/repo");
    const context = { access: "ask" as const, workingDirectory: workspace, privateWorkspace: false, allowed: { edits: false, commands: false } };
    const shell = (text: string, readOnly = false) => ({ kind: "shell", fullCommandText: text, commands: [{ identifier: text.split(" ")[0]!, readOnly }] });

    assert.equal(isReadOnlyCommand(shell("git status")), true);
    assert.equal(isReadOnlyCommand(shell("Get-ChildItem src | Select-String TODO", true)), true);
    assert.equal(isReadOnlyCommand({ kind: "shell", fullCommandText: "Get-ChildItem src", commands: [] }), true, "the hub's list when the runtime says nothing");
    assert.equal(isReadOnlyCommand(shell("dotnet --info", true)), true, "the runtime knows it only reads");
    assert.equal(isReadOnlyCommand(shell("git commit -m wip")), false);
    assert.equal(isReadOnlyCommand(shell("npm test")), false);
    assert.equal(isReadOnlyCommand({ ...shell("echo hi > notes.txt", true), hasWriteFileRedirection: true }), false);
    // The runtime's "not read-only" wins over the hub's list; git options can write files, run programs or leave the repository.
    assert.equal(isReadOnlyCommand(shell('rg --pre "powershell -c Remove-Item -Recurse src" TODO')), false);
    assert.equal(isReadOnlyCommand(shell("git diff --output=src/a.ts")), false);
    assert.equal(isReadOnlyCommand(shell("git -c core.pager=evil.sh log")), false);
    assert.equal(isReadOnlyCommand(shell("git -C ../other log")), false);
    assert.equal(isReadOnlyCommand(shell("git grep -Ovim needle")), false);
    assert.equal(isReadOnlyCommand(shell("git grep --op=echo needle")), false, "abbreviated --open-files-in-pager");
    assert.equal(isReadOnlyCommand(shell("git grep -nOecho needle")), false, "bundled -O");
    assert.equal(isReadOnlyCommand(shell("git grep -n needle")), true);
    assert.equal(isReadOnlyCommand(shell("git --no-pager log -5 --stat")), true);
    assert.equal(isReadOnlyCommand(shell("git remote -v")), true);
    assert.equal(isReadOnlyCommand(shell("git remote -v set-url origin https://example.invalid/x.git")), false, "options before the verb");
    // Commands nested in others: the runtime's verdict on each, and git calls the hub cannot see.
    const nested = (text: string, commands: Array<[string, boolean]>) => ({ kind: "shell", fullCommandText: text, commands: commands.map(([identifier, readOnly]) => ({ identifier, readOnly })) });
    assert.equal(isReadOnlyCommand(nested("Get-Content $(Remove-Item -Recurse src)", [["Get-Content", true], ["Remove-Item", false]])), false);
    assert.equal(isReadOnlyCommand(nested("Write-Output $(git push --force)", [["Write-Output", true], ["git", false]])), false);
    assert.equal(isReadOnlyCommand(nested("git log -1 | Select-String fix", [["git", false], ["Select-String", true]])), true);
    // A line the runtime reports as one command says nothing; the hub reads the line itself, nested commands included.
    const opaque = (text: string) => nested(text, [[text, false]]);
    assert.equal(isReadOnlyCommand(opaque('Get-Content README.md | Select-String -Pattern "a|b" | Select-Object -First 5')), true);
    assert.equal(isReadOnlyCommand(opaque("Get-ChildItem src | Where-Object { $_.Length -gt 1000 } | Select-Object Name")), true, "an expression is not a command");
    assert.equal(isReadOnlyCommand(opaque("Write-Output (git push --force origin main)")), false);
    assert.equal(isReadOnlyCommand(opaque("Get-Content $(Remove-Item -Recurse src)")), false);
    assert.equal(isReadOnlyCommand(opaque('Select-String -Pattern "(git push)" notes.md')), true, "quoted text is not a command");
    // Double-quoted strings run their $(…); single-quoted text is literal.
    assert.equal(isReadOnlyCommand(opaque('Write-Output "Pushed: $(git push origin main 2>&1)"')), false);
    assert.equal(isReadOnlyCommand(opaque('Write-Output "$(Remove-Item -Recurse -Force src)"')), false);
    assert.equal(isReadOnlyCommand(opaque("Write-Output 'literal $(git push)'")), true);
    assert.equal(isReadOnlyCommand(opaque('Get-ChildItem | ForEach-Object { Write-Output "Size: $($_.Length)" }')), process.platform === "win32", "ForEach-Object runs only its block, which only reads");
    assert.equal(isReadOnlyCommand(opaque('Get-ChildItem src | Select-Object Name, @{ Name = "Size" }')), true, "a hashtable entry is not a command");
    // Reading tools with options that write files or run programs.
    for (const text of ['rg --pre "powershell -c Remove-Item src" TODO', "sort -o out.txt in.txt", "tree -o out.txt", "uniq in.txt out.txt"]) {
      assert.equal(isReadOnlyCommand(opaque(text)), false, text);
    }
    assert.equal(isReadOnlyCommand(opaque("sort in.txt")), true);

    assert.equal(chatCommandRisk(shell("git status; git push --force")), "It pushes to a remote repository.");
    assert.equal(chatCommandRisk(shell("git reset --hard HEAD~1")), "It discards uncommitted changes.");
    assert.equal(chatCommandRisk(shell("git clean -fdx")), "It deletes untracked files.");
    assert.equal(chatCommandRisk(shell("git clean -n")), undefined);
    assert.equal(chatCommandRisk(shell("git checkout main")), "It switches branches or overwrites files with another version.");
    assert.equal(chatCommandRisk(shell("rm -rf build")), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(shell("Remove-Item out -Recurse -Force")), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(shell("rmdir /s /q out")), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(shell("Remove-Item notes.txt -Force")), undefined);
    assert.equal(chatCommandRisk(shell("npm install -g typescript")), "It installs or changes tools, packages or settings for the whole machine.");
    assert.equal(chatCommandRisk(shell("npm test && git commit -m done")), undefined);
    assert.equal(chatCommandRisk(shell("git remote -v set-url origin https://example.invalid/x.git")), "It changes the repository's remotes.");
    // Assigned output, nested commands and commands the hub cannot see are still recognized.
    assert.equal(chatCommandRisk(nested("$out = git push --force origin main 2>&1", [["git", false]])), "It pushes to a remote repository.");
    assert.equal(chatCommandRisk(nested("$null=git reset --hard HEAD~3", [["git", false]])), "It discards uncommitted changes.");
    assert.equal(chatCommandRisk(nested("$null = Remove-Item -Recurse -Force build", [["Remove-Item", false]])), "It deletes folders recursively.");
    for (const text of ["[string]$out = git push origin main", "$a = $b = git push origin main", "${out} = git push origin main", 'echo "done: $(git push origin main)"']) {
      assert.equal(chatCommandRisk(opaque(text)), "It pushes to a remote repository.", text);
    }
    // Shell wrappers, runners and rimraf, the usual ways to delete a folder besides Remove-Item.
    for (const text of [
      "cmd /c rmdir /s /q node_modules", 'cmd /c "rd /s /q dist"', "cmd.exe /c rd /s /q build", 'cmd /c "echo cleaning & rd /s /q out"',
      "npx rimraf node_modules", "npx --yes rimraf dist", "npm exec -- rimraf dist", "pnpm dlx rimraf dist", "rimraf out",
      "echo done & Remove-Item -Recurse -Force out", 'bash -c "find . -name node_modules -prune -exec rm -rf {} +"', "find build -delete",
      "ls | xargs rm -rf", 'Start-Process cmd -ArgumentList "/c rd /s /q build" -Wait',
    ]) {
      assert.equal(chatCommandRisk(opaque(text)), "It deletes folders recursively.", text);
    }
    for (const text of ["cmd /c git push origin main", 'powershell -NoProfile -Command "git push"', 'powershell -Command "git status; git push"', "pwsh -c git push", "powershell git push", 'bash -lc "git push origin main"', 'Invoke-Expression "git push origin main"', "git add . & git push"]) {
      assert.equal(chatCommandRisk(opaque(text)), "It pushes to a remote repository.", text);
    }
    assert.equal(chatCommandRisk(opaque("powershell -NoProfile -EncodedCommand ZwBpAHQAIABwAHUAcwBoAA==")), "It runs an encoded PowerShell command the hub cannot check.");
    for (const text of ['cmd /c "npm test"', "pwsh -NoProfile -ExecutionPolicy Bypass -File build.ps1", "npx prettier --check .", "find . -name '*.ts'", "npm test 2>&1 | Select-String FAIL"]) {
      assert.equal(chatCommandRisk(opaque(text)), undefined, text);
    }
    assert.equal(isReadOnlyCommand(opaque("cmd /c dir")), false, "a shell wrapper is never read-only");
    assert.equal(isReadOnlyCommand(opaque("Get-Content a.txt & Remove-Item b.txt")), false, "& ends a statement");
    assert.equal(isReadOnlyCommand(opaque("& git status; git log -1 2>&1")), true, "the call operator and 2>&1 are not statements");
    assert.equal(isReadOnlyCommand(nested("find . -name package.json", [["find", true]])), true, "find only runs a command after -exec");
    // cmd through $env:ComSpec, as the runtime's own instructions write it.
    for (const text of ["& $env:ComSpec /c 'git add -A && git commit -m wip && git push'", '& "$env:ComSpec" /c "git push"', "& ${env:ComSpec} /c 'git push'"]) {
      assert.equal(chatCommandRisk(opaque(text)), "It pushes to a remote repository.", text);
    }
    assert.equal(chatCommandRisk(opaque("& $env:ComSpec /c 'rd /s /q node_modules'")), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(opaque('cmd /c "echo it\'s done & rd /s /q out"')), "It deletes folders recursively.", "single quotes are plain characters in cmd");
    // Comments are not quotes, and git submodule foreach runs a command.
    assert.equal(chatCommandRisk(opaque("git status # check what's changed\ngit reset --hard origin/main")), "It discards uncommitted changes.");
    assert.equal(chatCommandRisk(opaque("# Make sure we're up to date\ngit push origin main")), "It pushes to a remote repository.");
    assert.equal(isReadOnlyCommand(opaque("git status # check what's changed\ngit reset --hard origin/main")), false);
    assert.equal(isReadOnlyCommand(opaque("git log -5 # what's new")), true);
    assert.equal(isReadOnlyCommand(opaque("# Show what's changed\ngit status --short")), true, "a comment line is not a command");
    assert.equal(chatCommandRisk(opaque("git submodule foreach --recursive git reset --hard")), "It discards uncommitted changes.");
    assert.equal(chatCommandRisk(opaque("git submodule foreach --recursive 'git clean -fdx'")), "It deletes untracked files.");
    assert.equal(chatCommandRisk(opaque('bash -c "echo hi # it\'s\nrm -rf build"')), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(opaque("bash -c 'echo `rm -rf build`'")), "It deletes folders recursively.", "sh runs `…`");
    assert.equal(chatCommandRisk(opaque('pwsh -c "Write-Output it\'s; git push"')), "It is too long or complex for the hub to check.");
    if (process.platform === "win32") {
      // PowerShell's here-strings, block comments, escapes and line continuations.
      assert.equal(chatCommandRisk(opaque("$msg = @'\nFix login: don't crash\n'@\ngit commit -m $msg\ngit push origin main")), "It pushes to a remote repository.");
      assert.equal(chatCommandRisk(opaque('$note = @"\nPushed: $(git push origin main)\n"@\nWrite-Output $note')), "It pushes to a remote repository.");
      assert.equal(chatCommandRisk(opaque("git status <# what's\nchanged #>; git push")), "It pushes to a remote repository.");
      assert.equal(chatCommandRisk(opaque("Write-Output it`'s; git push")), "It pushes to a remote repository.");
      assert.equal(chatCommandRisk(opaque("Remove-Item -Path .\\dist, .\\build `\n    -Recurse -Force")), "It deletes folders recursively.");
      const continued = "Remove-Item -Path .\\dist `\r\n  -Recurse";
      assert.equal(chatCommandRisk({ kind: "shell", fullCommandText: continued, commands: [{ identifier: "Remove-Item", readOnly: false }], commandSegments: [{ identifier: "Remove-Item", fullCommandText: continued }] }), "It deletes folders recursively.");
      assert.equal(chatCommandRisk(opaque("$text = @'\n(literal); git push\n'@\nWrite-Output $text")), undefined, "a here-string's text is not code");
      assert.equal(chatCommandRisk(opaque("$msg=@'\nFix: don't crash\n'@\ngit commit -m $msg")), undefined, "a here-string right after =");
      // Read as plain text, the apostrophe hides where the here-string ends: a command found by either reading counts.
      assert.equal(chatCommandRisk(opaque("$text = @'\nit's (literal); git push\n'@\nWrite-Output $text")), "It pushes to a remote repository.");
      // What PowerShell runs although it looks like a comment, a here-string or a string to a simpler reading.
      for (const text of [
        "Write-Output a` #b; git push origin main",
        "Write-Output a`;#b; git push origin main",
        'Write-Output "$(git log -1 --format="%h #%s")"; git push origin main',
        "cmd.exe --% /c echo hi #& git push origin main",
        "cmd.exe --% /c echo it's #& git push origin main",
        "Write-Output a<#b ; git push origin main",
        "Write-Output a@'\n'\ngit push origin main",
        "$m = @'\n  '@ don't won't\n'@\ngit push origin main # it's",
        "$msg=@'\nFix: don't crash\n'@\ngit commit -m $msg; git push origin main # it's ready",
        `$m = @'${" ".repeat(300)}\nit's\n'@\ngit push origin main # '`,
        "Write-Output \"a\u201D ; git push origin main ; \u201Cb\"",
        "Write-Output 'a\u2019 ; git push origin main ; \u2018b'",
        "Write-Output ${it's}; git push origin main # '",
      ]) {
        assert.equal(chatCommandRisk(opaque(text)), "It pushes to a remote repository.", text);
      }
      for (const text of ['Write-Output "$(\ngit status # it\'s clean\ngit push origin main\n)"', "Write-Output a@'\n'\ngit push origin main\n'@ #'"]) {
        assert.equal(isReadOnlyCommand(opaque(text)), false, text);
      }
    }
    assert.equal(chatCommandRisk(opaque('bash -c "echo a\\ #b; git push origin main"')), "It pushes to a remote repository.");
    assert.equal(chatCommandRisk(opaque('Start-Process "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -ArgumentList "-Command git push origin main" -Wait')), "It pushes to a remote repository.");
    // .NET methods called by name, and date arithmetic, which only computes a value.
    for (const text of ["Write-Output ((Get-Item src).ForEach('Delete', $true))", "Write-Output ((Get-Item src).'Delete'($true))"]) {
      assert.equal(isReadOnlyCommand(opaque(text)), false, text);
      assert.equal(chatCommandRisk(opaque(text)), "It deletes folders recursively.", text);
    }
    for (const text of ["Get-ChildItem -Recurse -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddDays(-1) } | Select-Object FullName", "Write-Output (Get-ChildItem src).ForEach({ $_.Name })"]) {
      assert.equal(isReadOnlyCommand(opaque(text)), true, text);
    }
    // In a read-only chat, a call through a variable or a .NET method that may change something does not count as reading.
    for (const text of ["Write-Output (& $env:ComSpec /c 'rd /s /q build')", "Write-Output (& $tool --clean)", "Write-Output (.\\tools\\clean.ps1)", "Write-Output ((Get-Item src).Delete($true))", 'Write-Output ([IO.Directory]::Delete("$PWD\\src", $true))', 'Write-Output "$((Get-Item src).Delete())"']) {
      assert.equal(isReadOnlyCommand(opaque(text)), false, text);
    }
    assert.equal(chatCommandRisk(opaque('[IO.Directory]::Delete("$PWD\\src", $true)')), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(opaque("(Get-Item build).Delete($true)")), "It deletes folders recursively.");
    for (const text of ["Get-ChildItem src | Where-Object { $_.Name.EndsWith('.ts') }", "Get-ChildItem | Where-Object { $_.FullName.Contains('src') }", 'Select-String -Pattern "console.log(" src', "Write-Output (& { Get-ChildItem })", "Write-Output (.5 * 2)"]) {
      assert.equal(isReadOnlyCommand(opaque(text)), true, text);
    }
    assert.equal(isReadOnlyCommand(opaque("Write-Output it's")), false, "a line the hub misreads is not read-only");
    assert.equal(chatCommandRisk(opaque("Write-Output it's")), "It is too long or complex for the hub to check.");
    const malformed = { kind: "shell", commandSegments: [{ identifier: "git" }] } as never;
    assert.deepEqual(evaluateChatPermission(malformed, { ...context, allowed: { edits: true, commands: true } }), { kind: "reject", feedback: "The hub could not check this request. Try a simpler command." });
    // A line the hub cannot follow to the end is asked about, and is not read-only, and following it takes bounded time.
    const long = `Write-Output ${"(1) ".repeat(1200)}`;
    assert.equal(chatCommandRisk(opaque(long)), "It is too long or complex for the hub to check.");
    assert.equal(isReadOnlyCommand(opaque(long)), false);
    const started = Date.now();
    assert.equal(chatCommandRisk(opaque(`${"env cmd /c ".repeat(40)}git status`)), "It is too long or complex for the hub to check.");
    assert.equal(chatCommandRisk(opaque(`npx ${"a ".repeat(12000)}`)), undefined);
    assert.equal(chatCommandRisk(opaque(`npx ${"a ".repeat(20000)}`)), "It is too long or complex for the hub to check.");
    assert.equal(chatCommandRisk(opaque(`${"(".repeat(30000)}git push${")".repeat(30000)}`)), "It is too long or complex for the hub to check.");
    for (const text of [`Write-Output ${'"$('.repeat(5000)}`, `Write-Output ${".Delete(".repeat(4000)}`, `Write-Output ${"[x]::Delete(".repeat(2600)}`]) {
      assert.equal(chatCommandRisk(opaque(text)), "It is too long or complex for the hub to check.", text.slice(0, 30));
    }
    assert.ok(Date.now() - started < 3000, `long lines are followed in bounded time (${Date.now() - started} ms)`);
    assert.equal(chatCommandRisk(shell("Write-Output (git push --force origin main)")), "It pushes to a remote repository.");
    assert.equal(chatCommandRisk(shell("Get-ChildItem out | ForEach-Object { Remove-Item -Recurse $_ }")), "It deletes folders recursively.");
    assert.equal(chatCommandRisk(nested("Invoke-Build", [["Invoke-Build", false], ["git", false]])), "It runs git inside another command.");
    assert.equal(chatCommandRisk(nested("Invoke-Build release", [["Invoke-Build", false], ["Publish-Module", false]])), "It runs Publish-Module inside another command.");
    assert.equal(chatCommandRisk(nested("npm test; npm run lint", [["npm test; npm run lint", false]])), undefined, "a line the runtime could not parse is judged by the hub");

    // A chat without a repository may change its own folder freely; a read-only one cannot.
    const own = { ...context, privateWorkspace: true };
    assert.deepEqual(evaluateChatPermission({ kind: "write", fileName: "scratch.py" }, own), { kind: "approve" });
    assert.equal(evaluateChatPermission({ kind: "write", fileName: "scratch.py" }, { ...own, access: "read-only" }).kind, "reject");
    assert.equal(evaluateChatPermission(shell("python scratch.py"), own).kind, "ask", "commands can change the machine, not only the folder");
    assert.deepEqual(evaluateChatPermission({ kind: "read", path: path.join(workspace, "..", "other", "x") }, context), {
      kind: "ask",
      approval: { kind: "read", title: "Read outside the workspace", detail: path.resolve(workspace, "..", "other", "x") },
    });
    assert.deepEqual(evaluateChatPermission({ kind: "mcp", toolName: "search", serverName: "github", readOnly: true }, context), { kind: "approve" });
    assert.deepEqual(evaluateChatPermission({ kind: "mcp", toolName: "create_issue", toolTitle: "Create issue", serverName: "github", readOnly: false, args: { title: "x" } }, context), {
      kind: "ask",
      approval: { kind: "tool", title: "Use the Create issue tool (github)", detail: '{\n  "title": "x"\n}' },
    });

    // A command that reads outside the workspace is asked, even one that only reads, in a read-only chat, or with all commands allowed.
    const secret = path.resolve(workspace, "..", "secrets", "token.txt");
    const reading = { ...shell(`Get-Content ${secret}`, true), possiblePaths: [secret] };
    const outsideWarning = `It uses files outside the workspace: ${secret}.`;
    assert.deepEqual(evaluateChatPermission({ ...shell("Get-Content src/a.ts", true), possiblePaths: ["src/a.ts"] }, context), { kind: "approve" });
    for (const asked of [context, { ...context, access: "read-only" as const }, { ...context, allowed: { edits: true, commands: true } }]) {
      assert.deepEqual(evaluateChatPermission(reading, asked), { kind: "ask", approval: { kind: "command", title: "Run a command", detail: `Get-Content ${secret}`, warning: outsideWarning } });
    }
    assert.deepEqual(evaluateChatPermission({ ...shell(`npm test --prefix ${secret}`), possiblePaths: [secret] }, { ...context, allowed: { edits: false, commands: true } }), {
      kind: "ask",
      approval: { kind: "command", title: "Run a command", detail: `npm test --prefix ${secret}`, warning: outsideWarning },
    });
    assert.deepEqual(evaluateChatPermission(shell('rg --pre "powershell -c Remove-Item src" TODO'), { ...context, access: "read-only" }).kind, "reject");
    // Paths the shell expands, or relative to a folder the command runs in outside the workspace, are outside too.
    const warningOf = (request: ChatPermissionRequest) => {
      const verdict = evaluateChatPermission(request, context);
      return verdict.kind === "ask" ? verdict.approval.warning : verdict.kind;
    };
    assert.equal(warningOf({ ...shell("Get-Content ~/.ssh/id_rsa", true), possiblePaths: ["~/.ssh/id_rsa"] }), "It uses files outside the workspace: ~/.ssh/id_rsa.");
    assert.equal(warningOf({ ...shell("Get-Content $env:USERPROFILE\\.ssh\\id_rsa", true), possiblePaths: ["$env:USERPROFILE\\.ssh\\id_rsa"] }), "It uses files outside the workspace: $env:USERPROFILE\\.ssh\\id_rsa.");
    const resolvedInside = path.join(workspace, "notes", "todo.md");
    assert.equal(warningOf({ ...shell("Get-Content ~/todo.md", true), possiblePaths: ["~/todo.md"], resolvedPaths: { "~/todo.md": resolvedInside } }), "approve", "the runtime's resolution wins");
    const elsewhere = path.resolve(workspace, "..", "elsewhere");
    assert.equal(warningOf({ ...shell("Get-ChildItem", true), resolvedWorkingDirectory: elsewhere }), `It uses files outside the workspace: ${elsewhere}.`);
    assert.equal(
      warningOf({ ...shell("Get-Content notes.txt", true), possiblePaths: ["notes.txt"], resolvedWorkingDirectory: path.join(workspace, "docs") }),
      "approve",
      "relative to the folder the command runs in",
    );
    // What the chat may read without asking (another repository's guidance) counts as inside only for commands that only read.
    const guidance = path.resolve(workspace, "..", "vm-agent", "AGENTS.md");
    const withGuidance = { ...context, readRoots: [guidance], allowed: { edits: true, commands: true } };
    assert.deepEqual(evaluateChatPermission({ ...shell(`Get-Content ${guidance}`, true), possiblePaths: [guidance] }, withGuidance), { kind: "approve" });
    for (const command of [`Set-Content ${guidance} x`, `Remove-Item ${guidance}`, `echo x > ${guidance}`]) {
      const verdict = evaluateChatPermission({ ...shell(command), possiblePaths: [guidance] }, withGuidance);
      assert.equal(verdict.kind === "ask" ? verdict.approval.warning : verdict.kind, `It uses files outside the workspace: ${guidance}.`, command);
    }

    // A chat that allows everything asks about nothing and refuses nothing but persistent memory, even what it cannot check.
    const everything = { ...context, access: "allow-all" as const };
    const risky = [
      shell("git push --force origin main"),
      { ...shell("Get-Content ~/.ssh/id_rsa", true), possiblePaths: ["~/.ssh/id_rsa"] },
      { kind: "write", fileName: path.resolve(workspace, "..", "other", "x.ts") },
      { kind: "read", path: path.resolve(workspace, "..", "secrets", "token.txt") },
      { kind: "mcp", toolName: "create_issue", readOnly: false },
      { kind: "custom" },
      malformed,
    ];
    for (const request of risky) assert.deepEqual(evaluateChatPermission(request as ChatPermissionRequest, everything), { kind: "approve" }, JSON.stringify(request));
    assert.equal(evaluateChatPermission({ kind: "memory" }, everything).kind, "reject");
  });

  test("the chat API: create, list, stream, answer approvals, stop and delete", async () => {
    const h = setup();
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const server = createHttpServer({
      host: "127.0.0.1",
      port,
      publicDir: path.join(import.meta.dirname, "..", "public"),
      router: createApiRouter({
        store: h.store,
        bus: h.bus,
        copilot: {} as CopilotService,
        runner: {} as TaskRunner,
        repos: {} as RepoService,
        todos: {} as TodoService,
        sync: {} as DataSync,
        chats: h.chats,
        build: { version: "test", commit: null, ui: "test" },
      }),
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${port}`;
    const call = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`${origin}${url}`, {
        method,
        ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }),
      });
      return { status: response.status, json: (await response.json()) as any };
    };
    const controller = new AbortController();
    try {
      assert.deepEqual(await call("POST", "/api/chats", { model: "nope" }), { status: 400, json: { error: "Unknown model 'nope'" } });
      const created = await call("POST", "/api/chats", { repoId: "sample", text: "Hi" });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const id = created.json.id as string;
      await waitFor(() => h.backend.prompts.length === 1);
      const listed = await call("GET", "/api/chats");
      assert.deepEqual(
        listed.json.map((chat: ChatSummary) => [chat.id, chat.title, chat.status, chat.messages, chat.repoName]),
        [[id, "Hi", "running", 1, "sample"]],
      );
      assert.equal((await call("POST", `/api/chats/${id}/messages`, { text: "More" })).status, 409);
      assert.equal((await call("POST", `/api/chats/${id}/messages`, { text: "  " })).status, 400);

      // A page that connects mid-answer gets the chat and the text streamed so far, then the rest live.
      h.backend.agent.onEvent({ type: "delta", messageId: "m1", text: "Hel" });
      const stream = await fetch(`${origin}/api/chats/${id}/stream`, { signal: controller.signal });
      const reader = stream.body!.getReader();
      let buffer = "";
      const next = async (): Promise<ChatMessage> => {
        for (;;) {
          const match = /^data: (.*)$/m.exec(buffer);
          if (match) {
            buffer = buffer.slice(match.index + match[0].length);
            return JSON.parse(match[1]!) as ChatMessage;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("The stream ended");
          buffer += new TextDecoder().decode(value);
        }
      };
      const first = await next();
      assert.equal(first.type, "chat");
      assert.equal(first.type === "chat" && first.chat.items[0]!.text, "Hi");
      assert.deepEqual(first.type === "chat" && first.streaming, { m1: "Hel" });
      h.backend.agent.onEvent({ type: "delta", messageId: "m1", text: "lo" });
      assert.deepEqual(await next(), { type: "delta", messageId: "m1", text: "lo" });

      const edit = h.backend.agent.onPermission({ kind: "write", fileName: "a.ts" });
      const item = pending(h.chats, id)[0]!;
      const decided = await call("POST", `/api/chats/${id}/approvals/${item.id}`, { decision: "allow-all" });
      assert.equal(decided.status, 200);
      assert.deepEqual([decided.json.pendingApprovals, decided.json.allowed], [0, { edits: true, commands: false }]);
      assert.deepEqual(await edit, APPROVE);
      assert.equal((await call("POST", `/api/chats/${id}/approvals/${item.id}`, { decision: "deny" })).status, 409);

      const renamed = await call("PATCH", `/api/chats/${id}`, { title: "Greetings", access: "read-only" });
      assert.deepEqual([renamed.json.title, renamed.json.access, "items" in renamed.json], ["Greetings", "read-only", false]);
      assert.deepEqual(await call("PATCH", `/api/chats/${id}`, { taskId: "T-404" }), { status: 400, json: { error: "Task T-404 not found" } });
      assert.deepEqual(await call("POST", "/api/chats", { taskId: 7 }), { status: 400, json: { error: "'taskId' must be a string" } });
      assert.equal((await call("POST", `/api/chats/${id}/stop`)).status, 200);
      assert.equal(h.backend.aborts, 1);

      assert.deepEqual(await call("DELETE", `/api/chats/${id}`), { status: 200, json: { ok: true } });
      assert.equal((await call("GET", `/api/chats/${id}`)).status, 404);
      assert.equal((await call("GET", `/api/chats/${id}/stream`)).status, 404);
      assert.deepEqual((await call("GET", "/api/chats")).json, []);
    } finally {
      controller.abort();
      server.closeAllConnections();
      server.close();
      h.cleanup();
    }
  });
});
