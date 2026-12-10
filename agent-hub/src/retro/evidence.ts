import { isAutoLoadedInstruction } from "../context.ts";
import {
  isReviewerRole,
  ROLE_LABELS,
  type AgentRole,
  type CodingStandards,
  type ContextSkill,
  type InstructionScope,
  type RepoContext,
  type RetroMetrics,
  type Severity,
  type Stage,
  type Task,
  type TaskEvent,
} from "../types.ts";
import { normalizeRepoPath } from "../standards.ts";
import { truncate } from "../util.ts";

/**
 * Retrospectives (design T-041), the deterministic half: the hub - not a model - reads a task's record and timeline,
 * computes what happened (rounds, verdicts, tool calls, recoveries, skill loads...) and keeps short excerpts after
 * redacting what looks like a secret, an identifier or personal data. The retro agent sees this bundle and nothing
 * of the raw logs; an excerpt the sanitizer cannot make safe is withheld and reported as a gap.
 */

// ---- Sanitizer -----------------------------------------------------------------------------------------------------

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----/;

const counts = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
/** A run of letters and digits that reads like a generated key: both cases and several digits (not an identifier). */
const looksGenerated = (text: string) => /[A-Z]/.test(text) && /[a-z]/.test(text) && counts(text, /\d/g) >= 3;

/** Words of a key that make its value a secret ("GH_TOKEN", "x-sig", "DB_PWD")... */
const SECRET_KEY_WORDS = new Set(["pwd", "token", "sig", "signature", "pat", "sas"]);
/** ...or what its words say run together ("DB_PASSWORD", "clientSecret", "AccountKey", "x-api-key", "accesstoken"). */
const SECRET_KEY_JOINED =
  /password|passwd|passphrase|secret|apikey|accesskey|accountkey|privatekey|subscriptionkey|masterkey|sharedkey|connectionstring|credential|(?:access|refresh|auth|id|sas|bearer|api|github|gh|npm)token/;

/** A key (of `key=value`, `key: value`, `"key": "value"`) whose value is a secret. */
export function isSecretKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word) => SECRET_KEY_WORDS.has(word)) || SECRET_KEY_JOINED.test(words.join(""));
}

/**
 * `key=value`, `key: value` and `"key": "value"`, also as JSON written inside a string: with escaped quotes
 * (`{\"key\":\"value\"}`, in a command or a string literal) or doubled ones (`""key"":""value""`, PowerShell).
 */
const PAIR =
  /([A-Za-z_][\w-]{0,63})((?:\\{0,3}["']){0,2}[ \t]*[:=][ \t]*)(\\{1,3}"[^"\n]{0,1024}"|""[^"\n]{0,1024}""|"[^"\n]{0,1024}"|'[^'\n]{0,1024}'|[^\s;,&"'`<>]{0,1024}[^\s;,&"'`<>.)\]}])/g;

/** Replaces the values of secret keys. A pair that is not a secret is looked at again after its separator: `$env:DB_PASSWORD=x`. */
function redactPairs(text: string): { text: string; count: number } {
  let out = "";
  let last = 0;
  let count = 0;
  PAIR.lastIndex = 0;
  for (let match = PAIR.exec(text); match; match = PAIR.exec(text)) {
    const [whole, key, separator] = match as unknown as [string, string, string];
    if (!isSecretKey(key)) {
      PAIR.lastIndex = match.index + key.length + separator.length;
      continue;
    }
    out += `${text.slice(last, match.index)}${key}${separator}[redacted]`;
    last = match.index + whole.length;
    count++;
  }
  return { text: out + text.slice(last), count };
}

/** A replacement, or a function of the match, its groups and the text right before it (null: keep the match). */
type Replacement = string | ((match: string, groups: string[], before: string) => string | null);

/** Rules before the key/value pairs: whole tokens and URLs, whose parts would otherwise read as pairs. */
const TOKEN_RULES: ReadonlyArray<readonly [RegExp, Replacement]> = [
  [/(https?:\/\/[^\s?#"'<>]{1,2048})\?[^\s"'<>)\]]{0,4096}/gi, "$1?[query removed]"],
  [/\b(https?:\/\/)[^\s/@:"'<>]{1,256}:[^\s/@"'<>]{1,256}@/gi, "$1[redacted]@"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [redacted]"],
  [/\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/g, (match) => (/[0-9+/=]/.test(match.slice(6)) ? "Basic [redacted]" : null)],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[redacted token]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[\w-]{30,})/g, "[redacted token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted key]"],
  // Command-line options: --password hunter2, -ClientSecret 'x'.
  [/(--?[\w-]{0,40}(?:password|passwd|secret|token|api-?key|access-?key|account-?key|private-?key|credential)[\w-]{0,40}[ \t]+)("[^"\n]{0,512}"|'[^'\n]{0,512}'|[^\s"'`-][^\s"'`]{0,511})/gi, "$1[redacted]"],
];

/** Rules after the pairs: identifiers and personal data, then whatever still looks like a generated key. */
const IDENTITY_RULES: ReadonlyArray<readonly [RegExp, Replacement]> = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g, "[email]"],
  // IPv4 addresses; not loopback, not versions (Version=1.0.0.0, v1.2.3.4) and not parts of longer dotted numbers.
  [
    /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\.?\d)(?!\w)/g,
    (match, octets, before) =>
      octets.some((octet) => Number(octet) > 255) || octets[0] === "127" || match === "0.0.0.0" || /(?:version|ver)\s*[:=]?\s*$|\bv$/i.test(before) ? null : "[ip]",
  ],
  // Base64 with its own symbols (+, padding) and long generated keys; file paths, test names and commit hashes stay.
  [/(?<![\w+/.-])[A-Za-z0-9+/]{40,}={0,2}(?![\w+/=.-])/g, (match) => (/[+]|=$/.test(match) && looksGenerated(match) ? "[redacted]" : null)],
  [/(?<![\w+/.-])[A-Za-z0-9]{32,}(?![\w+/=.-])/g, (match) => (looksGenerated(match) ? "[redacted]" : null)],
  // User names in home folders, only at the start of a path: C:\Users\<name>, /home/<name>, /c/Users/<name>.
  [/\b([A-Za-z]:[\\/]+(?:Users|home)[\\/]+)[^\\/\s"'`]+/gi, "$1[user]"],
  [/(?<![\w.~-])((?:\/mnt)?(?:\/[A-Za-z])?\/(?:home|Users)\/)[^/\s"'`]+/g, "$1[user]"],
];

function applyRules(text: string, rules: ReadonlyArray<readonly [RegExp, Replacement]>): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [pattern, replacement] of rules) {
    out = out.replace(pattern, (match: string, ...rest: unknown[]) => {
      const at = rest.findIndex((value) => typeof value === "number");
      const groups = rest.slice(0, at) as string[];
      const offset = rest[at] as number;
      const whole = rest[at + 1] as string;
      const replaced =
        typeof replacement === "function"
          ? replacement(match, groups, whole.slice(Math.max(0, offset - 24), offset))
          : replacement.replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? "");
      if (replaced === null) return match;
      count++;
      return replaced;
    });
  }
  return { text: out, count };
}

export interface Sanitized {
  text: string;
  redactions: number;
}

/**
 * The text with secrets, identifiers and personal data replaced, without control characters and cut to `max`
 * characters; null when it holds a private key (such an excerpt is withheld, not redacted). Only the start of a long
 * text is read, which bounds the work.
 */
export function sanitize(text: string, max: number): Sanitized | null {
  const input = text.length > max * 4 + 1000 ? text.slice(0, max * 4 + 1000) : text;
  if (PRIVATE_KEY.test(input)) return null;
  // eslint-disable-next-line no-control-regex
  const tokens = applyRules(input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""), TOKEN_RULES);
  const pairs = redactPairs(tokens.text);
  const identities = applyRules(pairs.text, IDENTITY_RULES);
  return { text: truncate(identities.text.replace(/\n{3,}/g, "\n\n").trim(), max), redactions: tokens.count + pairs.count + identities.count };
}

/** Collects sanitized excerpts, counting redactions and recording what had to be withheld. */
class Excerpts {
  redactions = 0;
  readonly gaps: string[] = [];

  take(value: string | undefined | null, max: number, source: string): string | undefined {
    if (!value?.trim()) return undefined;
    const result = sanitize(value, max);
    if (!result) {
      this.gap(`${source}: withheld (it held a private key)`);
      return undefined;
    }
    this.redactions += result.redactions;
    return result.text;
  }

  gap(text: string): void {
    if (this.gaps.length < MAX_GAPS && !this.gaps.includes(text)) this.gaps.push(text);
  }
}

// ---- Extraction ----------------------------------------------------------------------------------------------------

const MAX_GAPS = 30;
const MAX_STAGE_COMMENTS = 30;
const MAX_REVIEW_COMMENTS = 20;
const MAX_NOTABLE = 40;
const MAX_FAILED_TOOLS = 20;
const MAX_QUESTIONS = 10;
const MAX_REPEATS = 8;
/** Other tasks of the repository the evidence shows (those with review comments or change requests), and how much of each. */
const MAX_HISTORY_TASKS = 8;
const MAX_HISTORY_COMMENTS = 5;
const MAX_HISTORY_REQUESTS = 2;
const SHELL_TOOLS = new Set(["powershell", "bash", "shell", "pwsh", "cmd", "sh"]);
const READ_TOOLS = new Set(["view", "read_file"]);
const EDIT_TOOLS = new Set(["edit", "create", "str_replace_editor", "write_file", "apply_patch"]);
/** Roles that write or review code: whether they loaded the repository's coding standards is evidence. */
const STANDARDS_ROLES: ReadonlySet<AgentRole> = new Set(["coder", "resolver", "fixer", "code-reviewer", "lead-reviewer", "peer-reviewer"]);
/** Folders of instruction files the Copilot runtime loads by itself. */
const INSTRUCTION_FOLDER = /^(\.github\/instructions|\.claude\/rules)(\/|$)/i;
const SEVERITY_ORDER: readonly Severity[] = ["blocker", "major", "minor", "nit"];
const bySeverity = <T extends { severity: Severity }>(a: T, b: T) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);

/** What the hub tells the retro agent about the run, and what it shows the user. */
export interface RetroEvidence {
  metrics: RetroMetrics;
  /** The sanitized bundle (serialized into the retro agent's prompt). */
  bundle: Record<string, unknown>;
  gaps: string[];
  /** The other tasks of the repository the bundle shows (`repositoryHistory`). */
  history: string[];
}

export interface EvidenceOptions {
  /** Where the repository keeps its coding standards: the evidence says which of them the agents loaded. */
  standards?: CodingStandards;
  /** Which agents each path-specific instruction file is for (an instruction file reaches an agent without a read). */
  instructionScopes?: readonly InstructionScope[];
  /** Other finished tasks of the repository, most recent first: their review comments show what recurs. */
  history?: readonly Task[];
}

interface AgentActivity {
  toolCalls: number;
  subAgentToolCalls: number;
  failedToolCalls: number;
  tools: Map<string, number>;
  views: Map<string, number>;
  commands: Map<string, number>;
  skillsLoaded: string[];
  messages: number;
  /** Tool calls before the agent first changed a file (how long it took to find its way). */
  callsBeforeFirstEdit?: number;
}

function activityFor(map: Map<AgentRole, AgentActivity>, role: AgentRole): AgentActivity {
  let activity = map.get(role);
  if (!activity) {
    activity = { toolCalls: 0, subAgentToolCalls: 0, failedToolCalls: 0, tools: new Map(), views: new Map(), commands: new Map(), skillsLoaded: [], messages: 0 };
    map.set(role, activity);
  }
  return activity;
}

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
const top = (map: Map<string, number>, count: number, min = 1) =>
  [...map.entries()]
    .filter(([, times]) => times >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, count);

/** Computes the metrics and the sanitized bundle of a task's run from its record and its whole timeline. */
export function collectEvidence(task: Task, events: readonly TaskEvent[], options: EvidenceOptions = {}): RetroEvidence {
  const excerpts = new Excerpts();
  const activity = new Map<AgentRole, AgentActivity>();
  const notable: Array<Record<string, unknown>> = [];
  const failedTools: Array<Record<string, unknown>> = [];
  const questions: Array<Record<string, unknown>> = [];
  const toolNames = new Map<string, string>();
  let warnings = 0;
  let errors = 0;
  const cite = (event: TaskEvent, list: Array<Record<string, unknown>>, max: number, fields: Record<string, unknown>) => {
    if (list.length >= max) return;
    list.push({ seq: event.seq, ...(event.role ? { agent: event.role } : {}), ...(event.stage ? { stage: event.stage } : {}), ...(event.round ? { round: event.round } : {}), ...fields });
  };

  for (const event of events) {
    const role = event.role;
    switch (event.type) {
      case "tool.start": {
        if (!role) break;
        const data = (event.data ?? {}) as { toolCallId?: string; tool?: string; subAgent?: boolean };
        const agent = activityFor(activity, role);
        if (data.subAgent) {
          agent.subAgentToolCalls++;
          break;
        }
        const tool = data.tool ?? "tool";
        agent.toolCalls++;
        bump(agent.tools, tool);
        if (data.toolCallId) toolNames.set(data.toolCallId, tool);
        const detail = event.text.startsWith(`${tool}: `) ? event.text.slice(tool.length + 2).trim() : "";
        if (READ_TOOLS.has(tool) && detail) bump(agent.views, detail);
        if (SHELL_TOOLS.has(tool) && detail) bump(agent.commands, detail);
        if (tool === "skill" && event.text.startsWith("Loading skill: ")) {
          const skill = event.text.slice("Loading skill: ".length).trim();
          if (skill && !agent.skillsLoaded.includes(skill)) agent.skillsLoaded.push(skill);
        }
        if (EDIT_TOOLS.has(tool) && agent.callsBeforeFirstEdit === undefined) agent.callsBeforeFirstEdit = agent.toolCalls - 1;
        break;
      }
      case "tool.done": {
        const data = (event.data ?? {}) as { toolCallId?: string; tool?: string; success?: boolean };
        if (data.success !== false || !role) break;
        activityFor(activity, role).failedToolCalls++;
        if (failedTools.length >= MAX_FAILED_TOOLS) break;
        const error = excerpts.take(event.text, 240, `A failed tool call's error (event #${event.seq})`);
        cite(event, failedTools, MAX_FAILED_TOOLS, { tool: (data.toolCallId && toolNames.get(data.toolCallId)) || data.tool || "tool", ...(error ? { error } : {}) });
        break;
      }
      case "agent.message":
        if (role) activityFor(activity, role).messages++;
        break;
      case "warning":
      case "error": {
        if (event.type === "warning") warnings++;
        else errors++;
        if (notable.length >= MAX_NOTABLE) break;
        const text = excerpts.take(event.text, 320, `${event.type === "error" ? "An error" : "A warning"} on the timeline (event #${event.seq})`);
        if (text) cite(event, notable, MAX_NOTABLE, { type: event.type, text });
        break;
      }
      case "input.request": {
        if (questions.length >= MAX_QUESTIONS) break;
        const text = excerpts.take(event.text, 400, `A question an agent asked (event #${event.seq})`);
        if (text) cite(event, questions, MAX_QUESTIONS, { question: text });
        break;
      }
      default:
        break;
    }
  }
  if (warnings + errors > MAX_NOTABLE) excerpts.gap(`Only the first ${MAX_NOTABLE} of the ${warnings + errors} warnings and errors are included.`);
  const failedCount = [...activity.values()].reduce((sum, agent) => sum + agent.failedToolCalls, 0);
  if (failedCount > MAX_FAILED_TOOLS) excerpts.gap(`Only the first ${MAX_FAILED_TOOLS} of the ${failedCount} failed tool calls are included.`);
  if (!events.length) excerpts.gap("The task's timeline is empty or could not be read: the numbers come from its record only.");

  const stages = task.stages.map((stage) => stageEvidence(stage, excerpts));
  const agents = (task.agents ?? []).map((info) => {
    const seen = activity.get(info.role);
    const standards = standardsUse(options.standards, options.instructionScopes ?? [], info, seen);
    return {
      role: info.role,
      label: ROLE_LABELS[info.role],
      model: info.model,
      status: info.status,
      turns: info.turns,
      rounds: info.rounds,
      recoveries: info.recoveries ?? 0,
      tokens: (info.usage?.inputTokens ?? 0) + (info.usage?.outputTokens ?? 0),
      premiumRequests: info.usage?.premiumRequests ?? 0,
      toolCalls: seen?.toolCalls ?? 0,
      ...(seen?.subAgentToolCalls ? { subAgentToolCalls: seen.subAgentToolCalls } : {}),
      failedToolCalls: seen?.failedToolCalls ?? 0,
      ...(seen?.callsBeforeFirstEdit !== undefined ? { toolCallsBeforeFirstEdit: seen.callsBeforeFirstEdit } : {}),
      tools: Object.fromEntries(top(seen?.tools ?? new Map(), 8)),
      repeatedViews: top(seen?.views ?? new Map(), MAX_REPEATS, 3).map(([file, times]) => ({ file: excerpts.take(file, 200, "A file path") ?? "?", times })),
      repeatedCommands: top(seen?.commands ?? new Map(), MAX_REPEATS, 3).map(([command, times]) => ({ command: excerpts.take(command, 200, "A command") ?? "?", times })),
      messages: seen?.messages ?? 0,
      hubSkills: info.skills ?? [],
      ...(info.repoSkills?.length ? { requiredRepoSkills: info.repoSkills } : {}),
      skillsLoaded: info.loadedSkills ?? seen?.skillsLoaded ?? [],
      ...(info.profiles?.length ? { profiles: info.profiles.map((profile) => profile.path) } : {}),
      ...(standards ? { codingStandards: standards } : {}),
    };
  });

  const usage = task.usage ?? { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 };
  const reviews = task.stages.flatMap((stage) => stage.rounds.flatMap((round) => (round.review && round.review.by !== "user" ? [round.review] : [])));
  const minutes = task.startedAt && task.finishedAt ? Math.max(0, Math.round((Date.parse(task.finishedAt) - Date.parse(task.startedAt)) / 60_000)) : undefined;
  const codeReview = task.review ? codeReviewEvidence(task, excerpts) : undefined;
  const history = options.history?.length ? historyEvidence(task, options.history, excerpts) : undefined;
  const metrics: RetroMetrics = {
    attempts: task.attempt,
    ...(minutes !== undefined ? { minutes } : {}),
    rounds: task.review ? task.review.rounds.length : task.stages.reduce((sum, stage) => sum + stage.rounds.filter((round) => round.author).length, 0),
    changesRequested: reviews.filter((review) => review.verdict === "request_changes").length,
    reviewComments: task.review ? task.review.comments.length : reviews.reduce((sum, review) => sum + review.comments.length, 0),
    testRuns: reviews.filter((review) => review.testRun).length,
    unitTestFixes: task.stages.reduce((sum, stage) => sum + stage.rounds.reduce((inner, round) => inner + (round.author?.unitTests?.fixAttempts ?? 0), 0), 0),
    toolCalls: [...activity.values()].reduce((sum, agent) => sum + agent.toolCalls, 0),
    failedToolCalls: failedCount,
    recoveries: (task.agents ?? []).reduce((sum, agent) => sum + (agent.recoveries ?? 0), 0),
    warnings,
    errors,
    tokens: usage.inputTokens + usage.outputTokens,
    premiumRequests: usage.premiumRequests,
    changeRequests: task.changeRequests?.length ?? 0,
    redactions: 0,
    agents: agents.map((agent) => ({
      role: agent.role,
      turns: agent.turns,
      toolCalls: agent.toolCalls,
      failedToolCalls: agent.failedToolCalls,
      recoveries: agent.recoveries,
      tokens: agent.tokens,
    })),
  };

  const bundle: Record<string, unknown> = {
    task: {
      id: task.id,
      title: excerpts.take(task.title, 200, "The task's title"),
      kind: task.kind,
      status: task.status,
      attempts: task.attempt,
      ...(minutes !== undefined ? { minutes } : {}),
      ...(task.result ? { approved: task.result.approved, outcome: excerpts.take(task.result.summary, 600, "The task's outcome") } : {}),
      ...(task.result?.warning ? { warning: excerpts.take(task.result.warning, 400, "The task's result warning") } : {}),
      ...(task.error ? { error: excerpts.take(task.error, 600, "The task's error") } : {}),
      usage: { tokens: metrics.tokens, premiumRequests: usage.premiumRequests, modelCalls: usage.modelCalls },
    },
    request: excerpts.take(task.description, 3000, "The request"),
    ...(task.changeRequests?.length
      ? {
          changeRequests: task.changeRequests.map((request) => ({
            id: request.id,
            ...(request.from ? { madeWhen: request.from } : {}),
            ...(request.stage ? { handledBy: request.stage } : {}),
            text: excerpts.take(request.text, 600, `Change request ${request.id}`),
          })),
        }
      : {}),
    ...(task.plan
      ? {
          plan: {
            stages: task.plan.stages,
            rationale: excerpts.take(task.plan.rationale, 600, "The manager's rationale"),
            ...(task.plan.skills ? { repoSkills: task.plan.skills } : {}),
            ...(task.plan.review?.skills?.length ? { reviewSkills: task.plan.review.skills } : {}),
            ...(task.plan.fallback ? { plannerNeverSubmitted: true } : {}),
            ...(task.plan.direct ? { assignedWithoutPlanner: true } : {}),
          },
        }
      : {}),
    ...(stages.length ? { stages } : {}),
    ...(codeReview ? { codeReview } : {}),
    agents,
    ...(notable.length ? { warningsAndErrors: notable } : {}),
    ...(failedTools.length ? { failedToolCalls: failedTools } : {}),
    ...(questions.length ? { questionsToTheUser: questions } : {}),
    ...(history?.tasks.length ? { repositoryHistory: { tasks: history.tasks, ...(history.files.length ? { filesCommentedInSeveralTasks: history.files } : {}) } } : {}),
  };
  metrics.redactions = excerpts.redactions;
  return { metrics, bundle, gaps: excerpts.gaps, history: history?.ids ?? [] };
}

function stageEvidence(stage: Stage, excerpts: Excerpts): Record<string, unknown> {
  const rounds = stage.rounds;
  const reviews = rounds.filter((round) => round.review && round.review.by !== "user");
  const all = reviews.flatMap((round) => round.review!.comments.map((comment) => ({ round: round.n, comment })));
  // Blockers and majors first, when there are more comments than fit; only the ones kept are sanitized.
  const order = ["blocker", "major", "minor", "nit"];
  const chosen = all.length > MAX_STAGE_COMMENTS ? [...all].sort((a, b) => order.indexOf(a.comment.severity) - order.indexOf(b.comment.severity)).slice(0, MAX_STAGE_COMMENTS) : all;
  if (chosen.length < all.length) excerpts.gap(`${stage.kind} stage: ${all.length - chosen.length} lower-severity review comments left out.`);
  const kept = chosen.map(({ round, comment }) => ({
    round,
    id: comment.id,
    severity: comment.severity,
    ...(comment.file ? { file: comment.file } : {}),
    status: comment.status,
    ...(comment.category ? { category: comment.category } : {}),
    body: excerpts.take(comment.body, 280, `Review comment ${comment.id}`),
    ...(comment.response ? { response: excerpts.take(comment.response, 200, `The answer to ${comment.id}`) } : {}),
  }));
  const unitTests = rounds
    .filter((round) => round.author?.unitTests)
    .map((round) => {
      const check = round.author!.unitTests!;
      return {
        round: round.n,
        status: check.status,
        fixAttempts: check.fixAttempts,
        ...(check.verified !== undefined ? { verified: check.verified } : {}),
        ...(check.flaky?.length ? { flaky: check.flaky.length } : {}),
        ...(check.stopped ? { stopped: check.stopped } : {}),
        commands: check.commands.slice(0, 3).map((command) => excerpts.take(command, 160, "A unit test command")),
      };
    });
  const testRuns = reviews
    .filter((round) => round.review!.testRun)
    .map((round) => {
      const run = round.review!.testRun!;
      const categories: Record<string, number> = {};
      for (const comment of round.review!.comments) if (comment.category) categories[comment.category] = (categories[comment.category] ?? 0) + 1;
      return {
        round: round.n,
        status: run.status,
        ...(run.total !== undefined ? { total: run.total } : {}),
        ...(run.failed !== undefined ? { failed: run.failed } : {}),
        ...(Object.keys(categories).length ? { failureCategories: categories } : {}),
        ...(run.unrelatedFailures?.length ? { unrelatedFailures: run.unrelatedFailures.length } : {}),
      };
    });
  const lastAuthor = [...rounds].reverse().find((round) => round.author)?.author;
  const lastReview = reviews.at(-1)?.review;
  return {
    kind: stage.kind,
    status: stage.status,
    authorRounds: rounds.filter((round) => round.author).length,
    verdicts: {
      approve: reviews.filter((round) => round.review!.verdict === "approve").length,
      requestChanges: reviews.filter((round) => round.review!.verdict === "request_changes").length,
    },
    ...(rounds.some((round) => round.review?.by === "user") ? { userRequestRounds: rounds.filter((round) => round.review?.by === "user").length } : {}),
    fallbacks: rounds.filter((round) => round.author?.fallback).length + reviews.filter((round) => round.review!.fallback).length,
    ...(kept.length ? { comments: kept } : {}),
    ...(unitTests.length ? { unitTests } : {}),
    ...(testRuns.length ? { testRuns } : {}),
    ...(stage.unverified ? { unverified: stage.unverified.reason } : {}),
    ...(lastAuthor ? { lastAuthorSummary: excerpts.take(lastAuthor.summary, 400, `The ${stage.kind} stage's last author summary`) } : {}),
    ...(lastReview ? { lastReviewSummary: excerpts.take(lastReview.summary, 400, `The ${stage.kind} stage's last review summary`) } : {}),
  };
}

function codeReviewEvidence(task: Task, excerpts: Excerpts): Record<string, unknown> {
  const review = task.review!;
  const curated = review.curated ?? [];
  const entries = review.rounds.flatMap((round) => round.entries);
  // The comments as the user has them (kept, dropped, edited, added), or as the lead reviewer wrote them.
  const final = curated.length ? curated : (review.final?.comments ?? []);
  const shown = [...final].sort(bySeverity).slice(0, MAX_REVIEW_COMMENTS);
  if (shown.length < final.length) excerpts.gap(`Code review: ${final.length - shown.length} lower-severity final comments left out.`);
  const dropped = review.final?.dropped ?? [];
  return {
    files: review.files?.length ?? 0,
    ...(review.shortStat ? { shortStat: review.shortStat } : {}),
    rounds: review.rounds.map((round) => ({ n: round.n, phase: round.phase, entries: round.entries.map((entry) => entry.role) })),
    reviewerComments: review.comments.length,
    withdrawn: review.comments.filter((comment) => comment.withdrawn).length,
    fallbacks: entries.filter((entry) => entry.fallback).length,
    ...(review.final ? { finalComments: review.final.comments.length, droppedByLead: dropped.length } : {}),
    ...(review.signoff ? { peerAgreed: review.signoff.agreed, objections: review.signoff.objections.length } : {}),
    ...(curated.length
      ? {
          userCuration: {
            kept: curated.filter((comment) => comment.decision === "keep").length,
            dropped: curated.filter((comment) => comment.decision === "drop").length,
            edited: curated.filter((comment) => comment.original).length,
            addedByUser: curated.filter((comment) => comment.addedByUser).length,
          },
        }
      : {}),
    ...(shown.length
      ? {
          comments: shown.map((comment) => {
            const own = comment as Partial<(typeof curated)[number]>;
            return {
              id: comment.id,
              severity: comment.severity,
              ...(comment.file ? { file: comment.file } : {}),
              ...(comment.sources?.length ? { from: comment.sources } : {}),
              body: excerpts.take(comment.body, 280, `Final comment ${comment.id}`),
              ...(own.decision ? { userDecision: own.decision } : {}),
              ...(own.original
                ? {
                    editedByUser: {
                      ...(own.original.severity !== comment.severity ? { severityWas: own.original.severity } : {}),
                      reviewersText: excerpts.take(own.original.body, 200, `The reviewers' version of ${comment.id}`),
                    },
                  }
                : {}),
              ...(own.addedByUser ? { addedByUser: true } : {}),
              ...(own.objection ? { peerObjection: excerpts.take(own.objection, 200, `The peer reviewer's objection to ${comment.id}`) } : {}),
            };
          }),
        }
      : {}),
    ...(dropped.length
      ? { droppedByLeadReasons: dropped.slice(0, 10).map((entry) => ({ comment: entry.commentId, reason: excerpts.take(entry.reason, 200, `Why the lead reviewer dropped ${entry.commentId}`) })) }
      : {}),
  };
}

/**
 * Which of the repository's coding standards reached an agent that writes or reviews code - the locations and the
 * instruction files the code reviewer loads: a skill it loaded, a file it viewed (in a folder or skill: any file there)
 * or its agent profile (`loaded`); an instruction file it got without a read, as the Copilot runtime loads them and the
 * hub gives review-only ones to reviewers (`inInstructions`; path-specific ones apply to the files they name); or
 * neither (`notLoaded`). An instruction file the repository keeps from the agent is left out, as are generated files
 * and files not yet in the repository.
 */
function standardsUse(
  standards: CodingStandards | undefined,
  scopes: readonly InstructionScope[],
  info: NonNullable<Task["agents"]>[number],
  seen: AgentActivity | undefined,
): { loaded: string[]; inInstructions?: string[]; notLoaded: string[] } | undefined {
  if (!standards || !STANDARDS_ROLES.has(info.role)) return undefined;
  const homes: Array<Pick<CodingStandards["locations"][number], "path" | "kind" | "skill">> = [];
  for (const location of [
    ...(standards.locations ?? []).filter((item) => item.exists && !item.generated),
    ...(standards.reviewerInstructions ?? []).map((file) => ({ path: file, kind: "file" as const })),
  ]) {
    if (!homes.some((home) => home.path.toLowerCase() === location.path.toLowerCase())) homes.push(location);
  }
  if (!homes.length) return undefined;
  const skills = new Set([...(info.loadedSkills ?? []), ...(seen?.skillsLoaded ?? [])].map((name) => name.toLowerCase()));
  const viewed = [...(seen?.views.keys() ?? []), ...(info.profiles ?? []).map((profile) => profile.path)].map((file) => normalizeRepoPath(file).toLowerCase());
  const scopeOf = new Map(scopes.map((scope) => [scope.path.toLowerCase(), scope.excludeAgent]));
  const keptFrom = (file: string) => scopeOf.get(file.toLowerCase()) === (isReviewerRole(info.role) ? "code-review" : "coding-agent");
  const loaded: string[] = [];
  const inInstructions: string[] = [];
  const notLoaded: string[] = [];
  for (const location of homes) {
    const at = location.path.toLowerCase();
    const folder = location.kind === "folder" ? at : location.kind === "skill" ? at.split("/").slice(0, -1).join("/") : "";
    const name = location.skill ?? location.path;
    if ((location.skill && skills.has(location.skill.toLowerCase())) || viewed.some((file) => file === at || (folder && file.startsWith(`${folder}/`)))) loaded.push(name);
    else if (location.kind === "folder") (INSTRUCTION_FOLDER.test(location.path) ? inInstructions : notLoaded).push(name);
    else if (keptFrom(location.path)) continue;
    else (isAutoLoadedInstruction(location.path) ? inInstructions : notLoaded).push(name);
  }
  return { loaded, ...(inInstructions.length ? { inInstructions } : {}), notLoaded };
}

/**
 * Review comments and change requests of the repository's other finished tasks (test failures left out): what recurs
 * across tasks is the strongest sign of a missing or unclear coding standard. A record that cannot be read is skipped.
 */
function historyEvidence(
  current: Task,
  tasks: readonly Task[],
  excerpts: Excerpts,
): { tasks: Array<Record<string, unknown>>; ids: string[]; files: Array<{ file: string; tasks: string[] }> } {
  const shown: Array<Record<string, unknown>> = [];
  const ids: string[] = [];
  const files = new Map<string, Set<string>>();
  const note = (file: string | undefined, id: string) => {
    if (!file) return;
    const key = normalizeRepoPath(file);
    if (!key) return;
    const set = files.get(key) ?? new Set<string>();
    set.add(id);
    files.set(key, set);
  };
  for (const comment of commentsOf(current)) note(comment.file, current.id);
  for (const task of tasks) {
    if (shown.length >= MAX_HISTORY_TASKS) break;
    if (task?.id === current.id) continue;
    try {
      const comments = commentsOf(task);
      const requests = (task.changeRequests ?? []).filter((request) => typeof request?.text === "string" && request.text.trim());
      if (!comments.length && !requests.length) continue;
      for (const comment of comments) note(comment.file, task.id);
      shown.push({
        task: task.id,
        title: excerpts.take(task.title, 160, `The title of ${task.id}`),
        kind: task.kind,
        status: task.status,
        ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
        ...(comments.length
          ? {
              reviewComments: comments.length,
              comments: [...comments]
                .sort(bySeverity)
                .slice(0, MAX_HISTORY_COMMENTS)
                .map((comment) => ({
                  id: comment.id,
                  severity: comment.severity,
                  where: comment.where,
                  ...(comment.file ? { file: comment.file } : {}),
                  ...(comment.outcome ? { outcome: comment.outcome } : {}),
                  body: excerpts.take(comment.body, 200, `Review comment ${comment.id} of ${task.id}`),
                })),
            }
          : {}),
        ...(requests.length
          ? { changeRequests: requests.slice(0, MAX_HISTORY_REQUESTS).map((request) => ({ id: request.id, text: excerpts.take(request.text, 240, `Change request ${request.id} of ${task.id}`) })) }
          : {}),
      });
      ids.push(task.id);
    } catch {
      excerpts.gap(`Task ${String(task?.id ?? "?")} of the repository's history: its record could not be read.`);
    }
  }
  const several = [...files.entries()]
    .filter(([, owners]) => owners.size > 1)
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([file, owners]) => ({ file, tasks: [...owners] }));
  return { tasks: shown, ids, files: several };
}

interface ReviewFinding {
  id: string;
  severity: Severity;
  file?: string;
  body: string;
  /** e.g. "coding round 2" or "code review" */
  where: string;
  /** How it ended: addressed or declined by the author, or kept, dropped or added by the user. */
  outcome?: string;
}

/** A task's review comments (the agents' reviews and its code review's final comments), without test failures. */
function commentsOf(task: Task): ReviewFinding[] {
  const found: ReviewFinding[] = [];
  for (const stage of task.stages ?? []) {
    for (const round of stage.rounds ?? []) {
      const review = round.review;
      if (!review || review.by === "user") continue;
      for (const comment of review.comments ?? []) {
        if (comment.test || comment.category || typeof comment.body !== "string") continue;
        found.push({ id: comment.id, severity: comment.severity, ...(comment.file ? { file: comment.file } : {}), body: comment.body, where: `${stage.kind} round ${round.n}`, ...(comment.status !== "open" ? { outcome: comment.status } : {}) });
      }
    }
  }
  const curated = task.review?.curated ?? [];
  for (const comment of curated.length ? curated : (task.review?.final?.comments ?? [])) {
    if (typeof comment.body !== "string") continue;
    const own = comment as Partial<(typeof curated)[number]>;
    const outcome = own.addedByUser ? "added by the user" : own.decision === "drop" ? "dropped by the user" : own.original ? "edited by the user" : undefined;
    found.push({ id: comment.id, severity: comment.severity, ...(comment.file ? { file: comment.file } : {}), body: comment.body, where: "code review", ...(outcome ? { outcome } : {}) });
  }
  return found;
}

// ---- The repository's agent setup ---------------------------------------------------------------------------------

const CI_FILES = /^(\.github\/workflows\/|\.azure-pipelines\/|\.pipelines\/|azure-pipelines)/i;

/** The repository's agent setup as the hub discovered it at the task's base commit (tracked files only). */
export function setupEvidence(context: RepoContext | undefined): Record<string, unknown> {
  if (!context) return { note: "The hub has no record of the repository's agent setup for this task." };
  const describe = (skill: ContextSkill) => ({ name: skill.name, path: skill.path, description: truncate(skill.description, 200) });
  const ci = context.guides.filter((file) => CI_FILES.test(file));
  const checks = context.standards?.checks;
  return {
    instructionFiles: context.instructions,
    guides: context.guides.filter((file) => !ci.includes(file)),
    // Linters, analyzers and pipelines: where a mechanical rule becomes a check.
    ...(checks ? { checks } : ci.length ? { ciPipelines: ci } : {}),
    designDocs: context.designDocs.slice(0, 10),
    skills: context.skills.map(describe),
    ...(context.agents?.length
      ? {
          agentProfiles: context.agents.map((agent) => ({
            name: agent.name,
            path: agent.path,
            usedBy: (Object.keys(context.agentProfiles ?? {}) as AgentRole[]).filter((role) => context.agentProfiles?.[role]?.includes(agent.path)),
            ...(agent.note ? { unused: agent.note } : {}),
          })),
        }
      : {}),
    ...(context.prompts?.length ? { promptFiles: context.prompts.map((prompt) => prompt.path) } : {}),
    ...(context.setupSteps ? { setupSteps: context.setupSteps } : {}),
    stack: context.stack,
    validationCommands: context.validation,
  };
}
