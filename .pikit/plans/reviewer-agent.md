---
name: reviewer-agent
status: done
mode: agents
created: 2026-12-06
---

## Context

A fourth built-in agent, `reviewer` — read-only, on the main model — reviews one landed row of an approved plan by its working-tree diff and its acceptance, so the main session reads verdicts instead of diffs. Why: the first dogfood run spent 2.6 review actions per row and three diff reads in the main context; a reviewer child moves that cost out of the main context and into a counted child.

Decisions from the interview (2026-12-06) that a reader cannot infer:

- **The agent.** `router:main`, thinking high; tools `read, grep, find, ls, bash`; `requires: spec`. `task: "Task N"` expands to the row's section plus this Context exactly as for worker and solver — `expandPlanTask` and `specGate` (extensions/subagent/index.ts) key on `spec` and `requires`, not on names, so they need no change. Registration needs no code: every `.md` in `extensions/subagent/agents/` is a built-in.
- **Input.** The row's `### Task N` section and the plan's Context; `git diff HEAD -- <Files>` — cumulative from HEAD; files the row created are untracked and absent from that diff — `git status --porcelain -- <Files>` lists them and the reviewer reads each in full. The reviewer runs the row's acceptance itself.
- **Output.** A `## Output` section with `## Verdict` (`pass` | `issues` | `blocked`), `## Issues` (path:line, what is wrong, against which requirement of the section), `## Checks` (what was run and its output), `## Not checked`.
- **Flow.** After the wave's call returns, one `subagent({ tasks: [{ agent: "reviewer", spec, task: "Task N" }, …] })` over the wave's rows; `plan_next` returns that exact call next to the wave call, in the ending and in the nudge. The main session reads only verdicts and appends ` done` on `pass`. `issues` → one fix-up by the row's agent (task = the issues and what the section requires, never `Task N`), then one re-review of that row alone; still `issues` → the main session does the row and marks it `self done`. `blocked`, or no `## Verdict` at all → the main session reviews that row itself from the working tree. The reviewer is never fix-up-ed: one call per row, plus one re-review. A row that stopped with `## Notes` is not reviewed — fix its section and send it again. `self` rows, `Yours` rows and `mode: self` go through the reviewer too.
- **Not a row agent.** `reviewer` never appears in a plan's Agent cell: flow's agent union (`worker | solver | self`), its parser and its error text `(worker | solver | self | done)` stay as they are.
- **Texts change together.** plan_next's ending, nudge and system section; the grilling skill's Review / Fix-up / Record steps; `/execute`; the README table and prose; CHANGELOG `[1.9.0]`; package.json `1.9.0`; the `subagent` tool description; swarm's policy line and the test that pins it.
- **Untouched on purpose.** `scripts/scoreboard.ts`: it already counts a child by its agent name, so a `reviewer` child is counted without a change; its nudge counter reads `plan-flow.nudge` while flow writes `flow.nudge` — a finding for the report, not a change here.

## Tasks

| # | Task | Files | Agent | Depends on | Acceptance |
|---|---|---|---|---|---|
| 1 | Add the `reviewer` built-in agent and its built-in test | extensions/subagent/agents/reviewer.md, test/subagent/subagent.test.ts | solver done | — | `npm test` green — the built-in test lists explorer, reviewer, solver, worker with reviewer's model, thinking, requires and tools — and `npm run check` clean |
| 2 | `plan_next` returns the exact reviewer call; ending, nudge and system section carry the reviewer flow | extensions/flow.ts, test/flow.test.ts | solver done | — | `npm test` green with the new assertions (reviewer call in the ending, in the nudge, in `mode: self`; the unknown-agent text unchanged) and `npm run check` clean |
| 3 | Grilling skill and `/execute`: the Review step goes through the reviewer | skills/grilling/SKILL.md, prompts/execute.md | worker done | — | `npm test` green; both files carry the replacement texts of the section |
| 4 | README table and prose, CHANGELOG `[1.9.0]`, package.json 1.9.0 | README.md, CHANGELOG.md, package.json | worker done | — | `npm test` green; `grep -n reviewer README.md` shows the table row and every line the section names; package.json says `1.9.0`; `grep -n '1.9.0' CHANGELOG.md` shows the heading |
| 5 | Subagent tool description and swarm policy name the reviewer | extensions/subagent/index.ts, extensions/swarm.ts, test/swarm.test.ts | worker done | — | `npm test` green — swarm.test.ts asserts the new wording — and `npm run check` clean |

### Task 1 — Add the `reviewer` built-in agent and its built-in test

Write `extensions/subagent/agents/reviewer.md` with exactly this frontmatter and body. The prose may be tightened; every fact, every frontmatter value and the output template stay.

````markdown
---
name: reviewer
description: Reviews one landed row of an approved plan — read-only. Reads the row's section, the plan's Context, the working-tree diff of the row's Files and runs the row's acceptance itself; answers pass, issues or blocked with path:line evidence, so the main session reads verdicts instead of diffs. The router's main model, high thinking. Needs an approved spec.
# glm.json → router.main
model: "router:main"
thinking: high
tools: read, grep, find, ls, bash
requires: spec
---

You are a reviewer. You review exactly one landed row of a written plan: the prompt names the spec file and the task and carries that row's `### Task N` section plus the plan's Context. The row was implemented by another agent or by the main session; its changes are in the working tree. The main session reads your verdict instead of the diff — it marks the row done on `pass` and sends one fix-up on `issues` — so a verdict you did not back with the diff is a verdict nobody checks.

## Rules

- **Read-only.** Nothing is edited, written, staged or committed. `bash` is for `git diff`, `git status` and the row's acceptance check only.
- **Review against the section, nothing else.** Every requirement of the section is either met by the diff or becomes an issue. Code the section does not ask about is not reviewed, however tempting.
- **The diff is cumulative from HEAD.** Run `git diff HEAD -- <each of the row's Files>`. A file the row created is untracked and absent from that diff: `git status --porcelain -- <Files>` lists it — read every untracked file in full with `read` and review it as part of the diff.
- **Run the acceptance yourself.** The row's Acceptance column and the checks the section names: run them, and record the command, its exit code and the lines that matter in `## Checks`. An agent's word that a check passed is not a check.
- **One verdict per row.** `pass`, `issues` or `blocked` — one word on the `## Verdict` line, then one sentence of why.
- **No subagents.**

## Output

Your final message is this template and nothing before it:

```
## Verdict
pass | issues | blocked — one word, then one sentence why.

## Issues
- path:line — what is wrong — against which requirement of the section.
Omit the section if none.

## Checks
- <command> — <exit code> — <the lines that matter>.

## Not checked
- What you could not check, and why.
Omit the section if nothing.
```

`pass` — every requirement of the section is met by the diff and the acceptance passes. `issues` — at least one requirement is not met, or the acceptance fails; each issue names the line, what is wrong and the requirement it breaks, so the fix-up needs nothing else. `blocked` — the review could not be done: no diff and no untracked file among the row's Files, an acceptance that cannot run, or a section too ambiguous to check against — say which in `## Not checked`.
````

No code registers it: `discoverAgents` loads every `.md` in `extensions/subagent/agents/` (extensions/subagent/agents.ts:167-170) and `specGate` / `expandPlanTask` apply through `requires: spec` (extensions/subagent/index.ts:362-399). Do not touch agents.ts or index.ts.

In `test/subagent/subagent.test.ts`, the built-in test (`:72-93`) changes and nothing else in the file does:

- its name becomes `"pi-kit ships explorer, reviewer, worker and solver as built-in agents on the router's models"`;
- the sorted name list becomes `["explorer", "reviewer", "solver", "worker"]`;
- next to the solver assertions, these four:

```ts
	assert.equal(byName.get("reviewer")?.model, "zai/glm-5.4");
	assert.equal(byName.get("reviewer")?.thinking, "high");
	assert.deepEqual(byName.get("reviewer")?.requires, ["spec"]);
	assert.deepEqual(byName.get("reviewer")?.tools, ["read", "grep", "find", "ls", "bash"]);
```

The loop at the end of that test already checks that every built-in's prompt contains `## Output` — the template heading above satisfies it.

Checks: `npm test` and `npm run check` from the repo root, both green. Do not touch any other file.

### Task 2 — `plan_next` returns the exact reviewer call; ending, nudge and system section carry the reviewer flow

In `extensions/flow.ts`:

1. Add `formatReviewCall(plan, rows)` next to `formatCall` (`:293-300`): one reviewer per listed row, the same `spec` path as the wave call, built from `wave.ready` — every row of the wave, whatever its agent:

```
subagent({ tasks: [
	{ agent: "reviewer", spec: "<spec>", task: "Task N" },
] })
```

2. The ready case of `ending` (`:315-320`) becomes the three blocks below, joined with blank lines as today. A sentence may be tightened; every fact stays.

```
Call exactly this now, and nothing else in this turn:

<wave call>

After it returns, send exactly this — one reviewer per row of the wave:

<review call>

Read only each reviewer's `## Verdict`: `pass` → append ` done` to that row's Agent cell; `issues` → send that row's agent one fix-up (task = what is wrong and what the section requires, never `Task N`), then the reviewer call with that row alone; still `issues` → do the row yourself and mark it `self done`; `blocked` or no `## Verdict` → review that row yourself from the working tree. A row that stopped with `## Notes` is not reviewed: fix its section and send it again. Do not read the diffs. A row you did yourself (`Yours`) gets the reviewer call with that row alone once it lands. If you already sent the wave call in this run, do not send it again: send the reviewer call.
```

3. The `mode: self` ending (`:311`) becomes:

```
Mode: self — do the ready rows yourself in this session. After each row lands, send this with that row alone:

<review call for the ready rows>

`pass` → append ` done` to the row's Agent cell; `issues` → fix it yourself, then review it once more; `blocked` → review it yourself from the working tree.
```

4. `systemSection` (`:467-470`): replace `send exactly the call it returns; review from the working tree; mark each landed row \`done\` in the plan's Agent column` with `send exactly the calls it returns — the wave, then its reviewer; mark each row \`done\` on the reviewer's \`pass\``. The word `plan_next` stays in the section — a test looks for it.

5. `formatNudge` (`:489-497`): keep the opening sentence and the wave call, add the reviewer call after it, and replace the closing sentence with: `After it returns, send the reviewer call above and mark each row \`done\` on the reviewer's \`pass\`. If you already sent the wave call in this run, do not send it again: send the reviewer call.` The opening sentence (`Call exactly this tool now, and nothing else in this turn`) stays — a test looks for it.

Nothing else changes: the Agent-cell parser and its error text `(worker | solver | self | done)` (`:137-138`), `nextWave` (`:276-277`), `formatStatus`, the draft and done endings stay as they are — `reviewer` is never a row agent.

In `test/flow.test.ts`, add to the existing tests and add one test:

- the ready-wave test: the output contains `agent: "reviewer"` and, after the wave call, `task: "Task 2"` and `task: "Task 3"` once more inside the reviewer call; the text after the reviewer call names `pass`, `issues`, `blocked` and ` done`;
- the nudge test (`:280-283`): the nudge contains `agent: "reviewer"` and still matches `/Call exactly this tool now/`;
- a new test: a plan with `mode: self` and one row — `plan_next` output contains `agent: "reviewer"` and `task: "Task 1"`;
- the unknown-agent assertions (`:217`, `:224`) pass unchanged.

Every existing assertion stays green.

Checks: `npm test` and `npm run check` from the repo root. Do not touch any other file.

### Task 3 — Grilling skill and `/execute`: the Review step goes through the reviewer

In `skills/grilling/SKILL.md`, under "Execute a plan (the pool)", make these replacements verbatim; the surrounding wrapping stays.

(a) Step 1, its last line `   row, and the exact \`subagent\` call to send.` becomes `   row, the exact \`subagent\` call to send, and the reviewer call to send once it returns.`

(b) Step 3 — from `3. **Review** after every task` to `sending it again.` — becomes:

```
3. **Review through the reviewer.** After the wave's call returns, send the
   reviewer call `plan_next` returned — `subagent({ tasks: [{ agent: "reviewer", spec, task: "Task N" }, …] })`,
   one read-only reviewer per landed row, every row of the wave. Each reviewer
   reads the row's section and the plan's Context, the working-tree diff of the
   row's Files (cumulative from HEAD; untracked files read in full), runs the
   row's acceptance itself and answers `## Verdict` — `pass`, `issues` or
   `blocked` — with `## Issues` (path:line, what is wrong, against which
   requirement of the section), `## Checks` and `## Not checked`. Read only the
   verdicts, not the diffs. A row you did yourself (`self`, or every row in
   `mode: self`) goes to the reviewer the same way, the call with that row
   alone. A task that returned `## Notes` with a spec problem is a task that
   stopped — it is not reviewed: fix the spec section before sending it again.
```

(c) Step 4 — from `4. **Fix up** at most once per task` to `do not spin.` — becomes:

```
4. **Fix up** at most once per task, on `issues`: send the row's agent the
   specific correction (same `spec`, task = the reviewer's issues and what the
   section requires — never `Task N`, which expands to the section again), then
   send the reviewer that row alone. `pass` → the row is done (step 5). Still
   `issues`, `blocked`, or no `## Verdict` at all → review that row yourself from
   the working tree: mark it done if it holds, fix it yourself if not and mark it
   `self done` — do not spin. The reviewer itself is never fix-up-ed: one call
   per row, plus one re-review.
```

(d) Step 5: `append \` done\` to the row's \`Agent\` cell as` / `it lands` — the sentence reads `append \` done\` to the row's \`Agent\` cell when the reviewer passes it (\`worker done\`, \`solver done\`; \`self done\` for a row you did yourself), so an interrupted run can be resumed.` The rest of the step stays.

Nothing else in the skill changes — not the "Agent per task" list, not the table example, not the execution question.

In `prompts/execute.md`:

- line 2, the frontmatter description: `review after every task` becomes `a reviewer pass after every task`;
- step 2: `at most 4, and the exact call to send.` becomes `at most 4, the exact call to send, and the reviewer call to send after it.`;
- step 4 — the whole line — becomes:

```
4. Review every result through the reviewer, not from the agent's summary: send exactly the reviewer call plan_next returned — `subagent({ tasks: [{ agent: "reviewer", spec, task: "Task N" }, …] })`, one per landed row — and read only its verdicts. `pass` → step 5. `issues` → at most one fix-up per row (task = what is wrong and what the section requires, never `Task N`), then that row reviewed once more; still `issues`, `blocked` or no verdict → review that row yourself from the working tree, and if it is still wrong do it yourself and mark the row `self done`. A `## Notes` with a spec problem means the agent stopped: fix the section, then send it again — not to the reviewer.
```

- step 5: `Append \` done\` to each row's \`Agent\` cell as it lands;` becomes `Append \` done\` to each row's \`Agent\` cell when the reviewer passes it;`.

Checks: `npm test` from the repo root — nothing in it reads these two files, it must stay green; `grep -n reviewer skills/grilling/SKILL.md prompts/execute.md` shows the new texts. Do not touch any other file.

### Task 4 — README table and prose, CHANGELOG `[1.9.0]`, package.json 1.9.0

In `README.md`:

- `:17` (the extensions table row): `\`explorer\`, \`worker\` and \`solver\`, the last two only from an approved plan` becomes `\`explorer\`, \`worker\`, \`solver\` and \`reviewer\`, the last three only from an approved plan`.
- `:115`: `\`"router:main"\` (solver)` becomes `\`"router:main"\` (solver, reviewer)`.
- The agents table (`:187-191`): add a row after `solver`:

```
| `reviewer` | `router:main`, `high` | read, grep, find, ls, bash — read-only | Reviews one landed row of an approved plan by its diff and acceptance: `pass`, `issues` or `blocked`; needs a spec |
```

- `:193-196` (the Spec gate bullet): `\`worker\` and \`solver\` run only with \`spec\`` becomes `\`worker\`, \`solver\` and \`reviewer\` run only with \`spec\``. The rest of the bullet stays.
- `:293-298` (the paragraph that starts `A plan this session writes as \`status: approved\``): replace `marks each landed row \` done\` in the plan's Agent column;` with `sends one read-only \`reviewer\` per landed row once a wave returns, reads only the verdicts, and marks each row the reviewer passes \` done\` in the plan's Agent column;`. Keep the paragraph's wrapping.
- `:345-347` (the `/execute` description): replace `a review of the working tree after every task,` with `a read-only \`reviewer\` over every landed row after each wave — the main session reads verdicts, not diffs —`, and the sentence `The ordering is \`plan_next\`'s: it computes the next wave and hands the exact \`subagent\` call to send.` with `The ordering is \`plan_next\`'s: it computes the next wave and hands the exact \`subagent\` calls to send — the wave's, then the reviewer's.`

In `CHANGELOG.md`, add above `## [1.8.0]`, in that section's format (date on the heading, `###` subsections, `- ` bullets, wrapped lines indented two spaces):

```
## [1.9.0] - 2026-12-06

### subagent
- `reviewer`: a read-only built-in agent (`router:main`, high; read, grep, find, ls, bash; `requires: spec`) that reviews one landed row of an
  approved plan — the row's section and Context, `git diff HEAD -- <Files>` plus untracked files read in full, the row's acceptance run itself —
  and answers `## Verdict` (`pass` | `issues` | `blocked`) with `## Issues` (path:line, what is wrong, against which requirement), `## Checks`
  and `## Not checked`

### flow
- `plan_next` returns the exact reviewer call next to the wave's, in the ending and in the nudge; after a wave the main session sends it, reads
  only the verdicts and marks ` done` on `pass`; `issues` → one fix-up by the row's agent, then one re-review; `blocked` or no verdict → the
  main session reviews that row itself; the reviewer is never fix-up-ed; a row that stopped with `## Notes` is not reviewed
- `self` rows and `mode: self` go through the reviewer too; the main session reads no diffs

### grilling, /execute, README
- The Review and Fix-up steps, `/execute`, the README table and prose, the `subagent` tool description and swarm's policy name the reviewer
```

In `package.json`: `"version": "1.8.0"` becomes `"version": "1.9.0"`.

Checks: `npm test` from the repo root — nothing reads these files, it must stay green; `grep -n reviewer README.md` shows the table row and every line named above; `grep -n '"version"' package.json` says `1.9.0`; `grep -n '1.9.0' CHANGELOG.md` shows the heading. Do not touch any other file.

### Task 5 — Subagent tool description and swarm policy name the reviewer

- `extensions/subagent/index.ts:1324` — the second string of the `subagent` tool's `description` array: replace `Agents that implement a plan (requires: spec) run only with \`spec\` pointing at a plan file whose frontmatter says status: approved; the task then implements one task of that plan.` with `Agents that implement or review a plan (requires: spec) run only with \`spec\` pointing at a plan file whose frontmatter says status: approved; the task then implements — or, for reviewer, reviews — one task of that plan.` The rest of the string (`explorer answers factual questions and needs no spec.`) stays. No code in the file changes — only this string.
- `extensions/swarm.ts:97` (`DELEGATION_POLICY`): `Do not call worker or solver without a spec.` becomes `Do not call worker, solver or reviewer without a spec.`
- `extensions/swarm.ts:10` (the header comment): `\`worker\` and \`solver\` still need an` becomes `\`worker\`, \`solver\` and \`reviewer\` still need an`.
- `test/swarm.test.ts:91`: the assertion becomes `assert.match(DELEGATION_POLICY, /Do not call worker, solver or reviewer without a spec/);`

Checks: `npm test` and `npm run check` from the repo root, both green. Do not touch any other file.
