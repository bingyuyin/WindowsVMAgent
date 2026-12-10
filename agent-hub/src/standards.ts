import path from "node:path";
import type { AgentRole, CodingStandards, ContextAgent, ContextSkill, StandardsLocation, StandardsSource } from "./types.ts";
import { truncate } from "./util.ts";

/**
 * Where a repository keeps the coding standards its code reviewer applies - design T-041's "standards locations". No
 * file of a fixed name is required: the hub takes the first of these that names any, in this order:
 * (a) the repository's retro routing skill (`agent-retro`), its part about coding standards;
 * (b) the hub's setting for the repository (Repositories page);
 * (c) the files the code reviewer's agent profile tells it to read (the profile itself when it names none);
 * (d) a standards document at the root or in docs/ (CODING_STANDARDS.md, CODING_GUIDELINES.md, STYLEGUIDE.md, ...);
 * (e) the path-specific instruction files the code reviewer loads (which count as homes with every other source too);
 * with none of these, CODING_STANDARDS.md at the root - only proposed for creation, which the user approves.
 * Retrospectives send their coding-standards proposals there, because a rule the reviewer does not load has no effect.
 */

/** The hub's default home for coding standards in a repository that has none. */
export const DEFAULT_STANDARDS_FILE = "CODING_STANDARDS.md";

const ROUTING_SKILL_FILES = [
  ".github/skills/agent-retro/SKILL.md",
  ".agents/skills/agent-retro/SKILL.md",
  ".claude/skills/agent-retro/SKILL.md",
  ".copilot/skills/agent-retro/SKILL.md",
  "skills/agent-retro/SKILL.md",
  "docs/agent-retro/SKILL.md",
];
/** The roles that review code: their profiles name the files that hold the standards they apply. */
const REVIEWER_ROLES: readonly AgentRole[] = ["code-reviewer", "lead-reviewer", "peer-reviewer"];
const AGENT_PROFILE_FILE = /^(\.github\/agents|\.claude\/agents|\.github\/chatmodes)\//i;
/** A standards document at the root (or in docs/), named as one. */
const STANDARDS_DOCUMENT = /^(docs\/)?(coding[-_]?(standards|guidelines|conventions)|style[-_]?guide|styleguide|conventions)\.md$/i;
/** Files that can hold rules: documents and rule registries (YAML) - not scripts, data or binaries. */
const RULES_FILE = /\.(md|mdx|markdown|txt|rst|adoc|ya?ml)$/i;
const MARKDOWN_FILE = /\.(md|mdx|markdown)$/i;
/**
 * How a generated file says so (principles mined from review comments, say): it is regenerated, not edited. Only a
 * banner counts - a comment or a line of its own near the top - never a rule that mentions generated code.
 */
const GENERATED_MARKER = /^\(?(auto-?generated\b|generated\s*(:|by\b|from\b|on\b|with\b)|(this|the) (file|document|page) (is|was) (auto-?)?generated\b)/i;
const LIST_ITEM = /^([-*+]|\d+[.)])\s/;
/** Linter, analyzer and formatter configuration: where a mechanical rule becomes a check. */
const CHECK_CONFIGS =
  /(^|\/)(\.editorconfig|\.globalconfig|[^/]+\.globalconfig|[^/]+\.ruleset|stylecop\.json|bannedsymbols[^/]*\.txt|directory\.build\.(props|targets)|\.?rustfmt\.toml|\.?clippy\.toml|deny\.toml|\.clang-format|\.clang-tidy|\.eslintrc(\.[a-z]+)?|eslint\.config\.[a-z]+|\.prettierrc(\.[a-z]+)?|prettier\.config\.[a-z]+|biome\.jsonc?|\.stylelintrc(\.[a-z]+)?|\.?ruff\.toml|\.flake8|\.?pylintrc|\.?mypy\.ini|\.golangci\.(ya?ml|toml)|psscriptanalyzersettings\.psd1|\.markdownlint[^/]*|\.yamllint[^/]*|\.pre-commit-config\.ya?ml|lefthook\.ya?ml)$/i;
const PIPELINES =
  /^(\.github\/workflows\/[^/]+\.ya?ml|\.pipelines\/.+\.ya?ml|\.azure-pipelines\/.+\.ya?ml|azure-pipelines[^/]*\.ya?ml|\.azuredevops\/.+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.ya?ml|jenkinsfile)$/i;
const MAX_LOCATIONS = 20;
const MAX_CONFIGS = 25;
const MAX_PIPELINES = 20;
/** The most paths the hub's setting for a repository holds. */
export const MAX_CONFIGURED_STANDARDS = 20;

export interface StandardsInput {
  /** The repository's tracked files at the commit. */
  files: readonly string[];
  /** A file's content at the commit (null or "" when missing). */
  read(file: string): Promise<string | null>;
  skills: readonly ContextSkill[];
  agents: readonly ContextAgent[];
  agentProfiles: Partial<Record<AgentRole, string[]>>;
  /** Path-specific instruction files the code reviewer loads (those not excluded from code review). */
  reviewInstructions: readonly string[];
  /** The hub's setting for the repository. */
  configured?: readonly string[];
}

interface Ref {
  kind: StandardsLocation["kind"];
  path: string;
  skill?: string;
  exists?: boolean;
}

/** Finds where a repository keeps its coding standards, and the checks it has (deterministic: no model involved). */
export async function resolveStandards(input: StandardsInput): Promise<CodingStandards> {
  const index = new Map(input.files.map((file) => [file.toLowerCase(), file]));
  const skills = input.skills.filter((skill) => skill.source === "repo");
  const checks = checksIn(input.files);
  const notes: string[] = [];
  const reviewerInstructions = [...new Set(input.reviewInstructions)].filter((file) => index.has(file.toLowerCase()));
  const configured: Array<{ raw: string; path: string }> = [];
  for (const raw of input.configured ?? []) {
    const entry = { raw: String(raw ?? "").trim(), path: normalizeRepoPath(raw) };
    const outside = entry.path.split("/").includes("..") || /^[a-z]:/i.test(entry.path);
    if (entry.path && !outside && !configured.some((other) => other.path.toLowerCase() === entry.path.toLowerCase()) && configured.length < MAX_CONFIGURED_STANDARDS) configured.push(entry);
  }
  const result = async (source: StandardsSource, refs: Ref[], via?: string[]): Promise<CodingStandards> => ({
    source,
    ...(via?.length ? { via } : {}),
    locations: await describe(uniqueRefs(refs).slice(0, MAX_LOCATIONS), input.read, skills),
    ...(source !== "instructions" && reviewerInstructions.length ? { reviewerInstructions } : {}),
    checks,
    ...(notes.length ? { notes } : {}),
  });

  const routing = skills.find((skill) => /^(agent-)?retro$/i.test(skill.name))?.path ?? ROUTING_SKILL_FILES.map((file) => index.get(file.toLowerCase())).find(Boolean);
  if (routing) {
    const text = await input.read(routing);
    const refs = text ? referencesIn(standardsSection(stripFrontmatter(text)), routing, index, skills) : [];
    if (refs.length) {
      if (configured.length) notes.push(`The hub's setting for this repository (${configured.map((entry) => entry.path).join(", ")}) is not used: the repository's retro routing skill names its standards.`);
      return result("routing-skill", refs, [routing]);
    }
    notes.push(`The retro routing skill ${routing} names no coding-standards files.`);
  }

  if (configured.length) {
    const refs: Ref[] = configured.map(({ raw, path: entry }) => {
      const file = index.get(entry.toLowerCase());
      if (file) {
        const skill = skills.find((candidate) => candidate.path.toLowerCase() === file.toLowerCase());
        return skill ? { kind: "skill", path: skill.path, skill: skill.name } : { kind: "file", path: file };
      }
      const prefix = `${entry.toLowerCase()}/`;
      const inside = input.files.find((candidate) => candidate.toLowerCase().startsWith(prefix));
      if (inside) return { kind: "folder", path: inside.slice(0, entry.length) };
      // Not there yet: written as a folder (a trailing slash, or no extension) it stays one.
      const folder = /[\\/]$/.test(raw) || !/\.[^/.]+$/.test(entry);
      return { kind: folder ? "folder" : "file", path: entry, exists: false };
    });
    return result("hub-config", refs);
  }

  const profiles = [...new Set(REVIEWER_ROLES.flatMap((role) => input.agentProfiles[role] ?? []))].filter((file) => index.has(file.toLowerCase()));
  if (profiles.length) {
    const refs: Ref[] = [];
    for (const profile of profiles) {
      const agent = input.agents.find((candidate) => candidate.path === profile);
      for (const name of agent?.skills ?? []) {
        const skill = skills.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
        if (skill) refs.push({ kind: "skill", path: skill.path, skill: skill.name });
      }
      const text = await input.read(profile);
      // Other agents' profiles it hands off to are not where its standards live.
      if (text) refs.push(...referencesIn(stripFrontmatter(text), profile, index, skills).filter((ref) => !profiles.includes(ref.path) && !AGENT_PROFILE_FILE.test(ref.path)));
    }
    // A profile that names no files holds its rules itself.
    return result("reviewer-profile", refs.length ? refs : profiles.map((file) => ({ kind: "file", path: file })), profiles);
  }

  const document =
    index.get(DEFAULT_STANDARDS_FILE.toLowerCase()) ??
    [...input.files].filter((file) => STANDARDS_DOCUMENT.test(file)).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  if (document) return result("default", [{ kind: "file", path: document }]);
  // Rules kept in instruction files only: no new standards document is needed.
  if (reviewerInstructions.length) return result("instructions", reviewerInstructions.map((file) => ({ kind: "file", path: file })));
  return result("default", [{ kind: "file", path: DEFAULT_STANDARDS_FILE, exists: false }]);
}

/** Normalizes a repository path someone wrote: forward slashes, no leading ./ or /, no trailing slash. */
export function normalizeRepoPath(text: unknown): string {
  return String(text ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/** A reference without what points inside the file: an anchor or query (`a.md#rules`), or a line (`a.cs:12`, `a.cs:12-20`). */
function withoutLocator(text: string): string {
  return text.replace(/[#?][^/]*$/, "").replace(/:\d+(-\d+)?$/, "");
}

/**
 * Whether a file is a home for a coding standard: one of the locations (or a file in a location's folder, a skill's
 * folder included), the reviewer's profile (to wire a new home in), or an instruction file the reviewer loads. A
 * generated file is a reference, not a home. A path that names a place inside the file (`SKILL.md#naming`) counts as
 * the file.
 */
export function isStandardsHome(standards: CodingStandards, artifact: string): boolean {
  const files = new Set<string>();
  const folders: string[] = [];
  for (const location of standards.locations) {
    if (location.generated) continue;
    const at = location.path.toLowerCase();
    if (location.kind === "folder") folders.push(at);
    else files.add(at);
    if (location.kind === "skill") folders.push(at.split("/").slice(0, -1).join("/"));
  }
  if (standards.source === "reviewer-profile") for (const file of standards.via ?? []) files.add(file.toLowerCase());
  for (const file of standards.reviewerInstructions ?? []) files.add(file.toLowerCase());
  const home = (candidate: string) => {
    const target = normalizeRepoPath(candidate).toLowerCase();
    if (!target || target.split("/").includes("..")) return false;
    return files.has(target) || folders.some((folder) => folder && target.startsWith(`${folder}/`));
  };
  return home(artifact) || home(withoutLocator(String(artifact ?? "").trim()));
}

/** Where the locations came from, in a few words (for prompts, messages and the UI). */
export function describeStandardsSource(standards: CodingStandards): string {
  // A retrospective's record may come from another hub (Data sync).
  const via = (Array.isArray(standards.via) ? standards.via : []).map((file) => `\`${file}\``).join(", ");
  switch (standards.source) {
    case "routing-skill":
      return `named in the repository's retro routing skill ${via}`;
    case "hub-config":
      return "set for this repository in Agent Hub (Repositories page)";
    case "reviewer-profile":
      return `named in the code reviewer's agent profile ${via}`;
    case "instructions":
      return "the repository's path-specific instruction files, which the code reviewer loads";
    default:
      return Array.isArray(standards.locations) && standards.locations[0]?.exists
        ? "the repository's coding-standards document"
        : `none found: \`${DEFAULT_STANDARDS_FILE}\` at the root is the hub's default (its reviewers read it once it exists; it is created only if you approve)`;
  }
}

/**
 * The part of a routing skill about coding standards: the section under a heading that mentions them (its sub-headings
 * included, up to the next heading of the same or a higher level), and lines elsewhere that mention them.
 */
function standardsSection(markdown: string): string {
  const lines: string[] = [];
  let level = 0;
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const depth = heading[1]!.length;
      if (level && depth <= level) level = 0;
      if (!level && /standard/i.test(heading[2]!)) level = depth;
    }
    if (level || /standard/i.test(line)) lines.push(line);
  }
  return lines.join("\n");
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[^\n]*(\r?\n|$)/, "");
}

/**
 * The repository skills and rule files a text names: in backticks, as link targets, as paths (repository-relative, or
 * relative to the file that names them), and skill names written out - in the order the text names them.
 */
function referencesIn(markdown: string, from: string, index: ReadonlyMap<string, string>, skills: readonly ContextSkill[]): Ref[] {
  const text = markdown.replace(/\\/g, "/");
  const found: Array<Ref & { at: number }> = [];
  const add = (ref: Ref | null, at: number) => {
    if (ref) found.push({ ...ref, at });
  };
  for (const match of text.matchAll(/`([^`\n]{1,300})`/g)) add(resolveRef(match[1]!, from, index, skills), match.index);
  for (const match of text.matchAll(/\]\(([^)\s]{1,300})\)/g)) add(resolveRef(match[1]!, from, index, skills), match.index);
  for (const match of text.matchAll(/(?:^|[\s(<"'[|])((?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+\/?)/gm)) add(resolveRef(match[1]!, from, index, skills), match.index);
  // A skill named in prose; only names with a hyphen or underscore, so ordinary words are not taken for skills. A name
  // inside a path (a file in the skill's folder) is not a mention of the skill.
  for (const skill of skills) {
    if (!/[-_]/.test(skill.name)) continue;
    const match = new RegExp(`(?<![\\w./-])${skill.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`, "i").exec(text);
    if (match) add({ kind: "skill", path: skill.path, skill: skill.name }, match.index);
  }
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...ref }) => ref);
}

function resolveRef(token: string, from: string, index: ReadonlyMap<string, string>, skills: readonly ContextSkill[]): Ref | null {
  const raw = token.trim().replace(/\\/g, "/");
  const skill = skills.find((candidate) => candidate.name.toLowerCase() === raw.toLowerCase());
  if (skill) return { kind: "skill", path: skill.path, skill: skill.name };
  if (/\s/.test(raw) || /^[a-z][\w+.-]*:\/\//i.test(raw) || /^[a-z]:/i.test(raw)) return null;
  // The path as written (`docs/C#/rules.md`), then without what points inside the file (`rules.md#naming`, `a.yml:12`).
  const trimmed = raw.replace(/[.,;:)]+$/, "");
  const candidates: string[] = [];
  for (const form of new Set([trimmed, withoutLocator(trimmed)])) {
    if (!form) continue;
    if (/^\.\.?\//.test(form)) candidates.push(path.posix.normalize(path.posix.join(path.posix.dirname(from), form)));
    candidates.push(form);
  }
  for (const candidate of candidates) {
    const normalized = normalizeRepoPath(candidate);
    if (!normalized || normalized === "." || normalized.split("/").includes("..")) continue;
    const file = index.get(normalized.toLowerCase());
    if (file) {
      const owner = skills.find((candidateSkill) => candidateSkill.path.toLowerCase() === file.toLowerCase());
      if (owner) return { kind: "skill", path: owner.path, skill: owner.name };
      return RULES_FILE.test(file) ? { kind: "file", path: file } : null;
    }
    // A skill's folder names the skill.
    const owner = skills.find((candidateSkill) => candidateSkill.path.toLowerCase() === `${normalized.toLowerCase()}/skill.md`);
    if (owner) return { kind: "skill", path: owner.path, skill: owner.name };
  }
  return null;
}

function uniqueRefs(refs: readonly Ref[]): Ref[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = ref.path.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function describe(refs: readonly Ref[], read: StandardsInput["read"], skills: readonly ContextSkill[]): Promise<StandardsLocation[]> {
  const locations: StandardsLocation[] = [];
  for (const ref of refs) {
    const location: StandardsLocation = { path: ref.path, kind: ref.kind, ...(ref.skill ? { skill: ref.skill } : {}), exists: ref.exists ?? true };
    if (location.exists && ref.kind !== "folder") {
      const text = (await read(ref.path)) ?? "";
      if (text) {
        location.lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        const body = stripFrontmatter(text);
        const description =
          skills.find((skill) => skill.path === ref.path)?.description ||
          /^description:\s*["']?(.+?)["']?\s*$/m.exec(text.slice(0, text.length - body.length))?.[1] ||
          (MARKDOWN_FILE.test(ref.path) ? /^#{1,3}\s+(.+)$/m.exec(body)?.[1] : firstCommentLine(body)) ||
          "";
        if (description.trim()) location.description = truncate(description.trim(), 200);
        if (looksGenerated(ref.path, body)) location.generated = true;
      }
    }
    locations.push(location);
  }
  return locations;
}

/**
 * Whether a file's first lines say it was generated: a comment (`<!-- ... -->`, or `#`, `//`, `;` in other files) or a
 * line of its own (`Generated: 2026-04-08`, `> Auto-generated by ...`) that starts with the marker, or DO NOT EDIT in
 * capitals. List items and headings are a hand-written file's rules and titles ("- Do not edit generated code").
 */
function looksGenerated(file: string, body: string): boolean {
  const markdown = MARKDOWN_FILE.test(file);
  let fenced = false;
  let seen = 0;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line) continue;
    if (++seen > 8) break;
    if (LIST_ITEM.test(line)) continue;
    if (/\bDO NOT EDIT\b/.test(line)) return true;
    const comment = /^<!--\s*(.*?)\s*(-->)?$/.exec(line) ?? (markdown ? null : /^(?:#+|\/\/+|;+)\s*(.*)$/.exec(line));
    if (comment) {
      if (GENERATED_MARKER.test(comment[1]!)) return true;
      continue;
    }
    // A markdown heading starts with `#`, so it never starts with the marker.
    if (GENERATED_MARKER.test(line.replace(/^>\s*/, "").replace(/^[*_](?![*_])/, ""))) return true;
  }
  return false;
}

/** The first comment line with words in it (a YAML or text file's title), its comment marks removed. */
function firstCommentLine(text: string): string {
  for (const line of text.split(/\r?\n/).slice(0, 30)) {
    const words = line.replace(/^\s*(#+|\/\/+|\/\*+|\*+|--+|;+)?\s*/, "").replace(/\s*(\*\/)?\s*$/, "");
    if (/[a-z]{2}/i.test(words)) return words;
  }
  return "";
}

/** The repository's linter, analyzer and formatter configuration and its CI pipelines, shallowest first. */
function checksIn(files: readonly string[]): CodingStandards["checks"] {
  const shallowFirst = (a: string, b: string) => a.split("/").length - b.split("/").length || a.localeCompare(b);
  const configs = files.filter((file) => CHECK_CONFIGS.test(file)).sort(shallowFirst);
  const pipelines = files.filter((file) => PIPELINES.test(file)).sort(shallowFirst);
  const more = Math.max(0, configs.length - MAX_CONFIGS) + Math.max(0, pipelines.length - MAX_PIPELINES);
  return { configs: configs.slice(0, MAX_CONFIGS), pipelines: pipelines.slice(0, MAX_PIPELINES), ...(more ? { more } : {}) };
}
