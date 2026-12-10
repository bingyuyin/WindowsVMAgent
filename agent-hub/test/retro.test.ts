import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import type { AgentSpec, RetroSubmissionInput } from "../src/agents/driver.ts";
import { evaluatePermission } from "../src/agents/policy.ts";
import type { ChatService } from "../src/chat.ts";
import type { CopilotService } from "../src/copilot/service.ts";
import { DataSync } from "../src/datasync.ts";
import { createApiRouter } from "../src/http/api.ts";
import { createHttpServer } from "../src/http/server.ts";
import type { RepoService } from "../src/repos.ts";
import { pickProposals, retroBundle } from "../src/retro/bundle.ts";
import { collectEvidence, sanitize } from "../src/retro/evidence.ts";
import { normalizeRetro } from "../src/retro/report.ts";
import { HUB_READ_ROOTS } from "../src/retro/runner.ts";
import { buildTaskMaterial } from "../src/taskContext.ts";
import { TodoService } from "../src/todos.ts";
import type { AgentRole, CodingStandards, RetroCandidate, RetroCategory, RetroTarget, Task, TaskEvent, TaskRetro } from "../src/types.ts";
import { HttpError } from "../src/util.ts";
import { summarizeTask, type TaskSummary } from "../src/workflow/summary.ts";
import { createHarness, git, hang, readZip, steps, submitReview, submitWork, waitFor, writeFile, type Step } from "./helpers.ts";

type Candidate = RetroSubmissionInput["candidates"][number];

const candidate = (extra: Partial<Candidate> = {}): Candidate => ({
  severity: "medium",
  category: "checks",
  target: "ci",
  fix_type: "check",
  artifact: ".github/workflows/ci.yml",
  title: "Run the unit tests in CI",
  proposal: "Add a `npm test` step to the pull request workflow.",
  evidence: [{ agent: "coder", event_seq: 1, note: "The unit tests failed only after the review" }],
  expected_effect: "Failing tests show up before the review",
  ...extra,
});

describe("retrospective evidence", () => {
  test("the sanitizer removes secrets, identifiers and personal data, keeps what the evidence needs, and withholds private keys", () => {
    const text = (input: string) => sanitize(input, 10_000)!.text;
    assert.deepEqual(sanitize("connect with password=hunter2; AccountKey=abc123==;", 1000), { text: "connect with password=[redacted]; AccountKey=[redacted];", redactions: 2 });
    assert.equal(text("curl -H 'Authorization: Bearer abcdefghijklmnop' x"), "curl -H 'Authorization: Bearer [redacted]' x");
    assert.equal(text("fetch https://acct.blob.core.windows.net/c/f.zip?sv=2020&sig=AbC%2B failed"), "fetch https://acct.blob.core.windows.net/c/f.zip?[query removed] failed");
    assert.equal(text("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"), "token [redacted token]");
    assert.equal(text(`use ghp_${"a1B2".repeat(9)} here`), "use [redacted token] here");
    assert.equal(text("subscription 0f8fad5b-d9cb-469f-a165-70867728950e, owner jane.doe@contoso.com, host 10.1.2.3"), "subscription [id], owner [email], host [ip]");
    assert.equal(text("key Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1A+Q1Q= and a8F3kL9qZ2xW7vB1nM4tR6yU0pQ5sD3hJ"), "key [redacted] and [redacted]");
    assert.equal(text("C:\\Users\\jdoe\\src\\a.ts and /home/jdoe/src"), "C:\\Users\\[user]\\src\\a.ts and /home/[user]/src");
    // Commit hashes, file paths and test names are evidence, not secrets.
    const kept = "3f2a9c1d0e5b4a6c7d8e9f0a1b2c3d4e5f6a7b8c src/Plugins/ExtensionHandlerConfiguration2/Settings.cs GetExtensionHandlerStateReturnsCorrectValue2";
    assert.deepEqual(sanitize(kept, 1000), { text: kept, redactions: 0 });
    // A secret under any key that names one, in any notation; words that merely contain one, and folders named like a home, stay.
    assert.equal(text("set DB_PASSWORD=s3cr3t-value and MY_TOKEN=abc123 then"), "set DB_PASSWORD=[redacted] and MY_TOKEN=[redacted] then");
    assert.equal(text("$env:TEST_DB_PASSWORD='x1y2'; $env:PATH='C:\\bin'"), "$env:TEST_DB_PASSWORD=[redacted]; $env:PATH='C:\\bin'");
    assert.equal(text('{"password": "hunter2", "user": "bob", "client_secret":"zzz"}'), '{"password": [redacted], "user": "bob", "client_secret":[redacted]}');
    // JSON written inside a string: escaped quotes (a command, a string literal) and doubled ones (PowerShell).
    assert.equal(
      text('curl.exe -d "{\\"user\\":\\"admin\\",\\"password\\":\\"P@ssw0rd!\\"}" https://x'),
      'curl.exe -d "{\\"user\\":\\"admin\\",\\"password\\":[redacted]}" https://x',
    );
    assert.equal(text('$body = "{""client_secret"":""s3cr3t"", ""user"":""bob""}"'), '$body = "{""client_secret"":[redacted], ""user"":""bob""}"');
    assert.equal(text("curl -H 'Authorization: Basic dXNlcjpwYXNzd29yZA==' x"), "curl -H 'Authorization: Basic [redacted]' x");
    assert.equal(text("use sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234 now"), "use [redacted token] now");
    assert.equal(
      text("git clone https://user:pa55@github.com/o/r.git && tool --password hunter2 --token=abc --verbose"),
      "git clone https://[redacted]@github.com/o/r.git && tool --password [redacted] --token=[redacted] --verbose",
    );
    const plain = "author: jane; tokens=12; src/pages/home/x.ts; Controllers/Users/Get.cs; System.Runtime, Version=1.0.0.0; v1.2.3.4 127.0.0.1";
    assert.deepEqual(sanitize(plain, 1000), { text: plain, redactions: 0 });
    const started = Date.now();
    sanitize(`${"a.".repeat(100_000)}@ ${"x=".repeat(100_000)} ${"1.".repeat(100_000)}`, 2000);
    assert.ok(Date.now() - started < 1000, "long text takes linear time");
    assert.equal(sanitize("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----", 1000), null);
    assert.equal(sanitize("-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc", 1000), null);
    assert.equal(sanitize(`a\u0000b\n\n\n\nc ${"x".repeat(50)}`, 10)!.text, "ab\n\nc xxx…");
  });

  test("the hub computes the run's numbers from the task's record and timeline, and keeps short sanitized excerpts with their event numbers", () => {
    const at = "2026-01-01T10:00:00.000Z";
    const usage = { inputTokens: 1000, outputTokens: 500, premiumRequests: 3, modelCalls: 9 };
    const task = {
      id: "T-007",
      title: "Migrate the parser",
      kind: "coding",
      status: "completed",
      attempt: 2,
      description: "Migrate the parser. The test database uses password=hunter2.",
      startedAt: at,
      finishedAt: "2026-01-01T10:42:00.000Z",
      result: { approved: true, summary: "Migrated", openComments: 0 },
      usage,
      changeRequests: [{ id: "U1", text: "Also add tests", attempt: 2, rounds: 3, requestedAt: at, from: "completed", stage: "coding" }],
      stages: [
        {
          kind: "coding",
          status: "approved",
          nextCommentNumber: 2,
          rounds: [
            {
              n: 1,
              attempt: 1,
              startedAt: at,
              author: { summary: "First cut", responses: [], at, unitTests: { status: "passed", commands: ["npm test"], fixAttempts: 2 } },
              review: {
                verdict: "request_changes",
                summary: "Fix the null check",
                comments: [{ id: "C1", severity: "major", file: "src/a.ts", body: "Null check missing; the key AKIAABCDEFGHIJKLMNOP leaks", status: "addressed" }],
                at,
              },
            },
            { n: 2, attempt: 1, startedAt: at, author: { summary: "Fixed", responses: [], at }, review: { verdict: "approve", summary: "Good", comments: [], at } },
            { n: 3, attempt: 2, startedAt: at, review: { verdict: "request_changes", summary: "U1", comments: [{ id: "U1", severity: "major", body: "Also add tests", status: "open" }], by: "user", at } },
          ],
        },
      ],
      agents: [
        { role: "coder", model: "m", status: "done", turns: 4, rounds: [1, 2], recoveries: 1, usage, skills: ["coding-best-practices"], repoSkills: ["rust-migration"], loadedSkills: ["rust-migration"] },
        { role: "code-reviewer", model: "r", status: "done", turns: 2, rounds: [1, 2], usage },
      ],
      sessions: [],
      lastSeq: 13,
    } as unknown as Task;
    let seq = 0;
    const event = (type: TaskEvent["type"], role: TaskEvent["role"], text: string, data?: Record<string, unknown>): TaskEvent => ({
      seq: ++seq,
      ts: at,
      type,
      ...(role ? { role } : {}),
      text,
      ...(data ? { data } : {}),
    });
    const events = [
      event("tool.start", "coder", "view: src/a.ts", { toolCallId: "1", tool: "view" }),
      event("tool.done", "coder", "", { toolCallId: "1", tool: "view", success: true }),
      event("tool.start", "coder", "view: src/a.ts", { toolCallId: "2", tool: "view" }),
      event("tool.start", "coder", "view: src/a.ts", { toolCallId: "3", tool: "view" }),
      event("tool.start", "coder", "powershell: npm test", { toolCallId: "4", tool: "powershell" }),
      event("tool.done", "coder", "Command failed: token=abc123secret", { toolCallId: "4", success: false }),
      event("tool.start", "coder", "Loading skill: rust-migration", { toolCallId: "5", tool: "skill" }),
      event("tool.start", "coder", "edit: src/a.ts", { toolCallId: "6", tool: "edit" }),
      event("tool.start", "coder", "view: src/b.ts", { toolCallId: "7", tool: "view", subAgent: true }),
      event("warning", "coder", "Coder stopped making progress (no activity for 10 minutes); interrupted the turn and asked it to continue (recovery 1 of 3)."),
      event("error", "code-reviewer", "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----"),
      event("input.request", "coder", "Which database should I use? The one at 10.0.0.5?"),
      event("agent.message", "coder", "Done"),
    ];
    const { metrics, bundle, gaps } = collectEvidence(task, events);
    assert.deepEqual(
      { ...metrics, agents: undefined, redactions: undefined },
      {
        attempts: 2,
        minutes: 42,
        rounds: 2,
        changesRequested: 1,
        reviewComments: 1,
        testRuns: 0,
        unitTestFixes: 2,
        toolCalls: 6,
        failedToolCalls: 1,
        recoveries: 1,
        warnings: 1,
        errors: 1,
        tokens: 1500,
        premiumRequests: 3,
        changeRequests: 1,
        redactions: undefined,
        agents: undefined,
      },
    );
    assert.ok(metrics.redactions >= 4, `${metrics.redactions} redactions`);
    assert.deepEqual(metrics.agents.map((agent) => [agent.role, agent.toolCalls, agent.failedToolCalls, agent.recoveries]), [
      ["coder", 6, 1, 1],
      ["code-reviewer", 0, 0, 0],
    ]);
    const agents = bundle.agents as Array<Record<string, unknown>>;
    assert.deepEqual(
      [agents[0]!.repeatedViews, agents[0]!.toolCallsBeforeFirstEdit, agents[0]!.subAgentToolCalls, agents[0]!.requiredRepoSkills, agents[0]!.skillsLoaded],
      [[{ file: "src/a.ts", times: 3 }], 5, 1, ["rust-migration"], ["rust-migration"]],
    );
    assert.deepEqual(bundle.failedToolCalls, [{ seq: 6, agent: "coder", tool: "powershell", error: "Command failed: token=[redacted]" }]);
    assert.deepEqual((bundle.warningsAndErrors as unknown[]).length, 1, "the error that held a private key is withheld");
    assert.deepEqual(bundle.questionsToTheUser, [{ seq: 12, agent: "coder", question: "Which database should I use? The one at [ip]?" }]);
    assert.equal(bundle.request, "Migrate the parser. The test database uses password=[redacted].");
    const stage = (bundle.stages as Array<Record<string, any>>)[0]!;
    assert.deepEqual([stage.authorRounds, stage.verdicts, stage.userRequestRounds], [2, { approve: 1, requestChanges: 1 }, 1]);
    assert.equal(stage.comments[0].body, "Null check missing; the key [redacted key] leaks");
    assert.deepEqual(gaps, ["An error on the timeline (event #11): withheld (it held a private key)"]);
  });

  test("the retro agent's proposals are checked against the task, and ranked by severity", () => {
    const task = { lastSeq: 20 };
    const result = normalizeRetro(
      {
        summary: " The coder found its way slowly. ",
        candidates: [
          candidate(),
          candidate({
            severity: "Critical",
            category: "Coding Standards",
            target: "repo:Compute-IaaS-VMAgent",
            fix_type: "rule",
            artifact: ".github/skills/review-principles/SKILL.md",
            title: "State the null-check rule once",
            evidence: [{ agent: "Code reviewer", note: "C1 and C4 ask for the same check" }],
            net_lines: -3,
            dedupe: "vmagent-guidelines",
          }),
        ],
      },
      task,
    );
    assert.equal(result.summary, "The coder found its way slowly.");
    assert.deepEqual(
      result.candidates.map((item) => [item.id, item.severity, item.category, item.target, item.fixType, item.evidence, item.netLines ?? null, item.dedupe ?? null]),
      [
        ["R1", "high", "standards", "repo", "rule", [{ role: "code-reviewer", note: "C1 and C4 ask for the same check" }], -3, "vmagent-guidelines"],
        ["R2", "medium", "checks", "ci", "check", [{ role: "coder", seq: 1, note: "The unit tests failed only after the review" }], null, null],
      ],
    );
    assert.deepEqual(normalizeRetro({ summary: "Nothing to change", candidates: [] }, task).candidates, []);
    const fails = (input: unknown, error: RegExp) => assert.throws(() => normalizeRetro(input, task), error);
    fails({ candidates: [] }, /^Error: `summary` is required\.$/);
    fails({ summary: "s" }, /`candidates` must be an array/);
    fails({ summary: "s", candidates: [candidate({ evidence: [] })] }, /candidates\[0\]\.evidence is required/);
    fails({ summary: "s", candidates: [candidate({ evidence: [{ event_seq: 99, note: "n" }] })] }, /event_seq: 99 is not an event of this task \(its events are #1 to #20\)/);
    fails({ summary: "s", candidates: [candidate({ severity: "urgent" })] }, /candidates\[0\]\.severity: 'urgent' is not one of high, medium, low\./);
    fails({ summary: "s", candidates: [candidate(), candidate({ target: "elsewhere" })] }, /candidates\[1\]\.target: 'elsewhere' is not one of repo, ci, hub\./);
    fails({ summary: "s", candidates: [candidate({ net_lines: 1.5 })] }, /net_lines must be a whole number/);
    fails({ summary: "s", candidates: [candidate({ title: " " })] }, /candidates\[0\]\.title is required/);
    fails({ summary: "s", candidates: Array.from({ length: 13 }, () => candidate()) }, /at most 12 candidates/);
  });

  test("for coding standards, the evidence shows the code review's comments as the user curated them, the repository's other tasks, and which standards the agents loaded", () => {
    const at = "2026-01-01T10:00:00.000Z";
    const usage = { inputTokens: 10, outputTokens: 5, premiumRequests: 1, modelCalls: 1 };
    const standards: CodingStandards = {
      source: "reviewer-profile",
      via: [".github/agents/code-reviewer.agent.md"],
      locations: [
        { path: ".github/skills/review-principles/SKILL.md", kind: "skill", skill: "review-principles", exists: true },
        { path: "docs/conventions.md", kind: "file", exists: true },
        { path: "docs/rules", kind: "folder", exists: true },
        { path: "mined.md", kind: "file", exists: true, generated: true },
        { path: "docs/missing.md", kind: "file", exists: false },
      ],
      checks: { configs: [], pipelines: [] },
    };
    const task = {
      id: "T-009",
      title: "Review the async change",
      kind: "review",
      status: "completed",
      attempt: 1,
      description: "Review it",
      stages: [],
      review: {
        target: { kind: "branch" },
        rounds: [],
        comments: [],
        final: { changeSummary: "", assessment: "", verdict: "request_changes", comments: [], dropped: [{ commentId: "P2", reason: "Not a rule of this project" }] },
        curated: [
          { id: "R2", severity: "nit", body: "Trailing space", sources: ["P1"], decision: "drop" },
          { id: "R1", severity: "minor", file: "src/a.cs", body: "Name async methods with Async", sources: ["L1"], decision: "keep", original: { body: "Rename it", severity: "major" } },
          { id: "R3", severity: "major", file: "src/b.cs", body: "Dispose the stream", sources: ["P3"], decision: "keep", addedByUser: true, objection: "Not needed" },
        ],
      },
      agents: [
        { role: "lead-reviewer", model: "m", status: "done", turns: 2, rounds: [1], usage, loadedSkills: ["review-principles"] },
        { role: "peer-reviewer", model: "m", status: "done", turns: 2, rounds: [1], usage },
        { role: "planner", model: "m", status: "done", turns: 1, rounds: [], usage },
      ],
      sessions: [],
      lastSeq: 1,
    } as unknown as Task;
    const events: TaskEvent[] = [{ seq: 1, ts: at, type: "tool.start", role: "peer-reviewer", text: "view: docs/rules/naming.md", data: { toolCallId: "1", tool: "view" } }];
    const history = [
      {
        id: "T-004",
        title: "Add the cache",
        kind: "coding",
        status: "completed",
        finishedAt: at,
        changeRequests: [{ id: "U1", text: "Use the Async suffix everywhere", attempt: 2, rounds: 1, requestedAt: at }],
        stages: [
          {
            kind: "coding",
            rounds: [
              {
                n: 1,
                review: {
                  verdict: "request_changes",
                  comments: [
                    { id: "C1", severity: "major", file: "src/a.cs", body: "Name async methods with Async", status: "declined" },
                    { id: "C2", severity: "blocker", file: "tests/x.cs", body: "The test fails", status: "open", test: "X", category: "product-bug" },
                  ],
                },
              },
              { n: 2, review: { verdict: "request_changes", by: "user", comments: [{ id: "U1", severity: "major", body: "Use the Async suffix everywhere", status: "open" }] } },
            ],
          },
        ],
      },
      { id: "T-005", title: "Nothing to say", kind: "coding", status: "completed", stages: [] },
      { id: "T-006", title: "A broken record", kind: "coding", status: "completed", stages: 5 },
    ] as unknown as Task[];
    const evidence = collectEvidence(task, events, { standards, history: [task, ...history] });
    const agents = evidence.bundle.agents as Array<Record<string, unknown>>;
    assert.deepEqual(
      agents.map((agent) => [agent.role, agent.codingStandards ?? null]),
      [
        ["lead-reviewer", { loaded: ["review-principles"], notLoaded: ["docs/conventions.md", "docs/rules"] }],
        ["peer-reviewer", { loaded: ["docs/rules"], notLoaded: ["review-principles", "docs/conventions.md"] }],
        ["planner", null],
      ],
    );
    const codeReview = evidence.bundle.codeReview as Record<string, unknown>;
    assert.deepEqual(codeReview.comments, [
      { id: "R3", severity: "major", file: "src/b.cs", from: ["P3"], body: "Dispose the stream", userDecision: "keep", addedByUser: true, peerObjection: "Not needed" },
      { id: "R1", severity: "minor", file: "src/a.cs", from: ["L1"], body: "Name async methods with Async", userDecision: "keep", editedByUser: { severityWas: "major", reviewersText: "Rename it" } },
      { id: "R2", severity: "nit", from: ["P1"], body: "Trailing space", userDecision: "drop" },
    ]);
    assert.deepEqual(codeReview.droppedByLeadReasons, [{ comment: "P2", reason: "Not a rule of this project" }]);
    assert.deepEqual(evidence.bundle.repositoryHistory, {
      tasks: [
        {
          task: "T-004",
          title: "Add the cache",
          kind: "coding",
          status: "completed",
          finishedAt: at,
          reviewComments: 1,
          comments: [{ id: "C1", severity: "major", where: "coding round 1", file: "src/a.cs", outcome: "declined", body: "Name async methods with Async" }],
          changeRequests: [{ id: "U1", text: "Use the Async suffix everywhere" }],
        },
      ],
      filesCommentedInSeveralTasks: [{ file: "src/a.cs", tasks: ["T-009", "T-004"] }],
    });
    assert.deepEqual(evidence.history, ["T-004"], "the task itself and tasks with nothing to say are left out");
    assert.deepEqual(evidence.gaps, ["Task T-006 of the repository's history: its record could not be read."]);
    // Instruction files reach the agents without a read; one the repository keeps from an agent is not its business.
    const instructions: CodingStandards = {
      source: "instructions",
      locations: [
        { path: ".github/instructions/cs.instructions.md", kind: "file", exists: true },
        { path: ".github/instructions/review.instructions.md", kind: "file", exists: true },
        { path: ".github/instructions/style.instructions.md", kind: "file", exists: true },
        { path: ".claude/rules", kind: "folder", exists: true },
        { path: "docs/conventions.md", kind: "file", exists: true },
      ],
      checks: { configs: [], pipelines: [] },
    };
    const instructionScopes = [
      { path: ".github/instructions/review.instructions.md", excludeAgent: "coding-agent" as const },
      { path: ".github/instructions/style.instructions.md", excludeAgent: "code-review" as const },
    ];
    const coding = { ...task, agents: [{ role: "coder", model: "m", status: "done", turns: 1, rounds: [1], usage }, task.agents![0]] } as unknown as Task;
    assert.deepEqual(
      (collectEvidence(coding, [], { standards: instructions, instructionScopes }).bundle.agents as Array<Record<string, unknown>>).map((agent) => [agent.role, agent.codingStandards]),
      [
        ["coder", { loaded: [], inInstructions: [".github/instructions/cs.instructions.md", ".github/instructions/style.instructions.md", ".claude/rules"], notLoaded: ["docs/conventions.md"] }],
        ["lead-reviewer", { loaded: [], inInstructions: [".github/instructions/cs.instructions.md", ".github/instructions/review.instructions.md", ".claude/rules"], notLoaded: ["docs/conventions.md"] }],
      ],
    );
    // Without them, the bundle is as before.
    const plain = collectEvidence(task, events);
    assert.deepEqual([plain.history, plain.bundle.repositoryHistory, (plain.bundle.agents as Array<Record<string, unknown>>)[0]!.codingStandards], [[], undefined, undefined]);
  });

  test("proposals may cite the repository's other tasks, and a coding-standards rule must go where the code reviewer loads its standards", () => {
    const task = { id: "T-009", lastSeq: 20 };
    const standards: CodingStandards = {
      source: "reviewer-profile",
      via: [".github/agents/code-reviewer.agent.md"],
      locations: [
        { path: ".github/skills/review-principles/SKILL.md", kind: "skill", skill: "review-principles", exists: true },
        { path: "mined.md", kind: "file", exists: true, generated: true },
      ],
      checks: { configs: [], pipelines: [] },
    };
    const options = { history: ["T-004", "T-006"], standards };
    const rule = (artifact: string, extra: Partial<Candidate> = {}) => candidate({ category: "standards", target: "repo", fix_type: "rule", artifact, ...extra });
    const result = normalizeRetro(
      {
        summary: "s",
        candidates: [
          rule(".github/skills/review-principles/references/async.md", {
            evidence: [
              { agent: "lead-reviewer", task: "t-004", note: "C1 asked for the Async suffix too" },
              { task: "T-009", event_seq: 3, note: "R1 again" },
            ],
          }),
          rule(".\\.github\\agents\\code-reviewer.agent.md"),
          candidate({ category: "standards", target: "repo", fix_type: "pointer", artifact: "AGENTS.md" }),
          candidate({ category: "standards", target: "ci", fix_type: "check", artifact: ".editorconfig" }),
        ],
      },
      task,
      options,
    );
    assert.deepEqual(result.candidates[0]!.evidence, [
      { role: "lead-reviewer", task: "T-004", note: "C1 asked for the Async suffix too" },
      { seq: 3, note: "R1 again" },
    ]);
    assert.deepEqual(
      result.candidates.map((item) => item.artifact),
      [".github/skills/review-principles/references/async.md", ".\\.github\\agents\\code-reviewer.agent.md", "AGENTS.md", ".editorconfig"],
    );
    const fails = (input: unknown, error: RegExp) => assert.throws(() => normalizeRetro(input, task, options), error);
    fails(
      { summary: "s", candidates: [candidate(), rule("AGENTS.md")] },
      /^Error: candidates\[1\]\.artifact: AGENTS\.md is not where the code reviewer loads its coding standards, so a rule there would have no effect\. Put the rule in one of: \.github\/skills\/review-principles\/SKILL\.md, \.github\/agents\/code-reviewer\.agent\.md \(or a file in one of their folders or skills\)\. A mechanical rule is a check/,
    );
    fails({ summary: "s", candidates: [rule("mined.md")] }, /mined\.md is not where the code reviewer loads/);
    fails({ summary: "s", candidates: [rule("../review-principles/SKILL.md")] }, /is not where the code reviewer loads/);
    fails({ summary: "s", candidates: [candidate({ evidence: [{ task: "T-999", note: "n" }] })] }, /evidence\[0\]\.task: T-999 is not a task of the evidence \(other tasks: T-004, T-006\)/);
    fails({ summary: "s", candidates: [candidate({ evidence: [{ task: "T-004", event_seq: 2, note: "n" }] })] }, /evidence\[0\]\.event_seq: the evidence has no events of T-004/);
    // A retrospective with no standards or history to check against.
    assert.equal(normalizeRetro({ summary: "s", candidates: [rule("AGENTS.md")] }, task).candidates[0]!.artifact, "AGENTS.md");
    assert.throws(
      () => normalizeRetro({ summary: "s", candidates: [candidate({ evidence: [{ task: "T-004", note: "n" }] })] }, task),
      /T-004 is not a task of the evidence \(it shows no other tasks\)/,
    );
  });

  test("the retro agent reads only its copy of the repository and the hub folders it was given, and runs no commands and no web or MCP tools", () => {
    const cwd = path.resolve("/hub/data/worktrees/retro/T-001-abc");
    const prompts = path.resolve("/hub/src/agents");
    const confined = { readOnly: true, confined: true, workingDirectory: cwd, scratchRoots: [path.resolve("/hub/copilot-home/session-state/hub-t-001-retro-x")], readRoots: [prompts] };
    const shell = (fullCommandText: string, identifier: string) => ({ kind: "shell", fullCommandText, commands: [{ identifier, readOnly: true }] });
    const decide = (request: Record<string, unknown>) => evaluatePermission(request as never, confined).kind;
    assert.equal(decide({ kind: "url", url: "https://example.com" }), "reject");
    assert.equal(decide({ kind: "mcp", readOnly: true }), "reject");
    assert.equal(decide({ kind: "read", path: path.join(cwd, ".github", "agents", "a.md") }), "approve-once");
    assert.equal(decide({ kind: "read", path: path.join(prompts, "prompts.ts") }), "approve-once");
    assert.equal(decide({ kind: "read", path: path.resolve("/hub/data/tasks/T-001/events.jsonl") }), "reject");
    assert.equal(decide({ kind: "write", fileName: path.join(cwd, "a.md") }), "reject");
    // Even read-only commands: git reaches other branches (a Data sync branch holds the hub's raw task data), and a
    // command line can name a path in ways the hub cannot follow.
    for (const command of [shell("git log --all --oneline", "git"), shell("rg -n retro .github", "rg"), shell(`Get-Content ${path.join(prompts, "tools.ts")}`, "Get-Content")]) {
      const decision = evaluatePermission(command as never, confined);
      assert.equal(decision.kind, "reject", command.fullCommandText);
      assert.match(String((decision as { feedback?: string }).feedback), /no commands/i);
    }
    // Task agents keep their rules.
    const reviewer = { readOnly: true, workingDirectory: cwd };
    assert.equal(evaluatePermission(shell("Get-Content ..\\..\\..\\tasks\\T-001\\events.jsonl", "Get-Content") as never, reviewer).kind, "approve-once");
    assert.equal(evaluatePermission({ kind: "url" } as never, reviewer).kind, "approve-once");
  });
});

describe("retrospective downloads", () => {
  const proposal = (id: string, target: RetroTarget, extra: Partial<RetroCandidate> = {}): RetroCandidate => ({
    id,
    severity: "medium",
    category: "standards",
    target,
    fixType: "rule",
    artifact: target === "hub" ? "skills/code-review/SKILL.md" : ".github/skills/naming/SKILL.md",
    title: `Proposal ${id}`,
    proposal: `Change it for ${id}.`,
    evidence: [{ role: "code-reviewer", note: `C1 for ${id}` }],
    expectedEffect: "A round less",
    ...extra,
  });
  const retroOf = (candidates: RetroCandidate[], extra: Partial<TaskRetro> = {}): TaskRetro => ({
    status: "done",
    model: "fake-retro",
    startedAt: "2026-12-10T10:00:00.000Z",
    finishedAt: "2026-12-10T10:05:00.000Z",
    sha: "a".repeat(40),
    summary: "The reviewer asked for the same rule twice.\nIt is in no file it loads.",
    gaps: [],
    candidates,
    toolCalls: 0,
    usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 },
    ...extra,
  });
  const fails = (work: () => unknown, status: number, message: RegExp) =>
    assert.throws(work, (error: unknown) => error instanceof HttpError && error.status === status && message.test(error.message));
  const ids = (list: readonly RetroCandidate[]) => list.map((candidate) => candidate.id);

  test("a download holds one level's proposals: by default those not deferred or rejected, or the ones named", () => {
    const retro = retroOf([
      proposal("R1", "repo", { decision: "accepted" }),
      proposal("R2", "hub"),
      proposal("R3", "ci", { decision: "deferred" }),
      proposal("R4", "repo", { decision: "rejected" }),
      proposal("R5", "ci"),
    ]);
    assert.deepEqual(ids(pickProposals(retro, "repo", undefined)), ["R1", "R5"], "the repository's agent setup and its CI");
    assert.deepEqual(ids(pickProposals(retro, "repo", " ")), ["R1", "R5"]);
    assert.deepEqual(ids(pickProposals(retro, "repo", " r4, R3 ,r4")), ["R3", "R4"], "named ones, in the retrospective's order, once each");
    assert.deepEqual(ids(pickProposals(retro, "hub", ["R2"])), ["R2"]);
    fails(() => pickProposals(retro, "hub", "R1"), 400, /^R1 is a proposal for the repository or its CI, not for Agent Hub$/);
    fails(() => pickProposals(retro, "repo", "R1,R2"), 400, /^R2 is a proposal for Agent Hub, not for the repository or its CI$/);
    fails(() => pickProposals(retro, "repo", "R9"), 404, /^The retrospective has no proposal R9$/);
    fails(() => pickProposals(retro, "repo", 5), 400, /'proposals' must name proposals/);
    fails(() => pickProposals(retroOf([proposal("R1", "ci", { decision: "rejected" })]), "repo", undefined), 409, /Every proposal for the repository or its CI was deferred or rejected: name the ones to download/);
    fails(() => pickProposals(retroOf([proposal("R1", "repo")]), "hub", undefined), 409, /The retrospective has no proposals for Agent Hub/);
  });

  test("the folder holds the agent's instructions with the proposals in full, a README, the proposals as JSON and a .gitignore", () => {
    const retro = retroOf(
      [
        proposal("R1", "repo", {
          severity: "high",
          decision: "accepted",
          netLines: -3,
          todoId: "TD-3",
          dedupe: "vmagent-guidelines",
          proposal: "# Rules\n\nAdd it:\n\n```md\n# kept as written\n```",
          evidence: [{ role: "code-reviewer", task: "T-004", note: "C1 asked\nfor it" }, { seq: 7, note: "The coder never read it" }],
        }),
        proposal("R2", "hub", { category: "tool-economy", fixType: "script" }),
        proposal("R3", "ci", { decision: "deferred" }),
        proposal("R4", "ci", { category: "checks", fixType: "check", artifact: "docs/`odd`.yml", title: "Run the\nlinter", todoId: "TD-9" }),
      ],
      {
        standards: {
          source: "reviewer-profile",
          via: [".github/agents/code-reviewer.agent.md"],
          locations: [
            { path: ".github/skills/naming/SKILL.md", kind: "skill", skill: "naming", exists: true, description: "Naming rules" },
            { path: "mined.md", kind: "file", exists: true, generated: true },
          ],
          reviewerInstructions: [".github/instructions/review.instructions.md"],
          checks: { configs: [], pipelines: [] },
        },
      },
    );
    const task = { id: "T-012", title: "Add\nthe cache", repoName: "sample" };
    const bundle = retroBundle(task, retro, "repo", pickProposals(retro, "repo", undefined), (todoId) => todoId === "TD-3");
    const folder = "T-012-retro-repository";
    assert.deepEqual(
      [bundle.fileName, bundle.folder, bundle.files.map((file) => file.path)],
      [`${folder}.zip`, folder, [`${folder}/README.md`, `${folder}/APPLY.md`, `${folder}/proposals.json`, `${folder}/.gitignore`]],
    );
    const [readme, apply, json, gitignore] = bundle.files.map((file) => file.content) as [string, string, string, string];

    assert.match(apply, /^# Apply the retrospective's proposals to sample\n\nAgent Hub's retrospective of task T-012 \("Add the cache"\) looked back/);
    assert.match(apply, /The 2 proposals below change \*\*the agent setup and the CI of the repository sample\*\*; the user picked them for you to apply\./);
    assert.match(apply, /The retrospective read the repository at commit `a{40}`\./);
    assert.match(apply, /`git log --oneline a{10}\.\.HEAD -- <file>`/);
    assert.match(apply, /\*\*Coding standards go where the code reviewer loads them\*\* \(see below\)/);
    assert.match(
      apply,
      /## Where this repository keeps its coding standards\n\nFound by Agent Hub: named in the code reviewer's agent profile `\.github\/agents\/code-reviewer\.agent\.md`\.\n\n- `\.github\/skills\/naming\/SKILL\.md` \(skill `naming`\) - Naming rules\n- `mined\.md` - generated: check it for duplicates; change what generates it, not the file\n- The code reviewer also loads these instruction files: `\.github\/instructions\/review\.instructions\.md`\n/,
    );
    // The proposal's own headings sit under its section; a code block stays as written.
    assert.ok(
      apply.includes(
        [
          "### R1 · Proposal R1",
          "",
          "- **Change:** `.github/skills/naming/SKILL.md` (the repository's agent setup)",
          "- **Kind:** coding standards · rule · high severity",
          "- **Net change:** -3 lines of steering text",
          "- **Related:** vmagent-guidelines",
          "- **The user's decision:** accepted",
          "- **Also on Agent Hub's to-do list** as TD-3: make the change once.",
          "",
          "#### Rules",
          "",
          "Add it:",
          "",
          "```md",
          "# kept as written",
          "```",
          "",
          "**Expected effect:** A round less",
          "",
          "**Evidence** (from the task's record):",
          "",
          "- Code reviewer (task T-004): C1 asked for it",
          "- Task (event #7): The coder never read it",
        ].join("\n"),
      ),
      apply,
    );
    assert.match(
      apply,
      /### R4 · Run the linter\n\n- \*\*Change:\*\* ``docs\/`odd`\.yml`` \(the repository's CI\)\n- \*\*Kind:\*\* automated checks · check · medium severity\n- \*\*The user's decision:\*\* undecided\n\nChange it for R4\./,
      "a to-do no longer on the list is not mentioned",
    );
    assert.doesNotMatch(apply, /### R2|### R3/, "neither Agent Hub's proposals nor the deferred one");

    assert.match(readme, /^# T-012 retrospective: proposals for sample \(its agent setup and CI\)\n/);
    assert.match(readme, /This folder holds the 2 proposals you picked for the repository's agent setup and its CI:\n\n- R1 \(high\) Proposal R1 - `\.github\/skills\/naming\/SKILL\.md` - accepted\n- R4 \(medium\) Run the linter - ``docs\/`odd`\.yml`` - undecided\n\nLeft out: R3 \(deferred\)\.\n/);
    assert.match(readme, /> The reviewer asked for the same rule twice\.\n> It is in no file it loads\./);
    assert.match(readme, /It holds one folder, `T-012-retro-repository`, whose `\.gitignore` keeps it out of commits\. Then ask the agent:\n\n {2}> Apply the proposals in `T-012-retro-repository\/APPLY\.md`\./);
    assert.match(readme, /create a task on sample and paste the contents of `APPLY\.md` as its request/);
    assert.equal(gitignore, "# Keeps this folder out of git: delete it once the proposals are applied.\n*\n");

    const data = JSON.parse(json) as Record<string, any>;
    assert.deepEqual(
      [data.format, data.level, data.task, data.retrospective.commit, data.codingStandards.source, data.leftOut],
      ["agent-hub-retro-proposals/1", "repo", { id: "T-012", title: "Add\nthe cache", repository: "sample" }, "a".repeat(40), "reviewer-profile", [{ id: "R3", title: "Proposal R3", decision: "deferred" }]],
    );
    assert.deepEqual(data.proposals[0], {
      id: "R1",
      severity: "high",
      category: "standards",
      target: "repo",
      fixType: "rule",
      artifact: ".github/skills/naming/SKILL.md",
      title: "Proposal R1",
      proposal: "# Rules\n\nAdd it:\n\n```md\n# kept as written\n```",
      expectedEffect: "A round less",
      netLines: -3,
      related: "vmagent-guidelines",
      evidence: [
        { agent: "code-reviewer", task: "T-004", note: "C1 asked\nfor it" },
        { event: 7, note: "The coder never read it" },
      ],
      decision: "accepted",
      todo: "TD-3",
    });

    // Agent Hub's own: paths relative to its folder, validated with its tests; no coding standards of the repository.
    const hub = retroBundle({ ...task, id: "../../T-012" }, retro, "hub", pickProposals(retro, "hub", undefined));
    assert.deepEqual([hub.fileName, hub.files[1]!.path], ["T-012-retro-agent-hub.zip", "T-012-retro-agent-hub/APPLY.md"], "the task's id never leaves the folder");
    const hubApply = hub.files[1]!.content;
    assert.match(hubApply, /^# Apply the retrospective's proposals to Agent Hub\n/);
    assert.match(hubApply, /\("Add the cache", on the repository sample\)[^\n]*The proposal below changes \*\*Agent Hub itself\*\* \(its skills, the prompts it gives each role, its tools and workflow\); the user picked it for you to apply\./);
    assert.match(hubApply, /Paths are relative to the Agent Hub folder: the one holding its `package\.json` \(`copilot-agent-hub`\), `agent-hub\/` in its repository\./);
    assert.match(hubApply, /4\. Validate in the Agent Hub folder: `npm run typecheck`, the tests that cover the change \(`node --test test\/<file>\.test\.ts`\), then `npm test`\./);
    assert.match(hubApply, /### R2 · Proposal R2\n\n- \*\*Change:\*\* `skills\/code-review\/SKILL\.md` \(Agent Hub\)\n- \*\*Kind:\*\* tool economy · script · medium severity\n/);
    assert.doesNotMatch(hubApply, /coding standards|git log/);
    assert.match(hub.files[0]!.content, /create a task on the repository that holds Agent Hub \(register it on the Repositories page first\)/);
    // A record another hub's Data sync sent may hold names that are no labels of ours.
    const odd = retroOf([proposal("R1", "hub", { category: "constructor" as RetroCategory, evidence: [{ role: "toString" as AgentRole, note: "odd" }] })]);
    const oddApply = retroBundle(task, odd, "hub", pickProposals(odd, "hub", undefined)).files[1]!.content;
    assert.match(oddApply, /- \*\*Kind:\*\* constructor · rule · medium severity\n[\s\S]*\n- Task: odd\n/);
  });
});

describe("retrospectives of tasks", () => {
  test("looks back on a finished task: a confined agent reads sanitized evidence, and its ranked proposals wait for the user's triage", async () => {
    let seen: {
      spec: AgentSpec;
      prompt: string;
      readme: string;
      gitFile: boolean;
      gitExit: number | null;
      sessionId?: string;
      summary?: TaskSummary["retro"];
    } | null = null;
    // The repository's earlier task, whose review comment the retrospective sees.
    let earlier = "";
    const retroStep: Step = async (spec, prompt) => {
      // Any event of its session is a sign of life, which the Agents page shows.
      spec.observer.onHeartbeat();
      const running = h.store.getTask(spec.taskId)!;
      seen = {
        spec,
        prompt,
        readme: fs.readFileSync(path.join(spec.workingDirectory, "README.md"), "utf8"),
        gitFile: fs.statSync(path.join(spec.workingDirectory, ".git")).isFile(),
        gitExit: spawnSync("git", ["rev-parse", "HEAD"], { cwd: spec.workingDirectory, windowsHide: true }).status,
        sessionId: running.retro?.sessionId,
        summary: summarizeTask(running).retro,
      };
      if (spec.submit.kind !== "retro") throw new Error("the retro agent submits a retrospective");
      const submit = spec.submit;
      await assert.rejects(async () => submit.onSubmit({ summary: "s", candidates: [candidate({ evidence: [{ note: "n", event_seq: 9999 }] })] }), /9999 is not an event of this task/);
      // A coding-standards rule goes where the code reviewer loads its standards.
      await assert.rejects(
        async () => submit.onSubmit({ summary: "s", candidates: [candidate({ target: "repo", category: "standards", fix_type: "rule", artifact: "AGENTS.md" })] }),
        /AGENTS\.md is not where the code reviewer loads its coding standards, so a rule there would have no effect\. Put the rule in one of: CODING_STANDARDS\.md, \.github\/instructions\/review\.instructions\.md \(or a file/,
      );
      await submit.onSubmit({
        summary: "One review round was spent on a missing null check.\nThe rest went well.",
        candidates: [
          candidate({ severity: "low", target: "hub", category: "tool-economy", fix_type: "script", artifact: "skills/coding-best-practices/SKILL.md", title: "Point coders at the test script" }),
          candidate({
            severity: "high",
            target: "repo",
            category: "standards",
            fix_type: "rule",
            artifact: "CODING_STANDARDS.md",
            title: "Say where null checks go",
            net_lines: 2,
            evidence: [{ agent: "code-reviewer", task: earlier, note: "C1 asked for an upper-case constant" }],
          }),
        ],
      });
    };
    const h = createHarness(
      {
        coder: [steps(writeFile("a.js", "export const a = 1;\n"), submitWork("Add a.js")), steps(writeFile("b.js", "export const B = 1;\n"), submitWork("Add b.js"))],
        resolver: [steps(writeFile("a.js", "export const A = 1;\n"), submitWork("Renamed it", [{ comment_id: "C1", status: "addressed", note: "Done" }]))],
        "code-reviewer": [submitReview("request_changes", [{ severity: "major", file: "a.js", body: "Name the constant in upper case" }]), submitReview("approve"), submitReview("approve")],
        retro: [retroStep],
      },
      {
        files: {
          ".github/skills/api-style/SKILL.md": "---\nname: api-style\ndescription: How the APIs look\n---\n# API style\n",
          "CODING_STANDARDS.md": "# Coding standards\n\n- Name constants in upper case.\n",
          // For code review only: the hub gives it to the reviewers and keeps it from the coders.
          ".github/instructions/review.instructions.md": "---\napplyTo: '**'\nexcludeAgent: coding-agent\n---\nFlag mutable exports.\n",
        },
      },
    );
    try {
      const first = await h.runner.submit({ description: "Add a.js", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      earlier = first.id;
      assert.equal(h.store.getTask(first.id)!.status, "completed");
      assert.equal(h.store.getTask(first.id)!.context?.standards?.source, "default", "the repository's CODING_STANDARDS.md (before its instruction files)");
      // Where the standards are, set for the repository: tasks and retrospectives from now on go by it.
      h.store.updateRepo("sample", { standards: ["CODING_STANDARDS.md"] });
      const created = await h.runner.submit({ description: "Add a.js. The staging password=hunter2 must not leak.", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.context?.standards?.source, "hub-config");
      const timeline = await h.store.readEvents(task.id);
      assert.match(timeline.find((event) => (event.data as { context?: boolean } | undefined)?.context)?.text ?? "", /coding standards: 1 location\(s\) set in the hub/);
      assert.match(h.driver.prompts.coder![1]!, /- Coding standards \(where this repository keeps its coding rules; read the ones that apply to your change and follow them\): `CODING_STANDARDS\.md`\n/);
      assert.match(h.driver.prompts["code-reviewer"]![2]!, /- Coding standards \(where this repository keeps the rules code review applies; read the ones that apply to the change and review against them\): `CODING_STANDARDS\.md`\n/);
      fs.writeFileSync(path.join(h.repoPath, "staged.txt"), "x\n");
      git(h.repoPath, "add", "staged.txt");
      // A record loaded by Data sync could name folders outside the repository: the retro agent goes by the copy's.
      task.context!.skillRoots = ["../../.."];
      const logged = h.store.recentComm({ taskId: task.id, limit: 1000 }).length;
      h.runner.startRetro(task.id, { model: "fake-retro" });
      assert.equal(task.retro?.status, "running");
      assert.throws(() => h.runner.startRetro(task.id), /A retrospective of this task is already running/);
      assert.ok(h.runner.isBusy(task.id), "a task being looked back on is busy (Data sync leaves it alone)");
      await assert.rejects(h.runner.remove(task.id), /Stop the task's retrospective before deleting it/);
      await h.runner.idle();

      const retro = task.retro!;
      assert.equal(retro.status, "done", String(retro.error));
      assert.equal(retro.summary, "One review round was spent on a missing null check.\nThe rest went well.");
      assert.deepEqual(
        retro.candidates.map((item) => [item.id, item.severity, item.target, item.title]),
        [
          ["R1", "high", "repo", "Say where null checks go"],
          ["R2", "low", "hub", "Point coders at the test script"],
        ],
      );
      assert.deepEqual([retro.metrics?.rounds, retro.metrics?.changesRequested, retro.model, retro.sha], [1, 0, "fake-retro", task.baseSha]);
      assert.ok(retro.finishedAt && !retro.activity && !retro.heartbeatAt);

      const { spec, prompt, readme, gitFile, gitExit, sessionId, summary } = seen!;
      assert.deepEqual([spec.role, spec.model, spec.readOnly, spec.confined, spec.readRoots], ["retro", "fake-retro", true, true, HUB_READ_ROOTS]);
      assert.ok(spec.workingDirectory.startsWith(path.join(h.worktreesDir, "retro")), spec.workingDirectory);
      assert.deepEqual(spec.skillDirectories, [path.join(spec.workingDirectory, ".github", "skills")]);
      assert.match(prompt, /The repository needs nothing for a retrospective - no retro skill or map of its own/);
      assert.equal(readme.replace(/\r\n/g, "\n"), "# Sample\n", "a copy of the task's base commit");
      assert.ok(gitFile && gitExit !== 0, "with no git repository: git fails there instead of finding the hub's or the task's");
      assert.equal(sessionId, `fake-retro-${h.driver.started.indexOf(spec) + 1}`, "its session is on record while it runs");
      assert.equal(fs.existsSync(spec.workingDirectory), false, "the copy is removed afterwards");
      assert.ok(h.deletedSessions.includes(sessionId!) && retro.sessionId === undefined, "and so is its session");
      assert.equal(git(h.repoPath, "diff", "--cached", "--name-only"), "staged.txt", "the repository's index is untouched");
      assert.match(spec.systemPrompt, /You are the RETROSPECTIVE agent/);
      assert.match(spec.systemPrompt, /<retro_skill>\n# Agent retrospective\n/);
      assert.doesNotMatch(spec.systemPrompt, /disable-model-invocation/, "the skill comes without its frontmatter");
      assert.match(prompt, /password=\[redacted\]/);
      assert.doesNotMatch(prompt, /hunter2/);
      assert.match(prompt, /## The repository's agent setup \(at the task's base commit\)/);

      // Coding standards: where the code reviewer loads them, which of them the agents loaded, and the repository's other tasks.
      assert.deepEqual(
        [retro.standards?.source, retro.standards?.locations.map((location) => [location.path, location.exists, location.lines]), retro.standards?.reviewerInstructions, retro.history],
        ["hub-config", [["CODING_STANDARDS.md", true, 3]], [".github/instructions/review.instructions.md"], [earlier]],
      );
      assert.match(
        prompt,
        /## Where this repository keeps its coding standards\n\nWhere the hub found them: set for this repository in Agent Hub \(Repositories page\)\.\n\n- `CODING_STANDARDS\.md` \(3 lines\) - Coding standards\n- The code reviewer also loads these instruction files: `\.github\/instructions\/review\.instructions\.md`\n/,
      );
      const [bundleJson, setupJson] = prompt.split("```json\n").slice(1).map((block) => block.split("\n```")[0]!);
      const bundle = JSON.parse(bundleJson!) as Record<string, any>;
      assert.deepEqual(JSON.parse(setupJson!).checks, { configs: [], pipelines: [] }, "the checks the repository has: none");
      assert.deepEqual(
        bundle.agents.map((agent: Record<string, unknown>) => [agent.role, agent.codingStandards]),
        [
          ["coder", { loaded: [], notLoaded: ["CODING_STANDARDS.md"] }],
          ["code-reviewer", { loaded: [], inInstructions: [".github/instructions/review.instructions.md"], notLoaded: ["CODING_STANDARDS.md"] }],
        ],
      );
      assert.deepEqual(
        bundle.repositoryHistory.tasks.map((entry: Record<string, unknown>) => [entry.task, entry.comments]),
        [[earlier, [{ id: "C1", severity: "major", where: "coding round 1", file: "a.js", outcome: "addressed", body: "Name the constant in upper case" }]]],
      );
      assert.deepEqual(retro.candidates[0]!.evidence, [{ role: "code-reviewer", task: earlier, note: "C1 asked for an upper-case constant" }]);
      assert.match(
        h.runner.retroTodo(task.id, "R1").description,
        new RegExp(
          `\\n- Coding standards: set for this repository in Agent Hub \\(Repositories page\\)\\. A rule the code reviewer does not load has no effect\\.\\n- Evidence from task ${task.id}:\\n  - Code reviewer \\(task ${earlier}\\): C1 asked for an upper-case constant\\n`,
        ),
      );

      // The Agents page sees the retrospective agent at work, and the manager's messages with it.
      assert.deepEqual(
        { ...summary, startedAt: undefined, heartbeatAt: Boolean(summary?.heartbeatAt) },
        { status: "running", model: "fake-retro", activity: "Reading the evidence", startedAt: undefined, heartbeatAt: true, toolCalls: 0, proposals: 0, undecided: 0, items: [] },
      );
      // The Retrospectives page lists it from the task's summary: its summary's first line and its proposals, briefly.
      assert.deepEqual(
        { ...summarizeTask(task).retro, startedAt: undefined, finishedAt: undefined },
        {
          status: "done",
          model: "fake-retro",
          startedAt: undefined,
          finishedAt: undefined,
          toolCalls: 0,
          proposals: 2,
          undecided: 2,
          summary: "One review round was spent on a missing null check.",
          items: [
            { id: "R1", severity: "high", category: "standards", target: "repo", title: "Say where null checks go" },
            { id: "R2", severity: "low", category: "tool-economy", target: "hub", title: "Point coders at the test script" },
          ],
        },
      );
      const messages = h.store.recentComm({ taskId: task.id, limit: 1000 }).slice(logged);
      assert.deepEqual(
        messages.map((entry) => [entry.from, entry.to, entry.kind]),
        [
          ["user", "manager", "lifecycle"],
          ["manager", "retro", "spawn"],
          ["manager", "retro", "assign"],
          ["retro", "manager", "submit"],
          ["manager", "retro", "release"],
          ["manager", "user", "lifecycle"],
        ],
      );
      assert.match(messages[0]!.text, /^Retrospective requested on fake-retro/);
      assert.match(messages[1]!.text, /^Started a retrospective session on fake-retro \(read-only, no commands\): a copy of sample at [0-9a-f]{10} and the hub's sanitized evidence of \d+ timeline events \(\d+ redacted\)$/);
      assert.equal(messages[3]!.text, "Submitted 2 proposals (1 high, 1 low): One review round was spent on a missing null check.");
      assert.equal(messages[4]!.text, "Closed the session (done)");
      assert.equal(messages[5]!.text, "Retrospective ready: 2 proposals (1 high, 1 low) to triage - repository 1, Agent Hub 1");
      assert.ok(
        messages.every((entry) => entry.stage === undefined && entry.round === undefined),
        "they are about the task as a whole, not the stage it ended in",
      );

      // The user triages the proposals.
      assert.equal(h.runner.decideRetro(task.id, "R1", "accepted").retro!.candidates[0]!.decision, "accepted");
      assert.deepEqual(
        [summarizeTask(task).retro?.undecided, summarizeTask(task).retro?.items.map((item) => item.decision ?? null)],
        [1, ["accepted", null]],
        "the summary follows the triage",
      );
      assert.equal(h.runner.decideRetro(task.id, "R1", null).retro!.candidates[0]!.decision, undefined);
      assert.throws(() => h.runner.decideRetro(task.id, "R1", "maybe"), /'decision' must be one of: accepted, rejected, deferred/);
      assert.throws(() => h.runner.decideRetro(task.id, "R9", "accepted"), /The retrospective has no proposal R9/);
      const markdown = h.runner.retroAsMarkdown(task.id).markdown;
      assert.match(markdown, /^# Retrospective of T-\d+: /);
      assert.match(markdown, /## Repository\n\n### R1: Say where null checks go\n\nhigh · standards · rule · `CODING_STANDARDS\.md` · net \+2 lines/);
      assert.match(markdown, /## Agent Hub\n\n### R2: Point coders at the test script/);
      const material = await buildTaskMaterial(h.store, task);
      assert.match(material.files.find((file) => file.path === "retro.md")?.content ?? "", /### R1: Say where null checks go/, "chats about the task see it");
    } finally {
      h.cleanup();
    }
  });

  test("a retrospective waits for the task to finish, can be stopped, fails without a submission, and one a hub stop cut short can run again", async () => {
    const h = createHarness({
      coder: [hang],
      retro: [
        hang,
        () => {},
        () => {},
        () => {
          // The runtime goes away while it runs.
          h.setReady(false);
        },
        () => {},
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Add b.js", kind: "coding", repoId: "sample" });
      const task = h.store.getTask(created.id)!;
      await waitFor(() => Boolean(task.agents?.some((agent) => agent.status === "working")));
      assert.throws(() => h.runner.startRetro(task.id), /The task is still in progress: look back on it once it has finished/);
      h.runner.cancel(task.id);
      await h.runner.idle();
      assert.equal(task.status, "cancelled");

      h.setReady(false);
      assert.throws(() => h.runner.startRetro(task.id), /Sign in to GitHub Copilot first/);
      h.setReady(true);
      assert.throws(() => h.runner.startRetro(task.id, { model: 5 }), /'model' must be a string/);

      // Stopped by the user.
      const logSince = (at: number) =>
        h.store
          .recentComm({ taskId: task.id, limit: 1000 })
          .slice(at)
          .map((entry) => `${entry.from}>${entry.to} ${entry.kind}: ${entry.kind === "spawn" ? "…" : entry.text}`);
      let mark = logSince(0).length;
      h.runner.startRetro(task.id);
      await waitFor(() => (h.driver.prompts.retro?.length ?? 0) === 1);
      h.runner.cancelRetro(task.id);
      await h.runner.idle();
      assert.deepEqual([task.retro?.status, task.retro?.error], ["cancelled", undefined]);
      assert.throws(() => h.runner.retroZip(task.id, { level: "repo" }), /The task has no finished retrospective/);
      assert.equal(task.retro?.model, "fake-author", "the manager's model by default (the author model when none is set)");
      assert.throws(() => h.runner.cancelRetro(task.id), /No retrospective of this task is running/);
      assert.equal(fs.readdirSync(path.join(h.worktreesDir, "retro")).length, 0, "its checkout is gone");
      assert.deepEqual(logSince(mark), [
        "user>manager lifecycle: Retrospective requested on fake-author: look back on the run and propose changes to the agents' environment",
        "manager>retro spawn: …",
        "manager>retro assign: Look back on the run and propose changes to the agents' environment: the repository's agent setup, its CI and Agent Hub",
        "user>manager lifecycle: Stop requested; stopping the retrospective agent",
        "manager>retro release: Closed the session (stopped)",
        "manager>user lifecycle: Retrospective stopped before it finished",
      ]);

      // No submission, even after a reminder.
      mark = logSince(0).length;
      h.runner.startRetro(task.id);
      await h.runner.idle();
      assert.deepEqual([task.retro?.status, task.retro?.error], ["failed", "The retrospective agent finished without submitting its findings"]);
      assert.match(h.driver.prompts.retro![2]!, /Your turn ended without calling `submit_retro`/);
      assert.deepEqual(logSince(mark).slice(-3), [
        "manager>retro nudge: Your turn ended without submit_retro - submit your findings",
        "manager>retro release: Closed the session (failed)",
        "manager>user lifecycle: Retrospective failed: The retrospective agent finished without submitting its findings",
      ]);

      // One that ends while the runtime is not running keeps its session on record until the runtime can delete it.
      h.runner.startRetro(task.id);
      await h.runner.idle();
      const kept = task.retro?.sessionId;
      assert.ok(kept && !h.deletedSessions.includes(kept), String(kept));
      h.setReady(true);
      h.runner.pump();
      assert.ok(h.deletedSessions.includes(kept));
      await waitFor(() => task.retro?.sessionId === undefined);

      // A hub stop in the middle of one: its copy goes at the next start, and its session once the runtime is up -
      // even after another restart before that.
      task.retro!.status = "running";
      task.retro!.sessionId = "orphan-session";
      const leftover = path.join(h.worktreesDir, "retro", `${task.id}-leftover`);
      fs.mkdirSync(leftover, { recursive: true });
      fs.writeFileSync(path.join(leftover, "README.md"), "# Sample\n");
      h.setReady(false);
      mark = logSince(0).length;
      h.newRunner().init();
      assert.deepEqual([task.retro?.status, task.retro?.error], ["failed", "The hub stopped while the retrospective ran. Run it again."]);
      assert.deepEqual(logSince(mark), ["manager>user lifecycle: Retrospective failed: The hub stopped while the retrospective ran. Run it again."]);
      assert.equal(fs.existsSync(leftover), false);
      const restarted = h.newRunner();
      restarted.init();
      restarted.pump();
      assert.ok(!h.deletedSessions.includes("orphan-session"), "deleting a session needs the runtime");
      h.setReady(true);
      restarted.pump();
      assert.ok(h.deletedSessions.includes("orphan-session"));
      await waitFor(() => task.retro?.sessionId === undefined);

      // One marked as running that no run here works on is stopped by Stop; its session goes once the runtime is up.
      task.retro!.status = "running";
      task.retro!.sessionId = "stale-session";
      h.setReady(false);
      h.runner.cancelRetro(task.id);
      assert.deepEqual([task.retro?.status, task.retro?.sessionId], ["cancelled", "stale-session"]);
      h.setReady(true);
      h.runner.pump();
      assert.ok(h.deletedSessions.includes("stale-session"));

      // A task that never ran has nothing to look back on.
      h.setReady(false);
      const queued = await h.runner.submit({ description: "Later", kind: "coding", repoId: "sample" });
      h.runner.cancel(queued.id);
      h.setReady(true);
      assert.throws(() => h.runner.startRetro(queued.id), /The task never ran, so there is nothing to look back on/);
    } finally {
      h.cleanup();
    }
  });

  test("over HTTP: start a retrospective, triage its proposals, make to-dos of them and copy it as Markdown", async () => {
    const h = createHarness({
      coder: [steps(writeFile("c.js", "export const c = 1;\n"), submitWork("Add c.js"))],
      "code-reviewer": [submitReview("approve")],
      retro: [
        async (spec) => {
          if (spec.submit.kind !== "retro") throw new Error("the retro agent submits a retrospective");
          await spec.submit.onSubmit({
            summary: "Smooth run.",
            candidates: [candidate({ severity: "high", target: "repo", title: "Index the parser" }), candidate({ severity: "low", target: "hub", title: "Shorter coder prompt" })],
          });
        },
      ],
    });
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const build = { version: "0.1.0", commit: "abc1234", ui: "ui-1" };
    const todos = new TodoService(h.store, h.bus, h.runner);
    const server = createHttpServer({
      host: "127.0.0.1",
      port,
      publicDir: path.join(import.meta.dirname, "..", "public"),
      router: createApiRouter({
        store: h.store,
        bus: h.bus,
        runner: h.runner,
        copilot: { getState: () => ({ authenticated: true }) } as unknown as CopilotService,
        repos: {} as RepoService,
        todos,
        sync: new DataSync({ store: h.store, bus: h.bus, runner: h.runner, todos, build }),
        chats: {} as ChatService,
        build,
      }),
      uiBuild: build.ui,
    });
    const call = async (method: string, url: string, body?: unknown) => {
      const payload = body ?? (method === "GET" ? undefined : {});
      const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: payload === undefined ? {} : { "Content-Type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return { status: response.status, json: (await response.json()) as Record<string, any> };
    };
    try {
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      const created = await h.runner.submit({ description: "Add c.js", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const id = created.id;
      assert.equal((await call("POST", `/api/tasks/${id}/retro`, { model: 7 })).status, 400);
      const started = await call("POST", `/api/tasks/${id}/retro`, { model: "fake-retro" });
      assert.equal(started.status, 200, JSON.stringify(started.json));
      assert.equal(started.json.retro.status, "running");
      await h.runner.idle();

      const deferred = await call("PATCH", `/api/tasks/${id}/retro/candidates/R1`, { decision: "deferred" });
      assert.equal(deferred.json.retro.candidates[0].decision, "deferred");
      const repoTodo = await call("POST", `/api/tasks/${id}/retro/candidates/R1/todo`);
      assert.equal(repoTodo.status, 200, JSON.stringify(repoTodo.json));
      assert.deepEqual([repoTodo.json.todo.title, repoTodo.json.todo.repoId], ["Index the parser", "sample"]);
      assert.match(repoTodo.json.todo.description, new RegExp(`From the retrospective of ${id} \\(R1: high severity, checks, check\\)\\.$`));
      assert.deepEqual([repoTodo.json.task.retro.candidates[0].decision, repoTodo.json.task.retro.candidates[0].todoId], ["accepted", repoTodo.json.todo.id]);
      assert.deepEqual(summarizeTask(h.store.getTask(id)!).retro?.items[0], { id: "R1", severity: "high", category: "checks", target: "repo", title: "Index the parser", decision: "accepted", todoId: repoTodo.json.todo.id });
      const again = await call("POST", `/api/tasks/${id}/retro/candidates/R1/todo`);
      assert.equal(again.status, 409);
      assert.match(again.json.error, new RegExp(`R1 is already on the to-do list as ${repoTodo.json.todo.id}`));
      const hubTodo = await call("POST", `/api/tasks/${id}/retro/candidates/R2/todo`);
      assert.equal(hubTodo.json.todo.repoId, undefined, "Agent Hub's own improvements are for no repository of the task");
      const markdown = await call("GET", `/api/tasks/${id}/retro/markdown`);
      assert.match(markdown.json.markdown, /### R1: Index the parser[\s\S]*accepted \(TD-\d+\)/);

      // Each level's proposals download as a .zip for an agent to apply.
      const zip = async (query: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${id}/retro/zip${query}`);
        return { status: response.status, type: response.headers.get("content-type"), name: response.headers.get("content-disposition"), body: Buffer.from(await response.arrayBuffer()) };
      };
      const repoZip = await zip("?level=repo");
      assert.equal(repoZip.status, 200, repoZip.body.toString());
      assert.deepEqual([repoZip.type, repoZip.name], ["application/zip", `attachment; filename="${id}-retro-repository.zip"`]);
      const repoFiles = readZip(repoZip.body);
      assert.deepEqual(
        repoFiles.map((file) => file.path),
        ["README.md", "APPLY.md", "proposals.json", ".gitignore"].map((name) => `${id}-retro-repository/${name}`),
      );
      const repoApply = repoFiles[1]!.data.toString("utf8");
      assert.match(repoApply, new RegExp(`### R1 · Index the parser\\n[\\s\\S]*Also on Agent Hub's to-do list\\*\\* as ${repoTodo.json.todo.id}: make the change once\\.`));
      assert.doesNotMatch(repoApply, /Shorter coder prompt/);
      const hubZip = await zip("?level=hub");
      assert.equal(hubZip.name, `attachment; filename="${id}-retro-agent-hub.zip"`);
      assert.match(readZip(hubZip.body)[1]!.data.toString("utf8"), /### R2 · Shorter coder prompt/);
      const refused = async (query: string, status: number, message: RegExp) => {
        const response = await zip(query);
        assert.equal(response.status, status, query);
        assert.match(JSON.parse(response.body.toString("utf8")).error, message, query);
      };
      await refused("?level=hub&proposals=R1", 400, /R1 is a proposal for the repository or its CI, not for Agent Hub/);
      await refused("?level=repo&proposals=R7", 404, /The retrospective has no proposal R7/);
      await refused("", 400, /'level' must be repo/);
      await refused("?level=everything", 400, /'level' must be repo/);
      // A rejected proposal is left out unless it is named.
      await call("PATCH", `/api/tasks/${id}/retro/candidates/R2`, { decision: "rejected" });
      await refused("?level=hub", 409, /Every proposal for Agent Hub was deferred or rejected/);
      assert.equal((await zip("?level=hub&proposals=r2")).status, 200);
      assert.equal((await call("POST", `/api/tasks/${id}/retro/cancel`)).status, 409);
      assert.equal((await call("PATCH", `/api/tasks/${id}/retro/candidates/R7`, { decision: "accepted" })).status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      h.cleanup();
    }
  });
});
