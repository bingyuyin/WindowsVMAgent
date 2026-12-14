import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { TurnTimeoutError } from "../src/agents/driver.ts";
import { evaluatePermission } from "../src/agents/policy.ts";
import { discoverContext, loadHubSkills } from "../src/context.ts";
import type { ChatService } from "../src/chat.ts";
import type { CopilotService } from "../src/copilot/service.ts";
import { loadDocTemplates } from "../src/docs.ts";
import { createApiRouter } from "../src/http/api.ts";
import { createHttpServer } from "../src/http/server.ts";
import type { PullRequestCreator, PullRequestRequest } from "../src/remote.ts";
import type { RepoService } from "../src/repos.ts";
import { runShellCommand, type CommandRunner } from "../src/shell.ts";
import { DataSync } from "../src/datasync.ts";
import { Store } from "../src/store.ts";
import { TodoService } from "../src/todos.ts";
import { pullRequestBody } from "../src/workflow/runner.ts";
import { summarizeTask } from "../src/workflow/summary.ts";
import {
  addRemote,
  bareGit,
  branchExists,
  branchHead,
  createHarness,
  designPathFrom,
  git,
  hang,
  invokeSkill,
  loadSkill,
  PASSING_UNIT_TESTS,
  registerRepo,
  steps,
  submitReview,
  submitChangePlan,
  submitPlan,
  submitTests,
  submitWork,
  TEMPLATES_DIR,
  viewFile,
  waitFor,
  writeFile,
  type Step,
} from "./helpers.ts";

/** A text as a regular expression that matches it literally. */
const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("coding workflow", () => {
  test("coder, reviewer and comment resolver each work on their own branch / place", async () => {
    const h = createHarness({
      coder: [steps(writeFile("hello.js", "export const hello = () => 'hi';\n"), submitWork("Add hello()"))],
      resolver: [
        steps(writeFile("hello.js", "export const hello = (name) => `hi ${name}`;\n"), submitWork("Greet by name", [
          { comment_id: "C1", status: "addressed", note: "hello() now takes a name" },
        ])),
      ],
      "code-reviewer": [
        submitReview("request_changes", [{ severity: "major", file: "hello.js", line: 1, body: "Greet the user by name" }]),
        submitReview("approve"),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Add a hello function", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;

      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(task.result?.commits, 2);
      const [round1, round2] = task.stages[0]!.rounds;
      assert.equal(round1!.author!.role, "coder");
      assert.equal(round2!.author!.role, "resolver");
      const comment = round1!.review!.comments[0]!;
      assert.equal(comment.id, "C1");
      assert.equal(comment.status, "addressed");
      assert.equal(comment.response, "hello() now takes a name");

      // Each author agent committed on its own branch; the task branch was fast-forwarded through both.
      const taskBranch = task.branch!;
      assert.ok(taskBranch.startsWith("agent-hub/t-001-"));
      assert.equal(round1!.author!.branch, `${taskBranch}--coder`);
      assert.equal(round2!.author!.branch, `${taskBranch}--resolver`);
      assert.equal(branchHead(h.repoPath, `${taskBranch}--coder`), round1!.author!.commit);
      assert.equal(branchHead(h.repoPath, `${taskBranch}--resolver`), round2!.author!.commit);
      assert.equal(branchHead(h.repoPath, taskBranch), round2!.author!.commit);
      assert.match(git(h.repoPath, "show", `${taskBranch}:hello.js`), /hi \$\{name\}/);
      assert.match(git(h.repoPath, "log", "-1", "--format=%B", taskBranch), /Author agent: Comment resolver/);

      // The reviewer works in its own worktree, pinned to the exact commit it reviewed.
      const [coderSpec] = h.driver.specsFor("coder");
      const [resolverSpec] = h.driver.specsFor("resolver");
      const [reviewerSpec] = h.driver.specsFor("code-reviewer");
      assert.notEqual(reviewerSpec!.workingDirectory, coderSpec!.workingDirectory);
      assert.equal(path.basename(reviewerSpec!.workingDirectory), "review");
      assert.equal(path.basename(coderSpec!.workingDirectory), "author");
      assert.equal(resolverSpec!.workingDirectory, coderSpec!.workingDirectory);
      assert.equal(round1!.review!.reviewedSha, round1!.author!.commit);
      assert.equal(round2!.review!.reviewedSha, round2!.author!.commit);
      assert.equal(reviewerSpec!.readOnly, true);
      assert.equal(coderSpec!.readOnly, false);

      // The resolver starts fresh with the request, the work so far and the open comment.
      const resolverPrompt = h.driver.prompts.resolver![0]!;
      assert.match(resolverPrompt, /## Request/);
      assert.match(resolverPrompt, /## Work so far/);
      assert.match(resolverPrompt, /Add hello\(\)/);
      assert.match(resolverPrompt, /\+export const hello/);
      assert.match(resolverPrompt, /\[C1\] \(major\) hello\.js:1/);
      assert.match(h.driver.prompts["code-reviewer"]![1]!, /addressed: hello\(\) now takes a name/);
      assert.match(h.driver.prompts["code-reviewer"]![1]!, /Comment resolver summary/);

      // Structured agent state for the UI.
      const agents = Object.fromEntries((task.agents ?? []).map((agent) => [agent.role, agent]));
      assert.deepEqual(Object.keys(agents).sort(), ["code-reviewer", "coder", "resolver"]);
      assert.equal(agents.coder!.status, "done");
      assert.equal(agents.coder!.branch, `${taskBranch}--coder`);
      assert.equal(agents["code-reviewer"]!.branch, null);
      assert.deepEqual(agents["code-reviewer"]!.rounds, [1, 2]);
      assert.equal(agents["code-reviewer"]!.turns, 2);
      assert.equal(agents.resolver!.model, "fake-author");

      // Worktrees are cleaned up after completion; branches stay; the user's checkout is untouched.
      assert.equal(fs.existsSync(task.workspaceRoot!), false);
      assert.ok(agents.coder!.workspaceRemoved);
      assert.ok(branchExists(h.repoPath, `${taskBranch}--coder`));
      assert.equal(git(h.repoPath, "rev-parse", "--abbrev-ref", "HEAD"), "main");
      assert.equal(fs.existsSync(path.join(h.repoPath, "hello.js")), false);

      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.type === "phase" && event.text === "Resolving review comments"));
      assert.ok(events.some((event) => event.type === "commit" && event.text.includes(`--resolver`)));
      assert.ok(events.some((event) => event.type === "review" && /Approved/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });

  test("multiple tasks run in parallel on the same repository without interfering", async () => {
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => (release = resolve));
    const concurrentCoder =
      (file: string): Step =>
      async (spec, prompt) => {
        started++;
        if (started === 2) release();
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("tasks did not run concurrently")), 5000));
        await Promise.race([bothStarted, timeout]);
        await writeFile(file, `${file}\n`)(spec, prompt);
        await submitWork(`wrote ${file}`)(spec, prompt);
      };
    const h = createHarness(
      { coder: [concurrentCoder("a.txt"), concurrentCoder("b.txt")], "code-reviewer": [submitReview("approve"), submitReview("approve")] },
      { settings: { maxConcurrency: 2 } },
    );
    try {
      const first = await h.runner.submit({ description: "Task A", kind: "coding", repoId: "sample" });
      const second = await h.runner.submit({ description: "Task B", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const a = h.store.getTask(first.id)!;
      const b = h.store.getTask(second.id)!;
      assert.equal(a.status, "completed");
      assert.equal(b.status, "completed");
      assert.notEqual(a.branch, b.branch);
      const [specA, specB] = h.driver.specsFor("coder");
      assert.notEqual(specA!.workingDirectory, specB!.workingDirectory);
      const filesA = git(h.repoPath, "ls-tree", "--name-only", a.branch!);
      const filesB = git(h.repoPath, "ls-tree", "--name-only", b.branch!);
      assert.equal(filesA.includes("a.txt") !== filesA.includes("b.txt"), true);
      assert.equal(filesB.includes("a.txt") !== filesB.includes("b.txt"), true);
      assert.notEqual(filesA, filesB);
    } finally {
      h.cleanup();
    }
  });

  test("runs up to 10 tasks at once and queues the rest until a slot frees up", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = 0;
    const gatedCoder =
      (file: string): Step =>
      async (spec, prompt) => {
        waiting++;
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("gate was never opened")), 120_000));
        await Promise.race([gate, timeout]);
        await writeFile(file, `${file}\n`)(spec, prompt);
        await submitWork(`wrote ${file}`)(spec, prompt);
      };
    const count = 11;
    const files = Array.from({ length: count }, (_, index) => `f${index + 1}.txt`);
    const h = createHarness({ coder: files.map(gatedCoder), "code-reviewer": files.map(() => submitReview("approve")) });
    try {
      assert.equal(h.store.settings.maxConcurrency, 10, "10 parallel tasks by default");
      const ids: string[] = [];
      for (let index = 0; index < count; index++) {
        ids.push((await h.runner.submit({ description: `Task ${index + 1}`, kind: "coding", repoId: "sample" })).id);
      }
      await waitFor(() => waiting === 10, 90_000);
      const statuses = ids.map((id) => h.store.getTask(id)!.status);
      assert.deepEqual(statuses.slice(0, 10), Array(10).fill("running"));
      assert.equal(statuses[10], "queued", "the 11th task waits for a free slot");
      assert.deepEqual({ running: h.runner.overview().running, queued: h.runner.overview().queued }, { running: 10, queued: 1 });
      release();
      await h.runner.idle();
      const tasks = ids.map((id) => h.store.getTask(id)!);
      assert.deepEqual(tasks.map((task) => task.status), Array(count).fill("completed"));
      const firstFinish = Math.min(...tasks.slice(0, 10).map((task) => Date.parse(task.finishedAt!)));
      assert.ok(Date.parse(tasks[10]!.startedAt!) >= firstFinish, "the queued task starts only after a running one finishes");
      h.store.updateSettings({ maxConcurrency: 50 });
      assert.equal(h.runner.capacity(), 10, "a hand-edited setting cannot exceed the cap");
    } finally {
      release();
      h.cleanup();
    }
  });

  test("worktree isolation gives every sub-agent its own worktree", async () => {
    const h = createHarness(
      {
        coder: [steps(writeFile("x.txt", "1\n"), submitWork("x"))],
        resolver: [steps(writeFile("x.txt", "2\n"), submitWork("fix", [{ comment_id: "C1", status: "addressed", note: "done" }]))],
        "code-reviewer": [submitReview("request_changes", [{ severity: "minor", body: "use 2" }]), submitReview("approve")],
      },
      { settings: { isolation: "worktree", cleanupWorktrees: false } },
    );
    try {
      const created = await h.runner.submit({ description: "X", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      const dirs = ["coder", "resolver", "code-reviewer"].map((role) => path.basename(h.driver.specsFor(role as "coder")[0]!.workingDirectory));
      assert.deepEqual(dirs, ["coder", "resolver", "code-reviewer"]);
      // Kept because cleanup is off: each author worktree is on its own branch, the reviewer's is detached.
      assert.equal(git(path.join(task.workspaceRoot!, "coder"), "rev-parse", "--abbrev-ref", "HEAD"), `${task.branch}--coder`);
      assert.equal(git(path.join(task.workspaceRoot!, "resolver"), "rev-parse", "--abbrev-ref", "HEAD"), `${task.branch}--resolver`);
      assert.equal(git(path.join(task.workspaceRoot!, "code-reviewer"), "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");

      await h.runner.remove(task.id, { deleteBranch: true });
      assert.equal(fs.existsSync(task.workspaceRoot!), false);
      assert.equal(branchExists(h.repoPath, task.branch!), false);
      assert.equal(branchExists(h.repoPath, `${task.branch}--coder`), false);
    } finally {
      h.cleanup();
    }
  });

  test("stops after the round budget without approval, then continues on retry", async () => {
    const changes: Step = submitReview("request_changes", [{ severity: "major", body: "Still wrong" }]);
    const h = createHarness(
      {
        coder: [steps(writeFile("a.txt", "1\n"), submitWork("first"))],
        resolver: [
          steps(writeFile("a.txt", "2\n"), submitWork("second", [{ comment_id: "C1", status: "addressed", note: "fixed" }])),
          steps(writeFile("a.txt", "3\n"), submitWork("third", [{ comment_id: "C2", status: "declined", note: "out of scope" }])),
        ],
        "code-reviewer": [changes, changes, submitReview("approve")],
      },
      { settings: { maxRounds: 2 } },
    );
    try {
      const created = await h.runner.submit({ description: "Change a.txt", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      let task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, false);
      assert.equal(task.result?.openComments, 1);
      assert.equal(task.stages[0]!.status, "not-approved");
      assert.equal(task.stages[0]!.rounds.length, 2);

      h.runner.retry(task.id, 1);
      await h.runner.idle();
      task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(task.stages[0]!.rounds.length, 3);
      assert.equal(task.stages[0]!.rounds[2]!.attempt, 2);
      assert.equal(task.stages[0]!.rounds[1]!.review!.comments[0]!.status, "declined");
      assert.equal(git(h.repoPath, "show", `${task.branch}:a.txt`), "3");
      // The resumed resolver session gets the full context plus the open comment.
      const resumedPrompt = h.driver.prompts.resolver![1]!;
      assert.match(resumedPrompt, /## Request/);
      assert.match(resumedPrompt, /## Work so far/);
      assert.match(resumedPrompt, /\[C2\]/);
    } finally {
      h.cleanup();
    }
  });

  test("rejects submissions that skip open comments, so the agent must respond to each", async () => {
    let rejection: Error | undefined;
    const h = createHarness({
      coder: [steps(writeFile("b.txt", "x\n"), submitWork("first"))],
      resolver: [
        async (spec) => {
          if (spec.submit.kind !== "work") throw new Error("unexpected");
          try {
            await spec.submit.onSubmit({ summary: "no responses", unit_tests: PASSING_UNIT_TESTS });
          } catch (error) {
            rejection = error as Error;
          }
          await spec.submit.onSubmit({
            summary: "with responses",
            comment_responses: [{ comment_id: "C1", status: "addressed", note: "done" }],
            unit_tests: PASSING_UNIT_TESTS,
          });
        },
      ],
      "code-reviewer": [submitReview("request_changes", [{ severity: "minor", body: "rename" }]), submitReview("approve")],
    });
    try {
      await h.runner.submit({ description: "B", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      assert.match(rejection?.message ?? "", /Missing comment_responses for: C1/);
      assert.equal(h.store.tasks[0]!.result?.approved, true);
    } finally {
      h.cleanup();
    }
  });

  test("nudges a reviewer that forgets to call submit_review", async () => {
    const h = createHarness({
      coder: [steps(writeFile("c.txt", "c\n"), submitWork("c"))],
      "code-reviewer": [() => {}, submitReview("approve")],
    });
    try {
      await h.runner.submit({ description: "C", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.tasks[0]!;
      assert.equal(task.result?.approved, true);
      assert.match(h.driver.prompts["code-reviewer"]![1]!, /without calling the `submit_review` tool/);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.type === "warning" && /submit_review/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });

  test("relays agent questions to the user and resumes with the answer", async () => {
    let answer = "";
    const h = createHarness({
      coder: [
        async (spec) => {
          answer = await spec.askUser({ question: "Which file?", choices: ["d.txt", "e.txt"], allowFreeform: true });
          await writeFile(answer, "d\n")(spec, "");
          await submitWork("wrote file")(spec, "");
        },
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "D", kind: "coding", repoId: "sample" });
      await waitFor(() => h.store.getTask(created.id)?.status === "needs-input");
      const pending = h.store.getTask(created.id)!.pendingInput!;
      assert.equal(pending.question, "Which file?");
      h.runner.answer(created.id, pending.id, "d.txt");
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(answer, "d.txt");
      assert.equal(task.status, "completed");
      assert.equal(task.pendingInput, undefined);
    } finally {
      h.cleanup();
    }
  });

  test("cancels a running task and aborts the active agent", async () => {
    const h = createHarness({ coder: [() => new Promise(() => {})] });
    try {
      const created = await h.runner.submit({ description: "E", kind: "coding", repoId: "sample" });
      await waitFor(() => h.store.getTask(created.id)?.agents?.some((agent) => agent.status === "working") ?? false);
      h.runner.cancel(created.id);
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "cancelled");
      assert.equal(task.stages[0]!.status, "cancelled");
      assert.equal(task.agents?.find((agent) => agent.role === "coder")?.status, "cancelled");
      // Cancelled tasks keep their worktrees for inspection or retry.
      assert.ok(fs.existsSync(task.workspaceRoot!));
    } finally {
      h.cleanup();
    }
  });
});

describe("coding: unit tests pass before every review", () => {
  test("code, then passing unit tests, then review; review fixes are tested again before the next review", async () => {
    let runs = 0;
    const runCommand: CommandRunner = async (_command, { cwd }) => {
      runs++;
      const buggy = fs.readFileSync(path.join(cwd, "add.js"), "utf8").includes("a - b");
      return buggy ? { exitCode: 1, durationMs: 40, output: "FAIL add.test.js\n  expected 3, received -1" } : { exitCode: 0, durationMs: 40, output: "ok" };
    };
    const h = createHarness(
      {
        coder: [
          steps(writeFile("add.js", "export const add = (a, b) => a - b;\n"), submitWork("Added add()")),
          steps((_spec, prompt) => {
            assert.match(prompt, /## The unit tests fail: resolve this before the review/);
            assert.match(prompt, /`npm test` exited with code 1 after 0 s, twice in a row/);
            assert.match(prompt, /expected 3, received -1/);
            assert.match(prompt, /fix attempt 1 of 3/);
          }, writeFile("add.js", "export const add = (a, b) => a + b;\n"), submitWork("Fixed the sign in add()")),
        ],
        resolver: [
          steps((_spec, prompt) => {
            assert.match(prompt, /run the unit tests that cover your change and iterate until they pass/i);
          }, writeFile("add.js", "export const add = (a, b) => Number(a) + Number(b);\n"), submitWork("Coerce inputs", [{ comment_id: "C1", status: "addressed", note: "Coerced" }])),
        ],
        "code-reviewer": [
          steps((_spec, prompt) => {
            assert.match(prompt, /Unit tests: all pass\. The manager re-ran `npm test` in the author's worktree before this review/);
            assert.match(prompt, /\*\*Unit test fixes:\*\* Fixed the sign in add\(\)/);
          }, submitReview("request_changes", [{ severity: "major", body: "Coerce string inputs" }])),
          steps((_spec, prompt) => {
            assert.match(prompt, /Unit tests: all pass/);
          }, submitReview("approve")),
        ],
      },
      { runCommand },
    );
    try {
      const created = await h.runner.submit({ description: "Add an add() helper", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(runs, 4, "round 1 failed twice in a row (not a flake), then passed after the fix; round 2 passed");
      const [round1, round2] = task.stages[0]!.rounds;
      assert.deepEqual(
        [round1!.author!.unitTests?.status, round1!.author!.unitTests?.verified, round1!.author!.unitTests?.fixAttempts],
        ["passed", true, 1],
      );
      assert.deepEqual(round1!.author!.unitTests?.commands, ["npm test"]);
      assert.equal(round2!.author!.unitTests?.status, "passed");
      assert.equal(round2!.author!.unitTests?.fixAttempts, 0);
      assert.equal(task.result?.unitTests?.status, "passed");
      assert.match(git(h.repoPath, "show", `${round1!.author!.commit}:add.js`), /a \+ b/, "the reviewed commit holds the fixed code");
      const toCoder = h.store.recentComm({ taskId: task.id }).filter((entry) => entry.to === "coder" && entry.kind === "relay");
      assert.match(toCoder[0]!.text, /^Unit tests fail \(npm test exited with code 1/);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.type === "phase" && event.text === "Verifying unit tests"));
      assert.ok(events.some((event) => /^Unit tests pass: `npm test`/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });

  test("an agent that reports failing unit tests must fix them before it can submit", async () => {
    let rejection = "";
    const h = createHarness({
      coder: [
        async (spec) => {
          if (spec.submit.kind !== "work") throw new Error("unexpected");
          await Promise.resolve(
            spec.submit.onSubmit({ summary: "done?", unit_tests: { status: "failed", commands: ["npm test"], total: 3, passed: 2, failed: 1 } }),
          ).catch((error: Error) => (rejection = error.message));
          await spec.submit.onSubmit({ summary: "done", unit_tests: PASSING_UNIT_TESTS });
        },
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      await h.runner.submit({ description: "Fix it", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      assert.match(rejection, /The unit tests still fail\. Fix the cause/);
      assert.equal(h.store.tasks[0]!.result?.approved, true);
      assert.deepEqual(h.commands.map((entry) => entry.command), ["npm test"]);
      assert.equal(path.basename(h.commands[0]!.cwd), "author", "the tests run in the author's worktree");
    } finally {
      h.cleanup();
    }
  });

  test("tests that still fail after the fix attempts reach the reviewer flagged, and it cannot approve", async () => {
    let rejection = "";
    const h = createHarness(
      {
        coder: [submitWork("v1"), submitWork("try 1"), submitWork("try 2"), submitWork("try 3")],
        "code-reviewer": [
          async (spec, prompt) => {
            assert.match(prompt, /Unit tests: FAILING - the manager's run of `npm test` still failed after 3 fix attempt\(s\) \(exit code 1\)/);
            assert.match(prompt, /1 failing/);
            await Promise.resolve(submitReview("approve")(spec, prompt)).catch((error: Error) => (rejection = error.message));
            await submitReview("request_changes", [{ severity: "blocker", body: "The unit tests fail" }])(spec, prompt);
          },
        ],
      },
      { runCommand: async () => ({ exitCode: 1, durationMs: 5, output: "1 failing" }), settings: { maxRounds: 1 } },
    );
    try {
      const created = await h.runner.submit({ description: "Hard change", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.match(rejection, /fail, so it cannot be approved/);
      assert.equal(h.driver.prompts.coder!.length, 4, "the first submission plus three fix attempts");
      assert.deepEqual([task.stages[0]!.rounds[0]!.author!.unitTests?.status, task.stages[0]!.rounds[0]!.author!.unitTests?.fixAttempts], ["failed", 3]);
      assert.equal(task.result?.approved, false);
      assert.equal(task.result?.unitTests?.status, "failed");
    } finally {
      h.cleanup();
    }
  });

  test("tests the author cannot run are not executed; the reviewer weighs the reason", async () => {
    const h = createHarness({
      coder: [submitWork("Changed the SQL", [], { status: "blocked", commands: [], reason: "The tests need a SQL Server instance that is not available" })],
      "code-reviewer": [
        steps((_spec, prompt) => {
          assert.match(prompt, /Unit tests: NOT PASSING - the author reports they cannot run or pass: The tests need a SQL Server instance/);
        }, submitReview("approve")),
      ],
    });
    try {
      await h.runner.submit({ description: "Change the query", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.tasks[0]!;
      assert.equal(task.result?.approved, true);
      assert.equal(task.stages[0]!.rounds[0]!.author!.unitTests?.status, "blocked");
      assert.deepEqual(h.commands, [], "nothing to run");
    } finally {
      h.cleanup();
    }
  });

  test("the manager re-runs the reported commands for real and keeps their side effects out of the commit", async () => {
    const check = [
      "const fs = require('fs');",
      "fs.writeFileSync('run-artifact.txt', 'written by the test run');",
      "fs.appendFileSync('README.md', 'touched by the test run');",
      "if (!fs.existsSync('ready.txt')) { console.error('ready.txt is missing'); process.exit(1); }",
      "",
    ].join("\n");
    const tests = { status: "passed" as const, commands: ["node check.js"], total: 1, passed: 1, failed: 0 };
    const h = createHarness(
      {
        coder: [
          steps(writeFile("check.js", check), submitWork("Added the check", [], tests)),
          steps((_spec, prompt) => {
            assert.match(prompt, /`node check\.js` exited with code 1/);
            assert.match(prompt, /ready\.txt is missing/);
          }, writeFile("ready.txt", "ready\n"), submitWork("Added ready.txt", [], tests)),
        ],
        "code-reviewer": [submitReview("approve")],
      },
      { runCommand: runShellCommand },
    );
    try {
      const created = await h.runner.submit({ description: "Add a readiness check", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.stages[0]!.rounds[0]!.author!.unitTests?.status, "passed");
      const files = git(h.repoPath, "ls-tree", "-r", "--name-only", task.branch!).split("\n");
      assert.ok(files.includes("check.js") && files.includes("ready.txt"));
      assert.ok(!files.includes("run-artifact.txt"), "files the test run created are not committed");
      assert.equal(git(h.repoPath, "show", `${task.branch}:README.md`), "# Sample", "files the test run changed are restored");
    } finally {
      h.cleanup();
    }
  });

  test("a test that fails once and passes when run again is flaky: the reviewer is told, the coder is not sent back", async () => {
    let runs = 0;
    const h = createHarness(
      {
        coder: [submitWork("Added add()")],
        "code-reviewer": [
          steps((_spec, prompt) => {
            assert.match(prompt, /Unit tests: all pass/);
            assert.match(prompt, /Flaky: `npm test` failed once and passed when the manager ran it again/);
          }, submitReview("approve")),
        ],
      },
      { runCommand: async () => (++runs === 1 ? { exitCode: 1, durationMs: 5, output: "ECONNRESET" } : { exitCode: 0, durationMs: 5, output: "ok" }) },
    );
    try {
      const created = await h.runner.submit({ description: "Add an add() helper", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.result?.approved, true);
      assert.equal(runs, 2);
      assert.equal(h.driver.prompts.coder!.length, 1, "no fix cycle for a flaky test");
      const unitTests = task.stages[0]!.rounds[0]!.author!.unitTests!;
      assert.deepEqual([unitTests.status, unitTests.fixAttempts, unitTests.flaky], ["passed", 0, ["npm test"]]);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => /`npm test` passed when run again: a flaky test/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });

  test("failing tests unrelated to the change are left for their owners and named in the pull request", async () => {
    const tests = {
      status: "passed" as const,
      commands: ["npm test -- add.test.js"],
      total: 4,
      passed: 3,
      failed: 1,
      unrelated_failures: [{ test: "date.test.js > formats local dates", reason: "Fails without this change too; date.js is untouched" }],
    };
    const h = createHarness({
      coder: [steps(writeFile("add.js", "export const add = (a, b) => a + b;\n"), writeFile("add.test.js", "// add() tests\n"), submitWork("Added add()", [], tests))],
      "code-reviewer": [
        steps((_spec, prompt) => {
          assert.match(prompt, /Failing tests the author reports as unrelated to the change/);
          assert.match(prompt, /- date\.test\.js > formats local dates: Fails without this change too/);
        }, submitReview("approve")),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Add an add() helper", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.result?.approved, true);
      assert.equal(h.driver.prompts.coder!.length, 1);
      assert.deepEqual(h.commands.map((entry) => entry.command), ["npm test -- add.test.js"]);
      assert.deepEqual(task.result?.unitTests?.unrelatedFailures?.map((failure) => failure.test), ["date.test.js > formats local dates"]);
      assert.match(pullRequestBody(task), /\*\*Failing tests unrelated to this change\*\* \(not fixed here\): `date\.test\.js > formats local dates`/);
    } finally {
      h.cleanup();
    }
  });

  test("a unit test command written for the folder the agent's shell was in goes back to the agent before anything runs", async () => {
    let rejection: Error | undefined;
    let again: Error | undefined;
    const report = (command: string) => ({ status: "passed" as const, commands: [command], total: 3, passed: 3, failed: 0 });
    const h = createHarness(
      {
        coder: [
          async (spec, prompt) => {
            await writeFile("crates/core/src/lib.rs", "pub fn add(a: i32, b: i32) -> i32 { a + b }\n")(spec, prompt);
            try {
              await submitWork("Added add()", [], report("cargo test --manifest-path Cargo.toml"))(spec, prompt);
            } catch (error) {
              rejection = error as Error;
            }
            await submitWork("Added add()", [], report("cargo test --manifest-path crates/core/Cargo.toml"))(spec, prompt);
          },
        ],
        // The resolver insists on its command: asked once, the second submission is accepted.
        resolver: [
          async (spec, prompt) => {
            const responses = [{ comment_id: "C1", status: "addressed" as const, note: "Documented add()" }];
            try {
              await submitWork("Documented add()", responses, report("cargo test --manifest-path Cargo.toml"))(spec, prompt);
            } catch (error) {
              again = error as Error;
            }
            await submitWork("Documented add()", responses, report("cargo test --manifest-path Cargo.toml"))(spec, prompt);
          },
        ],
        "code-reviewer": [submitReview("request_changes", [{ severity: "major", body: "Document add()" }]), submitReview("approve")],
      },
      { files: { "crates/core/Cargo.toml": '[package]\nname = "core"\n' } },
    );
    try {
      const created = await h.runner.submit({ description: "Add an add() helper", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.result?.approved, true);
      assert.match(rejection?.message ?? "", /`unit_tests\.commands\[0\]` names `Cargo\.toml`, which is not there when the command runs from the root of your working directory/);
      assert.match(again?.message ?? "", /If the command is right as it is, submit it again unchanged/);
      assert.deepEqual(h.commands.map((entry) => entry.command), ["cargo test --manifest-path crates/core/Cargo.toml", "cargo test --manifest-path Cargo.toml"], "only what the authors submitted in the end ran");
      assert.equal(task.stages[0]!.rounds[0]!.author!.unitTests?.fixAttempts, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("isolation between tasks on one repository", () => {
  test("parallel tasks verify their unit tests one at a time, each in its own worktree and temp folder", async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    // Tests with the classic collisions: a fixed port, and a fixed file in the temp folder that is never cleaned up.
    const check = (name: string) =>
      [
        "const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');",
        "const marker = path.join(os.tmpdir(), 'isolation-marker.txt');",
        "if (fs.existsSync(marker)) { console.error('leftover from another run: ' + fs.readFileSync(marker, 'utf8')); process.exit(1); }",
        `fs.writeFileSync(marker, '${name}');`,
        "const server = net.createServer();",
        "server.on('error', (error) => { console.error('port taken: ' + error.code); process.exit(1); });",
        `server.listen(${port}, '127.0.0.1', () => setTimeout(() => server.close(() => process.exit(0)), 1500));`,
        "",
      ].join("\n");
    const tests = { status: "passed" as const, commands: ["node check.js"], total: 1, passed: 1, failed: 0 };
    let started = 0;
    let release!: () => void;
    const bothCoding = new Promise<void>((resolve) => (release = resolve));
    const coder =
      (name: string): Step =>
      async (spec, prompt) => {
        if (++started === 2) release();
        await bothCoding;
        await writeFile("check.js", check(name))(spec, prompt);
        await writeFile(`${name}.txt`, `${name}\n`)(spec, prompt);
        await submitWork(`Work of ${name}`, [], tests)(spec, prompt);
      };
    const h = createHarness(
      { coder: [coder("task-a"), coder("task-b")], "code-reviewer": [submitReview("approve"), submitReview("approve")] },
      { runCommand: runShellCommand, settings: { maxConcurrency: 2, cleanupWorktrees: false } },
    );
    try {
      const first = await h.runner.submit({ description: "Task A", kind: "coding", repoId: "sample" });
      const second = await h.runner.submit({ description: "Task B", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const tasks = [h.store.getTask(first.id)!, h.store.getTask(second.id)!];
      for (const task of tasks) {
        assert.equal(task.status, "completed");
        const unitTests = task.stages[0]!.rounds[0]!.author!.unitTests!;
        assert.deepEqual([unitTests.status, unitTests.fixAttempts], ["passed", 0], `${task.id}: ${unitTests.logExcerpt ?? ""}`);
        assert.ok(fs.existsSync(path.join(task.workspaceRoot!, "tmp", "isolation-marker.txt")), "each task's run used its own temp folder");
      }
      const [filesA, filesB] = tasks.map((task) => git(h.repoPath, "ls-tree", "--name-only", task.branch!).split("\n"));
      assert.equal(filesA!.includes("task-a.txt") !== filesA!.includes("task-b.txt"), true, "each branch holds only its own task's work");
      assert.equal(filesB!.includes("task-a.txt") !== filesB!.includes("task-b.txt"), true);
      assert.notDeepEqual(filesA, filesB);
      const events = (await Promise.all(tasks.map((task) => h.store.readEvents(task.id)))).flat();
      assert.equal(events.filter((event) => /Another task is running unit tests on this repository/.test(event.text)).length, 1, "the second run waited for the first");
    } finally {
      release();
      h.cleanup();
    }
  });

  test("a worktree a process still holds does not fail the finished task: a warning says the folder stays", { skip: process.platform !== "win32" && "only Windows keeps a folder in use" }, async () => {
    let holder: ChildProcess | undefined;
    const h = createHarness({
      coder: [
        steps(
          writeFile("hello.js", "export const hello = () => 'hi';\n"),
          (spec) => {
            // A process working in the coder's worktree (its current folder): not a program from inside it, so the hub leaves it alone.
            holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: spec.workingDirectory, stdio: "ignore", windowsHide: true });
          },
          submitWork("Add hello()"),
        ),
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Add a hello function", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      const warnings = (await h.store.readEvents(task.id)).filter((event) => event.type === "warning").map((event) => event.text);
      assert.ok(warnings.some((text) => /^Could not remove the agents' worktrees \(.+\): a process still holds files in them\. The work is on the task branch/.test(text)), warnings.join("\n"));
      assert.equal(task.agents?.find((agent) => agent.role === "coder")?.workspaceRemoved, false);
    } finally {
      if (holder && holder.exitCode === null) {
        const exited = new Promise((resolve) => holder!.once("exit", resolve));
        holder.kill();
        await exited;
      }
      h.cleanup();
    }
  });
});

describe("repository context", () => {
  const REPO_SKILLS = {
    ".github/skills/rust-migration/SKILL.md": "---\nname: rust-migration\ndescription: How to migrate a C# component to Rust\n---\nKeep the FFI layer thin.\n",
    ".github/skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Write release notes for every change\n---\nBody\n",
  };

  test("discovers repo guidance and hands it to agents together with the hub skills", async () => {
    const skillsDir = path.resolve("skills");
    const h = createHarness(
      {
        coder: [steps(writeFile("f.js", "export const f = 1;\n"), submitWork("f"))],
        "code-reviewer": [submitReview("approve")],
      },
      {
        hubSkills: loadHubSkills(skillsDir),
        files: {
          "AGENTS.md": "# Agent rules\n",
          "src/AGENTS.md": "# Rules for src\n",
          "CONTRIBUTING.md": "# Contributing\n",
          "docs/adr/0001-use-node.md": "# ADR 1\n",
          ".github/skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: Write release notes for every change\n---\nBody\n",
          "package.json": JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }),
        },
      },
    );
    try {
      const created = await h.runner.submit({ description: "F", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.deepEqual(task.context?.instructions, ["AGENTS.md", "src/AGENTS.md"]);
      assert.deepEqual(task.context?.guides, ["CONTRIBUTING.md", "README.md"]);
      assert.deepEqual(task.context?.designDocs, ["docs/adr/0001-use-node.md"]);
      assert.deepEqual(task.context?.skills.map((skill) => [skill.name, skill.description]), [["release-notes", "Write release notes for every change"]]);
      assert.deepEqual(task.context?.skillRoots, [".github/skills"]);
      assert.deepEqual(task.context?.validation, ["npm run lint", "npm test"]);
      assert.deepEqual(task.context?.stack, ["Node.js"]);
      assert.deepEqual(task.context?.techSkills, ["typescript-best-practices"]);

      const prompt = h.driver.prompts.coder![0]!;
      assert.match(prompt, /## Repository context/);
      assert.match(prompt, /Instruction files \(loaded automatically; follow them\): `AGENTS\.md`\n/);
      assert.match(prompt, /More instruction files \(not loaded automatically; .*\): `src\/AGENTS\.md`/);
      assert.match(prompt, /`release-notes` - Write release notes/);
      assert.match(prompt, /`npm test`/);

      const [coder] = h.driver.specsFor("coder");
      const [reviewer] = h.driver.specsFor("code-reviewer");
      assert.deepEqual(coder!.skillDirectories, [path.join(coder!.workingDirectory, ".github/skills"), skillsDir]);
      assert.ok(!coder!.disabledSkills.includes("coding-best-practices"));
      assert.ok(!coder!.disabledSkills.includes("typescript-best-practices"));
      assert.ok(coder!.disabledSkills.includes("code-review"));
      assert.ok(coder!.disabledSkills.includes("python-best-practices"), "skills for other technologies are off");
      assert.match(coder!.systemPrompt, /load the `coding-best-practices` and `typescript-best-practices` skills/);
      assert.match(coder!.systemPrompt, /The manager monitors your activity/);
      assert.match(reviewer!.systemPrompt, /load the `code-review` and `typescript-best-practices` skills/);
      assert.ok(reviewer!.disabledSkills.includes("coding-best-practices"));
      assert.deepEqual(task.agents?.find((agent) => agent.role === "coder")?.skills, ["coding-best-practices", "typescript-best-practices"]);
    } finally {
      h.cleanup();
    }
  });

  test("agents are asked for the best practices of the technologies the change touches, not the repository's whole stack", async () => {
    const skillsDir = path.resolve("skills");
    const h = createHarness(
      {
        coder: [steps(writeFile("crates/core/src/lib.rs", "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"), submitWork("Added add()"))],
        "code-reviewer": [submitReview("approve")],
      },
      {
        hubSkills: loadHubSkills(skillsDir),
        files: { "Cargo.toml": "[workspace]\n", "src/Agent/Agent.csproj": "<Project />\n", "src/native/main.cpp": "int main() {}\n", "CMakeLists.txt": "project(x)\n", "build.ps1": "Write-Output build\n" },
      },
    );
    try {
      const created = await h.runner.submit({ description: "Add an add() helper", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.deepEqual(task.context?.techSkills, ["dotnet-best-practices", "rust-best-practices", "cpp-best-practices", "powershell-best-practices"]);
      const [coder] = h.driver.specsFor("coder");
      const [reviewer] = h.driver.specsFor("code-reviewer");
      // Nothing named a file before the coder started; the reviewer reviews a Rust-only change.
      assert.deepEqual(task.agents?.find((agent) => agent.role === "coder")?.skills, ["coding-best-practices", "dotnet-best-practices", "rust-best-practices", "cpp-best-practices", "powershell-best-practices"]);
      assert.deepEqual(task.agents?.find((agent) => agent.role === "code-reviewer")?.skills, ["code-review", "rust-best-practices"]);
      assert.match(reviewer!.systemPrompt, /load the `code-review` and `rust-best-practices` skills/);
      assert.ok(!reviewer!.disabledSkills.includes("dotnet-best-practices"), "the stack's other skills stay available");
      assert.ok(reviewer!.disabledSkills.includes("python-best-practices"));
      assert.ok(coder!.disabledSkills.includes("code-review"));
    } finally {
      h.cleanup();
    }
  });

  test("each role follows the repository's agent profile for it, and reviewers its code review instructions", async () => {
    const h = createHarness(
      {
        coder: [steps(writeFile("f.ts", "export {};\n"), loadSkill("api-style"), submitWork("f"))],
        "code-reviewer": [submitReview("approve")],
      },
      {
        files: {
          ".github/agents/coder.agent.md": "---\nname: coder\ndescription: Implements features the house way\nskills:\n  - api-style\n---\nAlways add a changelog entry.\n",
          ".github/agents/README.md": "---\ndescription: How the agents of this repository are organized\n---\n# Our agents\n\nName every agent in kebab-case.\n",
          ".github/agents/minimal.agent.md": "Profiles named .agent.md need no frontmatter.\n",
          ".github/agents/tester.agent.md": "---\ndescription: Runs tests in VS Code\ntarget: vscode\n---\nUse the test explorer.\n",
          ".claude/agents/notes.md": "Notes kept next to the agents, not a profile.\n",
          ".claude/agents/security-reviewer.md": "---\nname: security-reviewer\ndescription: Reviews for security\n---\nCheck every input for injection.\n",
          ".github/chatmodes/coder.chatmode.md": "---\ndescription: Legacy coder\n---\nOld rules.\n",
          ".github/instructions/review.instructions.md": "---\napplyTo: '**/*.ts'\nexcludeAgent: coding-agent\n---\nFlag any use of eval.\n",
          ".github/instructions/coding.instructions.md": '---\nexcludeAgent: "code-review"\n---\nRun the formatter.\n',
          ".claude/rules/naming.md": "---\npaths:\n  - src/**\n---\nUse camelCase.\n",
          ".agents/skills/api-style/SKILL.md": "---\nname: api-style\ndescription: House API style\n---\nBody\n",
          ".github/prompts/release.prompt.md": "---\ndescription: Cut a release\n---\nSteps\n",
          ".github/workflows/copilot-setup-steps.yml": "jobs:\n  copilot-setup-steps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n",
        },
      },
    );
    try {
      const created = await h.runner.submit({ description: "F", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      const context = task.context!;
      assert.deepEqual(context.instructions, [".claude/rules/naming.md", ".github/instructions/coding.instructions.md", ".github/instructions/review.instructions.md"]);
      assert.deepEqual(context.instructionScopes, [
        { path: ".claude/rules/naming.md", applyTo: ["src/**"] },
        { path: ".github/instructions/coding.instructions.md", excludeAgent: "code-review" },
        { path: ".github/instructions/review.instructions.md", applyTo: ["**/*.ts"], excludeAgent: "coding-agent" },
      ]);
      assert.deepEqual(context.skillRoots, [".agents/skills"]);
      assert.deepEqual(
        context.agents?.map((agent) => [agent.name, agent.path]),
        [
          ["coder", ".github/agents/coder.agent.md"],
          ["minimal", ".github/agents/minimal.agent.md"],
          ["tester", ".github/agents/tester.agent.md"],
          ["security-reviewer", ".claude/agents/security-reviewer.md"],
        ],
        "the README, a plain .md file without frontmatter and a legacy chat mode named like a Copilot agent are not profiles",
      );
      const noteOf = (name: string) => context.agents?.find((agent) => agent.name === name)?.note;
      assert.match(noteOf("tester")!, /VS Code only/);
      assert.match(noteOf("minimal")!, /its name fits no hub role/);
      const coderProfile = ".github/agents/coder.agent.md";
      const reviewerProfile = ".claude/agents/security-reviewer.md";
      assert.deepEqual(context.agentProfiles, {
        coder: [coderProfile],
        resolver: [coderProfile],
        "code-reviewer": [reviewerProfile],
        "lead-reviewer": [reviewerProfile],
        "peer-reviewer": [reviewerProfile],
      });
      assert.deepEqual(context.prompts, [{ path: ".github/prompts/release.prompt.md", description: "Cut a release" }]);
      assert.equal(context.setupSteps, ".github/workflows/copilot-setup-steps.yml");
      assert.ok(!context.guides.includes(".github/workflows/copilot-setup-steps.yml"));

      const [coder] = h.driver.specsFor("coder");
      const [reviewer] = h.driver.specsFor("code-reviewer");
      assert.match(coder!.systemPrompt, /agent profile for your role: coder[\s\S]*`api-style`[\s\S]*Always add a changelog entry\./);
      assert.doesNotMatch(coder!.systemPrompt, /Flag any use of eval|Check every input/);
      assert.equal(coder!.excludedInstructions, undefined);
      assert.deepEqual(coder!.skillDirectories, [path.join(coder!.workingDirectory, ".agents/skills")]);
      assert.match(reviewer!.systemPrompt, /agent profile for your role: security-reviewer[\s\S]*Check every input for injection\./);
      assert.match(reviewer!.systemPrompt, /<review_instructions path="\.github\/instructions\/review\.instructions\.md" applyTo="\*\*\/\*\.ts">\nFlag any use of eval\./);
      assert.doesNotMatch(reviewer!.systemPrompt, /Always add a changelog entry/);
      assert.deepEqual(reviewer!.excludedInstructions, [".github/instructions/coding.instructions.md"]);

      const coderPrompt = h.driver.prompts.coder![0]!;
      assert.match(coderPrompt, /loaded automatically; follow them\): `\.claude\/rules\/naming\.md` \(for `src\/\*\*`\), `\.github\/instructions\/coding\.instructions\.md`\n/);
      assert.doesNotMatch(coderPrompt, /review\.instructions\.md/);
      assert.match(coderPrompt, /`security-reviewer` \(`\.claude\/agents\/security-reviewer\.md`\) - Reviews for security/);
      assert.match(coderPrompt, /`\.github\/prompts\/release\.prompt\.md` - Cut a release/);
      assert.match(coderPrompt, /Environment setup for Copilot agents: `\.github\/workflows\/copilot-setup-steps\.yml`/);
      const reviewerPrompt = h.driver.prompts["code-reviewer"]![0]!;
      assert.doesNotMatch(reviewerPrompt, /coding\.instructions\.md|Environment setup/);

      const profilesOf = (role: string) => task.agents?.find((agent) => agent.role === role)?.profiles;
      assert.deepEqual(profilesOf("coder"), [{ name: "coder", path: coderProfile }]);
      assert.deepEqual(profilesOf("code-reviewer"), [{ name: "security-reviewer", path: reviewerProfile }]);
      assert.ok(h.store.recentComm({ taskId: task.id }).some((comm) => comm.to === "coder" && /follows the repository's coder agent profile/.test(comm.text)));
      // The skills a profile uses are required of the agents that follow it.
      assert.match(coder!.systemPrompt, /Repository skill for this task: load `api-style` with the skill tool before you start \(or open `\.agents\/skills\/api-style\/SKILL\.md` with the view tool\)/);
      const coderInfo = task.agents?.find((agent) => agent.role === "coder");
      assert.deepEqual([coderInfo?.repoSkills, coderInfo?.loadedSkills], [["api-style"], ["api-style"]]);
      assert.equal(task.agents?.find((agent) => agent.role === "code-reviewer")?.repoSkills, undefined);
      assert.doesNotMatch(reviewer!.systemPrompt, /Repository skills? for this task/);
    } finally {
      h.cleanup();
    }
  });

  test("agents must load the repository skills the request names: a submission without them goes back once", async () => {
    const h = createHarness(
      {
        coder: [
          steps(
            writeFile("parser.rs", "fn main() {}\n"),
            (spec) => {
              // Neither a skill a sub-agent of the coder loads nor a load that failed counts.
              spec.observer.onToolStart({ id: "sub-1", name: "skill", label: "skill", subAgent: true, skill: "rust-migration" });
              spec.observer.onToolDone({ id: "sub-1", name: "skill", success: true });
              spec.observer.onToolStart({ id: "bad-1", name: "skill", label: "skill", subAgent: false, skill: "rust-migration" });
              spec.observer.onToolDone({ id: "bad-1", name: "skill", success: false, error: "failed" });
            },
            async (spec) => {
              await assert.rejects(
                Promise.resolve(submitWork("migrated")(spec, "")),
                /^Error: Not accepted yet: this task requires the repository skill `rust-migration` and you have not loaded it\. Load it with the skill tool \(or open `\.github\/skills\/rust-migration\/SKILL\.md` with the view tool\)/,
              );
            },
            loadSkill("release-notes"),
            loadSkill("Rust-Migration"),
            submitWork("migrated"),
          ),
        ],
        "code-reviewer": [steps(viewFile(".github/skills/rust-migration/SKILL.md"), submitReview("approve"))],
      },
      { files: REPO_SKILLS },
    );
    try {
      const created = await h.runner.submit({ title: "Parser", description: "Migrate the config parser to Rust", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      const [coder] = h.driver.specsFor("coder");
      assert.match(
        coder!.systemPrompt,
        /- Repository skill for this task: load `rust-migration` with the skill tool before you start \(or open `\.github\/skills\/rust-migration\/SKILL\.md` with the view tool\) and follow it\..* The hub checks that you loaded it before it accepts your result\./,
      );
      assert.doesNotMatch(coder!.systemPrompt, /load `release-notes`/);
      assert.match(h.driver.prompts.coder![0]!, /Repository skills \(load the ones that apply to your work with the skill tool before you start, besides any your rules require\):\n  - `release-notes`/);
      const agentOf = (role: string) => task.agents?.find((agent) => agent.role === role);
      assert.deepEqual([agentOf("coder")?.repoSkills, agentOf("coder")?.loadedSkills], [["rust-migration"], ["release-notes", "rust-migration"]]);
      assert.deepEqual([agentOf("code-reviewer")?.repoSkills, agentOf("code-reviewer")?.loadedSkills], [["rust-migration"], ["rust-migration"]], "reading the SKILL.md loads it too");
      const warnings = (await h.store.readEvents(task.id)).filter((event) => event.type === "warning").map((event) => event.text);
      assert.deepEqual(warnings, ["Coder submitted without loading the repository skill rust-migration; sent it back to load it first."]);
      const comms = h.store.recentComm({ taskId: task.id });
      assert.ok(comms.some((comm) => comm.to === "coder" && comm.kind === "nudge" && /^Load the repository skill rust-migration, check your work against it/.test(comm.text)));
      assert.ok(comms.some((comm) => comm.to === "coder" && comm.kind === "spawn" && /; repository skills it must load: rust-migration/.test(comm.text)));
    } finally {
      h.cleanup();
    }
  });

  test("the manager names the repository skills each team must load; a second submission without them is accepted with a warning", async () => {
    const plan = { stages: ["coding"], rationale: "A code change", instructions: { coding: "Tidy the logging" }, briefing: "log.js holds the logger" };
    const h = createHarness(
      {
        planner: [
          async (spec) => {
            if (spec.submit.kind !== "plan") throw new Error("the planner submits plans");
            await assert.rejects(
              Promise.resolve(spec.submit.onSubmit({ ...plan, skills: { coding: ["rust-best-practices"] } } as never)),
              /skills\.coding: 'rust-best-practices' is not one of the repository's skills \(release-notes, rust-migration\)/,
            );
            await spec.submit.onSubmit({ ...plan, skills: { coding: ["Release-Notes"], testing: ["rust-migration"] } } as never);
          },
        ],
        coder: [
          steps(
            writeFile("log.js", "// tidy\n"),
            async (spec) => {
              await assert.rejects(Promise.resolve(submitWork("tidied")(spec, "")), /requires the repository skill `release-notes`/);
            },
            submitWork("tidied"),
          ),
        ],
        "code-reviewer": [
          steps(
            async (spec) => {
              await assert.rejects(Promise.resolve(submitReview("approve")(spec, "")), /then call `submit_review` again\.$/);
            },
            invokeSkill("Release-Notes"),
            submitReview("approve"),
          ),
        ],
      },
      { files: REPO_SKILLS },
    );
    try {
      const created = await h.runner.submit({ description: "Tidy up the logging", kind: "auto", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.deepEqual(task.plan?.skills, { coding: ["release-notes"] }, "names are the repository's; stages the plan has not are ignored");
      const plannerPrompt = h.driver.prompts.planner![0]!;
      assert.match(plannerPrompt, /Repository skills \(in `submit_plan`, name in `skills` the ones each team's agents must load for this request\):/);
      assert.match(plannerPrompt, /The repository has its own skills \(listed above\)\. Read the description of each one and name in `skills`/);
      assert.match(h.driver.specsFor("coder")[0]!.systemPrompt, /Repository skill for this task: load `release-notes`/);
      const agentOf = (role: string) => task.agents?.find((agent) => agent.role === role);
      assert.deepEqual([agentOf("coder")?.repoSkills, agentOf("coder")?.loadedSkills], [["release-notes"], undefined]);
      assert.deepEqual(agentOf("code-reviewer")?.loadedSkills, ["release-notes"]);
      const warnings = (await h.store.readEvents(task.id)).filter((event) => event.type === "warning").map((event) => event.text);
      assert.deepEqual(warnings, [
        "Coder submitted without loading the repository skill release-notes; sent it back to load it first.",
        "Coder still did not load the repository skill release-notes; accepted its submission anyway.",
        "Code reviewer submitted without loading the repository skill release-notes; sent it back to load it first.",
      ]);
    } finally {
      h.cleanup();
    }
  });

  const VM_AGENT = {
    "AGENTS.md": "# VM agent rules\n",
    ".github/skills/vm-retry/SKILL.md": "---\nname: vm-retry\ndescription: How the VM agent retries calls\n---\nBack off exponentially.\n",
    ".github/skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: The VM agent's release notes\n---\nBody\n",
  };

  test("a task whose request names another registered repository: its agents read it and load its skills, and must load the ones the request names", async () => {
    let other = "";
    const otherSkill = () => path.join(other, ".github", "skills", "vm-retry", "SKILL.md");
    const h = createHarness(
      {
        coder: [
          steps(
            writeFile("retry.js", "export const retries = 3;\n"),
            async (spec) => {
              await assert.rejects(
                Promise.resolve(submitWork("ported")(spec, "")),
                new RegExp(`requires the repository skill \`vm-retry\` and you have not loaded it\\. Load it with the skill tool \\(or open \`${literally(otherSkill())}\` with the view tool\\)`),
              );
            },
            (spec, prompt) => viewFile(otherSkill())(spec, prompt),
            // The related repository's release-notes is shadowed by the task's own: reading it loads nothing the hub tracks.
            (spec, prompt) => viewFile(path.join(other, ".github", "skills", "release-notes", "SKILL.md"))(spec, prompt),
            submitWork("ported"),
          ),
        ],
        "code-reviewer": [steps(loadSkill("VM-Retry"), submitReview("approve"))],
      },
      { files: { ".github/skills/release-notes/SKILL.md": REPO_SKILLS[".github/skills/release-notes/SKILL.md"] } },
    );
    try {
      other = registerRepo(h, "vm-agent", VM_AGENT);
      const created = await h.runner.submit({ title: "Retries", description: `Port the VM retry policy from ${other} to retry.js`, kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed", String(task.error));
      const [related] = task.context?.related ?? [];
      assert.deepEqual([task.context?.related?.length, related?.repoId, related?.reason, related?.match, related?.ref, related?.sha], [1, "vm-agent", "request", other, "main", git(other, "rev-parse", "HEAD")]);
      assert.deepEqual(related?.context.instructions, ["AGENTS.md"]);
      assert.deepEqual(related?.context.skills.map((skill) => skill.name), ["release-notes", "vm-retry"]);

      const [coder] = h.driver.specsFor("coder");
      assert.deepEqual(coder!.skillDirectories, [path.join(coder!.workingDirectory, ".github/skills"), path.join(other, ".github", "skills")], "after the task's own");
      assert.deepEqual(coder!.readRoots, [other]);
      const system = coder!.systemPrompt;
      assert.match(system, new RegExp(`\\n## Related repository: vm-agent\\n\\nThe task concerns this repository besides its own: the request names it \\(as “${literally(other)}”\\)\\. It is the user's checkout at \`${literally(other)}\` \\(branch \`main\`, commit [0-9a-f]{10}\\)\\.`));
      assert.match(system, /\n- Instruction files \(not loaded for you, as they are written for its code; read the ones that apply\): `AGENTS\.md`\n/);
      assert.match(system, /\n  - `vm-retry` - How the VM agent retries calls(\n|$)/);
      assert.match(system, new RegExp(`\\n  - \`release-notes\` - The VM agent's release notes \\(another skill has this name here: read \`${literally(path.join(other, ".github", "skills", "release-notes", "SKILL.md"))}\` with the view tool instead\\)`));
      assert.match(system, new RegExp(`- Repository skill for this task: load \`vm-retry\` \\(from the related repository vm-agent\\) with the skill tool before you start \\(or open \`${literally(otherSkill())}\` with the view tool\\)`));
      // Its agents may read the related repository, never write to it.
      const ask = (request: { kind: string; path?: string; fileName?: string }) =>
        evaluatePermission(request, { readOnly: false, workingDirectory: coder!.workingDirectory, readRoots: [...coder!.skillDirectories, ...(coder!.readRoots ?? [])] });
      assert.deepEqual(ask({ kind: "read", path: path.join(other, "src", "retry.rs") }), { kind: "approve-once" });
      assert.equal(ask({ kind: "write", fileName: path.join(other, "src", "retry.rs") }).kind, "reject");

      const agentOf = (role: string) => task.agents?.find((agent) => agent.role === role);
      assert.deepEqual([agentOf("coder")?.repoSkills, agentOf("coder")?.loadedSkills, agentOf("coder")?.relatedSkills], [["vm-retry"], ["vm-retry"], { "vm-retry": "vm-agent" }], "reading its SKILL.md loads it");
      assert.deepEqual([agentOf("code-reviewer")?.loadedSkills, agentOf("code-reviewer")?.relatedSkills], [["vm-retry"], { "vm-retry": "vm-agent" }]);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.text === `Related repository vm-agent: the request names it (as “${other}”); 1 instruction file(s) · 2 repo skill(s)`));
      assert.ok(h.store.recentComm({ taskId: task.id }).some((comm) => comm.to === "coder" && comm.kind === "spawn" && /; may read the related repository vm-agent and load its skills/.test(comm.text)));
    } finally {
      h.cleanup();
    }
  });

  test("the manager names a related repository the request does not: the agents it starts from then on get it", async () => {
    const plan = { stages: ["coding"], rationale: "A code change", instructions: { coding: "Make the client retry" }, briefing: "client.js calls the VM agent" };
    let other = "";
    let infra = "";
    const h = createHarness({
      planner: [
        async (spec, prompt) => {
          if (spec.submit.kind !== "plan") throw new Error("the planner submits plans");
          assert.match(prompt, new RegExp(`\\n## Other repositories in the hub\\n\\nBesides the task's repository, the user registered these repositories in the hub:\\n- \`vm-agent\` at \`${literally(other)}\`\\n- \`infra-tools\` at `));
          await assert.rejects(Promise.resolve(spec.submit.onSubmit({ ...plan, related_repos: ["infra"] } as never)), /related_repos: 'infra' is not one of the other repositories registered in the hub \(vm-agent, infra-tools\)/);
          await spec.submit.onSubmit({ ...plan, related_repos: ["VM-Agent"], skills: { coding: ["vm-retry"] } } as never);
        },
        // Re-planning for a change request, the manager relates one more.
        async (spec, prompt) => {
          if (spec.submit.kind !== "plan") throw new Error("the planner submits plans");
          assert.match(prompt, /\n## Other repositories in the hub\n\nBesides the task's repository, the user registered these repositories in the hub:\n- `infra-tools` at [^\n]+\nWhen the request concerns/, "not the ones the task has");
          await spec.submit.onSubmit({ stages: ["coding"], change_stage: "coding", rationale: "Log the retries", instructions: {}, related_repos: ["infra-tools"] } as never);
        },
      ],
      coder: [steps(loadSkill("vm-retry"), writeFile("client.js", "// retries\n"), submitWork("Retries"))],
      resolver: [steps(loadSkill("vm-retry"), writeFile("client.js", "// retries, logged\n"), submitWork("Logs each retry", [{ comment_id: "U1", status: "addressed", note: "Logged" }]))],
      "code-reviewer": [steps(loadSkill("vm-retry"), submitReview("approve")), steps(loadSkill("vm-retry"), submitReview("approve"))],
    });
    try {
      other = registerRepo(h, "vm-agent", VM_AGENT);
      infra = registerRepo(h, "infra-tools", { "README.md": "# Infra tools\n" });
      const created = await h.runner.submit({ description: "Make the client retry like the service does", kind: "auto", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed", String(task.error));
      assert.deepEqual([task.plan?.relatedRepos, task.plan?.skills], [["vm-agent"], { coding: ["vm-retry"] }]);
      assert.deepEqual(task.context?.related?.map((related) => [related.repoId, related.reason]), [["vm-agent", "manager"]]);
      assert.equal(h.driver.specsFor("planner")[0]!.readRoots, undefined, "the planner started before");
      const [coder] = h.driver.specsFor("coder");
      assert.deepEqual(coder!.readRoots, [other]);
      assert.match(coder!.systemPrompt, /\n## Related repository: vm-agent\n\nThe task concerns this repository besides its own: the manager named it\./);
      assert.deepEqual(task.agents?.find((agent) => agent.role === "coder")?.loadedSkills, ["vm-retry"]);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.text === "Related repository vm-agent: the manager named it; 1 instruction file(s) · 2 repo skill(s)"));

      // The task runs again for a change request: the manager's choice is kept (read afresh), and its re-plan adds one.
      h.runner.requestChanges(task.id, { request: "Log each retry" });
      await h.runner.idle();
      assert.equal(task.status, "completed", String(task.error));
      assert.deepEqual(task.plan?.relatedRepos, ["vm-agent", "infra-tools"]);
      assert.deepEqual(task.context?.related?.map((related) => [related.repoId, related.reason]), [["vm-agent", "manager"], ["infra-tools", "manager"]]);
      assert.deepEqual(h.driver.specsFor("resolver")[0]!.readRoots, [other, infra]);
      const again = (await h.store.readEvents(task.id)).filter((event) => event.text.startsWith("Related repository vm-agent: the manager named it"));
      assert.equal(again.length, 2);
    } finally {
      h.cleanup();
    }
  });

  test("detects the technologies, their best-practice skills and folder-level instructions", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-context-"));
    try {
      git(root, "init", "-q", "-b", "main");
      const files = {
        "CMakeLists.txt": "project(native)\nenable_testing()\nadd_test(NAME unit COMMAND unit)\n",
        "src/main.cpp": "int main() { return 0; }\n",
        "src/AGENTS.md": "# Native code rules\n",
        "tools/build.ps1": "Write-Output build\n",
      };
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
      }
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "initial");
      const context = await discoverContext(root, git(root, "rev-parse", "HEAD"));
      assert.deepEqual(context.stack, ["C/C++", "PowerShell"]);
      assert.deepEqual(context.techSkills, ["cpp-best-practices", "powershell-best-practices"]);
      assert.deepEqual(context.validation, ["cmake -S . -B build", "cmake --build build", "ctest --test-dir build --output-on-failure"]);
      assert.deepEqual(context.instructions, ["src/AGENTS.md"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test("finds the coding standards the code reviewer's profile names, the instruction files it loads and the checks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-context-"));
    try {
      git(root, "init", "-q", "-b", "main");
      const files = {
        ".github/agents/code-reviewer.agent.md": "---\nname: code-reviewer\ndescription: Reviews code\nskills: [review-principles]\n---\nRead `naming-rules` and docs/contracts.yml before commenting.\n",
        ".github/skills/review-principles/SKILL.md": "---\nname: review-principles\ndescription: Review principles\n---\n# Principles\n",
        ".github/skills/naming-rules/SKILL.md": "---\nname: naming-rules\ndescription: Naming\n---\n# Naming\n",
        "docs/contracts.yml": "# Contracts\nitems: []\n",
        ".github/instructions/review.instructions.md": "---\napplyTo: '**'\nexcludeAgent: coding-agent\n---\nCheck errors.\n",
        ".github/instructions/style.instructions.md": "---\nexcludeAgent: code-review\n---\nUse tabs.\n",
        "CODING_STANDARDS.md": "# Standards\n",
        ".editorconfig": "root = true\n",
      };
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
      }
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "initial");
      const sha = git(root, "rev-parse", "HEAD");
      const context = await discoverContext(root, sha);
      assert.deepEqual(context.guides, ["CODING_STANDARDS.md"]);
      const standards = context.standards!;
      assert.deepEqual(
        [standards.source, standards.via, standards.locations.map((location) => location.path), standards.reviewerInstructions, standards.checks],
        [
          "reviewer-profile",
          [".github/agents/code-reviewer.agent.md"],
          [".github/skills/review-principles/SKILL.md", ".github/skills/naming-rules/SKILL.md", "docs/contracts.yml"],
          [".github/instructions/review.instructions.md"],
          { configs: [".editorconfig"], pipelines: [] },
        ],
      );
      // The hub's setting for the repository comes before what the profile names.
      const configured = await discoverContext(root, sha, { standards: ["docs/"] });
      assert.deepEqual([configured.standards?.source, configured.standards?.locations], ["hub-config", [{ path: "docs", kind: "folder", exists: true }]]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("design workflows", () => {
  test("design task: designer and reviewer iterate to a finalized, committed document", async () => {
    let docPath = "";
    const h = createHarness({
      designer: [
        steps((spec, prompt) => {
          docPath = designPathFrom(prompt);
          assert.ok(fs.existsSync(path.join(spec.workingDirectory, path.dirname(docPath))), "design folder is pre-created");
          return writeFile(docPath, "# Design v1\n")(spec, prompt);
        }, submitWork("v1")),
        steps((spec, prompt) => writeFile(docPath, "# Design v2\n\n## Risks\nNone.\n")(spec, prompt), submitWork("v2", [
          { comment_id: "D1", status: "addressed", note: "Added risks" },
        ])),
      ],
      "design-reviewer": [submitReview("request_changes", [{ severity: "major", body: "Add a risks section" }]), submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Design a cache", kind: "design", repoId: "sample", title: "Cache design" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(docPath, "docs/designs/t-001-cache-design.md");
      assert.equal(task.result?.designDocPath, docPath);
      assert.match(git(h.repoPath, "show", `${task.branch}:${docPath}`), /## Risks/);
      assert.equal(branchHead(h.repoPath, `${task.branch}--designer`), branchHead(h.repoPath, task.branch!));
      assert.deepEqual(task.stages[0]!.rounds.map((round) => round.author!.role), ["designer", "designer"]);
      assert.equal((await h.runner.document(task.id, 1)).content, "# Design v1\n");
      assert.match((await h.runner.document(task.id)).content ?? "", /Design v2/);
      // The re-review shows the document diff between rounds.
      assert.match(h.driver.prompts["design-reviewer"]![1]!, /\+## Risks/);
    } finally {
      h.cleanup();
    }
  });

  test("design -> coding: the coder starts from the approved design on its own branch", async () => {
    let docPath = "";
    const h = createHarness({
      designer: [
        steps((spec, prompt) => {
          docPath = designPathFrom(prompt);
          return writeFile(docPath, "# Plan\nCreate impl.txt\n")(spec, prompt);
        }, submitWork("plan")),
      ],
      "design-reviewer": [submitReview("approve")],
      coder: [
        steps((spec) => {
          assert.ok(fs.existsSync(path.join(spec.workingDirectory, docPath)), "approved design is in the coder's checkout");
        }, writeFile("impl.txt", "done\n"), submitWork("implemented")),
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Plan and build", kind: "design-coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.deepEqual(task.stages.map((stage) => stage.status), ["approved", "approved"]);
      assert.equal(task.result?.commits, 2);
      assert.deepEqual((task.agents ?? []).map((agent) => agent.role), ["designer", "design-reviewer", "coder", "code-reviewer"]);
      const coderPrompt = h.driver.prompts.coder![0]!;
      assert.match(coderPrompt, /## Approved design/);
      assert.match(coderPrompt, /Create impl\.txt/);
      assert.ok(coderPrompt.includes(docPath));
    } finally {
      h.cleanup();
    }
  });

  test("design submissions are rejected until the document exists", async () => {
    let rejection: Error | undefined;
    const h = createHarness({
      designer: [
        async (spec, prompt) => {
          if (spec.submit.kind !== "work") throw new Error("unexpected");
          try {
            await spec.submit.onSubmit({ summary: "forgot the file" });
          } catch (error) {
            rejection = error as Error;
          }
          await writeFile(designPathFrom(prompt), "# Doc\n")(spec, prompt);
          await spec.submit.onSubmit({ summary: "wrote the file" });
        },
      ],
      "design-reviewer": [submitReview("approve")],
    });
    try {
      await h.runner.submit({ description: "Doc", kind: "design", repoId: "sample" });
      await h.runner.idle();
      assert.match(rejection?.message ?? "", /is missing or empty/);
      assert.equal(h.store.tasks[0]!.result?.approved, true);
    } finally {
      h.cleanup();
    }
  });

  test("where the repository's ignore rules reach, the stage's documents are committed; the author decides on its other files", async () => {
    let docPath = "";
    let reminder: Error | undefined;
    const summary = "Add the app and its pipeline\n\n| Comment | Disposition |\n| --- | --- |\n| C0 | none open |";
    const h = createHarness(
      {
        designer: [
          steps(
            (spec, prompt) => {
              docPath = designPathFrom(prompt);
              // Written by a command, which the hub does not see: the stage's document goes in all the same.
              fs.writeFileSync(path.join(spec.workingDirectory, docPath), "# Plan\nAdd a pipeline\n");
            },
            (spec, prompt) => writeFile(path.posix.join(path.posix.dirname(docPath), "pipeline-notes.md"), "# Notes\n")(spec, prompt),
            submitWork("plan"),
          ),
        ],
        "design-reviewer": [
          steps((spec) => {
            assert.equal(fs.readFileSync(path.join(spec.workingDirectory, docPath), "utf8").replace(/\r\n/g, "\n"), "# Plan\nAdd a pipeline\n", "the reviewer's checkout has the design");
          }, submitReview("approve")),
        ],
        coder: [
          async (spec, prompt) => {
            await writeFile("src/app.js", "export const app = 1;\n")(spec, prompt);
            await writeFile(".pipelines/jobs.yml", "jobs: []\n")(spec, prompt);
            await writeFile(".env", "TOKEN=local\n")(spec, prompt);
            // Output a command writes (not a file tool) is not the author's to decide on.
            fs.mkdirSync(path.join(spec.workingDirectory, "out"), { recursive: true });
            fs.writeFileSync(path.join(spec.workingDirectory, "out", "build.log"), "ok\n");
            try {
              await submitWork(summary)(spec, prompt);
            } catch (error) {
              reminder = error as Error;
            }
            // The pipeline belongs in the change; the .env file stays on this machine.
            git(spec.workingDirectory, "add", "-f", "--", ".pipelines/jobs.yml");
            await submitWork(summary)(spec, prompt);
          },
        ],
        "code-reviewer": [
          steps((spec) => {
            assert.ok(fs.existsSync(path.join(spec.workingDirectory, ".pipelines", "jobs.yml")), "the reviewer's checkout has the pipeline");
            assert.ok(!fs.existsSync(path.join(spec.workingDirectory, ".env")), "local files stay out");
            assert.ok(!fs.existsSync(path.join(spec.workingDirectory, "out", "build.log")), "build output stays out");
          }, submitReview("approve")),
        ],
      },
      // Like a repository that ignores every top-level folder but src/, and local settings.
      { files: { ".gitignore": "/*/\n!src/\n.env\n" } },
    );
    try {
      const created = await h.runner.submit({ description: "Plan and build", kind: "design-coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      const notes = path.posix.join(path.posix.dirname(docPath), "pipeline-notes.md");
      const committed = git(h.repoPath, "ls-tree", "-r", "--name-only", task.branch!).split(/\r?\n/);
      for (const file of [docPath, notes, ".pipelines/jobs.yml", "src/app.js"]) assert.ok(committed.includes(file), `${file} is on the task branch`);
      assert.ok(!committed.includes(".env") && !committed.some((file) => file.startsWith("out/")));
      assert.match(reminder?.message ?? "", /the repository's ignore rules exclude 2 files you wrote, so they would be left out of your commit .*: `\.pipelines\/jobs\.yml`, `\.env`\. Stage the ones that belong in the change with `git add -f -- <path>`/);
      const [design, coding] = task.stages;
      assert.deepEqual(design!.rounds[0]!.author!.ignoredFiles, [docPath, notes]);
      assert.equal(coding!.rounds[0]!.author!.ignoredFiles, undefined, "the coder staged its pipeline itself");
      const warnings = (await h.store.readEvents(task.id)).filter((event) => event.type === "warning").map((event) => event.text);
      assert.ok(warnings.some((text) => text.startsWith("The repository's ignore rules exclude 2 documents the designer wrote; committed them anyway")), warnings.join("\n"));
      assert.ok(warnings.some((text) => text.startsWith("Left out of the commit, as the repository's ignore rules exclude it: .env, written by the coder.")), warnings.join("\n"));
      assert.match(h.driver.prompts["design-reviewer"]![0]!, /The repository's ignore rules exclude 2 files the author wrote \(`[^`]+\.md`, `[^`]+pipeline-notes\.md`\); the hub committed them so that you review the whole change/);
      // The round's commit message carries the author's summary, so a reviewer's request about it can be answered.
      assert.match(git(h.repoPath, "log", "-1", "--format=%B", task.branch!), /\| C0 \| none open \|\n\nAuthor agent: Coder/);
    } finally {
      h.cleanup();
    }
  });
});

describe("HTML documents", () => {
  const templates = loadDocTemplates(TEMPLATES_DIR);

  test("design: the hub seeds the light HTML template and rejects it until every placeholder is filled", async () => {
    let docPath = "";
    const rejections: string[] = [];
    const h = createHarness(
      {
        designer: [
          async (spec, prompt) => {
            if (spec.submit.kind !== "work") throw new Error("unexpected");
            docPath = designPathFrom(prompt);
            const file = path.join(spec.workingDirectory, docPath);
            const seeded = fs.readFileSync(file, "utf8");
            assert.match(seeded, /<h1>Cache &amp; queue design<\/h1>/);
            assert.match(seeded, /data-placeholder/);
            assert.match(prompt, /light-themed HTML template/);
            for (const content of [seeded, seeded.replace("<p data-placeholder>", "<p>")]) {
              fs.writeFileSync(file, content);
              await Promise.resolve(spec.submit.onSubmit({ summary: "too early" })).catch((error: Error) => rejections.push(error.message));
            }
            fs.writeFileSync(file, seeded.replaceAll(" data-placeholder", "").replace("</h1>", "</h1>\n<p>Filled in.</p>"));
            await spec.submit.onSubmit({ summary: "Filled in the design" });
          },
        ],
        "design-reviewer": [submitReview("approve")],
      },
      { settings: { docFormat: "html" }, docTemplates: templates },
    );
    try {
      const created = await h.runner.submit({ description: "Design it", kind: "design", repoId: "sample", title: "Cache & queue design" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(docPath, "docs/designs/t-001-cache-queue-design.html");
      assert.match(rejections[0]!, /unmodified template/);
      assert.match(rejections[1]!, /template placeholder elements/);
      assert.equal(rejections.length, 2);
      assert.equal(task.stages[0]!.docFormat, "html");
      assert.equal(task.result?.docPath, docPath);
      assert.equal(task.result?.docFormat, "html");
      const doc = await h.runner.document(task.id);
      assert.equal(doc.format, "html");
      assert.deepEqual(doc.rounds, [1]);
      assert.match(doc.content ?? "", /Filled in\./);
      assert.ok(fs.existsSync(path.join(h.store.taskDir(task.id), "doc-r1.html")));
      assert.match(git(h.repoPath, "show", `${task.branch}:${docPath}`), /Filled in\./);
      const reviewerPrompt = h.driver.prompts["design-reviewer"]![0]!;
      assert.match(reviewerPrompt, /light-themed HTML page/);
      assert.match(reviewerPrompt, /template styles omitted/);
      assert.doesNotMatch(reviewerPrompt, /--blue-soft/);
      assert.match(h.driver.specsFor("designer")[0]!.systemPrompt, /data-placeholder/);
    } finally {
      h.cleanup();
    }
  });

  test("document task: technical writer and doc reviewer iterate on an HTML document", async () => {
    let docPath = "";
    const fill = (extra: string): Step => (spec) => {
      const file = path.join(spec.workingDirectory, docPath);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll(" data-placeholder", "").replace("</h1>", `</h1>\n${extra}`));
    };
    const h = createHarness(
      {
        writer: [
          steps((_spec, prompt) => {
            docPath = designPathFrom(prompt);
          }, fill("<p>Quick start</p>"), submitWork("Wrote the guide")),
          steps(fill("<p>Troubleshooting</p>"), submitWork("Added troubleshooting", [{ comment_id: "W1", status: "addressed", note: "Added" }])),
        ],
        "doc-reviewer": [submitReview("request_changes", [{ severity: "major", body: "Add troubleshooting" }]), submitReview("approve")],
      },
      { settings: { docFormat: "html", documentDir: "docs/guides" }, docTemplates: templates },
    );
    try {
      const created = await h.runner.submit({ description: "Write an onboarding guide", kind: "document", repoId: "sample", title: "Onboarding guide" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(docPath, "docs/guides/t-001-onboarding-guide.html");
      assert.deepEqual(task.stages.map((stage) => stage.kind), ["document"]);
      assert.deepEqual((task.agents ?? []).map((agent) => agent.role), ["writer", "doc-reviewer"]);
      assert.equal(task.stages[0]!.rounds[0]!.review!.comments[0]!.id, "W1");
      assert.equal(task.stages[0]!.rounds[0]!.review!.comments[0]!.status, "addressed");
      assert.equal(branchHead(h.repoPath, `${task.branch}--writer`), branchHead(h.repoPath, task.branch!));
      const shown = git(h.repoPath, "show", `${task.branch}:${docPath}`);
      assert.match(shown, /Quick start/);
      assert.match(shown, /Troubleshooting<\/p>/);
      assert.match(h.driver.specsFor("writer")[0]!.systemPrompt, /TECHNICAL WRITER/);
      assert.match(h.driver.specsFor("doc-reviewer")[0]!.systemPrompt, /DOCUMENTATION REVIEWER/);
      assert.match(h.driver.prompts.writer![1]!, /Update the document `docs\/guides\/t-001-onboarding-guide\.html`/);
    } finally {
      h.cleanup();
    }
  });

  test("the document viewer serves a sandboxed page that loads only the hub's local Mermaid scripts", async () => {
    const h = createHarness(
      {
        designer: [
          steps((spec, prompt) => {
            const file = path.join(spec.workingDirectory, designPathFrom(prompt));
            fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll(" data-placeholder", ""));
          }, submitWork("done")),
        ],
        "design-reviewer": [submitReview("approve")],
      },
      { settings: { docFormat: "html" }, docTemplates: templates },
    );
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const server = createHttpServer({
      host: "127.0.0.1",
      port,
      publicDir: path.join(import.meta.dirname, "..", "public"),
      router: createApiRouter({
        store: h.store,
        bus: h.bus,
        runner: h.runner,
        copilot: {} as CopilotService,
        repos: {} as RepoService,
        todos: new TodoService(h.store, h.bus, h.runner),
        sync: new DataSync({ store: h.store, bus: h.bus, runner: h.runner, todos: new TodoService(h.store, h.bus, h.runner), build: { version: "test", commit: null } }),
        chats: {} as ChatService,
        build: { version: "test", commit: null, ui: "test" },
      }),
    });
    try {
      const created = await h.runner.submit({ description: "Design", kind: "design", repoId: "sample" });
      await h.runner.idle();
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${port}`;
      const response = await fetch(`${origin}/api/tasks/${created.id}/doc/view`);
      assert.equal(response.status, 200);
      const csp = response.headers.get("content-security-policy") ?? "";
      assert.match(csp, /sandbox allow-scripts/);
      assert.ok(csp.includes(`script-src ${origin};`), csp);
      assert.ok(csp.includes(`frame-ancestors ${origin};`), csp);
      assert.equal(response.headers.get("x-frame-options"), null);
      const html = await response.text();
      assert.doesNotMatch(html, /cdn\.jsdelivr/);
      assert.match(html, /<script src="\/vendor\/mermaid\.min\.js"><\/script>\n<script src="\/lib\/doc-viewer\.js"><\/script>\n<\/body>/);
      const vendor = await fetch(`${origin}/lib/doc-viewer.js`);
      assert.equal(vendor.status, 200);
    } finally {
      server.close();
      h.cleanup();
    }
  });
});

describe("manager", () => {
  test("logs its communication with sub-agents: spawn, assign, submit, relay, verdict, release", async () => {
    const h = createHarness({
      coder: [steps(writeFile("a.txt", "a\n"), submitWork("Add a"))],
      resolver: [steps(writeFile("a.txt", "b\n"), submitWork("Use b", [{ comment_id: "C1", status: "addressed", note: "Done" }]))],
      "code-reviewer": [submitReview("request_changes", [{ severity: "minor", body: "Use b" }]), submitReview("approve")],
    });
    const streamed: string[] = [];
    h.bus.onGlobal((message) => {
      if (message.type === "comm") streamed.push(message.entry.kind);
    });
    try {
      const created = await h.runner.submit({ description: "Add a", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const log = h.store.recentComm({ taskId: created.id });
      const flow = log.map((entry) => `${entry.from}>${entry.to}:${entry.kind}`);
      assert.deepEqual(flow.filter((step) => !step.endsWith(":lifecycle")), [
        "manager>coder:spawn",
        "manager>coder:assign",
        "coder>manager:submit",
        "manager>code-reviewer:spawn",
        "manager>code-reviewer:relay",
        "code-reviewer>manager:verdict",
        "manager>resolver:spawn",
        "manager>resolver:assign",
        "resolver>manager:submit",
        "manager>code-reviewer:relay",
        "code-reviewer>manager:verdict",
        "manager>coder:release",
        "manager>code-reviewer:release",
        "manager>resolver:release",
      ]);
      assert.equal(flow[0], "user>manager:lifecycle");
      assert.equal(flow.at(-1), "manager>user:lifecycle");
      assert.match(log.at(-1)!.text, /Completed: approved/);
      assert.match(log.find((entry) => entry.kind === "verdict")!.text, /Requested changes: 1 comment \(1 minor\)/);
      assert.match(log.find((entry) => entry.from === "resolver")!.text, /1 addressed, 0 declined/);
      assert.deepEqual(log.map((entry) => entry.seq), [...log.map((entry) => entry.seq)].sort((a, b) => a - b));
      assert.equal(streamed.length, log.length);
      const overview = h.runner.overview();
      assert.equal(overview.online, true);
      assert.equal(overview.running, 0);
      assert.equal(overview.comm.length, log.length);
    } finally {
      h.cleanup();
    }
  });

  test("checks in on an agent that has been silent for too long", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = createHarness({
      coder: [steps(async () => gate, writeFile("x.txt", "x\n"), submitWork("x"))],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Slow work", kind: "coding", repoId: "sample" });
      await waitFor(() => h.store.getTask(created.id)?.agents?.some((agent) => agent.role === "coder" && agent.status === "working") ?? false);
      h.runner.checkOnAgents(Date.now() + 6 * 60_000);
      h.runner.checkOnAgents(Date.now() + 7 * 60_000);
      const checkIns = h.store.recentComm({ taskId: created.id }).filter((entry) => entry.kind === "monitor");
      assert.equal(checkIns.length, 1, "one check-in per silent period");
      assert.equal(checkIns[0]!.to, "coder");
      assert.match(checkIns[0]!.text, /no new activity for 6 min/);
      assert.match(checkIns[0]!.text, /recovers agents that stay silent for 15 min/);
      assert.ok(h.runner.overview().lastCheckAt);
      release();
      await h.runner.idle();
      assert.equal(h.store.getTask(created.id)!.status, "completed");
    } finally {
      release();
      h.cleanup();
    }
  });

  test("recovers a stuck agent: interrupts its turn and has it continue in the same session", async () => {
    const h = createHarness({
      coder: [
        hang,
        steps((_spec, prompt) => {
          assert.match(prompt, /The manager interrupted your previous turn because it stopped making progress: no activity for 16 min\./);
          assert.match(prompt, /Then finish by calling `submit_work`/);
        }, writeFile("s.txt", "s\n"), submitWork("Finished after the interrupt")),
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Gets stuck once", kind: "coding", repoId: "sample" });
      await waitFor(() => h.driver.prompts.coder?.length === 1);
      h.runner.checkOnAgents(Date.now() + 16 * 60_000);
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(h.driver.specsFor("coder").length, 1, "the same session continues");
      assert.equal(h.driver.prompts.coder!.length, 2);
      assert.equal(task.agents!.find((agent) => agent.role === "coder")!.recoveries, 1);
      const recoveries = h.store.recentComm({ taskId: task.id }).filter((entry) => entry.kind === "recover");
      assert.equal(recoveries.length, 1);
      assert.equal(recoveries[0]!.from, "manager");
      assert.equal(recoveries[0]!.to, "coder");
      assert.match(recoveries[0]!.text, /^No progress: no activity for 16 min\. Interrupted the turn; continue without repeating what hung \(recovery 1 of 3\)$/);
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => event.type === "warning" && /Coder stopped making progress/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });

  test("kills and restarts an agent that stays stuck; the fresh session gets the full assignment and keeps the work", async () => {
    const h = createHarness({
      coder: [
        steps(writeFile("partial.txt", "half done\n"), hang),
        hang,
        steps((spec, prompt) => {
          assert.match(prompt, /^## Note from the manager: you replace a stuck session/);
          assert.match(prompt, /stopped making progress \(no activity for 16 min\)/);
          assert.match(prompt, /run `git status` and `git diff` first/);
          assert.match(prompt, /## Request\n\nRestart me/, "the replacement gets the full assignment");
          assert.equal(fs.readFileSync(path.join(spec.workingDirectory, "partial.txt"), "utf8"), "half done\n", "the stuck session's changes are kept");
        }, writeFile("done.txt", "done\n"), submitWork("Finished in a fresh session")),
      ],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Restart me", kind: "coding", repoId: "sample" });
      await waitFor(() => h.driver.prompts.coder?.length === 1);
      h.runner.checkOnAgents(Date.now() + 16 * 60_000);
      await waitFor(() => h.driver.prompts.coder?.length === 2);
      h.runner.checkOnAgents(Date.now() + 16 * 60_000);
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(h.driver.specsFor("coder").length, 2, "a fresh session replaced the stuck one");
      const [stuck, fresh] = task.sessions.filter((session) => session.role === "coder");
      assert.ok(h.driver.disposed.includes(stuck!.sessionId), "the stuck session was killed");
      assert.equal(task.agents!.find((agent) => agent.role === "coder")!.sessionId, fresh!.sessionId);
      assert.equal(task.agents!.find((agent) => agent.role === "coder")!.recoveries, 2);
      assert.match(git(h.repoPath, "show", `${task.branch}:partial.txt`), /half done/);
      assert.match(git(h.repoPath, "show", `${task.branch}:done.txt`), /done/);
      const toCoder = h.store.recentComm({ taskId: task.id }).filter((entry) => entry.to === "coder").map((entry) => `${entry.kind}: ${entry.text}`);
      assert.ok(toCoder.some((text) => /^recover: No progress: no activity for 16 min\. Killing the session and restarting the agent \(recovery 2 of 3\)$/.test(text)), toCoder.join("\n"));
      assert.ok(toCoder.some((text) => /^spawn: Started a fresh coder session on fake-author.*replaces the stuck session/.test(text)), toCoder.join("\n"));
    } finally {
      h.cleanup();
    }
  });

  test("restarts an agent whose session fails, and fails the task once the recoveries are used up", async () => {
    const crash: Step = () => {
      throw new Error("Session disconnected while waiting for a response");
    };
    const h = createHarness({
      coder: [crash, steps(writeFile("c.txt", "c\n"), submitWork("Recovered from a crash")), crash, crash, crash, crash],
      "code-reviewer": [submitReview("approve")],
    });
    try {
      const first = await h.runner.submit({ description: "Crashes once", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      assert.equal(h.store.getTask(first.id)!.status, "completed");
      assert.equal(h.driver.specsFor("coder").length, 2, "the failed session was replaced without waiting for the monitor");
      assert.match(h.driver.prompts.coder![1]!, /stopped making progress \(its session failed: Session disconnected while waiting for a response\)/);

      const second = await h.runner.submit({ description: "Keeps crashing", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(second.id)!;
      assert.equal(task.status, "failed");
      assert.match(task.error ?? "", /^Coder could not be recovered after 3 attempts; last problem: its session failed: Session disconnected/);
      assert.match(task.error ?? "", /Retry the task to resume from the last completed step/);
      assert.equal(h.driver.specsFor("coder").length, 2 + 4, "one session plus three replacements");
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.kind === "recover" && /^Gave up: Coder could not be recovered/.test(entry.text)));
    } finally {
      h.cleanup();
    }
  });

  test("a turn past the turn timeout is stopped and continued; an agent that already submitted is not re-prompted", async () => {
    const h = createHarness({
      coder: [
        () => {
          throw new TurnTimeoutError(90 * 60_000);
        },
        steps((_spec, prompt) => {
          assert.match(prompt, /stopped making progress: the turn ran longer than the 90-minute turn timeout\./);
        }, writeFile("t.txt", "t\n"), submitWork("Wrapped up")),
      ],
      "code-reviewer": [steps(submitReview("approve"), hang)],
    });
    try {
      const created = await h.runner.submit({ description: "Long turn", kind: "coding", repoId: "sample" });
      await waitFor(() => h.driver.prompts["code-reviewer"]?.length === 1);
      h.runner.checkOnAgents(Date.now() + 16 * 60_000);
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(h.driver.specsFor("coder").length, 1, "a timed-out turn continues in the same session");
      assert.equal(task.agents!.find((agent) => agent.role === "coder")!.recoveries, 1);
      assert.equal(h.driver.prompts["code-reviewer"]!.length, 1, "the reviewer had submitted its verdict, so it is not prompted again");
      assert.equal(task.agents!.find((agent) => agent.role === "code-reviewer")!.recoveries, undefined);
    } finally {
      h.cleanup();
    }
  });

  test("resumes tasks interrupted by a hub restart once signed in", async () => {
    const h = createHarness(
      {
        coder: [steps(writeFile("r.txt", "r\n"), submitWork("resumed work"))],
        "code-reviewer": [submitReview("approve")],
      },
      { ready: false },
    );
    try {
      const created = await h.runner.submit({ description: "Resume me", kind: "coding", repoId: "sample" });
      const disabled = await h.runner.submit({ description: "Leave me", kind: "coding", repoId: "sample" });
      // Simulate a hub that stopped while both tasks were running.
      for (const id of [created.id, disabled.id]) h.store.getTask(id)!.status = "running";
      h.store.getTask(disabled.id)!.autoResumes = 3;
      const restarted = h.newRunner();
      restarted.init();
      assert.equal(h.store.getTask(created.id)!.status, "interrupted");
      restarted.pump();
      assert.equal(h.store.getTask(created.id)!.status, "interrupted", "waits until the runtime is signed in");
      h.setReady(true);
      restarted.pump();
      await restarted.idle();
      await restarted.shutdown();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.attempt, 2);
      assert.equal(task.autoResumes, undefined);
      assert.equal(h.store.getTask(disabled.id)!.status, "interrupted", "gives up after repeated automatic resumes");
      assert.ok(h.store.recentComm({ taskId: created.id }).some((entry) => /Resuming after the hub restart/.test(entry.text)));
    } finally {
      h.cleanup();
    }
  });
});

describe("legacy tasks", () => {
  test("deleting a task from the single-worktree layout removes its worktree and branches", async () => {
    const h = createHarness({});
    try {
      const base = git(h.repoPath, "rev-parse", "HEAD");
      const root = path.join(h.worktreesDir, "T-009");
      fs.mkdirSync(h.worktreesDir, { recursive: true });
      git(h.repoPath, "worktree", "add", "-q", "-b", "agent-hub/t-009-old", root, base);
      const now = new Date().toISOString();
      h.store.addTask({
        id: "T-009", title: "Old", description: "Old", kind: "coding", repoId: "sample", repoName: "sample", baseRef: "main", baseSha: base,
        branch: "agent-hub/t-009-old", worktreePath: root, authorModel: "a", reviewerModel: "r", maxRounds: 3, status: "completed",
        phase: "done", currentRound: 1, stages: [], sessions: [], usage: { inputTokens: 0, outputTokens: 0, premiumRequests: 0, modelCalls: 0 },
        attempt: 1, createdAt: now, updatedAt: now, lastSeq: 0,
      });
      await h.runner.remove("T-009", { deleteBranch: true });
      assert.equal(fs.existsSync(root), false);
      assert.equal(branchExists(h.repoPath, "agent-hub/t-009-old"), false);
      assert.equal(git(h.repoPath, "worktree", "list").split("\n").length, 1);
    } finally {
      h.cleanup();
    }
  });
});

describe("execute & verify", () => {
  const BUGGY = "export const add = (a, b) => a - b;\n";
  const FIXED = "export const add = (a, b) => a + b;\n";
  // Worktrees honor the machine's core.autocrlf, so compare file contents without line-ending differences.
  const read = (spec: { workingDirectory: string }, file: string) => fs.readFileSync(path.join(spec.workingDirectory, file), "utf8").replace(/\r\n/g, "\n");

  test("the executor runs and triages, the fixer fixes on its own branch, and a re-run verifies the fix", async () => {
    const h = createHarness(
      {
        executor: [
          steps((spec, prompt) => {
            assert.match(prompt, /## Run 1: run the test automation and verify the results/);
            assert.equal(read(spec, "calc.js"), BUGGY, "the executor tests the task branch as it is");
          }, submitTests(
            "failed",
            [{ test: "add adds two numbers", file: "calc.test.js", line: 3, error: "Expected 3, received -1", category: "product-bug", suggestion: "add() subtracts" }],
            { total: 2, passed: 1, failed: 1 },
          )),
          steps((spec, prompt) => {
            assert.match(prompt, /## Run 2: verify the test fixer's fixes/);
            assert.match(prompt, /\+export const add = \(a, b\) => a \+ b;/, "the executor sees the fix diff to check its integrity");
            assert.match(prompt, /\[T1\] \(product-bug\) add adds two numbers\n  -> addressed: Use \+/);
            assert.equal(read(spec, "calc.js"), FIXED, "the re-run is pinned to the fixer's commit");
          }, submitTests("passed", [], { total: 2, passed: 2, failed: 0 })),
        ],
        fixer: [
          steps((_spec, prompt) => {
            assert.match(prompt, /## Round 2: fix the test failures/);
            assert.match(prompt, /\[T1\] \(product-bug\) add adds two numbers - calc\.test\.js:3/);
            assert.match(prompt, /Expected 3, received -1/);
            assert.match(prompt, /Commands the executor ran:\n```\nnpm test/);
          }, writeFile("calc.js", FIXED), submitWork("Fixed add()", [{ comment_id: "T1", status: "addressed", note: "Use +" }])),
        ],
      },
      { files: { "calc.js": BUGGY, "calc.test.js": "// tests\n" } },
    );
    try {
      const created = await h.runner.submit({ description: "Run the unit tests and fix any failures", kind: "testing", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.deepEqual(task.result?.tests, { status: "passed", commands: ["npm test"], total: 2, passed: 2, failed: 0, skipped: undefined, logExcerpt: undefined });
      assert.equal(task.result?.openComments, 0);
      const [first, second] = task.stages[0]!.rounds;
      assert.equal(first!.author, undefined, "round 1 is a run only");
      assert.equal(first!.review!.testRun!.status, "failed");
      assert.deepEqual(
        first!.review!.comments.map(({ id, category, test, status, severity }) => ({ id, category, test, status, severity })),
        [{ id: "T1", category: "product-bug", test: "add adds two numbers", status: "addressed", severity: "blocker" }],
      );
      assert.equal(second!.author!.role, "fixer");
      assert.equal(second!.review!.verdict, "approve");
      assert.equal(branchHead(h.repoPath, `${task.branch}--fixer`), branchHead(h.repoPath, task.branch!));
      assert.equal(git(h.repoPath, "show", `${task.branch}:calc.js`), FIXED.trim());
      assert.deepEqual((task.agents ?? []).map((agent) => agent.role), ["executor", "fixer"]);
      const [executor] = h.driver.specsFor("executor");
      const [fixer] = h.driver.specsFor("fixer");
      assert.equal(executor!.executeOnly, true);
      assert.equal(executor!.readOnly, false);
      assert.equal(path.basename(executor!.workingDirectory), "run", "the executor has its own checkout");
      assert.equal(path.basename(fixer!.workingDirectory), "author");
      assert.equal(executor!.submit.kind, "test");
      assert.equal(executor!.model, "fake-reviewer", "the executor verifies with the reviewer model");
      assert.match(executor!.systemPrompt, /ROLE: TEST EXECUTOR AND VERIFIER/);
      assert.match(fixer!.systemPrompt, /ROLE: TEST FIXER/);
      const verdicts = h.store.recentComm({ taskId: task.id }).filter((entry) => entry.kind === "verdict").map((entry) => entry.text);
      assert.match(verdicts[0]!, /^Failed: 1 of 2 \(1 product-bug\)/);
      assert.match(verdicts[1]!, /^Passed: 2 tests/);
    } finally {
      h.cleanup();
    }
  });

  test("stops instead of re-running unchanged code when the fixer can only decline", async () => {
    const h = createHarness({
      executor: [submitTests("failed", [{ test: "parses dates", error: "Expected 2026-01-01, received undefined", category: "product-bug" }], { total: 3, passed: 2, failed: 1 })],
      fixer: [submitWork("Cannot fix", [{ comment_id: "T1", status: "declined", note: "The date format is defined by an external service" }])],
    });
    try {
      const created = await h.runner.submit({ description: "Run the date tests", kind: "testing", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, false);
      assert.equal(task.stages[0]!.status, "not-approved");
      assert.equal(task.stages[0]!.unverified, undefined);
      assert.equal(task.result?.openComments, 1, "declined failures still count as failing");
      assert.equal(task.result?.tests?.status, "failed");
      assert.equal(h.driver.prompts.executor!.length, 1, "no pointless re-run");
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => /could not fix the remaining 1 failure/.test(entry.text)));
    } finally {
      h.cleanup();
    }
  });

  test("a run blocked by the environment ends early with a warning: no fixer, the user validates; it can run again later", async () => {
    const h = createHarness({
      executor: [
        submitTests("blocked", [{ test: "Pester tests", error: "Invoke-Pester is not recognized as a cmdlet", category: "environment" }]),
        steps((_spec, prompt) => {
          assert.match(prompt, /## Run 2: run the test automation and verify the results/, "a fresh run, not a verification of fixes");
        }, submitTests("passed", [], { total: 4 })),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Run the Pester tests", kind: "testing", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed", "the task completes, so its branch can be pushed and a pull request opened");
      assert.equal(task.result?.approved, false);
      assert.equal(task.result?.testsUnverified, "blocked");
      assert.deepEqual(task.stages[0]!.unverified, { reason: "blocked", text: "The tests could not run: Pester tests: Invoke-Pester is not recognized as a cmdlet." });
      assert.equal(
        task.result?.warning,
        "The tests could not run: Pester tests: Invoke-Pester is not recognized as a cmdlet. Validate the change yourself before merging (or fix the environment and run the tests again).",
      );
      assert.equal(h.driver.specsFor("fixer").length, 0, "the test fixer is never involved");
      assert.equal(summarizeTask(task).testsUnverified, "blocked");
      const comm = h.store.recentComm({ taskId: task.id }).map((entry) => entry.text);
      assert.ok(comm.includes("Stopped the tests early (the run was blocked); the user validates the change"));
      assert.ok(comm.some((text) => text.startsWith("Completed: the tests could not verify the change (blocked); validate it yourself")));

      // Once the environment is fixed, continuing runs the tests again (the executor, not the fixer).
      h.runner.retry(task.id);
      await h.runner.idle();
      assert.equal(task.result?.approved, true);
      assert.equal(task.result?.testsUnverified, undefined);
      assert.equal(task.result?.warning, undefined);
      assert.equal(task.stages[0]!.unverified, undefined);
      assert.equal(h.driver.specsFor("fixer").length, 0);
    } finally {
      h.cleanup();
    }
  });

  test("environment failures go to the user, not the fixer; when only they remain, the stage ends with a warning", async () => {
    const h = createHarness(
      {
        executor: [
          submitTests(
            "failed",
            [
              { test: "add adds two numbers", error: "Expected 3, received -1", category: "product-bug" },
              { test: "uploads to blob storage", error: "ECONNREFUSED 127.0.0.1:10000", category: "environment" },
            ],
            { total: 5, passed: 3, failed: 2 },
          ),
          submitTests("failed", [{ test: "uploads to blob storage", error: "ECONNREFUSED 127.0.0.1:10000", category: "environment" }], { total: 5, passed: 4, failed: 1 }),
        ],
        fixer: [
          steps((_spec, prompt) => {
            assert.match(prompt, /\[T1\] \(product-bug\) add adds two numbers/);
            assert.doesNotMatch(prompt, /uploads to blob storage/, "environment failures are not the fixer's");
            assert.match(prompt, /covering exactly these IDs: T1 \(/);
          }, writeFile("calc.js", FIXED), submitWork("Fixed add()", [{ comment_id: "T1", status: "addressed", note: "Use +" }])),
        ],
      },
      { files: { "calc.js": BUGGY } },
    );
    try {
      const created = await h.runner.submit({ description: "Run the tests and fix failures", kind: "testing", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.testsUnverified, "environment");
      assert.deepEqual(task.stages[0]!.unverified, {
        reason: "environment",
        text: "1 test failure comes from the environment, not the change: uploads to blob storage (uploads to blob storage: ECONNREFUSED 127.0.0.1:10000).",
      });
      assert.match(task.result?.warning ?? "", /^1 test failure comes from the environment, not the change: uploads to blob storage .* Validate the change yourself before merging/);
      assert.equal(h.driver.prompts.executor!.length, 2);
      assert.equal(h.driver.prompts.fixer!.length, 1);
      assert.equal(git(h.repoPath, "show", `${task.branch}:calc.js`), FIXED.trim());
    } finally {
      h.cleanup();
    }
  });

  test("failures unrelated to the requested change are reported but never sent to the fixer", async () => {
    const unrelated = [{ test: "legacy > parses v1 config", reason: "Fails at the base commit too; config.js is untouched" }];
    const h = createHarness({
      executor: [
        steps((_spec, prompt) => {
          assert.match(prompt, /failures unrelated to the requested change go in `unrelated_failures`/);
        }, submitTests("passed", [], { total: 5, passed: 4, failed: 1, unrelated_failures: unrelated })),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Verify the new parser", kind: "testing", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(h.driver.prompts.fixer, undefined, "the fixer is never involved");
      assert.deepEqual(task.result?.tests?.unrelatedFailures, unrelated);
      assert.equal(
        task.result?.warning,
        "1 failing test is unrelated to the change and was left for its owners: legacy > parses v1 config. Check it yourself before merging.",
      );
      const verdicts = h.store.recentComm({ taskId: task.id }).filter((entry) => entry.kind === "verdict").map((entry) => entry.text);
      assert.match(verdicts[0]!, /^Passed: 5 tests; 1 unrelated failure left for their owners/);
    } finally {
      h.cleanup();
    }
  });
});

describe("manager planning (auto tasks)", () => {
  test("the manager plans the stages, creates those agents and hands each its assignment", async () => {
    const h = createHarness(
      {
        planner: [
          steps((spec, prompt) => {
            assert.equal(spec.readOnly, true);
            assert.equal(spec.submit.kind, "plan");
            assert.match(spec.systemPrompt, /You are the MANAGER/);
            assert.match(spec.systemPrompt, /Write a `briefing` that every sub-agent starts with/);
            assert.match(prompt, /## Plan this task/);
            assert.match(prompt, /`npm test`/, "the planner sees the detected test commands");
            assert.match(prompt, /the technology skills `typescript-best-practices`/, "the planner knows which best practices the agents get");
          }, submitPlan(["tests", "implementation"], { coding: "Add mul(a, b) to calc.js with a unit test", testing: "Run `npm test`; all tests must pass" })),
        ],
        coder: [
          steps((_spec, prompt) => {
            assert.match(prompt, /## Manager's briefing on the repository\n\ncalc\.js holds the math helpers/);
            assert.match(prompt, /## Manager's assignment for this stage\n\nAdd mul\(a, b\) to calc\.js/);
          }, writeFile("calc.js", "export const mul = (a, b) => a * b;\n"), submitWork("Added mul()")),
        ],
        "code-reviewer": [
          steps((_spec, prompt) => {
            assert.match(prompt, /## Manager's briefing on the repository/);
          }, submitReview("approve")),
        ],
        executor: [
          steps((_spec, prompt) => {
            assert.match(prompt, /## Manager's briefing on the repository\n\ncalc\.js holds the math helpers/);
            assert.match(prompt, /## Manager's assignment for this stage\n\nRun `npm test`; all tests must pass/);
            assert.match(prompt, /calc\.js \| 1 \+/, "the executor knows what changed on the task branch");
          }, submitTests("passed", [], { total: 3 })),
        ],
      },
      { files: { "package.json": JSON.stringify({ scripts: { test: "node --test" } }) } },
    );
    try {
      const created = await h.runner.submit({ description: "Add multiplication support and make sure the tests pass", kind: "auto", repoId: "sample" });
      assert.deepEqual(h.store.getTask(created.id)!.stages, [], "stages are unknown until the manager plans");
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.deepEqual(task.plan?.stages, ["coding", "testing"], "aliases are normalized and stages ordered");
      assert.equal(task.plan?.briefing, "calc.js holds the math helpers; tests run with node --test.");
      assert.equal(task.plan?.fallback, undefined);
      assert.deepEqual(task.stages.map((stage) => [stage.kind, stage.status]), [["coding", "approved"], ["testing", "approved"]]);
      assert.deepEqual((task.agents ?? []).map((agent) => [agent.role, agent.status]), [
        ["planner", "done"],
        ["coder", "done"],
        ["code-reviewer", "done"],
        ["executor", "done"],
      ]);
      assert.equal(task.managerModel, "fake-author", "the manager plans with the author model by default");
      assert.equal(path.basename(h.driver.specsFor("planner")[0]!.workingDirectory), "review");
      assert.equal(task.result?.approved, true);
      assert.match(task.result?.summary ?? "", /\*\*Coding:\*\* Added mul\(\)/);
      assert.match(task.result?.summary ?? "", /\*\*Execute & verify:\*\* Tests passed/);
      const comm = h.store.recentComm({ taskId: task.id });
      assert.ok(comm.some((entry) => entry.kind === "plan" && entry.from === "planner" && /^Plan: Coding → Execute & verify/.test(entry.text)));
      assert.ok(comm.some((entry) => /^Creating sub-agents: Coder, Code reviewer, Test executor; on demand: Comment resolver, Test fixer$/.test(entry.text)));
    } finally {
      h.cleanup();
    }
  });

  test("falls back to a keyword plan when the planner never submits one", async () => {
    const h = createHarness({
      planner: [() => {}, () => {}, () => {}],
      writer: [steps((spec, prompt) => writeFile(designPathFrom(prompt), "# API guide\n")(spec, prompt), submitWork("Wrote the guide"))],
      "doc-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Write documentation for the public API", kind: "auto", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(h.driver.prompts.planner!.length, 3, "the planner was nudged twice");
      assert.deepEqual(task.plan?.stages, ["document"]);
      assert.equal(task.plan?.fallback, true);
      assert.equal(task.result?.approved, true);
    } finally {
      h.cleanup();
    }
  });

  test("plans from the request when the planner cannot be recovered", async () => {
    const crash: Step = () => {
      throw new Error("Session disconnected while waiting for a response");
    };
    const h = createHarness({
      planner: [crash, crash, crash, crash],
      writer: [steps((spec, prompt) => writeFile(designPathFrom(prompt), "# Guide\n")(spec, prompt), submitWork("Wrote the guide"))],
      "doc-reviewer": [submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Write documentation for the CLI", kind: "auto", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(h.driver.specsFor("planner").length, 4, "the planner was restarted before the manager gave up on it");
      assert.deepEqual(task.plan?.stages, ["document"]);
      assert.equal(task.plan?.fallback, true);
      assert.equal(task.agents?.find((agent) => agent.role === "planner")?.status, "failed");
      const events = await h.store.readEvents(task.id);
      assert.ok(events.some((event) => /The planner could not be recovered \(its session failed: Session disconnected/.test(event.text)));
    } finally {
      h.cleanup();
    }
  });
});

describe("push & pull requests", () => {
  const pushedComms = (h: ReturnType<typeof createHarness>, taskId: string) =>
    h.store.recentComm({ taskId }).filter((entry) => entry.from === "manager" && entry.to === "user" && entry.text.startsWith("Pushed the task branch"));

  test("pushes the finished task's branch to the remote, then opens a pull request once", async () => {
    const requests: PullRequestRequest[] = [];
    const creator: PullRequestCreator = {
      canCreate: async (remote) => remote.provider === "github",
      findOpen: async () => null,
      create: async (_remote, request) => {
        requests.push(request);
        return { url: "https://github.com/acme/sample/pull/7", number: 7, draft: request.draft };
      },
    };
    const h = createHarness(
      {
        coder: [steps(writeFile("a.txt", "a\n"), submitWork("Add a"))],
        resolver: [steps(writeFile("a.txt", "b\n"), submitWork("Use b", [{ comment_id: "C1", status: "addressed", note: "Done" }]))],
        "code-reviewer": [submitReview("request_changes", [{ severity: "minor", body: "Use b" }]), submitReview("approve")],
      },
      { pullRequests: creator },
    );
    try {
      const bare = addRemote(h);
      const created = await h.runner.submit({ description: "Add a file named a.txt", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.push?.status, "pushed");
      assert.equal(task.push?.auto, true);
      assert.equal(task.push?.remote, "origin");
      assert.equal(task.push?.sha, branchHead(h.repoPath, task.branch!));
      assert.equal(task.push?.webUrl, `https://github.com/acme/sample/tree/${task.branch}`);
      // Only the task branch goes to the remote; the agents' own branches stay local.
      assert.equal(bareGit(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"), `refs/heads/${task.branch} ${task.push?.sha}`);
      assert.equal(pushedComms(h, task.id).length, 1);
      assert.deepEqual(summarizeTask(task).push, { status: "pushed", remote: "origin", branch: task.branch, webUrl: task.push?.webUrl, reason: undefined });

      const status = await h.runner.pullRequestStatus(task.id);
      assert.deepEqual([status.remote?.provider, status.remote?.url, status.direct, status.supported], ["github", "https://github.com/acme/sample.git", true, true]);

      const outcome = await h.runner.pullRequest(task.id);
      assert.equal(outcome.pullRequest?.number, 7);
      assert.equal(requests.length, 1);
      const [request] = requests;
      assert.deepEqual([request!.head, request!.base, request!.title, request!.draft], [task.branch, "main", task.title, false]);
      assert.match(request!.body, /> Add a file named a\.txt/);
      assert.match(request!.body, /\*\*Outcome:\*\* approved by the reviewer/);
      assert.equal(pushedComms(h, task.id).length, 1, "the branch was already up to date, so it was not pushed again");
      assert.equal(task.pullRequest?.url, "https://github.com/acme/sample/pull/7");
      assert.equal(task.pullRequest?.base, "main");
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.text === "Opened pull request #7 into main"));

      const again = await h.runner.pullRequest(task.id);
      assert.equal(again.pullRequest?.number, 7);
      assert.equal(requests.length, 1, "asking again returns the recorded pull request");
      assert.equal(summarizeTask(task).pullRequest?.number, 7);
    } finally {
      h.cleanup();
    }
  });

  test("failed pushes can be retried, and without the GitHub CLI the host's create page is offered", async () => {
    const h = createHarness(
      { coder: [steps(writeFile("b.txt", "b\n"), submitWork("Add b"))], "code-reviewer": [submitReview("request_changes", [{ severity: "major", body: "Needs tests" }])] },
      { settings: { maxRounds: 1 } },
    );
    try {
      const bare = addRemote(h);
      git(h.repoPath, "config", "remote.origin.pushurl", path.join(h.root, "missing.git"));
      const created = await h.runner.submit({ description: "Add b", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, false);
      assert.equal(task.push?.status, "failed");
      assert.match(task.push?.reason ?? "", /does not appear to be a git repository|not found|No such/i);
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.text.startsWith("Could not push origin/")));

      // A hub restart in the middle of a push leaves a retryable failure rather than a stuck "pushing".
      task.push = { ...task.push!, status: "pushing" };
      const restarted = h.newRunner();
      restarted.init();
      await restarted.shutdown();
      assert.equal(task.push?.status, "failed");
      assert.match(task.push?.reason ?? "", /hub stopped/);

      git(h.repoPath, "config", "remote.origin.pushurl", bare);
      const retried = await h.runner.pushNow(task.id);
      assert.equal(retried.push?.status, "pushed");
      assert.equal(retried.push?.auto, false);
      assert.equal(bareGit(bare, "rev-parse", `refs/heads/${task.branch}`), branchHead(h.repoPath, task.branch!));

      const status = await h.runner.pullRequestStatus(task.id);
      assert.deepEqual([status.direct, status.supported], [false, true]);
      const outcome = await h.runner.pullRequest(task.id);
      assert.equal(outcome.pullRequest, undefined);
      const url = new URL(outcome.createUrl!);
      assert.equal(`${url.origin}${url.pathname}`, `https://github.com/acme/sample/compare/main...${task.branch}`);
      assert.equal(url.searchParams.get("title"), task.title);
      assert.match(url.searchParams.get("body") ?? "", /not approved — 1 open comment/);
      assert.equal(task.pullRequest, undefined);
    } finally {
      h.cleanup();
    }
  });

  test("nothing is pushed without a remote, or when automatic pushes are off", async () => {
    const h = createHarness({
      coder: [steps(writeFile("c.txt", "c\n"), submitWork("Add c")), steps(writeFile("d.txt", "d\n"), submitWork("Add d"))],
      "code-reviewer": [submitReview("approve"), submitReview("approve")],
    });
    try {
      const first = await h.runner.submit({ description: "Add c", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const noRemote = h.store.getTask(first.id)!;
      assert.equal(noRemote.push?.status, "skipped");
      assert.match(noRemote.push?.reason ?? "", /No git remote/);
      assert.deepEqual(await h.runner.pullRequestStatus(noRemote.id), {
        remote: null,
        direct: false,
        supported: false,
        pullRequest: undefined,
        deliverable: { sha: branchHead(h.repoPath, noRemote.branch!) },
      });
      await assert.rejects(h.runner.pullRequest(noRemote.id), /No git remote is configured/);

      const bare = addRemote(h, "C:\\shares\\sample.git");
      h.store.updateSettings({ pushOnComplete: false });
      const second = await h.runner.submit({ description: "Add d", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const manual = h.store.getTask(second.id)!;
      assert.equal(manual.status, "completed");
      assert.equal(manual.push, undefined);
      assert.equal(bareGit(bare, "for-each-ref", "refs/heads"), "");
      // A remote without a web page can still be pushed to, but offers no pull request page.
      const pushed = (await h.runner.pushNow(manual.id)).push;
      assert.equal(pushed?.status, "pushed");
      assert.equal(pushed?.webUrl, undefined);
      assert.equal(bareGit(bare, "rev-parse", `refs/heads/${manual.branch}`), branchHead(h.repoPath, manual.branch!));
      assert.equal((await h.runner.pullRequestStatus(manual.id)).supported, false);
      await assert.rejects(h.runner.pullRequest(manual.id), /not supported for this remote/);
    } finally {
      h.cleanup();
    }
  });
});

describe("change requests", () => {
  test("an approved task takes a change request: the resolver makes it and the reviewer verifies it", async () => {
    const h = createHarness({
      coder: [steps(writeFile("hello.js", "export const hello = () => 'hi';\n"), submitWork("Add hello()"))],
      resolver: [
        steps(
          (spec, prompt) => {
            assert.match(prompt, /## Round 3: make the changes the user requested/);
            assert.match(prompt, /Change requests:\n- \[U1\] Rename hello\(\) to greet\(\)\n  and keep it exported/);
            assert.match(prompt, /## Work so far/, "a fresh resolver gets the change so far");
            assert.match(prompt, /comment_responses` covering exactly these IDs: U1/);
            assert.match(spec.systemPrompt, /Change requests from the user \(IDs U1, U2, \.\.\.\) take priority/);
          },
          writeFile("hello.js", "export const greet = () => 'hi';\n"),
          submitWork("Renamed hello() to greet()", [{ comment_id: "U1", status: "addressed", note: "Renamed and still exported" }]),
        ),
      ],
      "code-reviewer": [
        submitReview("approve"),
        steps((spec, prompt) => {
          assert.match(prompt, /The user later asked for the changes below/);
          assert.match(prompt, /- \[U1\] \(change request\) Rename hello\(\) to greet\(\)\n  and keep it exported\n  -> addressed: Renamed and still exported/);
          assert.match(spec.systemPrompt, /Change requests the user made after the task ran/);
        }, submitReview("approve")),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Add a hello function", kind: "coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.result?.approved, true);
      const approvedHead = branchHead(h.repoPath, task.branch!);

      assert.throws(() => h.runner.requestChanges(task.id, { request: "  " }), /Describe the changes you want/);
      assert.throws(() => h.runner.requestChanges(task.id, { request: "x", stage: "design" }), /Stage must be one of: coding/);
      assert.throws(() => h.runner.requestChanges(task.id, { request: "x", rounds: 11 }), /Rounds must be an integer between 1 and 10/);
      // Handed to the coding stage directly (without one, the manager re-plans the task for it).
      h.runner.requestChanges(task.id, { request: "Rename hello() to greet()\nand keep it exported", stage: "coding", rounds: 2 });
      assert.match(task.status, /^(queued|running)$/);
      assert.equal(task.roundsBudget, 2);
      assert.throws(() => h.runner.requestChanges(task.id, { request: "More" }), /The task is running: cancel it or let it finish, then request the changes/);
      await h.runner.idle();

      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(task.attempt, 2);
      assert.deepEqual(task.changeRequests?.map((request) => [request.id, request.stage, request.round, request.attempt, request.rounds, request.routing, request.from]), [
        ["U1", "coding", 2, 2, 2, "user", "completed"],
      ]);
      const [first, request, change] = task.stages[0]!.rounds;
      assert.equal(first!.review?.verdict, "approve");
      assert.equal(request!.author, undefined);
      assert.equal(request!.review?.by, "user");
      assert.deepEqual(request!.review?.comments.map((comment) => [comment.id, comment.status, comment.response]), [["U1", "addressed", "Renamed and still exported"]]);
      assert.equal(change!.author?.role, "resolver");
      assert.equal(change!.review?.verdict, "approve");
      // The change builds on the approved result and lands on the task branch.
      assert.equal(change!.author?.prevCommit, approvedHead);
      assert.match(git(h.repoPath, "show", `${task.branch}:hello.js`), /greet/);
      assert.match(git(h.repoPath, "log", "-1", "--format=%s", task.branch!), /requested changes U1 round 3: Renamed hello\(\) to greet\(\)/);
      const comm = h.store.recentComm({ taskId: task.id });
      assert.ok(comm.some((entry) => entry.from === "user" && entry.to === "manager" && entry.text === "Change request U1 for the Coding stage: Rename hello() to greet()"));
      assert.ok(comm.some((entry) => entry.to === "resolver" && entry.kind === "assign" && /^Making the changes you requested \(round 3\): U1 on /.test(entry.text)));
      assert.deepEqual(summarizeTask(task).stages[0]!.rounds.map((round) => Boolean(round.byUser)), [false, true, false]);
    } finally {
      h.cleanup();
    }
  });

  test("a change to the design is carried through to the code", async () => {
    const h = createHarness({
      designer: [
        steps((spec, prompt) => writeFile(designPathFrom(prompt), "# Cache design\n\nUse an LRU cache.\n")(spec, prompt), submitWork("Designed an LRU cache")),
        steps(
          (spec, prompt) => {
            assert.match(prompt, /## Round 3: make the changes the user requested/);
            writeFile(designPathFrom(prompt), "# Cache design\n\nUse an LFU cache.\n")(spec, prompt);
          },
          submitWork("Switched the design to LFU", [{ comment_id: "U1", status: "addressed", note: "Now LFU" }]),
        ),
      ],
      "design-reviewer": [submitReview("approve"), submitReview("approve")],
      coder: [steps(writeFile("cache.js", "// LRU\n"), submitWork("Implemented the LRU cache"))],
      resolver: [
        steps(
          (_spec, prompt) => {
            assert.match(prompt, /The design document changed in the Design stage for the user's change request U1 \(quoted below\)\. Bring the implementation/);
            assert.match(prompt, /> Use LFU eviction instead of LRU/);
            assert.match(prompt, /Use an LFU cache/, "the coder side sees the revised design");
          },
          writeFile("cache.js", "// LFU\n"),
          submitWork("Switched the cache to LFU", [{ comment_id: "U1", status: "addressed", note: "Matches the design" }]),
        ),
      ],
      "code-reviewer": [submitReview("approve"), submitReview("approve")],
    });
    try {
      const created = await h.runner.submit({ description: "Design and build a cache", kind: "design-coding", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      h.runner.requestChanges(task.id, { request: "Use LFU eviction instead of LRU", stage: "design" });
      await h.runner.idle();
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      const [design, coding] = task.stages;
      assert.deepEqual(design!.rounds.map((round) => [round.n, round.author?.role ?? null, round.review?.by ?? round.review?.verdict]), [
        [1, "designer", "approve"],
        [2, null, "user"],
        [3, "designer", "approve"],
      ]);
      assert.deepEqual(coding!.rounds.map((round) => [round.n, round.author?.role ?? null, round.review?.by ?? round.review?.verdict]), [
        [1, "coder", "approve"],
        [2, null, "user"],
        [3, "resolver", "approve"],
      ]);
      assert.equal(coding!.rounds[1]!.review?.comments[0]?.status, "addressed");
      assert.match(git(h.repoPath, "show", `${task.branch}:cache.js`), /LFU/);
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.text === "After U1: update the Coding stage to match"));
    } finally {
      h.cleanup();
    }
  });

  test("changed code is re-tested, and a change request on the tests goes to the fixer and the executor", async () => {
    const h = createHarness({
      planner: [
        submitPlan(["coding", "testing"], { coding: "Add mul()", testing: "Run the tests" }),
        // U2 has no stage: the manager re-plans and hands it to the testing team.
        steps((spec, prompt) => {
          assert.equal(spec.submit.kind, "plan");
          assert.match(prompt, /## Re-plan the task for change request U2\n/);
          assert.match(prompt, /- \[U2\] \(current\) Also test negative numbers/);
          assert.match(prompt, /- Type: Auto \(planned by you\); stages: Coding → Execute & verify\. When the user asked for U2, it had finished\./);
          assert.match(prompt, /- Coding stage: approved in round 3\. Current assignment: Add mul\(\)/);
          assert.match(prompt, /- Execute & verify stage: all tests pass \(run 2\); last run: passed, 3\/3 passed \(`npm test`\)\./);
        }, submitChangePlan(["coding", "testing"], "testing", {}, "Only the tests change: the fixer adds the test and the executor verifies")),
      ],
      coder: [steps(writeFile("calc.js", "export const mul = (a, b) => a * b;\n"), submitWork("Added mul()"))],
      "code-reviewer": [submitReview("approve"), submitReview("approve")],
      resolver: [
        steps(writeFile("calc.js", "export const mul = (a, b) => Number(a) * Number(b);\n"), submitWork("mul() accepts numeric strings", [{ comment_id: "U1", status: "addressed", note: "Converts" }])),
      ],
      executor: [
        submitTests("passed", [], { total: 3 }),
        steps((_spec, prompt) => {
          assert.match(prompt, /## Run 2: run the test automation and verify the results/);
        }, submitTests("passed", [], { total: 3 })),
        steps((_spec, prompt) => {
          assert.match(prompt, /## Run 4: verify the changes the user requested/);
          assert.match(prompt, /The user's change requests and the fixer's responses:\n- \[U2\] \(change request\) Also test negative numbers\n  -> addressed: Added/);
          assert.match(prompt, /Changes the user explicitly asked for are not integrity problems/);
        }, submitTests("passed", [], { total: 4 })),
      ],
      fixer: [
        steps(
          (_spec, prompt) => {
            assert.match(prompt, /## Round 4: make the changes the user requested/);
            assert.match(prompt, /- \[U2\] Also test negative numbers/);
            assert.match(prompt, /run the test automation \(at least the affected tests\)/);
          },
          writeFile("calc.test.js", "// negative numbers\n"),
          submitWork("Added a negative-number test", [{ comment_id: "U2", status: "addressed", note: "Added" }]),
        ),
      ],
    });
    try {
      const created = await h.runner.submit({ description: "Add multiplication and run the tests", kind: "auto", repoId: "sample" });
      await h.runner.idle();
      const task = h.store.getTask(created.id)!;
      assert.equal(task.status, "completed");
      const testing = task.stages.find((stage) => stage.kind === "testing")!;

      h.runner.requestChanges(task.id, { request: "mul() should accept numeric strings", stage: "coding" });
      assert.equal(testing.rerun, true);
      await h.runner.idle();
      assert.equal(task.status, "completed");
      assert.equal(testing.rerun, undefined);
      assert.deepEqual(testing.rounds.map((round) => [round.n, Boolean(round.author), round.review?.verdict]), [
        [1, false, "approve"],
        [2, false, "approve"],
      ]);
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.text === "After U1: re-run the tests"));

      // Without a stage, the manager re-plans the task for the request (here: the testing team handles it).
      h.runner.requestChanges(task.id, { request: "Also test negative numbers" });
      await h.runner.idle();
      assert.equal(task.status, "completed");
      assert.equal(task.result?.approved, true);
      assert.equal(task.result?.tests?.total, 4);
      assert.deepEqual(task.changeRequests?.map((request) => [request.id, request.stage, request.round, request.routing]), [
        ["U1", "coding", 2, "user"],
        ["U2", "testing", 3, "manager"],
      ]);
      assert.deepEqual(task.changeRequests?.[1]?.plan && { ...task.changeRequests[1].plan, plannedAt: "" }, {
        previous: ["coding", "testing"],
        stages: ["coding", "testing"],
        added: [],
        dropped: [],
        rationale: "Only the tests change: the fixer adds the test and the executor verifies",
        plannedAt: "",
      });
      assert.equal(task.kind, "auto");
      assert.equal(testing.rounds[3]?.author?.role, "fixer");
      assert.equal(h.driver.prompts.coder?.length, 1, "the coder was not asked to start over");
      assert.ok(h.store.recentComm({ taskId: task.id }).some((entry) => entry.from === "planner" && entry.kind === "plan" && entry.text.startsWith("Re-plan for U2: the Execute & verify team revises its work - Only the tests change")));
    } finally {
      h.cleanup();
    }
  });
});

describe("renaming a task", () => {
  test("the user renames a task in any state: the hub and what the agents get next use the new title; the branch and an open pull request keep their names", async () => {
    const requests: PullRequestRequest[] = [];
    const creator: PullRequestCreator = {
      canCreate: async () => true,
      findOpen: async () => null,
      create: async (_remote, request) => {
        requests.push(request);
        return { url: "https://github.com/acme/sample/pull/9", number: 9, draft: request.draft };
      },
    };
    const h = createHarness(
      { coder: [steps(writeFile("greet.js", "export const greet = (name) => `Hello ${name}`;\n"), submitWork("Add greet()"))], "code-reviewer": [submitReview("approve")] },
      { pullRequests: creator },
    );
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const server = createHttpServer({
      host: "127.0.0.1",
      port,
      publicDir: path.join(import.meta.dirname, "..", "public"),
      router: createApiRouter({
        store: h.store,
        bus: h.bus,
        runner: h.runner,
        copilot: {} as CopilotService,
        repos: {} as RepoService,
        todos: {} as TodoService,
        sync: {} as DataSync,
        chats: {} as ChatService,
        build: { version: "test", commit: null, ui: "test" },
      }),
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    const rename = async (id: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, json: (await response.json()) as { error?: string; title?: string } };
    };
    try {
      addRemote(h);
      // The task waits in the queue.
      h.setReady(false);
      const task = h.store.getTask((await h.runner.submit({ description: "Add a greeter", kind: "coding", repoId: "sample" })).id)!;
      assert.equal(task.status, "queued");
      const published: string[] = [];
      h.bus.onGlobal((message) => {
        if (message.type === "task" && message.task.id === task.id) published.push(message.task.title);
      });
      const streamed: string[] = [];
      h.bus.onTask(task.id, (message) => {
        if (message.type === "task") streamed.push(message.task.title);
      });

      // A title is one line of up to 100 characters.
      assert.deepEqual(await rename(task.id, {}), { status: 400, json: { error: "'title' must be a string" } });
      assert.deepEqual(await rename(task.id, { title: " \n\t " }), { status: 400, json: { error: "The title cannot be empty" } });
      assert.deepEqual(await rename(task.id, { title: "x".repeat(101) }), { status: 400, json: { error: "The title is too long (max 100 characters)" } });
      assert.deepEqual(await rename("T-404", { title: "Greet" }), { status: 404, json: { error: "Task T-404 not found" } });
      assert.throws(() => h.runner.rename(task.id, 7), /'title' must be a string/);
      assert.deepEqual([task.title, published, streamed], ["Add a greeter", [], []], "nothing changed");
      const events = (await h.store.readEvents(task.id)).length;

      // Before the task starts: the new title is saved, shown and recorded.
      const renamed = await rename(task.id, { title: "  Greet people\n  by name\t" });
      assert.deepEqual([renamed.status, renamed.json.title, task.title], [200, "Greet people by name", "Greet people by name"]);
      assert.deepEqual([published, streamed], [["Greet people by name"], ["Greet people by name"]]);
      const recorded = (await h.store.readEvents(task.id)).slice(events);
      assert.deepEqual(
        recorded.map((event) => [event.type, event.text]),
        [["info", 'You renamed the task from "Add a greeter" to "Greet people by name"']],
      );
      const log = h.store.recentComm({ taskId: task.id }).at(-1)!;
      assert.deepEqual([log.from, log.to, log.kind, log.text, log.taskTitle], ["user", "manager", "lifecycle", 'Renamed the task (it was "Add a greeter")', "Greet people by name"]);
      // The same title again changes nothing.
      assert.equal(h.runner.rename(task.id, "Greet people by name "), task);
      assert.equal(published.length, 1);
      assert.equal((await h.store.readEvents(task.id)).length, events + 1);

      // When it runs, its branch, the agents' prompts and the commits take the new title.
      h.setReady(true);
      h.runner.pump();
      await h.runner.idle();
      assert.equal(task.status, "completed", String(task.error));
      const branch = task.branch!;
      assert.equal(branch, `agent-hub/${task.id.toLowerCase()}-greet-people-by-name`);
      assert.match(h.driver.prompts.coder![0]!, new RegExp(`^# Task ${task.id}: Greet people by name$`, "m"));
      assert.equal(h.driver.specsFor("coder")[0]!.title, "Greet people by name");
      assert.match(git(h.repoPath, "log", "-1", "--format=%b", branch), /^Greet people by name\n/);

      // A pull request opened later takes the newest title; renaming after that leaves the branch and the pull request alone.
      h.runner.rename(task.id, "Say hello");
      assert.equal((await h.runner.pullRequest(task.id)).pullRequest?.number, 9);
      assert.deepEqual(requests.map((request) => request.title), ["Say hello"]);
      assert.equal((await rename(task.id, { title: "Say hello to people" })).status, 200);
      assert.deepEqual([task.title, task.branch, branchExists(h.repoPath, branch), task.pullRequest?.number, requests.length], ["Say hello to people", branch, true, 9, 1]);

      // The new title survives a restart.
      h.store.flushAllSync();
      const reloaded = new Store(path.join(h.root, "data"));
      reloaded.load();
      assert.equal(reloaded.getTask(task.id)?.title, "Say hello to people");
    } finally {
      server.closeAllConnections();
      server.close();
      h.cleanup();
    }
  });
});
