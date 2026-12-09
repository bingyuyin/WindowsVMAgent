import path from "node:path";
import { isInside } from "../git.ts";
import type { ChatAccess, ChatApproval } from "../types.ts";
import { errorMessage, truncate } from "../util.ts";

/** Structural subset of the SDK's PermissionRequest union used by the policy. */
export interface PermissionRequestLike {
  kind: string;
  fullCommandText?: string;
  commands?: ReadonlyArray<{ identifier: string; readOnly: boolean }>;
  commandSegments?: ReadonlyArray<{ fullCommandText: string; identifier: string }>;
  hasWriteFileRedirection?: boolean;
  fileName?: string;
  path?: string;
  resolvedPath?: string;
  readOnly?: boolean;
}

export type PolicyDecision = { kind: "approve-once" } | { kind: "reject"; feedback: string };

export interface PolicyOptions {
  readOnly: boolean;
  /** Test executor: may run build/test commands (which write build output), but must not edit files or change git state. */
  executeOnly?: boolean;
  workingDirectory: string;
  /** Agent scratch space outside the repository (the runtime's session-state folder). */
  scratchRoots?: readonly string[];
  /** Extra folders the agent may read but not write (e.g. skill folders). */
  readRoots?: readonly string[];
  /**
   * The retrospective agent: it reads files only (its folder, its scratch folder and the read roots) - no shell
   * commands, whose reach the hub cannot bound (`cd`, variables, providers) - and has no web or MCP access.
   */
  confined?: boolean;
}

const APPROVE: PolicyDecision = { kind: "approve-once" };
const reject = (feedback: string): PolicyDecision => ({ kind: "reject", feedback });
const inScratch = (target: string, options: PolicyOptions) => (options.scratchRoots ?? []).some((root) => isInside(root, target));
const inReadRoots = (target: string, options: PolicyOptions) => (options.readRoots ?? []).some((root) => isInside(root, target));

const GIT_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const REVIEWER_GIT_ALLOWED = new Set([
  "diff", "log", "show", "status", "blame", "grep", "ls-files", "ls-tree", "rev-parse", "rev-list", "cat-file",
  "shortlog", "describe", "merge-base", "name-rev", "whatchanged", "help", "version", "--version", "range-diff",
]);

export function createPermissionPolicy(options: PolicyOptions): (request: PermissionRequestLike) => PolicyDecision {
  return (request) => {
    try {
      return evaluatePermission(request, options);
    } catch (error) {
      console.warn(`[policy] Could not check a ${request.kind} request: ${errorMessage(error)}`);
      return reject(UNCHECKED);
    }
  };
}

/** A request the hub could not check is refused, never allowed. */
const UNCHECKED = "The hub could not check this request. Try a simpler command.";

export function evaluatePermission(request: PermissionRequestLike, options: PolicyOptions): PolicyDecision {
  const cwd = options.workingDirectory;
  switch (request.kind) {
    case "write": {
      const raw = request.resolvedPath ?? request.fileName;
      const target = raw ? path.resolve(cwd, raw) : null;
      if (target && inScratch(target, options)) return APPROVE;
      if (options.readOnly) {
        return reject("You are a read-only reviewer: do not create or modify files. Report problems as review comments in submit_review.");
      }
      if (options.executeOnly) {
        return reject(
          "You are the test executor: do not create or modify files. Report each failure with submit_test_results; the test fixer agent fixes them.",
        );
      }
      if (target && !isInside(cwd, target)) {
        return reject(`Writes are only allowed inside the task worktree (${cwd}).`);
      }
      return APPROVE;
    }
    case "read": {
      const raw = request.resolvedPath ?? request.path;
      const target = raw ? path.resolve(cwd, raw) : null;
      if (target && !isInside(cwd, target) && !inScratch(target, options) && !inReadRoots(target, options)) {
        return reject(`Reads are limited to the task worktree (${cwd}).`);
      }
      return APPROVE;
    }
    case "shell":
      return options.confined ? reject(CONFINED_SHELL) : evaluateShell(request, options);
    case "memory":
      return reject("Persistent memory is disabled for hub agents.");
    case "url":
      return options.confined ? reject(CONFINED_OFFLINE) : APPROVE;
    case "custom-tool":
    case "hook":
      return APPROVE;
    case "mcp":
      if (options.confined) return reject(CONFINED_OFFLINE);
      return options.readOnly && request.readOnly === false ? reject("Read-only reviewer: only read-only MCP tools are allowed.") : APPROVE;
    default:
      return options.readOnly ? reject(`Read-only reviewer: '${request.kind}' operations are not allowed.`) : APPROVE;
  }
}

const CONFINED_OFFLINE = "The retrospective works offline: use the hub's evidence and the files you can read, without web or MCP tools.";
const CONFINED_SHELL = "The retrospective runs no commands: read files with the view, grep and glob tools, and work from the evidence in your prompt.";

function evaluateShell(request: PermissionRequestLike, options: PolicyOptions): PolicyDecision {
  // Runtimes may report a whole PowerShell line as one segment, so split again ourselves.
  const segments = shellSegments(request);

  for (const segment of segments) {
    const gitCommand = parseGitCommand(segment);
    if (!gitCommand) continue;
    const problem = options.readOnly
      ? reviewerGitProblem(gitCommand)
      : options.executeOnly
        ? executorGitProblem(gitCommand)
        : authorGitProblem(gitCommand);
    if (problem) return reject(problem);
  }

  if (!options.readOnly) {
    for (const segment of segments) {
      const problem = sharedInstallProblem(segment);
      if (problem) return reject(problem);
    }
  }

  if (options.readOnly) {
    if (request.hasWriteFileRedirection) {
      return reject("Read-only reviewer: commands that write files (output redirection) are not allowed.");
    }
    const runtimeReadOnly = new Set(
      (request.commands ?? []).filter((command) => command.readOnly).map((command) => executableName(command.identifier)),
    );
    for (const segment of segments) {
      const executable = segmentExecutable(segment);
      if (!executable || executable === "git") continue;
      if (READ_ONLY_EXECUTABLES.has(executable) || runtimeReadOnly.has(executable)) continue;
      return reject(
        `Read-only reviewer: '${executable}' may have side effects. Inspect code with read-only tools (view/grep/glob, git diff/log/show) and rely on the author's reported validation.`,
      );
    }
  }
  return APPROVE;
}

/** Commands a read-only reviewer may run (PowerShell cmdlets/aliases and common POSIX tools). */
const READ_ONLY_EXECUTABLES = new Set([
  "get-content", "gc", "cat", "type", "get-childitem", "gci", "ls", "dir", "select-string", "sls", "get-item", "gi",
  "get-itemproperty", "test-path", "resolve-path", "get-location", "pwd", "measure-object", "measure", "select-object",
  "select", "sort-object", "sort", "where-object", "where", "format-table", "ft", "format-list", "fl", "out-string",
  "write-output", "echo", "write-host", "get-filehash", "compare-object", "group-object", "convertfrom-json",
  "convertto-json", "get-date", "split-path", "join-path", "set-location", "sl", "cd", "chdir", "push-location",
  "pushd", "pop-location", "popd", "head", "tail", "less", "more", "wc", "grep", "rg", "tree", "file", "stat", "diff",
  "cmp", "du", "which", "findstr", "realpath", "basename", "dirname", "uniq", "cut", "jq",
]);

function executableName(token: string): string {
  return (token.replace(/^["']|["']$/g, "").split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");
}

/** A PowerShell variable as an assignment's target: `$out`, `$env:X`, `${name}`, with optional casts (`[string]$out`). */
const ASSIGNED_VARIABLE = String.raw`(?:\[[^\]]+\])*\$(?:\{[^}]+\}|[\w:]+)`;
const ASSIGNMENT_TARGET = new RegExp(`^${ASSIGNED_VARIABLE}$`);
const GLUED_ASSIGNMENT = new RegExp(`^${ASSIGNED_VARIABLE}[+\\-*/]?=(.+)$`);

/** The words of a command, without leading PowerShell assignments of its output (`$out = git push …`, `[string]$x=git …`). */
function commandTokens(segment: string): string[] {
  let tokens = tokenize(segment);
  for (;;) {
    if (ASSIGNMENT_TARGET.test(tokens[0] ?? "") && /^[+\-*/]?=$/.test(tokens[1] ?? "")) {
      tokens = tokens.slice(2);
      continue;
    }
    const glued = GLUED_ASSIGNMENT.exec(tokens[0] ?? "");
    if (!glued) return tokens;
    tokens = [glued[1]!, ...tokens.slice(1)];
  }
}

function segmentExecutable(segment: string): string | null {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  return tokens[0] ? executableName(tokens[0]) : null;
}

export interface GitCommand {
  subcommand: string;
  args: string[];
}

export function parseGitCommand(segment: string): GitCommand | null {
  const tokens = commandTokens(segment);
  let index = 0;
  // Skip the PowerShell call operator and leading VAR=value assignments.
  while (index < tokens.length && (tokens[index] === "&" || /^\w+=/.test(tokens[index]!))) index++;
  if (!tokens[index] || !isGitIdentifier(tokens[index]!)) return null;
  index++;
  while (index < tokens.length && tokens[index]!.startsWith("-")) {
    const option = tokens[index]!;
    index += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
  }
  const subcommand = tokens[index]?.toLowerCase();
  if (!subcommand) return null;
  return { subcommand, args: tokens.slice(index + 1) };
}

function authorGitProblem({ subcommand, args }: GitCommand): string | null {
  const has = (...flags: string[]) => args.some((arg) => flags.includes(arg));
  switch (subcommand) {
    case "push":
      return "Pushing is not allowed. The hub manages the task branch; leave your changes in the working tree.";
    case "switch":
    case "worktree":
    case "rebase":
      return `'git ${subcommand}' is not allowed: stay on the task branch in this worktree.`;
    case "checkout":
      if (args.includes("--") || (args.length === 1 && args[0] === ".")) return null;
      return "Switching branches is not allowed. To restore files use 'git checkout -- <path>' or 'git restore <path>'.";
    case "reset":
      return has("--hard", "--keep", "--merge") ? "'git reset --hard' is not allowed; it would discard tracked history in the task branch." : null;
    case "branch":
      return has("-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "-f", "--force")
        ? "Creating, renaming or deleting branches is not allowed."
        : null;
    case "remote":
      return ["add", "remove", "rm", "rename", "set-url", "set-head", "set-branches"].includes(args[0] ?? "")
        ? "Changing git remotes is not allowed."
        : null;
    case "config":
      return has("--global", "--system") ? "Changing global or system git configuration is not allowed." : null;
    default:
      return null;
  }
}

function reviewerGitProblem({ subcommand, args }: GitCommand): string | null {
  if (REVIEWER_GIT_ALLOWED.has(subcommand)) return null;
  if (subcommand === "branch" || subcommand === "tag") {
    const listing = args.every((arg) => arg.startsWith("-") && !["-d", "-D", "-m", "-M", "-f", "--delete", "--force"].includes(arg));
    if (listing) return null;
  }
  if (subcommand === "remote") {
    // Options may come before the verb (`git remote -v set-url …` changes the remote).
    const verb = args.find((arg) => !arg.startsWith("-"));
    if (verb === undefined || verb === "show" || verb === "get-url") return null;
  }
  if (subcommand === "config" && args.some((arg) => arg.startsWith("--get") || arg === "-l" || arg === "--list")) return null;
  return `Read-only reviewer: 'git ${subcommand}' is not allowed. Use read-only git commands such as git diff, git log, git show, git status.`;
}

/** The executor runs tests at a pinned commit: read-only git, plus fetching submodules/LFS content tests may need. */
function executorGitProblem(command: GitCommand): string | null {
  if (command.subcommand === "submodule" || command.subcommand === "lfs") return null;
  return reviewerGitProblem(command)
    ? `Test executor: 'git ${command.subcommand}' is not allowed. Your checkout is pinned to the commit under test; use read-only git commands (git diff, git log, git show, git status).`
    : null;
}

function isGitIdentifier(token: string): boolean {
  return executableName(token) === "git";
}

const SYSTEM_PACKAGE_MANAGERS = new Set(["winget", "choco", "scoop", "apt", "apt-get", "brew", "dnf", "yum", "zypper", "pacman", "snap"]);
const NPM_INSTALL_VERBS = new Set(["install", "i", "add", "update", "up", "uninstall", "un", "remove", "rm", "link", "ln"]);
const PS_INSTALL_CMDLETS = new Set(["install-module", "install-package", "install-psresource", "install-script"]);

/** Installs that change tools or packages for the whole user or machine: other tasks on this machine would see them. */
export function sharedInstallProblem(segment: string): string | null {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  if (executableName(tokens[0] ?? "") === "sudo") tokens.shift();
  if (!tokens.length) return null;
  let executable = executableName(tokens[0]!).replace(/\.(cmd|bat|ps1)$/, "");
  let args = tokens.slice(1).map((token) => token.toLowerCase());
  if (["python", "python3", "py"].includes(executable) && args[0] === "-m" && ["pip", "pip3"].includes(args[1] ?? "")) {
    executable = "pip";
    args = args.slice(2);
  }
  const has = (...flags: string[]) => args.some((arg) => flags.includes(arg));
  const verb = args.find((arg) => !arg.startsWith("-")) ?? "";
  const shared =
    ((executable === "npm" || executable === "pnpm") && NPM_INSTALL_VERBS.has(verb) && has("-g", "--global", "--location=global")) ||
    (executable === "yarn" && args[0] === "global") ||
    (executable === "dotnet" && args[0] === "tool" && ["install", "update", "uninstall"].includes(args[1] ?? "") && has("-g", "--global")) ||
    ((executable === "pip" || executable === "pip3") && verb === "install" && has("--user")) ||
    (SYSTEM_PACKAGE_MANAGERS.has(executable) && ["install", "upgrade", "uninstall", "remove", "add"].includes(verb)) ||
    executable === "msiexec" ||
    executable === "setx" ||
    (PS_INSTALL_CMDLETS.has(executable) && args.some((arg, index) => arg === "-scope" && args[index + 1] === "allusers"));
  return shared
    ? `'${segment.trim()}' would change tools, packages or settings that other tasks on this machine share. Install dependencies inside your working directory instead (devDependencies run with npx, a .venv virtual environment, a local dotnet tool manifest); if something must be installed machine-wide, report it instead.`
    : null;
}

// ---- Live chats -----------------------------------------------------------------------------

/** A permission request with the fields a chat shows the user when it asks for approval. */
export interface ChatPermissionRequest extends PermissionRequestLike {
  intention?: string;
  diff?: string;
  url?: string;
  toolName?: string;
  toolTitle?: string;
  serverName?: string;
  args?: unknown;
  /** Shell commands: the files the runtime expects the command to read or write, as written in the command. */
  possiblePaths?: readonly string[];
  /** Shell commands: the runtime's resolution of each of `possiblePaths`, and of the folder the command runs in. */
  resolvedPaths?: Readonly<Record<string, string | undefined>>;
  resolvedWorkingDirectory?: string;
}

export interface ChatPolicyContext {
  access: ChatAccess;
  workingDirectory: string;
  /** The chat has no repository: its workspace is its own empty folder, which its agent may change freely. */
  privateWorkspace: boolean;
  /** What the user allowed for the rest of the chat. */
  allowed: { edits: boolean; commands: boolean };
  /** The runtime's session-state folder (plans and other scratch files). */
  scratchRoots?: readonly string[];
  /** Folders the agent may read without asking (the hub's skills). */
  readRoots?: readonly string[];
}

/** Approve, reject (with feedback for the model), or ask the user, showing them what the agent wants to do. */
export type ChatPermission =
  | { kind: "approve" }
  | { kind: "reject"; feedback: string }
  | { kind: "ask"; approval: Omit<ChatApproval, "status"> };

const CHAT_APPROVE: ChatPermission = { kind: "approve" };
const READ_ONLY_CHAT = "This chat is read-only";
const MAX_APPROVAL_DIFF = 20_000;

/**
 * What a live chat's agent may do. Reading the workspace and read-only commands in it need nobody's approval. In an
 * "ask" chat, the user approves each file change in the workspace and each command that can change something (or
 * allows all of them for the chat; commands that push, discard changes, install machine-wide or use files outside
 * the workspace are always asked), and each read outside the workspace. A read-only chat changes nothing. In a chat
 * that allows everything, nothing waits for the user.
 */
export function evaluateChatPermission(request: ChatPermissionRequest, context: ChatPolicyContext): ChatPermission {
  // Persistent memory stays off even then.
  if (context.access === "allow-all" && request.kind !== "memory") return CHAT_APPROVE;
  try {
    return chatPermission(request, context);
  } catch (error) {
    console.warn(`[policy] Could not check a chat's ${request.kind} request: ${errorMessage(error)}`);
    return { kind: "reject", feedback: UNCHECKED };
  }
}

function chatPermission(request: ChatPermissionRequest, context: ChatPolicyContext): ChatPermission {
  const cwd = context.workingDirectory;
  const readOnly = context.access === "read-only";
  const options: PolicyOptions = { readOnly, workingDirectory: cwd, scratchRoots: context.scratchRoots, readRoots: context.readRoots };
  const intention = request.intention?.trim() || undefined;
  const ask = (approval: Omit<ChatApproval, "status">): ChatPermission => ({ kind: "ask", approval: withoutEmpty({ ...approval, intention }) });
  switch (request.kind) {
    case "read": {
      const raw = request.resolvedPath ?? request.path;
      const target = raw ? path.resolve(cwd, raw) : null;
      if (!target || isInside(cwd, target) || inScratch(target, options) || inReadRoots(target, options)) return CHAT_APPROVE;
      return ask({ kind: "read", title: "Read outside the workspace", detail: target });
    }
    case "write": {
      const raw = request.resolvedPath ?? request.fileName;
      const target = raw ? path.resolve(cwd, raw) : null;
      if (target && inScratch(target, options)) return CHAT_APPROVE;
      if (readOnly) {
        return { kind: "reject", feedback: `${READ_ONLY_CHAT}: do not create or change files. Show the change in your answer instead; the user applies it.` };
      }
      if (target && !isInside(cwd, target)) return { kind: "reject", feedback: `Writes are limited to the chat's workspace (${cwd}).` };
      if (context.privateWorkspace || context.allowed.edits) return CHAT_APPROVE;
      const file = target ? displayPath(cwd, target) : "a file";
      return ask({ kind: "edit", title: `Edit ${file}`, detail: file, diff: request.diff ? truncate(request.diff, MAX_APPROVAL_DIFF) : undefined, allowAll: "edits" });
    }
    case "shell": {
      const readOnlyCommand = isReadOnlyCommand(request);
      if (readOnly && !readOnlyCommand) {
        return {
          kind: "reject",
          feedback: `${READ_ONLY_CHAT}: only read-only commands (viewing and searching files, read-only git) can run. Give the user the command to run instead.`,
        };
      }
      // Even a command that only reads is the user's call when it reads outside the workspace.
      const outside = outsideWorkspace(request, options);
      const warning = [
        readOnlyCommand ? undefined : chatCommandRisk(request),
        outside.length ? `It uses files outside the workspace: ${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ", …" : ""}.` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      if (!warning && (readOnlyCommand || context.allowed.commands)) return CHAT_APPROVE;
      return ask({ kind: "command", title: "Run a command", detail: request.fullCommandText, warning: warning || undefined, allowAll: warning ? undefined : "commands" });
    }
    case "url":
    case "custom-tool":
    case "hook":
      return CHAT_APPROVE;
    case "mcp": {
      if (request.readOnly) return CHAT_APPROVE;
      if (readOnly) return { kind: "reject", feedback: `${READ_ONLY_CHAT}: only read-only tools can run.` };
      const tool = request.toolTitle || request.toolName || "an MCP";
      return ask({
        kind: "tool",
        title: `Use the ${tool} tool${request.serverName ? ` (${request.serverName})` : ""}`,
        detail: request.args === undefined ? undefined : truncate(JSON.stringify(request.args, null, 2), 4000),
      });
    }
    case "memory":
      return { kind: "reject", feedback: "Persistent memory is disabled in hub chats." };
    default:
      if (readOnly) return { kind: "reject", feedback: `${READ_ONLY_CHAT}: '${request.kind}' operations are not allowed.` };
      return ask({ kind: "tool", title: `Allow a ${request.kind} operation` });
  }
}

/**
 * Whether every part of a shell command only reads. Stricter than the read-only reviewers' rule: when the runtime
 * says a command is not read-only, that wins over the hub's list of reading tools (`rg --pre <program>` runs a
 * program), and git options that write files, run programs or switch to another repository do not count as reading.
 */
export function isReadOnlyCommand(request: PermissionRequestLike): boolean {
  if (request.hasWriteFileRedirection) return false;
  // The runtime parses every command, nested ones (`$(…)`) too: one it says is not read-only decides. Git is judged
  // here, and a whole line the runtime could not parse (reported as one command) says nothing.
  const runtime = runtimeCommands(request).filter((command) => !isGitIdentifier(command.identifier));
  if (runtime.some((command) => !command.readOnly)) return false;
  const runtimeReadOnly = new Set(runtime.map((command) => executableName(command.identifier)));
  const { list: segments, read, parts, complete } = allSegments(request);
  // A line the hub could not follow, a git call it cannot see or a .NET method call cannot be judged.
  if (!complete || gitCallsHidden(request, read) || parts.some(callsMethod)) return false;
  for (const segment of segments) {
    const gitCommand = parseGitCommand(segment);
    if (gitCommand) {
      if (reviewerGitProblem(gitCommand) || gitEscapesReading(segment, gitCommand)) return false;
      continue;
    }
    const executable = segmentExecutable(segment);
    if (!executable || executable === "git") continue;
    if (!READ_ONLY_EXECUTABLES.has(executable) && !runtimeReadOnly.has(executable)) return false;
    if (readingToolEscapes(segment)) return false;
  }
  return true;
}

/** The commands the runtime parsed out of the line, without a whole line it reported as one command. */
function runtimeCommands(request: PermissionRequestLike): ReadonlyArray<{ identifier: string; readOnly: boolean }> {
  return (request.commands ?? []).filter((command) => !/\s/.test(command.identifier.trim()));
}

/** The runtime reports more git calls than the hub can see in the line. */
function gitCallsHidden(request: PermissionRequestLike, segments: readonly string[]): boolean {
  const calls = runtimeCommands(request).filter((command) => isGitIdentifier(command.identifier)).length;
  return calls > segments.filter((segment) => segmentExecutable(segment) === "git").length;
}

/** Limits on following one command line. A line past them is asked about, and does not count as read-only. */
const MAX_LINE_LENGTH = 32_768;
const MAX_SEGMENTS = 1000;
const MAX_SEGMENT_TEXT = 1_000_000;
/** The most commands taken from one runner's arguments: the command comes among its first words. */
const MAX_RUNNER_COMMANDS = 16;

interface Segments {
  /** The line's commands, and the commands run inside them, as either reading found them. */
  list: string[];
  /** The commands as the shell reading found them: what the hub counts against the runtime's commands. */
  read: string[];
  /** Every part followed, expressions too. */
  parts: string[];
  /** False when the hub could not follow the whole line: too long, nested too deeply, or quoted in a way it misread. */
  complete: boolean;
}

const followedLines = new WeakMap<PermissionRequestLike, Segments>();

/**
 * The parts of a command line and the commands run inside them: in blocks ({@link innerParts}), by shell wrappers
 * ({@link wrappedCommand}) and by programs that run their arguments ({@link runnerArguments}). Inner parts that start
 * like expressions (`$_.Length -gt 0`, a number, a string, `[int]`, a hashtable entry `Name = 'Size'`) are followed
 * but are not commands themselves. Kept per request: the chat policy asks twice.
 */
function allSegments(request: PermissionRequestLike): Segments {
  let segments = followedLines.get(request);
  if (!segments) followedLines.set(request, (segments = followSegments(request)));
  return segments;
}

function followSegments(request: PermissionRequestLike): Segments {
  const list: string[] = [];
  const read: string[] = [];
  const parts: string[] = [];
  const incomplete = { list, read, parts, complete: false };
  const sources = shellSources(request);
  if (!sources.balanced || sources.plain.some((text) => text.length > MAX_LINE_LENGTH)) return incomplete;
  const queue: Array<{ text: string; shell: Shell; nested: boolean; argument: boolean; plain: boolean }> = [];
  let size = 0;
  const add = (text: string, shell: Shell, nested: boolean, argument: boolean, plain: boolean) => {
    size += text.length;
    queue.push({ text, shell, nested, argument, plain });
    return queue.length <= MAX_SEGMENTS && size <= MAX_SEGMENT_TEXT;
  };
  const readStatements = sources.read.flatMap(statements);
  const seen = new Set(readStatements);
  for (const text of readStatements) if (!add(text, AGENT_SHELL, false, false, false)) return incomplete;
  for (const text of sources.plain.flatMap(statements)) if (!seen.has(text) && !add(text, AGENT_SHELL, false, false, true)) return incomplete;
  for (let next = 0; next < queue.length; next++) {
    const { text, shell, nested, argument, plain } = queue[next]!;
    parts.push(text);
    if (!nested || isCommandLike(text, shell)) {
      list.push(text);
      if (!plain) read.push(text);
    }
    // A wrapper's blocks are part of the command it runs, and a runner's blocks are followed once, from the runner.
    const wrapped = wrappedCommand(text);
    if (wrapped && !wrapped.balanced) return incomplete;
    for (const part of (wrapped ? [wrapped.text] : argument ? [] : innerParts(text)).flatMap(statements)) {
      if (!add(part, wrapped?.shell ?? shell, true, false, plain)) return incomplete;
    }
    for (const run of wrapped || argument ? [] : runnerArguments(text)) {
      if (!add(run, shell, true, true, plain)) return incomplete;
    }
  }
  return { list, read, parts, complete: true };
}

function isCommandLike(part: string, shell: Shell): boolean {
  // `& $tool …` and `. $script` run what they name; `& { … }` runs the block, which is followed.
  const call = /^(?:&|\.\s)\s*(\S)/.exec(part);
  if (call) return call[1] !== "{";
  // In PowerShell a string at the start of a statement is a value (`.Contains('src')`); other shells run it.
  if (shell === "powershell" && /^["']/.test(part)) return false;
  const [first, second] = commandTokens(part).filter((token) => token !== "&" && !/^\w+=/.test(token));
  return Boolean(first) && second !== "=" && (/^[A-Za-z_\\/~]/.test(first!) || (first!.startsWith(".") && /[\\/]/.test(first!)));
}

function statements(text: string): string[] {
  // A statement that starts with `#` is a comment, whichever reading found it.
  return splitCommandText(text)
    .flatMap(splitAtAmpersands)
    .filter((statement) => !statement.startsWith("#"));
}

/**
 * A part split again at single `&`s outside quotes and blocks: they end a statement in PowerShell 7 and cmd, and run
 * one in the background in sh. A leading `&` is PowerShell's call operator and stays, and `2>&1` and `&>` are
 * redirections.
 */
function splitAtAmpersands(part: string): string[] {
  const pieces: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  let content = false;
  for (let i = 0; i < part.length; i++) {
    const char = part[i]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(" || char === "{") depth++;
    else if (char === ")" || char === "}") depth = Math.max(0, depth - 1);
    else if (char === "&" && depth === 0 && content && !/[<>]/.test(part[i - 1] ?? "") && part[i + 1] !== ">") {
      pieces.push(part.slice(start, i));
      start = i + 1;
      content = false;
      continue;
    }
    if (char.trim()) content = true;
  }
  pieces.push(part.slice(start));
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}

type Shell = "powershell" | "sh" | "cmd";

/** The shell that runs the agents' commands: PowerShell on Windows, sh elsewhere. */
const AGENT_SHELL: Shell = process.platform === "win32" ? "powershell" : "sh";

interface ShellText {
  text: string;
  /** False when the text ends inside a quote, comment or here-string: the shell would not read it the way the hub did. */
  balanced: boolean;
  shell: Shell;
}

const SINGLE_QUOTES = "'\u2018\u2019\u201A\u201B";
const DOUBLE_QUOTES = "\"\u201C\u201D\u201E";
const isSingleQuote = (char: string | undefined) => Boolean(char) && SINGLE_QUOTES.includes(char!);
const isDoubleQuote = (char: string | undefined) => Boolean(char) && DOUBLE_QUOTES.includes(char!);
const HERE_STRING_HEADER = /[ \t]*\r?\n/y;

/** Where a here-string's body starts when `@'`/`@"` at `at - 2` opens one (the rest of its line is blank); -1 otherwise. */
function hereStringBody(text: string, at: number): number {
  HERE_STRING_HEADER.lastIndex = at;
  return HERE_STRING_HEADER.test(text) ? HERE_STRING_HEADER.lastIndex : -1;
}

/** Text without quotes: what the hub could not read counts as code, so no quote can hide a command in it. */
function withoutQuotes(text: string): string {
  return text.replace(/['"\u2018-\u201E]/g, "");
}

/** An escaped character as plain text: dropped when it would read as a quote, comment sign, `$` or escape. */
function plainCharacter(char: string): string {
  return !char || "#$`\\^".includes(char) || isSingleQuote(char) || isDoubleQuote(char) ? "" : char;
}

/**
 * Text made easier to split, read the way the shell that runs it reads it. PowerShell is read by
 * {@link PowerShellReader}. For sh, comments (`#` starting a word, to the end of the line) are dropped, escaped
 * characters taken as plain text and escaped line breaks joined, and `` `…` `` written as `$(…)`. For cmd, `^` escapes
 * and single quotes (plain characters there) are dropped. Text with an open quote loses its quotes, so they cannot
 * hide a command, and is not balanced.
 */
function readShellText(text: string, shell: Shell): ShellText {
  if (shell === "powershell") {
    const reader = new PowerShellReader(text);
    return { text: reader.read(), balanced: reader.balanced, shell };
  }
  const escape = shell === "sh" ? "\\" : "^";
  let out = "";
  let quote: string | null = null;
  let substitution = false;
  let wordStart = true;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const next = text[i + 1] ?? "";
    if (quote === "'") {
      out += char;
      if (char === "'") quote = null;
      continue;
    }
    if (char === escape && (quote === null || shell === "sh")) {
      const lineBreak = next === "\n" ? 1 : next === "\r" && text[i + 2] === "\n" ? 2 : 0;
      out += lineBreak ? " " : plainCharacter(next);
      i += lineBreak || 1;
      wordStart = lineBreak > 0;
      continue;
    }
    if (shell === "sh" && char === "`") {
      out += substitution ? ")" : "$(";
      substitution = !substitution;
      wordStart = substitution;
      continue;
    }
    if (quote === '"') {
      out += char;
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" && shell === "cmd") continue;
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      wordStart = false;
      continue;
    }
    if (char === "#" && shell === "sh" && wordStart) {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
      continue;
    }
    out += char;
    wordStart = /[\s;|&()]/.test(char);
  }
  const balanced = quote === null && !substitution;
  return { text: balanced ? out : withoutQuotes(out), balanced, shell };
}

/**
 * Reads a PowerShell command line the way PowerShell does, into text the hub's plain splitting reads correctly:
 * - comments (`#` starting a token, `<# … #>`) are dropped;
 * - escapes are made plain (an escaped quote, `#`, `$` or backtick is dropped) and escaped line breaks joined;
 * - a string keeps its literal text, without quotes inside, followed by the subexpressions (`$(…)`) it runs; so does a
 *   here-string (`@'…'@` runs none), and a `${…}` name becomes `$v`;
 * - curly quotes count as quotes, and the text after `--%` (passed to the program as it is) loses its quotes.
 *
 * What it cannot read to the end (an open quote, comment, here-string or subexpression) stays, without quotes, and
 * the text is not balanced.
 */
class PowerShellReader {
  balanced = true;
  private i = 0;
  private nesting = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  read(): string {
    return this.code(false);
  }

  /** Code up to the end of the text or, in a subexpression, up to the `)` that closes it (left unread). */
  private code(subexpression: boolean): string {
    // Strings in subexpressions in strings: deeper than anyone writes, so the rest is not read.
    if (this.nesting === 64) return this.unread(this.text.slice(this.i));
    this.nesting++;
    try {
      return this.codeUntilEnd(subexpression);
    } finally {
      this.nesting--;
    }
  }

  private codeUntilEnd(subexpression: boolean): string {
    const text = this.text;
    let out = "";
    let tokenStart = true;
    let depth = 0;
    while (this.i < text.length) {
      const char = text[this.i]!;
      const next = text[this.i + 1] ?? "";
      if (char === "`") {
        const lineBreak = next === "\n" ? 1 : next === "\r" && text[this.i + 2] === "\n" ? 2 : 0;
        out += lineBreak ? " " : plainCharacter(next);
        this.i += 1 + (lineBreak || 1);
        tokenStart = lineBreak > 0;
        continue;
      }
      if (tokenStart && char === "#") {
        const end = text.indexOf("\n", this.i);
        this.i = end < 0 ? text.length : end;
        continue;
      }
      if (tokenStart && char === "<" && next === "#") {
        out += this.blockComment();
        continue;
      }
      if (tokenStart && text.startsWith("--%", this.i) && !text[this.i + 3]?.trim()) {
        out += this.stopParsing();
        continue;
      }
      if (isSingleQuote(char)) out += this.singleQuoted();
      else if (isDoubleQuote(char)) out += this.expandable("string");
      else if (char === "$" && next === "{") out += this.bracedVariable();
      else if (tokenStart && char === "@" && (isSingleQuote(next) || isDoubleQuote(next)) && hereStringBody(text, this.i + 2) >= 0) {
        out += this.hereString();
      } else {
        if (subexpression && char === ")") {
          if (depth === 0) return out;
          depth--;
        } else if (subexpression && char === "(") depth++;
        out += char;
        // A token starts after whitespace and separators, and after an operator or a cast (`$m=@'…'@`, `[string]@'…'@`).
        tokenStart = /[\s;|&(){},=+\-*/%!\]]/.test(char);
        this.i++;
        continue;
      }
      tokenStart = false;
    }
    if (subexpression) this.balanced = false;
    return out;
  }

  /** A '…' string: its text, without quotes inside ('' is a quote in it). */
  private singleQuoted(): string {
    const text = this.text;
    let literal = "";
    for (this.i++; this.i < text.length; this.i++) {
      const char = text[this.i]!;
      if (!isSingleQuote(char)) literal += char;
      else if (isSingleQuote(text[this.i + 1])) this.i++;
      else {
        this.i++;
        return `'${withoutQuotes(literal)}'`;
      }
    }
    return this.unread(literal);
  }

  /**
   * A "…" string (`""` is a quote in it) or the body of a @"…"@ here-string, from after its opening: its literal text
   * in quotes, then each subexpression it runs, as `$(…)`.
   */
  private expandable(kind: "string" | "here"): string {
    const text = this.text;
    let literal = "";
    const subexpressions: string[] = [];
    if (kind === "string") this.i++;
    while (this.i < text.length) {
      const char = text[this.i]!;
      const next = text[this.i + 1] ?? "";
      const end = kind === "string" ? isDoubleQuote(char) && !isDoubleQuote(next) : char === "\n" && isDoubleQuote(next) && text[this.i + 2] === "@";
      if (end) {
        this.i += kind === "string" ? 1 : 3;
        // A trailing backslash would escape the closing quote for the hub's tokenizer.
        return `"${withoutQuotes(literal).replace(/\\+$/, "")}"${subexpressions.map((code) => ` $(${code})`).join("")}`;
      }
      if (kind === "string" && isDoubleQuote(char)) {
        this.i += 2;
      } else if (char === "`") {
        literal += plainCharacter(next);
        this.i += 2;
      } else if (char === "$" && next === "(") {
        this.i += 2;
        subexpressions.push(this.code(true));
        this.i++;
      } else if (char === "$" && next === "{") {
        literal += this.bracedVariable();
      } else {
        literal += char;
        this.i++;
      }
    }
    return this.unread(`${literal}${subexpressions.map((code) => ` $(${code})`).join("")}`);
  }

  /** A here-string: `@'…'@` is literal, `@"…"@` expandable. It ends with `'@` or `"@` at the very start of a line. */
  private hereString(): string {
    const text = this.text;
    const body = hereStringBody(text, this.i + 2);
    if (isDoubleQuote(text[this.i + 1])) {
      // From the header's line break, so an empty here-string ends at once.
      this.i = body - 1;
      return this.expandable("here");
    }
    for (let line = body - 1; line >= 0; line = text.indexOf("\n", line + 1)) {
      if (isSingleQuote(text[line + 1]) && text[line + 2] === "@") {
        this.i = line + 3;
        return "''";
      }
    }
    return this.unread(text.slice(body));
  }

  /** `${name}`: a variable, whatever its name holds. */
  private bracedVariable(): string {
    const text = this.text;
    for (let j = this.i + 2; j < text.length; j++) {
      if (text[j] === "`") j++;
      else if (text[j] === "}") {
        this.i = j + 1;
        return "$v";
      }
    }
    return this.unread(text.slice(this.i));
  }

  private blockComment(): string {
    const end = this.text.indexOf("#>", this.i + 2);
    if (end < 0) return this.unread(this.text.slice(this.i));
    this.i = end + 2;
    return " ";
  }

  /** `--%`: the rest of the line, up to a `|`, goes to the program as it is. */
  private stopParsing(): string {
    const text = this.text;
    let end = this.i + 3;
    while (end < text.length && text[end] !== "|" && text[end] !== "\n") end++;
    const rest = withoutQuotes(text.slice(this.i + 3, end));
    this.i = end;
    return `--%${rest}`;
  }

  /** Text the reader could not read to its end: it counts as code, without quotes. */
  private unread(content: string): string {
    this.balanced = false;
    this.i = this.text.length;
    return withoutQuotes(content);
  }
}

/** `$env:ComSpec`, the path of cmd.exe. */
const COMSPEC = /^\$(env:comspec|\{env:comspec\})$/i;

/**
 * The command a shell wrapper runs, read the way that shell reads it: `cmd /c …` (also `& $env:ComSpec /c …`),
 * `powershell -Command …`, `bash -c …`, `Invoke-Expression …`, `git submodule foreach …`, `git bisect run …`.
 */
function wrappedCommand(segment: string): ShellText | null {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  const after = (flag: RegExp, shell: Shell) => {
    const index = tokens.findIndex((token, i) => i > 0 && flag.test(token));
    return index < 0 ? null : readShellText(tokens.slice(index + 1).join(" "), shell);
  };
  switch (COMSPEC.test(tokens[0] ?? "") ? "cmd" : executableName(tokens[0] ?? "")) {
    case "cmd":
      return after(/^\/[ck]$/i, "cmd");
    case "powershell":
    case "pwsh":
      return after(/^[-/]c(o(m(m(a(n(d)?)?)?)?)?)?$/i, "powershell");
    case "bash":
    case "sh":
    case "zsh":
      return after(/^-[a-z]*c$/, "sh");
    case "invoke-expression":
    case "iex":
      return readShellText(tokens.slice(1).filter((token) => !/^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(token)).join(" "), "powershell");
    case "git": {
      const git = parseGitCommand(segment);
      const at = git?.subcommand === "submodule" ? git.args.indexOf("foreach") : git?.subcommand === "bisect" && git.args[0] === "run" ? 0 : -1;
      if (!git || at < 0) return null;
      const command = git.args.slice(at + 1);
      while (/^(--recursive|-q|--quiet)$/.test(command[0] ?? "")) command.shift();
      return readShellText(command.join(" "), "sh");
    }
    default:
      return null;
  }
}

/** Programs that run a command given in their arguments: `xargs rm -rf`, `npx rimraf`, `Start-Process cmd …`. */
const RUNNERS = new Set([
  "xargs", "sudo", "doas", "env", "nohup", "nice", "time", "exec", "command", "call", "start", "start-process", "saps",
  "wsl", "npx", "pnpx", "bunx", "powershell", "pwsh",
]);

/**
 * The commands a runner may run: its arguments from each of its first words on (options with values cannot be told
 * apart from the command). `npm exec`, `pnpm dlx` and the like are runners too, `powershell` without `-Command` runs its
 * arguments, and `find` runs what follows `-exec`.
 */
function runnerArguments(segment: string): string[] {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  const executable = executableName(tokens[0] ?? "");
  // The words from `from` on, as a command line; a first word with spaces is a path, so it stays one word.
  const commandFrom = (from: number) => [/\s/.test(tokens[from]!) ? `"${tokens[from]}"` : tokens[from]!, ...tokens.slice(from + 1)].join(" ");
  const runs: string[] = [];
  if (executable === "find") {
    tokens.forEach((token, i) => {
      if (/^-(exec|execdir|ok|okdir)$/.test(token) && i + 1 < tokens.length && runs.length < MAX_RUNNER_COMMANDS) runs.push(commandFrom(i + 1));
    });
    return runs;
  }
  const verb = tokens[1]?.toLowerCase() ?? "";
  const from = RUNNERS.has(executable) ? 1 : ["npm", "pnpm", "yarn", "bun"].includes(executable) && ["exec", "x", "dlx"].includes(verb) ? 2 : -1;
  if (from < 0) return [];
  for (let i = from; i < tokens.length && runs.length < MAX_RUNNER_COMMANDS; i++) {
    if (!tokens[i]!.startsWith("-")) runs.push(commandFrom(i));
  }
  return runs;
}

/** .NET methods that only compute a value; a read-only command may call them (`ForEach` and `Where` only with a block). */
const READ_ONLY_METHODS = new Set([
  "tostring", "trim", "trimstart", "trimend", "split", "replace", "startswith", "endswith", "contains", "substring",
  "tolower", "toupper", "tolowerinvariant", "toupperinvariant", "indexof", "lastindexof", "padleft", "padright", "join",
  "format", "equals", "compareto", "gettype", "combine", "getfilename", "getfilenamewithoutextension", "getextension",
  "getdirectoryname", "getfullpath", "getrelativepath", "ismatch", "match", "matches", "escape", "parse", "tryparse",
  "round", "floor", "ceiling", "abs", "max", "min", "exists", "isnullorempty", "isnullorwhitespace", "adddays",
  "addhours", "addminutes", "addseconds", "addmilliseconds", "addmonths", "addyears", "addticks", "subtract",
  "getenvironmentvariable", "getfolderpath",
]);

/**
 * Whether a part calls a .NET method outside quotes that may change something: `(Get-Item x).Delete()`,
 * `[IO.File]::WriteAllText(…)`, a method named by a string or variable (`.'Delete'()`), or `ForEach`/`Where` given a
 * method name instead of a block (`.ForEach('Delete', $true)`).
 */
function callsMethod(part: string): boolean {
  const code = codeOutsideQuotes(part);
  for (const match of code.matchAll(/(?:::|(?<=\S)\.)([A-Za-z_]\w*|''|""|\$\w+|\([^()]{0,200}\))\(/g)) {
    const name = match[1]!.toLowerCase();
    const after = match.index! + match[0].length;
    const block = /^\s*\{/.test(code.slice(after, after + 64));
    if (name === "foreach" || name === "where" ? !block : !READ_ONLY_METHODS.has(name)) return true;
  }
  return false;
}

/** .NET's recursive delete: `[IO.Directory]::Delete(path, $true)`, `(Get-Item x).Delete($true)`, `.ForEach('Delete', $true)`. */
function deletesFoldersWithDotNet(part: string): boolean {
  for (const match of part.matchAll(/(?:::|\.)\s*(?:['"]?Delete['"]?\s*\(([^)]{0,200})\)|ForEach\(\s*['"]Delete['"]\s*,([^)]{0,200})\))/gi)) {
    if (/\$true\s*$/i.test(match[1] ?? match[2] ?? "")) return true;
  }
  return false;
}

/** The text with what is inside quotes left out (the quotes stay). */
function codeOutsideQuotes(part: string): string {
  let code = "";
  let quote: string | null = null;
  for (const char of part) {
    if (quote) {
      if (char !== quote) continue;
      quote = null;
    } else if (char === '"' || char === "'") quote = char;
    code += char;
  }
  return code;
}

/**
 * The parts inside a command line's blocks: `(…)`, `$(…)` and `{…}` outside quotes, and `$(…)` inside double-quoted
 * strings (only single-quoted text is literal). Blocks inside these parts are found by following the parts.
 */
function innerParts(segment: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "`") i++;
      if (char !== "$" || segment[i + 1] !== "(") continue;
      i++;
    } else if (char === '"' || char === "'") {
      quote = char;
      continue;
    } else if (char !== "(" && char !== "{") continue;
    // segment[i] opens the block: find where it closes, skipping quoted text.
    let depth = 0;
    let end = i;
    for (; end < segment.length; end++) {
      const c = segment[end]!;
      if (c === '"' || c === "'") {
        const close = segment.indexOf(c, end + 1);
        end = close < 0 ? segment.length : close;
      } else if (c === "(" || c === "{") depth++;
      else if ((c === ")" || c === "}") && --depth === 0) break;
    }
    parts.push(segment.slice(i + 1, end));
    i = end;
  }
  return parts;
}

/** Reading tools whose options write files or run programs: `rg --pre`, `sort -o`, `tree -o`, `uniq <in> <out>`. */
function readingToolEscapes(segment: string): boolean {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  const args = tokens.slice(1);
  switch (executableName(tokens[0] ?? "")) {
    case "rg":
      return args.some((arg) => /^--pre(=|$)/.test(arg));
    case "sort":
      return args.some((arg) => /^(-o|--output)/.test(arg));
    case "tree":
      return args.includes("-o");
    case "uniq":
      return args.filter((arg) => !arg.startsWith("-")).length > 1;
    default:
      return false;
  }
}

/**
 * Options that make a reading git command write a file (`--output`), run a program (`grep -O`/`--open-files-in-pager`,
 * also abbreviated or bundled; `-c core.pager=…`) or work on another repository (`-C`, `--git-dir`).
 */
function gitEscapesReading(segment: string, { subcommand, args }: GitCommand): boolean {
  const tokens = commandTokens(segment);
  const gitIndex = tokens.findIndex(isGitIdentifier);
  const globals = tokens.slice(gitIndex + 1, tokens.length - args.length - 1);
  if (globals.some((option) => /^(-c|-C|--config-env|--exec-path|--git-dir|--work-tree|--namespace)(=|$)/.test(option))) return true;
  if (args.some((arg) => /^--ou(t(p(u(t)?)?)?)?(=|$)/.test(arg))) return true;
  return subcommand === "grep" && args.some((arg) => /^--op/.test(arg) || /^-[^-]*O/.test(arg));
}

/** Why a command needs the user's approval even when they allowed all commands in the chat; undefined when it does not. */
export function chatCommandRisk(request: PermissionRequestLike): string | undefined {
  const reasons = new Set<string>();
  const { list: segments, read, parts, complete } = allSegments(request);
  if (!complete) reasons.add("It is too long or complex for the hub to check.");
  for (const segment of segments) {
    const gitCommand = parseGitCommand(segment);
    const reason = gitCommand
      ? gitRisk(gitCommand)
      : sharedInstallProblem(segment)
        ? "It installs or changes tools, packages or settings for the whole machine."
        : deletesFolders(segment)
          ? "It deletes folders recursively."
          : runsEncodedCommand(segment)
            ? "It runs an encoded PowerShell command the hub cannot check."
            : null;
    if (reason) reasons.add(reason);
  }
  if (parts.some(deletesFoldersWithDotNet)) reasons.add("It deletes folders recursively.");
  // Commands the runtime found that the hub cannot see in the line cannot be judged here.
  const visible = read.map(segmentExecutable);
  const hidden = runtimeCommands(request).filter((command) => !command.readOnly && !isGitIdentifier(command.identifier) && !visible.includes(executableName(command.identifier)));
  const names = [...new Set(hidden.map((command) => truncate(command.identifier, 60)))];
  if (gitCallsHidden(request, read)) names.unshift("git");
  if (names.length) reasons.add(`It runs ${names.join(", ")} inside another command.`);
  return reasons.size ? [...reasons].join(" ") : undefined;
}

function gitRisk({ subcommand, args }: GitCommand): string | null {
  const has = (...flags: string[]) => args.some((arg) => flags.includes(arg));
  switch (subcommand) {
    case "push":
      return "It pushes to a remote repository.";
    case "reset":
      return has("--hard", "--keep", "--merge") ? "It discards uncommitted changes." : null;
    case "clean":
      return has("-n", "--dry-run") ? null : "It deletes untracked files.";
    case "checkout":
    case "switch":
    case "restore":
      return "It switches branches or overwrites files with another version.";
    case "rebase":
    case "filter-branch":
    case "filter-repo":
      return "It rewrites the branch's history.";
    case "commit":
      return has("--amend") ? "It rewrites the last commit." : null;
    case "stash":
      return ["drop", "clear"].includes(args[0] ?? "") ? "It deletes stashed changes." : null;
    case "branch":
    case "tag":
      return has("-d", "-D", "--delete", "-m", "-M", "--move", "-f", "--force") ? `It deletes, renames or overwrites ${subcommand === "tag" ? "tags" : "branches"}.` : null;
    case "remote": {
      const verb = args.find((arg) => !arg.startsWith("-")) ?? "";
      return ["add", "remove", "rm", "rename", "set-url", "set-head", "set-branches", "prune"].includes(verb) ? "It changes the repository's remotes." : null;
    }
    case "config":
      return has("--global", "--system") ? "It changes global git configuration." : null;
    case "worktree":
      return ["add", "remove", "move", "prune"].includes(args[0] ?? "") ? "It adds or removes worktrees." : null;
    default:
      return null;
  }
}

const DELETE_EXECUTABLES = new Set(["rm", "remove-item", "ri", "del", "erase", "rmdir", "rd"]);

function deletesFolders(segment: string): boolean {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  const executable = executableName(tokens[0] ?? "").replace(/\.cmd$/, "");
  const args = tokens.slice(1);
  if (executable === "rimraf" || (executable === "find" && args.includes("-delete"))) return true;
  if (!DELETE_EXECUTABLES.has(executable)) return false;
  // rm -r / -rf, Remove-Item -Recurse (or a prefix of it), rmdir /s and del /s.
  return args.some((arg) => /^\/s$/i.test(arg) || arg === "--recursive" || (/^-[rfvid]+$/i.test(arg) && /r/i.test(arg)) || /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(arg));
}

/** `powershell -EncodedCommand <base64>` (or `-e`, `-ec`, `-enc`): the hub cannot read the command. */
function runsEncodedCommand(segment: string): boolean {
  const tokens = commandTokens(segment).filter((token) => token !== "&" && !/^\w+=/.test(token));
  return ["powershell", "pwsh"].includes(executableName(tokens[0] ?? "")) && tokens.slice(1).some((arg) => /^[-/]e(c|n\w*)?$/i.test(arg));
}

/** The command's text as the runtime reports it (its parts when it split the line), and read the way the shell reads it. */
function shellSources(request: PermissionRequestLike): { plain: string[]; read: string[]; balanced: boolean } {
  const plain = request.commandSegments?.length ? request.commandSegments.map((segment) => segment.fullCommandText) : [request.fullCommandText ?? ""];
  const read = plain.map((text) => readShellText(text, AGENT_SHELL));
  return { plain, read: read.map((source) => source.text), balanced: read.every((source) => source.balanced) };
}

/**
 * The command's statements, as the shell reads them and as plain text split at separators: a command counts when
 * either finds it, so a line the hub misreads cannot hide one.
 */
function shellSegments(request: PermissionRequestLike): string[] {
  const { plain, read } = shellSources(request);
  return [...new Set([...read.flatMap(statements), ...plain.flatMap(statements)])];
}

/**
 * The places a command uses outside the workspace (and outside the folders the agent may use): the folder it runs in
 * and the paths it names, as the runtime resolved them. A path the shell expands (`~`, variables) that the runtime did
 * not resolve cannot be placed, so it counts as outside.
 */
function outsideWorkspace(request: ChatPermissionRequest, options: PolicyOptions): string[] {
  const cwd = options.workingDirectory;
  const usable = (target: string) => isInside(cwd, target) || inScratch(target, options) || inReadRoots(target, options);
  const outside: string[] = [];
  const base = request.resolvedWorkingDirectory ? path.resolve(cwd, request.resolvedWorkingDirectory) : cwd;
  if (!usable(base)) outside.push(base);
  for (const raw of request.possiblePaths ?? []) {
    if (!raw.trim()) continue;
    const resolved = request.resolvedPaths?.[raw];
    if (!resolved && /^~|\$|%[^%\s]+%/.test(raw)) {
      outside.push(raw);
      continue;
    }
    const target = path.resolve(base, resolved ?? raw);
    if (!usable(target)) outside.push(target);
  }
  return [...new Set(outside)];
}

/** A path relative to the workspace (with forward slashes) when it is inside it. */
function displayPath(cwd: string, target: string): string {
  const relative = path.relative(cwd, target);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.replaceAll("\\", "/") : target;
}

function withoutEmpty<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined && field !== "")) as T;
}

/** Splits a command line on ; | && || and newlines that are outside quotes. */
export function splitCommandText(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";" || char === "\n" || char === "|" || (char === "&" && text[i + 1] === "&")) {
      if ((char === "|" || char === "&") && text[i + 1] === char) i++;
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const match of text.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  return tokens;
}
