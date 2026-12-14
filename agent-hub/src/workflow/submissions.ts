import path from "node:path";
import type { PlanSubmissionInput, ReviewSubmissionInput, TestRunSubmissionInput, UnitTestsInput, WorkSubmissionInput } from "../agents/driver.ts";
import { splitCommandText, tokenize } from "../agents/policy.ts";
import { MAX_RELATED_REPOS } from "../context.ts";
import { parseReviewTarget } from "../review/target.ts";
import { FAILURE_CATEGORIES, SEVERITIES, STAGE_ORDER, type FailureCategory, type Severity, type StageKind, type TestStatus, type UnrelatedFailure, type Verdict } from "../types.ts";
import { errorMessage, truncate } from "../util.ts";

/**
 * Validation for agent submissions. Errors thrown here are returned to the agent as a failed
 * tool call, so messages are written as instructions the model can act on.
 */

const SEVERITY_ALIASES: Record<string, Severity> = {
  critical: "blocker",
  blocking: "blocker",
  high: "major",
  important: "major",
  medium: "minor",
  moderate: "minor",
  low: "nit",
  style: "nit",
  suggestion: "minor",
  info: "nit",
};

export function normalizeVerdict(value: unknown): Verdict {
  const text = String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (text === "approve" || text === "approved" || text === "lgtm") return "approve";
  if (["request_changes", "changes_requested", "request_change", "reject", "needs_changes"].includes(text)) return "request_changes";
  throw new Error(`Invalid verdict '${String(value)}'. Use "approve" or "request_changes".`);
}

export function normalizeSeverity(value: unknown): Severity {
  const text = String(value ?? "").trim().toLowerCase();
  if ((SEVERITIES as readonly string[]).includes(text)) return text as Severity;
  return SEVERITY_ALIASES[text] ?? "minor";
}

export function normalizeReview(input: unknown): ReviewSubmissionInput {
  const raw = (input ?? {}) as Partial<Record<keyof ReviewSubmissionInput, unknown>>;
  const verdict = normalizeVerdict(raw.verdict);
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) throw new Error("`summary` is required: give an overall assessment.");
  if (raw.comments !== undefined && !Array.isArray(raw.comments)) throw new Error("`comments` must be an array.");
  const comments = ((raw.comments as unknown[] | undefined) ?? []).map((item, index) => {
    const comment = (item ?? {}) as Record<string, unknown>;
    const body = typeof comment.body === "string" ? comment.body.trim() : "";
    if (!body) throw new Error(`comments[${index}].body is required.`);
    const line = Number(comment.line);
    const file = typeof comment.file === "string" && comment.file.trim() ? comment.file.trim().replaceAll("\\", "/") : undefined;
    return {
      severity: normalizeSeverity(comment.severity),
      file,
      line: Number.isInteger(line) && line > 0 ? line : undefined,
      body: truncate(body, 8000),
    };
  });
  if (verdict === "request_changes" && comments.length === 0) {
    throw new Error("request_changes requires at least one actionable comment. Add comments, or approve if nothing needs to change.");
  }
  const blocking = comments.filter((comment) => comment.severity === "blocker" || comment.severity === "major");
  if (verdict === "approve" && blocking.length) {
    throw new Error(
      "You approved but included blocker/major comments. Use request_changes, or downgrade them to minor/nit if they truly do not block approval.",
    );
  }
  return { verdict, summary: truncate(summary, 8000), comments };
}

export interface WorkRules {
  /** Coding stage: `unit_tests` is required, and failing tests must be fixed before submitting. */
  unitTests?: boolean;
  /** A resubmission after test fixes: responses already given need not be repeated. */
  partialResponses?: boolean;
}

export function normalizeWork(input: unknown, expectedCommentIds: readonly string[], rules: WorkRules = {}): WorkSubmissionInput {
  const raw = (input ?? {}) as Partial<Record<keyof WorkSubmissionInput, unknown>>;
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) throw new Error("`summary` is required: describe what you did this round.");
  if (raw.comment_responses !== undefined && !Array.isArray(raw.comment_responses)) {
    throw new Error("`comment_responses` must be an array.");
  }
  const expected = new Set(expectedCommentIds.map((id) => id.toUpperCase()));
  const responses: NonNullable<WorkSubmissionInput["comment_responses"]> = [];
  for (const [index, item] of ((raw.comment_responses as unknown[] | undefined) ?? []).entries()) {
    const response = (item ?? {}) as Record<string, unknown>;
    const id = String(response.comment_id ?? "").trim().replace(/^\[|\]$/g, "").toUpperCase();
    if (!expected.has(id)) continue;
    const status = String(response.status ?? "").trim().toLowerCase();
    if (status !== "addressed" && status !== "declined") {
      throw new Error(`comment_responses[${index}].status must be "addressed" or "declined".`);
    }
    const note = typeof response.note === "string" ? response.note.trim() : "";
    if (!note) throw new Error(`comment_responses[${index}].note is required: explain the change or why you declined.`);
    responses.push({ comment_id: id, status, note: truncate(note, 4000) });
  }
  const answered = new Set(responses.map((response) => response.comment_id));
  const missing = [...expected].filter((id) => !answered.has(id));
  if (missing.length && !rules.partialResponses) {
    throw new Error(
      `Missing comment_responses for: ${missing.join(", ")}. Respond to every open comment ID with status "addressed" or "declined" and a note.`,
    );
  }
  const validation = typeof raw.validation === "string" && raw.validation.trim() ? truncate(raw.validation.trim(), 8000) : undefined;
  const unitTests = rules.unitTests ? normalizeUnitTests(raw.unit_tests) : undefined;
  return { summary: truncate(summary, 12000), validation, comment_responses: responses, ...(unitTests ? { unit_tests: unitTests } : {}) };
}

export function normalizeUnitTests(input: unknown): UnitTestsInput {
  if (!input || typeof input !== "object") {
    throw new Error("`unit_tests` is required: run the unit tests until they all pass and report the status and the exact commands you ran.");
  }
  const raw = input as Record<string, unknown>;
  const status = normalizeTestStatus(raw.status);
  if (status === "failed") {
    throw new Error(
      "The unit tests still fail. Fix the cause when your change causes the failure (in the code, or in a test that is itself wrong) and run them until they pass. A failure unrelated to your change (it fails without your change too, or it is flaky, in code you did not touch) is not yours to fix: leave it alone, report commands that cover your change without it and list it in `unit_tests.unrelated_failures` with status passed.",
    );
  }
  if (raw.commands !== undefined && !Array.isArray(raw.commands)) throw new Error("`unit_tests.commands` must be an array of strings.");
  const commands = ((raw.commands as unknown[] | undefined) ?? [])
    .map((command) => (typeof command === "string" ? command.trim() : ""))
    .filter(Boolean);
  if (commands.length > 10) throw new Error("`unit_tests.commands` may list at most 10 commands.");
  const tooLong = commands.find((command) => command.length > 500);
  if (tooLong) throw new Error(`Unit test command is too long (max 500 characters): ${truncate(tooLong, 80)}`);
  const total = count(raw.total, "unit_tests.total");
  const passed = count(raw.passed, "unit_tests.passed");
  const failed = count(raw.failed, "unit_tests.failed");
  const skipped = count(raw.skipped, "unit_tests.skipped");
  const reason = typeof raw.reason === "string" && raw.reason.trim() ? truncate(raw.reason.trim(), 2000) : undefined;
  const unrelated = normalizeUnrelatedFailures(raw.unrelated_failures, "unit_tests.unrelated_failures");
  if (status === "passed") {
    if (!commands.length) throw new Error("`unit_tests.commands` is required: list the exact unit test commands you ran; the manager re-runs them before the review.");
    if (failed && !unrelated.length) {
      throw new Error(
        "`unit_tests.failed` is greater than 0, so tests still fail. Fix the ones your change causes; list failures unrelated to your change in `unit_tests.unrelated_failures` and leave them out of your commands.",
      );
    }
    if (total === 0) throw new Error("No unit tests ran (total is 0). Run the tests that cover your change, or report status blocked with the reason.");
  } else if (!reason) {
    throw new Error("`unit_tests.reason` is required when status is blocked: say what prevents the tests from running or passing.");
  }
  return { status, commands, total, passed, failed, skipped, reason, ...(unrelated.length ? { unrelated_failures: unrelated } : {}) };
}

function normalizeUnrelatedFailures(value: unknown, key: string): UnrelatedFailure[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`\`${key}\` must be an array.`);
  return value.slice(0, 30).map((item, index) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const test = typeof entry.test === "string" ? entry.test.trim() : "";
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    if (!test) throw new Error(`${key}[${index}].test is required: name the failing test.`);
    if (!reason) throw new Error(`${key}[${index}].reason is required: say why the failure is unrelated to the requested change.`);
    return { test: truncate(test, 400), reason: truncate(reason, 1000) };
  });
}

/** A resubmission after the manager sent failing unit tests back: the new report wins, earlier comment responses stay unless revised. */
export function mergeWork(previous: WorkSubmissionInput, next: WorkSubmissionInput): WorkSubmissionInput {
  const revised = new Set((next.comment_responses ?? []).map((response) => response.comment_id));
  return {
    summary: `${previous.summary}\n\n**Unit test fixes:** ${next.summary}`,
    validation: next.validation ?? previous.validation,
    comment_responses: [...(previous.comment_responses ?? []).filter((response) => !revised.has(response.comment_id)), ...(next.comment_responses ?? [])],
    unit_tests: next.unit_tests,
  };
}

/**
 * Files a test command names that are always paths, which exist before it runs: manifests, projects and solutions.
 * Script and test file names are not checked - test runners take them as patterns (`npx jest parser.test.ts`).
 */
const COMMAND_FILE = /(\.(csproj|fsproj|vbproj|vcxproj|proj|sln|slnx|slnf)|(^|[\\/])(Cargo\.toml|pyproject\.toml|package\.json|pom\.xml|build\.gradle(\.kts)?|CMakeLists\.txt|go\.mod))$/i;
/** Options that run a command in another folder (`npm --prefix`, `yarn --cwd`, `make -C`): its paths are relative to that one. */
const ELSEWHERE = /^(--prefix|--cwd|-C|--dir|--directory|--working-directory|-WorkingDirectory|--rootdir)(=|$)/i;
const CHANGE_FOLDER = new Set(["cd", "chdir", "set-location", "sl", "pushd", "push-location"]);
const BACK_FOLDER = new Set(["popd", "pop-location"]);

/**
 * The first manifest, project or solution a unit test command names that is not there when the command runs from the
 * root of the author's worktree, as the manager runs it (following `cd`, `Set-Location` and `Push-Location` in the
 * command), or null. A command written for the folder the agent's shell had moved to (`cargo test --manifest-path
 * Cargo.toml` after `cd crates/core`) would fail in the manager's run as if the tests failed.
 */
export function missingCommandFile(command: string, exists: (relativePath: string) => boolean): string | null {
  let folder = "";
  const pushed: string[] = [];
  for (const statement of splitCommandText(command)) {
    const tokens = tokenize(statement);
    const name = (tokens[0] ?? "").toLowerCase();
    if (CHANGE_FOLDER.has(name)) {
      const target = tokens.slice(1).find((token) => !token.startsWith("-"));
      // A folder the hub cannot place (a variable, the home folder, the previous folder): what follows is not checked.
      if (!target || /[$%~*?`]/.test(target)) return null;
      if (name === "pushd" || name === "push-location") pushed.push(folder);
      folder = path.isAbsolute(target) ? target : path.join(folder, target);
      continue;
    }
    if (BACK_FOLDER.has(name)) {
      folder = pushed.pop() ?? "";
      continue;
    }
    if (tokens.some((token) => ELSEWHERE.test(token))) continue;
    for (const token of tokens) {
      const values = (token.startsWith("-") && token.includes("=") ? token.slice(token.indexOf("=") + 1) : token).split(",");
      for (const value of values) {
        // Patterns, variables, code and URLs are not files.
        if (!COMMAND_FILE.test(value) || /[\s$%*?{}()<>|&;`~]/.test(value) || /^[a-z][\w+.-]*:\/\//i.test(value)) continue;
        if (!exists(path.isAbsolute(value) ? value : path.join(folder, value))) return value;
      }
    }
  }
  return null;
}

/** Best-effort review when a reviewer never called submit_review. */
export function fallbackReview(lastMessage: string | undefined): ReviewSubmissionInput {
  const text = (lastMessage ?? "").trim();
  const approves = /\b(approve|approved|lgtm)\b/i.test(text) && !/request(ed|ing)?[\s_-]*changes|changes[\s_-]+requested/i.test(text);
  if (approves) return { verdict: "approve", summary: truncate(text, 4000), comments: [] };
  return {
    verdict: "request_changes",
    summary: "The reviewer did not submit a structured review; its final message is included as a comment.",
    comments: [{ severity: "major", body: truncate(text || "No review content was produced.", 6000) }],
  };
}

// ---- Test runs (test executor) -----------------------------------------------------------------

const TEST_STATUS_ALIASES: Record<string, TestStatus> = {
  pass: "passed",
  passed: "passed",
  passing: "passed",
  success: "passed",
  succeeded: "passed",
  ok: "passed",
  green: "passed",
  fail: "failed",
  failed: "failed",
  failing: "failed",
  failure: "failed",
  error: "failed",
  errors: "failed",
  red: "failed",
  blocked: "blocked",
  block: "blocked",
  cannot_run: "blocked",
  not_run: "blocked",
  did_not_run: "blocked",
};

const CATEGORY_ALIASES: Record<string, FailureCategory> = {
  product: "product-bug",
  bug: "product-bug",
  code: "product-bug",
  regression: "product-bug",
  product_bug: "product-bug",
  test: "test-bug",
  test_bug: "test-bug",
  test_defect: "test-bug",
  test_issue: "test-bug",
  env: "environment",
  infra: "environment",
  infrastructure: "environment",
  setup: "environment",
  configuration: "environment",
  config: "environment",
  dependency: "environment",
  intermittent: "flaky",
  flake: "flaky",
  cheat: "integrity",
  tampering: "integrity",
  test_integrity: "integrity",
};

export function normalizeTestStatus(value: unknown): TestStatus {
  const text = String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const status = TEST_STATUS_ALIASES[text];
  if (!status) throw new Error(`Invalid status '${String(value)}'. Use "passed", "failed" or "blocked".`);
  return status;
}

export function normalizeCategory(value: unknown): FailureCategory {
  const text = String(value ?? "").trim().toLowerCase();
  if ((FAILURE_CATEGORIES as readonly string[]).includes(text)) return text as FailureCategory;
  return CATEGORY_ALIASES[text.replace(/[\s-]+/g, "_")] ?? "unknown";
}

function count(value: unknown, key: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`\`${key}\` must be a non-negative integer.`);
  return number;
}

export function normalizeTestRun(input: unknown): TestRunSubmissionInput {
  const raw = (input ?? {}) as Record<string, unknown>;
  const status = normalizeTestStatus(raw.status);
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) throw new Error("`summary` is required: say what you ran and what you found.");
  if (raw.commands !== undefined && !Array.isArray(raw.commands)) throw new Error("`commands` must be an array of strings.");
  const commands = ((raw.commands as unknown[] | undefined) ?? [])
    .map((command) => (typeof command === "string" ? command.trim() : ""))
    .filter(Boolean)
    .slice(0, 40)
    .map((command) => truncate(command, 600));
  if (status !== "blocked" && !commands.length) throw new Error("`commands` is required: list the exact commands you ran, in order.");
  if (raw.failures !== undefined && !Array.isArray(raw.failures)) throw new Error("`failures` must be an array.");
  const failures = ((raw.failures as unknown[] | undefined) ?? []).map((item, index) => {
    const failure = (item ?? {}) as Record<string, unknown>;
    const test = typeof failure.test === "string" ? failure.test.trim() : "";
    const error = typeof failure.error === "string" ? failure.error.trim() : "";
    if (!test) throw new Error(`failures[${index}].test is required: name the failing test (or the step that could not run).`);
    if (!error) throw new Error(`failures[${index}].error is required: include the key error output.`);
    const line = Number(failure.line);
    const file = typeof failure.file === "string" && failure.file.trim() ? failure.file.trim().replaceAll("\\", "/") : undefined;
    const suggestion = typeof failure.suggestion === "string" && failure.suggestion.trim() ? truncate(failure.suggestion.trim(), 3000) : undefined;
    return {
      test: truncate(test, 400),
      file,
      line: Number.isInteger(line) && line > 0 ? line : undefined,
      error: truncate(error, 6000),
      category: normalizeCategory(failure.category),
      suggestion,
    };
  });
  const total = count(raw.total, "total");
  const passed = count(raw.passed, "passed");
  const failed = count(raw.failed, "failed");
  const skipped = count(raw.skipped, "skipped");
  const unrelated = normalizeUnrelatedFailures(raw.unrelated_failures, "unrelated_failures");
  if (status === "passed") {
    if (failures.length) {
      throw new Error(
        "status is passed but failures are listed. Use status failed, move failures unrelated to the request to `unrelated_failures`, or remove entries that are not failures.",
      );
    }
    if (total === 0) {
      throw new Error(
        "No tests ran (total is 0). A run without tests cannot pass: find and run the requested tests, or report status blocked with the reason.",
      );
    }
    if (failed && !unrelated.length) {
      throw new Error("status is passed but `failed` is greater than 0. Use status failed and list each failure (failures unrelated to the request go in `unrelated_failures`).");
    }
  } else if (!failures.length) {
    throw new Error(`status ${status} requires at least one entry in \`failures\` describing what failed or what blocked the run.`);
  }
  const logExcerpt = typeof raw.log_excerpt === "string" && raw.log_excerpt.trim() ? truncate(raw.log_excerpt.trim(), 6000) : undefined;
  return {
    status,
    summary: truncate(summary, 8000),
    commands,
    total,
    passed,
    failed,
    skipped,
    failures,
    ...(unrelated.length ? { unrelated_failures: unrelated } : {}),
    log_excerpt: logExcerpt,
  };
}

/** When the executor never called submit_test_results: treat the run as blocked so nothing is reported as passing. */
export function fallbackTestRun(lastMessage: string | undefined): TestRunSubmissionInput {
  const text = (lastMessage ?? "").trim();
  return {
    status: "blocked",
    summary: "The test executor did not submit structured results; its final message is included.",
    commands: [],
    failures: [{ test: "Test run", error: truncate(text || "No output was produced.", 6000), category: "unknown" }],
  };
}

/** Severity shown for a test failure: real failures block; environment and flaky problems are major. */
export function severityForCategory(category: FailureCategory): Severity {
  return category === "environment" || category === "flaky" || category === "unknown" ? "major" : "blocker";
}

// ---- Plans (manager planner) --------------------------------------------------------------------

const STAGE_ALIASES: Record<string, StageKind> = {
  design: "design",
  architecture: "design",
  coding: "coding",
  code: "coding",
  implementation: "coding",
  implement: "coding",
  development: "coding",
  testing: "testing",
  test: "testing",
  tests: "testing",
  verification: "testing",
  verify: "testing",
  execution: "testing",
  document: "document",
  documentation: "document",
  docs: "document",
  doc: "document",
};

export function normalizePlan(input: unknown, repoSkills: readonly string[] = []): PlanSubmissionInput {
  const raw = (input ?? {}) as Record<string, unknown>;
  if (!Array.isArray(raw.stages) || !raw.stages.length) {
    throw new Error(`\`stages\` must be a non-empty array using: ${STAGE_ORDER.join(", ")}, or review.`);
  }
  const names = raw.stages.map((value) => String(value ?? "").trim().toLowerCase());
  if (names.some(isReviewStage)) return normalizeReviewPlan(raw, names, repoSkills);
  const chosen = new Set<StageKind>();
  for (const [index, name] of names.entries()) {
    const stage = stageNamed(name);
    if (!stage) throw new Error(`Unknown stage '${String(raw.stages[index])}'. Use: ${STAGE_ORDER.join(", ")}, or review.`);
    chosen.add(stage);
  }
  const stages = STAGE_ORDER.filter((stage) => chosen.has(stage));
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim() : "";
  if (!rationale) throw new Error("`rationale` is required: explain why these stages fit the request.");
  const given = (raw.instructions && typeof raw.instructions === "object" ? raw.instructions : {}) as Record<string, unknown>;
  const instructions: Partial<Record<StageKind, string>> = {};
  for (const stage of stages) {
    const text = typeof given[stage] === "string" ? (given[stage] as string).trim() : "";
    if (!text) throw new Error(`instructions.${stage} is required: write the assignment for the ${stage} agents (scope, acceptance criteria${stage === "testing" ? ", the commands or suites to run" : ""}).`);
    instructions[stage] = truncate(text, 4000);
  }
  const briefing = typeof raw.briefing === "string" ? raw.briefing.trim() : "";
  if (!briefing) {
    throw new Error(
      "`briefing` is required: tell the sub-agents what you learned about the repository (relevant modules/files, conventions, how to build and test, pitfalls).",
    );
  }
  const skills = nonEmpty(normalizePlanSkills(raw.skills, stages, repoSkills));
  return { stages, rationale: truncate(rationale, 2000), instructions, briefing: truncate(briefing, 6000), ...(skills ? { skills } : {}) };
}

const MAX_STAGE_SKILLS = 10;

/**
 * The planner's `skills`: for each of `keys` (its stages, or "review"), the repository skills that team's agents must
 * load. Names match the repository's skills case-insensitively and come back as the repository spells them; a key the
 * plan has no team for is ignored, an unknown name goes back to the planner.
 */
export function normalizePlanSkills(value: unknown, keys: readonly string[], known: readonly string[]): Record<string, string[]> {
  if (value === undefined || value === null || !known.length) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("`skills` must be an object: for each stage, the list of repository skills its agents must load.");
  }
  const byName = new Map(known.map((name) => [name.toLowerCase(), name]));
  const result: Record<string, string[]> = {};
  for (const [rawKey, rawNames] of Object.entries(value as Record<string, unknown>)) {
    const name = rawKey.trim().toLowerCase();
    const key = isReviewStage(name) ? "review" : stageNamed(name);
    if (!key || !keys.includes(key)) continue;
    const items = Array.isArray(rawNames) ? rawNames : typeof rawNames === "string" ? rawNames.split(/[,\s]+/) : [];
    const names: string[] = [];
    for (const item of items) {
      const skill = String(item ?? "").trim().replace(/^`+|`+$/g, "");
      if (!skill) continue;
      const canonical = byName.get(skill.toLowerCase());
      if (!canonical) {
        throw new Error(
          `skills.${key}: '${truncate(skill, 80)}' is not one of the repository's skills (${known.join(", ")}). Name repository skills only - the hub gives its own best-practice skills to the agents anyway - or leave the stage out of \`skills\`.`,
        );
      }
      if (!names.includes(canonical)) names.push(canonical);
    }
    result[key] = names.slice(0, MAX_STAGE_SKILLS);
  }
  return result;
}

/** The stages that name at least one skill, or undefined when none does. */
function nonEmpty(skills: Record<string, string[]>): Partial<Record<StageKind, string[]>> | undefined {
  const entries = Object.entries(skills).filter(([, names]) => names.length);
  return entries.length ? (Object.fromEntries(entries) as Partial<Record<StageKind, string[]>>) : undefined;
}

/**
 * The planner's `related_repos`: the other registered repositories (`candidates`) the request concerns, by name or id
 * (case-insensitive), as ids. The task's own repository (`ownId`) is left out; an unknown name goes back to the planner.
 */
export function normalizeRelatedRepos(value: unknown, candidates: readonly { id: string; name: string }[], ownId?: string): string[] {
  if (value === undefined || value === null || value === "") return [];
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\n]+/) : null;
  if (!items) throw new Error("`related_repos` must be a list of repository names from \"Other repositories in the hub\".");
  const ids: string[] = [];
  for (const item of items) {
    const name = String(item ?? "").trim().replace(/^`+|`+$/g, "").trim();
    if (!name || name.toLowerCase() === ownId?.toLowerCase()) continue;
    const repo = candidates.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase() || candidate.id.toLowerCase() === name.toLowerCase());
    if (!repo) {
      throw new Error(
        candidates.length
          ? `related_repos: '${truncate(name, 80)}' is not one of the other repositories registered in the hub (${candidates.map((candidate) => candidate.name).join(", ")}). Name them as listed, or leave \`related_repos\` out.`
          : "related_repos: no other repository is registered in the hub. Leave `related_repos` out.",
      );
    }
    if (repo.id !== ownId && !ids.includes(repo.id)) ids.push(repo.id);
  }
  return ids.slice(0, MAX_RELATED_REPOS);
}

/** The stage a planner means by a name ("code", "tests", "docs"...), if any. */
export function stageNamed(name: string): StageKind | undefined {
  return Object.hasOwn(STAGE_ALIASES, name) ? STAGE_ALIASES[name] : undefined;
}

/** Names a planner may use for the code review team. */
export function isReviewStage(name: string): boolean {
  return /^(?:(?:code|pr|pull request|merge request|mr)[\s_-]*)?review(?:ing)?$/.test(name.replace(/[\s_-]+/g, " "));
}

/** A plan for a code review: the review team alone, the change to review, and what the reviewers should focus on. */
function normalizeReviewPlan(raw: Record<string, unknown>, names: string[], repoSkills: readonly string[]): PlanSubmissionInput {
  if (names.some((name) => !isReviewStage(name))) {
    throw new Error(
      'A code review stands alone: when the request is to review an existing change (a pull request or a branch), submit stages ["review"] only - the reviewers read and judge the change; they do not change code or run tests. When the request is to make a change, leave review out (the coding team reviews its own work).',
    );
  }
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim() : "";
  if (!rationale) throw new Error("`rationale` is required: explain why these stages fit the request.");
  const target = typeof raw.review_target === "string" ? raw.review_target.trim() : "";
  if (!target) {
    throw new Error("`review_target` is required with the review stage: the pull request to review (#12 or its URL) or the branch, as the request names it.");
  }
  try {
    parseReviewTarget(target);
  } catch (error) {
    throw new Error(`review_target: ${errorMessage(error)}.`);
  }
  const base = typeof raw.review_base === "string" && raw.review_base.trim() ? raw.review_base.trim().replace(/^refs\/heads\//, "") : undefined;
  if (base && (/\s/.test(base) || base.startsWith("-"))) throw new Error("`review_base` must be a branch name, or omitted.");
  const given = (raw.instructions && typeof raw.instructions === "object" ? raw.instructions : {}) as Record<string, unknown>;
  const instructions = typeof given.review === "string" ? given.review.trim() : "";
  if (!instructions) throw new Error("instructions.review is required: tell the reviewers what to focus on (from the request), or ask for a full review.");
  const briefing = typeof raw.briefing === "string" ? raw.briefing.trim() : "";
  if (!briefing) {
    throw new Error("`briefing` is required: tell the reviewers what you learned about the repository (architecture, conventions, how it is built and tested).");
  }
  const skills = normalizePlanSkills(raw.skills, ["review"], repoSkills).review ?? [];
  return {
    stages: [],
    rationale: truncate(rationale, 2000),
    instructions: {},
    briefing: truncate(briefing, 6000),
    review: { target: truncate(target, 1000), ...(base ? { base } : {}), instructions: truncate(instructions, 4000), ...(skills.length ? { skills } : {}) },
  };
}

/** The request asks to review an existing change (not to address review feedback). */
const REVIEW_REQUEST = [
  /^\s*(?:please\s+|can you\s+|could you\s+)?(?:do\s+an?\s+|run\s+an?\s+)?(?:code[- ]?)?review\b/i,
  /\b(?:code[- ]?)?review(?:ing)?\b(?:\s+(?:of|on|for))?\s+(?:(?:the|this|that|my|our|a)\s+)?(?:pull request|merge request|pr|mr|branch|change|changes|commit|#\d|!\d|https?:\/\/)/i,
];
const ADDRESS_REVIEW_FEEDBACK = /\b(?:address|resolve|apply|fix|handle|respond to)\b[^.!?\n]{0,40}\breview\b[^.!?\n]{0,20}\b(?:comments?|feedback|findings|suggestions|notes)\b/i;
/** Verbs asking for changes: a request that wants changes besides (or instead of) a review is for the planner to judge. */
const EDIT_REQUEST = /\b(?:fix|implement|refactor|rewrite|apply|rename|remove|delete|modify|change|update|address|resolve)\b/i;

/**
 * A request to review a pull request or branch it names, or null. `direct`: it asks for nothing else (no changes),
 * so the manager can assign the two reviewers without planning.
 */
export function reviewRequestIn(description: string): { target: string; base?: string; direct: boolean } | null {
  if (!REVIEW_REQUEST.some((pattern) => pattern.test(description)) || ADDRESS_REVIEW_FEEDBACK.test(description)) return null;
  const found = reviewTargetIn(description);
  return found ? { ...found, direct: !EDIT_REQUEST.test(description) } : null;
}

/** The pull request (URL, #12, PR 12, !12) or branch a review request names, and the branch to compare with when it says so. */
export function reviewTargetIn(description: string): { target: string; base?: string } | null {
  const candidates = [
    ...[...description.matchAll(/https?:\/\/[^\s<>()'"`]+/gi)].map((match) => match[0].replace(/[.,;:!?]+$/, "")),
    ...[...description.matchAll(/(?:^|[\s(,:])([#!]\d{1,9})\b/g)].map((match) => match[1]!),
    // `(?:\s*[#!:])?\s*` rather than `\s*[#!:]?\s*`: the same matches, but linear in a long run of spaces (requests have no length limit).
    ...[...description.matchAll(/\b(?:pull request|merge request|PR|MR)(?:\s*[#!:])?\s*(\d{1,9})\b/gi)].map((match) => `#${match[1]}`),
  ];
  const pr = candidates.find((candidate) => {
    try {
      return parseReviewTarget(candidate).kind === "pr";
    } catch {
      return false;
    }
  });
  const base = /\b(?:against|into|onto|versus|vs\.?)\s+(?:the\s+)?[`'"]?([\w./-]*[\w/-])[`'"]?/i.exec(description)?.[1];
  const branch = /\bbranch\s+[`'"]?([\w./-]*[\w/-])[`'"]?/i.exec(description)?.[1];
  const target = pr ?? branch;
  if (!target) return null;
  return { target, ...(base && base !== target && !/^(the|main branch|default)$/i.test(base) ? { base } : {}) };
}

/** Plan derived from keywords in the request, used when the planner never submits one. */
export function heuristicPlan(description: string): PlanSubmissionInput {
  if (REVIEW_REQUEST.some((pattern) => pattern.test(description)) && !ADDRESS_REVIEW_FEEDBACK.test(description)) {
    const found = reviewTargetIn(description);
    if (!found) {
      throw new Error(
        "The request asks for a code review but names no pull request or branch to review. Create a Code review task and enter the pull request (number or URL) or the branch, or name it in the request.",
      );
    }
    return {
      stages: [],
      rationale: `The planner did not submit a plan; the request asks to review ${found.target}, so the hub assigned the code review team.`,
      instructions: {},
      review: { target: found.target, ...(found.base ? { base: found.base } : {}) },
    };
  }
  const text = description.toLowerCase();
  const stages = new Set<StageKind>();
  if (/\b(design|architecture|architect|proposal|rfc|adr)\b/.test(text)) stages.add("design");
  if (/\b(implement|add|fix|refactor|build|create|change|update|support|bug|feature|code)\b/.test(text)) stages.add("coding");
  if (/\b(tests?|testing|automation|verify|verification|regression|e2e)\b/.test(text)) stages.add("testing");
  if (/\b(document|documentation|docs|readme|guide|runbook|manual|tutorial)\b/.test(text)) stages.add("document");
  if (!stages.size) stages.add("coding");
  return {
    stages: STAGE_ORDER.filter((stage) => stages.has(stage)),
    rationale: "The planner did not submit a plan, so the hub chose the stages from keywords in the request.",
    instructions: {},
  };
}
