# Copilot Agent Hub

A local web service that runs **teams of sub-agents** on your repositories with the
[GitHub Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk). A **manager agent** reads your
request, decides which sub-agents to create, assigns their work and monitors them, and recovers agents that
get stuck; the sub-agents iterate author ↔ reviewer (or execute ↔ fix) until the work is approved or the
tests pass.

| Task type | Sub-agents |
| --- | --- |
| **Auto** (default) | The **manager's planner** reads the request and the repository, picks the stages below (for example *Coding → Execute & verify*), writes each team's assignment, and the hub creates those sub-agents. A request to review a pull request or branch gets the **Code review** team (lead + peer reviewer) instead |
| **Coding** | **Coder** implements the request with unit tests and gets them passing · the **manager re-runs the unit tests** and only then hands the round to the **Code reviewer** · the **Comment resolver** fixes review comments (same model as the coder by default) and gets the unit tests passing again before the next review, until the reviewer approves |
| **Execute & verify** | **Test executor** runs the test automation and verifies the results · **Test fixer** fixes failures at the root cause · the executor re-runs and checks the fixes are legitimate, until everything passes |
| **Design** | **Designer** writes the design document and revises it · **Design reviewer** critiques it until a finalized version is approved |
| **Document** | **Technical writer** writes documentation grounded in the repository (several documents when the request calls for them) · **Doc reviewer** checks accuracy and clarity until it is approved |
| **Design → Coding** | Designer + design reviewer finalize the design, then coder + code reviewer + comment resolver implement it |
| **Code review** | Reviews someone else's change - a **pull request** (number or URL) or a **branch** - with two reviewers, usually on different models: the **Lead reviewer** and the **Peer reviewer** review independently, respond to each other's findings, then the lead writes the final review and the peer signs off. You keep, drop or edit each comment and **publish** them on the pull request with one click (see [Code review](#code-review-two-reviewers-then-you-publish)) |

Every sub-agent works on **its own branch** (reviewers and the test executor in their own worktree pinned
to the commit under review/test), and every task has its own branches and worktrees, so **several tasks
can run on the same repository at the same time** without touching your checkout. Every sub-agent starts
with the repository's context already set up: its own guidance (instruction files, the repository's
custom agent profile for its role, guides, CI pipelines, design docs, skills, prompt files, build/test
commands), the manager's briefing on the repository (Auto tasks), the repository skills its task requires
([checked](#repository-agents-and-instructions) before its work is accepted), and the
hub's best-practice skills for its role and for the technologies its work touches (TypeScript/Node.js,
.NET, Python, Go, Rust, Java/Kotlin, PowerShell, C/C++). Design and document deliverables are
**light-themed HTML pages** with Mermaid diagrams, rendered in the UI.

You sign in with GitHub in the browser, choose the LLMs, register repositories or folders, submit tasks,
and watch each one live: which agent is working, what it is doing right now (planning, coding, reviewing,
running tests, fixing failures), its latest message, streaming output and tool calls; when it finishes,
the result. The **To-do** page keeps the work you note down for the agents until it is ready; **Send to
manager** hands a to-do (or several) to the manager agent, which plans and runs each as an Auto task. The
**Chat** page is a [live conversation](#live-chat) with a Copilot agent on the model you pick, in one of
your repositories or in a folder of its own, optionally about one of your tasks; the agent asks you
before it changes anything. The
**Agents** page shows the same work from the agents' side: a live hierarchy (or pipeline)
of the manager, the tasks and their sub-agents, and the manager's conversation with them. Everything
(settings, repositories, to-dos, chats, each task's last state and history) is saved on local disk and survives restarts.
**Settings → Data sync** pushes the tasks, to-dos and manager log to a `task_data/<name>` branch of a
repository's remote and loads them on another machine (merge or replace). When a task has finished, its
[**Retrospective**](#retrospective-improving-the-agents-environment) has an agent look back on the run
(from sanitized evidence) and propose changes to the repository's agent setup, its CI and the hub itself;
the **Retrospectives** tab lists them all.

## Quick start

Requirements: Node.js **22.18+** (the TypeScript sources run directly), `git` on `PATH`, and a GitHub
Copilot subscription. The SDK ships its own Copilot runtime, so no separate CLI install is needed.

```powershell
cd agent-hub         # this folder of the WindowsVMAgent repository
npm install
npm start            # http://localhost:4600
```

1. **Sign in**: click **Sign in with GitHub** and approve access in the GitHub tab that opens.
   Approve right away; the runtime only waits a limited time.
2. **Choose models**: pick the author model (designer/writer/coder) and the reviewer model. Using a different
   model for reviews gives a genuine second opinion. The comment resolver / test fixer and the manager
   use the author model unless you pick others in Settings.
3. **Repositories**: register a local git repository, clone one from a URL, or register a plain folder
   and opt in to "initialize git" (git init + an initial commit of its current files).
4. **New task**: keep **Auto** to let the manager decide which agents to create, or choose a type; pick the
   repository, base branch and description, and optionally per-task models and the maximum number of
   review rounds / test runs. Or collect work on the **To-do** page and send it to the manager when it is
   ready (see [To-do list](#to-do-list-send-work-to-the-manager)).
5. **Tasks**: the **Tasks** page lists every task with its live progress. Filter it by state (**All**,
   **Active**, **Needs input**, **Completed**, **Failed / stopped**), **search** it by name, ID (`T-7` finds
   T-007), repository, branch, task type, to-do or pull request (`#12`) - a task matches when it contains
   every word; press `/` to jump to the search box and Esc to clear it - and **sort** it by ID, last update
   or name, either way round (newest ID first by default; the browser remembers your choice).

### Updating the hub

```powershell
git pull             # in the WindowsVMAgent checkout
cd agent-hub
npm install          # only needed when package.json changed; harmless otherwise
npm start            # stop the running hub first (Ctrl+C)
```

Then **reload the browser page** (Ctrl+F5). A page left open keeps running the previous UI after the hub
restarts, so the hub notices: the page shows an **Agent Hub was updated** banner with a **Reload now**
button, and the hub refuses changes (new tasks, to-dos, settings, review edits) from it until it is reloaded.
**Settings → About** shows the hub's version and git commit (`+changes` when its files differ from the
commit), the console prints them at startup, and every task's timeline records the version it started on
(*Started (attempt 1) on hub v0.1.0 (…)*).

## How a task runs

```mermaid
flowchart LR
  UI[Browser UI] -- REST + SSE --> API[HTTP API]
  API --> Runner[Task runner = manager<br/>queue · parallel tasks · monitoring · recovery · resume]
  Runner --> Ctx[Context discovery<br/>instructions · guides · CI · skills · build/test]
  Runner --> Engine[Workflow engine]
  Engine -- Auto tasks --> P[Planner<br/>read-only checkout]
  P -- plan: stages + assignments --> Engine
  Engine -- round 1 --> C[Coder / Designer / Writer<br/>own branch]
  C & F -- coding: unit tests --> UT[Manager re-runs the unit tests<br/>failures go back to the author]
  Engine -- review --> R[Reviewer<br/>own read-only worktree]
  Engine -- round 2+ --> F[Comment resolver / Designer / Writer<br/>own branch]
  Engine -- run tests --> X[Test executor<br/>own pinned checkout]
  Engine -- failures --> TF[Test fixer<br/>own branch]
  C & F & TF -- commit + fast-forward --> TB[(task branch<br/>agent-hub/t-NNN-*)]
  P & C & R & F & X & TF --> SDK[Copilot SDK sessions] --> RT[Copilot runtime]
  Runner -. manager log .-> Disk[(data/ on local disk)]
```

0. **Plan** (Auto tasks): the manager's planner inspects the repository read-only and calls `submit_plan`
   with the stages to run (design, coding, testing, document; they always run in that order), its
   rationale, an assignment for each stage's team (scope, acceptance criteria, the exact test commands)
   and a **briefing** on the repository (relevant modules and files, conventions, verified build/test
   commands, pitfalls). The hub creates the corresponding sub-agents and gives each the briefing and its
   assignment, so no agent has to rediscover the repository. The planner may also name other registered
   repositories the request concerns (`related_repos`; see [Related repositories](#related-repositories)).
   A request to review an existing change
   gets the `review` team instead, on its own, and goes there directly (without planning) when it names
   the pull request or branch and asks for nothing else (see [Code review](#code-review-two-reviewers-then-you-publish)).
   If the planner does not submit a plan, the hub derives the stages from keywords in the request (a
   request to review a named pull request or branch becomes a code review).
1. **Context**: at the task's base commit the hub looks for instruction files (`AGENTS.md`,
   `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `CLAUDE.md`, `GEMINI.md`,
   `.claude/rules`, and `AGENTS.md` files in subfolders), custom agents (`.github/agents`,
   `.claude/agents`, legacy `.github/chatmodes`), guides (`CONTRIBUTING.md`, `ARCHITECTURE.md`,
   `TESTING.md`, `README.md`, CI pipelines, …), design docs/ADRs, repository skills (`.github/skills`,
   `.agents/skills`, `.claude/skills`, `.copilot/skills`, `skills`), prompt files (`.github/prompts`), the
   Copilot setup steps workflow, the technologies in use and build/test commands (package scripts, .NET,
   Go, Rust, Python, Maven/Gradle, CMake, Makefile, Pester). Root instruction files are loaded by the
   runtime automatically, folder-level ones when an agent reads files in their folder, and the rest is
   listed in each agent's first prompt. Every agent follows the
   [custom agent profile for its role](#repository-agents-and-instructions) and gets the repository
   skills, and the agents that write, review or test code also get the hub's
   [best-practice skills](#best-practice-skills) for the technologies their work touches. When the
   request names another registered repository (by its folder, its remote or a distinctive name), or the
   planner names one, the agents can also read that repository and load its skills - see
   [Related repositories](#related-repositories). See the
   **Context** tab of a task.
2. **Author turn**: the coder (round 1), the comment resolver (rounds with open code comments), the
   designer or the technical writer works on its own branch and finishes by calling the `submit_work`
   tool with a summary, the validation it ran, and a response (`addressed` or `declined` plus a note) for
   **every** open comment ID. Submissions that skip a comment are rejected so the agent must fix them.
3. **Unit tests** (coding rounds): the coder and the comment resolver write or update unit tests for
   their change and run the tests that cover it until they pass; `submit_work` must report them
   (`unit_tests`: status and the exact commands, as they run from the root of the agent's worktree), and a
   report of failing tests is rejected until they are fixed. A command that names a manifest, project or
   solution that isn't there from the root - written for the folder the agent's shell had moved to
   (`--manifest-path Cargo.toml` after `cd crates/core`) - goes back to the agent once, before anything
   runs. Agents stay
   within the request (no refactoring or reformatting of unrelated code, no edits to
   unrelated tests), and a failing test the change has nothing to do with - it fails without the change
   too, or it is flaky, in code the change doesn't touch - is **left for its owners**: the agent lists it
   under `unrelated_failures` and reports commands that cover its change without it, reviewers don't ask
   for it to be fixed (unless the change actually causes it), and the pull request description names it.
   The manager then **re-runs those commands itself** in the author's worktree (in the agent's shell, non-interactively,
   one task at a time per repository, stopping a run that goes silent). A command that fails is run once
   more from a clean state: if it passes, it is a flaky test, noted for the reviewer and not sent back.
   Any other failure - the command, its exit code and the end of its output - goes back to the same agent,
   up to 3 times, so the reviewer only gets rounds whose unit tests pass. Files the manager's run creates
   or changes are discarded so they never land in the commit.
   If the tests still fail, the round goes to review flagged and the reviewer **cannot approve** it; if
   the author reports them as *blocked* (a missing tool or service), the reviewer weighs the reason. The
   **Rounds** tab shows each round's unit tests.
4. **Commit**: the hub commits the agent's work on the agent's branch and fast-forwards the task branch
   to it (one commit per round); the commit message carries the agent's summary. Round commits skip
   repository commit hooks (`--no-verify`) so a hook cannot stall the loop; agents run the project's
   build/tests themselves, and your normal hooks still apply when you merge or push. Where the repository's
   ignore rules reach (a `.gitignore` rule for `docs/`, say), the stage's document and the documents written
   next to it are committed anyway, so the reviewer sees the whole change (the timeline and the reviewer are
   told). Other files the agent wrote with its file tools that the rules exclude are named when it submits:
   it stages those that belong in the change with `git add -f` and leaves local ones (scratch output, a
   `.env`) out, which the timeline notes. Build output and other files that commands create stay out.
5. **Review turn**: the reviewer's own worktree is pinned (detached) to the exact commit under review. It
   gets the diff (the full diff, or the round's incremental diff on re-review), the author's responses
   and, for code, the manager's unit-test result, and finishes by calling `submit_review` with a verdict
   (`approve` / `request_changes`) and comments (severity, file, line, body), which get IDs such as `C3`
   (code), `D2` (design) or `W1` (document). It cannot approve while blocker/major comments remain.
6. **Iterate**: open code comments go to the comment resolver (design and document comments back to
   their author), whose fixes are tested again before the next review, until the reviewer approves or the
   round budget is used up. **Continue review loop** runs more rounds later in fresh sessions; **Retry**
   resumes failed, cancelled or interrupted tasks from the last completed step. The tests run on approved
   code only: when the coding stage ends without approval, the run stops there - the testing stage (and
   any stage after it) waits, marked *Waits for approved code* - and **Continue review loop** finishes the
   coding stage first; once it is approved, the tests run. A task counts as approved only when its code
   does too - the coding stage approved and its tests passing - even if a later stage (a document) was
   approved: continuing works on the coding stage first, then the tests, then the last stage, and tests
   run again whenever the code changed since their last run.
7. **Result**: the task branch, commits, diff stat, unit and test results and final summary (one section
   per stage), with ready-to-copy `git` commands to inspect and merge. Design and document tasks keep
   every document version (v1, v2, … final).
8. **Push & pull request**: the hub pushes the task branch to the repository's remote and the task gets a
   **Create pull request** button (see [Pushing branches and pull requests](#pushing-branches-and-pull-requests)).
   A task that failed or stopped can still open a pull request, with only its latest approved work.
9. **Request changes**: whenever the task is not running (finished, failed, cancelled, interrupted or still
   queued) you can ask for further changes or adjustments, as often as you like; the manager re-evaluates
   the task for each request (see [Requesting changes](#requesting-changes-the-manager-re-plans-the-task)).
   A code review's requests go to its reviewers, who revise the review (see
   [Changing a finished review](#changing-a-finished-review)). While the task runs, queue the next one: the
   manager sends it when the run ends (see [Queueing a change request](#queueing-a-change-request-while-the-task-runs)).

The **📝 Original request** link under the task's title (and the **Request** tab, *Requests (N)* once you
asked for changes) shows what you asked for: the original description in full, then every change request
in order, with its state, who handled it and their answer.

**✎** next to the title renames the task, at any time, even while it runs (Enter saves, Esc cancels; up to
100 characters). The hub shows the new title everywhere, and what the agents get from then on uses it:
their prompts, new commits, and a pull request opened later. A task that has not started yet also gets its
branch named after it. The task's branch, the documents it already started and an open pull request keep
their names. The timeline and the manager's log record the rename.

The **Timeline** tab lists the task's latest 500 events (messages, submissions, status changes and, unless
you hide them, tool calls); **Show earlier events** adds 500 more. While you are at its end, it follows
new events; scroll up and it stays where you are.

To ask about the task - why it failed, what the reviewers said, what changed - use **💬 Chat about this
task** next to its actions: it opens a [live chat](#live-chat) whose agent answers from the task.

Each agent keeps one Copilot session per stage, so it remembers earlier rounds; a comment resolver or test
fixer that starts fresh gets the request, the previous summary and the diff so far. If an agent ends a turn
without calling its submit tool, the hub nudges it, and after two attempts derives the result from its
last message (a test run without structured results counts as *blocked*, never as passed). If an agent
asks a question (`ask_user`), the task shows **Needs your input**; answer in the UI, or after the
configured timeout the agent proceeds on its own judgment. Agents that get stuck are recovered by the
manager (see [Monitoring and recovering stuck agents](#monitoring-and-recovering-stuck-agents)).

## To-do list: send work to the manager

The **To-do** page is a list of work you note down for the agents before handing it over; its link in
the top bar shows how many to-dos are waiting.

- **Add** a to-do: a description (what the manager agent gets; Markdown is rendered), an optional title
  (defaults to the first line), and the repository and base branch. The repository can be chosen later,
  before sending; without a base branch the task starts from the branch checked out when it is sent.
- **✎ Edit** an open to-do in place (Ctrl+Enter saves, Esc cancels) or **delete** it.
- **▶ Send to manager** hands a to-do to the manager agent as an **Auto** task with the models from
  Settings: the manager reads it and the repository, decides which sub-agents to create and runs it (a
  request to review a pull request or branch goes straight to the two reviewers). **Send all to manager**,
  or **Send selected** after ticking some, sends several after a confirmation, oldest first; up to the
  parallel-task limit run at the same time and the others wait in the queue.
- A sent to-do links to its task and shows the task's live status (filters: **To do**, **With the
  manager**, **Finished**, **All**), and the task says *from to-do TD-001*. Sent to-dos are read-only:
  once the task is no longer queued or running (finished, failed, cancelled or deleted), **↺ Reopen** puts
  the to-do back on the list to change it and send it again as a new task (it remembers where it was last
  sent). Deleting a to-do keeps its task.

## Live chat

The **Chat** page is a live conversation with a Copilot agent, outside of tasks. Use it to ask about a
repository's code or about one of your tasks, to have the agent explain, find or change something, or
to think something through.

- **New chat**: pick the **model** (any model your account has enabled), a **workspace** and the
  **access**, then send the first message. The page remembers your choices for the next chat, except
  **Allow everything**, which you pick for each chat.
  - **Workspace** is optional, because the Copilot runtime does not need one.
    - Pick one of your registered repositories and the agent works in its folder. That is your own
      checkout, not a copy, unlike tasks, which work in worktrees.
    - With **No workspace**, the agent gets an empty folder of its own (`data/chats/<id>/workspace`),
      never the hub's folder.
  - **Access**:
    - **Ask before changes** (the default): the agent reads the workspace and runs read-only commands
      freely. It asks you before each file change, each command that can change something, and each
      read outside the workspace.
    - **Read-only**: the agent changes nothing. Edits and such commands are refused, so it shows the
      change for you to apply instead.
    - **Allow everything**: the agent never asks. It changes files and runs any command on its own, also
      commands that push, discard changes, delete folders or use files outside the workspace, and it may
      write outside the workspace. Use it only for work you trust; the agent is still told not to commit,
      push or switch branches unless you ask it to.

    A chat without a workspace may change its own folder freely.
  - **Task context** (optional): pick one of the hub's tasks for the agent to answer from (see below).
- **Task context**: to ask about a task - why it failed, what the reviewers said, what changed - pick it
  from the searchable list (by name, ID, repository, branch, type or pull request `#12`) when you start
  the chat, or later with the **Task** button next to the model. The agent then answers from that task.
  - **💬 Chat about this task** on a task's page opens a new chat with that task already picked.
  - A new chat with a task lists the chats you already have about it, so you can continue one instead.
  - With a message, the agent gets the task's overview whenever it is new to the agent or has changed:
    the request and change requests, the manager's plan, where each stage stands, the outcome (for code
    reviews, the final review's comments) and the documents the task wrote.
  - The details are in files the agent may read without asking. They are written to the chat's
    `task` folder and kept up to date with each message:
    - `task.md`: every round (what the authors did, the reviews and their comments, the test runs) and the agents;
    - `review.md` for code reviews: the comments as you curated them, both reviewers' comments and their discussion;
    - the documents the task wrote, the task's code changes (`changes.diff`);
    - `history.md`: the task's timeline and the manager's messages.
  - Picking a task for a new chat also picks its repository as the workspace. There, the agent can also
    look at the task's branch with read-only git.
  - When the task's repository is not the chat's workspace, or the task has
    [related repositories](#related-repositories), the agent is told where they are, can load their
    skills, and reads their instruction files and skill folders without asking (their other files, as
    any file outside the workspace). Picking a task of other repositories opens the chat's session again,
    resumed, with their skills.
  - Pick **No task** to stop. An agent that had the task is then told to answer without it, and is told
    the same if the task is deleted. An answer in progress keeps the material it was given until it ends.
- **Approvals** appear in the conversation as cards: the file and its diff, or the command, with what the
  agent says it is for.
  - Choose **Allow**, **Deny** (the agent is told not to try another way), **Allow all edits** (or
    **commands**) **in this chat**, or **Allow everything in this chat**: after you confirm, the chat's
    access becomes *Allow everything*, the requests waiting for you are allowed and nothing is asked any
    more.
  - Some commands are always asked, even after you allowed all commands (unless the chat allows
    everything): those that push, discard changes (`reset --hard`, `checkout`, `restore`, `clean`),
    rewrite history, delete folders recursively (`rimraf` and .NET's `Delete(…, $true)` too), install
    tools machine-wide, run an encoded PowerShell command or use files outside the workspace (even if
    they only read them). The hub recognizes them also when their output is assigned, they run inside
    another command or through a shell or runner (`cmd /c`, `& $env:ComSpec /c`, `powershell -Command`,
    `bash -c`, `npx`, `xargs`, `find -exec`, `git submodule foreach`), and it asks about a line too long
    or complex to follow. It cannot see inside a script the agent writes and runs, though, so allow all
    commands only when you trust what the chat is doing.
  - Chips in the chat's header show what you allowed (*Everything allowed* when the chat allows
    everything); **×** takes it back. The **Chat** link in the top bar counts the chats that are waiting
    for your approval.
- **While the agent answers**, its reply streams in as Markdown, and each tool call shows as it runs:
  files read, searches, commands. **Stop** ends the answer and denies pending approvals; what the agent
  wrote so far stays, and nothing the agent asks for after Stop goes ahead, even in a chat that allows
  everything. A message stopped before it reached the agent (while its session opens or the task's
  material is prepared) is not sent.
- **Long chats**: the page shows the latest 150 messages and tool calls; **Show earlier** at the top adds
  150 more, keeping your place. While you are at the end, the page follows the conversation; scroll up to
  read and it stays where you are until you scroll back down or send a message.
- **Model, access and task context** can change at any time. A new model or task applies from the next
  message; a new access applies at once, also to the answer in progress (switching to Allow everything
  allows the requests waiting for you too). The agent is told about a new access or a removed task with
  its next message.
- **Rename** or **Delete** a chat. Deleting it removes its Copilot session and its own folder (a folder
  still in use, for example by a terminal, goes at the next start); a repository's files are left as
  they are.
- **Repository guidance**: the agent follows the workspace's instruction files (`AGENTS.md`,
  `.github/copilot-instructions.md`, …) and can load the workspace's skills. It can also load the hub's
  general best-practice skills: code review, coding, and one per technology. It has no persistent
  memory.
- **Saving and restarts**: chats are saved (`data/chats/<id>/chat.json`) and survive restarts.
  - The next message resumes the agent's Copilot session.
  - If that session is gone, a new session starts and gets the conversation so far.
  - An answer cut off by a restart says so.

## Requesting changes: the manager re-plans the task

Every task that is not running - finished (approved or not), failed, cancelled, interrupted or still
queued - has a **✎ Request changes** button (title bar, status card, Result and Requests tabs; for code
reviews see [Changing a finished review](#changing-a-finished-review)). Describe what should change,
choose who handles it and the round budget:

- **The manager decides** (default). The request becomes change request **U1** (then U2, …), and before
  the agents continue, the manager's planner reads where the task stands (each stage's state, the task
  branch, why it failed) and the request, then decides which teams handle it:
  - the team whose work must change revises it (the *change stage*): the comment resolver changes the code,
    the designer or technical writer revises the document, the test fixer changes the tests;
  - new teams the request needs: e.g. a finished **Design** task asked to "now implement it" gets a coding
    team that builds the approved design, a coding task gets a testing team to run the tests, or a
    documentation team;
  - fewer teams: a stage that has not finished (failed, stopped or never started) can be dropped when the
    request makes it unnecessary ("skip the design and implement it directly"). It is marked *Dropped for
    U1*; its work stays on the task branch. Finished stages are always kept.

  The task type follows its teams (Design → *Design → Coding*, Design → Coding without the design →
  *Coding*, other combinations → *Auto*), new teams get the manager's assignment, and the plan card shows
  every re-plan with its reason. When a request adds a deliverable the task did not plan for (a new
  component, a CI pipeline, a refactor), the manager plans it all the same and suggests, in its reason,
  making such work a follow-up task next time: a task per deliverable keeps each review small. If the
  manager cannot re-plan (its planner fails or never submits), the
  request goes to the latest stage that has work. A queued Auto task that has not been planned yet simply
  plans with its requests.
- **One stage only**: the request goes straight to that stage, without re-planning.

How the teams work on it:

- On a stage with work, the request is a round of its own, shown as *Your change request* in the Rounds tab
  and the pipelines. The stage's author makes the change on its own branch, on top of the latest result,
  and must answer U1 with *addressed* or *declined* (with a reason). The stage's reviewer verifies it (a
  decline is accepted only when the request is impossible or harmful), or the test executor re-runs the
  tests, round by round until approved or the rounds run out. Your requests take priority over earlier
  review preferences.
- A new stage, or one without work yet, starts afresh; its agents get the request, all your change
  requests and the manager's assignment.
- Later stages with work are brought in line: after a design change the code is updated to match, and after
  a code change the test executor re-runs the tests - also when the stage taking the request starts afresh
  (e.g. coding added to a task whose tests ran before). Earlier finished stages are left as they are.
- A failed, cancelled or interrupted task continues from where it stopped, with the change.
- The task then completes again and its branch is pushed, so an open pull request picks up the change.
  The Result and Requests tabs list every change request with its status, the manager's decision and the
  agent's response.

### Queueing a change request while the task runs

A running task (also one waiting for your answer) has **⏳ Queue a change request** instead (title bar and
Requests tab): the same form - what should change, who handles it, the rounds - but the request waits.

- **One waits at a time.** It shows as *Your next change request* below the status card, in the Requests
  tab, and as **⏳ change queued** on the task list. Until the manager sends it, **✎ Edit** it (add what
  else should change there) or **Discard** it.
- **When the run ends** - completed, approved or not, or failed - the manager sends it as the next change
  request (U1, U2, …), exactly as if you had asked then: it re-evaluates the task for it, or hands it to the
  stage you chose (if that stage cannot take it any more, the manager decides), and a code review's
  reviewers revise the review. The task's branch is still pushed with the work the run completed. The
  agents are told you wrote it before seeing that run's result, so they first check what is already done.
- **A run you cancel** - even when the cancel comes as the run ends - **or one the hub stops holds it**, as
  you stopped the task on purpose: it shows as *not sent*, waits for the task's next run to end (Retry), or
  **Send now** sends it to the manager at once.
- An edit that comes too late - the manager sent the request while you were editing - is refused with the
  change request it became, and the text is kept for a new queued request. Edits from an outdated copy
  (another window) are refused too.

## Code review: two reviewers, then you publish

A **Code review** task reviews a change someone else wrote; it changes no code. Enter what to review:

- a **pull request**: `#12`, `12`, `PR 12`, `!12` (GitLab) or its URL. The hub fetches its head from the
  repository's remote that hosts it (`refs/pull/N/head` on GitHub and GitHub-like hosts,
  `refs/merge-requests/N/head` on GitLab, `refs/pull/N/merge` on Azure DevOps; Bitbucket does not expose
  pull requests to git, so review the source branch there) and fetches its target branch. URLs also match
  remotes on custom domains and SSH host aliases. With the GitHub CLI signed in to the host (github.com,
  GitHub Enterprise Cloud, or GitHub Enterprise Server on its own domain), the hub also reads the pull
  request's title, description, author and target branch;
- or a **branch, tag or commit** (`feature/login`, `origin/feature/login`), compared with the target branch
  you pick (the repository's default branch by default). On GitHub, a branch with an open pull request is
  reviewed like that pull request - against its target branch - and its review can be published there.

The review covers `merge-base(target, head)..head`, the same change the pull request shows, and the hub
keeps the reviewed head on a local branch `agent-hub/<task>-<title>` (never pushed). The optional focus
tells the reviewers what to look at.

You can also just ask an **Auto** task, for example *"Review PR #42, focusing on error handling"*:

- When the request names the pull request or branch to review and asks for nothing else, the manager
  assigns the lead and the peer reviewer **directly**, without its planner: the hub fetches the change and
  the task becomes that code review (the plan card says *assigned directly*). A pull request it cannot fetch
  fails the task with the reason; fix it and Retry.
- Otherwise (the request also asks for changes, or names no change), the planner decides. It can assign the
  `review` team (never the test executor or a coder) and names the pull request or branch to review; the
  hub fetches it right away and sends a wrong one back to the planner to correct. If the request reads as
  a review and the planner picks another team, the hub sends the plan back once, explaining; a planner that
  then submits the same plan again keeps it. The reviewers get the planner's briefing and what to focus on.

Either way the task runs exactly like a Code review task. Requests to *address* review comments are coding,
not review.

1. **Independent reviews** (round 1, both reviewers in parallel, each in its own read-only worktree at the
   head): each one reads the change, its context and the repository's guidance and calls
   `submit_findings` with a summary of what the change does, an assessment, a verdict and comments
   anchored to file and line (`L1`, `L2`, … for the lead; `P1`, `P2`, … for the peer).
2. **Discussion** (round 2, in parallel): each reviewer responds to every comment of the other -
   *agree*, *disagree* with evidence, or *refine* (better text, severity or line) - withdraws or revises its
   own comments, and may add issues both missed (`submit_positions`).
3. **Final review**: the lead merges duplicates, applies agreed refinements, decides disputed comments
   and writes the final summary, assessment, verdict and comments `R1`, `R2`, …; every reviewer comment
   must end up in a final comment or be dropped with a reason (`submit_final_review`).
4. **Sign-off**: the peer accepts the final review or objects (`submit_signoff`). The lead revises for the
   objections and the peer checks again, for up to the task's **Max final-review rounds** (default 3);
   remaining objections are shown to you on the comments they concern.

The **Review** tab then shows the **summary of the change** (what it does, files with line counts, the
reviewers' assessment and whether both agree) and the **comments**, each with **Keep / Drop**, **✎ Update**
(edit its text and severity; *Undo edit* restores the reviewers' version) and who raised it. Comments
the final review left out (dropped or withdrawn) are listed with the reason and an **+ Add to review**
button. Edit the review text and pick how to submit it (*Comment*, *Request changes*, *Approve*), then:

- **Publish comments to pull request #N** (GitHub, with the GitHub CLI signed in to the host:
  `gh auth login`) posts one review: comments on lines of the diff become inline comments, the others go
  into the review's text. Nothing is posted until you click it. If GitHub rejects a line, every comment
  goes into the review's text instead.
- After publishing, keep curating: **Publish updates** applies your changes to the pull request - edited
  comments are edited there, dropped ones deleted, new ones added in a follow-up review, and the review's
  text updated - so the pull request always shows the latest version without duplicates. (If GitHub
  created the review but the hub could not read back its comments' IDs, later edits of those comments are
  made on GitHub; the hub says so and never posts the review twice.)
- **Copy as Markdown** copies the whole review for hosts the hub can't publish to (Azure DevOps, GitLab,
  Bitbucket) or for a branch without a pull request.

The **Discussion** tab shows every round: each reviewer's findings, their stances on each other's
comments, the final review with what was dropped and why, and the sign-offs. Both reviewers are monitored
and recovered like any agent, a failed or cancelled review resumes from the last finished step on
**Retry**, and code review tasks are never pushed. The lead reviewer uses the reviewer model, the peer
reviewer the **Peer reviewer model** (Settings or the New task form, also for Auto tasks; default: the
author model); pick two different models for a real second opinion.

### Changing a finished review

A code review takes change requests too: **✎ Request changes** (title bar, status card, Requests tab)
with what should change - *"Also check the error handling in retry.ts"*, *"R2 is a false positive: the
caller validates the input"*, *"Make the comments shorter"* - and the final-review rounds. It becomes **U1**
(then U2, …) and goes to the reviewers, not the manager:

1. **Revision** (lead reviewer): it gets the request, the review **as you have it** - your keep/drop
   decisions, your edits, the comments you added and which are on the pull request - and the reviewers'
   discussion, checks the code for what you ask and submits the complete revised review. It keeps each
   comment's ID (`R2` stays `R2`; new comments get new IDs), leaves your decisions and edits alone unless the
   request changes them, gives the reason for each comment it removes, and answers U1: *addressed* or
   *declined* with the reason.
2. **Sign-off** (peer reviewer): it sees the request, the lead's answer and exactly what changed - added,
   changed and removed comments - and agrees or objects; the lead revises for objections as usual, up to
   the rounds you chose.

The **Review** tab then shows what the revision did (*Revised for your change request U1 · 1 added (R5) ·
1 changed (R2) · 1 removed (R3)*) with the lead's answer, and marks the comments: *new for U1*, *changed for
U1* (with the text before), *removed for U1* (dropped, with the reason; **Keep** puts it back, and so does a
later revision that includes it again: *back for U2*). Comments it kept as they
were keep your decision and edit. Nothing changes on the pull request until you publish: **Publish
updates** then edits the changed comments in place, deletes the removed ones, adds the new ones (a comment
moved to another line is deleted and posted again there) and updates the review's text - which follows the
new assessment unless you wrote your own.

While the reviewers revise, the review is shown as it was and is locked. A revision that fails or is
cancelled leaves it as it was: curate and publish it as before, or **Retry** (it resumes where it stopped,
e.g. with the peer's sign-off - unless you changed the review meanwhile: then the lead revises it again, from
the review as you have it now) or request changes again. A request made before the review first finished
is simply taken into account: the final review answers it. While the reviewers are at work, **⏳ Queue a
change request** instead: the manager sends it to them once they finish, and the lead revises the finished
review for it (see [Queueing a change request](#queueing-a-change-request-while-the-task-runs)).

## Execute & verify: running test automation

The testing stage (the **Execute & verify** task type, or chosen by the manager for Auto tasks) loops
between two agents:

1. **Test executor** — works in its own checkout pinned to the commit under test, may run any setup,
   build and test command (installing dependencies is fine) but may not edit files or move git state. It
   finds the right commands (the request and the manager's assignment first, then package scripts,
   Makefiles, test projects, Pester tests, CI pipelines), runs the complete suite, and **verifies** the
   outcome instead of trusting exit codes: zero tests discovered is a failure, skipped tests are noted,
   suspected flaky tests are re-run. It reports through `submit_test_results`: status (`passed`,
   `failed`, `blocked`), the exact commands, counts, an output excerpt, and one entry per failure with
   the error and a triage category — `product-bug`, `test-bug`, `environment`, `flaky` or `integrity` —
   plus a suggested fix. Failures get IDs `T1`, `T2`, … Failures the requested change has nothing to do
   with (they fail without it too, or are flaky, in code the change doesn't touch) are reported separately
   as *unrelated failures*: they show in the run and the pull request description, never go to the fixer
   and don't keep the stage from passing; the result warns you to check them before merging. When the
   request itself is to run and fix the tests, every failure in the requested tests counts.
2. **Test fixer** — on its own branch, fixes each listed failure at its root cause (the product code when
   its behavior is wrong, the test only when the test itself is wrong, with a justification) without
   touching unrelated code or tests, re-runs the failing tests, and responds to every failure ID
   (`addressed`, or `declined` with what is needed). Failures triaged as `environment` are not sent to it.
3. **Verification** — the executor re-runs the **complete** suite at the fixer's commit and inspects the
   fixer's diff: deleted or skipped tests, weakened assertions, swallowed errors or hard-coded results are
   reported as `integrity` failures. The stage passes when everything requested ran and no failure related
   to the request remains.

**Returning early for you to validate.** When a run is *blocked* (the automation cannot run at all: a
missing tool, service or credential) or its only failures come from the environment, no fixer can help:
the stage stops right away, without the test fixer, and the task completes - not approved, even if a
later stage was - with a warning: *Tests could not verify the change*, and what blocked it. Its branch is
pushed as usual; create the pull request (a draft) and validate the change yourself, or fix the
environment and use **Run the tests again** (a fresh run by the test executor). A blocked run whose
failures are in the code (a build broken by the change) still goes to the fixer.

If the fixer declines every failure without changing anything, the stage stops instead of re-running
unchanged code. **Continue fixing** runs more fix-and-verify rounds later.

## Agents view: the manager and its sub-agents

The **Agents** page shows the work from the agents' side, updated live over Server-Sent Events:

- **Stats**: whether the manager is online, running/queued tasks against the parallel-task capacity
  (with a live **Limit − / +** control), how many sub-agents are working or waiting for their turn, and
  recent message volume.
- **Hierarchy** diagram: *You → Manager agent → tasks → sub-agents*. For Auto tasks the manager's
  **planner** appears first under the task, followed by the agents it decided to create. Each agent
  node shows its model, status, what it is doing now, its last instruction from (↓) or report to (↑) the
  manager, and a heartbeat (♥). Active links animate, and every message travels along the edges as a
  colored pulse (plans, manager → agent assignments, agent → manager submissions, verdicts and test
  results). Click a node to open the task.
- **Pipeline** mode: one row per task with its stage lanes (author → reviewer ↺ comment resolver;
  test executor ↺ test fixer), the current step highlighted and each round's outcome.
- **Retrospectives**: a finished task whose [retrospective](#retrospective-improving-the-agents-environment)
  runs stays on the page (even without **Show finished tasks**). Its chip reads *Retrospective*, its
  **Retrospective agent** works under it like any sub-agent (what it reads now, heartbeat, last message),
  the pipeline gets a *Retrospective* lane after the stages, and the feed shows the manager's messages
  with it: the request, the session start, the assignment, its submission and the outcome. Afterwards
  the agent shows how many proposals wait for your triage; click it to open the task's Retrospective tab.
- **Manager ↔ agents** feed: every message the manager exchanges — plans, session starts, assignments,
  submissions, review requests, verdicts, test results, nudges, monitoring check-ins, recoveries,
  questions/answers and releases — filterable by task.
- **Sub-agents by role**: how many agents of each role are working, waiting or done, and which tasks
  each is handling.

## Monitoring and recovering stuck agents

The manager watches every working agent's **heartbeat**: any session event counts as a sign of life
(streamed text and reasoning, tool calls, live shell output, its own sub-agents), as does the start of a
turn or your answer to its question. Every minute it checks each working agent:

- **Check-in**: after 5 minutes without a sign of life it posts a check-in to the feed.
- **Stuck** (Settings → **Recover a stuck agent after**, default 15 minutes without a sign of life), a
  turn that runs past the **agent turn timeout**, or a session that fails (for example a lost
  connection) is recovered step by step:
  1. **Interrupt and continue**: the manager aborts the stuck turn and tells the agent, in the same
     session, what got stuck and to carry on without repeating it (timeouts, non-interactive flags, no
     foreground servers or watchers, narrow a hanging run). The agent keeps its conversation and its work.
  2. **Kill and restart**: if that does not help, or the session itself failed, the manager kills the
     session and starts a fresh one for the same role with the **full assignment** (request, repository
     context, briefing, round instructions) plus a note to build on the uncommitted changes the stuck
     session left in the worktree. If the Copilot runtime itself stopped answering, the hub restarts the
     runtime first.
  3. **Give up**: after 3 recoveries in one turn the task fails with the reason; **Retry** resumes it from
     the last completed step (uncommitted work in the author worktree is kept).

  An agent that already submitted its result before it went quiet is not re-prompted; the workflow just
  moves on. Recoveries appear in the feed (*recovery*), the task timeline and each agent card
  ("recovered N×"). Agents are also told up front that they are monitored and to run commands
  non-interactively and with timeouts, which prevents most hangs.

## Design and document deliverables (HTML)

Design and document tasks produce a self-contained, **light-themed HTML page** (Settings → Documents
→ Format; Markdown is also available). Before round 1 the hub seeds the file from
[`templates/`](templates): a polished page with callouts, cards, tables, numbered steps and Mermaid
diagram blocks whose sections carry `data-placeholder` markers. The author fills it in, and the hub
rejects a submission while the template is unchanged, placeholders remain, or the title is missing.

The **Document** tab renders every version in a sandboxed iframe (no access to the hub UI or API; only
the hub's local Mermaid copy may run) with a Rendered / HTML source toggle and an **Open ↗** link. The
committed file includes a small Mermaid loader so diagrams also render when the file is opened directly.
Designs go to `docs/designs/` and documents to `docs/` by default (both configurable).

When a request calls for several documents (for example a guide per component, or a runbook plus an
FAQ), the technical writer makes the configured file the main document and writes each further document
next to it, linked from the main one; the doc reviewer reviews all of them. The tab then becomes
**Documents (N)**: a list of every document the task wrote (deliverables first, with their stage and number
of versions); click one to view it, version by version. Further HTML documents are rejected while they
still contain template placeholders.

## Agents, branches and worktrees

| What | Where |
| --- | --- |
| Task branch (the result you merge) | `agent-hub/<task>-<slug>`, fast-forwarded after every author round |
| Author agents' own branches | `agent-hub/<task>-<slug>--coder`, `--resolver`, `--designer`, `--writer`, `--fixer` |
| Author worktree | `data/worktrees/<task>/author` (authors switch to their own branch for their turn, so installed dependencies and build output are reused) |
| Reviewer / planner worktree | `data/worktrees/<task>/review`, detached at the commit under review (the base commit for the planner) |
| Test executor worktree | `data/worktrees/<task>/run`, detached at the commit under test; kept across runs so installed dependencies and build output are reused |
| Code review tasks | lead reviewer in `data/worktrees/<task>/review`, peer reviewer in `data/worktrees/<task>/review-peer`, both detached at the reviewed head; the head is kept on the local branch `agent-hub/<task>-…` |

Set **Agent isolation** to "own worktree and branch per agent" to give every sub-agent its own worktree
(`data/worktrees/<task>/<role>`) at the cost of more disk and per-agent dependency installs. Tasks never
share worktrees, so up to **Parallel tasks** tasks (default and maximum: 10) run at once, including on the
same repository; further tasks wait in the queue and start in submission order as slots free up. Change
the limit live with the **Parallel tasks − / +** control in the Tasks page header (or the Agents page,
or Settings): raising it starts queued tasks right away; lowering it lets running tasks finish while new
ones wait. Git worktree operations on a repository are serialized. When a task completes, its worktrees
are removed (branches are kept) unless you turn **Cleanup** off; failed or cancelled tasks keep their
worktrees for inspection or retry. A program a build left running from a worktree (a PDB server, a test
host) is stopped, by its process ID, when it keeps the folder from being removed; a folder some other
process still holds stays, with a warning, and the task completes all the same. Don't check out a task
branch elsewhere while its task is running.

Tasks running on the same repository don't affect each other's code or unit test results:

- Each task codes, builds and tests in its own worktrees on its own branches, with its own installed
  dependencies and build output.
- The manager's unit test re-runs on a repository run **one at a time**: a task whose tests are ready
  waits while another task's run finishes (its timeline says so), so tests that use a fixed port, a local
  database or another machine-wide resource don't collide.
- Each run gets the task's own temp folder (`TMP`/`TEMP`/`TMPDIR` = `data/worktrees/<task>/tmp`, emptied
  before every run), the worktree's own `.venv` and `node_modules/.bin` first on `PATH`, and no MSBuild
  nodes or C# compiler server that outlive the build (`MSBUILDDISABLENODEREUSE=1`,
  `UseSharedCompilation=false`; the agents' own commands get these too, from the Copilot runtime's
  environment). Processes a run leaves behind (a test
  server, a watcher) are stopped when it ends (its process group; a job object on Windows), so they can't
  hold the next run's ports or files, and files the run creates or changes are discarded.
- Agents can't install tools or packages machine-wide or change machine settings (see
  [Safety model](#safety-model)); they are told to install project-locally, use ephemeral ports and unique
  temp paths, and stop background processes they start.
- The hub's own git commands never start automatic `gc`/maintenance, so they don't lock the repository
  that all tasks' worktrees share.

## Pushing branches and pull requests

- **Automatic push**: when a task completes, the hub pushes its task branch (only the task branch, not
  the agents' `--coder`/`--fixer`/… branches) to the repository's remote (`origin`, or the first remote)
  with your normal git credentials. It never force-pushes (the one exception is **Rewind to approved
  work**, under *Tasks that did not finish*), pushes to one repository one at a time, and pushes after the
  task has freed its slot, so queued tasks don't wait for the network - always the head the task completed
  with, even if it runs again before the push's turn. Repositories
  without a remote, and tasks that made no changes, are skipped. A failed push shows git's error and a
  **Retry push** button. Turn automatic pushes off in Settings → Workspaces → **Push**; finished tasks
  then offer **Push branch**.
- **Create pull request** (task result card and Result tab) pushes the branch first if needed, then:
  - creates the pull request directly when the GitHub CLI is signed in to the remote's host
    (`gh auth login`): title from the task, a description built from the result (summary, request,
    manager's plan, outcome, tests, agents, and what to check before merging), as a **draft** when the
    task wasn't approved, its tests failed or could not verify the change. The task then links to it
    (**Pull request #N ↗**);
  - otherwise opens the host's create page with the branches filled in: GitHub (including GitHub
    Enterprise), Azure DevOps, GitLab and Bitbucket (GitHub and GitLab also get the title and
    description).
- **Tasks that did not finish** (failed, cancelled, interrupted) are not pushed automatically, but their
  status card and Result tab offer **Push approved work** and **Create draft pull request** with the
  task's **latest approved work**: the last commit a reviewer approved (a design, document or code) or the
  test executor verified - provided everything below it was approved in its own stage (a document
  approved on top of code its reviewer rejected does not count; the work approved before that code does).
  It goes to the task branch on the remote; later, unreviewed commits stay local. If the remote branch
  already holds later work of this task that was not approved (pushed when an earlier attempt completed,
  or by hand), the card says so, and pushes and pull requests stop there instead of delivering it:
  **Rewind to approved work** (after you confirm) moves the remote branch back to the approved work with
  git's `--force-with-lease`; that work stays on the local task branch and returns with the task's next
  push. Commits on the remote branch that the local task branch does not have are never replaced: the
  push fails and says so.
  The pull request description says the task did not finish and which stage and round the work is from.
  A task with nothing approved yet has nothing to push. When the task later completes (Retry, change
  requests), its full branch is pushed to the same branch, so the pull request updates itself.
- Pull requests target the branch the task started from, or the repository's default branch. When a
  task runs again (for example **Continue review loop**), its new commits are pushed to the same branch,
  so an open pull request updates itself.
- The task list shows **↑ pushed**, **push failed** and **PR #N** badges. The hub never reads or stores
  git or GitHub tokens: pushes use git's credential helper, pull requests the GitHub CLI's sign-in.

## Repository agents and instructions

Every agent follows the Copilot customizations the repository already has, as found at the task's base
commit (for a code review, at the change's head, as Copilot code review does):

- **Custom agents** (`.github/agents/*.agent.md` or `*.md`, `.claude/agents/*.md`, legacy
  `.github/chatmodes/*.chatmode.md`; on a name clash the first location wins): each hub role follows the
  profiles meant for it. A plain `*.md` file counts only when its frontmatter has a `description` (or a
  `name`), and `README.md` files never do. The profile's instructions (up to 30,000 characters) are added
  to the agent's own, and the hub's rules win where they conflict. A role uses:
  1. the profiles assigned to it in their frontmatter, for example
     `metadata: { agent-hub-roles: "coder, resolver" }`. Use role ids (`planner`, `designer`,
     `design-reviewer`, `writer`, `doc-reviewer`, `coder`, `resolver`, `code-reviewer`, `executor`,
     `fixer`, `lead-reviewer`, `peer-reviewer`), their labels (`test-executor`, `comment-resolver`, …),
     groups (`coding` for the coder and comment resolver, `reviewers` for the code, lead and peer
     reviewers, `testing` for the test executor and fixer, `all`) or `none`. The lead and peer reviewers
     fall back to the profiles assigned to the code reviewer, and the comment resolver to the coder's.
  2. Otherwise, the one profile whose name clearly names the role: `coder`, `developer`, `code-reviewer`,
     `security-reviewer`, `tester`, `test-fixer`, `planner`, `architect`, `technical-writer`, …
     - An exact name beats a name that ends with the role, which beats one that only mentions it.
     - When several profiles fit equally well, none is used.
     - A profile for writing tests (`unit-test-writer`) fits no role by its name, since writing tests
       is part of the coder's work.
     - Profiles for VS Code only (`target: vscode`) and profiles that must be picked by hand
       (`disable-model-invocation: true`) are used only when assigned.

  The hub keeps the task's models and its own permissions. A profile's `model`, `tools` and `mcp-servers`
  are not applied; the repository skills the profile names (`skills`) are required of the agents that
  follow it (see below).
- **Instruction files** load the way Copilot loads them for its coding agent. Path-specific files apply
  to the files they name (`applyTo`, or `paths` in `.claude/rules`). The hub honors `excludeAgent` by
  role:
  - Files with `excludeAgent: "coding-agent"` (code review only) are added to the reviewers'
    instructions and kept from the agents that change code.
  - Files with `excludeAgent: "code-review"` are unloaded for the reviewers, who are also told to ignore
    them.
- **Repository skills** (`.github/skills`, `.agents/skills`, `.claude/skills`, plus `.copilot/skills`
  and `skills`) are available to every agent, listed with their descriptions. The ones a task needs are
  required:
  - **Which ones.** The manager's planner names them for each team in its plan (`skills`, e.g.
    `rust-migration` for a migration's coding team, or `skills.review` for a code review), and again
    when it re-plans for a change request. On top of that, a skill is required when the request, its
    change requests or the reviewed change name every meaningful word of the skill's name, each as a
    whole word in any inflection ("Migrate the parser to Rust" requires `rust-migration`, and
    `rust-best-practices` applies to any Rust work; "JavaScript" does not name `java`, nor "author"
    `auth`, and names of short words only, such as `go`, never match), and so are the skills of the
    agent profile a role follows.
  - **Loading them.** Each agent's instructions name its required skills: load them with the skill tool
    (or open their `SKILL.md` with the view tool) before starting; they take precedence over the hub's
    general skills.
  - **Checked.** The hub follows what each agent session loads. An agent that submits its work, review,
    test results or findings without its required skills gets the submission back once, to load them
    and check its work against them; a second submission without them is accepted, with a warning on
    the timeline. A fresh session (after a recovery) must load them again.
  - The plan card shows the skills the manager required per team. Each agent card lists its **Repo
    skills** (a dashed chip: required but not loaded) and marks every skill it loaded with ✓.
- **Prompt files** (`.github/prompts/*.prompt.md`) are listed so that agents read one when their work
  matches it.
- **Copilot setup steps** (`.github/workflows/copilot-setup-steps.yml`) are pointed out to the planner
  and the agents that build and test.
- **Coding standards** - where the repository keeps the rules its code reviewer applies. No file of a
  fixed name is required (design T-041): the hub takes the first of these that names any.
  1. The repository's retro routing skill (`agent-retro`), its part about coding standards.
  2. The setting on the **Repositories** page (**Coding standards → Set…**): repository-relative files or
     folders, one per line (end a folder with `/`). Its dialog shows what the hub finds.
  3. The files the code reviewer's agent profile tells it to read - its `skills` and the skills and
     files its text names - or the profile itself when it names none.
  4. A standards document (`CODING_STANDARDS.md`, `CODING_GUIDELINES.md`, `STYLEGUIDE.md`,
     `CONVENTIONS.md` at the root or in `docs/`).
  5. The path-specific instruction files the code reviewer loads (with the other sources, they count
     as well). With none of these, `CODING_STANDARDS.md` at the root is the default, created only if
     you approve a retrospective's proposal for it.

  A file that says it was generated (principles mined from review comments, say) is a reference, not a
  place for new rules. When the standards come from 1, 2 or 4, the coder, comment resolver, test fixer
  and the code, lead and peer reviewers are told where they are (leaving out instruction files the
  repository keeps from them); a reviewer profile that names its standards already says so itself (and
  how much of them to load), and instruction files load by themselves. The hub also lists the repository's
  checks - linter, analyzer and formatter configuration (`.editorconfig`, `Directory.Build.props`,
  ESLint, Ruff, Clippy, …) and CI pipelines (`.github/workflows`, `.pipelines`, `.azuredevops`, …).

The **Context** tab of a task shows:
- every custom agent, with the roles that use it or why none does;
- the scope of each instruction file;
- the prompt files and the setup steps;
- where the coding standards are, and the checks;
- the related repositories, with their guidance.

Each agent card shows the profile its agent follows.

### Related repositories

A task may concern other repositories registered in the hub besides its own - porting code from one,
calling its API, following its conventions. The hub relates a registered repository to the task when:

- the request names it - its title, description, change requests or the reviewed pull request's
  description:
  - by its folder or a path inside it, in either slash style;
  - by its remote (`https://github.com/acme/tools`, `git@github.com:acme/tools.git`, or `acme/tools`
    on its own);
  - by its name or folder name, as a whole word, when the name is distinctive: several words
    (`Compute-IaaS-VMAgent`, `WindowsVMAgent`) or digits. A one-word name counts only next to "repo" or
    "repository" ("the tools repo"), and a name several repositories share never does;
- or the manager's planner names it in its plan (`related_repos`) from the list of the other registered
  repositories it is shown, also when it re-plans for a change request. An unknown name goes back to it.

A task has at most five. On each run the hub reads the guidance of each one as its checkout has it (the
branch and commit it is on): instruction files, guides, design docs, skills, custom agents, prompt files
and its stack. Then every agent of the task:

- may read the related repository (view, grep and glob; its folder comes from the hub's registry), and
  still writes only in its own worktree;
- gets a **Related repository** section in its instructions: why the task concerns it, where it is, and
  its guidance, to follow where its work uses that repository's code. Its instruction files are listed,
  not loaded: they are written for that repository's code, and its path-specific ones would otherwise
  apply to the task's files too;
- can load its skills with the skill tool. They come after the task repository's and the hub's skills,
  so a related skill never replaces one of theirs: a related skill whose name is already taken is read
  from its `SKILL.md` instead;
- must load the related skills the request names (by the same rule as the repository's own skills) or
  the manager chose for its team (`skills` may name them). The hub checks that, as for the repository's
  skills.

The timeline records each related repository and why the task concerns it, the **Context** tab lists
them with their guidance, and the agent cards mark a related repository's skills with its name. A chat
about such a task gets them too (see [Live chat](#live-chat)).

## Best-practice skills

The hub bundles skills in [`skills/`](skills) that apply when a repository has no guidance of its own;
repository instructions and skills always take precedence:

| Skill | Used by |
| --- | --- |
| `coding-best-practices` | Coder, comment resolver, test fixer |
| `review-comment-resolution` | Comment resolver |
| `code-review` | Code reviewer, lead reviewer, peer reviewer |
| `test-execution` | Test executor |
| `test-fixing` | Test fixer |
| `system-design` | Designer |
| `design-review` | Design reviewer |
| `technical-writing` | Technical writer |
| `doc-review` | Doc reviewer |

Technology skills cover the technologies the hub detects in the repository:

| Skill | Detected from |
| --- | --- |
| `typescript-best-practices` | `package.json`, `tsconfig.json` (TypeScript, JavaScript, Node.js) |
| `dotnet-best-practices` | `*.sln`, `*.slnx`, `*.csproj`, `*.fsproj` |
| `python-best-practices` | `pyproject.toml`, `setup.py`, `requirements.txt` |
| `go-best-practices` | `go.mod` |
| `rust-best-practices` | `Cargo.toml` |
| `java-best-practices` | `pom.xml`, `build.gradle(.kts)` (Java, Kotlin) |
| `powershell-best-practices` | `*.ps1`, `*.psm1`, `*.psd1` |
| `cpp-best-practices` | `CMakeLists.txt`, `*.vcxproj` or `meson.build` with C/C++ sources |

The agents that write, review or test code (coder, comment resolver, code reviewer, lead and peer
reviewers, test executor, test fixer) are asked to load the ones for the files their work touches: the
files the change so far touches (a Rust-only change: `rust-best-practices`), or, before there is a change,
the files the request and the manager's assignment name; the skills for the whole stack only when neither
names one. A change that touches no code (documents, configuration) is reviewed, revised and run without
them. Designers and design reviewers load one when the design turns on that language. The stack's other
technology skills stay available to these agents, for work that turns out to touch one more.

Each agent is asked to load its skills at the start; hub skills that don't apply to it are disabled for
its session. The Context tab lists the technology skills and each agent card the skills it got. Edit the
`SKILL.md` files to tune your team's standards.

## Retrospective: improving the agents' environment

When a task has finished, **🔍 Retrospective** (on the task page, or its **Retrospective** tab) looks back
on how its agents worked and proposes changes to their *environment* - the files, checks and tools that
steer them - so that the next task runs with less friction. It is based on design T-041, hub-first, and
never runs on its own: only this action starts it. The repository needs nothing for it - no retro skill,
routing map or other setup of its own: whatever the repository should change comes back as a proposal.

1. **Evidence, without a model.** The hub computes the run's numbers from the task's record and
   timeline - rounds and verdicts per stage, review comments, unit-test fix loops, test runs, tool calls
   per agent (failed ones, the same file viewed again and again, repeated commands, calls before the
   first edit), recoveries, warnings, questions to the user, the skills each agent was required to load
   and did load, tokens - and keeps short excerpts with their event numbers. Excerpts pass a sanitizer
   first: secrets (values under any key that names one - in assignments, JSON (also written inside a
   string, with escaped or doubled quotes), environment variables and command-line flags -, Bearer and
   Basic credentials, credentials and query strings in URLs such as SAS tokens, JWTs, GitHub, Slack, npm,
   OpenAI-style, Google and AWS keys, generated keys), GUIDs, e-mail and IP addresses and user names in
   home paths are replaced, and an excerpt holding a private key is withheld and reported as a gap.
2. **A confined agent.** A retrospective agent, on the model you pick, gets only that bundle, a plain
   copy of the repository's files at the commit the task started from (no git history: other branches,
   such as a Data sync branch, hold the hub's raw task data), the hub's skills and its agent prompts
   (`src/agents`, README). It reads with the view, grep and glob tools only: the hub gives it no shell,
   web or MCP tools and refuses any read that reaches elsewhere - the hub's task data, the agents'
   session logs, other folders. Its skill folders are the ones in the copy, whatever a task's record
   (perhaps loaded by Data sync) says. It follows the hub's retro skill, [`manual-skills/retro`](manual-skills/retro/SKILL.md),
   which lives outside `skills/` so that no task agent can load it.
3. **Ranked proposals.** It looks for friction in seven categories (navigation, automated checks, coding
   standards, always-loaded text, tool economy, rules without effect, information access) and submits
   proposals, each with its target (the repository's agent setup, its CI, or Agent Hub), fix type
   (prefer a check to a rule), the file to change, the change, its evidence (event numbers, rounds,
   comment IDs) and expected effect. Evidence must cite events of the task (or other tasks of the
   repository it was shown); deleting a rule needs proof that it had no effect.
4. **Coding standards.** For these the hub adds what the review comments say across tasks:
   - the code review's final comments with what you did to them (kept, dropped, edited, added) and
     why the lead reviewer dropped others;
   - the review comments and change requests of up to 8 other finished tasks of the repository, and
     the files commented on in several tasks;
   - where the repository keeps its coding standards (see
     [Repository agents and instructions](#repository-agents-and-instructions), found again at the
     task's commit with the current Repositories setting), and which of them reached each agent that
     wrote or reviewed the code (it loaded them, or got them as instruction files);
   - the checks the repository already has.

   The agent then looks for findings that recur, that the author declined or that you added, dropped or
   edited, and proposes a new or clearer rule, the pointer that makes the reviewer load an existing one,
   a check for a mechanical rule, or deleting a rule that misfires. A rule (category *coding standards*,
   fix type *rule*) must go where the code reviewer loads its standards: the hub refuses one aimed
   anywhere else and tells the agent where they are. The tab shows where the standards were found and
   links the other tasks it read.
5. **You triage.** The tab shows the summary, the run in numbers, what the hub withheld, and the
   proposals grouped by target, most severe first. **Accept**, **Defer** or **Reject** each; **Add to
   to-do list** makes a to-do of it (for the task's repository, or for none when it improves Agent Hub)
   and accepts it. **Copy as Markdown** exports it, and chats about the task can discuss it. **Run
   again** replaces it.
6. **Have an agent apply them.** **⬇ Repository .zip** and **⬇ Agent Hub .zip** download the
   proposals of one level - those for the repository's agent setup and its CI, or those for Agent Hub
   itself - as a folder for an agent to apply. Pick the proposals in the dialog; deferred and rejected
   ones start unchecked. The folder (`T-012-retro-repository/` or `T-012-retro-agent-hub/`) holds:
   - `APPLY.md` - the agent's instructions with the proposals in full: their files, changes, evidence and
     your decisions; the rules to follow (one rule, one home; small always-loaded text; checks before
     prose; coding standards where the code reviewer loads them, listed); how to validate and what to
     report. For the repository it names the commit the retrospective read, so the agent can see what
     changed since. For Agent Hub, paths are relative to the hub's folder and it validates with
     `npm run typecheck` and `npm test`.
   - `README.md` - what the folder holds and how to have an agent apply it.
   - `proposals.json` - the proposals for tools.
   - `.gitignore` - keeps the folder out of git when you extract it into a checkout.

   Extract it into the root of a checkout and ask your agent to "apply the proposals in
   `T-012-retro-repository/APPLY.md`" (in Copilot in VS Code or the Copilot CLI), or create an Agent
   Hub task on the repository (for Agent Hub: on the repository that holds it) and paste `APPLY.md` as
   its request. Downloading changes nothing on the hub.

The **Retrospectives** tab lists the latest retrospective of every task, live:
- what each one found: its status (running, with what its agent is doing; done; failed; stopped), the
  task, model and when it ran, the first line of its summary, and its proposals - how many, for the
  repository or for Agent Hub, how many are high severity, how you decided on them and how many became
  to-dos - listed by severity, level, title and decision (the first five when there are more than six);
- **All**, **To triage** (done, with proposals you have not decided on), **Running**, **Done** and
  **Failed / stopped** filters with counts;
- a search (`/`) by task ID or name, repository, model, summary, and the proposals' titles, categories
  and levels, and a sort: latest first (the default), oldest first, most to triage first, or by task ID.

A card opens the task's Retrospective tab, where you triage, make to-dos and download. The tab's badge
counts the retrospectives with proposals to triage.

A retrospective runs alongside other tasks, keeps the task busy (it cannot be deleted or replaced by
Data sync meanwhile) and can be stopped. The **Agents** page shows it at work (see
[Agents view](#agents-view-the-manager-and-its-sub-agents)). Its session and copy are removed when it ends. One the hub
stopped in the middle is marked failed (run it again); the hub removes its copy at the next start.
A session the runtime could not delete (it was not running) stays on record and is deleted once the
runtime is signed in again. Proposals loaded by Data sync keep their links to the to-dos that came
along, under the ids those to-dos get here.

## Sign-in options

| Option | How |
| --- | --- |
| GitHub.com (browser OAuth) | **Sign in with GitHub**. The Copilot runtime runs the OAuth flow with a local callback. |
| GitHub Enterprise Cloud | **Sign in to GitHub Enterprise Cloud (*.ghe.com)**, then enter your host. |
| Token | **Use a token instead**: a fine-grained PAT with the *Copilot Requests* permission, or an OAuth token such as `gh auth token`. Classic `ghp_` tokens are not supported. |

The hub runs its runtime with its own Copilot home (`data/copilot-home`), so its sessions, settings and
sign-in are separate from `~/.copilot`. Credentials are stored by the runtime in the OS credential
store. After a successful sign-in the hub restarts its runtime to load the new credential.

## Safety model

- **Read-only reviewers and planner**: file writes are rejected. Shell commands are limited to read-only
  tools and read-only git subcommands (`diff`, `log`, `show`, `status`, `check-ignore`, …). This includes both code review
  reviewers; only the hub fetches pull requests and, when you click **Publish**, posts the review through
  the GitHub CLI. A command is judged by what it runs - the command at each statement and pipeline position
  (also one PowerShell starts right after a block: `if (…) { … } <command>`) and those in its blocks,
  subexpressions, conditions and loops (PowerShell's `ForEach-Object`/`%`, `Where-Object`/`?`, `foreach`,
  `if`) - while values run nothing (`$range = 'a1b2..c3d4'`, a here-string, `$files.Count`). Interpreters
  and scripts, output redirected to a file, .NET methods that may change something, `ForEach-Object
  <method>`, assignments to `$env:`, aliases, functions, properties or `$PSDefaultParameterValues`, and git
  options that run a program or write a file (`-c`, `--output`) are rejected; the message names what was
  refused, and the reviewers' instructions say up front that scripts cannot run.
- **Test executor**: may run any build/test command in its own pinned checkout, but file edits are
  rejected and git is limited to read-only subcommands (plus `submodule`/`lfs` to fetch test content).
- **Authors** may write only inside their own worktree. `git push`, branch switching (`checkout <branch>`,
  `switch`), `rebase`, `reset --hard`, worktree/remote changes and global git config are rejected.
  Reads outside the worktree and persistent memory are denied, except the task's
  [related repositories](#related-repositories), which every agent of the task may read. Each agent may
  still use its own session scratch folder under `<copilot home>/session-state` (for example for plans)
  and read the skill folders it was given. Only the hub itself pushes, and only finished task branches,
  never forced.
- **Machine-wide installs and settings** are rejected for authors and the test executor, since other
  tasks share them: global npm/pnpm/yarn installs, `dotnet tool install -g`, `pip install --user`,
  system package managers (winget, choco, scoop, apt, brew, ...), `msiexec`, `setx` and
  `Install-Module -Scope AllUsers`. Project-local installs (`npm install`, a `.venv`, `dotnet tool restore`)
  are fine, and so is `Install-Module -Scope CurrentUser` (module versions install side by side).
- **Unit test re-runs**: the hub runs the unit test commands a coding agent reports in that agent's own
  worktree, under the same restrictions as the agent's commands (no push, no branch switching, ...).
- **Repository customizations are instructions only**: a custom agent profile cannot change an agent's
  model, tools, permissions or MCP servers. The hub reads profiles and instruction files only inside the
  agent's worktree and ignores links that lead outside it.
- **The retrospective agent is confined**: it has no shell, web or MCP tools, and reads only its copy of
  the repository's files (without git history), the hub's skills and agent prompts and its own session
  folder. The task data it sees is the hub's sanitized evidence.
- **Live chats** work in the folder you pick, which is your own checkout.
  - Reads in it are free, and so are reads of the material of the chat's task (in the chat's own folder)
    and of the instruction files and skill folders of the task's other repositories.
  - Every file change and every command that can change something waits for your approval, unless you
    allowed all edits or commands for the chat. Pushes, discarded changes, rewritten history, recursive
    deletes, machine-wide installs and commands that use files outside the workspace are asked each time
    anyway.
  - Writes outside the workspace are refused. Read-only chats change nothing.
  - A chat whose access is **Allow everything** asks nothing and refuses nothing (except the runtime's
    persistent memory, which is off in all chats): none of the above applies to it.
- **Command lines are read the way the shell reads them** (PowerShell on Windows, sh elsewhere), for the
  task agents' rules as well as for chats, and also as plain text split at separators. A command counts
  when either reading finds it, so comments, here-strings, escapes, line continuations and commands chained
  with `;`, `|`, `&&` or `&` don't hide one. A request the hub can't check is refused (except in a chat
  that allows everything, where it goes ahead like everything else).
- These are guardrails enforced through the SDK permission callback, **not a sandbox**: author agents
  and the test executor run build/test commands on your machine with your user account. Only register
  repositories you are comfortable letting an agent work on.
- The server binds to `127.0.0.1` and checks the `Host` header (DNS-rebinding protection) and the
  `Origin` + JSON `Content-Type` of mutating requests (CSRF protection). It has no login of its own, so
  don't expose it beyond localhost.

## Configuration

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HUB_PORT` | `4600` | HTTP port |
| `HUB_HOST` | `127.0.0.1` | Bind address (keep it on loopback) |
| `HUB_DATA_DIR` | `./data` | Settings, repositories, tasks, logs, worktrees, clones |
| `HUB_COPILOT_HOME` | `<data>/copilot-home` | Copilot runtime home (sessions, sign-in) |
| `HUB_RUNTIME_LOG_LEVEL` | `error` | Copilot runtime log level |

Settings page: default manager, author, comment-resolver/test-fixer, reviewer/test-executor (also the lead
reviewer of code reviews) and peer reviewer models,
agent isolation (own branch per agent, or own worktree per agent), worktree cleanup on completion, pushing
task branches when tasks complete (default on), max
review rounds / test runs (default 3), parallel tasks (default and maximum 10; more tasks are queued; also adjustable live from the Tasks and Agents pages), agent turn timeout (default 90 minutes),
how long an agent may go without a sign of life before the manager recovers it (default 15 minutes), question timeout,
resuming interrupted tasks after a restart (default on), document format (HTML or Markdown) and the
design (`docs/designs`) and document (`docs`) folders. The **Storage** section shows where each kind of
data is saved.

## Data layout

Everything is stored on local disk under the data folder; JSON files are replaced atomically (written to
a temp file, then renamed), so a crash never leaves a half-written file.

```text
data/
  hub.json                   storage format version, task and to-do counters
  settings.json              settings
  repos.json                 registered repositories (and where each keeps its coding standards, when set)
  todos.json                 the to-do list (open to-dos, and sent ones with their task)
  manager-log.jsonl          manager <-> sub-agent messages (Agents view; rotated at 8 MB)
  manager-log.1.jsonl        the log's previous part after rotation
  tasks/<id>/task.json       last known state of the task (stages, rounds, comments, agents, result, change requests, push, pull request, its retrospective; for code reviews the target, the discussion, the final review, your edits and what was published)
  tasks/<id>/events.jsonl    timeline (append-only)
  tasks/<id>/doc-rN.html     design/document snapshot for round N (.md for Markdown documents; doc-rN-K.* for further documents)
  backups/<time>-before-<branch>/ the to-do list, counters, manager log and task folders as they were before a data branch replaced them
  chats/<id>/chat.json       a live chat: its model, workspace, access, task context and conversation
  chats/<id>/workspace/      the folder of a chat without a repository
  chats/<id>/task/           the material of the chat's task (task.md, review.md, documents, changes.diff, history.md), written for each message
  worktrees/<id>/author/     author agents' worktree (or <id>/<role>/ with per-agent worktrees)
  worktrees/<id>/review/     reviewer (and planner) worktree, detached at the reviewed commit
  worktrees/<id>/review-peer/ code review tasks: the peer reviewer's worktree
  worktrees/<id>/run/        test executor worktree, detached at the commit under test
  worktrees/<id>/tmp/        temp folder of the manager's unit test runs (emptied before each run)
  worktrees/retro/<id>-<n>/  a retrospective's plain copy of the repository's files (removed when it ends)
  repos/                     repositories cloned from a URL
  copilot-home/              Copilot runtime home
```

On startup the hub restores every task's last state. Tasks that were running when it stopped are marked
interrupted and, with **Resume interrupted tasks** on, re-queued once it is signed in (up to 3 automatic
resumes in a row); queued tasks simply start. A `state.json` from earlier versions is migrated
automatically and kept as `state.v1.backup.json`.

Deleting a task removes its worktrees, agent branches, history and agent sessions; optionally it also
deletes the task branch.

## Data sync: move tasks between machines

**Settings → Data sync** keeps the hub's data on a branch of a repository's remote (choose the
repository; its `origin`, or its only remote, holds the branch):

- **Push to a branch**: enter a name (default: this machine's name); the hub pushes to `task_data/<name>`
  every task (`task.json`, timeline and document snapshots), the to-do list, the manager log and the list
  of repositories. Settings, sign-in data (`copilot-home/`), live chats, cloned repositories and worktrees
  are never pushed. The branch has a history of its own (no common commit with your code) and is written with git
  plumbing: your checkout, index and branches are not touched. Pushing again adds a commit on top (nothing
  when the data did not change), so the branch keeps every earlier version; pushes are never forced.
  Pushing to a branch another machine pushed asks first.
- **Load from a branch**: **List branches** shows the `task_data/*` branches on the remote; **Load…**
  previews one (where and when it was pushed, and what each option would do), then:
  - **Merge** adds the branch's new tasks and to-dos and updates those that are newer on the branch.
    Records are matched by identity (the id and creation time they got on the hub that created them), so
    data that went back and forth is never duplicated. A new task keeps its id unless that id was ever used
    here; otherwise it gets the next free one (`T-001` there may be `T-012` here) and its timeline says so.
    References follow: a to-do points to its task, a task to its to-do. Tasks in progress here (queued,
    running, publishing, pushing) are kept as they are.
  - **Replace** backs the data up to `data/backups/`, deletes every task here (like **Delete**: worktrees
    and agent branches go, task branches stay in the repositories) and loads the branch's tasks and to-dos
    under their own ids. It needs every task here to be finished or cancelled.

  Loaded tasks belong to the repository with the same remote here (else the same id or name); the preview
  lists those not registered here. Tasks that were queued or running on the other machine become
  *interrupted* here (use **Retry** to continue them; their branches must be in the local repository,
  e.g. pushed and fetched), and the other machine's folders and agent sessions are dropped. Records with
  commit ids or branch names git could misread (options, patterns) are left out. Open pages reload once the
  data is loaded.

Anyone who can read the repository can read the pushed data: task requests, agent conversations, diffs and
test output. Use a private repository.

## HTTP API

| Method & path | Purpose |
| --- | --- |
| `GET /api/health` | The hub's `version`, git `commit` and `ui` fingerprint of the browser files it serves |
| `GET /api/auth` · `POST /api/auth/login` · `POST /api/auth/login/:flow/input` · `POST /api/auth/login/:flow/cancel` · `POST /api/auth/token` · `POST /api/auth/logout` | Sign-in state and flows |
| `GET /api/models` | Models available to the signed-in account |
| `GET/PUT /api/settings` · `GET /api/storage` | Settings and where data is stored |
| `GET/POST /api/repos` · `DELETE /api/repos/:id` · `GET /api/repos/:id/branches` | Repository registry |
| `PATCH /api/repos/:id` · `GET /api/repos/:id/standards` | Set where a repository keeps its coding standards (`standards`: paths, or a text with one per line; empty to let the hub find them) / where the hub finds them now |
| `GET/POST /api/todos` · `PATCH/DELETE /api/todos/:id` | To-do list (`description`, optional `title`, `repoId`, `baseRef`; `null` or `""` clears an optional field; sent to-dos can't be changed: `409`) |
| `POST /api/todos/:id/send` · `POST /api/todos/:id/reopen` | Send a to-do to the manager (creates an Auto task; returns `{ todo, task }`) / put a sent to-do back on the list once its task is not queued or running |
| `GET /api/sync` · `GET /api/sync/branches?repoId=` | Data sync: the branch prefix (`task_data/`) and this machine's name / the data branches on the repository's remote |
| `POST /api/sync/push` | Push the data to `task_data/<name>` (`repoId`, `name`) |
| `GET /api/sync/preview?repoId=&name=` · `POST /api/sync/load` | What loading a data branch would do / load it (`repoId`, `name`, `mode`: `merge` or `replace`, optional `sha` from the preview: refused with `409` when the branch changed since) |
| `GET/POST /api/tasks` · `GET/PATCH/DELETE /api/tasks/:id` | Tasks (`kind`: `auto`, `coding`, `testing`, `design`, `document`, `design-coding`, `review`; optional `managerModel` for Auto; `reviewTarget` (pull request number/URL or branch) and optional `peerReviewerModel` for Code review); `PATCH` renames a task in any state (`title`: one line, up to 100 characters) |
| `POST /api/tasks/:id/cancel` · `POST /api/tasks/:id/retry` · `POST /api/tasks/:id/input` | Control and answers |
| `POST /api/tasks/:id/change-request` | Request changes to a task that is not running (`request`, optional `rounds`; optional `stage` hands it to that stage directly, otherwise the manager re-plans the task for it; a code review's request goes to its reviewers, `rounds` being final-review rounds) |
| `PUT /api/tasks/:id/queued-request` | Queue one change request while the task runs (`request`, optional `stage`, `rounds`); the manager sends it when the run ends. With `version` and `queuedAt` (from `task.queuedRequest`) it edits the one queued |
| `DELETE /api/tasks/:id/queued-request` | Discard the queued change request (optional `queuedAt`: the one you saw) |
| `POST /api/tasks/:id/queued-request/send` | Send the queued change request now, on a task that is not running (e.g. cancelled) |
| `GET /api/tasks/:id/diff?from=&to=` | Changes |
| `POST /api/tasks/:id/push` | Push the task's work to the remote now (retry, or with automatic pushes off): the branch head of a completed task, the latest approved work of one that did not finish. `{ "rewind": true }` lets the approved work move the remote branch back from later, unapproved work of the task |
| `GET /api/tasks/:id/pull-request` · `POST /api/tasks/:id/pull-request` | What the remote supports and what a push would deliver (`deliverable`: the commit, and for tasks that did not finish the approved stage and round, plus `remoteAhead` when the remote branch is beyond it: later work of the task, or foreign commits) / open the pull request (returns it, or the host's `createUrl`; it never rewinds the remote branch) |
| `GET /api/tasks/:id/doc?round=&path=` · `GET /api/tasks/:id/doc/view?round=&path=` | Design/document versions (JSON, or the sandboxed HTML page); `path` picks one of several documents |
| `PATCH /api/tasks/:id/review/comments/:commentId` · `POST /api/tasks/:id/review/comments` | Code review: keep/drop (`decision`), edit (`body`, `severity`) or undo an edit (`revert`) of a final comment; put a dropped reviewer comment back (`from`) |
| `PUT /api/tasks/:id/review/summary` | Code review: the review's text (`body`) and, before publishing, its kind (`event`: `COMMENT`, `REQUEST_CHANGES`, `APPROVE`) |
| `GET /api/tasks/:id/review/publish` · `POST /api/tasks/:id/review/publish` | Code review: whether and where it can be published (and pending changes) / publish it or its updates |
| `GET /api/tasks/:id/review/markdown` | Code review as Markdown |
| `POST /api/tasks/:id/retro` · `POST /api/tasks/:id/retro/cancel` | Start a retrospective of a finished task (optional `model`; it replaces the last one) / stop it |
| `PATCH /api/tasks/:id/retro/candidates/:candidateId` | Triage a proposal (`decision`: `accepted`, `deferred`, `rejected`, or `null` to undo) |
| `POST /api/tasks/:id/retro/candidates/:candidateId/todo` | Make a to-do of a proposal (for the task's repository, or none for Agent Hub's own) and accept it; returns `{ task, todo }` |
| `GET /api/tasks/:id/retro/markdown` | The retrospective as Markdown |
| `GET /api/tasks/:id/retro/zip?level=repo\|hub&proposals=R1,R3` | A level's proposals as a .zip for an agent to apply (`repo`: the repository's agent setup and CI; `hub`: Agent Hub). Without `proposals`, those not deferred or rejected |
| `GET /api/agents/overview?taskId=&limit=` | Manager state and its recent messages with sub-agents |
| `GET/POST /api/chats` · `GET/PATCH/DELETE /api/chats/:id` | Live chats: start one (`model`, optional `repoId`, `access`: `ask`, `read-only` or `allow-all`, optional `taskId`: the task to answer from, `text`: the first message); change its `title`, `model`, `access` (`allow-all` also allows the requests waiting for the user), `allowed` (`{ edits, commands }`) or `taskId` (`null` for none); delete it |
| `POST /api/chats/:id/messages` · `POST /api/chats/:id/stop` | Send a message (`text`; `409` while the agent answers) / stop the answer |
| `POST /api/chats/:id/approvals/:itemId` | Answer the agent's request (`decision`: `allow`, `allow-all` or `deny`) |
| `GET /api/chats/:id/stream` | Server-Sent Events of a chat: the chat with the text streamed so far, then its changes and the answer as it streams |
| `GET /api/stream` · `GET /api/tasks/:id/stream?after=<seq>` | Server-Sent Events (global incl. manager messages and chat list / per task) |

Mutating requests must send `Content-Type: application/json`. Task and to-do descriptions and chat messages
have no length limit: the requests that carry one (`POST /api/tasks`, `POST /api/todos`,
`PATCH /api/todos/:id`, `POST /api/chats`, `POST /api/chats/:id/messages`) may be up to
64 MB, other requests up to 1 MB. Requests from a browser page (they carry an
`Origin`) must also send `X-Hub-UI` with the `ui` fingerprint the page was loaded with; otherwise the hub
answers `409` with `reload: true` (the page is out of date). Scripts that send no `Origin` are unaffected.

## Development

```powershell
npm test             # node:test – workflow engine (scripted agents + real git), planning, unit-test gate, test execution, code review (discussion, curation, publishing), documents, to-do list, live chat, data sync, retrospectives (evidence, sanitizer, confinement), concurrency and isolation between tasks, manager log, stuck-agent recovery, skills, storage, policy
npm run typecheck    # tsc for src and tests
npm run dev          # restart on file changes
```

```text
src/
  main.ts                 wiring and graceful shutdown
  copilot/service.ts      CopilotClient lifecycle, sign-in flows, model catalog
  agents/                 driver interface, Copilot SDK driver and chat sessions, prompts, submit tools, permission policies (sub-agents, chats)
  workflow/               runner (manager: queue, workspaces, monitoring, resume, review curation), engine (planning, sub-agent loops, unit-test gate, code review discussion, stuck-agent recovery), validation
  review/                 code review: targets (pull requests, branches), the reviewers' discussion rules, publishing (diff anchoring, GitHub CLI)
  retro/                  retrospectives: evidence extraction and sanitizing, the retro agent's prompts and run, proposals, their triage and the .zip downloads to apply them
  http/                   dependency-free router, SSE, API routes, sandboxed document viewer
  build.ts                the hub's version, git commit and UI fingerprint (outdated pages are detected)
  chat.ts                 live chats: sessions (resumed after restarts), streaming, approvals, task context
  taskContext.ts          a task as a chat's context: its overview and the material the agent reads
  context.ts              repository context discovery, hub skills and the repository skills a task requires
  standards.ts            where a repository keeps its coding standards (design T-041's standards locations) and its checks
  docs.ts                 HTML document templates, validation and viewer preparation
  git.ts                  task/agent workspaces: branches, worktrees, fast-forward, diffs
  shell.ts                runs unit test commands in the agents' shell (timeouts, stops silent runs and leftover processes); stops programs running from a worktree that is being removed
  store.ts                local-disk persistence (per-entity JSON files, logs, migration)
  zip.ts                  a small .zip writer (deflate, UTF-8 names), for the retrospective downloads
  repos.ts
skills/                   bundled best-practice skills (SKILL.md)
manual-skills/            skills only an explicit hub action loads, never a task's agent (retro)
templates/                light-themed HTML templates for design and document deliverables
public/                   no-build UI (ES modules): sign-in, models, tasks, task detail, chat, agents, retrospectives, repos, settings
test/                     node:test suites
```

The document viewer uses Mermaid from `node_modules` (served at `/vendor/mermaid.min.js`). Some embedded
browsers (for example the VS Code integrated browser) do not load sandboxed iframes; use Edge or Chrome
to view rendered documents, or the **HTML source** toggle.
