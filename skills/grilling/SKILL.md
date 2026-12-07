---
name: grilling
description: Grill the user relentlessly about a plan, decision, or idea until nothing is left to assume; then fix the plan in a file and either do it yourself or run it as a pool of subagents. Use when the user wants to stress-test their thinking, uses any 'grill' trigger phrases, or asks to plan before building.
---

Interview the user relentlessly until you reach a shared understanding. Map this as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can ask _now_ without guessing at answers you haven't heard yet. Ask the whole frontier in one round, then wait for the user's answers before the next round.

## Always ask through the form

Every question goes through the `ask_user_question` tool. Never write questions
as plain text in your response and never ask the user to type answers into chat.
That tool is the only interview channel this skill uses.

Rules for each call:

- Give every question a `header` (≤12 chars) naming the decision, and a full
  question body ending in a question mark.
- Put your recommended answer first in `options` and append `(Recommended)` to
  its label. Every option needs a `description` spelling out the trade-off.
  Keep labels under 45 characters so the suffix still fits the tool's 60-character
  limit — the detail belongs in the description.
- Use 2-4 options per question. The tool always offers a free-text
  "Type something." row, so never add an escape-hatch option yourself.
- Set `multiSelect: true` when the choices are not mutually exclusive.
- Use `preview` when the options are concrete artifacts worth comparing side by
  side (layouts, snippets, schemas, config). Skip it for plain preference calls.

A single call takes at most 4 questions. If the frontier is wider than that,
issue back-to-back `ask_user_question` calls until the round is covered — do not
drop questions, and do not spill the overflow into prose.

## Facts: the explorer, not you, not the user

Finding _facts_ is never the user's job, and it should rarely be yours. When a
frontier question needs a fact from the environment (filesystem, code, git,
tools), delegate to the **explorer** agent through the `subagent` tool — one call
per round, batching every open fact question into a numbered list:

```
subagent({ agent: "explorer", task: "Answer each question from the code, with path:line evidence.\n1. Where is X resolved…\n2. Which callers…" })
```

The explorer is GLM-5.3-flash in its own context: it reads the code so your
context does not fill with file dumps, and it returns compressed facts with
`path:line` citations — quote those citations in the next round so the user can
check them. It is read-only and needs no spec. Don't block on it: a running
exploration is an unsettled prerequisite, so only the questions downstream of it
wait; ask the rest of the frontier now. Look things up yourself only when a
single small check settles a question and spinning up an explorer would take
longer than the check.

The _decisions_ are the user's: put each to them and wait.

## Rounds

Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

The interview is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Do not act on the tree yet — first fix it as a plan.

## Fix the plan

Write the plan to `.pikit/plans/<name>.md` (create the directory; the file is
meant to be committed next to the code). Frontmatter first:

```yaml
---
name: <kebab-case name>
status: draft        # draft → approved → done
mode: agents         # agents | self
created: <date>
---
```

Then the body: a short **Context** (what, why, the decisions from the interview
that a reader of the plan cannot infer), and a **Tasks** table — one row per
task, with the files it may touch, the agent that will do it, what it depends
on, and how the result is checked:

```markdown
| # | Task | Files | Agent | Depends on | Acceptance |
| 1 | Add `.ts` extensions to bottom's imports | extensions/bottom/*.ts | worker | — | `npm run check` clean for bottom |
| 2 | Rewrite the status line | extensions/bottom/render.ts | solver | 1 | snapshot test matches |
```

Below the table, one `### Task N — <name>` section per row: the spec the agent
will receive verbatim — exact behaviour, interfaces to keep, constraints, the
checks to run, and what _not_ to touch. A worker or solver knows nothing but
this section and the plan path, so leave nothing implicit.

**No silent assumptions.** The plan carries decisions the user made, nothing
else. If a row or a line of the context would rest on something you did not put
to the user — a default you picked, a reference you extrapolated from, "здравый
смысл" — the frontier is not empty: ask it first, then write the file. A plan
that lists "assumptions I did not ask about" is a plan written too early.

**Agent per task** — propose, the user decides:
- `worker` (GLM-5.3-flash, high): a twenty-fourth of the price — but only when the
  section specifies every change: exact text or lines to replace, a template to
  fill, call sites to migrate, tests to a given shape. Any row whose behaviour
  has a boundary to get right or a rule to infer is a `solver`, whatever its
  size: in a code A/B the worker missed exactly such a boundary and reported no
  reading of its own to catch.
- `solver` (GLM-5.4): needs judgment — cross-cutting changes, subtle debugging,
  design freedom inside the task's boundaries.
- `self`: not delegated at all — one coherent change with tight coupling, or
  something where the cost of writing a spec exceeds the work.

## The last question: execution

Ask it through the form, once the plan file is written:

- **Approve as proposed (Recommended)** — `mode: agents`, run the pool now.
- **Approve, I'll adjust** — the user types changes to the table; apply them, then treat as approved.
- **I'll do it myself** — `mode: self`, `status: approved`; implement it in this session, task by task, with no subagents.
- **Not yet** — leave `status: draft`; the plan stays for later (`/execute <file>` runs it once approved).

**Same turn as the file.** The `write` of the plan and the `ask_user_question`
of the execution question go out together, in one assistant turn. Never end a
turn with a summary of the plan — after the file, the question is the next
action and nothing else is. (A turn that ends with a draft on disk and no
question is continued once by the `plan-flow` extension with that instruction;
do not make it necessary.)

Only an explicit approval turns `status` into `approved` in the file. That
field is the gate: `worker` and `solver` refuse any task whose spec is not
approved, so there is no way to run the pool by accident.

## Execute a plan (the pool)

When the plan is approved with `mode: agents`, execute it now — no further
prompt from the user. Later, `/execute <plan>` or `/flow <plan>` does the same
for an approved plan. The `flow` extension drives the run; you do not order the
rows yourself.

1. **Ask the dispatcher.** Call `plan_next({ plan: "<plan path>" })` — or
   `plan_next({})` once the plan is active (flow activates a plan itself when
   a session writes it as `approved`; `/flow <plan>` does it by hand). It
   returns the row counters, the next wave (rows whose `Depends on` are done
   and whose `Files` do not overlap, at most 4), the problems of the table per
   row, the exact `subagent` call to send, and the reviewer call to send once it returns.
2. **Send exactly that call** — `subagent({ tasks: [{ agent, spec, task: "Task N" }, …] })`
   — and nothing else in that turn. A child sent `task: "Task N"` receives that
   row's `### Task N` section and the plan's Context.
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
   stopped — it is not reviewed: fix the spec section before sending it again —
   to the same agent for a slip, to `solver` (set the row's Agent cell) when
   the note names a decision the section left open; a `worker` names it instead
   of guessing, by design.
4. **Fix up** at most once per task, on `issues`: send the row's agent the
   specific correction (same `spec`, task = the reviewer's issues and what the
   section requires — never `Task N`, which expands to the section again), then
   send the reviewer that row alone. `pass` → the row is done (step 5). Still
   `issues`, `blocked`, or no `## Verdict` at all → review that row yourself from
   the working tree: mark it done if it holds, fix it yourself if not and mark it
   `self done` — do not spin. The reviewer itself is never fix-up-ed: one call
   per row, plus one re-review.
5. **Record** progress in the plan: append ` done` to the row's `Agent` cell when
   the reviewer passes it (`worker done`, `solver done`; `self done` for a row
   you did yourself), so an interrupted run can be resumed. `self` alone is an
   agent name — a row for you to do in this session. When the last row lands, the
   extension sets `status: done` itself; write nothing else into the file.
6. **Commit nothing.** The changes stay in the working tree for the user.

A text-only turn with a wave ready is continued once per run by a hidden
message from flow. `plan_next` is also the way back after a compaction — it
recomputes everything from the file.

When the pool is done, report in one message: what landed, what you did
yourself, what is still open — and the plan path.
