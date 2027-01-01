---
name: task
description: Runs a code change through the full lifecycle - architect, developer, QA, pull request, then a production check after the merge. Use for any request to add, change or fix something in this repo, and to verify a merged PR in production. Not for questions or read-only investigation.
argument-hint: "<what you want> | verify <PR number>"
---

# Task lifecycle

You run the lifecycle for **one task in one worktree**. You start the agents, pass results between them and talk to the user. You do not design, write code or test yourself.

Request: $ARGUMENTS

If the request is `verify <PR number>`, go straight to stage 5.

| Stage | Agent | Ends with |
| --- | --- | --- |
| 1. Design | `architect` | A spec the user approved |
| 2. Build | `developer` | Committed code |
| 3. Test | `qa` | `PASS`, with evidence |
| 4. Pull request | `developer` | A PR with `docs/prs/<number>.md` |
| *Merge* | *the user* | *Render deploys* |
| 5. Verify | `qa` | Proof that it works in production |

## Rules for every stage

- **Start each agent with the Agent tool**, using its name as `subagent_type`. Run one at a time, and wait for it. Do not give it a worktree of its own: all three share this one.
- **Pass file paths, not pasted content.** Keep working files in `scratch/tasks/<slug>/`, which Git ignores: `spec.md` from the architect, and `qa-<round>.md`, where you save each QA report.
- **Brief each agent fully.** It sees only what you send: the job, the worktree path, the spec path, and the user's own words where they matter.
- **Return to the same agent** with SendMessage for a second round, if it is still available. It already knows the context.
- **Only you talk to the user**, and only for the spec, a problem that changes the spec, a risky action, or the finished PR. Otherwise keep going.
- **Push only this task's feature branch**, and only to open or update its PR. `main` changes only when the user merges a PR.
- **Never merge, never push to `main`, never force-push, and never change anything on Render.**

To ask the user something, ask in this chat and stop. If `AO_SESSION_ID` is set, also run `ao report --blocked "<task>: <question>"`, so that the main Orchestrator chat can pass it on.

## Before stage 1

1. Check that you are in a worktree, not the main checkout, and not on `main`. If you are, create a worktree from `origin/main` first.
2. If `git status` shows changes you did not make, stop and ask.
3. Run `npm ci` if `node_modules` is missing. Check that `.env` exists, without printing it. If it is missing, ask the user to copy it in.
4. Choose a short slug and create `scratch/tasks/<slug>/`.

## Stage 1: Design

Send the architect the user's request word for word, and the spec path.

- `NEEDS_ANSWERS`: ask the user all the questions in one message, with the architect's recommendations. Send the answers back.
- `READY_FOR_APPROVAL`: show the user the goal, the approach, what is out of scope, the acceptance criteria and anything they must do. Then wait for approval.

Do not start stage 2 without approval. The one exception is when the user has already said to skip it for this task.

This is the only planned stop for questions. Later stages ask only if the spec turns out to be wrong or something risky appears.

## Stage 2: Build

Ask the developer to implement the spec.

- `SPEC_PROBLEM`: send it to the architect. If the fix changes what the user approved, ask the user again.
- `READY_FOR_QA`: go on.

## Stage 3: Test

Ask QA to test locally. Give it the spec path and the commit, not the developer's explanation, so that it judges the work independently.

- `PASS`: go on.
- `FAIL`: send the findings to the developer, then run QA again on the new commit. QA repeats the failed checks and the full test run.
- `BLOCKED`: fix the cause if you can. Otherwise tell the user what cannot be checked, and let them decide.

After three failed rounds, stop. Tell the user what keeps failing, what was tried and what you recommend.

A `PASS` belongs to one commit. If product code changes after it, run QA again.

## Stage 4: Pull request

Ask the developer to open the PR, and give it the last QA report.

- `NEEDS_RETEST`: `main` moved. Return to stage 3, then come back.
- `PR_READY`: tell the user:
  1. the PR link, and one sentence on what it does
  2. **what to do before merging**, such as env variables. Put this first if there is anything, because merging deploys straight away
  3. what was tested, and what was not
  4. to say "merged" when it is done

Then stop.

## Stage 5: Verify

Start this when the user says the PR is merged, or with `/task verify <number>`. It works in a new session, because everything it needs is in the PR and its document.

Ask QA to verify production, and give it the PR number.

- `LIVE`: report what was proven. The task is finished.
- `NEEDS_USER`: pass on the exact steps.
- `FAIL`: tell the user straight away what is broken, who it affects, and whether QA recommends a revert or a fix. A fix is a new task.

## Several tasks at once

One session handles one task. If the user gives you several, each needs its own session and worktree. Under Orchestrator, the main chat does this. Elsewhere, say so and ask which one to start with.

Tasks can run in parallel unless they touch the same files, both add a migration, or both change the system instruction. The test runner already makes them take turns with the test databases.

After one PR is merged, every other open PR must take in the new `main` and pass QA again before it is merged.
