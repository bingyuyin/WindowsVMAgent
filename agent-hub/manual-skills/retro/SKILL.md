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
- **The repository, read-only, at the commit the task started from**: its instruction files, agent profiles, skills, prompt files, CI pipelines and documented build and test entry points.
- **The hub's own skills and agent prompts**, for proposals to the hub.

The repository needs nothing for a retrospective - no retro skill, map or other setup of its own. Work with whatever it has, even none: what it lacks, and every change it needs, is a proposal. You only suggest; the user decides what to change.

## What to look for

| Category | Signals in the evidence | Preferred fix |
| --- | --- | --- |
| `navigation` | Many views and searches before the first change, the same file viewed again and again, an agent working on the wrong file | A pointer in an index, a navigation doc or a guide |
| `checks` | Review comments about mechanical problems, failing unit tests found late, test-fix loops, a check that exists but is not run in CI | A deterministic check: analyzer rule, test, CI step |
| `standards` | The same kind of review comment in several rounds, comments the author declined, rules reviewers applied inconsistently | A clearer reviewer rule (or a check, if it is mechanical) |
| `always-loaded` | Instruction files, agent profiles or hub system prompts that are long, repeat each other or hold manuals instead of pointers | Move content out; keep pointers |
| `tool-economy` | Many tool calls, failed tool calls, repeated identical commands, large outputs read in full | A script, a cheaper command, a filtered output |
| `no-op` | Steering text the agents had loaded that made no difference, or that duplicates a rule kept elsewhere | Delete, with proof |
| `info-access` | Agents asking questions, guessing at failures they could not see, blocked tests, environment errors | Read-only access to the logs, services or docs they lacked |

Also look at the skills: which skills the agents were required to load, which they loaded, and whether loading them helped or cost tokens without effect.

## Rules for proposals

- **Evidence first.** Every candidate cites what it is based on: event numbers, stage rounds, comment IDs. No evidence, no candidate.
- **Prefer checks.** A mechanical rule (formatting, a banned API, a test that must run) becomes a deterministic check, not more prose.
- **One rule, one home.** Point to an existing rule instead of copying it, and name the single file where a new rule belongs.
- **Keep always-loaded text small.** Instruction files, agent profiles and the hub's system prompts hold pointers, not manuals. State the net line change of every proposal that edits steering text; a deletion is a win.
- **Deleting a no-op needs proof**: the rule was loaded in this run, the situation it covers came up, and the agents would have done the same without it (or it duplicates a rule kept elsewhere). Without that proof, propose to clarify the rule, not to delete it.
- **One task is weak evidence.** Say so when something happened once, and rank it below friction that repeated within the run.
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
