import { describeStandardsSource } from "../standards.ts";
import type { CodingStandards, RetroCandidate, RetroCategory, RetroTarget, Task, TaskRetro } from "../types.ts";
import { HttpError, truncate } from "../util.ts";
import { evidenceLine } from "./report.ts";

/**
 * A retrospective's proposals as a folder an agent can apply: those for the repository (its agent setup and its CI),
 * or those for Agent Hub itself. It holds the agent's instructions with the proposals in full (APPLY.md, which also
 * works pasted into a chat or an Agent Hub task), a README for the person, the proposals as JSON for tools, and a
 * .gitignore that keeps the folder out of git when it is extracted into a checkout.
 */
export type RetroLevel = "repo" | "hub";
export const RETRO_LEVELS: readonly RetroLevel[] = ["repo", "hub"];
/** The format of proposals.json, for tools that read it. */
export const RETRO_BUNDLE_FORMAT = "agent-hub-retro-proposals/1";

const LEVEL_TARGETS: Record<RetroLevel, readonly RetroTarget[]> = { repo: ["repo", "ci"], hub: ["hub"] };
const LEVEL_NAMES: Record<RetroLevel, string> = { repo: "the repository or its CI", hub: "Agent Hub" };
const LEVEL_FOLDERS: Record<RetroLevel, string> = { repo: "repository", hub: "agent-hub" };
const TARGET_NAMES: Record<RetroTarget, string> = { repo: "the repository's agent setup", ci: "the repository's CI", hub: "Agent Hub" };
const CATEGORY_NAMES: Record<RetroCategory, string> = {
  navigation: "navigation",
  checks: "automated checks",
  standards: "coding standards",
  "always-loaded": "always-loaded text",
  "tool-economy": "tool economy",
  "no-op": "rule without effect",
  "info-access": "information access",
};

export interface RetroBundle {
  /** The zip's name, e.g. T-012-retro-repository.zip. */
  fileName: string;
  /** The folder the files are in. */
  folder: string;
  files: Array<{ path: string; content: string }>;
}

export const isRetroLevel = (value: unknown): value is RetroLevel => RETRO_LEVELS.includes(value as RetroLevel);

/** The level's proposals, in the retrospective's order (a record from another hub may hold anything). */
function proposalsOf(retro: TaskRetro, level: RetroLevel): RetroCandidate[] {
  const candidates = Array.isArray(retro.candidates) ? retro.candidates : [];
  return candidates.filter((candidate) => candidate && typeof candidate === "object" && LEVEL_TARGETS[level].includes(candidate.target));
}

/**
 * The proposals of a level to download: the ones named (`"R1,R3"` or a list), all of that level; by default those the
 * user neither deferred nor rejected.
 */
export function pickProposals(retro: TaskRetro, level: RetroLevel, wanted: unknown): RetroCandidate[] {
  const proposals = proposalsOf(retro, level);
  if (!proposals.length) throw new HttpError(409, `The retrospective has no proposals for ${LEVEL_NAMES[level]}`);
  let ids: string[] = [];
  if (wanted !== undefined && wanted !== null) {
    const items = Array.isArray(wanted) ? wanted : typeof wanted === "string" ? wanted.split(/[\s,]+/) : null;
    if (!items || items.some((item) => typeof item !== "string")) throw new HttpError(400, "'proposals' must name proposals, e.g. R1,R3");
    ids = [...new Set((items as string[]).map((item) => item.trim().toUpperCase()).filter(Boolean))];
  }
  if (!ids.length) {
    const open = proposals.filter((candidate) => candidate.decision !== "deferred" && candidate.decision !== "rejected");
    if (!open.length) throw new HttpError(409, `Every proposal for ${LEVEL_NAMES[level]} was deferred or rejected: name the ones to download`);
    return open;
  }
  const others = Array.isArray(retro.candidates) ? retro.candidates : [];
  for (const id of ids) {
    if (proposals.some((candidate) => String(candidate.id).toUpperCase() === id)) continue;
    const other = others.find((candidate) => String(candidate?.id).toUpperCase() === id);
    if (other) throw new HttpError(400, `${other.id} is a proposal for ${other.target === "hub" ? LEVEL_NAMES.hub : LEVEL_NAMES.repo}, not for ${LEVEL_NAMES[level]}`);
    throw new HttpError(404, `The retrospective has no proposal ${truncate(id, 40)}`);
  }
  return proposals.filter((candidate) => ids.includes(String(candidate.id).toUpperCase()));
}

/** The files of the level's folder for the proposals picked. `onTodoList`: a to-do of that id is still on the list. */
export function retroBundle(
  task: Pick<Task, "id" | "title" | "repoName">,
  retro: TaskRetro,
  level: RetroLevel,
  picked: readonly RetroCandidate[],
  onTodoList: (todoId: string) => boolean = () => false,
): RetroBundle {
  const folder = `${String(task.id).replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "task"}-retro-${LEVEL_FOLDERS[level]}`;
  const leftOut = proposalsOf(retro, level).filter((candidate) => !picked.includes(candidate));
  const context: BundleContext = { task, retro, level, folder, picked, leftOut, onTodoList };
  const file = (name: string, content: string) => ({ path: `${folder}/${name}`, content });
  return {
    fileName: `${folder}.zip`,
    folder,
    files: [
      file("README.md", readme(context)),
      file("APPLY.md", applyInstructions(context)),
      file("proposals.json", `${JSON.stringify(proposalsJson(context), null, 2)}\n`),
      file(".gitignore", "# Keeps this folder out of git: delete it once the proposals are applied.\n*\n"),
    ],
  };
}

interface BundleContext {
  task: Pick<Task, "id" | "title" | "repoName">;
  retro: TaskRetro;
  level: RetroLevel;
  folder: string;
  picked: readonly RetroCandidate[];
  leftOut: readonly RetroCandidate[];
  onTodoList: (todoId: string) => boolean;
}

const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
/** A name for a value of a record another hub may have sent: its label when it is one of ours, else the value itself. */
const nameOf = (names: Record<string, string>, value: unknown) => (typeof value === "string" && Object.hasOwn(names, value) ? names[value]! : oneLine(value));

/** Inline code that survives backticks in the text. */
function code(value: unknown): string {
  const text = oneLine(value);
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Markdown placed under a level-3 heading: its own headings move three levels down, so the outline stays intact. */
function nested(markdown: unknown): string {
  let fence = "";
  return String(markdown ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) fence = fence ? "" : marker;
      const heading = fence ? null : /^(#{1,6})(\s.*)$/.exec(line);
      return heading ? `${"#".repeat(Math.min(6, heading[1]!.length + 3))}${heading[2]}` : line;
    })
    .join("\n");
}

const quote = (markdown: unknown) =>
  String(markdown ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

const decisionOf = (candidate: RetroCandidate) => (candidate.decision ? oneLine(candidate.decision) : "undecided");

const proposalLine = (candidate: RetroCandidate) =>
  `- ${oneLine(candidate.id)} (${oneLine(candidate.severity)}) ${oneLine(candidate.title)} - ${code(candidate.artifact)} - ${decisionOf(candidate)}`;

function readme({ task, retro, level, folder, picked, leftOut }: BundleContext): string {
  const repo = oneLine(task.repoName);
  const finished = retro.finishedAt ? ` (${String(retro.finishedAt).slice(0, 10)}, ${oneLine(retro.model)})` : "";
  const lines = [
    `# ${task.id} retrospective: proposals for ${level === "hub" ? "Agent Hub" : `${repo} (its agent setup and CI)`}`,
    "",
    `Agent Hub's retrospective of task ${task.id} "${oneLine(task.title)}" on ${repo}${finished} looked back on how its agents worked and proposed changes to their environment. This folder holds the ${picked.length === 1 ? "proposal" : `${picked.length} proposals`} you picked for ${level === "hub" ? "Agent Hub itself: its skills, the prompts it gives each role, its tools and workflow" : "the repository's agent setup and its CI"}:`,
    "",
    ...picked.map(proposalLine),
  ];
  if (leftOut.length) lines.push("", `Left out: ${leftOut.map((candidate) => `${oneLine(candidate.id)} (${decisionOf(candidate)})`).join(", ")}.`);
  if (retro.summary) lines.push("", "The retrospective's summary:", "", quote(retro.summary));
  lines.push(
    "",
    "## Have an agent apply them",
    "",
    `- **In your editor or the Copilot CLI:** extract the zip into the root of your checkout of ${level === "hub" ? "Agent Hub's repository" : repo}. It holds one folder, \`${folder}\`, whose \`.gitignore\` keeps it out of commits. Then ask the agent:`,
    "",
    `  > Apply the proposals in \`${folder}/APPLY.md\`.`,
    "",
    level === "hub"
      ? "- **With Agent Hub:** create a task on the repository that holds Agent Hub (register it on the Repositories page first) and paste the contents of `APPLY.md` as its request."
      : `- **With Agent Hub:** create a task on ${repo} and paste the contents of \`APPLY.md\` as its request.`,
    "",
    "The proposals are suggestions you picked, not orders: review the changes before you merge them, then delete this folder.",
    "",
    "## Files",
    "",
    "- `APPLY.md` - the agent's instructions, with the proposals in full",
    `- \`proposals.json\` - the same proposals for tools (format \`${RETRO_BUNDLE_FORMAT}\`)`,
    "- `.gitignore` - keeps this folder out of git",
  );
  return `${lines.join("\n")}\n`;
}

function applyInstructions(context: BundleContext): string {
  const { task, retro, level, picked } = context;
  const repo = oneLine(task.repoName);
  const hub = level === "hub";
  const sha = String(retro.sha ?? "");
  const lines = [
    hub ? "# Apply the retrospective's proposals to Agent Hub" : `# Apply the retrospective's proposals to ${repo}`,
    "",
    `Agent Hub's retrospective of task ${task.id} ("${oneLine(task.title)}"${hub ? `, on the repository ${repo}` : ""}) looked back on how its agents worked and proposed changes to their environment. ${
      picked.length === 1 ? "The proposal below changes" : `The ${picked.length} proposals below change`
    } ${hub ? "**Agent Hub itself** (its skills, the prompts it gives each role, its tools and workflow)" : `**the agent setup and the CI of the repository ${repo}**`}; the user picked ${
      picked.length === 1 ? "it" : "them"
    } for you to apply.`,
    "",
    hub
      ? "Paths are relative to the Agent Hub folder: the one holding its `package.json` (`copilot-agent-hub`), `agent-hub/` in its repository."
      : `Paths are relative to the repository's root.${sha ? ` The retrospective read the repository at commit \`${sha}\`.` : ""}`,
    "",
    "## How to work",
    "",
    `1. Work in a checkout of ${hub ? "Agent Hub's repository" : repo}, on a branch of its own.`,
    "2. Take the proposals in order (most severe first). For each one:",
    `   1. Read the proposal, the file it changes and the files it names.${
      hub ? " In `src/agents`, `prompts.ts` holds the system and turn prompts, `reviewPrompts.ts` the code review's, `tools.ts` the submit tools; `skills/<name>/SKILL.md` are the best-practice skills." : ""
    }`,
    hub || !/^[0-9a-f]{7,40}$/i.test(sha)
      ? "   2. If what it asks for is already there, or the files have moved on so that it no longer fits, skip it and say why."
      : `   2. Check whether the file changed since the retrospective read it: \`git log --oneline ${sha.slice(0, 10)}..HEAD -- <file>\`. If what the proposal asks for is already there, or it no longer fits, skip it and say why.`,
    "   3. Make the change the proposal describes - no more - in the style of the file around it. A file it creates must be wired in where agents will load it, as the proposal says.",
    "3. Follow these rules:",
    "   - **One rule, one home.** Point to an existing rule instead of copying it.",
    hub
      ? "   - **Keep always-loaded text small.** The system prompts and the skills every agent loads hold pointers, not manuals: keep to each proposal's net line change."
      : "   - **Keep always-loaded text small.** Instruction files and agent profiles hold pointers, not manuals: keep to each proposal's net line change.",
    hub
      ? "   - **Prefer checks.** What the hub can check or enforce in code beats more prompt text."
      : "   - **Prefer checks.** A mechanical rule becomes an analyzer rule, a test or a CI step, not prose.",
    ...(hub ? [] : ["   - **Coding standards go where the code reviewer loads them** (see below): a rule anywhere else has no effect."]),
    "   - **Delete only with the proof the proposal gives** that the rule had no effect.",
    ...(hub ? ["   - **Keep the docs true:** update `README.md` where a change alters what the hub does."] : []),
    hub
      ? "4. Validate in the Agent Hub folder: `npm run typecheck`, the tests that cover the change (`node --test test/<file>.test.ts`), then `npm test`."
      : "4. Validate: where you changed code, checks or CI, build and run the tests the way the repository's instructions say; re-read the steering text you changed for contradictions and broken references.",
    "5. Report, for each proposal: applied, adapted (how and why) or skipped (why); and the net change in lines of steering text.",
    "",
    "If this file sits in a folder of the checkout, do not commit that folder (its `.gitignore` keeps it out of git); delete it when you are done.",
  ];
  if (!hub) lines.push(...standardsSection(retro.standards));
  lines.push("", "## The proposals");
  for (const candidate of picked) lines.push("", ...proposalSection(candidate, context));
  return `${lines.join("\n")}\n`;
}

function standardsSection(standards: CodingStandards | undefined): string[] {
  const locations = (Array.isArray(standards?.locations) ? standards.locations : []).filter((location) => location && typeof location.path === "string");
  if (!standards || !locations.length) {
    return ["", "## Where this repository keeps its coding standards", "", "Agent Hub did not record them: the code reviewer's agent profile, its skills and the instruction files say where its rules are."];
  }
  const lines = ["", "## Where this repository keeps its coding standards", "", `Found by Agent Hub: ${describeStandardsSource(standards)}.`, ""];
  for (const location of locations) {
    const status = !location.exists
      ? " - not in the repository yet: create it only if a proposal says so"
      : location.generated
        ? " - generated: check it for duplicates; change what generates it, not the file"
        : "";
    lines.push(`- ${code(`${location.path}${location.kind === "folder" ? "/" : ""}`)}${location.skill ? ` (skill ${code(location.skill)})` : ""}${location.description ? ` - ${oneLine(location.description)}` : ""}${status}`);
  }
  const instructions = Array.isArray(standards.reviewerInstructions) ? standards.reviewerInstructions : [];
  if (instructions.length) lines.push(`- The code reviewer also loads these instruction files: ${instructions.map(code).join(", ")}`);
  return lines;
}

function proposalSection(candidate: RetroCandidate, { onTodoList }: BundleContext): string[] {
  const facts = [
    `- **Change:** ${code(candidate.artifact)} (${nameOf(TARGET_NAMES, candidate.target)})`,
    `- **Kind:** ${nameOf(CATEGORY_NAMES, candidate.category)} · ${oneLine(candidate.fixType)} · ${oneLine(candidate.severity)} severity`,
  ];
  if (typeof candidate.netLines === "number") facts.push(`- **Net change:** ${candidate.netLines > 0 ? "+" : ""}${candidate.netLines} lines of steering text`);
  if (candidate.dedupe) facts.push(`- **Related:** ${oneLine(candidate.dedupe)}`);
  facts.push(`- **The user's decision:** ${decisionOf(candidate)}`);
  if (candidate.todoId && onTodoList(candidate.todoId)) facts.push(`- **Also on Agent Hub's to-do list** as ${candidate.todoId}: make the change once.`);
  const evidence = (Array.isArray(candidate.evidence) ? candidate.evidence : []).filter((ref) => ref && typeof ref === "object");
  return [
    `### ${oneLine(candidate.id)} · ${oneLine(candidate.title)}`,
    "",
    ...facts,
    "",
    nested(candidate.proposal),
    "",
    `**Expected effect:** ${oneLine(candidate.expectedEffect)}`,
    ...(evidence.length ? ["", "**Evidence** (from the task's record):", "", ...evidence.map((ref) => `- ${oneLine(evidenceLine(ref))}`)] : []),
  ];
}

function proposalsJson({ task, retro, level, picked, leftOut, onTodoList }: BundleContext): Record<string, unknown> {
  const standards = retro.standards;
  return {
    format: RETRO_BUNDLE_FORMAT,
    level,
    task: { id: task.id, title: task.title, repository: task.repoName },
    retrospective: {
      ...(retro.finishedAt ? { finishedAt: retro.finishedAt } : {}),
      model: retro.model,
      commit: retro.sha,
      ...(retro.summary ? { summary: retro.summary } : {}),
    },
    ...(level === "repo" && standards
      ? {
          codingStandards: {
            source: standards.source,
            ...(standards.via?.length ? { via: standards.via } : {}),
            locations: standards.locations,
            ...(standards.reviewerInstructions?.length ? { reviewerInstructions: standards.reviewerInstructions } : {}),
          },
        }
      : {}),
    proposals: picked.map((candidate) => ({
      id: candidate.id,
      severity: candidate.severity,
      category: candidate.category,
      target: candidate.target,
      fixType: candidate.fixType,
      artifact: candidate.artifact,
      title: candidate.title,
      proposal: candidate.proposal,
      expectedEffect: candidate.expectedEffect,
      ...(typeof candidate.netLines === "number" ? { netLines: candidate.netLines } : {}),
      ...(candidate.dedupe ? { related: candidate.dedupe } : {}),
      evidence: (Array.isArray(candidate.evidence) ? candidate.evidence : []).map((ref) => ({
        ...(ref?.role ? { agent: ref.role } : {}),
        ...(ref?.task ? { task: ref.task } : {}),
        ...(ref?.seq ? { event: ref.seq } : {}),
        note: ref?.note,
      })),
      decision: decisionOf(candidate),
      ...(candidate.todoId && onTodoList(candidate.todoId) ? { todo: candidate.todoId } : {}),
    })),
    ...(leftOut.length ? { leftOut: leftOut.map((candidate) => ({ id: candidate.id, title: candidate.title, decision: decisionOf(candidate) })) } : {}),
  };
}
