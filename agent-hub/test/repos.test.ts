import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Bus } from "../src/bus.ts";
import { RepoService } from "../src/repos.ts";
import { Store } from "../src/store.ts";
import { git } from "./helpers.ts";

test("registers a plain folder only after opting in to git init", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-repos-"));
  try {
    const folder = path.join(root, "notes");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "a.md"), "# A\n");
    const store = new Store(path.join(root, "data"));
    store.load();
    const repos = new RepoService(store, new Bus(), path.join(root, "data", "repos"));

    await assert.rejects(repos.register({ path: folder }), /not a git repository/);
    assert.equal(fs.existsSync(path.join(folder, ".git")), false);

    const repo = await repos.register({ path: folder, initGit: true });
    assert.equal(repo.name, "notes");
    assert.match(git(folder, "log", "--oneline"), /Initial commit/);
    assert.equal(git(folder, "show", "HEAD:a.md"), "# A");
    await assert.rejects(repos.register({ path: folder }), /Already registered/);
    store.flushAllSync();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("sets where a repository keeps its coding standards, and shows where the hub finds them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-repos-"));
  try {
    const folder = path.join(root, "app");
    fs.mkdirSync(path.join(folder, "docs", "rules"), { recursive: true });
    fs.writeFileSync(path.join(folder, "docs", "rules", "naming.md"), "# Naming\n");
    git(folder, "init", "-q", "-b", "main");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "initial");
    const sha = git(folder, "rev-parse", "HEAD");
    const store = new Store(path.join(root, "data"));
    store.load();
    const repos = new RepoService(store, new Bus(), path.join(root, "data", "repos"));
    const repo = await repos.register({ path: folder });

    const found = await repos.standards(repo.id);
    assert.deepEqual(
      [found.source, found.locations, found.ref, found.sha],
      ["default", [{ path: "CODING_STANDARDS.md", kind: "file", exists: false }], "main", sha],
    );

    const updated = repos.update(repo.id, { standards: "docs/rules/\r\n.\\.github\\skills\\style\\SKILL.md, DOCS/RULES\n\n" });
    assert.deepEqual(updated.standards, ["docs/rules/", ".github/skills/style/SKILL.md"]);
    const configured = await repos.standards(repo.id);
    assert.deepEqual(
      [configured.source, configured.locations.map((location) => [location.path, location.kind, location.exists])],
      [
        "hub-config",
        [
          ["docs/rules", "folder", true],
          [".github/skills/style/SKILL.md", "file", false],
        ],
      ],
    );
    store.flushAllSync();
    const reloaded = new Store(path.join(root, "data"));
    reloaded.load();
    assert.deepEqual(reloaded.getRepo(repo.id)?.standards, ["docs/rules/", ".github/skills/style/SKILL.md"]);

    for (const [body, error] of [
      [{}, /Nothing to change: send 'standards'/],
      [{ standards: 5 }, /'standards' must be a list of repository paths/],
      [{ standards: [5] }, /'standards' must hold repository paths/],
      [{ standards: ["C:\\rules.md"] }, /C:\\rules\.md is not a path inside the repository/],
      [{ standards: ["\\\\server\\share\\rules.md"] }, /is not a path inside the repository/],
      [{ standards: ["docs/../../secret.md"] }, /is not a path inside the repository/],
      [{ standards: ["https://example.com/rules.md"] }, /is not a path inside the repository/],
      [{ standards: [`docs/${"x".repeat(300)}.md`] }, /is too long \(at most 300 characters\)/],
      [{ standards: Array.from({ length: 21 }, (_, index) => `docs/${index}.md`) }, /at most 20 paths/],
    ] as const) {
      assert.throws(() => repos.update(repo.id, body as Record<string, unknown>), error);
    }
    assert.deepEqual(store.getRepo(repo.id)?.standards, ["docs/rules/", ".github/skills/style/SKILL.md"], "a refused change changes nothing");
    assert.deepEqual(repos.update(repo.id, { standards: "docs/C#/standards.md\ndocs/F#-style.md" }).standards, ["docs/C#/standards.md", "docs/F#-style.md"], "paths keep their #");
    assert.equal(repos.update(repo.id, { standards: [] }).standards, undefined, "an empty list lets the hub find them");
    assert.throws(() => repos.update("nope", { standards: [] }), /Repository nope not found/);
    store.flushAllSync();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
