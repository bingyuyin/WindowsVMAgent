import fs from "node:fs";
import path from "node:path";
import type { Bus } from "./bus.ts";
import { discoverContext } from "./context.ts";
import { cloneRepo, initRepository, inspectRepo, listBranches, resolveCommit } from "./git.ts";
import { MAX_CONFIGURED_STANDARDS, normalizeRepoPath } from "./standards.ts";
import type { Store } from "./store.ts";
import { ACTIVE_STATUSES, type CodingStandards, type Repo } from "./types.ts";
import { errorMessage, HttpError, nowIso, slugify, truncate } from "./util.ts";

export interface RegisterRepoInput {
  path?: string;
  cloneUrl?: string;
  name?: string;
  /** Create a git repository in a plain folder (git init + initial commit of its contents). */
  initGit?: boolean;
}

const CLONE_URL = /^(https:\/\/|ssh:\/\/|git@)[^\s]+$/i;

export class RepoService {
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly reposDir: string;

  constructor(store: Store, bus: Bus, reposDir: string) {
    this.store = store;
    this.bus = bus;
    this.reposDir = reposDir;
  }

  list(): readonly Repo[] {
    return this.store.repos;
  }

  get(id: string): Repo {
    const repo = this.store.getRepo(id);
    if (!repo) throw new HttpError(404, `Repository ${id} not found`);
    return repo;
  }

  async register(input: RegisterRepoInput): Promise<Repo> {
    const requestedName = typeof input.name === "string" ? input.name.trim() : "";
    let directory: string;
    if (typeof input.cloneUrl === "string" && input.cloneUrl.trim()) {
      const url = input.cloneUrl.trim();
      if (!CLONE_URL.test(url)) throw new HttpError(400, "Clone URL must start with https://, ssh:// or git@");
      const name = requestedName || repoNameFromUrl(url);
      directory = input.path?.trim() ? path.resolve(input.path.trim()) : path.join(this.reposDir, slugify(name, 60));
      if (fs.existsSync(directory) && fs.readdirSync(directory).length) {
        throw new HttpError(409, `Clone destination already exists and is not empty: ${directory}`);
      }
      try {
        await cloneRepo(url, directory);
      } catch (error) {
        throw new HttpError(400, `Clone failed: ${errorMessage(error)}`);
      }
    } else if (typeof input.path === "string" && input.path.trim()) {
      directory = path.resolve(input.path.trim());
    } else {
      throw new HttpError(400, "Provide a local repository path or a clone URL");
    }

    let info;
    try {
      info = await inspectRepo(directory);
    } catch (error) {
      const notGit = fs.existsSync(directory) && fs.statSync(directory).isDirectory() && /Not a git repository/.test(errorMessage(error));
      if (!notGit) throw new HttpError(400, errorMessage(error));
      if (!input.initGit) {
        throw new HttpError(400, `${directory} is not a git repository. Enable “Initialize git in this folder” to let the hub create one, so agents can work on isolated branches.`);
      }
      try {
        await initRepository(directory);
        info = await inspectRepo(directory);
      } catch (initError) {
        throw new HttpError(400, `Could not initialize git in ${directory}: ${errorMessage(initError)}`);
      }
    }
    if (!info.headSha) throw new HttpError(400, "The repository has no commits yet; commit something first");
    const existing = this.store.repos.find((repo) => samePath(repo.path, info.root));
    if (existing) throw new HttpError(409, `Already registered as '${existing.name}'`);

    const name = requestedName || path.basename(info.root);
    const repo: Repo = {
      id: this.uniqueId(slugify(name, 40)),
      name,
      path: info.root,
      defaultBranch: info.branch ?? "HEAD",
      remoteUrl: info.remoteUrl,
      addedAt: nowIso(),
    };
    this.store.addRepo(repo);
    this.bus.publishGlobal({ type: "repos", repos: this.store.repos });
    return repo;
  }

  remove(id: string): void {
    const repo = this.get(id);
    const active = this.store.tasks.some((task) => task.repoId === repo.id && ACTIVE_STATUSES.includes(task.status));
    if (active) throw new HttpError(409, "This repository has active tasks; cancel them first");
    this.store.removeRepo(id);
    this.bus.publishGlobal({ type: "repos", repos: this.store.repos });
  }

  async branches(id: string): Promise<{ branches: string[]; current: string | null }> {
    const repo = this.get(id);
    try {
      const [branches, info] = await Promise.all([listBranches(repo.path), inspectRepo(repo.path)]);
      return { branches, current: info.branch };
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
  }

  /**
   * Sets where the repository keeps the coding standards its code reviewer applies: repository-relative files or
   * folders (a trailing slash marks a folder not created yet). An empty list lets the hub find them.
   */
  update(id: string, body: Record<string, unknown>): Repo {
    const repo = this.get(id);
    if (!("standards" in body)) throw new HttpError(400, "Nothing to change: send 'standards'");
    this.store.updateRepo(repo.id, { standards: parseStandards(body.standards) });
    this.bus.publishGlobal({ type: "repos", repos: this.store.repos });
    return repo;
  }

  /** Where the repository keeps its coding standards, as the hub finds them where a new task would start. */
  async standards(id: string): Promise<CodingStandards & { ref: string; sha: string }> {
    const repo = this.get(id);
    try {
      const ref = (await inspectRepo(repo.path)).branch || repo.defaultBranch || "HEAD";
      const sha = await resolveCommit(repo.path, ref);
      const context = await discoverContext(repo.path, sha, { standards: repo.standards });
      return { ...context.standards!, ref, sha };
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
  }

  private uniqueId(base: string): string {
    let candidate = base;
    for (let i = 2; this.store.getRepo(candidate); i++) candidate = `${base}-${i}`;
    return candidate;
  }
}

function repoNameFromUrl(url: string): string {
  const last = url.replace(/\/+$/, "").split(/[/:]/).pop() ?? "repo";
  return last.replace(/\.git$/i, "") || "repo";
}

/** A list of repository-relative paths, or a text with one per line (or comma-separated). */
function parseStandards(value: unknown): string[] {
  if (value === null || value === undefined || value === "") return [];
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\r\n,]+/) : null;
  if (!items) throw new HttpError(400, "'standards' must be a list of repository paths (or a text with one per line)");
  const paths = new Map<string, string>();
  for (const item of items) {
    if (typeof item !== "string") throw new HttpError(400, "'standards' must hold repository paths");
    const raw = item.trim();
    if (!raw) continue;
    if (raw.length > 300) throw new HttpError(400, `'standards': ${truncate(raw, 60)} is too long (at most 300 characters)`);
    const normalized = normalizeRepoPath(raw);
    if (/^[a-z]:/i.test(raw) || /^(\\\\|\/\/)/.test(raw) || /^[a-z][\w+.-]*:\/\//i.test(raw) || raw.startsWith("~") || !normalized || normalized.split("/").some((part) => part === ".." || part === ".")) {
      throw new HttpError(400, `'standards': ${truncate(raw, 60)} is not a path inside the repository (write it relative to the repository's root, e.g. docs/coding-standards.md)`);
    }
    const value = `${normalized}${/[\\/]$/.test(raw) ? "/" : ""}`;
    if (!paths.has(normalized.toLowerCase())) paths.set(normalized.toLowerCase(), value);
  }
  if (paths.size > MAX_CONFIGURED_STANDARDS) throw new HttpError(400, `'standards': at most ${MAX_CONFIGURED_STANDARDS} paths`);
  return [...paths.values()];
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}
