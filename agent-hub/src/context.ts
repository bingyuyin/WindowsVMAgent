import fs from "node:fs";
import path from "node:path";
import { git, readFileAt } from "./git.ts";
import { resolveStandards } from "./standards.ts";
import {
  isCodeReviewRole,
  isReviewerRole,
  ROLE_LABELS,
  type AgentRole,
  type ContextAgent,
  type ContextPrompt,
  type ContextSkill,
  type InstructionScope,
  type RelatedRepo,
  type Repo,
  type RepoContext,
  type StageKind,
  type StandardsSource,
  type Task,
} from "./types.ts";
import { nowIso, truncate } from "./util.ts";

/**
 * Repository guidance the hub looks for. Root instruction files are also auto-loaded by the Copilot
 * runtime from each agent's working directory; the rest is surfaced to agents in their prompt.
 */
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".cursorrules"];
const AUTO_LOADED_INSTRUCTIONS =
  /^(AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.github\/copilot-instructions\.md|\.github\/instructions\/.+\.instructions\.md|\.claude\/rules\/.+\.md)$/i;
/** Path-specific instruction files: `applyTo` (or `paths` in Claude's rules) limits them to some files. */
const SCOPED_INSTRUCTIONS = /^(\.github\/instructions\/.+\.instructions\.md|\.claude\/rules\/.+\.md)$/i;
const GUIDE_PATTERNS = [
  /^(\.github\/|docs\/)?CONTRIBUTING\.md$/i,
  /^(docs\/)?ARCHITECTURE\.md$/i,
  /^(docs\/)?DESIGN\.md$/i,
  /^(docs\/)?(CODING[-_]?(GUIDELINES|STANDARDS)|STYLE[-_]?GUIDE|STYLEGUIDE|CONVENTIONS|DEVELOPMENT|DEVELOPING|TESTING)\.md$/i,
  /^(\.github\/)?SECURITY\.md$/i,
  /^README\.md$/i,
  // CI pipelines show how the project is built and how its tests run.
  /^\.github\/workflows\/[^/]+\.ya?ml$/i,
  /^(\.azure-pipelines\/|\.pipelines\/)?azure-pipelines[^/]*\.ya?ml$/i,
];
const DESIGN_DOCS = /^(docs\/)?(design|designs|adr|adrs|rfc|rfcs|decisions|architecture|specs?)\/.+\.(md|html?)$/i;
/** Project skill folders: the Copilot runtime's (.github, .agents, .claude), then two the hub also accepts. */
const SKILL_ROOTS = [".github/skills", ".agents/skills", ".claude/skills", ".copilot/skills", "skills"];
/** Custom agent profiles: the Copilot runtime's folders, then VS Code's legacy chat modes. */
const AGENT_PROFILES: Array<{ pattern: RegExp; suffix: RegExp }> = [
  { pattern: /^\.github\/agents\/[^/]+\.md$/i, suffix: /(\.agent)?\.md$/i },
  { pattern: /^\.claude\/agents\/[^/]+\.md$/i, suffix: /\.md$/i },
  { pattern: /^\.github\/chatmodes\/[^/]+\.chatmode\.md$/i, suffix: /\.chatmode\.md$/i },
];
/** Documentation kept next to the profiles, not a profile. */
const README_FILE = /(^|\/)readme\.md$/i;
const PROMPT_FILES = /^\.github\/prompts\/.+\.prompt\.md$/i;
const SETUP_STEPS = /^\.github\/workflows\/copilot-setup-steps\.ya?ml$/i;
const MAX_LISTED = 25;
const MAX_PROFILES = 30;

/** Skills bundled with the hub, applied when the repository has no guidance of its own. */
export const ROLE_SKILLS: Record<AgentRole, string[]> = {
  planner: [],
  designer: ["system-design"],
  "design-reviewer": ["design-review"],
  writer: ["technical-writing"],
  "doc-reviewer": ["doc-review"],
  coder: ["coding-best-practices"],
  resolver: ["review-comment-resolution", "coding-best-practices"],
  "code-reviewer": ["code-review"],
  executor: ["test-execution"],
  fixer: ["test-fixing", "coding-best-practices"],
  "lead-reviewer": ["code-review"],
  "peer-reviewer": ["code-review"],
  retro: ["technical-writing"],
};

/** Hub skills with the best practices of each technology, keyed by the stack labels `discoverContext` reports. */
const STACK_SKILLS: Record<string, string> = {
  "Node.js": "typescript-best-practices",
  TypeScript: "typescript-best-practices",
  ".NET": "dotnet-best-practices",
  Python: "python-best-practices",
  Go: "go-best-practices",
  Rust: "rust-best-practices",
  "Java (Maven)": "java-best-practices",
  "JVM (Gradle)": "java-best-practices",
  PowerShell: "powershell-best-practices",
  "C/C++": "cpp-best-practices",
};

/** Roles that design, write, review or test code also apply the best practices of the repository's technologies. */
const TECH_ROLES: ReadonlySet<AgentRole> = new Set(["designer", "design-reviewer", "coder", "resolver", "code-reviewer", "executor", "fixer", "lead-reviewer", "peer-reviewer"]);
/** Design roles load no technology skill up front: their skills point them to one when a design turns on a technology. */
const DESIGN_ROLES: ReadonlySet<AgentRole> = new Set(["designer", "design-reviewer"]);
/** Roles that review or run a change rather than write it: a change that touches no code needs no language's practices. */
const CHANGE_ROLES: ReadonlySet<AgentRole> = new Set(["code-reviewer", "lead-reviewer", "peer-reviewer", "resolver", "executor"]);

/** The technology of a file (a `discoverContext` stack label), by its extension or name. */
const FILE_STACKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.rs$|(^|\/)Cargo\.(toml|lock)$/i, "Rust"],
  [/\.(cs|csx|csproj|fs|fsx|fsproj|vb|vbproj|sln|slnx|slnf|razor|cshtml)$/i, ".NET"],
  [/\.(ps1|psm1|psd1)$/i, "PowerShell"],
  [/\.(c|cc|cpp|cxx|h|hh|hpp|hxx|ixx|inl|vcxproj|cmake)$|(^|\/)CMakeLists\.txt$/i, "C/C++"],
  [/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(^|\/)(package\.json|tsconfig\.json)$/i, "TypeScript"],
  [/\.(py|pyi)$|(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt)$/i, "Python"],
  [/\.go$|(^|\/)go\.(mod|sum)$/i, "Go"],
  [/\.(java|kt|kts)$|(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/i, "Java (Maven)"],
];

export function techSkillsFor(stack: readonly string[]): string[] {
  return [...new Set(stack.map((label) => STACK_SKILLS[label]).filter((skill): skill is string => Boolean(skill)))];
}

/** Hub skills for the technologies of these files (a Rust file calls for `rust-best-practices`). */
export function techSkillsForFiles(files: readonly string[]): string[] {
  return techSkillsFor(files.flatMap((file) => FILE_STACKS.filter(([pattern]) => pattern.test(file.replace(/\\/g, "/"))).map(([, label]) => label)));
}

/** The words of a text that name files of a known technology: `src/parser.rs`, `Cargo.toml`, `build.ps1`. */
export function filesNamedIn(text: string): string[] {
  const words = text.split(/[\s`'"()[\]{},;:<>|*]+/).map((word) => word.replace(/[.!?]+$/, ""));
  return [...new Set(words.filter((word) => FILE_STACKS.some(([pattern]) => pattern.test(word.replace(/\\/g, "/")))))];
}

/** What an agent's work is about, for choosing its technology skills: the files changed so far, and the text of its assignment. */
export interface AgentWork {
  /** The files the task's change touches so far (base..task head). */
  changed?: readonly string[];
  /** The request and the manager's assignment for the agent's stage. */
  assignment?: string;
}

/**
 * Hub skills an agent is asked to load: its role's skills plus the best practices of the technologies its work touches -
 * the files the change so far touches, or else the files its assignment names. Only when neither says (and no change
 * exists yet to review or run) does it get the skills for the repository's whole stack. Design roles get none up front.
 */
export function skillsForRole(role: AgentRole, context: Pick<RepoContext, "stack"> | undefined, work: AgentWork = {}): string[] {
  return [...new Set([...ROLE_SKILLS[role], ...(TECH_ROLES.has(role) && !DESIGN_ROLES.has(role) ? techSkillsForWork(role, context, work) : [])])];
}

function techSkillsForWork(role: AgentRole, context: Pick<RepoContext, "stack"> | undefined, work: AgentWork): string[] {
  const changed = techSkillsForFiles(work.changed ?? []);
  if (changed.length) return changed;
  const named = techSkillsForFiles(filesNamedIn(work.assignment ?? ""));
  if (named.length) return named;
  // A change that touches no code (documents, configuration) is reviewed and run without any language's practices.
  if (work.changed?.length && CHANGE_ROLES.has(role)) return [];
  return techSkillsFor(context?.stack ?? []);
}

/**
 * Hub skills an agent may load besides those it is asked to: for the roles that work with code, the best practices of
 * every technology in the repository's stack, for when its work turns out to touch one more.
 */
export function availableSkillsForRole(role: AgentRole, context: Pick<RepoContext, "stack"> | undefined, asked: readonly string[]): string[] {
  return [...new Set([...asked, ...(TECH_ROLES.has(role) ? techSkillsFor(context?.stack ?? []) : [])])];
}

/** The text of what an agent is asked to do: the request (with its change requests) and the manager's assignment for its stage. */
export function assignmentText(task: Task, stage: StageKind | undefined): string {
  return [requestText(task), stage ? (task.plan?.instructions[stage] ?? "") : ""].join("\n");
}

/** Words of a skill name that say nothing about when it applies ("rust-best-practices" applies to Rust work). */
const SKILL_NAME_FILLER = new Set(["a", "an", "and", "best", "by", "for", "how", "in", "of", "on", "or", "practice", "practices", "skill", "skills", "the", "to", "with"]);
const WORD_SUFFIXES = ["ations", "ation", "ating", "ated", "ates", "ate", "ings", "ing", "ions", "ion", "ers", "er", "ies", "ied", "ed", "es", "e", "s"];

function wordStem(word: string): string {
  for (const suffix of WORD_SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) return word.slice(0, -suffix.length) + (suffix === "ies" || suffix === "ied" ? "y" : "");
  }
  return word;
}

/**
 * The repository skills whose name the text mentions: every meaningful word of the name, as a whole word with the
 * same stem ("Migrate the parser to Rust" names "rust-migration"; "JavaScript" does not name "java", nor "author"
 * "auth"). Names made only of words shorter than three letters ("go") are too ambiguous to match.
 */
export function skillsNamedIn(skills: readonly Pick<ContextSkill, "name">[], text: string): string[] {
  const stems = new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(wordStem));
  return skills
    .filter((skill) => {
      const words = skill.name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 1 && !SKILL_NAME_FILLER.has(word));
      return words.some((word) => word.length >= 3) && words.every((word) => stems.has(wordStem(word)));
    })
    .map((skill) => skill.name);
}

/** What a task asks, for matching skills and repositories: the request, its change requests and the change a code review reviews. */
export function requestText(task: Task): string {
  const pullRequest = task.review?.target.pullRequest;
  return [
    task.title,
    task.description,
    ...(task.changeRequests ?? []).map((request) => request.text),
    task.review ? task.review.target.headRef.replace(/^refs\/(heads|pull)\//, "") : "",
    pullRequest?.title ?? "",
    truncate(pullRequest?.body ?? "", 4000),
  ].join("\n");
}

/** A repository skill an agent must load: `path` is how the agent opens it - relative to its worktree, or absolute for a related repository's (`repo`). */
export type RequiredSkill = Pick<ContextSkill, "name" | "path"> & { repo?: string };

/**
 * Repository skills a sub-agent must load for its task: the manager's choice for its stage (or its code review), those
 * the request names, and those the repository's profile for its role uses - and of the related repositories' skills,
 * the ones the manager chose or the request names (a name the task's repository uses means its skill). The planner
 * chooses them; it has none.
 */
export function requiredRepoSkills(
  task: Task,
  role: AgentRole,
  stage: StageKind | undefined,
  profileSkills: readonly string[] = [],
  related: readonly RelatedSkill[] = [],
): RequiredSkill[] {
  const skills = (task.context?.skills ?? []).filter((skill) => skill.source === "repo");
  const loadable = related.filter((skill) => !skill.shadowed);
  if (role === "planner" || (!skills.length && !loadable.length)) return [];
  const chosen = isCodeReviewRole(role) ? (task.plan?.review?.skills ?? []) : stage ? (task.plan?.skills?.[stage] ?? []) : [];
  const text = requestText(task);
  const names = new Set([...chosen, ...profileSkills, ...skillsNamedIn(skills, text)].map((name) => name.toLowerCase()));
  const required: RequiredSkill[] = [];
  for (const skill of skills) {
    if (names.has(skill.name.toLowerCase()) && !required.some((other) => other.name === skill.name)) required.push(skill);
  }
  const relatedNames = new Set([...chosen, ...skillsNamedIn(loadable, text)].map((name) => name.toLowerCase()));
  for (const skill of loadable) {
    if (relatedNames.has(skill.name.toLowerCase()) && !required.some((other) => other.name.toLowerCase() === skill.name.toLowerCase())) {
      required.push({ name: skill.name, path: skill.file, repo: skill.repo });
    }
  }
  return required;
}

// ---- Related repositories ------------------------------------------------------------------------

/** At most this many other repositories are related to a task. */
export const MAX_RELATED_REPOS = 5;

/** What a registered repository is known by: its name, its folder and its remote. */
export type RepoIdentity = Pick<Repo, "id" | "name" | "path" | "remoteUrl">;

/**
 * The registered repositories other than `ownId` that a text names, in the order it names them: by folder (the
 * folder, or a path inside it, in either slash style), by remote (its URL, or `owner/name`), or by name as a whole word
 * - its registered name, folder name or remote name - when the name is distinctive (several words, as in
 * `Compute-IaaS-VMAgent` or `WindowsVMAgent`, or digits). A one-word name counts only next to "repo" or "repository"
 * ("the tools repo"), and a name several repositories share names none of them.
 */
export function reposNamedIn(text: string, repos: readonly RepoIdentity[], ownId?: string): Array<{ repo: RepoIdentity; match: string }> {
  const slashed = text.replace(/\\/g, "/");
  const lower = slashed.toLowerCase();
  // Lower-casing keeps the length of nearly every text; when it does not, matches are quoted lower-cased.
  const source = lower.length === text.length ? text : lower;
  const found = new Map<string, { repo: RepoIdentity; match: string; at: number }>();
  const add = (repo: RepoIdentity, at: number, length: number) => {
    const previous = found.get(repo.id);
    if (repo.id !== ownId && (!previous || at < previous.at)) found.set(repo.id, { repo, match: source.slice(at, at + length), at });
  };

  // Folders: the longest registered folder at a place in the text wins (a repository inside another one). Names and
  // remotes are looked for outside registered folders' paths: `…/WindowsVMAgent/vendor/inner/x.c` names neither more.
  const folders = repos.map((repo) => ({ repo, key: repo.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() })).filter(({ key }) => key.length >= 4);
  const unmasked = lower.split("");
  for (const { repo, key } of folders) {
    for (const at of boundedIndexes(lower, key)) {
      unmasked.fill(" ", at, at + key.length);
      const nested = folders.some((other) => other.key.length > key.length && other.key.startsWith(`${key}/`) && boundedIndexes(lower.slice(at), other.key).includes(0));
      if (!nested) add(repo, at, key.length);
    }
  }
  const outside = unmasked.join("");
  // Remotes: the URL (after its scheme), or `owner/name` on its own - not as part of a longer path. A remote several
  // registered repositories share (two checkouts of one repository) names none of them, as for names.
  const remotes = new Map(repos.map((repo) => [repo.id, repo.remoteUrl ? remoteKeys(repo.remoteUrl) : []]));
  const remoteOwners = new Map<string, number>();
  for (const keys of remotes.values()) for (const key of new Set(keys)) remoteOwners.set(key, (remoteOwners.get(key) ?? 0) + 1);
  const unique = (key: string | undefined) => (key && remoteOwners.get(key) === 1 ? key : undefined);
  for (const repo of repos) {
    const [full, short] = remotes.get(repo.id)!.map(unique);
    const fullAt = full ? boundedIndexes(outside, full, { gitSuffix: true, afterSlash: true })[0] : undefined;
    const shortAt = fullAt === undefined && short ? boundedIndexes(outside, short, { gitSuffix: true })[0] : undefined;
    if (fullAt !== undefined) add(repo, fullAt, full!.length);
    else if (shortAt !== undefined) add(repo, shortAt, short!.length);
  }

  const namesOf = (repo: RepoIdentity) =>
    [...new Set([repo.name, path.basename(repo.path.replace(/[\\/]+$/, "")), repo.remoteUrl ? remoteName(repo.remoteUrl) : ""].map((name) => name.trim().toLowerCase()).filter((name) => name.length >= 3))];
  const owners = new Map<string, Set<string>>();
  for (const repo of repos) for (const name of namesOf(repo)) owners.set(name, (owners.get(name) ?? new Set()).add(repo.id));
  for (const repo of repos) {
    for (const name of namesOf(repo)) {
      if (owners.get(name)!.size > 1) continue;
      const original = [repo.name, path.basename(repo.path.replace(/[\\/]+$/, "")), repo.remoteUrl ? remoteName(repo.remoteUrl) : ""].find((candidate) => candidate.trim().toLowerCase() === name)!;
      if (isDistinctiveName(original)) {
        const at = boundedIndexes(outside, name, { afterSlash: true })[0];
        if (at !== undefined) add(repo, at, name.length);
        continue;
      }
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const nextToRepo = new RegExp(`\\b(?:repo|repository)\\s+[\`'"]?(${escaped})(?![\\w-])|(?<![\\w.-])(${escaped})[\`'"]?\\s+(?:repo|repository)\\b`, "i").exec(outside);
      if (nextToRepo) add(repo, nextToRepo.index + nextToRepo[0].toLowerCase().indexOf(name), name.length);
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map(({ repo, match }) => ({ repo, match }));
}

/**
 * Where `key` occurs in `text` as a whole: not inside a longer name, nor (unless `afterSlash`) after a path separator.
 * `gitSuffix`: `.git` may follow it (a remote URL).
 */
function boundedIndexes(text: string, key: string, options: { gitSuffix?: boolean; afterSlash?: boolean } = { afterSlash: true }): number[] {
  const indexes: number[] = [];
  for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
    const before = text[at - 1] ?? "";
    let rest = text.slice(at + key.length);
    if (options.gitSuffix && /^\.git(?![\w-])/.test(rest)) rest = rest.slice(4);
    if (/[\w.-]/.test(before) || (before === "/" && !options.afterSlash)) continue;
    if (/^[\w-]/.test(rest) || /^\.[\w-]/.test(rest)) continue;
    indexes.push(at);
  }
  return indexes;
}

/** How a text may name a repository by its remote: `host/owner/name`, and `owner/name` (not for Azure DevOps' `_git` paths). */
function remoteKeys(url: string): string[] {
  const parts = remotePath(url);
  if (parts.length < 3) return [];
  const full = parts.join("/").toLowerCase();
  return parts.includes("_git") ? [full] : [full, parts.slice(-2).join("/").toLowerCase()];
}

function remoteName(url: string): string {
  return remotePath(url).at(-1) ?? "";
}

/** A remote URL's host and path: `git@github.com:acme/tools.git` and `https://user@github.com/acme/tools` are github.com, acme, tools. */
function remotePath(url: string): string[] {
  const rest = url
    .trim()
    .replace(/^[a-z][\w+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\.git\/?$/i, "")
    .replace(/\/+$/, "");
  return rest.split("/").filter(Boolean);
}

/** A name of several words (`agent-hub`, `WindowsVMAgent`) or with digits is unlikely to be meant as an ordinary word. */
function isDistinctiveName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return name.trim().length >= 4 && (words.length >= 2 || /\d/.test(name));
}

/** A related repository's skill as an agent session gets it: its SKILL.md on this machine. */
export interface RelatedSkill {
  name: string;
  description: string;
  /** Absolute path of its SKILL.md. */
  file: string;
  /** The related repository's name. */
  repo: string;
  /**
   * The task's repository, the hub or an earlier related repository has a skill of the same name: the skill tool loads
   * that one, so the agent reads this one's SKILL.md instead (and it is never required).
   */
  shadowed: boolean;
}

/** A related repository as an agent session gets it: its folder on this machine, its guidance and its skills. */
export interface RelatedRepoView {
  related: RelatedRepo;
  folder: string;
  skills: RelatedSkill[];
}

/**
 * The task's related repositories that are registered on this machine (`folder` looks them up in the hub's registry),
 * with their skills; a skill whose name `taken` (the task's repository's and the hub's skills) or an earlier related
 * repository already uses is shadowed.
 */
export function relatedRepoViews(related: readonly RelatedRepo[], folder: (repoId: string) => string | null, taken: readonly string[]): RelatedRepoView[] {
  const names = new Set(taken.map((name) => name.toLowerCase()));
  const views: RelatedRepoView[] = [];
  for (const repo of related) {
    const root = folder(repo.repoId);
    if (!root) continue;
    const skills: RelatedSkill[] = [];
    for (const skill of repo.context.skills) {
      const file = path.resolve(root, ...skill.path.split("/"));
      if (!isInsideFolder(root, file)) continue;
      skills.push({ name: skill.name, description: skill.description, file, repo: repo.name, shadowed: names.has(skill.name.toLowerCase()) });
      names.add(skill.name.toLowerCase());
    }
    views.push({ related: repo, folder: root, skills });
  }
  return views;
}

function isInsideFolder(folder: string, file: string): boolean {
  const relative = path.relative(path.resolve(folder), file);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** "2 instruction file(s) · 3 repo skill(s) · stack: Rust" - what the hub found in a related repository. */
export function describeRelated(related: RelatedRepo): string {
  const context = related.context;
  const parts = [
    context.instructions.length ? `${context.instructions.length} instruction file(s)` : null,
    context.guides.length ? `${context.guides.length} guide(s)` : null,
    context.designDocs.length ? `${context.designDocs.length} design doc(s)` : null,
    context.skills.length ? `${context.skills.length} repo skill(s)` : null,
    context.agents?.length ? `${context.agents.length} custom agent(s)` : null,
    context.prompts?.length ? `${context.prompts.length} prompt file(s)` : null,
    context.stack.length ? `stack: ${context.stack.join(", ")}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "no guidance of its own";
}

/** Why a task concerns a related repository, in words: "the request names it (as “vm-agent”)". */
export function relatedReason(related: Pick<RelatedRepo, "reason" | "match">): string {
  return related.reason === "manager" ? "the manager named it" : `the request names it${related.match ? ` (as “${truncate(related.match, 120)}”)` : ""}`;
}

/** The timeline's line for a related repository: "Related repository vm-agent: the request names it; 2 repo skill(s)". */
export function relatedSummary(related: RelatedRepo): string {
  return `Related repository ${related.name}: ${relatedReason(related)}; ${describeRelated(related)}`;
}

/** Instruction files the Copilot runtime loads by itself (from the root of the agent's worktree). */
export function isAutoLoadedInstruction(file: string): boolean {
  return AUTO_LOADED_INSTRUCTIONS.test(file);
}

/** The skill folders in a working folder on disk (the ones holding at least one <name>/SKILL.md), in priority order. */
export function skillRootsIn(folder: string): string[] {
  return SKILL_ROOTS.map((root) => path.join(folder, root)).filter((dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, "SKILL.md")));
    } catch {
      return false;
    }
  });
}

/** The instruction files of a working folder on disk: the root ones (AGENTS.md, .github/copilot-instructions.md, …) and the path-specific ones. */
export function instructionFilesIn(folder: string): string[] {
  const files = INSTRUCTION_FILES.map((file) => path.join(folder, file)).filter((file) => {
    try {
      return fs.lstatSync(file).isFile();
    } catch {
      return false;
    }
  });
  for (const dir of [".github/instructions", ".claude/rules"]) {
    try {
      for (const entry of fs.readdirSync(path.join(folder, dir), { withFileTypes: true, recursive: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile() && SCOPED_INSTRUCTIONS.test(path.relative(folder, file).replace(/\\/g, "/"))) files.push(file);
      }
    } catch {
      // No such folder.
    }
  }
  return files.slice(0, MAX_LISTED);
}

export interface HubSkills {
  dir: string | null;
  skills: ContextSkill[];
}

export function loadHubSkills(dir: string): HubSkills {
  if (!fs.existsSync(dir)) return { dir: null, skills: [] };
  const skills: ContextSkill[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name, "SKILL.md");
    if (!entry.isDirectory() || !fs.existsSync(file)) continue;
    const meta = parseFrontmatter(fs.readFileSync(file, "utf8"));
    skills.push({ name: meta.name || entry.name, description: meta.description, path: entry.name, source: "hub" });
  }
  return { dir, skills };
}

/**
 * Scans the repository at a commit for instructions, guides, design docs, skills, agents, build/test commands and where
 * it keeps its coding standards (`standards`: the hub's setting for the repository, which takes precedence over most
 * of what the scan finds).
 */
export async function discoverContext(repoPath: string, sha: string, options: { standards?: readonly string[] } = {}): Promise<RepoContext> {
  const listing = await git(repoPath, ["ls-tree", "-r", "--name-only", "--full-tree", sha], { maxBuffer: 512 * 1024 * 1024 });
  const files = listing.stdout.split(/\r?\n/).filter(Boolean);
  const lower = new Map(files.map((file) => [file.toLowerCase(), file]));
  const find = (candidate: string) => lower.get(candidate.toLowerCase());
  const read = async (file: string) => (await readFileAt(repoPath, sha, file)) ?? "";

  const instructions = [
    ...INSTRUCTION_FILES.map(find).filter((file): file is string => Boolean(file)),
    ...files.filter((file) => SCOPED_INSTRUCTIONS.test(file)),
    // Folder-level agent instructions (monorepos); the runtime only loads the root one.
    ...files.filter((file) => /.\/AGENTS\.md$/i.test(file)),
  ].slice(0, MAX_LISTED);
  const instructionScopes: InstructionScope[] = [];
  for (const file of instructions.filter((candidate) => SCOPED_INSTRUCTIONS.test(candidate))) {
    const scope = instructionScope(file, readFrontmatter(await read(file)).fields);
    if (scope) instructionScopes.push(scope);
  }
  const setupSteps = files.find((file) => SETUP_STEPS.test(file));
  const guides = GUIDE_PATTERNS.flatMap((pattern) => files.filter((file) => pattern.test(file) && file !== setupSteps)).slice(0, MAX_LISTED);
  const designDocs = files.filter((file) => DESIGN_DOCS.test(file)).slice(0, MAX_LISTED);

  const skills: ContextSkill[] = [];
  const skillRoots: string[] = [];
  for (const root of SKILL_ROOTS) {
    const pattern = new RegExp(`^${root.replace(/\./g, "\\.")}/[^/]+/SKILL\\.md$`, "i");
    const found = files.filter((file) => pattern.test(file)).slice(0, MAX_LISTED);
    if (!found.length) continue;
    skillRoots.push(found[0]!.split("/").slice(0, -2).join("/"));
    for (const file of found) {
      const meta = parseFrontmatter(await read(file));
      skills.push({ name: meta.name || file.split("/").at(-2)!, description: meta.description, path: file, source: "repo" });
    }
  }

  const agents: ContextAgent[] = [];
  for (const { pattern, suffix } of AGENT_PROFILES) {
    for (const file of files.filter((candidate) => pattern.test(candidate) && !README_FILE.test(candidate))) {
      if (agents.length >= MAX_PROFILES) break;
      const fileName = file.split("/").at(-1)!;
      const { fields } = readFrontmatter(await read(file));
      // A plain .md file is a profile only when its frontmatter says so (Copilot and Claude require a description), so
      // notes and templates kept in the folder are not taken for agents.
      if (!/\.(agent|chatmode)\.md$/i.test(fileName) && !frontmatterText(fields.description).trim() && !frontmatterText(fields.name).trim()) continue;
      const agent = agentProfile(file, fileName.replace(suffix, ""), fields);
      // A name defined in several places: the Copilot folder wins over Claude's, which wins over a legacy chat mode.
      if (!agents.some((other) => other.name.toLowerCase() === agent.name.toLowerCase())) agents.push(agent);
    }
  }
  const agentProfiles = assignProfiles(agents);

  const prompts: ContextPrompt[] = [];
  for (const file of files.filter((candidate) => PROMPT_FILES.test(candidate)).slice(0, MAX_LISTED)) {
    prompts.push({ path: file, description: parseFrontmatter(await read(file)).description });
  }

  const { validation, stack } = await detectToolchain(repoPath, sha, files, find);
  const scopeOf = new Map(instructionScopes.map((scope) => [scope.path, scope]));
  const standards = await resolveStandards({
    files,
    read: (file) => readFileAt(repoPath, sha, file),
    skills,
    agents,
    agentProfiles,
    reviewInstructions: instructions.filter((file) => SCOPED_INSTRUCTIONS.test(file) && scopeOf.get(file)?.excludeAgent !== "code-review"),
    configured: options.standards,
  });
  return {
    instructions,
    guides,
    designDocs,
    skills,
    skillRoots,
    validation,
    stack,
    techSkills: techSkillsFor(stack),
    agents,
    agentProfiles,
    instructionScopes,
    prompts,
    ...(setupSteps ? { setupSteps } : {}),
    standards,
    discoveredAt: nowIso(),
  };
}

async function detectToolchain(
  repoPath: string,
  sha: string,
  files: string[],
  find: (candidate: string) => string | undefined,
): Promise<{ validation: string[]; stack: string[] }> {
  const validation: string[] = [];
  const stack: string[] = [];
  const packageJson = find("package.json");
  if (packageJson) {
    stack.push("Node.js");
    const runner = find("pnpm-lock.yaml") ? "pnpm" : find("yarn.lock") ? "yarn" : "npm";
    try {
      const scripts = (JSON.parse((await readFileAt(repoPath, sha, packageJson)) ?? "{}") as { scripts?: Record<string, string> }).scripts ?? {};
      for (const name of ["build", "typecheck", "lint", "test"]) {
        if (!scripts[name]) continue;
        validation.push(name === "test" ? `${runner} test` : `${runner} run ${name}`);
      }
    } catch {
      // Malformed package.json: ignore scripts.
    }
  }
  if (find("tsconfig.json")) stack.push("TypeScript");
  const csproj = files.filter((file) => /\.(csproj|fsproj|sln|slnx)$/i.test(file));
  if (csproj.length) {
    stack.push(".NET");
    validation.push("dotnet build");
    if (csproj.some((file) => /test/i.test(file))) validation.push("dotnet test");
  }
  if (find("go.mod")) {
    stack.push("Go");
    validation.push("go build ./...", "go test ./...");
  }
  if (find("Cargo.toml")) {
    stack.push("Rust");
    validation.push("cargo build", "cargo test");
  }
  if (find("pyproject.toml") || find("setup.py") || find("requirements.txt")) {
    stack.push("Python");
    if (files.some((file) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/i.test(file)) || find("pytest.ini")) validation.push("pytest");
  }
  if (find("pom.xml")) {
    stack.push("Java (Maven)");
    validation.push("mvn -q test");
  }
  if (find("build.gradle") || find("build.gradle.kts")) {
    stack.push("JVM (Gradle)");
    validation.push(find("gradlew") ? "./gradlew test" : "gradle test");
  }
  const makefile = find("Makefile");
  if (makefile) {
    const content = (await readFileAt(repoPath, sha, makefile)) ?? "";
    for (const target of ["build", "lint", "test"]) {
      if (new RegExp(`^${target}\\s*:`, "m").test(content)) validation.push(`make ${target}`);
    }
  }
  const cmake = find("CMakeLists.txt");
  if (cmake || files.some((file) => /\.vcxproj$/i.test(file)) || find("meson.build")) {
    if (files.some((file) => /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|ixx)$/i.test(file))) stack.push("C/C++");
    if (cmake) {
      validation.push("cmake -S . -B build", "cmake --build build");
      if (/\b(enable_testing|add_test)\s*\(/i.test((await readFileAt(repoPath, sha, cmake)) ?? "")) validation.push("ctest --test-dir build --output-on-failure");
    }
  }
  if (files.some((file) => /\.(ps1|psm1|psd1)$/i.test(file))) {
    stack.push("PowerShell");
    if (files.some((file) => /\.tests\.ps1$/i.test(file))) validation.push("Invoke-Pester");
  }
  return { validation: [...new Set(validation)], stack: [...new Set(stack)] };
}

export type FrontmatterValue = string | string[] | Record<string, string>;

export interface Frontmatter {
  fields: Record<string, FrontmatterValue>;
  /** The markdown after the frontmatter. */
  body: string;
}

/**
 * Reads the YAML frontmatter of a markdown file. Supports the subset agent, instruction, prompt and skill files use:
 * plain and quoted scalars (also continued on indented lines), `|` and `>` block scalars, flow and block lists, and
 * one level of nested maps (`metadata`).
 */
export function readFrontmatter(markdown: string): Frontmatter {
  const text = markdown.replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { fields: {}, body: text };
  const lines = (match[1] ?? "").split(/\r?\n/);
  const fields: Record<string, FrontmatterValue> = {};
  for (let i = 0; i < lines.length; ) {
    const key = /^([A-Za-z0-9_][\w.-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(lines[i++]!);
    if (!key) continue;
    // The key's value continues on the following indented, blank or (block list) "- " lines.
    const block: string[] = [];
    while (i < lines.length && (/^[ \t]/.test(lines[i]!) || !lines[i]!.trim() || /^-(\s|$)/.test(lines[i]!))) block.push(lines[i++]!);
    while (block.length && !block.at(-1)!.trim()) block.pop();
    fields[key[1]!] = frontmatterValue((key[2] ?? "").trim(), block);
  }
  return { fields, body: text.slice(match[0].length) };
}

function frontmatterValue(rest: string, block: string[]): FrontmatterValue {
  const content = block.filter((line) => line.trim() && !/^\s*#/.test(line));
  const blockScalar = /^([|>])[+-]?\d*[+-]?(\s+#.*)?$/.exec(rest);
  if (blockScalar) return foldBlock(blockScalar[1] === ">", block);
  const flow = (rest: string) => closeFlow([rest, ...content.map((line) => line.trim())].join(" "));
  if (rest.startsWith("[")) return splitFlow(flow(rest)).map(scalarValue).filter(Boolean);
  if (rest.startsWith("{")) {
    const map: Record<string, string> = {};
    for (const entry of splitFlow(flow(rest))) {
      const pair = /^([^:]+?)\s*:\s*(.*)$/.exec(entry);
      if (pair) map[scalarValue(pair[1]!)] = scalarValue(pair[2]!);
    }
    return map;
  }
  if (rest && !rest.startsWith("#")) return scalarValue([rest, ...content.map((line) => line.trim())].join(" "));
  if (!content.length) return "";
  if (/^\s*-(\s|$)/.test(content[0]!)) {
    return content.filter((line) => /^\s*-(\s|$)/.test(line)).map((line) => scalarValue(line.replace(/^\s*-\s*/, ""))).filter(Boolean);
  }
  const indent = indentOf(content[0]!);
  const map: Record<string, string> = {};
  for (const line of content) {
    const pair = indentOf(line) === indent ? /^\s*([^\s:#][^:]*?)\s*:(?:\s+(.*))?$/.exec(line) : null;
    if (pair) map[scalarValue(pair[1]!)] = scalarValue(pair[2] ?? "");
  }
  return map;
}

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length;

function foldBlock(folded: boolean, block: string[]): string {
  const indent = Math.min(...block.filter((line) => line.trim()).map(indentOf));
  const lines = block.map((line) => (line.trim() ? line.slice(indent) : ""));
  if (!folded) return lines.join("\n");
  let out = "";
  let breaks = 0;
  for (const line of lines) {
    if (!line) {
      breaks++;
      continue;
    }
    out += out ? (breaks ? "\n".repeat(breaks) : " ") : "";
    out += line;
    breaks = 0;
  }
  return out;
}

/** The inside of the flow collection (`[...]` or `{...}`) the text starts with. */
function closeFlow(text: string): string {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if ((ch === "]" || ch === "}") && --depth === 0) return text.slice(1, i);
  }
  return text.slice(1);
}

/** Splits on commas outside quotes, brackets and braces (so a glob like `*.{ts,tsx}` stays whole). */
function splitFlow(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function scalarValue(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    let out = "";
    for (let i = 1; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === '"') break;
      if (ch === "\\" && i + 1 < value.length) {
        const next = value[++i]!;
        out += next === "n" ? "\n" : next === "t" ? "\t" : next;
      } else out += ch;
    }
    return out;
  }
  if (value.startsWith("'")) {
    let out = "";
    for (let i = 1; i < value.length; i++) {
      if (value[i] !== "'") out += value[i];
      else if (value[i + 1] === "'") out += value[i++];
      else break;
    }
    return out;
  }
  return value.replace(/(^|\s)#.*$/, "").trim();
}

/** A frontmatter value as text (lists joined with commas). */
export function frontmatterText(value: FrontmatterValue | undefined): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.join(", ") : "";
}

/** A frontmatter value as a list: list items, or a comma-separated scalar split (`applyTo: "src/**, *.{ts,tsx}"`). */
export function frontmatterList(value: FrontmatterValue | undefined): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  const text = value.trim();
  return splitFlow(text.startsWith("[") ? closeFlow(text) : text).map(scalarValue).filter(Boolean);
}

function frontmatterFlag(value: FrontmatterValue | undefined): boolean | undefined {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["true", "yes", "on"].includes(text) ? true : ["false", "no", "off"].includes(text) ? false : undefined;
}

export function parseFrontmatter(markdown: string): { name: string; description: string } {
  const { fields } = readFrontmatter(markdown);
  return { name: frontmatterText(fields.name).trim(), description: truncate(frontmatterText(fields.description).replace(/\s+/g, " ").trim(), 300) };
}

/** Where a `.github/instructions` file (`applyTo`, `excludeAgent`) or a Claude rule (`paths`) applies; null when everywhere. */
function instructionScope(file: string, fields: Record<string, FrontmatterValue>): InstructionScope | null {
  const applyTo = frontmatterList(/^\.claude\//i.test(file) ? fields.paths : fields.applyTo);
  const excluded = frontmatterList(fields.excludeAgent).map((agent) => agent.toLowerCase());
  const excludeAgent = excluded.includes("code-review")
    ? ("code-review" as const)
    : excluded.some((agent) => agent === "coding-agent" || agent === "cloud-agent")
      ? ("coding-agent" as const)
      : undefined;
  if (!applyTo.length && !excludeAgent) return null;
  return { path: file, ...(applyTo.length ? { applyTo } : {}), ...(excludeAgent ? { excludeAgent } : {}) };
}

/** Whether a path is a custom agent profile the hub reads (it gives the file's content to agents). */
export function isAgentProfilePath(file: string): boolean {
  return AGENT_PROFILES.some(({ pattern }) => pattern.test(file)) && !README_FILE.test(file);
}

/** Whether a path is a path-specific instruction file (it can be scoped to some agents). */
export function isScopedInstructionPath(file: string): boolean {
  return SCOPED_INSTRUCTIONS.test(file);
}

/** Roles a repository can give its agent profiles to (the retrospective agent follows the hub's retro skill only). */
const ALL_ROLES = (Object.keys(ROLE_SKILLS) as AgentRole[]).filter((role) => role !== "retro");
const CODE_REVIEWERS: AgentRole[] = ["code-reviewer", "lead-reviewer", "peer-reviewer"];

/** Names accepted in `metadata: { agent-hub-roles: ... }`: role ids, role labels and a few groups. */
const ROLE_NAMES = new Map<string, AgentRole[]>([
  ...ALL_ROLES.map((role): [string, AgentRole[]] => [role, [role]]),
  ...ALL_ROLES.map((role): [string, AgentRole[]] => [ROLE_LABELS[role].toLowerCase().replace(/\s+/g, "-"), [role]]),
  ["all", ALL_ROLES],
  ["*", ALL_ROLES],
  ["none", []],
  ["planning", ["planner"]],
  ["design", ["designer"]],
  ["docs", ["writer"]],
  ["documentation", ["writer"]],
  ["coding", ["coder", "resolver"]],
  ["reviewer", CODE_REVIEWERS],
  ["reviewers", CODE_REVIEWERS],
  ["code-review", CODE_REVIEWERS],
  ["tester", ["executor"]],
  ["testing", ["executor", "fixer"]],
]);

function agentProfile(file: string, fileName: string, fields: Record<string, FrontmatterValue>): ContextAgent {
  const metadata = typeof fields.metadata === "object" && !Array.isArray(fields.metadata) ? fields.metadata : {};
  const assigned = metadata["agent-hub-roles"] ?? metadata["agent-hub-role"] ?? fields["agent-hub-roles"] ?? fields["agent-hub-role"];
  const names = assigned === undefined ? undefined : frontmatterList(assigned).map((name) => name.toLowerCase().replace(/[\s_]+/g, "-"));
  const unknown = names?.filter((name) => !ROLE_NAMES.has(name)) ?? [];
  const target = frontmatterText(fields.target).trim().toLowerCase();
  const skills = frontmatterList(fields.skills);
  const tools = frontmatterList(fields.tools);
  const model = frontmatterText(fields.model).trim();
  return {
    name: frontmatterText(fields.name).trim() || fileName,
    description: truncate(frontmatterText(fields.description).replace(/\s+/g, " ").trim(), 300),
    path: file,
    ...(names ? { roles: [...new Set(names.flatMap((name) => ROLE_NAMES.get(name) ?? []))] } : {}),
    ...(target ? { target } : {}),
    ...(frontmatterFlag(fields["disable-model-invocation"]) === true || frontmatterFlag(fields.infer) === false ? { manualOnly: true } : {}),
    ...(skills.length ? { skills } : {}),
    ...(model ? { model } : {}),
    ...(tools.length ? { tools } : {}),
    ...(unknown.length ? { note: `agent-hub-roles names no hub role: ${unknown.join(", ")}` } : {}),
  };
}

type ProfileKind = "planner" | "designer" | "design-reviewer" | "writer" | "doc-reviewer" | "coder" | "resolver" | "code-reviewer" | "tester" | "test-fixer";

/** The kinds of profile each role follows when the repository does not assign profiles to it, best first. */
const ROLE_PROFILE_KINDS: Record<AgentRole, ProfileKind[]> = {
  planner: ["planner"],
  designer: ["designer"],
  "design-reviewer": ["design-reviewer"],
  writer: ["writer"],
  "doc-reviewer": ["doc-reviewer"],
  coder: ["coder"],
  resolver: ["resolver", "coder"],
  "code-reviewer": ["code-reviewer"],
  executor: ["tester"],
  fixer: ["test-fixer", "tester"],
  "lead-reviewer": ["code-reviewer"],
  "peer-reviewer": ["code-reviewer"],
  retro: [],
};

/** Profile names that are exactly a kind (its words joined with "-"; "agent" and "copilot" are dropped). */
const CANONICAL_NAMES: Record<ProfileKind, string[]> = {
  planner: ["planner", "plan", "planning"],
  designer: ["designer", "design", "architect", "software-architect", "system-designer"],
  "design-reviewer": ["design-reviewer", "design-review", "architecture-reviewer"],
  writer: ["writer", "technical-writer", "tech-writer", "docs-writer", "doc-writer", "documentation-writer", "docs", "documentation"],
  "doc-reviewer": ["doc-reviewer", "docs-reviewer", "documentation-reviewer", "doc-review", "docs-review"],
  coder: ["coder", "coding", "code", "developer", "software-engineer", "engineer", "implementer"],
  resolver: ["resolver", "comment-resolver", "review-comment-resolver", "pr-comment-resolver", "address-comments", "address-pr-comments"],
  "code-reviewer": ["code-reviewer", "reviewer", "code-review", "review", "pr-reviewer", "pr-review"],
  tester: ["tester", "test", "tests", "testing", "test-executor", "test-runner", "qa", "test-engineer"],
  "test-fixer": ["test-fixer", "test-fix", "fix-tests", "tests-fixer", "test-debugger"],
};

const KIND_LABELS: Record<ProfileKind, string> = {
  planner: "planner",
  designer: "designer",
  "design-reviewer": "design reviewer",
  writer: "technical writer",
  "doc-reviewer": "doc reviewer",
  coder: "coder",
  resolver: "comment resolver",
  "code-reviewer": "code reviewer",
  tester: "test executor",
  "test-fixer": "test fixer",
};

const WORDS = {
  review: new Set(["review", "reviewer", "reviews", "reviewing", "critic", "audit", "auditor"]),
  design: new Set(["design", "designer", "architect", "architecture", "spec", "specs", "rfc", "adr"]),
  doc: new Set(["doc", "docs", "documentation", "documenter", "writer", "writing"]),
  test: new Set(["test", "tests", "tester", "testing", "qa", "e2e"]),
  fix: new Set(["fix", "fixer", "fixes", "fixing", "debug", "debugger", "debugging", "repair"]),
  plan: new Set(["plan", "planner", "planning"]),
  resolve: new Set(["resolve", "resolver", "resolution", "resolving", "comment", "comments"]),
  code: new Set(["code", "coder", "coding", "developer", "dev", "engineer", "implement", "implementer", "implementation", "programmer", "programming"]),
  weakCode: new Set(["expert", "specialist"]),
  /** Words for producing something: what a "writer" writes decides its role. */
  author: new Set(["writer", "writing", "author", "authoring", "generator", "generate", "generation", "creator", "create"]),
};

/** The kind of profile a name describes (by its words), and how clearly: 3 exactly, 2 by its last word, 1 by another word. */
export function classifyProfileName(name: string): { kind: ProfileKind; strength: 1 | 2 | 3 } | null {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word && word !== "agent" && word !== "copilot");
  if (!words.length) return null;
  const joined = words.join("-");
  for (const kind of Object.keys(CANONICAL_NAMES) as ProfileKind[]) {
    if (CANONICAL_NAMES[kind].includes(joined)) return { kind, strength: 3 };
  }
  const has = (set: Set<string>) => words.some((word) => set.has(word));
  const head = words.at(-1)!;
  // Writing tests is part of the coder's work, not a role of its own: no role fits such a profile by its name.
  if (has(WORDS.test) && has(WORDS.author) && !WORDS.review.has(head) && !WORDS.fix.has(head)) return null;
  const reviewKind = (): ProfileKind => (has(WORDS.design) ? "design-reviewer" : has(WORDS.doc) || words.includes("readme") ? "doc-reviewer" : "code-reviewer");
  /** What a writer writes: a design, code, else documentation. */
  const writing = (): ProfileKind => {
    const docNouns = words.some((word) => WORDS.doc.has(word) && !WORDS.author.has(word));
    return has(WORDS.design) ? "designer" : has(WORDS.code) && !docNouns ? "coder" : "writer";
  };
  const byHead: ProfileKind | null = WORDS.review.has(head)
    ? reviewKind()
    : WORDS.resolve.has(head)
      ? "resolver"
      : WORDS.fix.has(head)
        ? has(WORDS.test) ? "test-fixer" : "coder"
        : WORDS.test.has(head)
          ? has(WORDS.fix) ? "test-fixer" : "tester"
          : WORDS.plan.has(head)
            ? "planner"
            : WORDS.design.has(head)
              ? "designer"
              : WORDS.doc.has(head)
                ? WORDS.author.has(head) ? writing() : "writer"
                : WORDS.code.has(head)
                  ? "coder"
                  : null;
  if (byHead) return { kind: byHead, strength: 2 };
  const byWord: ProfileKind | null = has(WORDS.review)
    ? reviewKind()
    : has(WORDS.test)
      ? has(WORDS.fix) ? "test-fixer" : "tester"
      : has(WORDS.plan)
        ? "planner"
        : has(WORDS.design)
          ? "designer"
          : has(WORDS.doc)
            ? writing()
            : has(WORDS.resolve)
              ? "resolver"
              : has(WORDS.code) || has(WORDS.fix) || has(WORDS.weakCode)
                ? "coder"
                : null;
  return byWord ? { kind: byWord, strength: 1 } : null;
}

/**
 * The profiles each role follows. Profiles assigned to a role in their metadata win (code reviewers and the comment
 * resolver fall back to those assigned to the code reviewer and coder); otherwise the one profile whose name fits the
 * role best. VS Code-only profiles and profiles that must be picked by hand are used only when assigned. Records on
 * each unused profile why it is not used.
 */
export function assignProfiles(agents: ContextAgent[]): Partial<Record<AgentRole, string[]>> {
  const result: Partial<Record<AgentRole, string[]>> = {};
  const unusedBecause = new Map<ContextAgent, string>();
  const assigned = (role: AgentRole | null) => (role ? agents.filter((agent) => agent.roles?.includes(role)).map((agent) => agent.path) : []);
  const matchable = agents.filter((agent) => !agent.roles && agent.target !== "vscode" && !agent.manualOnly);
  const kinds = new Map(matchable.map((agent) => [agent, classifyProfileName(agent.name)]));
  for (const role of ALL_ROLES) {
    const fallback: AgentRole | null = role === "lead-reviewer" || role === "peer-reviewer" ? "code-reviewer" : role === "resolver" ? "coder" : null;
    const explicit = assigned(role).length ? assigned(role) : assigned(fallback);
    if (explicit.length) {
      result[role] = explicit;
      const kind = ROLE_PROFILE_KINDS[role][0]!;
      const names = agents.filter((agent) => explicit.includes(agent.path)).map((agent) => agent.name).join(", ");
      for (const agent of matchable) {
        if (kinds.get(agent)?.kind === kind && !unusedBecause.has(agent)) unusedBecause.set(agent, `the ${KIND_LABELS[kind]} follows ${names} (assigned with metadata agent-hub-roles)`);
      }
      continue;
    }
    for (const kind of ROLE_PROFILE_KINDS[role]) {
      const candidates = matchable.filter((agent) => kinds.get(agent)?.kind === kind);
      if (!candidates.length) continue;
      const best = Math.max(...candidates.map((agent) => kinds.get(agent)!.strength));
      const top = candidates.filter((agent) => kinds.get(agent)!.strength === best);
      if (top.length === 1) result[role] = [top[0]!.path];
      for (const agent of candidates) {
        if (unusedBecause.has(agent)) continue;
        const others = top.filter((other) => other !== agent).map((other) => other.name).join(", ");
        unusedBecause.set(
          agent,
          top.length === 1
            ? `the ${KIND_LABELS[kind]} follows ${top[0]!.name}, whose name fits the role better`
            : `fits the ${KIND_LABELS[kind]} role as well as ${others}, so none of them is used; pick one with metadata agent-hub-roles`,
        );
      }
      break;
    }
  }
  const used = new Set(Object.values(result).flat());
  for (const agent of agents) {
    if (used.has(agent.path) || agent.note) continue;
    agent.note = agent.roles
      ? "assigned to no hub role"
      : agent.target === "vscode"
        ? "for VS Code only (target: vscode); assign it to roles with metadata agent-hub-roles to use it"
        : agent.manualOnly
          ? "used only when picked by name (disable-model-invocation); assign it to roles with metadata agent-hub-roles to use it"
          : (unusedBecause.get(agent) ?? "its name fits no hub role; assign it to roles with metadata agent-hub-roles");
  }
  return result;
}

/** The repository guidance an agent gets in its instructions, read from its worktree when its session starts. */
export interface RoleGuidance {
  /** The custom agent profiles for the role, without frontmatter. */
  profiles: Array<{ name: string; path: string; body: string; skills?: string[] }>;
  /** Reviewers: the instruction files written for code review only (the runtime does not load them). */
  reviewInstructions: Array<{ path: string; applyTo?: string[]; body: string }>;
  /** Reviewers: the instruction files the repository excludes from code review (the runtime loads them anyway). */
  excludedInstructions: string[];
}

/** Copilot's limit for an agent profile's prompt. */
const MAX_PROFILE_CHARS = 30_000;
const MAX_ROLE_PROFILES_CHARS = 40_000;
const MAX_REVIEW_INSTRUCTIONS_CHARS = 20_000;

export async function roleGuidance(context: RepoContext | undefined, role: AgentRole, worktree: string): Promise<RoleGuidance> {
  const guidance: RoleGuidance = { profiles: [], reviewInstructions: [], excludedInstructions: [] };
  if (!context) return guidance;
  let budget = MAX_ROLE_PROFILES_CHARS;
  for (const file of context.agentProfiles?.[role] ?? []) {
    const agent = context.agents?.find((candidate) => candidate.path === file);
    if (!agent || !isAgentProfilePath(file) || budget <= 0) continue;
    const body = truncate(readFrontmatter((await readInside(worktree, file)) ?? "").body.trim(), Math.min(MAX_PROFILE_CHARS, budget));
    if (!body) continue;
    budget -= body.length;
    guidance.profiles.push({ name: agent.name, path: file, body, ...(agent.skills?.length ? { skills: agent.skills } : {}) });
  }
  if (!isReviewerRole(role)) return guidance;
  budget = MAX_REVIEW_INSTRUCTIONS_CHARS;
  for (const scope of context.instructionScopes ?? []) {
    if (!isScopedInstructionPath(scope.path)) continue;
    if (scope.excludeAgent === "code-review") guidance.excludedInstructions.push(scope.path);
    if (scope.excludeAgent !== "coding-agent" || budget <= 0) continue;
    const body = truncate(readFrontmatter((await readInside(worktree, scope.path)) ?? "").body.trim(), budget);
    if (!body) continue;
    budget -= body.length;
    guidance.reviewInstructions.push({ path: scope.path, ...(scope.applyTo ? { applyTo: scope.applyTo } : {}), body });
  }
  return guidance;
}

/** Reads a repository file from a worktree; null when missing or when it (or a link in its path) leads outside the worktree. */
async function readInside(worktree: string, file: string): Promise<string | null> {
  try {
    const root = await fs.promises.realpath(worktree);
    const real = await fs.promises.realpath(path.resolve(worktree, file));
    const relative = path.relative(root, real);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return await fs.promises.readFile(real, "utf8");
  } catch {
    return null;
  }
}

export function describeContext(context: RepoContext): string {
  const standards = context.standards;
  const parts = [
    context.instructions.length ? `${context.instructions.length} instruction file(s)` : null,
    context.guides.length ? `${context.guides.length} guide(s)` : null,
    context.designDocs.length ? `${context.designDocs.length} design doc(s)` : null,
    context.skills.length ? `${context.skills.length} repo skill(s)` : null,
    context.agents?.length ? `${context.agents.length} custom agent(s)` : null,
    context.prompts?.length ? `${context.prompts.length} prompt file(s)` : null,
    standards && standards.locations.some((location) => location.exists) ? `coding standards: ${standards.locations.length} location(s) ${STANDARDS_SOURCE_LABELS[standards.source]}` : null,
    context.validation.length ? `validation: ${context.validation.join(", ")}` : null,
    context.techSkills?.length ? `best practices: ${context.techSkills.join(", ")}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "no repository guidance found; agents use the hub's best-practice skills";
}

const STANDARDS_SOURCE_LABELS: Record<StandardsSource, string> = {
  "routing-skill": "named by the retro routing skill",
  "hub-config": "set in the hub",
  "reviewer-profile": "named by the reviewer's profile",
  instructions: "in instruction files",
  default: "in a standards document",
};
