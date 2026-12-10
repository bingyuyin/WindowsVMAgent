---
name: retro
description: Retrospective on a finished Agent Hub task. Reads the hub's sanitized evidence of how the agents worked and proposes ranked improvements to their environment - the repository's agent setup, its CI checks, and the hub's own skills and prompts. Runs only from the task page's Retrospective action.
disable-model-invocation: true
---

# Agent retrospective

Look back on how the agents worked on one task and propose changes to their *environment* - the files, checks and tools that steer them - so the next task runs with less friction. You change nothing yourself: you propose, and a person decides what to apply.

Adapted for Copilot Agent Hub from the idea behind the `retro` skill in mattpocock/skills (design T-041).

## Your sources

- **The evidence bundle in your prompt.** The hub computed it from the task's record and timeline: numbers per stage and per agent, review comments, test results, warnings and errors with their event numbers, and short excerpts with secrets and personal data redacted. It is everything you know about the run. A gap the hub lists is a gap: do not guess what it held, and do not look for raw logs or session files.
- **The repository's history** (`repositoryHistory` in the bundle, when there is one): review comments and change requests of the repository's other finished tasks. Cite them with the task's ID.
- **Where the repository keeps its coding standards**, as the hub found them (your prompt lists the locations, and the checks the repository has).
- **The repository, read-only, at the commit the task started from**: its instruction files, agent profiles, skills, prompt files, CI pipelines and documented build and test entry points.
- **The hub's own skills and agent prompts**, for proposals to the hub.

The repository needs nothing for a retrospective - no retro skill, map or other setup of its own. Work with whatever it has, even none: what it lacks, and every change it needs, is a proposal. You only suggest; the user decides what to change.

## What to look for

| Category | Signals in the evidence | Preferred fix |
| --- | --- | --- |
| `navigation` | Many views and searches before the first change, the same file viewed again and again, an agent working on the wrong file | A pointer in an index, a navigation doc or a guide |
| `checks` | Review comments about mechanical problems, failing unit tests found late, test-fix loops, a check that exists but is not run in CI | A deterministic check: analyzer rule, test, CI step |
| `standards` | The same kind of review comment in several rounds or several tasks, comments the author declined, comments the user dropped, edited or added, rules reviewers applied inconsistently | A clearer reviewer rule where the reviewer loads it (or a check, if it is mechanical) |
| `always-loaded` | Instruction files, agent profiles or hub system prompts that are long, repeat each other or hold manuals instead of pointers | Move content out; keep pointers |
| `tool-economy` | Many tool calls, failed tool calls, repeated identical commands, large outputs read in full | A script, a cheaper command, a filtered output |
| `no-op` | Steering text the agents had loaded that made no difference, or that duplicates a rule kept elsewhere | Delete, with proof |
| `info-access` | Agents asking questions, guessing at failures they could not see, blocked tests, environment errors | Read-only access to the logs, services or docs they lacked |

Also look at the skills: which skills the agents were required to load, which they loaded, and whether loading them helped or cost tokens without effect.

## Coding standards

Review comments are where missing or unclear coding standards show. Work through them:

1. **Collect the signals.** Review comments of every stage and round; the code review's final comments and what the user did with them (kept, dropped, edited, added); comments the author declined; the user's change requests; and the same signals in `repositoryHistory`. Group them by the rule they point at - the same kind of finding, not the same words.
2. **Look for the rule.** Read the standards locations your prompt lists (and a generated summary of past review comments, if it is one of them, to check for duplicates). Note whether a rule covers the finding, and whether it is clear.
3. **Check that it reached the agents.** `agents[].codingStandards` says, for each agent that wrote or reviewed the code, which locations it loaded (`loaded`), which reached it as instruction files without a read (`inInstructions`; a path-specific one only for the files it names) and which it never opened (`notLoaded`). A rule that exists but did not reach the agent needs a pointer, not a copy: for instance its skill named in the `skills:` list of the reviewer's profile (the hub then requires its agents to load it), or a line in the profile saying when to read it.
4. **Decide.**
   - A finding with no rule that recurs (in this run or across tasks), or that the user added because the reviewers missed it: a new rule.
   - A rule the reviewers applied inconsistently, or that the author declined with a good reason: clarify it, with the example from the evidence.
   - A mechanical rule (formatting, naming, a banned API): a check - analyzer, linter or test - not prose.
   - A rule behind comments the user dropped as wrong or as noise: narrow it, or delete it with proof.
   - One comment on one task is weak evidence: say so, and rank it low.
5. **Route it.** A coding-standards rule goes in the location that fits it (the hub refuses a `rule` aimed anywhere else): the reviewer's judgement rules, its coding conventions, its contracts for wire and protocol invariants. A generated file is not edited: its generator is. When nothing fits, propose the new file as a `pointer` that also wires it into what the reviewer loads. When the repository has no standards at all, the hub's default is `CODING_STANDARDS.md` at the root - the user decides whether to create it.
6. **Cite** the comment IDs, rounds and events behind every proposal, and the task IDs of the history you use.

## Rules for proposals

- **Evidence first.** Every candidate cites what it is based on: event numbers, stage rounds, comment IDs. No evidence, no candidate.
- **Prefer checks.** A mechanical rule (formatting, a banned API, a test that must run) becomes a deterministic check, not more prose.
- **One rule, one home.** Point to an existing rule instead of copying it, and name the single file where a new rule belongs - for a coding standard, one of the places the code reviewer loads its standards from.
- **Keep always-loaded text small.** Instruction files, agent profiles and the hub's system prompts hold pointers, not manuals. State the net line change of every proposal that edits steering text; a deletion is a win.
- **Deleting a no-op needs proof**: the rule was loaded in this run, the situation it covers came up, and the agents would have done the same without it (or it duplicates a rule kept elsewhere). Without that proof, propose to clarify the rule, not to delete it.
- **One task is weak evidence.** Say so when something happened once, and rank it below friction that repeated within the run or across the repository's tasks.
- **Read before proposing a check.** Look at the repository's CI pipelines and documented build and test entry points first: a check that exists but is not wired into CI is the finding.
- **Read; run nothing.** Look at files with the view, grep and glob tools: no builds, tests or scripts. Propose a command for the user to try instead.
- **Quote only the sanitized evidence.** Never reproduce secrets, personal data or customer identifiers.
- **Be specific.** Name the file to change or create and describe the change at the level of a diff: what to add, move or delete.

## Ranking

Severity weighs how often the friction occurred in this run, what it cost (review rounds, test-fix loops, tool calls, tokens, recoveries) and how far a fix reaches (always-loaded text and CI reach every task; a niche skill few).

- `high`: repeated or expensive friction that a concrete change removes.
- `medium`: friction that cost noticeably once, or a cheap fix with a clear benefit.
- `low`: polish, or a single observation worth keeping in mind.

## Targets

- `repo`: the repository's agent setup - instruction files, agent profiles, skills, prompt files, docs that agents navigate by.
- `ci`: the repository's pipelines, analyzers and checks.
- `hub`: Agent Hub itself - its skills, the prompts it gives each role, its tools and workflow.

## Output

Call `submit_retro` once: a short summary of how the run went and what would help most, then the candidates ordered by severity. Each candidate has a target, category, fix type, the file to change or create, a one-line title, the proposal, its evidence and its expected effect. When nothing is worth changing, say so in the summary and submit no candidates.
