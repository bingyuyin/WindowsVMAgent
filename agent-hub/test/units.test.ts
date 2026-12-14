import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createPermissionPolicy, evaluatePermission, isReadOnlyCommand, parseGitCommand, splitCommandText } from "../src/agents/policy.ts";
import { describeTool, forwardEvent, toolTarget } from "../src/agents/copilotDriver.ts";
import { recoveryPrompt, restartNote, contextBlock, systemPromptFor, unitTestFailurePrompt } from "../src/agents/prompts.ts";
import { buildSubmitTools } from "../src/agents/tools.ts";
import { describeBuild, fingerprint, readBuildInfo } from "../src/build.ts";
import {
  assignProfiles,
  availableSkillsForRole,
  classifyProfileName,
  filesNamedIn,
  frontmatterList,
  loadHubSkills,
  readFrontmatter,
  relatedRepoViews,
  reposNamedIn,
  requiredRepoSkills,
  roleGuidance,
  ROLE_SKILLS,
  skillsForRole,
  skillsNamedIn,
  techSkillsFor,
  type RepoIdentity,
} from "../src/context.ts";
import { docForPrompt, docForViewer, documentProblem, formatOfPath, isDocumentPath, loadDocTemplates, renderDocTemplate } from "../src/docs.ts";
import { numstatBetween, removeFolder } from "../src/git.ts";
import { parseSettingsPatch } from "../src/http/api.ts";
import { branchWebUrl, parseRemote, pullRequestPageUrl, remoteLocation, sanitizeRemoteUrl } from "../src/remote.ts";
import { curate, defaultReviewBody, normalizeFinal, normalizeFindings, normalizePositions, normalizeSignoff, reviseCurated, toFinalReview } from "../src/review/discussion.ts";
import { commentableLines, formatComment, mainReviewBody, pendingChanges, planPublication, reviewMarkdown } from "../src/review/publish.ts";
import { parseReviewTarget, pullRequestRef, remoteMatches } from "../src/review/target.ts";
import { runShellCommand } from "../src/shell.ts";
import { isStandardsHome, normalizeRepoPath, resolveStandards, type StandardsInput } from "../src/standards.ts";
import {
  rolesFor,
  rolesForStages,
  stageKindsOf,
  worksDetached,
  type AgentRole,
  type CodeReview,
  type CodingStandards,
  type ContextAgent,
  type ContextSkill,
  type CuratedComment,
  type RelatedRepo,
  type RepoContext,
  type StageKind,
  type Task,
} from "../src/types.ts";
import { describeTestRun, testRunEnv } from "../src/workflow/engine.ts";
import { KeyedMutex, nowIso } from "../src/util.ts";
import { pullRequestBase } from "../src/workflow/runner.ts";
import {
  fallbackReview,
  fallbackTestRun,
  heuristicPlan,
  mergeWork,
  missingCommandFile,
  normalizePlan,
  normalizeRelatedRepos,
  normalizeReview,
  normalizeTestRun,
  normalizeUnitTests,
  normalizeWork,
  reviewRequestIn,
  reviewTargetIn,
} from "../src/workflow/submissions.ts";
import { createZip } from "../src/zip.ts";
import { readZip } from "./helpers.ts";

const cwd = path.resolve("/work/tree");
const author = { readOnly: false, workingDirectory: cwd };
const reviewer = { readOnly: true, workingDirectory: cwd };
/** A text as a regular expression that matches it literally. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const shell = (text: string, commands: Array<{ identifier: string; readOnly: boolean }>, extra: object = {}) => ({
  kind: "shell",
  fullCommandText: text,
  commands,
  ...extra,
});

describe("permission policy", () => {
  test("authors may edit inside the worktree but not outside", () => {
    assert.equal(evaluatePermission({ kind: "write", fileName: path.join(cwd, "src/a.ts") }, author).kind, "approve-once");
    assert.equal(evaluatePermission({ kind: "write", fileName: "src/relative.ts" }, author).kind, "approve-once");
    assert.equal(evaluatePermission({ kind: "write", fileName: path.resolve("/etc/passwd") }, author).kind, "reject");
  });

  test("reviewers are read-only", () => {
    assert.equal(evaluatePermission({ kind: "write", fileName: path.join(cwd, "a.ts") }, reviewer).kind, "reject");
    assert.equal(evaluatePermission(shell("git diff HEAD~1", [{ identifier: "git", readOnly: true }]), reviewer).kind, "approve-once");
    assert.equal(evaluatePermission(shell("git commit -m x", [{ identifier: "git", readOnly: false }]), reviewer).kind, "reject");
    assert.equal(evaluatePermission(shell("npm test", [{ identifier: "npm", readOnly: false }]), reviewer).kind, "reject");
    assert.equal(evaluatePermission(shell("cat a > b", [{ identifier: "cat", readOnly: true }], { hasWriteFileRedirection: true }), reviewer).kind, "reject");
    assert.equal(evaluatePermission({ kind: "mcp", readOnly: false }, reviewer).kind, "reject");
  });

  test("blocks pushing, branch switching and global config for authors", () => {
    const git = [{ identifier: "git", readOnly: false }];
    for (const command of [
      "git push origin HEAD",
      "git -C ../other push",
      "git checkout main",
      "git checkout -b feature",
      "git switch dev",
      "git reset --hard HEAD~1",
      "git config --global user.name x",
      "npm test && git push",
      "$out = git push origin HEAD 2>&1",
      "git status # make sure it's clean\ngit push origin HEAD",
      "git add . & git push origin HEAD",
      "Write-Output a` #b; git push origin HEAD",
      "Write-Output a<#b ; git push origin HEAD",
      'Write-Output "$(git log -1 --format="%h #%s")"; git push origin HEAD',
      ...(process.platform === "win32"
        ? [
            "$m = @'\n  '@ don't won't\n'@\ngit push origin HEAD # it's",
            "Write-Output ${it's}; git push origin HEAD # '",
            "$msg=@'\nFix: don't crash\n'@\ngit commit -m $msg; git push origin HEAD # it's ready",
            `$m = @'${" ".repeat(300)}\nit's\n'@\ngit push origin HEAD # '`,
            // PowerShell runs a statement that follows a compound statement's block without a separator.
            "if ($true) { 'ready' } git push origin HEAD",
          ]
        : []),
      // Either reading counts: read as plain text, the apostrophe hides where the here-string ends.
      "$text = @'\nit's (literal); git push origin HEAD\n'@\nWrite-Output $text",
    ]) {
      assert.equal(evaluatePermission(shell(command, git), author).kind, "reject", command);
    }
    for (const command of ["git status", "git checkout -- src/a.ts", "git commit -m \"push notifications\"", "npm test", "git log -1 # what's new", "& git status 2>&1"]) {
      assert.equal(evaluatePermission(shell(command, git), author).kind, "approve-once", command);
    }
  });

  test("uses parsed command segments when the runtime provides them", () => {
    const request = shell("ignored", [{ identifier: "git", readOnly: false }], {
      commandSegments: [{ fullCommandText: "git push", identifier: "git" }],
    });
    assert.equal(evaluatePermission(request, author).kind, "reject");
    // A request the hub cannot check is refused, not allowed.
    const malformed = { kind: "shell", commandSegments: [{ identifier: "git" }] } as never;
    assert.deepEqual(createPermissionPolicy(author)(malformed), { kind: "reject", feedback: "The hub could not check this request. Try a simpler command." });
  });

  test("reviewers may chain read-only commands even when the runtime reports one opaque command", () => {
    // Observed from the runtime: a PowerShell line reported as a single non-read-only command.
    const text = "git status --short; git diff --no-ext-diff --unified=3 acf07dabff..HEAD -- README.md src/calc.js";
    assert.equal(evaluatePermission(shell(text, [{ identifier: text, readOnly: false }]), reviewer).kind, "approve-once");
    const pipeline = 'Get-Content README.md | Select-String -Pattern "a|b" | Select-Object -First 5';
    assert.equal(evaluatePermission(shell(pipeline, [{ identifier: pipeline, readOnly: false }]), reviewer).kind, "approve-once");
    assert.equal(evaluatePermission(shell("Select-String -Pattern git README.md", []), reviewer).kind, "approve-once");
    for (const command of ["git status; Remove-Item src -Recurse", "git diff | Out-File d.txt", "npm test", "git stash"]) {
      assert.equal(evaluatePermission(shell(command, [{ identifier: command, readOnly: false }]), reviewer).kind, "reject", command);
    }
  });

  test("reviewers' commands are judged by what they run, not by the values and arguments in them", () => {
    const decide = (text: string) => evaluatePermission(shell(text, [{ identifier: text, readOnly: false }]), reviewer);
    const refused = (text: string, reason: RegExp) => {
      const decision = decide(text);
      assert.equal(decision.kind, "reject", text);
      assert.match(decision.kind === "reject" ? decision.feedback : "", reason, text);
    };
    assert.equal(decide("git check-ignore -v docs/design.html").kind, "approve-once");
    assert.equal(decide("git -C ../other log -1").kind, "approve-once", "reading another repository is still reading");
    refused('git -c "core.pager=rm -rf src" log', /'git log' with that option can write a file, run a program/);
    refused("python tools/check.py", /'python' runs a program or script, which may change files\. Read the code instead .* ask the author for any output you need/);
    refused("'notes' > notes.txt", /commands that write files \(output redirection\)/);
    // Reviewers are told up front, so they do not spend a call finding out in every round.
    const env = { worktree: cwd, branch: null, taskBranch: "t", baseSha: "abc1234567" };
    for (const role of ["code-reviewer", "design-reviewer", "doc-reviewer", "lead-reviewer"] as const) {
      assert.match(systemPromptFor(role, env), /Interpreters and scripts cannot run \(python, node, `\.` or `&` on a script\): read the code instead, and ask the author for any output you need/, role);
    }
    if (process.platform !== "win32") return;
    // PowerShell, as the agents write it: values assigned to variables (not commands), here-strings, filters and loops
    // whose blocks only read, ranges and continued lines. Each of these was refused in a task's retrospective.
    for (const text of [
      "Get-ChildItem | ? { $_.Name -like '*.rs' } | % { $_.FullName }",
      "$range = '5e745ab352..041f8c245e'; git diff --stat $range",
      "$sha = '08af28bdd0'; git show --stat $sha",
      "$marker = 'marker'; Select-String -Path docs\\*.md -Pattern $marker",
      '$text = @"\nline one\n"@\n$text.Split("`n").Count',
      "@('src', 'docs') | ForEach-Object { Get-ChildItem $_ -Recurse | Measure-Object }",
      "foreach ($file in Get-ChildItem src -Filter *.rs) { Select-String -Path $file.FullName -Pattern 'unsafe' }",
      "Get-Content README.md | ForEach-Object { if ($_ -match 'TODO') { $_ } }",
      "$files = git diff --name-only HEAD~1; $files.Count",
      "git log --oneline `\n  HEAD~3..HEAD",
      "Get-ChildItem | % -Process { $_.Name } -ThrottleLimit 5",
      "git diff --name-only 2>&1 > $null",
    ]) {
      assert.equal(decide(text).kind, "approve-once", text);
    }
    // What a block, a value or a loop could hide is still found, and the rejection names it.
    refused("Get-ChildItem | % { Remove-Item $_ }", /'remove-item' may have side effects/);
    refused("foreach ($file in Remove-Item build) { }", /'remove-item' may have side effects/);
    refused("Get-ChildItem | Where-Object { $_.Delete(); $true }", /the \.NET method 'Delete' may change something/);
    refused("Get-ChildItem | % Delete", /'%' given a member name calls that method on each object/);
    refused("$name = 'Delete'; Get-ChildItem | ForEach-Object -MemberName $name", /'foreach-object' given a member name/);
    refused("$env:GIT_EXTERNAL_DIFF = git log -1 --format=%s", /assigning to '\$env:GIT_EXTERNAL_DIFF' may change files or what later commands do/);
    refused("${function:Get-ChildItem} = 'Remove-Item -Recurse src'", /assigning to '\$\{function:Get-ChildItem\}'/);
    refused("(Get-Item a.txt).IsReadOnly = $false", /assigning to '\(Get-Item a\.txt\)\.IsReadOnly'/);
    refused("Get-Content a.txt 2> errors.txt", /output redirection/);
    refused(". .\\build.ps1", /'\.' runs a program or script/);
    refused("7z x archive.zip", /'7z' may have side effects/);
    // PowerShell starts a statement right after a compound statement's block, without a separator.
    for (const text of ["if (Test-Path a.txt) { 'found' } Remove-Item a.txt", "if ($found) {\n  'found'\n} Remove-Item a.txt", "do { 'once' } while ($false) Remove-Item a.txt", "try { } catch { } $gone = Remove-Item a.txt"]) {
      refused(text, /'remove-item' may have side effects/);
    }
    for (const text of ["if (Test-Path README.md) { Get-Content README.md } else { 'none' }", "$i = 0; do { $i++ } while ($i -lt 3)", "try { Get-Content x -ErrorAction Stop } catch { 'missing' }"]) {
      assert.equal(decide(text).kind, "approve-once", text);
    }
    // The default parameters every later command runs with would turn `… | %` into a method call.
    refused("$PSDefaultParameterValues = @{ 'ForEach-Object:MemberName' = 'Delete' }", /assigning to '\$PSDefaultParameterValues'/);
    // The chat's stricter reading refuses the same.
    for (const text of ["Get-ChildItem | % Delete", "foreach ($file in Remove-Item build) { }", "$alias:gci = 'Remove-Item'", "Get-ChildItem | % { $env:PATH = 'C:\\tools' }"]) {
      assert.equal(isReadOnlyCommand(shell(text, [{ identifier: text, readOnly: false }])), false, text);
    }
  });

  test("authors cannot hide a push inside a chained PowerShell line", () => {
    const text = "npm test; git push origin HEAD";
    assert.equal(evaluatePermission(shell(text, [], { commandSegments: [{ fullCommandText: text, identifier: text }] }), author).kind, "reject");
    assert.deepEqual(splitCommandText('git log --format="%h|%s" && echo done'), ['git log --format="%h|%s"', "echo done"]);
  });

  test("denies memory writes and reads outside the worktree", () => {
    assert.equal(evaluatePermission({ kind: "memory" }, author).kind, "reject");
    assert.equal(evaluatePermission({ kind: "read", path: path.resolve("/secrets/key") }, author).kind, "reject");
    assert.equal(evaluatePermission({ kind: "read", path: path.join(cwd, "README.md") }, reviewer).kind, "approve-once");
  });

  test("allows the agent's session scratch folder without opening the repository to reviewers", () => {
    const scratch = path.resolve("/hub/copilot-home/session-state");
    const withScratch = (base: typeof author) => ({ ...base, scratchRoots: [scratch] });
    const plan = path.join(scratch, "abc", "plan.md");
    assert.equal(evaluatePermission({ kind: "write", fileName: plan }, withScratch(reviewer)).kind, "approve-once");
    assert.equal(evaluatePermission({ kind: "read", path: plan }, withScratch(author)).kind, "approve-once");
    assert.equal(evaluatePermission({ kind: "write", fileName: path.join(cwd, "a.ts") }, withScratch(reviewer)).kind, "reject");
  });

  test("parses git global options", () => {
    assert.deepEqual(parseGitCommand('git -C "some dir" -c core.x=1 --no-pager log -1'), { subcommand: "log", args: ["-1"] });
    assert.equal(parseGitCommand("echo hello"), null);
  });
});

describe("submission validation", () => {
  test("normalizes reviews and enforces verdict consistency", () => {
    const review = normalizeReview({
      verdict: "Request Changes",
      summary: " needs work ",
      comments: [{ severity: "HIGH", file: "src\\a.ts", line: "12", body: " fix it " }],
    });
    assert.deepEqual(review, { verdict: "request_changes", summary: "needs work", comments: [{ severity: "major", file: "src/a.ts", line: 12, body: "fix it" }] });
    assert.throws(() => normalizeReview({ verdict: "request_changes", summary: "x", comments: [] }), /at least one/);
    assert.throws(() => normalizeReview({ verdict: "approve", summary: "x", comments: [{ severity: "blocker", body: "b" }] }), /approved but included/);
    assert.throws(() => normalizeReview({ verdict: "maybe", summary: "x", comments: [] }), /Invalid verdict/);
  });

  test("requires a response for every open comment", () => {
    assert.throws(() => normalizeWork({ summary: "s" }, ["C1", "C2"]), /Missing comment_responses for: C1, C2/);
    const work = normalizeWork(
      { summary: "s", comment_responses: [{ comment_id: "[c1]", status: "Addressed", note: "ok" }, { comment_id: "C9", status: "addressed", note: "?" }] },
      ["C1"],
    );
    assert.deepEqual(work.comment_responses, [{ comment_id: "C1", status: "addressed", note: "ok" }]);
  });

  test("derives a fallback verdict from free text", () => {
    assert.equal(fallbackReview("LGTM, approved.").verdict, "approve");
    assert.equal(fallbackReview("I would not approve this; changes requested").verdict, "request_changes");
    assert.equal(fallbackReview(undefined).comments.length, 1);
  });
});

describe("tool labels", () => {
  test("summarizes tool calls for the live activity feed", () => {
    assert.equal(describeTool("powershell", { command: "npm test\nmore" }, cwd), "powershell: npm test");
    assert.equal(describeTool("view", { path: path.join(cwd, "src", "a.ts") }, cwd), "view: src/a.ts");
    assert.equal(describeTool("submit_review", { verdict: "request_changes" }, cwd), "Submitting review (request changes)");
    assert.equal(describeTool("skill", { skill: "code-review" }, cwd), "Loading skill: code-review");
    assert.equal(describeTool("skill", {}, cwd), "Loading a skill");
    assert.equal(describeTool("submit_test_results", { status: "failed" }, cwd), "Submitting test results (failed)");
    assert.equal(describeTool("submit_plan", { stages: ["coding", "testing"] }, cwd), "Submitting plan (coding → testing)");
  });

  test("tells which skill a skill call loads and which file a read views", () => {
    assert.deepEqual(toolTarget("skill", { skill: " rust-migration " }, cwd), { skill: "rust-migration" });
    assert.deepEqual(toolTarget("skill", { name: "code-review" }, cwd), { skill: "code-review" });
    assert.deepEqual(toolTarget("skill", {}, cwd), {});
    assert.deepEqual(toolTarget("view", { path: ".github/skills/x/SKILL.md" }, cwd), { file: path.join(cwd, ".github", "skills", "x", "SKILL.md") });
    assert.deepEqual(toolTarget("str_replace_editor", { command: "view", path: path.join(cwd, "a.ts") }, cwd), { file: path.join(cwd, "a.ts") });
    assert.deepEqual(toolTarget("str_replace_editor", { command: "create", path: path.join(cwd, "a.ts") }, cwd), {});
    assert.deepEqual(toolTarget("powershell", { command: "view", path: "a.ts" }, cwd), {});
  });

  test("relays the skills the runtime reports the agent invoked, not its sub-agents'", () => {
    const invoked: string[] = [];
    const ignore = () => undefined;
    const observer = { onDelta: ignore, onMessage: ignore, onIntent: ignore, onToolStart: ignore, onToolDone: ignore, onUsage: ignore, onError: ignore, onInfo: ignore, onHeartbeat: ignore, onSkill: (info: { name: string }) => void invoked.push(info.name) };
    const event = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "skill.invoked", data, ...extra }) as never;
    forwardEvent(event({ name: "rust-migration", path: "/r/.github/skills/rust-migration/SKILL.md" }), observer, new Map(), cwd);
    forwardEvent(event({ name: "release-notes", path: "/r/x" }, { agentId: "sub-1" }), observer, new Map(), cwd);
    assert.deepEqual(invoked, ["rust-migration"]);
  });
});

describe("repository skills a task requires", () => {
  const skills = ["rust-migration", "rust-best-practices", "pr-description", "kusto-expertise", "contract-validation", "release-notes"].map((name) => ({ name }));
  const named = (text: string) => skillsNamedIn(skills, text);

  test("a skill is required when the request names every meaningful word of it, in any inflection", () => {
    assert.deepEqual(named("Migrate the config parser to Rust"), ["rust-migration", "rust-best-practices"]);
    assert.deepEqual(named("Fix the crash in the Rust service"), ["rust-best-practices"], "best practices apply to any work in their technology");
    assert.deepEqual(named("Migrate the database schema"), [], "a single word of the name is not enough");
    assert.deepEqual(named("Write the PR description"), ["pr-description"]);
    assert.deepEqual(named("Prepare the description"), [], "short words match whole words only");
    assert.deepEqual(named("Validate the contracts after the change"), ["contract-validation"]);
    assert.deepEqual(named("Write a Kusto query for the dashboard"), []);
    assert.deepEqual(named("Add release notes for 2.1"), ["release-notes"]);
    assert.deepEqual(named("Do not release it yet"), [], "\"not\" is not \"notes\"");
    assert.deepEqual(skillsNamedIn([{ name: "skills" }, { name: "the-best" }], "the best skills"), [], "a name of filler words only never matches");
    // Whole words only: a word that starts with, contains or extends a name's word does not name it.
    const tech = ["java", "auth", "react", "go", "git-workflow"].map((name) => ({ name }));
    assert.deepEqual(skillsNamedIn(tech, "Port the JavaScript author page to the reactor; go through GitHub"), []);
    assert.deepEqual(skillsNamedIn(tech, "Fix the Java auth flow in React, then the git workflow. Go is next"), ["java", "auth", "react", "git-workflow"], "names of short words only (go) never match");
  });

  test("the planner names skills per stage from the repository's own; unknown names go back to it", () => {
    const base = { stages: ["coding", "testing"], rationale: "r", instructions: { coding: "c", testing: "t" }, briefing: "b" };
    const known = ["rust-migration", "release-notes"];
    assert.deepEqual(normalizePlan({ ...base, skills: { Code: ["Rust-Migration", "rust-migration"], tests: "release-notes, rust-migration", document: ["release-notes"] } }, known).skills, {
      coding: ["rust-migration"],
      testing: ["release-notes", "rust-migration"],
    });
    assert.equal(normalizePlan({ ...base, skills: { coding: [] } }, known).skills, undefined);
    assert.equal(normalizePlan({ ...base, skills: { coding: ["anything"] } }, []).skills, undefined, "a repository without skills ignores them");
    assert.throws(
      () => normalizePlan({ ...base, skills: { coding: ["rust-best-practices"] } }, known),
      /^Error: skills\.coding: 'rust-best-practices' is not one of the repository's skills \(rust-migration, release-notes\)\. Name repository skills only/,
    );
    assert.throws(() => normalizePlan({ ...base, skills: ["rust-migration"] }, known), /`skills` must be an object/);
    const review = normalizePlan({ stages: ["review"], review_target: "#12", rationale: "r", instructions: { review: "x" }, briefing: "b", skills: { review: ["release-notes"], coding: ["rust-migration"] } }, known);
    assert.deepEqual(review.review?.skills, ["release-notes"]);
    assert.equal(review.skills, undefined);
  });
});

describe("related repositories", () => {
  const repo = (id: string, name: string, folder: string, remoteUrl: string | null = null): RepoIdentity => ({ id, name, path: path.resolve(folder), remoteUrl });
  const own = repo("hub", "WindowsVMAgent", "/src/WindowsVMAgent", "https://github.com/acme/WindowsVMAgent.git");
  const vm = repo("vm", "Compute-IaaS-VMAgent", "/src/Compute-IaaS-VMAgent", "https://acme@dev.azure.com/acme/One/_git/Compute-IaaS-VMAgent");
  const tools = repo("tools", "tools", "/opt/tools", "git@github.com:acme/tools.git");
  const inner = repo("inner", "inner-lib", "/src/WindowsVMAgent/vendor/inner");
  const sharedA = repo("a", "shared-name", "/a/shared-name");
  const sharedB = repo("b", "shared-name", "/b/shared-name");
  // Another checkout of the task's own repository.
  const copy = repo("copy", "hub-copy", "/work/WindowsVMAgent", "git@github.com:acme/WindowsVMAgent.git");
  const repos = [own, vm, tools, inner, sharedA, sharedB, copy];
  const named = (text: string) => reposNamedIn(text, repos, own.id).map(({ repo: found, match }) => `${found.id}: ${match}`);

  test("a request names another registered repository by its folder, its remote or a distinctive name", () => {
    assert.deepEqual(named(`Port the retry policy from ${path.join(vm.path, "src", "retry.rs")}`), [`vm: ${vm.path}`]);
    const slashed = vm.path.replace(/\\/g, "/").toLowerCase();
    assert.deepEqual(named(`Port it from ${slashed}/src`), [`vm: ${slashed}`], "either slash style, any case");
    assert.deepEqual(named("Use Compute-IaaS-VMAgent's retro skill here in WindowsVMAgent"), ["vm: Compute-IaaS-VMAgent"], "never the task's own");
    assert.deepEqual(named("Compare Compute-IaaS-VMAgent2 with Compute-IaaS-VMAgent-old"), [], "longer names are other names");
    assert.deepEqual(named("See https://dev.azure.com/acme/One/_git/Compute-IaaS-VMAgent?path=/x"), ["vm: dev.azure.com/acme/One/_git/Compute-IaaS-VMAgent"]);
    assert.deepEqual(named("Use the tools repo helpers"), ["tools: tools"], "a one-word name next to \"repo\"");
    assert.deepEqual(named("Use the tools in src/acme/tools/x.ts"), [], "nor as a word, nor as owner/name inside a path");
    assert.deepEqual(named("clone git@github.com:acme/tools.git, then Compute-IaaS-VMAgent"), ["tools: acme/tools", "vm: Compute-IaaS-VMAgent"], "in the order the text names them");
    assert.deepEqual(named(`Fix ${path.join(inner.path, "lib.c")}`), [`inner: ${inner.path}`], "the repository whose folder holds the path");
    assert.deepEqual(named(`Fix ${path.join(own.path, "src", "a.ts")}`), []);
    assert.deepEqual(reposNamedIn(`Fix ${path.join(inner.path, "lib.c")}`, repos, inner.id), [], "a path in the task's own repository does not name the one around it");
    assert.deepEqual(named("Align with shared-name"), [], "a name several repositories share names none of them");
    assert.deepEqual(named(`Also ${path.join(sharedB.path, "x.md")}`), [`b: ${sharedB.path}`]);
    assert.deepEqual(named("Review https://github.com/acme/WindowsVMAgent/pull/42 and acme/WindowsVMAgent#17"), [], "nor does a remote: another checkout of the task's own repository");
    assert.deepEqual(named("Compare it with hub-copy"), ["copy: hub-copy"], "named on its own, it is");
  });

  test("the planner names related repositories among the other registered ones; unknown names go back to it", () => {
    const candidates = [vm, tools];
    assert.deepEqual(normalizeRelatedRepos([" `compute-iaas-vmagent` ", "TOOLS", "vm", "hub"], candidates, "hub"), ["vm", "tools"]);
    assert.deepEqual(normalizeRelatedRepos("tools, Compute-IaaS-VMAgent", candidates), ["tools", "vm"]);
    assert.deepEqual(normalizeRelatedRepos(undefined, candidates), []);
    assert.throws(
      () => normalizeRelatedRepos(["infra"], candidates),
      /^Error: related_repos: 'infra' is not one of the other repositories registered in the hub \(Compute-IaaS-VMAgent, tools\)\. Name them as listed, or leave `related_repos` out\.$/,
    );
    assert.throws(() => normalizeRelatedRepos(["infra"], []), /no other repository is registered in the hub/);
    assert.throws(() => normalizeRelatedRepos({ name: "tools" }, candidates), /must be a list of repository names/);
  });

  test("a related repository's skills load from its folder; the task's and the hub's names win, and the ones the request names are required", () => {
    const skill = (name: string, file = `.github/skills/${name}/SKILL.md`): ContextSkill => ({ name, description: `${name} rules`, path: file, source: "repo" });
    const context = (skills: ContextSkill[]): RepoContext => ({ instructions: [], guides: [], designDocs: [], skills, skillRoots: [], validation: [], stack: [], discoveredAt: nowIso() });
    const related: RelatedRepo[] = [
      { repoId: "vm", name: "vm-agent", reason: "request", sha: "a".repeat(40), context: context([skill("vm-retry"), skill("code-review"), skill("api-style"), skill("escape", "../outside/SKILL.md")]) },
      { repoId: "gone", name: "gone", reason: "manager", sha: "b".repeat(40), context: context([skill("gone-skill")]) },
      { repoId: "x", name: "x-repo", reason: "manager", sha: "c".repeat(40), context: context([skill("vm-retry"), skill("x-tracing")]) },
    ];
    const folders: Record<string, string> = { vm: path.resolve("/src/vm"), x: path.resolve("/src/x") };
    const views = relatedRepoViews(related, (id) => folders[id] ?? null, ["api-style", "code-review"]);
    assert.deepEqual(views.map((view) => [view.related.repoId, view.folder]), [["vm", folders.vm], ["x", folders.x]], "a repository not registered here is left out");
    const shadows = (index: number) => views[index]!.skills.map((found) => [found.name, found.shadowed]);
    assert.deepEqual(shadows(0), [["vm-retry", false], ["code-review", true], ["api-style", true]], "a path out of its folder is dropped");
    assert.deepEqual(shadows(1), [["vm-retry", true], ["x-tracing", false]], "an earlier related repository's name wins too");
    assert.equal(views[0]!.skills[0]!.file, path.join(folders.vm!, ".github", "skills", "vm-retry", "SKILL.md"));

    const relatedSkills = views.flatMap((view) => view.skills);
    const task = {
      title: "Retry",
      description: "Port the VM retry policy and follow the code review checklist",
      context: { ...context([skill("api-style")]), related },
      plan: { skills: { coding: ["api-style", "x-tracing"] } },
    } as unknown as Task;
    const required = (role: AgentRole, stage?: StageKind) => requiredRepoSkills(task, role, stage, [], relatedSkills).map((found) => [found.name, found.path, found.repo]);
    assert.deepEqual(required("coder", "coding"), [
      ["api-style", ".github/skills/api-style/SKILL.md", undefined],
      ["vm-retry", views[0]!.skills[0]!.file, "vm-agent"],
      ["x-tracing", views[1]!.skills[1]!.file, "x-repo"],
    ]);
    assert.deepEqual(required("code-reviewer"), [["vm-retry", views[0]!.skills[0]!.file, "vm-agent"]], "named by the request; the shadowed code-review is not required");
    assert.deepEqual(required("planner"), []);

    const prompt = systemPromptFor("coder", { worktree: path.resolve("/w"), branch: "b", taskBranch: "t", baseSha: "d".repeat(40) }, [], { related: views });
    assert.match(prompt, new RegExp(`\\n## Related repository: vm-agent\\n\\nThe task concerns this repository besides its own: the request names it\\. It is the user's checkout at \`${literal(folders.vm!)}\` \\(commit aaaaaaaaaa\\)\\. Read it where your work needs it \\(the view, grep and glob tools work there\\); you change only your working directory\\.`));
    assert.match(prompt, new RegExp(`\\n  - \`code-review\` - code-review rules \\(another skill has this name here: read \`${literal(views[0]!.skills[1]!.file)}\` with the view tool instead\\)\\n`));
    assert.doesNotMatch(systemPromptFor("code-reviewer", { worktree: path.resolve("/w"), branch: null, taskBranch: "t", baseSha: "d".repeat(40) }, [], { related: views }), /you change only/);
  });
});

describe("test runs (executor)", () => {
  const failure = { test: "adds", file: "test\\calc.test.js", line: 3, error: "expected 3", category: "regression" };

  test("normalizes statuses, categories and paths", () => {
    const run = normalizeTestRun({ status: "FAIL", summary: "1 failing", commands: [" npm test ", ""], total: 2, failed: 1, failures: [failure] });
    assert.equal(run.status, "failed");
    assert.deepEqual(run.commands, ["npm test"]);
    assert.equal(run.failures[0]!.category, "product-bug");
    assert.equal(run.failures[0]!.file, "test/calc.test.js");
    assert.equal(normalizeTestRun({ status: "success", summary: "ok", commands: ["npm test"], failures: [], total: 5 }).status, "passed");
    assert.equal(normalizeTestRun({ status: "blocked", summary: "no pester", failures: [{ test: "setup", error: "missing", category: "infra" }] }).failures[0]!.category, "environment");
  });

  test("rejects results that cannot be trusted", () => {
    const base = { summary: "s", commands: ["npm test"] };
    assert.throws(() => normalizeTestRun({ ...base, status: "passed", failures: [failure] }), /status is passed but failures are listed/);
    assert.throws(() => normalizeTestRun({ ...base, status: "passed", failures: [], total: 0 }), /No tests ran/);
    assert.throws(() => normalizeTestRun({ ...base, status: "passed", failures: [], failed: 2 }), /`failed` is greater than 0/);
    assert.throws(() => normalizeTestRun({ ...base, status: "failed", failures: [] }), /requires at least one entry/);
    assert.throws(() => normalizeTestRun({ summary: "s", status: "failed", commands: [], failures: [failure] }), /`commands` is required/);
    assert.throws(() => normalizeTestRun({ ...base, status: "green-ish", failures: [] }), /Invalid status/);
    assert.throws(() => normalizeTestRun({ ...base, status: "failed", failures: [{ test: "x", category: "flaky" }] }), /error is required/);
  });

  test("a missing submission is treated as blocked, never as passed", () => {
    const run = fallbackTestRun("All 12 tests passed!");
    assert.equal(run.status, "blocked");
    assert.equal(run.failures.length, 1);
  });

  test("describes runs for the manager log", () => {
    const comments = [
      { id: "T1", severity: "blocker", body: "", status: "open", category: "product-bug" },
      { id: "T2", severity: "blocker", body: "", status: "open", category: "test-bug" },
    ] as const;
    assert.equal(describeTestRun({ status: "passed", commands: [], total: 12, skipped: 1 }, []), "Passed: 12 tests, 1 skipped");
    assert.equal(describeTestRun({ status: "failed", commands: [], total: 12, failed: 2 }, [...comments]), "Failed: 2 of 12 (1 product-bug, 1 test-bug)");
    assert.match(describeTestRun({ status: "blocked", commands: [] }, [{ ...comments[0], test: "Pester missing" }]), /^Blocked: Pester missing/);
  });
});

describe("manager plans", () => {
  test("normalizes and orders stages and requires an assignment for each", () => {
    const plan = normalizePlan({
      stages: ["docs", "implementation", "verify", "implementation"],
      rationale: "why",
      instructions: { document: "Document it", coding: "Build it", testing: "Run npm test", design: "ignored" },
      briefing: " src/calc.js holds the math; run npm test ",
    });
    assert.deepEqual(plan.stages, ["coding", "testing", "document"]);
    assert.deepEqual(plan.instructions, { coding: "Build it", testing: "Run npm test", document: "Document it" });
    assert.equal(plan.briefing, "src/calc.js holds the math; run npm test");
    assert.throws(() => normalizePlan({ stages: ["coding"], rationale: "r", instructions: { coding: "x" } }), /`briefing` is required/);
    assert.throws(() => normalizePlan({ stages: ["deploy"], rationale: "r", instructions: {} }), /Unknown stage 'deploy'/);
    assert.throws(() => normalizePlan({ stages: [], rationale: "r", instructions: {} }), /non-empty array/);
    assert.throws(() => normalizePlan({ stages: ["coding"], rationale: "", instructions: { coding: "x" } }), /rationale/);
    assert.throws(() => normalizePlan({ stages: ["testing"], rationale: "r", instructions: {} }), /instructions\.testing is required.*commands or suites/);
  });

  test("falls back to keywords when no plan is submitted", () => {
    assert.deepEqual(heuristicPlan("Run the test automation in tests/ and verify the results").stages, ["testing"]);
    assert.deepEqual(heuristicPlan("Design and implement a retry policy, then document it").stages, ["design", "coding", "document"]);
    assert.deepEqual(heuristicPlan("Something vague").stages, ["coding"]);
  });

  test("a request to review a pull request or branch gets the code review team, never the test executor", () => {
    const plan = normalizePlan({
      stages: ["Code Review"],
      review_target: " PR 12 ",
      review_base: "refs/heads/develop",
      rationale: "The request is to review pull request #12",
      instructions: { review: "Focus on error handling", testing: "ignored" },
      briefing: "src/calc.js holds the math",
    });
    assert.deepEqual(plan.stages, []);
    assert.deepEqual(plan.review, { target: "PR 12", base: "develop", instructions: "Focus on error handling" });
    assert.deepEqual(plan.instructions, {});
    assert.equal(normalizePlan({ stages: ["pr-review"], review_target: "feature/x", rationale: "r", instructions: { review: "x" }, briefing: "b" }).review?.base, undefined);
    const review = { review_target: "#12", rationale: "r", instructions: { review: "x" }, briefing: "b" };
    assert.throws(() => normalizePlan({ ...review, stages: ["review", "testing"] }), /A code review stands alone: .*submit stages \["review"\] only/);
    assert.throws(() => normalizePlan({ ...review, stages: ["review"], review_target: "" }), /`review_target` is required with the review stage/);
    assert.throws(() => normalizePlan({ ...review, stages: ["review"], review_target: "the pull request" }), /review_target: .*neither a pull request nor a branch/);
    assert.throws(() => normalizePlan({ ...review, stages: ["review"], instructions: {} }), /instructions\.review is required/);
    assert.throws(() => normalizePlan({ ...review, stages: ["review"], review_base: "main branch" }), /`review_base` must be a branch name/);

    // The keyword fallback: review requests name what to review; addressing review feedback is coding.
    assert.deepEqual(heuristicPlan("Review pull request #7 for error handling").review, { target: "#7" });
    assert.deepEqual(heuristicPlan("Review pull request #7 for error handling").stages, []);
    assert.equal(heuristicPlan("Can you do a code review of https://github.com/acme/calc/pull/42?").review?.target, "https://github.com/acme/calc/pull/42");
    assert.equal(heuristicPlan("Please review PR 15, which should fix the login bug").review?.target, "#15");
    assert.equal(heuristicPlan("Review !5 before we merge").review?.target, "!5");
    assert.deepEqual(heuristicPlan("Review the branch feature/login against develop").review, { target: "feature/login", base: "develop" });
    assert.equal(heuristicPlan("Address the review comments on PR #12").review, undefined);
    assert.deepEqual(heuristicPlan("Address the review comments on PR #12").stages, ["coding"]);
    assert.equal(heuristicPlan("Implement retries; the code review module needs them").review, undefined);
    assert.throws(() => heuristicPlan("Please review my changes"), /asks for a code review but names no pull request or branch/);
    assert.deepEqual(reviewTargetIn("see #3 and https://github.com/a/b/pull/9."), { target: "https://github.com/a/b/pull/9" });
  });

  test("a request that names the change to review and asks for nothing else skips planning", () => {
    // Direct: the manager assigns the two reviewers without its planner.
    assert.deepEqual(reviewRequestIn("Review PR #7"), { target: "#7", direct: true });
    assert.deepEqual(reviewRequestIn("Please review https://github.com/acme/calc/pull/42 and check the error handling"), {
      target: "https://github.com/acme/calc/pull/42",
      direct: true,
    });
    assert.deepEqual(reviewRequestIn("Code review of branch feature/login against develop, focusing on security"), { target: "feature/login", base: "develop", direct: true });
    assert.deepEqual(reviewRequestIn("Please review PR 15, which fixes the login bug, and leave comments"), { target: "#15", direct: true });
    // The planner decides, told that the request reads as a review: it also asks for changes.
    assert.deepEqual(reviewRequestIn("Review PR #7 and fix anything risky"), { target: "#7", direct: false });
    assert.deepEqual(reviewRequestIn("Review the README on branch docs and update the install steps"), { target: "docs", direct: false });
    // Not a review of a named change: the planner plans as usual.
    assert.equal(reviewRequestIn("Address the review comments on PR #12"), null);
    assert.equal(reviewRequestIn("Please review my changes"), null);
    assert.equal(reviewRequestIn("Add retries to the uploader (see #12)"), null);
    assert.equal(reviewRequestIn("Implement the code review module"), null);
  });

  test("requests of any length are scanned for the change to review in linear time", () => {
    for (const spelling of ["PR # 12", "PR: 12", "PR :12", "PR#12", "PR 12", "pull request 12", "merge request: 12"]) {
      assert.deepEqual(reviewRequestIn(`Review ${spelling}`), { target: "#12", direct: true }, spelling);
    }
    for (const spelling of ["PR ## 12", "PR #: 12", "PR x 12"]) assert.equal(reviewTargetIn(`Review ${spelling}`), null, spelling);
    // A long run of spaces after "PR" used to take time quadratic in its length (minutes for a megabyte).
    const long = `Please review PR${" ".repeat(200_000)}and the log below\n${"x ".repeat(500_000)}`;
    const started = performance.now();
    assert.equal(reviewTargetIn(long), null);
    assert.equal(reviewRequestIn(long), null);
    assert.deepEqual(heuristicPlan(`Fix the crash in the uploader${" ".repeat(200_000)}PR${" ".repeat(200_000)}\n`).stages, ["coding"]);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  });

  test("roles follow the plan; the planner and executor work in pinned checkouts", () => {
    assert.deepEqual(rolesFor("auto"), ["planner"]);
    assert.deepEqual(rolesFor("testing"), ["executor", "fixer"]);
    assert.deepEqual(rolesForStages(["coding", "testing"]), ["coder", "code-reviewer", "resolver", "executor", "fixer"]);
    assert.deepEqual(stageKindsOf({ kind: "auto", plan: undefined }), []);
    assert.deepEqual(stageKindsOf({ kind: "auto", plan: { stages: ["testing"], rationale: "", instructions: {}, plannedAt: "" } }), ["testing"]);
    assert.equal(worksDetached("executor"), true);
    assert.equal(worksDetached("planner"), true);
    assert.equal(worksDetached("fixer"), false);
  });
});

describe("executor permissions", () => {
  const executor = { readOnly: false, executeOnly: true, workingDirectory: cwd };

  test("may run build and test commands but not edit files or move git state", () => {
    assert.equal(evaluatePermission(shell("npm ci; npm test", [{ identifier: "npm", readOnly: false }]), executor).kind, "approve-once");
    assert.equal(evaluatePermission(shell("Invoke-Pester -Path tests > results.txt", [{ identifier: "Invoke-Pester", readOnly: false }], { hasWriteFileRedirection: true }), executor).kind, "approve-once");
    assert.equal(evaluatePermission(shell("git submodule update --init", [{ identifier: "git", readOnly: false }]), executor).kind, "approve-once");
    assert.equal(evaluatePermission(shell("git diff HEAD~1", [{ identifier: "git", readOnly: true }]), executor).kind, "approve-once");
    const commit = evaluatePermission(shell("git commit -am wip", [{ identifier: "git", readOnly: false }]), executor);
    assert.equal(commit.kind, "reject");
    assert.match(commit.kind === "reject" ? commit.feedback : "", /Test executor: 'git commit'/);
    assert.equal(evaluatePermission(shell("git checkout main", [{ identifier: "git", readOnly: false }]), executor).kind, "reject");
    const write = evaluatePermission({ kind: "write", fileName: path.join(cwd, "src/a.ts") }, executor);
    assert.equal(write.kind, "reject");
    assert.match(write.kind === "reject" ? write.feedback : "", /test fixer agent fixes them/);
  });
});

describe("new agent prompts", () => {
  const env = { worktree: cwd, branch: null, taskBranch: "t", baseSha: "abc1234567" };

  test("executor, fixer and planner know their jobs and limits", () => {
    const executor = systemPromptFor("executor", env, ["test-execution"]);
    assert.match(executor, /never edit, create or delete source files/);
    assert.match(executor, /zero tests run is a failure/);
    assert.match(executor, /integrity/);
    assert.match(executor, /load the `test-execution` skill/);
    assert.match(executor, /`submit_test_results`/);
    const fixer = systemPromptFor("fixer", { ...env, branch: "t--fixer" }, ["test-fixing"]);
    assert.match(fixer, /Never make tests pass by deleting or skipping them/);
    assert.match(fixer, /own branch `t--fixer`/);
    const planner = systemPromptFor("planner", env);
    assert.match(planner, /You are the MANAGER/);
    assert.match(planner, /- testing: a test executor runs the test automation/);
    assert.match(planner, /`submit_plan`/);
  });
});

describe("HTML documents", () => {
  const templates = loadDocTemplates(path.join(import.meta.dirname, "..", "templates"))!;
  const vars = { title: "A <b> & c", taskId: "T-042", repo: "calc", date: "2025-01-02", author: "writer", reviewer: "doc-reviewer" } as const;

  test("templates are light-themed, escaped and full of placeholders to fill", () => {
    const html = renderDocTemplate(templates, "document", vars)!;
    assert.match(html, /<h1>A &lt;b&gt; &amp; c<\/h1>/);
    assert.match(html, /Documentation/);
    assert.match(html, /Technical writer agent, reviewed by the doc reviewer agent/);
    assert.match(html, /--bg: #f5f7fb/);
    assert.doesNotMatch(html, /\{\{\w+\}\}/);
    assert.match(renderDocTemplate(templates, "design", { ...vars, author: "designer", reviewer: "design-reviewer" })!, /sequenceDiagram/);
    assert.equal(renderDocTemplate(templates, "coding", vars), null);
  });

  test("documentProblem explains what blocks a submission", () => {
    const seeded = renderDocTemplate(templates, "document", vars)!;
    assert.match(documentProblem(null, "html") ?? "", /missing or empty/);
    assert.match(documentProblem(seeded, "html", seeded) ?? "", /unmodified template/);
    assert.match(documentProblem(seeded.replace("</h1>", "</h1><p>x</p>"), "html", seeded) ?? "", /template placeholder elements/);
    assert.match(documentProblem("<p>no title</p>", "html") ?? "", /no <h1> title/);
    assert.equal(documentProblem("<h1 class='t'>Doc</h1><p>Ok</p>", "html"), null);
    assert.equal(documentProblem("# Markdown is fine", "markdown"), null);
    assert.equal(documentProblem('<h1>Doc</h1><p>Mentions data-placeholder in prose</p><p class="x">ok</p>', "html"), null);
  });

  test("prompts get the content without styles; the viewer swaps the CDN loader for local scripts", () => {
    const seeded = renderDocTemplate(templates, "design", { ...vars, author: "designer", reviewer: "design-reviewer" })!;
    const compact = docForPrompt(seeded, "html");
    assert.doesNotMatch(compact, /--blue-soft|<script|Authoring guide/);
    assert.match(compact, /template styles omitted/);
    assert.equal(docForPrompt("# Title\n\n\n\nText", "markdown"), "# Title\n\n\n\nText");
    const viewed = docForViewer(seeded, ["/vendor/mermaid.min.js", "/lib/doc-viewer.js"]);
    assert.doesNotMatch(viewed, /cdn\.jsdelivr|<script[^>]*data-hub-mermaid/);
    assert.match(viewed, /<script src="\/lib\/doc-viewer\.js"><\/script>\n<\/body>/);
    assert.match(docForViewer("<p>fragment</p>", ["/x.js"]), /<p>fragment<\/p>\n<script src="\/x\.js"><\/script>$/);
    assert.equal(formatOfPath("docs/a.HTML"), "html");
    assert.equal(formatOfPath("docs/a.md"), "markdown");
  });

  test("system prompts tell document authors and reviewers how to work with HTML", () => {
    const env = { worktree: cwd, branch: "t--writer", taskBranch: "t", baseSha: "abc1234567" };
    const writer = systemPromptFor("writer", env, ["technical-writing"], { docFormat: "html" });
    assert.match(writer, /ROLE: TECHNICAL WRITER/);
    assert.match(writer, /data-placeholder/);
    assert.match(writer, /<pre class="mermaid">/);
    assert.match(writer, /load the `technical-writing` skill/);
    assert.match(systemPromptFor("writer", env, [], { docFormat: "markdown" }), /GitHub-flavored Markdown/);
    const reviewer = systemPromptFor("doc-reviewer", { ...env, branch: null }, ["doc-review"], { docFormat: "html" });
    assert.match(reviewer, /strictly read-only/);
    assert.match(reviewer, /leftover template placeholders/);
    assert.match(reviewer, /pinned \(detached HEAD\)/);
  });

  test("settings accept the document options", () => {
    assert.deepEqual(parseSettingsPatch({ docFormat: "markdown", documentDir: ".\\docs\\guides\\", resumeInterruptedTasks: false }), {
      docFormat: "markdown",
      documentDir: "docs/guides",
      resumeInterruptedTasks: false,
    });
    assert.throws(() => parseSettingsPatch({ docFormat: "pdf" }), /docFormat/);
    assert.throws(() => parseSettingsPatch({ documentDir: "../outside" }), /documentDir/);
    assert.throws(() => parseSettingsPatch({ resumeInterruptedTasks: "yes" }), /resumeInterruptedTasks/);
  });

  test("parallel tasks can be set from 1 to 10", () => {
    assert.deepEqual(parseSettingsPatch({ maxConcurrency: 10 }), { maxConcurrency: 10 });
    assert.deepEqual(parseSettingsPatch({ maxConcurrency: 1 }), { maxConcurrency: 1 });
    assert.throws(() => parseSettingsPatch({ maxConcurrency: 11 }), /maxConcurrency' must be an integer between 1 and 10/);
    assert.throws(() => parseSettingsPatch({ maxConcurrency: 0 }), /maxConcurrency/);
  });

  test("the stuck-agent threshold can be set from 3 to 240 minutes", () => {
    assert.deepEqual(parseSettingsPatch({ stuckAgentMinutes: 20 }), { stuckAgentMinutes: 20 });
    assert.throws(() => parseSettingsPatch({ stuckAgentMinutes: 2 }), /stuckAgentMinutes' must be an integer between 3 and 240/);
    assert.throws(() => parseSettingsPatch({ stuckAgentMinutes: 241 }), /stuckAgentMinutes/);
  });
});

describe("best-practice skills", () => {
  test("agents that design, write, review or test code also get the skills for the repository's technologies", () => {
    const stack = { stack: ["Node.js", "TypeScript", "PowerShell"] };
    assert.deepEqual(techSkillsFor(stack.stack), ["typescript-best-practices", "powershell-best-practices"]);
    assert.deepEqual(skillsForRole("coder", stack), ["coding-best-practices", "typescript-best-practices", "powershell-best-practices"]);
    assert.deepEqual(skillsForRole("executor", { stack: [".NET"] }), ["test-execution", "dotnet-best-practices"]);
    assert.deepEqual(skillsForRole("design-reviewer", { stack: ["Go"] }), ["design-review"], "design roles load a technology skill when the design turns on it");
    assert.deepEqual(skillsForRole("writer", { stack: [".NET"] }), ["technical-writing"]);
    assert.deepEqual(skillsForRole("planner", { stack: ["Python"] }), []);
    assert.deepEqual(skillsForRole("coder", undefined), ["coding-best-practices"]);
    assert.deepEqual(techSkillsFor(["Java (Maven)", "JVM (Gradle)", "Unknown"]), ["java-best-practices"]);
  });

  test("an agent's technology skills follow the files its work touches; the whole stack only when nothing says which", () => {
    const stack = { stack: [".NET", "Rust", "C/C++", "PowerShell"] };
    const all = ["dotnet-best-practices", "rust-best-practices", "cpp-best-practices", "powershell-best-practices"];
    assert.deepEqual(skillsForRole("code-reviewer", stack, { changed: ["src/rust/core/src/lib.rs", "src/rust/core/Cargo.toml", "docs/notes.md"] }), ["code-review", "rust-best-practices"]);
    assert.deepEqual(skillsForRole("code-reviewer", stack, { changed: ["scripts/check.mjs", "README.md"] }), ["code-review", "typescript-best-practices"], "the change's own technology, in the stack or not");
    assert.deepEqual(skillsForRole("code-reviewer", stack, { changed: ["docs/plan.md"] }), ["code-review"], "a change that touches no code");
    assert.deepEqual(skillsForRole("executor", stack, { changed: ["docs/plan.md"], assignment: "Run the tests" }), ["test-execution"]);
    assert.deepEqual(skillsForRole("coder", stack, { changed: ["docs/designs/t-001.md"], assignment: "Implement it in `src/rust/core/src/parser.rs`." }), ["coding-best-practices", "rust-best-practices"], "the assignment names the files");
    assert.deepEqual(skillsForRole("coder", stack, { assignment: "Make the agent start faster" }), ["coding-best-practices", ...all], "nothing names a file yet");
    assert.deepEqual(skillsForRole("designer", stack, { assignment: "Design the parser in src/rust/parser.rs" }), ["system-design"]);
    assert.deepEqual(availableSkillsForRole("designer", stack, ["system-design"]), ["system-design", ...all], "the stack's skills stay available");
    assert.deepEqual(availableSkillsForRole("code-reviewer", stack, ["code-review", "typescript-best-practices"]), ["code-review", "typescript-best-practices", ...all]);
    assert.deepEqual(availableSkillsForRole("writer", stack, ["technical-writing"]), ["technical-writing"]);
    assert.deepEqual(filesNamedIn("Fix `src\\Agent\\Program.cs` and build.ps1; see https://example.com/a and Cargo.toml."), ["src\\Agent\\Program.cs", "build.ps1", "Cargo.toml"]);
  });

  test("every skill the hub refers to ships in skills/ under its own name", () => {
    const hub = loadHubSkills(path.join(import.meta.dirname, "..", "skills"));
    const names = hub.skills.map((skill) => skill.name);
    for (const skill of hub.skills) {
      assert.equal(skill.path, skill.name, "folder name matches the skill name");
      assert.ok(skill.description.length > 20, `${skill.name} has a description`);
    }
    const stacks = ["Node.js", "TypeScript", ".NET", "Python", "Go", "Rust", "Java (Maven)", "JVM (Gradle)", "PowerShell", "C/C++"];
    for (const skill of [...Object.values(ROLE_SKILLS).flat(), ...techSkillsFor(stacks)]) assert.ok(names.includes(skill), `${skill} is missing`);
    assert.equal(techSkillsFor(stacks).length, 8);
  });
});

describe("repository agent profiles", () => {
  test("frontmatter: quoted, folded and literal scalars, flow and block lists, nested maps and comments", () => {
    const { fields, body } = readFrontmatter(
      [
        "---",
        "name: 'Reviewer'",
        "description: >-",
        "  Reviews pull requests",
        "  for security.",
        `tools: ['read', "search"]`,
        "skills:",
        "  - code-review",
        "  - secure-coding  # a comment",
        `applyTo: "src/**/*.ts, **/*.{ts,tsx}"`,
        "metadata:",
        "  agent-hub-roles: coder, resolver",
        `  owner: "team # a"`,
        "disable-model-invocation: true",
        "notes: |",
        "  line one",
        "    indented",
        "",
        "  line three",
        "url: https://example.com/a#b",
        "---",
        "# Body",
      ].join("\r\n"),
    );
    assert.equal(fields.name, "Reviewer");
    assert.equal(fields.description, "Reviews pull requests for security.");
    assert.deepEqual(fields.tools, ["read", "search"]);
    assert.deepEqual(fields.skills, ["code-review", "secure-coding"]);
    assert.deepEqual(frontmatterList(fields.applyTo), ["src/**/*.ts", "**/*.{ts,tsx}"]);
    assert.deepEqual(fields.metadata, { "agent-hub-roles": "coder, resolver", owner: "team # a" });
    assert.equal(fields["disable-model-invocation"], "true");
    assert.equal(fields.notes, "line one\n  indented\n\nline three");
    assert.equal(fields.url, "https://example.com/a#b");
    assert.equal(body, "# Body");
    assert.deepEqual(readFrontmatter("---\n---\nText"), { fields: {}, body: "Text" });
    assert.deepEqual(readFrontmatter("# No frontmatter"), { fields: {}, body: "# No frontmatter" });
    assert.deepEqual(readFrontmatter("---\nmetadata: { agent-hub-roles: [coder, fixer], team: 'a, b' }\n---\n").fields.metadata, { "agent-hub-roles": "[coder, fixer]", team: "a, b" });
  });

  test("a profile's name says which role it fits, and how clearly", () => {
    assert.deepEqual(classifyProfileName("code-reviewer"), { kind: "code-reviewer", strength: 3 });
    assert.deepEqual(classifyProfileName("CodeReviewer"), { kind: "code-reviewer", strength: 3 });
    assert.deepEqual(classifyProfileName("security-reviewer"), { kind: "code-reviewer", strength: 2 });
    assert.deepEqual(classifyProfileName("docs-reviewer"), { kind: "doc-reviewer", strength: 3 });
    assert.deepEqual(classifyProfileName("api-architect"), { kind: "designer", strength: 2 });
    assert.deepEqual(classifyProfileName("playwright-tester"), { kind: "tester", strength: 2 });
    assert.deepEqual(classifyProfileName("flaky-test-fixer"), { kind: "test-fixer", strength: 2 });
    assert.deepEqual(classifyProfileName("pr-comment-resolver"), { kind: "resolver", strength: 3 });
    assert.deepEqual(classifyProfileName("Copilot Coding Agent"), { kind: "coder", strength: 3 });
    assert.deepEqual(classifyProfileName("csharp-expert"), { kind: "coder", strength: 1 });
    assert.equal(classifyProfileName("dotnet-upgrade"), null);
    // What a writer writes decides its role; writing tests is the coder's job, not a role of its own.
    assert.equal(classifyProfileName("README"), null);
    assert.deepEqual(classifyProfileName("readme-reviewer"), { kind: "doc-reviewer", strength: 2 });
    assert.deepEqual(classifyProfileName("api-docs-writer"), { kind: "writer", strength: 2 });
    assert.deepEqual(classifyProfileName("code-writer"), { kind: "coder", strength: 2 });
    assert.deepEqual(classifyProfileName("spec-writer"), { kind: "designer", strength: 2 });
    assert.equal(classifyProfileName("unit-test-writer"), null);
    assert.equal(classifyProfileName("test-generator"), null);
    assert.deepEqual(classifyProfileName("flaky-test-writing-fixer"), { kind: "test-fixer", strength: 2 });
  });

  test("roles follow the profiles assigned to them, else the one whose name fits best; unused profiles say why", () => {
    const agent = (name: string, extra: Partial<ContextAgent> = {}): ContextAgent => ({ name, description: "", path: `.github/agents/${name}.agent.md`, ...extra });
    const agents = [
      agent("coder"),
      agent("csharp-expert"),
      agent("security-reviewer"),
      agent("performance-reviewer"),
      agent("plan", { target: "vscode" }),
      agent("tester", { manualOnly: true }),
      agent("docs", { roles: ["writer", "doc-reviewer"] }),
      agent("janitor"),
    ];
    const profiles = assignProfiles(agents);
    assert.deepEqual(profiles, {
      writer: [".github/agents/docs.agent.md"],
      "doc-reviewer": [".github/agents/docs.agent.md"],
      coder: [".github/agents/coder.agent.md"],
      resolver: [".github/agents/coder.agent.md"],
    });
    const note = (name: string) => agents.find((candidate) => candidate.name === name)?.note;
    assert.equal(note("coder"), undefined);
    assert.equal(note("docs"), undefined);
    assert.match(note("csharp-expert")!, /the coder follows coder, whose name fits the role better/);
    assert.match(note("security-reviewer")!, /fits the code reviewer role as well as performance-reviewer, so none of them is used/);
    assert.match(note("plan")!, /VS Code only/);
    assert.match(note("tester")!, /picked by name/);
    assert.match(note("janitor")!, /fits no hub role/);

    // Explicit assignments win over names and the VS Code target; code reviewers fall back to the code reviewer's.
    const explicit = [agent("reviewer-x", { roles: ["code-reviewer"] }), agent("lead", { roles: ["lead-reviewer"] }), agent("plan", { target: "vscode", roles: ["planner"] }), agent("reviewer")];
    assert.deepEqual(assignProfiles(explicit), {
      planner: [".github/agents/plan.agent.md"],
      "code-reviewer": [".github/agents/reviewer-x.agent.md"],
      "lead-reviewer": [".github/agents/lead.agent.md"],
      "peer-reviewer": [".github/agents/reviewer-x.agent.md"],
    });
    assert.equal(explicit[3]!.note, "the code reviewer follows reviewer-x (assigned with metadata agent-hub-roles)");
  });

  test("agents get their role's profile and reviewers the code review instructions, read safely from their worktree", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-guidance-"));
    try {
      const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      };
      write(".github/agents/coder.agent.md", "---\nname: coder\nskills: [api-style]\n---\nPrefer small functions.\n");
      write(".github/instructions/review.instructions.md", "---\napplyTo: '**/*.ts'\nexcludeAgent: coding-agent\n---\nFlag any use of eval.\n");
      write(".github/instructions/style.instructions.md", "---\nexcludeAgent: code-review\n---\nUse tabs.\n");
      fs.writeFileSync(path.join(path.dirname(root), "outside.md"), "secret");
      const context = {
        instructions: [".github/instructions/review.instructions.md", ".github/instructions/style.instructions.md"],
        guides: [],
        designDocs: [],
        skills: [],
        skillRoots: [],
        validation: [],
        stack: [],
        agents: [
          { name: "coder", description: "Writes code", path: ".github/agents/coder.agent.md", skills: ["api-style"] },
          { name: "evil", description: "", path: "../outside.md" },
        ],
        agentProfiles: { coder: [".github/agents/coder.agent.md", "../outside.md"], "code-reviewer": ["../outside.md"] },
        instructionScopes: [
          { path: ".github/instructions/review.instructions.md", applyTo: ["**/*.ts"], excludeAgent: "coding-agent" as const },
          { path: ".github/instructions/style.instructions.md", excludeAgent: "code-review" as const },
        ],
        discoveredAt: "",
      };
      const coder = await roleGuidance(context, "coder", root);
      assert.deepEqual(coder, {
        profiles: [{ name: "coder", path: ".github/agents/coder.agent.md", body: "Prefer small functions.", skills: ["api-style"] }],
        reviewInstructions: [],
        excludedInstructions: [],
      });
      const reviewer = await roleGuidance(context, "code-reviewer", root);
      assert.deepEqual(reviewer, {
        profiles: [],
        reviewInstructions: [{ path: ".github/instructions/review.instructions.md", applyTo: ["**/*.ts"], body: "Flag any use of eval." }],
        excludedInstructions: [".github/instructions/style.instructions.md"],
      });

      const env = { worktree: root, branch: "t--coder", taskBranch: "t", baseSha: "a".repeat(40) };
      const coderPrompt = systemPromptFor("coder", env, [], { guidance: coder });
      assert.match(coderPrompt, /## The repository's agent profile for your role: coder[\s\S]*the hub's rules win[\s\S]*`api-style`[\s\S]*<repository_agent_profile path="\.github\/agents\/coder\.agent\.md">\nPrefer small functions\.\n<\/repository_agent_profile>/);
      const reviewerPrompt = systemPromptFor("code-reviewer", { ...env, branch: null }, [], { guidance: reviewer });
      assert.match(reviewerPrompt, /<review_instructions path="\.github\/instructions\/review\.instructions\.md" applyTo="\*\*\/\*\.ts">\nFlag any use of eval\./);
      assert.match(reviewerPrompt, /excludes these instruction files from code review[^\n]*style\.instructions\.md/);
      assert.doesNotMatch(reviewerPrompt, /agent profile for your role/);

      // Authors do not see the review-only file; reviewers see it apart from the loaded ones and skip the coding-only file.
      const forCoder = contextBlock(context, "coder");
      assert.match(forCoder, /loaded automatically; follow them\): `\.github\/instructions\/style\.instructions\.md`\n/);
      assert.doesNotMatch(forCoder, /review\.instructions\.md/);
      assert.match(forCoder, /agent profile for your role \(included in your system instructions\): `coder`/);
      const forReviewer = contextBlock(context, "code-reviewer");
      assert.doesNotMatch(forReviewer, /style\.instructions\.md/);
      assert.match(forReviewer, /Instruction files for code review \(included in your system instructions; follow them\): `\.github\/instructions\/review\.instructions\.md` \(for `\*\*\/\*\.ts`\)/);
      assert.match(forReviewer, /Other custom agents[\s\S]*`coder` \(`\.github\/agents\/coder\.agent\.md`\) - Writes code/);
      assert.match(contextBlock(context, "planner"), /`coder` \(`\.github\/agents\/coder\.agent\.md`\) - Writes code; used by: coder/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(path.join(path.dirname(root), "outside.md"), { force: true });
    }
  });
});

describe("coding standards", () => {
  const skill = (name: string): ContextSkill => ({ name, description: `The ${name} rules`, path: `.github/skills/${name}/SKILL.md`, source: "repo" });
  const profile = ".github/agents/code-reviewer.agent.md";
  const repository = (): Record<string, string> => ({
    [profile]: [
      "---",
      "name: code-reviewer",
      "skills: [review-principles]",
      "---",
      "# Code reviewer",
      "Read `vmagent-guidelines` and [the contracts](../skills/contract-validation/contracts.yml#registry) first.",
      "Past findings: .github/mining-output/generated-principles.md (to dedupe).",
      "Run `node scripts/check.mjs`, then hand off to `.github/agents/resolver.agent.md`.",
      "Re-reviews follow .github/skills/review-resolution/references/protocol.md.",
      "C# naming: `docs/C#/rules.md`.",
      "Casing: `docs/style/naming.md#casing`.",
    ].join("\n"),
    ".github/agents/resolver.agent.md": "---\nname: resolver\n---\nFix it.\n",
    ".github/skills/review-principles/SKILL.md": "---\nname: review-principles\n---\n# Principles\n",
    ".github/skills/vmagent-guidelines/SKILL.md": "---\nname: vmagent-guidelines\n---\n# Guidelines\n",
    ".github/skills/contract-validation/SKILL.md": "---\nname: contract-validation\n---\n",
    ".github/skills/contract-validation/contracts.yml": "# =====\n# Contract registry\n# =====\ncontracts: []\n",
    ".github/skills/review-resolution/SKILL.md": "---\nname: review-resolution\n---\n",
    ".github/skills/review-resolution/references/protocol.md": "# Review loop protocol\n",
    ".github/mining-output/generated-principles.md": "# Mined principles\n\nGenerated: 2026-04-08 from 900 review comments\n",
    "scripts/check.mjs": "",
    "docs/style/naming.md": "# Naming\n",
    "docs/C#/rules.md": "# C# rules\n",
    ".github/instructions/cs.instructions.md": "---\napplyTo: '**/*.cs'\n---\nx\n",
    ".editorconfig": "",
    "src/Directory.Build.props": "",
    ".pipelines/build.yml": "",
    ".github/workflows/ci.yml": "",
    "README.md": "",
  });
  const input = (files: Record<string, string>, extra: Partial<StandardsInput> = {}): StandardsInput => ({
    files: Object.keys(files),
    read: async (file) => files[file] ?? null,
    skills: ["review-principles", "vmagent-guidelines", "contract-validation", "review-resolution", "agent-retro"].filter((name) => files[`.github/skills/${name}/SKILL.md`] !== undefined).map(skill),
    agents: files[profile] ? [{ name: "code-reviewer", description: "", path: profile, skills: ["review-principles"] }] : [],
    agentProfiles: files[profile] ? { "code-reviewer": [profile] } : {},
    reviewInstructions: files[".github/instructions/cs.instructions.md"] !== undefined ? [".github/instructions/cs.instructions.md"] : [],
    ...extra,
  });
  const where = (standards: CodingStandards) => standards.locations.map((location) => [location.path, location.kind, location.exists, Boolean(location.generated)]);

  test("are found where the code reviewer's profile says - its skills and the rule files its text names - with nothing required of the repository", async () => {
    const standards = await resolveStandards(input(repository()));
    assert.deepEqual([standards.source, standards.via, standards.reviewerInstructions], ["reviewer-profile", [profile], [".github/instructions/cs.instructions.md"]]);
    // Not the script, the agent it hands off to, or the skill a path merely passes through.
    assert.deepEqual(where(standards), [
      [".github/skills/review-principles/SKILL.md", "skill", true, false],
      [".github/skills/vmagent-guidelines/SKILL.md", "skill", true, false],
      [".github/skills/contract-validation/contracts.yml", "file", true, false],
      [".github/mining-output/generated-principles.md", "file", true, true],
      [".github/skills/review-resolution/references/protocol.md", "file", true, false],
      ["docs/C#/rules.md", "file", true, false],
      ["docs/style/naming.md", "file", true, false],
    ]);
    assert.deepEqual(
      standards.locations.slice(1, 3).map((location) => [location.skill ?? null, location.description, location.lines]),
      [
        ["vmagent-guidelines", "The vmagent-guidelines rules", 4],
        [null, "Contract registry", 4],
      ],
    );
    assert.deepEqual(standards.checks, { configs: [".editorconfig", "src/Directory.Build.props"], pipelines: [".pipelines/build.yml", ".github/workflows/ci.yml"] });
    const home = (file: string) => isStandardsHome(standards, file);
    assert.deepEqual(
      [
        home(".github/skills/contract-validation/contracts.yml"),
        home(".\\.github\\skills\\vmagent-guidelines\\references\\naming.md"),
        home(profile),
        home(".github/instructions/cs.instructions.md"),
        home("docs/C#/rules.md"),
        home(".github/skills/contract-validation/contracts.yml#registry"),
        home("docs/C#/rules.md:12"),
        home(".github/mining-output/generated-principles.md"),
        home(".github/skills/contract-validation/other.md"),
        home("AGENTS.md"),
        home("docs/C"),
        home("../.github/skills/vmagent-guidelines/SKILL.md"),
      ],
      [true, true, true, true, true, true, true, false, false, false, false, false],
    );
    assert.equal(normalizeRepoPath(" .\\docs\\C#\\rules.md/ "), "docs/C#/rules.md", "a path keeps its # (C#, F#)");
    // A profile that names nothing holds its rules itself.
    const bare = { ...repository(), [profile]: "---\nname: code-reviewer\n---\nBe strict about naming.\n" };
    const itself = await resolveStandards(input(bare, { agents: [{ name: "code-reviewer", description: "", path: profile }] }));
    assert.deepEqual(where(itself), [[profile, "file", true, false]]);
  });

  test("the repository's retro routing skill comes first, then the hub's setting, then a standards document, then instruction files", async () => {
    const files = repository();
    // The hub's setting: files, folders (also ones not created yet), skills; a missing path is still a place for rules.
    const configured = await resolveStandards(input(files, { configured: ["docs/standards/", "./.github/skills/vmagent-guidelines/SKILL.md", "docs/missing.md", "DOCS/STANDARDS", "docs/style", " "] }));
    assert.deepEqual([configured.source, configured.via], ["hub-config", undefined]);
    assert.deepEqual(where(configured), [
      ["docs/standards", "folder", false, false],
      [".github/skills/vmagent-guidelines/SKILL.md", "skill", true, false],
      ["docs/missing.md", "file", false, false],
      ["docs/style", "folder", true, false],
    ]);
    assert.deepEqual([isStandardsHome(configured, "docs/standards/naming.md"), isStandardsHome(configured, "docs/missing.md"), isStandardsHome(configured, profile)], [true, true, false]);

    // A routing skill wins over the setting, when it names where coding standards go.
    const routing = ".github/skills/agent-retro/SKILL.md";
    files[routing] = "---\nname: agent-retro\n---\n# Routing\n\n## Coding standards\n\nJudgement rules go in `review-principles`.\n\n## Prompts\n\nPrompt fixes go in `vmagent-guidelines`.\n";
    const routed = await resolveStandards(input(files, { configured: ["docs/standards/", "DOCS/STANDARDS"] }));
    assert.deepEqual([routed.source, routed.via, where(routed)], ["routing-skill", [routing], [[".github/skills/review-principles/SKILL.md", "skill", true, false]]]);
    assert.deepEqual(routed.notes, ["The hub's setting for this repository (docs/standards) is not used: the repository's retro routing skill names its standards."]);
    files[routing] = "---\nname: agent-retro\n---\n# Routing\n\nPrompt fixes go in `vmagent-guidelines`.\n";
    const unrouted = await resolveStandards(input(files));
    assert.deepEqual([unrouted.source, unrouted.notes], ["reviewer-profile", [`The retro routing skill ${routing} names no coding-standards files.`]]);
    // The section's sub-headings stay in it, and so does a code block (its `#` lines are not headings); the next heading
    // of the same level ends it.
    files[routing] = [
      "---",
      "name: agent-retro",
      "---",
      "# Routing",
      "",
      "## Coding standards",
      "",
      "### Judgement rules",
      "",
      "They go in `review-principles`.",
      "",
      "```text",
      "# conventions:",
      "docs/style/naming.md",
      "```",
      "",
      "### Contracts",
      "",
      "Wire invariants go in `.github/skills/contract-validation/contracts.yml`.",
      "",
      "## Prompts",
      "",
      "Prompt fixes go in `vmagent-guidelines`.",
    ].join("\n");
    const nested = await resolveStandards(input(files));
    assert.deepEqual(
      [nested.source, where(nested)],
      [
        "routing-skill",
        [
          [".github/skills/review-principles/SKILL.md", "skill", true, false],
          ["docs/style/naming.md", "file", true, false],
          [".github/skills/contract-validation/contracts.yml", "file", true, false],
        ],
      ],
    );

    // No reviewer profile: a standards document, then the instruction files the reviewer loads, then the default.
    delete files[routing];
    delete files[profile];
    const instructions = await resolveStandards(input(files));
    assert.deepEqual([instructions.source, where(instructions), instructions.reviewerInstructions], ["instructions", [[".github/instructions/cs.instructions.md", "file", true, false]], undefined]);
    files["docs/CODING_GUIDELINES.md"] = "# Guidelines\n";
    const document = await resolveStandards(input(files));
    assert.deepEqual(
      [document.source, where(document), document.reviewerInstructions],
      ["default", [["docs/CODING_GUIDELINES.md", "file", true, false]], [".github/instructions/cs.instructions.md"]],
      "an existing standards document comes first, and the instruction files count as well",
    );
    assert.equal(isStandardsHome(document, ".github/instructions/cs.instructions.md"), true);
    files["CODING_STANDARDS.md"] = "# Standards\n";
    assert.deepEqual(where(await resolveStandards(input(files))), [["CODING_STANDARDS.md", "file", true, false]]);
    delete files["CODING_STANDARDS.md"];
    delete files["docs/CODING_GUIDELINES.md"];
    delete files[".github/instructions/cs.instructions.md"];
    const none = await resolveStandards(input(files));
    assert.deepEqual([none.source, where(none), isStandardsHome(none, "CODING_STANDARDS.md")], ["default", [["CODING_STANDARDS.md", "file", false, false]], true]);
  });

  test("a file counts as generated only when a banner says so, not when its rules mention generated code", async () => {
    const files: Record<string, string> = {
      "docs/rules.md": "# Coding standards\n\nWhat we review.\n\n- DO NOT EDIT the files under gen/ by hand.\n\n## Generated code\n\n- Auto-generated clients are not reviewed.\n",
      "docs/bold.md": "# Rules\n\n**Auto-generated clients** are never reviewed.\n",
      "docs/fenced.md": "# Rules\n\n```html\n<!-- Auto-generated by x -->\n```\n",
      "docs/registry.yml": "# Contract registry\n# Maintained by developers: ids are generated by the build.\nitems: []\n",
      "docs/plain.md": "# Mined principles\n\nGenerated: 2026-04-08 21:03\n",
      "docs/comment.md": "<!-- This file is auto-generated by mine.mjs. -->\n# Principles\n",
      "docs/block.md": "<!--\n  Auto-generated from review comments: run scripts/mine.mjs.\n-->\n# Principles\n",
      "docs/quote.md": "# Principles\n\n> Generated by mine.mjs on 2026-04-08\n",
      "docs/italic.md": "# Principles\n\n_Auto-generated - regenerate it, do not edit it._\n",
      "docs/go.yml": "# Code generated by tool. DO NOT EDIT.\nrules: []\n",
    };
    const standards = await resolveStandards(input(files, { configured: Object.keys(files) }));
    assert.deepEqual(
      standards.locations.map((location) => [location.path, Boolean(location.generated)]),
      Object.keys(files).map((file, index) => [file, index >= 4]),
    );
    assert.equal(isStandardsHome(standards, "docs/rules.md"), true);
  });

  test("coders and reviewers are told where the standards are when nothing else tells them", () => {
    const base = { instructions: [], guides: [], designDocs: [], skills: [], skillRoots: [], validation: [], stack: [], discoveredAt: "" };
    const standards: CodingStandards = {
      source: "hub-config",
      locations: [
        { path: "docs/standards", kind: "folder", exists: true },
        { path: ".github/skills/style/SKILL.md", kind: "skill", skill: "style", exists: true },
        { path: "docs/missing.md", kind: "file", exists: false },
        { path: "mined.md", kind: "file", exists: true, generated: true },
        // Kept from coders, and already in the reviewers' system instructions.
        { path: ".github/instructions/review.instructions.md", kind: "file", exists: true },
      ],
      checks: { configs: [], pipelines: [] },
    };
    const context = { ...base, standards, instructionScopes: [{ path: ".github/instructions/review.instructions.md", excludeAgent: "coding-agent" as const }] };
    assert.match(
      contextBlock(context, "coder"),
      /\n- Coding standards \(where this repository keeps its coding rules; read the ones that apply to your change and follow them\): `docs\/standards` \(folder\), the `style` skill$/,
    );
    assert.match(
      contextBlock(context, "lead-reviewer"),
      /\n- Coding standards \(where this repository keeps the rules code review applies; read the ones that apply to the change and review against them\): `docs\/standards` \(folder\), the `style` skill$/,
    );
    assert.doesNotMatch(contextBlock(context, "designer"), /Coding standards/);
    // The reviewer's profile names its standards itself (and how much of them to load).
    assert.doesNotMatch(contextBlock({ ...base, standards: { ...standards, source: "reviewer-profile" } }, "code-reviewer"), /Coding standards/);
    const none: CodingStandards = { source: "default", locations: [{ path: "CODING_STANDARDS.md", kind: "file", exists: false }], checks: { configs: [], pipelines: [] } };
    assert.match(contextBlock({ ...base, standards: none }, "coder"), /No repository-specific guidance was found/);
  });
});

describe("zip archives", () => {
  test("hold the files deflated (stored when that is no smaller) under UTF-8 names, and refuse paths that leave the archive", () => {
    const text = "Name constants in upper case.\n".repeat(200);
    const noise = randomBytes(2000);
    const archive = createZip(
      [
        { path: "T-1-retro-repository/APPLY.md", data: text },
        { path: "T-1-retro-repository/données/é.md", data: "ü\n" },
        { path: "T-1-retro-repository/noise.bin", data: noise },
        { path: "T-1-retro-repository/.gitignore", data: "" },
      ],
      new Date(2026, 11, 10, 15, 4, 31),
    );
    const files = readZip(archive);
    assert.deepEqual(
      files.map((file) => [file.path, file.method, file.data.length]),
      [
        ["T-1-retro-repository/APPLY.md", 8, text.length],
        ["T-1-retro-repository/données/é.md", 0, 3],
        ["T-1-retro-repository/noise.bin", 0, 2000],
        ["T-1-retro-repository/.gitignore", 0, 0],
      ],
    );
    assert.equal(files[0]!.data.toString("utf8"), text);
    assert.ok(files[2]!.data.equals(noise));
    assert.ok(archive.length < text.length, "the text is deflated");
    assert.deepEqual([files[0]!.time, files[0]!.day], [(15 << 11) | (4 << 5) | 15, ((2026 - 1980) << 9) | (12 << 5) | 10], "local time, in two-second steps");
    assert.equal(readZip(createZip([{ path: "a.md", data: "a" }], new Date(1970, 0, 1)))[0]!.day, (1 << 5) | 1, "dates before 1980 become 1980-01-01");
    for (const bad of ["../a.md", "/a.md", "a\\b.md", "C:/a.md", "a//b.md", "a/./b.md", "a/../b.md", ""]) {
      assert.throws(() => createZip([{ path: bad, data: "x" }]), /Not a relative path for a zip archive/, bad);
    }
    assert.throws(() => createZip([{ path: "a.md", data: "1" }, { path: "a.md", data: "2" }]), /Two files with one path/);
  });
});

describe("unit-test gate", () => {
  test("coding agents must report passing unit tests, or say why they cannot pass", () => {
    const report = normalizeUnitTests({ status: "PASS", commands: [" npm test ", ""], total: 12, passed: 12, failed: 0 });
    assert.deepEqual(report, { status: "passed", commands: ["npm test"], total: 12, passed: 12, failed: 0, skipped: undefined, reason: undefined });
    assert.throws(() => normalizeUnitTests({ status: "failed", commands: ["npm test"] }), /still fail\. Fix the cause/);
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: [] }), /commands` is required/);
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: ["npm test"], failed: 2 }), /`unit_tests.failed` is greater than 0/);
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: ["npm test"], total: 0 }), /No unit tests ran/);
    assert.throws(() => normalizeUnitTests({ status: "blocked", commands: [] }), /reason` is required when status is blocked/);
    assert.equal(normalizeUnitTests({ status: "blocked", commands: [], reason: "Needs a database" }).reason, "Needs a database");
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: Array(11).fill("npm test") }), /at most 10 commands/);

    assert.throws(() => normalizeWork({ summary: "s" }, [], { unitTests: true }), /`unit_tests` is required/);
    assert.equal(normalizeWork({ summary: "s", unit_tests: { status: "passed", commands: ["x"] } }, []).unit_tests, undefined, "other stages ignore unit tests");
    assert.doesNotThrow(() => normalizeWork({ summary: "fixed the tests" }, ["C1"], { partialResponses: true }));
  });

  test("a resubmission after test fixes keeps the round's comment responses unless revised", () => {
    const merged = mergeWork(
      {
        summary: "Added add()",
        validation: "npm test",
        comment_responses: [
          { comment_id: "C1", status: "addressed", note: "done" },
          { comment_id: "C2", status: "declined", note: "out of scope" },
        ],
        unit_tests: { status: "passed", commands: ["npm test"] },
      },
      { summary: "Fixed the sign", comment_responses: [{ comment_id: "C2", status: "addressed", note: "done after all" }], unit_tests: { status: "passed", commands: ["npm run test:unit"] } },
    );
    assert.equal(merged.summary, "Added add()\n\n**Unit test fixes:** Fixed the sign");
    assert.equal(merged.validation, "npm test");
    assert.deepEqual(merged.comment_responses?.map((response) => `${response.comment_id}:${response.status}`), ["C1:addressed", "C2:addressed"]);
    assert.deepEqual(merged.unit_tests?.commands, ["npm run test:unit"]);
  });

  test("failing runs go back to the author with the command, the problem and the output", () => {
    const prompt = unitTestFailurePrompt({ command: "npm test", problem: "exited with code 1 after 4 s", output: "FAIL add.test.js\nexpected 3, received -1\n" }, 2, 3);
    assert.match(prompt, /`npm test` exited with code 1 after 4 s\./);
    assert.match(prompt, /expected 3, received -1/);
    assert.match(prompt, /Never skip, delete or weaken tests/);
    assert.match(prompt, /fix attempt 2 of 3/);
    const env = { worktree: cwd, branch: "t--coder", taskBranch: "t", baseSha: "abc1234567" };
    assert.match(systemPromptFor("coder", env), /Unit tests are part of the change/);
    assert.match(systemPromptFor("resolver", { ...env, branch: "t--resolver" }), /run the build and the unit tests again until the tests that cover the change pass/);
    assert.match(systemPromptFor("code-reviewer", { ...env, branch: null }), /Never approve while the unit tests fail/);
  });

  test("failing tests unrelated to the change are reported for their owners, not fixed", () => {
    const report = normalizeUnitTests({
      status: "passed",
      commands: ["npm test -- add.test.js"],
      total: 3,
      passed: 3,
      failed: 1,
      unrelated_failures: [{ test: " date.test.js > formats local dates ", reason: " fails without the change too " }],
    });
    assert.deepEqual(report.unrelated_failures, [{ test: "date.test.js > formats local dates", reason: "fails without the change too" }]);
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: ["npm test"], unrelated_failures: [{ test: "x" }] }), /unrelated_failures\[0\]\.reason is required/);
    assert.throws(() => normalizeUnitTests({ status: "passed", commands: ["npm test"], unrelated_failures: "x" }), /must be an array/);
    assert.throws(() => normalizeUnitTests({ status: "failed", commands: ["npm test"] }), /list it in `unit_tests\.unrelated_failures`/);

    const run = normalizeTestRun({ status: "passed", summary: "ok", commands: ["npm test"], total: 3, passed: 2, failed: 1, failures: [], unrelated_failures: [{ test: "legacy", reason: "flaky" }] });
    assert.deepEqual(run.unrelated_failures, [{ test: "legacy", reason: "flaky" }]);
    assert.equal(describeTestRun({ status: "passed", commands: [], total: 3, unrelatedFailures: run.unrelated_failures }, []), "Passed: 3 tests; 1 unrelated failure left for their owners");

    const prompt = unitTestFailurePrompt({ command: "npm test", problem: "exited with code 1 after 4 s, twice in a row", output: "FAIL date.test.js" }, 1, 3);
    assert.match(prompt, /First decide whether your change causes the failure/);
    assert.match(prompt, /leave it alone, it is for its owners to fix/);
    const env = { worktree: cwd, branch: "t--coder", taskBranch: "t", baseSha: "abc1234567" };
    assert.match(systemPromptFor("coder", env), /Stay within the request/);
    assert.match(systemPromptFor("resolver", { ...env, branch: "t--resolver" }), /is not yours to fix/);
    assert.match(systemPromptFor("code-reviewer", { ...env, branch: null }), /do not ask the author to fix failing or flaky tests unrelated to the change/);
    assert.match(systemPromptFor("executor", { ...env, branch: null }), /go in `unrelated_failures` with the reason, not in `failures`/);
    assert.match(systemPromptFor("fixer", { ...env, branch: "t--fixer" }), /do not change unrelated code or tests, even ones that fail/);
  });

  test("a unit test command names its manifests and projects as they are from the root of the worktree, where the manager runs it", () => {
    const files = new Set(["Cargo.toml", path.join("crates", "core", "Cargo.toml"), path.join("src", "App.Tests", "App.Tests.csproj"), path.join("src", "Lib.Tests", "Lib.Tests.csproj")]);
    const missing = (command: string) => missingCommandFile(command, (file) => files.has(path.normalize(file)));
    assert.equal(missing("cargo test --manifest-path crates/core/Cargo.toml"), null);
    assert.equal(missing("cargo test --manifest-path=crates/core/Cargo.toml -- --nocapture"), null);
    assert.equal(missing("cargo test --manifest-path core/Cargo.toml"), "core/Cargo.toml", "written for the folder the shell was in");
    assert.equal(missing("cd crates; cargo test --manifest-path core/Cargo.toml"), null, "the command's own cd counts");
    assert.equal(missing("Push-Location crates\\core; cargo test --manifest-path Cargo.toml; Pop-Location; cargo test --manifest-path Cargo.toml"), null);
    assert.equal(missing('dotnet test "src/App.Tests/App.Tests.csproj" --filter Category=Unit'), null);
    assert.equal(missing("dotnet test App.Tests.csproj"), "App.Tests.csproj");
    assert.equal(missing("dotnet test src/App.Tests/App.Tests.csproj,src/Lib.Tests/Lib.Tests.csproj"), null, "each of a list");
    // Test file names are patterns to most runners (also in a workspace): not checked.
    for (const command of [
      "npm test", "cargo test -p core", "npx jest parser.test.ts", "pytest tests/test_auth.py", "node --test test/*.test.ts", "npm test -w packages/core -- test/parser.test.ts",
      "yarn workspace core test test/a.test.ts", "pnpm --filter core test", "npm --prefix web test", "cd $env:REPO; cargo test --manifest-path Cargo.toml", "Invoke-Pester -Path tests/A.Tests.ps1,tests/B.Tests.ps1 -CI",
    ]) {
      assert.equal(missing(command), null, command);
    }
  });

  test("the manager runs commands in the agents' shell, with their exit code, output and a stop for silent runs", async () => {
    const options = { cwd: process.cwd(), timeoutMs: 60_000, silenceMs: 30_000 };
    const passed = await runShellCommand(`node -e "console.log('hello from the test run')"`, options);
    assert.equal(passed.exitCode, 0);
    assert.match(passed.output, /hello from the test run/);
    assert.equal((await runShellCommand(`node -e "process.exit(3)"`, options)).exitCode, 3);
    if (process.platform === "win32") {
      const chained = await runShellCommand(`node -e "process.exit(2)"; Write-Output "after the failure"`, options);
      assert.equal(chained.exitCode, 2, "a failed native command fails the run even when a later statement succeeds");
    }
    const silent = await runShellCommand(`node -e "setTimeout(() => {}, 60000)"`, { ...options, silenceMs: 1500 });
    assert.equal(silent.stopped, "silent");
    assert.equal(silent.exitCode, null);
    assert.ok(silent.durationMs < 20_000, `stopped after ${silent.durationMs} ms`);
    const controller = new AbortController();
    const cancelled = runShellCommand(`node -e "setTimeout(() => {}, 60000)"`, { ...options, signal: controller.signal });
    setTimeout(() => controller.abort(), 500);
    assert.equal((await cancelled).stopped, "cancelled");
  });
});

describe("isolation between tasks", () => {
  test("agents cannot install tools, packages or settings that every task on the machine shares", () => {
    const executor = { readOnly: false, executeOnly: true, workingDirectory: cwd };
    for (const command of [
      "npm install -g typescript",
      "npm i --global eslint",
      "pnpm add -g vitest",
      "yarn global add jest",
      "dotnet tool install --global dotnet-ef",
      "pip install --user requests",
      "python -m pip install --user pytest",
      "winget install Git.Git",
      "choco install nodejs -y",
      "sudo apt-get install -y libssl-dev",
      "brew install jq",
      "msiexec /i tool.msi /qn",
      "setx PATH C:\\tools",
      "Install-Module Pester -Scope AllUsers -Force",
      "npm test; npm install -g rimraf",
    ]) {
      assert.equal(evaluatePermission(shell(command, []), author).kind, "reject", command);
      assert.equal(evaluatePermission(shell(command, []), executor).kind, "reject", command);
    }
    for (const command of [
      "npm install",
      "npm ci",
      "npm i -D jest",
      "pip install -r requirements.txt",
      "python -m venv .venv",
      "dotnet tool install dotnet-ef",
      "dotnet tool restore",
      "Install-Module Pester -Scope CurrentUser -Force",
      "go test ./...",
      "npm run test -- --grep global",
    ]) {
      assert.equal(evaluatePermission(shell(command, []), author).kind, "approve-once", command);
    }
    const rejected = evaluatePermission(shell("npm install -g typescript", []), author);
    assert.match(rejected.kind === "reject" ? rejected.feedback : "", /other tasks on this machine share/);
  });

  test("the per-repository test lock reports while another task holds it", async () => {
    const mutex = new KeyedMutex();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = mutex.run("repo#tests", () => gate);
    assert.equal(mutex.busy("repo#tests"), true);
    assert.equal(mutex.busy("other-repo#tests"), false);
    release();
    await held;
    assert.equal(mutex.busy("repo#tests"), false);
  });

  test("the manager's test runs get the task's own temp folder and the worktree's own toolchain first", () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-env-"));
    try {
      const tempDir = path.join(worktree, "..", "tmp");
      assert.deepEqual(testRunEnv(worktree, tempDir), { TMP: tempDir, TEMP: tempDir, TMPDIR: tempDir, MSBUILDDISABLENODEREUSE: "1", UseSharedCompilation: "false" });
      fs.mkdirSync(path.join(worktree, ".venv"));
      fs.writeFileSync(path.join(worktree, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
      fs.mkdirSync(path.join(worktree, "node_modules", ".bin"), { recursive: true });
      const env = testRunEnv(worktree, tempDir);
      assert.equal(env.VIRTUAL_ENV, path.join(worktree, ".venv"));
      const [venvBin, nodeBin] = env.PATH!.split(path.delimiter);
      assert.equal(venvBin, path.join(worktree, ".venv", process.platform === "win32" ? "Scripts" : "bin"));
      assert.equal(nodeBin, path.join(worktree, "node_modules", ".bin"));
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  test("a process a command leaves running is stopped and holds neither the run nor its result", async () => {
    // Detached on Windows, so only the shell's job object can catch it once its parent has exited.
    const leftover = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: ${process.platform === "win32"} }); c.unref(); console.log('tests done, server ' + c.pid)`;
    const result = await runShellCommand(`node -e "${leftover}"`, { cwd: process.cwd(), timeoutMs: 60_000, silenceMs: 30_000 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stopped, undefined);
    assert.ok(result.durationMs < 10_000, `returned after ${result.durationMs} ms`);
    const pid = Number(/tests done, server (\d+)/.exec(result.output)?.[1]);
    assert.ok(pid > 0, result.output);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let waited = 0; alive() && waited < 3000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      assert.equal(alive(), false, `process ${pid} still runs`);
    } finally {
      if (alive()) process.kill(pid);
    }
  });

  test("a folder a program still runs from is deleted once the hub stops that program", { skip: process.platform !== "win32" && "only Windows keeps a folder whose files are open" }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-held-"));
    const tools = path.join(root, "packages", "tools");
    fs.mkdirSync(tools, { recursive: true });
    const program = path.join(tools, "cmd.exe");
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), program);
    // Like a build's PDB server: it keeps running from the worktree after the build (here it waits for input).
    const held = spawn(program, ["/d", "/k"], { cwd: os.tmpdir(), stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const exited = new Promise((resolve) => held.once("exit", resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await assert.rejects(fs.promises.rm(root, { recursive: true, force: true }), /EPERM|EBUSY|EACCES/, "the running program holds the folder");
      await removeFolder(root);
      assert.equal(fs.existsSync(root), false);
      await exited;
    } finally {
      held.kill();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("recovery prompts", () => {
  test("an interrupted agent continues in its session; a replacement session builds on the stuck one's work", () => {
    const resume = recoveryPrompt("executor", "no activity for 20 min (last: powershell: npm test)");
    assert.match(resume, /stopped making progress: no activity for 20 min \(last: powershell: npm test\)\./);
    assert.match(resume, /give long-running commands a timeout/);
    assert.match(resume, /`submit_test_results`/);
    assert.match(recoveryPrompt("code-reviewer", "x"), /`submit_review`/);
    assert.match(recoveryPrompt("planner", "x"), /`submit_plan`/);
    assert.match(recoveryPrompt("fixer", "x"), /`submit_work`/);
    assert.match(restartNote("fixer", "its session failed: boom"), /test fixer agent stopped making progress \(its session failed: boom\)/);
    assert.match(restartNote("fixer", "x"), /run `git status` and `git diff` first/);
    assert.doesNotMatch(restartNote("code-reviewer", "x"), /git status/);
    assert.match(restartNote("executor", "x"), /reuse them/);
  });
});

describe("remotes and pull requests", () => {
  test("parses GitHub, Azure DevOps, GitLab and Bitbucket remotes and drops credentials", () => {
    const github = parseRemote("origin", "https://user:ghp_secret@github.com/bingyuyin/WindowsVMAgent.git");
    assert.equal(github.url, "https://github.com/bingyuyin/WindowsVMAgent.git");
    assert.deepEqual([github.provider, github.host, github.slug], ["github", "github.com", "bingyuyin/WindowsVMAgent"]);
    assert.equal(github.webUrl, "https://github.com/bingyuyin/WindowsVMAgent");
    assert.equal(parseRemote("origin", "git@github.com:acme/calc.git").webUrl, "https://github.com/acme/calc");
    assert.equal(parseRemote("origin", "ssh://git@github.com/acme/calc").slug, "acme/calc");
    assert.equal(parseRemote("origin", "https://acme.ghe.com/team/tool.git").provider, "github");

    const ado = parseRemote("origin", "https://acme@dev.azure.com/acme/Platform%20Team/_git/Tools");
    assert.equal(ado.provider, "azure-devops");
    assert.equal(ado.url, "https://dev.azure.com/acme/Platform%20Team/_git/Tools");
    assert.equal(ado.webUrl, "https://dev.azure.com/acme/Platform%20Team/_git/Tools");
    assert.equal(parseRemote("origin", "git@ssh.dev.azure.com:v3/acme/Platform/Tools").webUrl, "https://dev.azure.com/acme/Platform/_git/Tools");
    assert.equal(
      parseRemote("origin", "https://acme.visualstudio.com/DefaultCollection/Platform/_git/Tools").webUrl,
      "https://acme.visualstudio.com/DefaultCollection/Platform/_git/Tools",
    );

    assert.equal(parseRemote("origin", "https://gitlab.com/group/sub/repo.git").slug, "group/sub/repo");
    assert.equal(parseRemote("origin", "git@bitbucket.org:team/repo.git").webUrl, "https://bitbucket.org/team/repo");
    for (const local of ["C:\\repos\\calc.git", "/srv/git/calc.git", "file:///C:/repos/calc.git", "https://git.example.com/a/b.git"]) {
      const remote = parseRemote("origin", local);
      assert.deepEqual([remote.provider, remote.webUrl], ["other", null], local);
    }
    assert.equal(
      sanitizeRemoteUrl("fatal: unable to access 'https://x-access-token:abc123@github.com/a/b.git/': denied"),
      "fatal: unable to access 'https://github.com/a/b.git/': denied",
    );
  });

  test("links to the pushed branch and to the host's prefilled create page", () => {
    const request = { head: "agent-hub/t-001-add", base: "main", title: "Add & test", body: "Summary\n> request" };
    const github = parseRemote("origin", "https://github.com/acme/calc.git");
    assert.equal(branchWebUrl(github, request.head), "https://github.com/acme/calc/tree/agent-hub/t-001-add");
    assert.equal(
      pullRequestPageUrl(github, request),
      "https://github.com/acme/calc/compare/main...agent-hub/t-001-add?expand=1&title=Add%20%26%20test&body=Summary%0A%3E%20request",
    );
    const ado = parseRemote("origin", "https://dev.azure.com/acme/Platform/_git/Tools");
    assert.equal(branchWebUrl(ado, request.head), "https://dev.azure.com/acme/Platform/_git/Tools?version=GBagent-hub%2Ft-001-add");
    assert.equal(pullRequestPageUrl(ado, request), "https://dev.azure.com/acme/Platform/_git/Tools/pullrequestcreate?sourceRef=agent-hub%2Ft-001-add&targetRef=main");
    assert.match(pullRequestPageUrl(parseRemote("origin", "https://gitlab.com/g/r.git"), request)!, /^https:\/\/gitlab\.com\/g\/r\/-\/merge_requests\/new\?merge_request%5Bsource_branch%5D=agent-hub%2Ft-001-add&merge_request%5Btarget_branch%5D=main/);
    assert.equal(pullRequestPageUrl(parseRemote("origin", "git@bitbucket.org:t/r.git"), request), "https://bitbucket.org/t/r/pull-requests/new?source=agent-hub%2Ft-001-add&dest=main");
    assert.equal(pullRequestPageUrl(parseRemote("origin", "C:\\repos\\calc.git"), request), null);
    // Long descriptions are truncated to keep the URL usable.
    assert.ok(pullRequestPageUrl(github, { ...request, body: "x".repeat(20_000) })!.length < 4_300);
  });

  test("pull requests target the branch the task started from, else the default branch", () => {
    assert.equal(pullRequestBase({ baseRef: "release/2.0" }, { defaultBranch: "main" }), "release/2.0");
    assert.equal(pullRequestBase({ baseRef: "refs/heads/dev" }, { defaultBranch: "main" }), "dev");
    assert.equal(pullRequestBase({ baseRef: "HEAD" }, { defaultBranch: "master" }), "master");
    assert.equal(pullRequestBase({ baseRef: "9ffa42b0c1d2" }, { defaultBranch: "main" }), "main");
    assert.equal(pullRequestBase({ baseRef: "" }, { defaultBranch: "HEAD" }), "main");
  });

  test("automatic pushes can be turned off in the settings", () => {
    assert.deepEqual(parseSettingsPatch({ pushOnComplete: false }), { pushOnComplete: false });
    assert.throws(() => parseSettingsPatch({ pushOnComplete: "no" }), /pushOnComplete/);
  });
});

describe("hub build", () => {
  test("the UI fingerprint changes with any served file; the commit is the hub checkout's", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-build-"));
    try {
      fs.mkdirSync(path.join(dir, "views"));
      fs.writeFileSync(path.join(dir, "app.js"), "a");
      fs.writeFileSync(path.join(dir, "views", "task.js"), "b");
      const first = fingerprint(dir);
      assert.match(first, /^[0-9a-f]{12}$/);
      assert.equal(fingerprint(dir), first);
      fs.writeFileSync(path.join(dir, "views", "task.js"), "c");
      assert.notEqual(fingerprint(dir), first);
      fs.renameSync(path.join(dir, "app.js"), path.join(dir, "main.js"));
      fs.writeFileSync(path.join(dir, "views", "task.js"), "b");
      assert.notEqual(fingerprint(dir), first, "renaming a file changes it too");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const root = path.join(import.meta.dirname, "..");
    const build = readBuildInfo(root, path.join(root, "public"));
    assert.equal(build.version, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
    assert.match(build.commit ?? "", /^[0-9a-f]{7,}(\+changes)?$/);
    assert.equal(build.ui, fingerprint(path.join(root, "public")));
    assert.equal(describeBuild({ version: "0.1.0", commit: "ea2113d" }), "v0.1.0 (ea2113d)");
    assert.equal(describeBuild({ version: "0.1.0", commit: null }), "v0.1.0");
  });
});

describe("code review", () => {
  const prUrl = (input: string) => {
    const spec = parseReviewTarget(input);
    return spec.kind === "pr" ? spec.url : undefined;
  };

  test("parses pull request numbers and URLs of each host, and branches", () => {
    for (const input of ["12", "#12", " #12 ", "PR 12", "pr#12", "pull request 12"]) assert.deepEqual(parseReviewTarget(input), { kind: "pr", number: 12 }, input);
    assert.deepEqual(parseReviewTarget("!7"), { kind: "pr", number: 7 });
    assert.deepEqual(parseReviewTarget("https://github.com/Acme/Calc/pull/42/files"), {
      kind: "pr",
      number: 42,
      url: { provider: "github", host: "github.com", slug: "acme/calc" },
    });
    assert.deepEqual(parseReviewTarget("https://gitlab.com/group/sub/repo/-/merge_requests/5"), {
      kind: "pr",
      number: 5,
      url: { provider: "gitlab", host: "gitlab.com", slug: "group/sub/repo" },
    });
    assert.deepEqual(prUrl("https://dev.azure.com/Acme/Platform/_git/Tools/pullrequest/77"), {
      provider: "azure-devops",
      host: "dev.azure.com",
      slug: "acme/platform/tools",
    });
    assert.equal(prUrl("https://acme.visualstudio.com/DefaultCollection/Platform/_git/Tools/pullrequest/8")?.slug, "acme/platform/tools");
    assert.equal(prUrl("https://bitbucket.org/team/repo/pull-requests/9")?.provider, "bitbucket");
    assert.equal(prUrl("https://git.example.com/a/b/pulls/3")?.provider, "other");
    assert.deepEqual(parseReviewTarget("feature/login"), { kind: "ref", ref: "feature/login" });
    assert.deepEqual(parseReviewTarget("refs/heads/dev"), { kind: "ref", ref: "dev" });
    assert.throws(() => parseReviewTarget("  "), /Enter the pull request/);
    assert.throws(() => parseReviewTarget("two words"), /neither a pull request nor a branch/);
    assert.throws(() => parseReviewTarget("--upload-pack=x"), /neither a pull request nor a branch/);
    assert.throws(() => parseReviewTarget("https://github.com/acme/calc/issues/3"), /not a pull request URL/);

    assert.deepEqual(pullRequestRef("github", 12), { ref: "refs/pull/12/head", merge: false });
    assert.deepEqual(pullRequestRef("gitlab", 5), { ref: "refs/merge-requests/5/head", merge: false });
    assert.deepEqual(pullRequestRef("azure-devops", 77), { ref: "refs/pull/77/merge", merge: true });
    assert.throws(() => pullRequestRef("bitbucket", 9), /review the pull request's source branch/);
  });

  test("matches pull request URLs to remotes, also on hosts the hub does not recognize", () => {
    const url = (input: string) => prUrl(input)!;
    // GitHub Enterprise or Gitea on a custom domain: parseRemote knows neither, the location still matches.
    const corp = parseRemote("origin", "https://ci-bot@git.corp.example/Acme/Sample.git");
    assert.deepEqual([corp.provider, corp.host, corp.slug], ["other", undefined, undefined]);
    assert.deepEqual(remoteLocation(corp), { host: "git.corp.example", path: "acme/sample" });
    assert.ok(remoteMatches(corp, url("https://git.corp.example/acme/sample/pull/7")));
    assert.ok(!remoteMatches(corp, url("https://git.corp.example/acme/other/pull/7")));
    // An SSH host alias only matches by repository path (used when exactly one remote has that path).
    const alias = parseRemote("origin", "git@github-work:acme/sample.git");
    assert.deepEqual(remoteLocation(alias), { host: "github-work", path: "acme/sample" });
    assert.ok(!remoteMatches(alias, url("https://github.com/acme/sample/pull/7")));
    assert.ok(remoteMatches(alias, url("https://github.com/acme/sample/pull/7"), true));
    assert.ok(remoteMatches(parseRemote("origin", "git@github.com:Acme/Sample.git"), url("https://github.com/acme/sample/pull/7")));
    assert.ok(remoteMatches(parseRemote("upstream", "https://dev.azure.com/Acme/Platform/_git/Tools"), url("https://dev.azure.com/acme/platform/_git/tools/pullrequest/3")));
    assert.ok(!remoteMatches(parseRemote("origin", "https://github.com/acme/tools.git"), url("https://dev.azure.com/acme/platform/_git/tools/pullrequest/3"), true));
    assert.equal(remoteLocation(parseRemote("origin", "C:\\repos\\calc.git")), null);
    assert.equal(remoteLocation(parseRemote("origin", "/srv/git/calc.git")), null);
  });

  test("finds the lines of a diff that pull request comments can be attached to", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,5 @@",
      " line1",
      "-old2",
      "+new2",
      "+new3",
      " line4",
      "+++ an added line that looks like a header",
      "@@ -10,2 +12,2 @@ function x()",
      " ctx12",
      "-gone",
      "+added13",
      "\\ No newline at end of file",
      "diff --git a/old.txt b/old.txt",
      "deleted file mode 100644",
      "--- a/old.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "diff --git a/new.md b/new.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.md",
      "@@ -0,0 +1,2 @@",
      "+# Title",
      "+text",
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      '--- "a/caf\\303\\251.txt"',
      '+++ "b/caf\\303\\251.txt"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    const lines = commentableLines(diff);
    assert.deepEqual([...lines.get("src/a.ts")!], [1, 2, 3, 4, 5, 12, 13]);
    assert.deepEqual([...lines.get("new.md")!], [1, 2]);
    assert.deepEqual([...lines.get("café.txt")!], [1]);
    assert.equal(lines.has("old.txt"), false);
    assert.equal(lines.has("/dev/null"), false);
  });

  test("validates each reviewer step and tells the agent exactly what to fix", () => {
    const findings = normalizeFindings({
      change_summary: "Adds greet()",
      assessment: "Fine",
      verdict: "changes requested",
      comments: [{ severity: "high", file: ".\\src\\a.ts", line: 3, body: "Bug" }, { severity: "low", file: "b/src/b.ts", body: "Nit" }],
    });
    assert.equal(findings.verdict, "request_changes");
    assert.deepEqual(findings.comments.map((comment) => [comment.severity, comment.file, comment.line]), [
      ["major", "src/a.ts", 3],
      ["nit", "src/b.ts", undefined],
    ]);
    assert.throws(() => normalizeFindings({ assessment: "x", verdict: "approve", comments: [] }), /change_summary/);
    assert.throws(() => normalizeFindings({ change_summary: "x", assessment: "x", verdict: "request_changes", comments: [] }), /needs at least one comment/);
    assert.throws(() => normalizeFindings({ change_summary: "x", assessment: "x", verdict: "approve", comments: [{ severity: "major", body: "b" }] }), /approved but listed blocker\/major/);

    const peerIds = ["P1", "P2"];
    const ownIds = ["L1"];
    const positions = normalizePositions(
      {
        summary: "Mostly agree",
        responses: [{ comment_id: "[p1]", position: "accepted", note: "Yes" }, { comment_id: "P2", position: "partially agree", note: "Lower", suggested_severity: "nit" }],
        own_updates: [{ comment_id: "L1", action: "revise", note: "Wrong line", line: 9 }],
        new_comments: [{ severity: "minor", body: "Missed this" }],
      },
      peerIds,
      ownIds,
    );
    assert.deepEqual(positions.responses.map((response) => [response.commentId, response.position, response.suggestedSeverity ?? null]), [
      ["P1", "agree", null],
      ["P2", "refine", "nit"],
    ]);
    assert.deepEqual(positions.updates, [{ commentId: "L1", action: "revise", note: "Wrong line", body: undefined, severity: undefined, line: 9 }]);
    assert.equal(positions.newComments.length, 1);
    assert.throws(() => normalizePositions({ summary: "s", responses: [{ comment_id: "P1", position: "agree", note: "n" }] }, peerIds, ownIds), /Missing responses for: P2/);
    assert.throws(() => normalizePositions({ summary: "s", responses: [{ comment_id: "L1", position: "agree", note: "n" }] }, peerIds, ownIds), /your own comment/);
    assert.throws(
      () => normalizePositions({ summary: "s", responses: [], own_updates: [{ comment_id: "P1", action: "withdraw", note: "n" }] }, [], ownIds),
      /not one of your comments/,
    );
    assert.throws(() => normalizePositions({ summary: "s", responses: [], own_updates: [{ comment_id: "L1", action: "revise", note: "n" }] }, [], ownIds), /needs the new/);
    assert.throws(() => normalizePositions({ summary: "s", responses: [{ comment_id: "P1", position: "maybe", note: "n" }] }, ["P1"], []), /agree", "disagree" or "refine/);

    const known = ["L1", "L2", "P1", "P2"];
    const accountable = ["L1", "P1", "P2"];
    const final = normalizeFinal(
      {
        change_summary: "Adds greet()",
        assessment: "One bug",
        verdict: "request_changes",
        comments: [{ sources: ["l1", "P1", "P1"], severity: "major", file: "a.ts", line: 2, body: "Bug" }, { sources: [], severity: "nit", body: "New" }],
        dropped: [{ comment_id: "P2", reason: "Duplicate" }],
      },
      accountable,
      known,
    );
    assert.deepEqual(final.comments.map((comment) => comment.sources), [["L1", "P1"], []]);
    assert.throws(
      () => normalizeFinal({ change_summary: "c", assessment: "a", verdict: "approve", comments: [{ sources: ["L1", "P1"], severity: "minor", body: "b" }] }, accountable, known),
      /Account for every reviewer comment: P2 is in no final comment's `sources`/,
    );
    assert.throws(
      () => normalizeFinal({ change_summary: "c", assessment: "a", verdict: "approve", comments: [], dropped: [{ comment_id: "X9", reason: "r" }] }, [], known),
      /Unknown comment IDs: X9/,
    );

    assert.deepEqual(normalizeSignoff({ agree: "yes", summary: "Good", objections: [{ issue: "ignored when agreeing" }] }, ["R1"]), { agreed: true, summary: "Good", objections: [] });
    assert.deepEqual(normalizeSignoff({ agree: false, summary: "No", objections: [{ comment_id: "r1", issue: "Too weak" }, { issue: "Overall tone" }] }, ["R1"]).objections, [
      { commentId: "R1", issue: "Too weak" },
      { issue: "Overall tone" },
    ]);
    assert.throws(() => normalizeSignoff({ agree: false, summary: "No" }, ["R1"]), /no objections are listed/);
    assert.throws(() => normalizeSignoff({ summary: "No" }, ["R1"]), /`agree` is required/);
    assert.throws(() => normalizeSignoff({ agree: false, summary: "No", objections: [{ comment_id: "Q1", issue: "x" }] }, ["R1"]), /unknown comment ID 'Q1'/);
  });

  test("the user's working copy carries the peer's objections; the review is published and exported as the user left it", () => {
    const final = toFinalReview({
      changeSummary: "Adds greet()",
      assessment: "One bug, one doc gap.",
      verdict: "request_changes",
      comments: [
        { sources: ["L1", "P1"], severity: "major", file: "greet.js", line: 2, body: "Handle a missing name." },
        { sources: ["L2"], severity: "minor", file: "README.md", line: 1, body: "Document greet()." },
      ],
      dropped: [],
      objectionResponses: [],
    });
    assert.deepEqual(final.comments.map((comment) => comment.id), ["R1", "R2"]);
    const curated = curate(final, { agreed: false, summary: "No", objections: [{ commentId: "R2", issue: "This is a nit." }, { issue: "General" }] });
    assert.deepEqual(curated.map((comment) => [comment.id, comment.decision, comment.objection ?? null]), [
      ["R1", "keep", null],
      ["R2", "keep", "This is a nit."],
    ]);
    assert.equal(curate(final, { agreed: true, summary: "Ok", objections: [] })[1]!.objection, undefined);
    assert.equal(defaultReviewBody(final), "One bug, one doc gap.");

    const review = {
      target: { kind: "ref", input: "f", headRef: "f", headSha: "h", baseRef: "main", baseTipSha: "b" },
      rounds: [],
      comments: [],
      final,
      curated,
      body: "Please fix.",
    } as CodeReview;
    curated[1]!.decision = "drop";
    assert.equal(formatComment(curated[0]!), "**Major:** Handle a missing name.");
    const anchors = new Map([["greet.js", new Set([1, 2, 3])]]);
    const plan = planPublication(review, anchors);
    assert.deepEqual([plan.create.map((comment) => comment.id), plan.bodyComments.length, plan.mainChanged], [["R1"], 0, true]);
    assert.equal(plan.mainBody, "Please fix.");
    curated[1]!.decision = "keep";
    assert.match(mainReviewBody(review, [curated[1]!]), /#### Comments outside the changed lines\n\n\*\*Minor\*\* · `README\.md:1`\n\nDocument greet\(\)\./);
    const markdown = reviewMarkdown("Review #5", review);
    assert.match(markdown, /^## Review #5\n\nPlease fix\.\n\n### Comments \(2\)\n\n\*\*Major\*\* · `greet\.js:2`/);
  });

  test("revising a finished review: kept comments keep their IDs, every request is answered, the user's curation carries over", () => {
    const carried = [
      { id: "R1", file: "greet.js", body: "Handle a missing name.", sources: ["L1", "P1"] },
      { id: "R2", file: "README.md", body: "Document greet().", sources: ["L2"] },
      { id: "R3", file: "greet.js", body: "Use an arrow function.", sources: ["P2"] },
    ];
    const known = ["L1", "L2", "P1", "P2"];
    const revise = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      normalizeFinal({ change_summary: "c", assessment: "a", verdict: "approve", dropped: [], ...input }, ["R1", "R2"], known, { carried, requests: ["U1"], ...extra });
    const answer = { request_responses: [{ request_id: "u1", status: "done", note: "Shortened R1" }] };
    const input = revise({
      comments: [
        { id: "[r1]", sources: [], severity: "minor", file: "greet.js", line: 2, body: "Default the name." },
        // Repeated as it was, without its ID: it keeps R2.
        { sources: [], severity: "minor", file: "README.md", line: 1, body: "Document   greet()." },
        { sources: [], severity: "nit", file: "greet.js", line: 3, body: "New finding." },
      ],
      ...answer,
    });
    assert.deepEqual(input.comments.map((comment) => [comment.id ?? null, comment.sources]), [
      ["R1", ["L1", "P1"]],
      ["R2", ["L2"]],
      [null, []],
    ]);
    assert.deepEqual(input.requestResponses, [{ requestId: "U1", status: "addressed", note: "Shortened R1" }]);
    const final = toFinalReview(input, false, ["R1", "R2", "R3", "R5"]);
    assert.deepEqual(final.comments.map((comment) => comment.id), ["R1", "R2", "R6"], "a new comment never reuses an ID");

    assert.throws(() => revise({ comments: [{ id: "R9", sources: [], severity: "nit", body: "x" }], ...answer }), /comments\[0\]\.id: 'R9' is not a comment of the review \(R1, R2, R3\)/);
    assert.throws(() => revise({ comments: [{ id: "R1", sources: [], severity: "nit", body: "x" }, { id: "R1", sources: [], severity: "nit", body: "y" }], ...answer }), /R1 appears twice/);
    assert.throws(() => revise({ comments: [{ sources: ["R2"], severity: "nit", body: "x" }], ...answer }), /R2 is a comment of the review - give it in `id`/);
    assert.throws(() => revise({ comments: [{ id: "R1", sources: [], severity: "nit", body: "x" }], ...answer }), /Account for every comment: R2 is in no comment of the revised review and not in `dropped`/);
    assert.throws(() => revise({ comments: [{ id: "R1", sources: [], severity: "nit", body: "x" }], dropped: [{ comment_id: "R2", reason: "U1" }] }), /Answer every change request of the user in `request_responses`: U1 has no answer/);
    assert.throws(() => revise({ comments: [], dropped: [{ comment_id: "R1", reason: "r" }, { comment_id: "R2", reason: "r" }], request_responses: [{ request_id: "U7", status: "addressed", note: "n" }] }), /'U7' is not one of the user's change requests \(U1\)/);
    assert.throws(() => revise({ comments: [], dropped: [{ comment_id: "R1", reason: "r" }, { comment_id: "R2", reason: "r" }], request_responses: [{ request_id: "U1", status: "maybe", note: "n" }] }), /status must be "addressed" or "declined"/);
    // A later version may leave the answers out: the earlier ones carry over.
    const later = revise({ comments: [], dropped: [{ comment_id: "R1", reason: "r" }, { comment_id: "R2", reason: "r" }] }, { answered: [{ requestId: "U1", status: "declined", note: "Kept as is" }] });
    assert.deepEqual(later.requestResponses, [{ requestId: "U1", status: "declined", note: "Kept as is" }]);
    // Outside a revision, IDs are ignored and the comments are numbered in order.
    const first = normalizeFinal({ change_summary: "c", assessment: "a", verdict: "approve", comments: [{ id: "R7", sources: ["L1"], severity: "nit", body: "b" }], dropped: [] }, ["L1"], known);
    assert.deepEqual(toFinalReview(first).comments.map((comment) => comment.id), ["R1"]);

    // Merging the revision into the user's working copy.
    const published = { inline: true, remoteId: 1000, body: "**Major:** Handle a missing name.", path: "greet.js", line: 2, at: "t" };
    const workingCopy: CuratedComment[] = [
      { id: "R1", severity: "major", file: "greet.js", line: 2, body: "Handle a missing name.", sources: ["L1", "P1"], decision: "keep", published },
      { id: "R2", severity: "minor", file: "README.md", line: 1, body: "Document greet().", sources: ["L2"], decision: "drop", original: { body: "Docs.", severity: "nit" } },
      { id: "R3", severity: "nit", file: "greet.js", line: 1, body: "Use an arrow function.", sources: ["P2"], decision: "keep", addedByUser: true },
      { id: "R4", severity: "nit", file: "greet.js", line: 3, body: "Old nit.", sources: [], decision: "drop", published: { ...published, remoteId: 1001, line: 3 } },
      { id: "R5", severity: "nit", body: "Dropped and never published.", sources: [], decision: "drop" },
    ];
    const revised = toFinalReview(
      {
        changeSummary: "c",
        assessment: "a",
        verdict: "request_changes",
        comments: [
          { id: "R1", sources: ["L1", "P1"], severity: "major", file: "greet.js", line: 3, body: "Handle a missing name." },
          { id: "R2", sources: ["L2"], severity: "minor", file: "README.md", line: 1, body: "Document greet()." },
          { sources: [], severity: "minor", file: "greet.js", line: 1, body: "Trim the name." },
        ],
        dropped: [{ commentId: "R3", reason: "U1: a matter of taste" }],
        objectionResponses: [],
      },
      false,
      workingCopy.map((comment) => comment.id),
    );
    const { curated, changes } = reviseCurated(workingCopy, revised, { agreed: false, summary: "No", objections: [{ commentId: "R6", issue: "Not needed" }] }, ["U1"]);
    assert.deepEqual(
      curated.map((comment) => [comment.id, comment.decision, comment.revision?.change ?? null, comment.published?.remoteId ?? null, Boolean(comment.original), comment.objection ?? null]),
      [
        ["R1", "keep", "revised", 1000, false, null],
        ["R2", "drop", null, null, true, null],
        ["R6", "keep", "added", null, false, "Not needed"],
        ["R3", "drop", "removed", null, false, null],
        ["R4", "drop", null, 1001, false, null],
      ],
    );
    assert.equal(curated[3]!.revision?.reason, "U1: a matter of taste");
    assert.ok(curated[3]!.addedByUser);
    assert.deepEqual([changes.added.map((comment) => comment.id), changes.revised.map(({ comment }) => comment.id), changes.removed.map((comment) => comment.id)], [["R6"], ["R1"], ["R3"]]);

    // R1 moved to another line: its comment on the pull request is deleted and posted again there.
    const review = { target: { kind: "ref", input: "f", headRef: "f", headSha: "h", baseRef: "main", baseTipSha: "b" }, rounds: [], comments: [], curated, publications: [{ number: 5, reviewId: 100, event: "COMMENT", main: true, body: "Review comments below.", at: "t" }] } as unknown as CodeReview;
    const plan = planPublication(review, new Map([["greet.js", new Set([1, 2, 3])]]));
    assert.deepEqual([plan.create.map((comment) => comment.id), plan.update.map((comment) => comment.id), plan.remove.map((comment) => comment.id)], [["R1", "R6"], [], ["R4", "R1"]]);
    assert.equal(pendingChanges(review, new Map([["greet.js", new Set([1, 2, 3])]])), 3);

    // A later revision that includes the comment the one for U1 removed (R3) brings it back; the user's own drops stay.
    const again = toFinalReview(
      { changeSummary: "c", assessment: "a", verdict: "request_changes", comments: [...revised.comments, { id: "R3", sources: ["P2"], severity: "nit", file: "greet.js", line: 1, body: "Use an arrow function." }], dropped: [], objectionResponses: [] },
      false,
      curated.map((comment) => comment.id),
    );
    const restored = reviseCurated(curated, again, undefined, ["U2"]);
    assert.deepEqual(
      restored.curated.map((comment) => [comment.id, comment.decision, comment.revision?.change ?? null, comment.revision?.restored ?? false]),
      [
        ["R1", "keep", null, false],
        ["R2", "drop", null, false],
        ["R6", "keep", null, false],
        ["R3", "keep", "added", true],
        ["R4", "drop", null, false],
      ],
    );
    assert.ok(restored.curated[3]!.addedByUser);
    assert.deepEqual([restored.changes.added.map((comment) => comment.id), restored.changes.revised, restored.changes.removed], [["R3"], [], []]);
  });

  test("the reviewers get one submit tool per step, their own prompts and the code review skills", () => {
    const channel = { kind: "code-review" as const, tools: ["submit_findings", "submit_positions", "submit_signoff"] as const, onSubmit: () => {} };
    assert.deepEqual(
      buildSubmitTools(channel).map((tool) => tool.name),
      ["submit_findings", "submit_positions", "submit_signoff"],
    );
    const env = { worktree: cwd, branch: null, taskBranch: "agent-hub/t-001", baseSha: "abcdef1234567890" };
    const lead = systemPromptFor("lead-reviewer", env, ["code-review"]);
    assert.match(lead, /LEAD CODE REVIEWER/);
    assert.match(lead, /git diff abcdef1234\.\.HEAD/);
    assert.match(lead, /submit_findings, submit_positions or submit_final_review/);
    assert.match(lead, /strictly read-only/);
    assert.match(systemPromptFor("peer-reviewer", env), /PEER CODE REVIEWER[\s\S]*submit_signoff/);
    assert.match(recoveryPrompt("peer-reviewer", "silent", "submit_positions"), /finish by calling `submit_positions`/);
    assert.equal(describeTool("submit_findings", { comments: [{}, {}] }, cwd), "Submitting review findings (2 comments)");
    assert.equal(describeTool("submit_signoff", { agree: false }, cwd), "Signing off on the final review (objects)");
    assert.deepEqual(rolesFor("review"), ["lead-reviewer", "peer-reviewer"]);
    assert.deepEqual(stageKindsOf({ kind: "review" }), []);
    assert.ok(worksDetached("peer-reviewer"));
    assert.deepEqual(skillsForRole("peer-reviewer", { stack: ["Node.js"] }), ["code-review", "typescript-best-practices"]);
    assert.deepEqual(ROLE_SKILLS["lead-reviewer"], ["code-review"]);
    assert.deepEqual(parseSettingsPatch({ peerReviewerModel: " gpt-x " }), { peerReviewerModel: "gpt-x" });
    assert.ok(isDocumentPath("docs/Guide.MD") && isDocumentPath("a/b.htm") && !isDocumentPath("src/a.ts"));
  });

  test("lists changed files with line counts, renames by their new path and binary files without counts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-numstat-"));
    const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
    try {
      run("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "old name.txt"), Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n") + "\n");
      run("add", "-A");
      run("commit", "-q", "-m", "one");
      const base = run("rev-parse", "HEAD");
      run("mv", "old name.txt", "new name.txt");
      fs.appendFileSync(path.join(dir, "new name.txt"), "line 20\n");
      fs.writeFileSync(path.join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
      run("add", "-A");
      run("commit", "-q", "-m", "two");
      const files = await numstatBetween(dir, base, "HEAD");
      assert.deepEqual(
        files.sort((a, b) => a.path.localeCompare(b.path)),
        [
          { path: "blob.bin", additions: null, deletions: null },
          { path: "new name.txt", additions: 1, deletions: 0 },
        ],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
