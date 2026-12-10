import { describeStandardsSource } from "../standards.ts";
import type { CodingStandards, Task } from "../types.ts";
import { truncate } from "../util.ts";
import type { RetroEvidence } from "./evidence.ts";

/** Where the retrospective agent works and what else it may read. */
export interface RetroEnvironment {
  worktree: string;
  repoName: string;
  sha: string;
  /** The hub's best-practice skills. */
  hubSkillsDir?: string;
  /** The hub's agent prompts and docs (read-only), for proposals to the hub. */
  hubReadRoots: readonly string[];
  /** Where the repository keeps the coding standards its code reviewer applies. */
  standards?: CodingStandards;
}

/** The serialized evidence stays well inside a model's context window; past this it is cut, and the cut is a gap. */
const MAX_BUNDLE_CHARS = 80_000;

/** The retro agent's instructions: its sandbox, then the hub's retro skill (inlined: no other agent can load it). */
export function retroSystemPrompt(skill: string, env: RetroEnvironment): string {
  return [
    "You are the RETROSPECTIVE agent of Copilot Agent Hub. The user asked you to look back on one finished task and propose changes to the agents' environment. You are not part of the task: you change nothing, and nobody answers questions during your turn.",
    "",
    "Environment:",
    `- Working directory: ${env.worktree} - a plain copy of the files of the repository ${env.repoName} at ${env.sha.slice(0, 10)}, the commit the task started from. It has no git history: what the evidence says about the task's changes is all there is of them.`,
    `- You may also read ${[env.hubSkillsDir ? `the hub's skills (${env.hubSkillsDir})` : "", env.hubReadRoots.length ? `the hub's agent prompts and docs (${env.hubReadRoots.join(", ")})` : ""].filter(Boolean).join(" and ") || "nothing else"}.`,
    "- Read with the view, grep and glob tools. You run no commands (there is no shell) and have no web or MCP tools; the hub's task data, the agents' session logs and every other folder are off limits, and the hub refuses reads that reach them.",
    ...(env.hubSkillsDir ? ["- Load the `technical-writing` skill (skill tool) for the prose of your proposals."] : []),
    "",
    "Follow the hub's retro skill:",
    "",
    "<retro_skill>",
    skill.trim(),
    "</retro_skill>",
    "",
    "Finish by calling `submit_retro` exactly once. Never end your turn without calling it.",
  ].join("\n");
}

/** The retro agent's assignment: the hub's sanitized evidence, the repository's agent setup, and what to submit. */
export function retroPrompt(task: Pick<Task, "id">, evidence: RetroEvidence, setup: Record<string, unknown>, env: RetroEnvironment): string {
  let bundle = JSON.stringify(evidence.bundle, null, 1);
  const gaps = [...evidence.gaps];
  if (bundle.length > MAX_BUNDLE_CHARS) {
    bundle = JSON.stringify(evidence.bundle);
    if (bundle.length > MAX_BUNDLE_CHARS) {
      gaps.push(`The evidence was cut at ${MAX_BUNDLE_CHARS} characters (it had ${bundle.length}).`);
      bundle = truncate(bundle, MAX_BUNDLE_CHARS);
    }
  }
  return [
    `# Retrospective of task ${task.id}`,
    "",
    "## The evidence",
    "",
    "The hub computed this from the task's record and timeline. Excerpts are cut short, and secrets, identifiers and personal data are replaced by markers such as [redacted], [id] or [email]. `seq` is an event number of the task's timeline: cite it in your evidence as `event_seq`. `repositoryHistory`, when present, holds review comments and change requests of the repository's other finished tasks: cite those with `task` (their event numbers are not in the evidence).",
    "",
    "```json",
    bundle,
    "```",
    ...(gaps.length ? ["", "## Gaps in the evidence", "", ...gaps.map((gap) => `- ${gap}`)] : []),
    "",
    "## The repository's agent setup (at the task's base commit)",
    "",
    "```json",
    JSON.stringify(setup, null, 1),
    "```",
    "",
    "The repository needs nothing for a retrospective - no retro skill or map of its own. Work with whatever setup it has, even none: what it lacks, and every change it needs, is a proposal.",
    ...standardsSection(env.standards),
    "",
    "## The hub's agent setup",
    "",
    `- The hub skills each agent was asked to load are in \`agents[].hubSkills\`${env.hubSkillsDir ? `; each is \`${env.hubSkillsDir}/<name>/SKILL.md\`` : ""}.`,
    ...(env.hubReadRoots.length
      ? [
          `- The hub's instructions for each role and its workflow: ${env.hubReadRoots.map((root) => `\`${root}\``).join(", ")} (prompts.ts holds the system and turn prompts, reviewPrompts.ts the code review's, tools.ts the submit tools).`,
        ]
      : []),
    "",
    "## Your job",
    "",
    "1. Read the evidence: the numbers first, then the excerpts behind the outliers.",
    "2. Read the repository's and the hub's setup where the evidence points: the instruction files, profiles and skills the agents had, the CI pipelines, the hub prompts and skills involved.",
    "3. Look for coding-standards improvements (the retro skill's procedure): review comments that repeat - in this run, or across the tasks in `repositoryHistory` - comments the author declined, comments the user dropped, edited or added, and the user's change requests. For each, read the standards locations above: is there a rule, did it reach the reviewer (`agents[].codingStandards`: loaded, in its instructions, or never opened), is it clear? Propose the missing rule, the clarification, the pointer that makes the reviewer load it, a check for a mechanical rule, or the deletion of a rule that misfires.",
    "4. Call `submit_retro` with your summary and the candidates, most severe first, each with the evidence behind it (event numbers, stage rounds, comment IDs; `task` for evidence from another task). Propose nothing without evidence, and nothing the evidence does not support.",
  ].join("\n");
}

/** Where the repository keeps its coding standards, and where a proposal for a coding standard must go. */
function standardsSection(standards: CodingStandards | undefined): string[] {
  if (!standards) return [];
  const lines = ["", "## Where this repository keeps its coding standards", "", `Where the hub found them: ${describeStandardsSource(standards)}.`, ""];
  for (const location of standards.locations) {
    const facts = [location.skill ? `skill \`${location.skill}\`` : location.kind === "folder" ? "folder" : "", location.lines ? `${location.lines} lines` : ""].filter(Boolean).join(", ");
    const status = !location.exists
      ? " - not in the repository yet: a rule for it means creating it"
      : location.generated
        ? " - generated: a source to check for duplicates, not a file to edit (propose changes to what generates it)"
        : "";
    lines.push(`- \`${location.path}\`${facts ? ` (${facts})` : ""}${location.description ? ` - ${truncate(location.description, 160)}` : ""}${status}`);
  }
  if (standards.reviewerInstructions?.length) lines.push(`- The code reviewer also loads these instruction files: ${standards.reviewerInstructions.map((file) => `\`${file}\``).join(", ")}`);
  if (standards.source === "reviewer-profile" && standards.via?.length) lines.push(`- The reviewer's profile itself (${standards.via.map((file) => `\`${file}\``).join(", ")}) holds rules too, and is where a new standards file is wired in.`);
  for (const note of standards.notes ?? []) lines.push(`- Note: ${note}`);
  const checks = standards.checks;
  lines.push(
    "",
    checks.configs.length || checks.pipelines.length
      ? `Checks it already has: ${[...checks.configs, ...checks.pipelines].map((file) => `\`${file}\``).join(", ")}${checks.more ? ` (and ${checks.more} more)` : ""}.`
      : "It has no linter, analyzer or CI configuration the hub recognizes.",
    "",
    "A coding standard has effect only where the code reviewer loads it. A proposal of category `standards` and fix type `rule` must change one of the files above (a file in one of its folders or skills counts); the hub refuses one aimed anywhere else. Pick the location whose description fits the rule: a judgement call goes with the reviewer's judgement rules, a coding convention with the conventions, a wire or protocol invariant with the contracts, and a mechanical rule becomes a check (fix type `check`), not prose. When no location fits, propose the new file as fix type `pointer`, together with the pointer that makes the reviewer load it.",
  );
  return lines;
}

export const NUDGE_RETRO =
  "Your turn ended without calling `submit_retro`. Call it now with your summary and the candidates you found - an empty list when nothing is worth changing.";
