import type { RetroSubmissionInput } from "../agents/driver.ts";
import { describeStandardsSource, isStandardsHome } from "../standards.ts";
import {
  RETRO_CATEGORIES,
  RETRO_FIX_TYPES,
  RETRO_SEVERITIES,
  RETRO_TARGETS,
  ROLE_LABELS,
  type AgentRole,
  type CodingStandards,
  type RetroCandidate,
  type RetroCategory,
  type RetroEvidenceRef,
  type RetroFixType,
  type RetroSeverity,
  type RetroTarget,
  type Task,
  type TaskRetro,
} from "../types.ts";
import { truncate } from "../util.ts";

/** The most proposals one retrospective keeps: a person triages them, so fewer, better ones beat a long list. */
export const MAX_RETRO_CANDIDATES = 12;
const MAX_EVIDENCE = 8;

const SEVERITIES: Record<string, RetroSeverity> = {
  high: "high",
  critical: "high",
  blocker: "high",
  major: "high",
  medium: "medium",
  moderate: "medium",
  low: "low",
  minor: "low",
  nit: "low",
};
const CATEGORIES: Record<string, RetroCategory> = {
  navigation: "navigation",
  checks: "checks",
  check: "checks",
  "automated-checks": "checks",
  standards: "standards",
  standard: "standards",
  "coding-standards": "standards",
  "always-loaded": "always-loaded",
  "always-loaded-size": "always-loaded",
  "agents.md": "always-loaded",
  "global-agents.md": "always-loaded",
  "tool-economy": "tool-economy",
  tools: "tool-economy",
  "no-op": "no-op",
  "no-ops": "no-op",
  noop: "no-op",
  "info-access": "info-access",
  "information-access": "info-access",
  access: "info-access",
};
const TARGETS: Record<string, RetroTarget> = {
  repo: "repo",
  repository: "repo",
  ci: "ci",
  pipeline: "ci",
  pipelines: "ci",
  hub: "hub",
  "agent-hub": "hub",
  "copilot-agent-hub": "hub",
};
const FIX_TYPES: Record<string, RetroFixType> = {
  check: "check",
  analyzer: "check",
  test: "check",
  rule: "rule",
  pointer: "pointer",
  delete: "delete",
  deletion: "delete",
  remove: "delete",
  access: "access",
  script: "script",
};
const ROLES = new Map<string, AgentRole>(
  (Object.keys(ROLE_LABELS) as AgentRole[]).flatMap((role): Array<[string, AgentRole]> => [
    [role, role],
    [ROLE_LABELS[role].toLowerCase().replace(/\s+/g, "-"), role],
  ]),
);

const key = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");

function choice<T extends string>(value: unknown, names: Record<string, T>, allowed: readonly T[], field: string): T {
  const raw = key(value);
  // "repo:Compute-IaaS-VMAgent" names the repository; the target is the repository.
  const found = names[raw] ?? names[raw.split(":")[0]!];
  if (!found) throw new Error(`${field}: '${truncate(String(value ?? ""), 60)}' is not one of ${allowed.join(", ")}.`);
  return found;
}

function text(value: unknown, field: string, max: number, required = true): string {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result && required) throw new Error(`${field} is required.`);
  return truncate(result, max);
}

export interface RetroCheckOptions {
  /** The other tasks of the repository whose review comments the evidence showed: evidence may cite them. */
  history?: readonly string[];
  /** Where the repository keeps its coding standards: a rule for a coding standard must go there. */
  standards?: CodingStandards;
}

/**
 * Validates the retro agent's `submit_retro`: every candidate needs its target, category, fix type, file, title,
 * proposal, evidence (event numbers of this task, or other tasks of the evidence's history) and expected effect, and a
 * coding-standards rule must go where the code reviewer loads it. Errors go back to the agent to fix. The candidates
 * come back ranked by severity (the agent's order within a severity) and numbered R1, R2, ...
 */
export function normalizeRetro(
  input: unknown,
  task: Pick<Task, "lastSeq"> & { id?: string },
  options: RetroCheckOptions = {},
): { summary: string; candidates: RetroCandidate[] } {
  const raw = (input ?? {}) as Partial<Record<keyof RetroSubmissionInput, unknown>>;
  const summary = text(raw.summary, "`summary`", 4000);
  if (!Array.isArray(raw.candidates)) throw new Error("`candidates` must be an array (empty when nothing is worth changing).");
  if (raw.candidates.length > MAX_RETRO_CANDIDATES) {
    throw new Error(`Submit at most ${MAX_RETRO_CANDIDATES} candidates: keep the ones with the strongest evidence and the largest effect.`);
  }
  const history = new Map((options.history ?? []).map((id) => [id.toLowerCase(), id]));
  const candidates = raw.candidates.map((item, index): Omit<RetroCandidate, "id"> => {
    const field = `candidates[${index}]`;
    const candidate = (item ?? {}) as Record<string, unknown>;
    if (!Array.isArray(candidate.evidence) || !candidate.evidence.length) {
      throw new Error(`${field}.evidence is required: cite what the proposal is based on (event numbers, stage rounds, comment IDs).`);
    }
    const evidence = candidate.evidence.slice(0, MAX_EVIDENCE).map((entry, at): RetroEvidenceRef => {
      const ref = (entry ?? {}) as Record<string, unknown>;
      const note = text(ref.note, `${field}.evidence[${at}].note`, 500);
      const taskValue = typeof ref.task === "string" ? ref.task.trim() : "";
      let other: string | undefined;
      if (taskValue && taskValue.toLowerCase() !== task.id?.toLowerCase()) {
        other = history.get(taskValue.toLowerCase());
        if (!other) {
          throw new Error(
            `${field}.evidence[${at}].task: ${truncate(taskValue, 40)} is not a task of the evidence${history.size ? ` (other tasks: ${[...history.values()].join(", ")})` : " (it shows no other tasks)"}. Cite one of those, or omit it for this task.`,
          );
        }
      }
      const seqValue = ref.event_seq ?? ref.seq;
      let seq: number | undefined;
      if (seqValue !== undefined && seqValue !== null && seqValue !== "") {
        if (other) throw new Error(`${field}.evidence[${at}].event_seq: the evidence has no events of ${other}; cite its comment IDs in the note instead.`);
        seq = Number(String(seqValue).replace(/^#/, ""));
        if (!Number.isInteger(seq) || seq < 1 || seq > task.lastSeq) {
          throw new Error(`${field}.evidence[${at}].event_seq: ${String(seqValue)} is not an event of this task (its events are #1 to #${task.lastSeq}). Cite an event number from the evidence, or omit it.`);
        }
      }
      const role = ROLES.get(key(ref.agent ?? ref.role));
      return { ...(role ? { role } : {}), ...(other ? { task: other } : {}), ...(seq !== undefined ? { seq } : {}), note };
    });
    const netLines = candidate.net_lines === undefined || candidate.net_lines === null || candidate.net_lines === "" ? undefined : Number(candidate.net_lines);
    if (netLines !== undefined && !Number.isInteger(netLines)) throw new Error(`${field}.net_lines must be a whole number (negative when the text shrinks).`);
    const dedupe = text(candidate.dedupe, `${field}.dedupe`, 300, false);
    const category = choice(candidate.category, CATEGORIES, RETRO_CATEGORIES, `${field}.category`);
    const target = choice(candidate.target, TARGETS, RETRO_TARGETS, `${field}.target`);
    const fixType = choice(candidate.fix_type ?? candidate.fixType, FIX_TYPES, RETRO_FIX_TYPES, `${field}.fix_type`);
    const artifact = text(candidate.artifact, `${field}.artifact`, 300);
    const standards = options.standards;
    // A coding standard the code reviewer does not load has no effect (design T-041).
    if (standards && category === "standards" && target === "repo" && fixType === "rule" && !isStandardsHome(standards, artifact)) {
      throw new Error(`${field}.artifact: ${truncate(artifact, 120)} is not where the code reviewer loads its coding standards, so a rule there would have no effect. ${homesHint(standards)}`);
    }
    return {
      severity: choice(candidate.severity, SEVERITIES, RETRO_SEVERITIES, `${field}.severity`),
      category,
      target,
      fixType,
      artifact,
      title: text(candidate.title, `${field}.title`, 160),
      proposal: text(candidate.proposal, `${field}.proposal`, 4000),
      evidence,
      expectedEffect: text(candidate.expected_effect ?? candidate.expectedEffect, `${field}.expected_effect`, 500),
      ...(netLines !== undefined ? { netLines } : {}),
      ...(dedupe ? { dedupe } : {}),
    };
  });
  const ranked = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => RETRO_SEVERITIES.indexOf(a.candidate.severity) - RETRO_SEVERITIES.indexOf(b.candidate.severity) || a.index - b.index)
    .map(({ candidate }, index) => ({ id: `R${index + 1}`, ...candidate }));
  return { summary, candidates: ranked };
}

const TARGET_NAMES: Record<RetroTarget, string> = { repo: "the repository's agent setup", ci: "the repository's CI", hub: "Agent Hub" };
const SECTIONS: ReadonlyArray<readonly [RetroTarget, string]> = [
  ["repo", "Repository"],
  ["ci", "CI checks"],
  ["hub", "Agent Hub"],
];

/** One piece of evidence, in a line (it tolerates a record another hub's Data sync sent with fields missing). */
export const evidenceLine = (ref: RetroEvidenceRef) => {
  const where = [ref.task ? `task ${ref.task}` : "", ref.seq ? `event #${ref.seq}` : ""].filter(Boolean).join(", ");
  return `${(ref.role && Object.hasOwn(ROLE_LABELS, ref.role) && ROLE_LABELS[ref.role]) || "Task"}${where ? ` (${where})` : ""}: ${String(ref.note ?? "")}`;
};

/** Where a coding-standards rule may go, for the retro agent to fix a proposal aimed elsewhere. */
function homesHint(standards: CodingStandards): string {
  const homes = standards.locations.filter((location) => !location.generated).map((location) => `${location.path}${location.kind === "folder" ? "/" : ""}`);
  if (standards.source === "reviewer-profile") homes.push(...(standards.via ?? []));
  homes.push(...(standards.reviewerInstructions ?? []));
  const list = [...new Set(homes)];
  return [
    list.length ? `Put the rule in one of: ${list.slice(0, 12).join(", ")}${list.length > 12 ? ", …" : ""} (or a file in one of their folders or skills).` : "",
    "A mechanical rule is a check (fix_type check); a new file the reviewer should load is a pointer proposal (fix_type pointer) that names the pointer which makes it load the file.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The retrospective as Markdown: for the clipboard, and for chats about the task. */
export function retroMarkdown(task: Pick<Task, "id" | "title" | "repoName">, retro: TaskRetro): string {
  const lines = [
    `# Retrospective of ${task.id}: ${task.title}`,
    "",
    `${retro.status === "done" ? "Finished" : retro.status} ${retro.finishedAt ?? retro.startedAt} · model ${retro.model} · ${task.repoName} at ${retro.sha.slice(0, 10)}`,
  ];
  if (retro.summary) lines.push("", retro.summary);
  if (retro.error) lines.push("", `Error: ${retro.error}`);
  const metrics = retro.metrics;
  if (metrics) {
    lines.push(
      "",
      "## The run in numbers",
      "",
      `- ${metrics.rounds} round(s); ${metrics.changesRequested} review(s) asked for changes; ${metrics.reviewComments} review comment(s)`,
      `- ${metrics.testRuns} test run(s); failing unit tests went back ${metrics.unitTestFixes} time(s)`,
      `- ${metrics.toolCalls} tool call(s), ${metrics.failedToolCalls} failed; ${metrics.recoveries} recovery(ies); ${metrics.warnings} warning(s), ${metrics.errors} error(s)`,
      `- ${metrics.tokens} tokens, ${metrics.premiumRequests} premium request(s); ${metrics.changeRequests} change request(s) from the user`,
    );
  }
  for (const [target, title] of SECTIONS) {
    const candidates = retro.candidates.filter((candidate) => candidate.target === target);
    if (!candidates.length) continue;
    lines.push("", `## ${title}`);
    for (const candidate of candidates) {
      const net = candidate.netLines === undefined ? "" : ` · net ${candidate.netLines > 0 ? "+" : ""}${candidate.netLines} lines`;
      const decision = candidate.decision ? ` · ${candidate.decision}${candidate.todoId ? ` (${candidate.todoId})` : ""}` : "";
      lines.push(
        "",
        `### ${candidate.id}: ${candidate.title}`,
        "",
        `${candidate.severity} · ${candidate.category} · ${candidate.fixType} · \`${candidate.artifact}\`${net}${decision}`,
        "",
        candidate.proposal,
        "",
        `Expected effect: ${candidate.expectedEffect}`,
        ...(candidate.dedupe ? [`Related: ${candidate.dedupe}`] : []),
        "",
        "Evidence:",
        ...candidate.evidence.map((ref) => `- ${evidenceLine(ref)}`),
      );
    }
  }
  if (retro.status === "done" && !retro.candidates.length) lines.push("", "No proposals: nothing in this run was worth changing.");
  if (retro.gaps.length) lines.push("", "## Gaps in the evidence", "", ...retro.gaps.map((gap) => `- ${gap}`));
  return lines.join("\n");
}

/** A to-do for a proposal: for the task's repository (CI included), or with no repository for Agent Hub's own. */
export function retroTodo(
  task: Pick<Task, "id" | "repoId" | "repoName">,
  candidate: RetroCandidate,
  standards?: CodingStandards,
): { title: string; description: string; repoId?: string } {
  const evidence = candidate.evidence.map((ref) => `  - ${evidenceLine(ref)}`);
  return {
    title: truncate(candidate.title, 200),
    description: [
      candidate.proposal,
      "",
      `- Change: \`${candidate.artifact}\` in ${candidate.target === "hub" ? TARGET_NAMES.hub : `${TARGET_NAMES[candidate.target]} (${task.repoName})`}`,
      `- Expected effect: ${candidate.expectedEffect}`,
      ...(candidate.netLines !== undefined ? [`- Net change: ${candidate.netLines > 0 ? "+" : ""}${candidate.netLines} lines of steering text`] : []),
      ...(candidate.dedupe ? [`- Related: ${candidate.dedupe}`] : []),
      ...(candidate.category === "standards" && candidate.target === "repo" && standards
        ? [`- Coding standards: ${describeStandardsSource(standards)}. A rule the code reviewer does not load has no effect.`]
        : []),
      `- Evidence from task ${task.id}:`,
      ...evidence,
      "",
      `From the retrospective of ${task.id} (${candidate.id}: ${candidate.severity} severity, ${candidate.category}, ${candidate.fixType}).`,
    ].join("\n"),
    ...(candidate.target === "hub" ? {} : { repoId: task.repoId }),
  };
}
